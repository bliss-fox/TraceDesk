import { existsSync, lstatSync, unwatchFile, watch, watchFile, type FSWatcher } from 'node:fs';
import { dirname, join } from 'node:path';
import { readProjectScopeDoubleCheck } from './project-scope.js';
import { inspectGitWorktree, readScopeDoubleCheck } from './scope.js';
import type { TraceDeskStore } from './store.js';
import type { CheckVia, ReconcileResult, WorkspaceRecord } from './types.js';
import { evaluateProjectWorktreeDoubleCheck } from './worktree-domain.js';

export type ReconcilerOptions = {
  debounceMs?: number;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  notificationsEnabled?: boolean;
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
  private readonly defaultPollIntervalMs: number;
  private readonly defaultNotificationsEnabled: boolean;
  private readonly onChanged?: (result: ReconcileResult) => void;
  private closed = false;

  constructor(store: TraceDeskStore, options: ReconcilerOptions = {}) {
    this.store = store;
    this.defaultDebounceMs = options.debounceMs ?? 250;
    this.defaultMaxWaitMs = options.maxWaitMs ?? 2000;
    this.defaultPollIntervalMs = options.pollIntervalMs ?? 60_000;
    this.defaultNotificationsEnabled = options.notificationsEnabled ?? true;
    this.onChanged = options.onChanged;
  }

  startAllActive(): ReconcileResult[] {
    const results: ReconcileResult[] = [];
    for (const ws of this.store.listWorkspaces()) {
      if (!ws.revoked && !ws.paused && !ws.reauthRequired) {
        results.push(this.startWorkspace(ws.workspaceId));
      }
    }
    return results;
  }

  startWorkspace(
    workspaceId: string,
    overrides?: { pollIntervalMs?: number; notificationsEnabled?: boolean },
  ): ReconcileResult {
    if (this.closed) throw new Error('reconciler_closed');
    this.stopWorkspace(workspaceId);

    const ws = this.store.getWorkspace(workspaceId);
    if (!ws || ws.revoked || ws.paused || ws.reauthRequired) {
      return {
        workspaceId,
        authGeneration: ws?.authGeneration ?? 0,
        via: 'start',
        state: 'unknown',
        reason: ws?.revoked
          ? 'workspace_revoked'
          : ws?.reauthRequired
            ? 'reauth_required'
            : ws?.paused
              ? 'workspace_paused'
              : 'workspace_not_found',
        added: false,
        discardedStaleGeneration: true,
        check: null,
        lastReview: null,
      };
    }

    const notificationsEnabled =
      overrides?.notificationsEnabled ?? (this.defaultNotificationsEnabled && ws.notificationsEnabled);
    const pollIntervalMs =
      overrides?.pollIntervalMs ?? ws.pollIntervalMs ?? this.defaultPollIntervalMs;

    const slot: ActiveWatcherSlot = {
      workspaceId: ws.workspaceId,
      authGeneration: ws.authGeneration,
      watchers: [],
      watchedRootFiles: [],
      expectedWatcherCount: 0,
      lastSignalRecordedMs: 0,
      notificationsEnabled,
      pollIntervalMs,
    };
    this.slots.set(ws.workspaceId, slot);

    if (notificationsEnabled) {
      this.attachWatchers(ws, slot);
    }

    slot.pollTimer = setInterval(() => {
      if (this.closed) return;
      const currentSlot = this.slots.get(ws.workspaceId);
      if (!currentSlot || currentSlot.authGeneration !== ws.authGeneration) return;
      this.reconcileNow(ws.workspaceId, 'timer', ws.authGeneration);
    }, pollIntervalMs);

    return this.reconcileNow(ws.workspaceId, 'start', ws.authGeneration);
  }

  reconfigureWorkspace(
    workspaceId: string,
    overrides: { pollIntervalMs?: number; notificationsEnabled?: boolean },
  ): void {
    const ws = this.store.getWorkspace(workspaceId);
    if (!ws || ws.revoked || ws.paused || ws.reauthRequired) return;
    this.stopWorkspace(workspaceId);
    const slot: ActiveWatcherSlot = {
      workspaceId: ws.workspaceId,
      authGeneration: ws.authGeneration,
      watchers: [],
      watchedRootFiles: [],
      expectedWatcherCount: 0,
      lastSignalRecordedMs: 0,
      notificationsEnabled:
        overrides.notificationsEnabled ?? (this.defaultNotificationsEnabled && ws.notificationsEnabled),
      pollIntervalMs: overrides.pollIntervalMs ?? ws.pollIntervalMs ?? this.defaultPollIntervalMs,
    };
    this.slots.set(ws.workspaceId, slot);
    if (slot.notificationsEnabled) {
      this.attachWatchers(ws, slot);
    }
    slot.pollTimer = setInterval(() => {
      if (this.closed) return;
      const currentSlot = this.slots.get(ws.workspaceId);
      if (!currentSlot || currentSlot.authGeneration !== ws.authGeneration) return;
      this.reconcileNow(ws.workspaceId, 'timer', ws.authGeneration);
    }, slot.pollIntervalMs);
  }

  private isSafeWatchDir(dirPath: string): boolean {
    try {
      const st = lstatSync(dirPath);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  }

  private attachWatchers(ws: WorkspaceRecord, slot: ActiveWatcherSlot): void {
    // Close any lingering handles before (re)attaching.
    for (const w of slot.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    slot.watchers = [];
    for (const rf of slot.watchedRootFiles) {
      try {
        unwatchFile(rf.filePath, rf.listener);
      } catch {
        // ignore
      }
    }
    slot.watchedRootFiles = [];

    const watchTargets: string[] = [];
    const rootLevelFiles: string[] = [];
    if (ws.workspaceKind === 'project_p2' && ws.projectScope) {
      // Watch ONLY safe subdirectories containing approved relative paths (never root itself, to avoid Windows EPERM on root rename).
      const subDirs = new Set<string>();
      for (const rel of ws.projectScope.allowedPaths) {
        const dirRel = dirname(rel);
        if (dirRel && dirRel !== '.' && dirRel !== '/') {
          subDirs.add(join(ws.realRootPath, dirRel));
          const parentRel = dirname(dirRel);
          if (parentRel && parentRel !== '.' && parentRel !== '/') {
            subDirs.add(join(ws.realRootPath, parentRel));
          }
        } else {
          // Fix L-3: Root-level approved files (e.g. STATUS.md) use non-locking stat watchFile so root directory isn't locked on Windows!
          rootLevelFiles.push(join(ws.realRootPath, rel));
        }
      }
      for (const d of subDirs) {
        if (existsSync(d)) watchTargets.push(d);
      }
      if (ws.projectScope.permissions.allowGit) {
        const wt = inspectGitWorktree(ws.realRootPath);
        if (wt.isGitRepo && wt.gitDir && !wt.error && existsSync(wt.gitDir)) {
          watchTargets.push(wt.gitDir);
        }
        // Watch ONLY gitDir of explicitly authorized sibling worktrees (never their root dir, avoiding Windows EPERM!)
        const wtCfg = this.store.getWorktreeConfig(ws.workspaceId);
        for (const sib of wtCfg.authorizedWorktrees) {
          if (sib.reauthRequired || !sib.allowContentRead) continue;
          try {
            const swt = inspectGitWorktree(sib.realRootPath);
            if (swt.isGitRepo && swt.gitDir && !swt.error && existsSync(swt.gitDir)) {
              watchTargets.push(swt.gitDir);
            }
          } catch {
            // ignore offline sibling during watch attach; periodic timer & manual reconcile still cover it
          }
        }
      }
    } else {
      watchTargets.push(
        join(ws.realRootPath, 'Genesis'),
        join(ws.realRootPath, 'ReplayDelta'),
      );
      const manifestsDir = join(ws.realRootPath, 'manifests');
      if (existsSync(manifestsDir)) {
        watchTargets.push(manifestsDir);
      }
      const wt = inspectGitWorktree(ws.realRootPath);
      if (wt.isGitRepo && wt.gitDir && !wt.error && existsSync(wt.gitDir)) {
        watchTargets.push(wt.gitDir);
      }
    }

    const validTargets = [...new Set(watchTargets)].filter((d) => this.isSafeWatchDir(d));
    slot.expectedWatcherCount = validTargets.length;

    const onEvent = () => {
      if (this.closed) return;
      const active = this.slots.get(ws.workspaceId);
      if (!active || active.authGeneration !== slot.authGeneration) return;
      // Throttle synchronous SQLite last_signal_at writes under burst saves.
      const nowMs = Date.now();
      if (nowMs - active.lastSignalRecordedMs >= this.defaultDebounceMs) {
        active.lastSignalRecordedMs = nowMs;
        this.store.recordSignal(ws.workspaceId, slot.authGeneration);
      }
      this.scheduleDebouncedScan(active);
    };

    for (const dir of validTargets) {
      try {
        const watcher = watch(dir, { persistent: false }, onEvent);
        watcher.on('error', () => {
          // Prune dead watcher so subsequent reconcileNow knows to re-attach watchers.
          slot.watchers = slot.watchers.filter((w) => w !== watcher);
          try {
            watcher.close();
          } catch {
            // ignore
          }
          onEvent();
        });
        slot.watchers.push(watcher);
      } catch {
        // Periodic timer still covers missing or unavailable watchers.
      }
    }

    for (const filePath of [...new Set(rootLevelFiles)]) {
      try {
        const listener = () => onEvent();
        watchFile(filePath, { persistent: false, interval: Math.min(slot.pollIntervalMs, 1000) }, listener);
        slot.watchedRootFiles.push({ filePath, listener });
      } catch {
        // Periodic timer still covers unavailable files.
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

  reconcileNow(
    workspaceId: string,
    via: CheckVia = 'manual',
    expectedGeneration?: number,
  ): ReconcileResult {
    const ws = this.store.getWorkspace(workspaceId);
    if (!ws) {
      return {
        workspaceId,
        authGeneration: expectedGeneration ?? 0,
        via,
        state: 'unknown',
        reason: 'workspace_not_found',
        added: false,
        discardedStaleGeneration: true,
        check: null,
        lastReview: null,
      };
    }

    const gen = expectedGeneration ?? ws.authGeneration;
    if (ws.revoked || ws.paused || ws.reauthRequired || ws.authGeneration !== gen) {
      return {
        workspaceId,
        authGeneration: gen,
        via,
        state: 'unknown',
        reason: ws.revoked
          ? 'workspace_revoked'
          : ws.reauthRequired
            ? 'reauth_required'
            : ws.paused
              ? 'workspace_paused'
              : 'stale_generation',
        added: false,
        discardedStaleGeneration: true,
        check: null,
        lastReview: null,
      };
    }

    let result: ReconcileResult;
    if (ws.workspaceKind === 'project_p2') {
      if (!ws.projectScope) {
        result = this.store.applyProjectReconcileRead(workspaceId, gen, via, {
          ok: false,
          reason: 'missing_project_scope',
        });
      } else {
        const outcome = readProjectScopeDoubleCheck(ws.rootPath, ws.realRootPath, ws.projectScope);
        result = this.store.applyProjectReconcileRead(workspaceId, gen, via, outcome);
        if (outcome.ok && !result.discardedStaleGeneration) {
          this.reconcileWorktreeNow(workspaceId, via, gen);
        }
      }
    } else {
      const outcome = readScopeDoubleCheck(ws.rootPath, ws.realRootPath);
      result = this.store.applyReconcileRead(workspaceId, gen, via, outcome);
    }

    // If any watchers died (error / offline dir) and workspace is readable again, re-attach watchers cleanly.
    if (result.state === 'readable' && !result.discardedStaleGeneration) {
      const active = this.slots.get(workspaceId);
      if (
        active &&
        active.notificationsEnabled &&
        (active.watchers.length === 0 || active.watchers.length < active.expectedWatcherCount)
      ) {
        const refreshed = this.store.getWorkspace(workspaceId);
        if (refreshed && !refreshed.revoked && !refreshed.paused) {
          this.attachWatchers(refreshed, active);
        }
      }
    }

    if (!result.discardedStaleGeneration && this.onChanged) {
      this.onChanged(result);
    }
    return result;
  }

  reconcileWorktreeNow(
    workspaceId: string,
    via: CheckVia = 'manual',
    expectedGeneration?: number,
  ) {
    const ws = this.store.getWorkspace(workspaceId);
    if (!ws || ws.workspaceKind !== 'project_p2') return null;
    const gen = expectedGeneration ?? ws.authGeneration;
    if (ws.revoked || ws.paused || ws.reauthRequired || ws.authGeneration !== gen) {
      return null;
    }
    const config = this.store.getWorktreeConfig(workspaceId);
    const latestProjectSnapshot = this.store.listProjectSnapshots(workspaceId).at(-1) ?? null;
    const tasks = this.store.listTasks(workspaceId);
    const bindings = this.store.listTaskBindings(workspaceId);
    const candidates = this.store.listCandidates(workspaceId);
    const runs = this.store.listDeliveryRuns(workspaceId);
    const backupStatus = this.store.getBackupStatus();

    const evaluated = evaluateProjectWorktreeDoubleCheck({
      workspace: ws,
      config,
      latestProjectSnapshot,
      tasks,
      bindings,
      candidates,
      runs,
      backupStatus,
    });
    return this.store.applyWorktreeSnapshot(workspaceId, gen, via, evaluated);
  }

  stopWorkspace(workspaceId: string): void {
    const slot = this.slots.get(workspaceId);
    if (!slot) return;
    this.slots.delete(workspaceId);
    if (slot.debounceTimer) clearTimeout(slot.debounceTimer);
    if (slot.maxWaitTimer) clearTimeout(slot.maxWaitTimer);
    if (slot.pollTimer) clearInterval(slot.pollTimer);
    for (const watcher of slot.watchers) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    slot.watchers = [];
    for (const rf of slot.watchedRootFiles) {
      try {
        unwatchFile(rf.filePath, rf.listener);
      } catch {
        // ignore
      }
    }
    slot.watchedRootFiles = [];
  }

  getActiveWatcherCount(workspaceId?: string): number {
    if (workspaceId) {
      const s = this.slots.get(workspaceId);
      return s ? s.watchers.length + s.watchedRootFiles.length : 0;
    }
    let total = 0;
    for (const s of this.slots.values()) total += s.watchers.length + s.watchedRootFiles.length;
    return total;
  }

  closeAll(): void {
    if (this.closed) return;
    this.closed = true;
    for (const workspaceId of [...this.slots.keys()]) {
      this.stopWorkspace(workspaceId);
    }
  }
}
