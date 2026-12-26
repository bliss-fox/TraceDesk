import { existsSync, lstatSync, unwatchFile, watch, watchFile, type FSWatcher } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { readProjectScopeDoubleCheck } from './project-scope.js';
import { isPathStrictlyInside, resolveGitAdminDirsPureNode } from './scope.js';
import type { TraceDeskStore } from './store.js';
import type { CheckVia, ReconcileResult, WorkspaceRecord } from './types.js';

export type ReconcilerOptions = {
  debounceMs?: number;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  onChanged?: (result: ReconcileResult) => void;
};

type ActiveWatcherSlot = {
  workspaceId: string;
  authGeneration: number;
  watchers: FSWatcher[];
  watchedRootFiles: { filePath: string; listener: () => void }[];
  expectedWatcherCount: number;
  pollTimer?: NodeJS.Timeout;
  debounceTimer?: NodeJS.Timeout;
  maxWaitTimer?: NodeJS.Timeout;
  lastSignalRecordedMs: number;
  notificationsEnabled: boolean;
  pollIntervalMs: number;
};

export class WorkspaceReconciler {
  private readonly store: TraceDeskStore;
  private readonly slots = new Map<string, ActiveWatcherSlot>();
  private readonly defaultDebounceMs: number;
  private readonly defaultMaxWaitMs: number;
  private defaultPollIntervalMs: number;
  private readonly onChanged?: (result: ReconcileResult) => void;
  private closed = false;

  constructor(store: TraceDeskStore, options: ReconcilerOptions = {}) {
    this.store = store;
    this.defaultDebounceMs = options.debounceMs ?? 250;
    this.defaultMaxWaitMs = options.maxWaitMs ?? 2000;
    this.defaultPollIntervalMs = options.pollIntervalMs ?? store.getPreferences().defaultPollIntervalMs;
    this.onChanged = options.onChanged;
  }

  setDefaultPollInterval(ms: number): void {
    this.defaultPollIntervalMs = Math.max(5_000, Math.min(3_600_000, Math.floor(ms)));
    for (const ws of this.store.listWorkspaces()) {
      if (!ws.paused && ws.pollIntervalMs === null && this.slots.has(ws.workspaceId)) {
        this.reconfigureWorkspace(ws.workspaceId);
      }
    }
  }

  startAllActive(): ReconcileResult[] {
    const results: ReconcileResult[] = [];
    for (const ws of this.store.listWorkspaces()) {
      if (!ws.paused) {
        results.push(this.startWorkspace(ws.workspaceId));
      }
    }
    return results;
  }

  startWorkspace(workspaceId: string): ReconcileResult {
    if (this.closed) throw new Error('reconciler_closed');
    this.stopWorkspace(workspaceId);

    const ws = this.store.getWorkspace(workspaceId);
    if (!ws || ws.paused) {
      return {
        workspaceId,
        via: 'start',
        state: 'unknown',
        reason: !ws ? 'workspace_not_found' : 'workspace_paused',
        snapshotAdded: false,
        decisionsFlaggedForRevisit: 0,
        check: null,
        latestSnapshot: null,
      };
    }

    const slot: ActiveWatcherSlot = {
      workspaceId: ws.workspaceId,
      authGeneration: ws.authGeneration,
      watchers: [],
      watchedRootFiles: [],
      expectedWatcherCount: 0,
      lastSignalRecordedMs: 0,
      notificationsEnabled: ws.notificationsEnabled,
      pollIntervalMs: ws.pollIntervalMs ?? this.defaultPollIntervalMs,
    };
    this.slots.set(ws.workspaceId, slot);

    if (slot.notificationsEnabled) {
      this.attachWatchers(ws, slot);
    }

    slot.pollTimer = setInterval(() => {
      if (this.closed) return;
      const active = this.slots.get(ws.workspaceId);
      if (!active || active.authGeneration !== ws.authGeneration) return;
      this.reconcileNow(ws.workspaceId, 'timer', ws.authGeneration);
    }, slot.pollIntervalMs);

    return this.reconcileNow(ws.workspaceId, 'start', ws.authGeneration);
  }

