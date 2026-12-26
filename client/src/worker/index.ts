import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildGlobalHandoffDigest, buildProjectHandoffBrief } from '../core/handoff-export.js';
import { previewProjectScope } from '../core/project-scope.js';
import { WorkspaceReconciler } from '../core/reconciler.js';
import { TraceDeskStore } from '../core/store.js';
import {
  inspectRepoGitOverview,
  readBoundedCommitPatch,
  readBoundedDirtyFileDiff,
} from '../core/worktree-git.js';
import type {
  WorkerChangeNotice,
  WorkerEvent,
  WorkerInitParams,
  WorkerMethod,
  WorkerMethodMap,
  WorkerReadyPayload,
  WorkerRequest,
  WorkerResponse,
} from './protocol.js';

interface ParentPortLike {
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (!parentPort) {
  throw new Error('tracedesk worker must be launched via Electron utilityProcess.fork');
}

let store: TraceDeskStore | null = null;
let reconciler: WorkspaceReconciler | null = null;
let initConfig: WorkerInitParams | null = null;

function requireInit(): { store: TraceDeskStore; reconciler: WorkspaceReconciler; config: WorkerInitParams } {
  if (!store || !reconciler || !initConfig) {
    throw new Error('worker_not_initialized');
  }
  return { store, reconciler, config: initConfig };
}

/**
 * Safely pauses a workspace's file watchers around mutating DB operations and ALWAYS restores
 * watching in a `finally` block if the workspace still exists and is active.
 */
function withWorkspaceWatchPaused<T>(
  s: TraceDeskStore,
  r: WorkspaceReconciler,
  workspaceId: string,
  fn: () => T,
): T {
  r.stopWorkspace(workspaceId);
  try {
    return fn();
  } finally {
    const ws = s.getWorkspace(workspaceId);
    if (ws && !ws.paused) {
      r.reconfigureWorkspace(workspaceId);
    }
  }
}

function buildReadyPayload(s: TraceDeskStore): WorkerReadyPayload {
  const info = s.getSqliteInfo();
  return {
    pid: process.pid,
    sqliteVersion: info.sqliteVersion,
    journalMode: info.journalMode,
    dbSizeBytes: info.dbSizeBytes,
    backup: s.getBackupStatus(),
    preferences: s.getPreferences(),
    windowBounds: s.getWindowBounds(),
    workspaces: s.buildWorkspaceSummaries(),
    attentionFeed: s.listAttentionFeed(),
  };
}

function emitStateChanged(reason: string, workspaceId?: string, changeNotice?: WorkerChangeNotice): void {
  if (!store) return;
  const info = store.getSqliteInfo();
  const evt: WorkerEvent = {
    event: 'state_changed',
    payload: {
      reason,
      workspaceId,
      backup: store.getBackupStatus(),
      preferences: store.getPreferences(),
      dbSizeBytes: info.dbSizeBytes,
      workspaces: store.buildWorkspaceSummaries(),
      attentionFeed: store.listAttentionFeed(),
      changeNotice,
    },
  };
  parentPort!.postMessage(evt);
}

function startFreshReconciler(s: TraceDeskStore, cfg: WorkerInitParams): WorkspaceReconciler {
  const r = new WorkspaceReconciler(s, {
    debounceMs: cfg.debounceMs ?? 250,
    maxWaitMs: cfg.maxWaitMs ?? 2000,
    pollIntervalMs: cfg.pollIntervalMs ?? s.getPreferences().defaultPollIntervalMs,
    onChanged: (res) => {
      let notice: WorkerChangeNotice | undefined;
      if (res.via !== 'start' && (res.snapshotAdded || res.decisionsFlaggedForRevisit > 0)) {
        const ws = s.getWorkspace(res.workspaceId);
        if (ws && ws.notificationsEnabled) {
          notice = {
            workspaceId: ws.workspaceId,
            workspaceLabel: ws.label,
            snapshotAdded: res.snapshotAdded,
            decisionsFlaggedForRevisit: res.decisionsFlaggedForRevisit,
          };
        }
      }
      emitStateChanged(`reconcile:${res.via}`, res.workspaceId, notice);
    },
  });
  r.startAllActive();
  return r;
}

function dispatch<M extends WorkerMethod>(
  method: M,
  params: WorkerMethodMap[M]['params'],
): WorkerMethodMap[M]['result'] {
  if (method === 'init') {
    const cfg = params as WorkerInitParams;
    initConfig = cfg;
    if (reconciler) {
      reconciler.closeAll();
      reconciler = null;
    }
    if (store) {
      store.close();
      store = null;
    }
    store = new TraceDeskStore(cfg.dbPath, {
      preUpgradeBackupDir: cfg.backupDir,
      appVersion: cfg.appVersion,
      electronVersion: cfg.electronVersion,
    });
    reconciler = startFreshReconciler(store, cfg);
    return buildReadyPayload(store) as WorkerMethodMap[M]['result'];
  }

  if (method === 'listBackups') {
    if (!initConfig) throw new Error('worker_not_initialized');
    return TraceDeskStore.listBackups(initConfig.backupDir) as WorkerMethodMap[M]['result'];
  }

  if (method === 'restoreBackup') {
    if (!initConfig) throw new Error('worker_not_initialized');
    const p = params as WorkerMethodMap['restoreBackup']['params'];
    const staged = TraceDeskStore.stageAndVerifyBackup(p.backupPath, p.manifestPath, dirname(initConfig.dbPath));
    if (!staged.ok) return staged as WorkerMethodMap[M]['result'];
    const preflightOpts = {
      preUpgradeBackupDir: initConfig.backupDir,
      appVersion: initConfig.appVersion,
      electronVersion: initConfig.electronVersion,
    };
    try {
      if (reconciler) {
        reconciler.closeAll();
        reconciler = null;
      }
      if (store) {
        const res = store.restoreFromVerifiedBackup(
          p.backupPath,
          p.manifestPath,
          {
            manifest: staged.manifest,
            stagedPath: staged.stagedPath,
          },
          preflightOpts,
        );
        if (!res.ok) {
          reconciler = startFreshReconciler(store, initConfig);
          return res as WorkerMethodMap[M]['result'];
        }
        reconciler = startFreshReconciler(store, initConfig);
        const ready = buildReadyPayload(store);
        emitStateChanged('backup_restored');
        return { ok: true, manifest: res.manifest, ready } as WorkerMethodMap[M]['result'];
      }
      const cold = TraceDeskStore.restoreColdFromVerifiedBackup(
        initConfig.dbPath,
        p.backupPath,
        p.manifestPath,
        {
          manifest: staged.manifest,
          stagedPath: staged.stagedPath,
        },
        preflightOpts,
      );
      if (!cold.ok) return cold as WorkerMethodMap[M]['result'];
      store = new TraceDeskStore(initConfig.dbPath, preflightOpts);
      reconciler = startFreshReconciler(store, initConfig);
      const ready = buildReadyPayload(store);
      emitStateChanged('backup_restored_cold');
      return { ok: true, manifest: cold.manifest, ready } as WorkerMethodMap[M]['result'];
    } finally {
      if (existsSync(staged.stagedPath)) {
        try { rmSync(staged.stagedPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  if (method === 'shutdown') {
    if (reconciler) {
      reconciler.closeAll();
      reconciler = null;
    }
    if (store) {
      store.close();
      store = null;
    }
    setImmediate(() => process.exit(0));
    return { ok: true } as WorkerMethodMap[M]['result'];
  }

  const { store: s, reconciler: r, config: cfg } = requireInit();

  switch (method) {
    case 'getState': {
      const info = s.getSqliteInfo();
      return {
        backup: s.getBackupStatus(),
        preferences: s.getPreferences(),
        dbSizeBytes: info.dbSizeBytes,
        workspaces: s.buildWorkspaceSummaries(),
        attentionFeed: s.listAttentionFeed(),
      } as WorkerMethodMap[M]['result'];
    }

    case 'previewProjectScope': {
      const p = params as WorkerMethodMap['previewProjectScope']['params'];
      return previewProjectScope(p.rootPath) as WorkerMethodMap[M]['result'];
    }

    case 'previewWorkspaceScope': {
      const p = params as WorkerMethodMap['previewWorkspaceScope']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws) throw new Error(`workspace_not_found:${p.workspaceId}`);
      return previewProjectScope(ws.rootPath) as WorkerMethodMap[M]['result'];
    }

    case 'addProject': {
      const p = params as WorkerMethodMap['addProject']['params'];
      const ws = s.addWorkspace(p);
      const initialReconcile = r.startWorkspace(ws.workspaceId);
      emitStateChanged('project_added', ws.workspaceId);
      return { workspace: s.getWorkspace(ws.workspaceId)!, initialReconcile } as WorkerMethodMap[M]['result'];
    }

    case 'updateProjectScope': {
      const p = params as WorkerMethodMap['updateProjectScope']['params'];
      const updated = withWorkspaceWatchPaused(s, r, p.workspaceId, () => s.updateProjectScope(p.workspaceId, p));
      const reconcile = !updated.paused ? r.reconcileNow(p.workspaceId, 'manual', updated.authGeneration) : null;
      emitStateChanged('project_scope_updated', p.workspaceId);
      return { workspace: s.getWorkspace(p.workspaceId)!, reconcile } as WorkerMethodMap[M]['result'];
    }

    case 'renameWorkspace': {
      const p = params as WorkerMethodMap['renameWorkspace']['params'];
      const updated = s.renameWorkspace(p.workspaceId, p.label);
      emitStateChanged('workspace_renamed', p.workspaceId);
      return updated as WorkerMethodMap[M]['result'];
    }

    case 'pinWorkspace': {
      const p = params as WorkerMethodMap['pinWorkspace']['params'];
      const updated = s.pinWorkspace(p.workspaceId, p.pinned);
      emitStateChanged('workspace_pinned', p.workspaceId);
      return updated as WorkerMethodMap[M]['result'];
    }

    case 'setPaused': {
      const p = params as WorkerMethodMap['setPaused']['params'];
      const updated = s.setPaused(p.workspaceId, p.paused);
      if (p.paused) {
        r.stopWorkspace(p.workspaceId);
      } else {
        r.startWorkspace(p.workspaceId);
      }
      emitStateChanged(p.paused ? 'workspace_paused' : 'workspace_resumed', p.workspaceId);
      return updated as WorkerMethodMap[M]['result'];
    }

    case 'removeWorkspace': {
      const p = params as WorkerMethodMap['removeWorkspace']['params'];
      r.stopWorkspace(p.workspaceId);
      const ok = s.removeWorkspace(p.workspaceId);
      emitStateChanged('workspace_removed', p.workspaceId);
      return { ok } as WorkerMethodMap[M]['result'];
    }

    case 'reconcileNow': {
      const p = params as WorkerMethodMap['reconcileNow']['params'];
      return r.reconcileNow(p.workspaceId, 'manual') as WorkerMethodMap[M]['result'];
    }

    case 'reconcileAll': {
      const results = s
        .listWorkspaces()
        .filter((w) => !w.paused)
        .map((w) => r.reconcileNow(w.workspaceId, 'manual'));
      return results as WorkerMethodMap[M]['result'];
    }

    case 'listSnapshots': {
      const p = params as WorkerMethodMap['listSnapshots']['params'];
      return s.listProjectSnapshots(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'pruneSnapshots': {
      const p = params as WorkerMethodMap['pruneSnapshots']['params'];
      const res = s.pruneSnapshots(p.workspaceId, p.keepLatest);
      if (res.deletedCount > 0) emitStateChanged('snapshots_pruned', p.workspaceId);
      return res as WorkerMethodMap[M]['result'];
    }

    case 'listChecks': {
      const p = params as WorkerMethodMap['listChecks']['params'];
      return s.listChecks(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'diffSnapshots': {
      const p = params as WorkerMethodMap['diffSnapshots']['params'];
      return s.diffProjectSnapshots(p) as WorkerMethodMap[M]['result'];
    }

    case 'getDecisionFileReview': {
      const p = params as WorkerMethodMap['getDecisionFileReview']['params'];
      return s.getDecisionFileReview(p) as WorkerMethodMap[M]['result'];
    }

    case 'getEvidence': {
      const p = params as WorkerMethodMap['getEvidence']['params'];
      return s.getProjectSnapshotEvidence(p) as WorkerMethodMap[M]['result'];
    }

    case 'getRepoGitOverview': {
      const p = params as WorkerMethodMap['getRepoGitOverview']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws) throw new Error(`workspace_not_found:${p.workspaceId}`);
      return inspectRepoGitOverview(
        ws.realRootPath,
        ws.projectScope.allowGit,
        p.commitLimit ?? 40,
      ) as WorkerMethodMap[M]['result'];
    }

    case 'getCommitDiff': {
      const p = params as WorkerMethodMap['getCommitDiff']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws) throw new Error(`workspace_not_found:${p.workspaceId}`);
      return readBoundedCommitPatch(
        ws.realRootPath,
        ws.projectScope.allowGit,
        p.oid,
      ) as WorkerMethodMap[M]['result'];
    }

    case 'getDirtyFileDiff': {
      const p = params as WorkerMethodMap['getDirtyFileDiff']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws) throw new Error(`workspace_not_found:${p.workspaceId}`);
      return readBoundedDirtyFileDiff(
        ws.rootPath,
        ws.realRootPath,
        ws.projectScope.allowGit,
        p.relativePath,
      ) as WorkerMethodMap[M]['result'];
    }

    case 'searchGlobal': {
      const p = params as WorkerMethodMap['searchGlobal']['params'];
      return s.searchGlobal(p.query, p.limit) as WorkerMethodMap[M]['result'];
    }

    case 'listTasks': {
      const p = params as WorkerMethodMap['listTasks']['params'];
      return s.listTasks(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'createTask': {
      const p = params as WorkerMethodMap['createTask']['params'];
      const created = s.createTask(p);
      emitStateChanged('task_created', p.workspaceId);
      return created as WorkerMethodMap[M]['result'];
    }

    case 'updateTask': {
      const p = params as WorkerMethodMap['updateTask']['params'];
      const updated = s.updateTask(p);
      emitStateChanged('task_updated', p.workspaceId);
      return updated as WorkerMethodMap[M]['result'];
    }

    case 'deleteTask': {
      const p = params as WorkerMethodMap['deleteTask']['params'];
      const ok = s.deleteTask(p.workspaceId, p.taskId);
      emitStateChanged('task_deleted', p.workspaceId);
      return { ok } as WorkerMethodMap[M]['result'];
    }

    case 'importChecklistTasks': {
      const p = params as WorkerMethodMap['importChecklistTasks']['params'];
      const res = s.importChecklistTasks(p);
      if (res.created.length > 0) emitStateChanged('tasks_batch_imported', p.workspaceId);
      return res as WorkerMethodMap[M]['result'];
    }

    case 'listDecisions': {
      const p = params as WorkerMethodMap['listDecisions']['params'];
      return s.listDecisions(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'createDecision': {
      const p = params as WorkerMethodMap['createDecision']['params'];
      const created = withWorkspaceWatchPaused(s, r, p.workspaceId, () => s.createDecision(p));
      emitStateChanged('decision_created', p.workspaceId);
      return created as WorkerMethodMap[M]['result'];
    }

    case 'updateDecision': {
      const p = params as WorkerMethodMap['updateDecision']['params'];
      const updated = withWorkspaceWatchPaused(s, r, p.workspaceId, () => s.updateDecision(p));
      emitStateChanged('decision_updated', p.workspaceId);
      return updated as WorkerMethodMap[M]['result'];
    }

    case 'deleteDecision': {
      const p = params as WorkerMethodMap['deleteDecision']['params'];
      const ok = withWorkspaceWatchPaused(s, r, p.workspaceId, () => s.deleteDecision(p.workspaceId, p.decisionId));
      emitStateChanged('decision_deleted', p.workspaceId);
      return { ok } as WorkerMethodMap[M]['result'];
    }

    case 'listRuns': {
      const p = params as WorkerMethodMap['listRuns']['params'];
      return s.listRuns(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'listRunLinkRepairs': {
      const p = params as WorkerMethodMap['listRunLinkRepairs']['params'];
      return s.listRunLinkRepairs(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'listLegacyArchive': {
      const p = params as WorkerMethodMap['listLegacyArchive']['params'];
      return s.getLegacyArchive(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'createRun': {
      const p = params as WorkerMethodMap['createRun']['params'];
      const created = s.createRun(p);
      emitStateChanged('run_created', p.workspaceId);
      return created as WorkerMethodMap[M]['result'];
    }

    case 'updateRun': {
      const p = params as WorkerMethodMap['updateRun']['params'];
      const updated = s.updateRun(p);
      emitStateChanged('run_updated', p.workspaceId);
      return updated as WorkerMethodMap[M]['result'];
    }

    case 'markRunResolved': {
      const p = params as WorkerMethodMap['markRunResolved']['params'];
      const updated = s.markRunResolved(p.workspaceId, p.runId, p.resolvedByRunId);
      emitStateChanged('run_updated', p.workspaceId);
      return updated as WorkerMethodMap[M]['result'];
    }

    case 'deleteRun': {
      const p = params as WorkerMethodMap['deleteRun']['params'];
      const ok = s.deleteRun(p.workspaceId, p.runId);
      emitStateChanged('run_deleted', p.workspaceId);
      return { ok } as WorkerMethodMap[M]['result'];
    }

    case 'buildHandoffBrief': {
      const p = params as WorkerMethodMap['buildHandoffBrief']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws) throw new Error(`workspace_not_found:${p.workspaceId}`);
      const snaps = s.listProjectSnapshots(p.workspaceId);
      const latestSnapshot = snaps.at(-1) ?? null;
      const prevSnapshot = snaps.length >= 2 ? snaps[snaps.length - 2] : null;
      const recentDiff =
        latestSnapshot && prevSnapshot
          ? s.diffProjectSnapshots({
              workspaceId: p.workspaceId,
              beforeSnapshotId: prevSnapshot.id,
              afterSnapshotId: latestSnapshot.id,
            })
          : null;
      const gitInfo = ws.projectScope.allowGit
        ? inspectRepoGitOverview(ws.realRootPath, true, p.options?.includeRecentCommits === false ? 1 : 10)
        : null;
      const commits =
        gitInfo && (p.options?.includeRecentCommits ?? true) ? gitInfo.commits : [];
      const markdown = buildProjectHandoffBrief({
        workspace: ws,
        latestSnapshot,
        recentDiff,
        commits,
        worktrees: gitInfo?.worktrees,
        tasks: s.listTasks(p.workspaceId),
        decisions: s.listDecisions(p.workspaceId),
        runs: s.listRuns(p.workspaceId),
        legacyArchive: s.getLegacyArchive(p.workspaceId),
        options: p.options,
      });
      return { markdown } as WorkerMethodMap[M]['result'];
    }

    case 'buildGlobalHandoffDigest': {
      const p = params as WorkerMethodMap['buildGlobalHandoffDigest']['params'];
      const summaries = s.buildWorkspaceSummaries();
      const attentionFeed = s.listAttentionFeed(50);
      const tasksByWorkspace = new Map(summaries.map((sm) => [sm.workspace.workspaceId, s.listTasks(sm.workspace.workspaceId)]));
      const decisionsByWorkspace = new Map(
        summaries.map((sm) => [sm.workspace.workspaceId, s.listDecisions(sm.workspace.workspaceId)]),
      );
      const markdown = buildGlobalHandoffDigest({
        summaries,
        attentionFeed,
        tasksByWorkspace,
        decisionsByWorkspace,
        options: p.options,
      });
      return { markdown } as WorkerMethodMap[M]['result'];
    }

    case 'updatePreferences': {
      const p = params as WorkerMethodMap['updatePreferences']['params'];
      const next = s.updatePreferences(p);
      r.setDefaultPollInterval(next.defaultPollIntervalMs);
      emitStateChanged('preferences_updated');
      return next as WorkerMethodMap[M]['result'];
    }

    case 'saveWindowBounds': {
      const p = params as WorkerMethodMap['saveWindowBounds']['params'];
      s.saveWindowBounds(p);
      return { ok: true } as WorkerMethodMap[M]['result'];
    }

    case 'createBackup': {
      const res = s.createAndVerifyBackup(cfg.backupDir, cfg.appVersion, cfg.electronVersion);
      emitStateChanged('backup_created');
      return res as WorkerMethodMap[M]['result'];
    }

    default:
      throw new Error(`unknown_worker_method:${String(method)}`);
  }
}

parentPort.on('message', (event) => {
  const req = event.data as WorkerRequest;
  if (!req || typeof req.id !== 'string' || typeof req.method !== 'string') return;
  let resp: WorkerResponse;
  try {
    const result = dispatch(req.method, req.params);
    resp = { id: req.id, ok: true, result };
  } catch (err) {
    resp = { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  parentPort.postMessage(resp);
});