  reconfigureWorkspace(workspaceId: string): void {
    const ws = this.store.getWorkspace(workspaceId);
    if (!ws || ws.paused) {
      this.stopWorkspace(workspaceId);
      return;
    }
    this.stopWorkspace(workspaceId);
    const slot: ActiveWatcherSlot = {
      workspaceId: ws.workspaceId,
      authGeneration: ws.authGeneration,
      watchers: [],
      watchedRootFiles: [],
      expectedWatcherCount: 0,
      lastSignalRecordedMs: 0,
      notificationsEnabled: ws.notificationsEnabled,
      pollIntervalMs: ws.pollIntervalMs ?? this.defaultPollIntervalMs,
    };
    this.slots.set(ws.workspaceId, slot);
    if (slot.notificationsEnabled) {
      this.attachWatchers(ws, slot);
    }
    slot.pollTimer = setInterval(() => {
      if (this.closed) return;
      const active = this.slots.get(ws.workspaceId);
      if (!active || active.authGeneration !== ws.authGeneration) return;
      this.reconcileNow(ws.workspaceId, 'timer', ws.authGeneration);
    }, slot.pollIntervalMs);
  }

  private isSafeWatchDir(dirPath: string, rootReal?: string): boolean {
    try {
      if (rootReal && isPathStrictlyInside(rootReal, dirPath)) {
        const rel = relative(rootReal, dirPath);
        if (rel && rel !== '.') {
          let cur = rootReal;
          for (const seg of rel.split(sep).filter(Boolean)) {
            cur = join(cur, seg);
            const segSt = lstatSync(cur);
            if (segSt.isSymbolicLink() || !segSt.isDirectory()) return false;
          }
          return true;
        }
      }
      const st = lstatSync(dirPath);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  }

  private collectExpectedWatchDirs(ws: WorkspaceRecord): { watchTargets: string[]; rootLevelFiles: string[] } {
    const watchTargets: string[] = [];
    const rootLevelFiles: string[] = [];
    const subDirs = new Set<string>();
    const linkedFiles = this.store.getActiveDecisionLinkedFiles(ws.workspaceId);

    // Watch ONLY safe subdirectories containing tracked docs or decision-linked files (never lock root dir on Windows).
    for (const rel of [...ws.projectScope.allowedPaths, ...linkedFiles]) {
      const dirRel = dirname(rel);
      if (dirRel && dirRel !== '.' && dirRel !== '/') {
        subDirs.add(join(ws.realRootPath, dirRel));
        const parentRel = dirname(dirRel);
        if (parentRel && parentRel !== '.' && parentRel !== '/') {
          subDirs.add(join(ws.realRootPath, parentRel));
        }
      } else {
        rootLevelFiles.push(join(ws.realRootPath, rel));
      }
    }

    for (const d of subDirs) {
      if (existsSync(d) && this.isSafeWatchDir(d, ws.realRootPath)) watchTargets.push(d);
    }

    if (ws.projectScope.allowGit) {
      const dirs = resolveGitAdminDirsPureNode(ws.realRootPath);
      if (dirs.ok && existsSync(dirs.gitDir) && this.isSafeWatchDir(dirs.gitDir)) {
        watchTargets.push(dirs.gitDir);
      }
    }

    return {
      watchTargets: [...new Set(watchTargets)],
      rootLevelFiles: [...new Set(rootLevelFiles)],
    };
  }

  private attachWatchers(ws: WorkspaceRecord, slot: ActiveWatcherSlot): void {
    for (const w of slot.watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    slot.watchers = [];
    for (const rf of slot.watchedRootFiles) {
      try { unwatchFile(rf.filePath, rf.listener); } catch { /* ignore */ }
    }
    slot.watchedRootFiles = [];

    const { watchTargets, rootLevelFiles } = this.collectExpectedWatchDirs(ws);
    slot.expectedWatcherCount = watchTargets.length;

    const onEvent = () => {
      if (this.closed) return;
      const active = this.slots.get(ws.workspaceId);
      if (!active || active.authGeneration !== slot.authGeneration) return;
      const nowMs = Date.now();
      if (nowMs - active.lastSignalRecordedMs >= this.defaultDebounceMs) {
        active.lastSignalRecordedMs = nowMs;
        this.store.recordSignal(ws.workspaceId, slot.authGeneration);
      }
      this.scheduleDebouncedScan(active);
    };

    for (const dir of watchTargets) {
      try {
        const watcher = watch(dir, { persistent: false }, onEvent);
        watcher.on('error', () => {
          slot.watchers = slot.watchers.filter((w) => w !== watcher);
          try { watcher.close(); } catch { /* ignore */ }
          onEvent();
        });
        slot.watchers.push(watcher);
      } catch {
        // Periodic timer still covers unavailable watchers
      }
    }

    for (const filePath of rootLevelFiles) {
      try {
        const listener = () => onEvent();
        watchFile(filePath, { persistent: false, interval: Math.min(slot.pollIntervalMs, 1500) }, listener);
        slot.watchedRootFiles.push({ filePath, listener });
      } catch {
        // ignore
      }
    }
  }

  private scheduleDebouncedScan(slot: ActiveWatcherSlot): void {
    const flush = () => {
      if (slot.debounceTimer) {
        clearTimeout(slot.debounceTimer);
        slot.debounceTimer = undefined;
      }
      if (slot.maxWaitTimer) {
        clearTimeout(slot.maxWaitTimer);
        slot.maxWaitTimer = undefined;
      }
      if (this.closed) return;
      const active = this.slots.get(slot.workspaceId);
      if (!active || active.authGeneration !== slot.authGeneration) return;
      this.reconcileNow(slot.workspaceId, 'watch', slot.authGeneration);
    };

    if (slot.debounceTimer) clearTimeout(slot.debounceTimer);
    slot.debounceTimer = setTimeout(flush, this.defaultDebounceMs);
    if (!slot.maxWaitTimer) {
      slot.maxWaitTimer = setTimeout(flush, this.defaultMaxWaitMs);
    }
  }

  reconcileNow(workspaceId: string, via: CheckVia = 'manual', expectedGeneration?: number): ReconcileResult {
    const ws = this.store.getWorkspace(workspaceId);
    if (!ws) {
      return {
        workspaceId,
        via,
        state: 'unknown',
        reason: 'workspace_not_found',
        snapshotAdded: false,
        decisionsFlaggedForRevisit: 0,
        check: null,
        latestSnapshot: null,
      };
    }

    const gen = expectedGeneration ?? ws.authGeneration;
    if (ws.paused || ws.authGeneration !== gen) {
      return {
        workspaceId,
        via,
        state: 'unknown',
        reason: ws.paused ? 'workspace_paused' : 'stale_generation',
        snapshotAdded: false,
        decisionsFlaggedForRevisit: 0,
        check: null,
        latestSnapshot: this.store.getLatestProjectSnapshot(workspaceId),
      };
    }

    const prevState = ws.lastCheckState;
    const prevReason = ws.lastCheckReason;
    const extraLinkedFiles = this.store.getMonitoredDecisionLinkedFiles(workspaceId);
    const outcome = readProjectScopeDoubleCheck(ws.rootPath, ws.realRootPath, ws.projectScope, extraLinkedFiles);
    const result = this.store.applyProjectReconcileRead(workspaceId, gen, via, outcome);

    if (result.state === 'readable') {
      const active = this.slots.get(workspaceId);
      if (active && active.notificationsEnabled) {
        const refreshed = this.store.getWorkspace(workspaceId);
        if (refreshed && !refreshed.paused) {
          const { watchTargets } = this.collectExpectedWatchDirs(refreshed);
          const needsReattach =
            (active.expectedWatcherCount > 0 && active.watchers.length < active.expectedWatcherCount) ||
            watchTargets.length > active.expectedWatcherCount;
          if (needsReattach) {
            this.attachWatchers(refreshed, active);
          }
        }
      }
    }

    const materiallyChanged =
      via === 'manual' ||
      via === 'start' ||
      result.snapshotAdded ||
      result.decisionsFlaggedForRevisit > 0 ||
      result.state !== prevState ||
      result.reason !== prevReason;

    if (this.onChanged && materiallyChanged) {
      this.onChanged(result);
    }
    return result;
  }

  stopWorkspace(workspaceId: string): void {
    const slot = this.slots.get(workspaceId);
    if (!slot) return;
    this.slots.delete(workspaceId);
    if (slot.debounceTimer) clearTimeout(slot.debounceTimer);
    if (slot.maxWaitTimer) clearTimeout(slot.maxWaitTimer);
    if (slot.pollTimer) clearInterval(slot.pollTimer);
    for (const watcher of slot.watchers) {
      try { watcher.close(); } catch { /* ignore */ }
    }
    slot.watchers = [];
    for (const rf of slot.watchedRootFiles) {
      try { unwatchFile(rf.filePath, rf.listener); } catch { /* ignore */ }
    }
    slot.watchedRootFiles = [];
  }

  closeAll(): void {
    if (this.closed) return;
    this.closed = true;
    for (const workspaceId of [...this.slots.keys()]) {
      this.stopWorkspace(workspaceId);
    }
  }
}
