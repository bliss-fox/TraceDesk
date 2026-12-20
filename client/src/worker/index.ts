import { buildSanitizedHandoffRequest, diffSnapshots } from '../core/domain.js';
import { diffProjectSnapshots } from '../core/project-adapters.js';
import { previewProjectScope } from '../core/project-scope.js';
import { WorkspaceReconciler } from '../core/reconciler.js';
import { readAuthorizedEvidencePreview } from '../core/scope.js';
import { TraceDeskStore } from '../core/store.js';
import type {
  WorkerEvent,
  WorkerInitParams,
  WorkerMethod,
  WorkerMethodMap,
  WorkerReadyPayload,
  WorkerRequest,
  WorkerResponse,
} from './protocol.js';

interface ParentPortLike {
  on(event: 'message', listener: (ev: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

const port = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (!port) {
  throw new Error('tracedesk-worker must be launched via Electron utilityProcess.fork');
}

let store: TraceDeskStore | null = null;
let reconciler: WorkspaceReconciler | null = null;
let config: WorkerInitParams | null = null;

function requireInit(): { store: TraceDeskStore; reconciler: WorkspaceReconciler; config: WorkerInitParams } {
  if (!store || !reconciler || !config) {
    throw new Error('worker_not_initialized');
  }
  return { store, reconciler, config };
}

function buildReadyPayload(s: TraceDeskStore): WorkerReadyPayload {
  const sqliteInfo = s.getSqliteInfo();
  return {
    pid: process.pid,
    nodeVersion: process.versions.node,
    sqliteVersion: sqliteInfo.sqliteVersion,
    journalMode: sqliteInfo.journalMode,
    backup: s.getBackupStatus(),
    workspaces: s.buildWorkspaceSummaries(),
  };
}

function startFreshReconciler(s: TraceDeskStore, cfg: WorkerInitParams): WorkspaceReconciler {
  const r = new WorkspaceReconciler(s, {
    debounceMs: cfg.debounceMs ?? 250,
    maxWaitMs: cfg.maxWaitMs ?? 2000,
    pollIntervalMs: cfg.pollIntervalMs ?? 60_000,
    notificationsEnabled: true,
    onChanged: (res) => {
      emitStateChanged(`reconcile:${res.via}`, res.workspaceId);
    },
  });
  r.startAllActive();
  return r;
}

function emitStateChanged(reason: string, workspaceId?: string): void {
  if (!store) return;
  const msg: WorkerEvent = {
    event: 'state_changed',
    payload: {
      reason,
      workspaceId,
      backup: store.getBackupStatus(),
      workspaces: store.buildWorkspaceSummaries(),
    },
  };
  port!.postMessage(msg);
}

function dispatch<M extends WorkerMethod>(
  method: M,
  params: WorkerMethodMap[M]['params'],
): WorkerMethodMap[M]['result'] {
  switch (method) {
    case 'init': {
      const p = params as WorkerInitParams;
      if (reconciler) {
        reconciler.closeAll();
        reconciler = null;
      }
      if (store) {
        store.close();
        store = null;
      }
      // Always persist config BEFORE opening DB so cold backup listing/restore still works if DB is corrupted.
      config = p;
      store = new TraceDeskStore(p.dbPath);
      reconciler = startFreshReconciler(store, p);
      return buildReadyPayload(store) as WorkerMethodMap[M]['result'];
    }

    case 'getState': {
      const { store: s } = requireInit();
      return {
        backup: s.getBackupStatus(),
        workspaces: s.buildWorkspaceSummaries(),
      } as WorkerMethodMap[M]['result'];
    }

    case 'authorizeWorkspace': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['authorizeWorkspace']['params'];
      const workspace = s.authorizeWorkspace(p.rootPath, p.label, {
        notificationsEnabled: p.notificationsEnabled,
        pollIntervalMs: p.pollIntervalMs,
      });
      const initialCheck = r.startWorkspace(workspace.workspaceId, {
        pollIntervalMs: p.pollIntervalMs,
        notificationsEnabled: p.notificationsEnabled,
      });
      emitStateChanged('authorize_workspace', workspace.workspaceId);
      return {
        workspace: s.getWorkspace(workspace.workspaceId)!,
        initialCheck,
      } as WorkerMethodMap[M]['result'];
    }

    case 'previewProjectScope': {
      const p = params as WorkerMethodMap['previewProjectScope']['params'];
      return previewProjectScope(p.rootPath) as WorkerMethodMap[M]['result'];
    }

    case 'previewExistingProjectScope': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['previewExistingProjectScope']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || ws.workspaceKind !== 'project_p2') throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');
      return previewProjectScope(ws.rootPath) as WorkerMethodMap[M]['result'];
    }

    case 'authorizeProjectWorkspace': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['authorizeProjectWorkspace']['params'];
      const workspace = s.authorizeProjectWorkspace({
        rootPath: p.rootPath,
        label: p.label,
        sourceClass: p.sourceClass,
        profile: p.profile,
        allowedPaths: p.allowedPaths,
        manualMappings: p.manualMappings,
        permissions: p.permissions,
        notificationsEnabled: p.notificationsEnabled,
        pollIntervalMs: p.pollIntervalMs,
      });
      const initialCheck = r.startWorkspace(workspace.workspaceId, {
        pollIntervalMs: p.pollIntervalMs,
        notificationsEnabled: p.notificationsEnabled,
      });
      emitStateChanged('authorize_project_workspace', workspace.workspaceId);
      return {
        workspace: s.getWorkspace(workspace.workspaceId)!,
        initialCheck,
      } as WorkerMethodMap[M]['result'];
    }

    case 'updateProjectScope': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['updateProjectScope']['params'];
      r.stopWorkspace(p.workspaceId);
      const workspace = s.updateProjectScope(p.workspaceId, {
        profile: p.profile,
        sourceClass: p.sourceClass,
        allowedPaths: p.allowedPaths,
        manualMappings: p.manualMappings,
        permissions: p.permissions,
      });
      const recheck = workspace.paused
        ? {
            workspaceId: workspace.workspaceId,
            authGeneration: workspace.authGeneration,
            via: 'manual' as const,
            state: 'unknown' as const,
            reason: 'workspace_paused',
            added: false,
            discardedStaleGeneration: false,
            check: null,
            lastReview: null,
            lastProjectSnapshot: s.listProjectSnapshots(workspace.workspaceId).at(-1) ?? null,
          }
        : r.startWorkspace(workspace.workspaceId);
      emitStateChanged('project_scope_updated', workspace.workspaceId);
      return {
        workspace: s.getWorkspace(workspace.workspaceId)!,
        recheck,
      } as WorkerMethodMap[M]['result'];
    }

    case 'listProjectSnapshots': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['listProjectSnapshots']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return [] as WorkerMethodMap[M]['result'];
      }
      return s.listProjectSnapshots(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'getProjectSnapshot': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['getProjectSnapshot']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return null as WorkerMethodMap[M]['result'];
      }
      return s.getProjectSnapshotById(p.workspaceId, p.snapshotId) as WorkerMethodMap[M]['result'];
    }

    case 'diffProjectSnapshots': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['diffProjectSnapshots']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return null as WorkerMethodMap[M]['result'];
      }
      const after = s.getProjectSnapshotById(p.workspaceId, p.afterId);
      if (!after) return null as WorkerMethodMap[M]['result'];
      const before = p.beforeId !== null ? s.getProjectSnapshotById(p.workspaceId, p.beforeId) : null;
      return diffProjectSnapshots(before, after) as WorkerMethodMap[M]['result'];
    }

    case 'getProjectEvidence': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['getProjectEvidence']['params'];
      return s.getProjectSnapshotEvidence(p) as WorkerMethodMap[M]['result'];
    }

    case 'listProjectConfirmations': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['listProjectConfirmations']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return [] as WorkerMethodMap[M]['result'];
      }
      return s.listProjectConfirmations(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'saveProjectConfirmation': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['saveProjectConfirmation']['params'];
      const record = s.saveProjectConfirmation(p);
      emitStateChanged('project_confirmation_saved', p.workspaceId);
      return record as WorkerMethodMap[M]['result'];
    }

    case 'revokeProjectConfirmation': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['revokeProjectConfirmation']['params'];
      const record = s.revokeProjectConfirmation(p.workspaceId, p.confirmationId);
      emitStateChanged('project_confirmation_revoked', p.workspaceId);
      return record as WorkerMethodMap[M]['result'];
    }

    case 'reauthorizeWorkspace': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['reauthorizeWorkspace']['params'];
      const workspace = s.reauthorizeWorkspace(p.workspaceId, p.rootPath);
      const initialCheck = r.startWorkspace(workspace.workspaceId);
      emitStateChanged('reauthorize_workspace', workspace.workspaceId);
      return {
        workspace: s.getWorkspace(workspace.workspaceId)!,
        initialCheck,
      } as WorkerMethodMap[M]['result'];
    }

    case 'reconcileNow': {
      const { reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['reconcileNow']['params'];
      return r.reconcileNow(p.workspaceId, 'manual') as WorkerMethodMap[M]['result'];
    }

    case 'reconfigureWorkspace': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['reconfigureWorkspace']['params'];
      s.updateWatchPolicy(p.workspaceId, {
        pollIntervalMs: p.pollIntervalMs,
        notificationsEnabled: p.notificationsEnabled,
      });
      r.reconfigureWorkspace(p.workspaceId, {
        pollIntervalMs: p.pollIntervalMs,
        notificationsEnabled: p.notificationsEnabled,
      });
      return { ok: true } as WorkerMethodMap[M]['result'];
    }

    case 'setPaused': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['setPaused']['params'];
      if (p.paused) {
        r.stopWorkspace(p.workspaceId);
        const ws = s.setPaused(p.workspaceId, true);
        emitStateChanged('workspace_paused', p.workspaceId);
        return ws as WorkerMethodMap[M]['result'];
      }
      const ws = s.setPaused(p.workspaceId, false);
      r.startWorkspace(p.workspaceId);
      emitStateChanged('workspace_resumed', p.workspaceId);
      return (s.getWorkspace(ws.workspaceId) ?? ws) as WorkerMethodMap[M]['result'];
    }

    case 'revokeWorkspace': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['revokeWorkspace']['params'];
      r.stopWorkspace(p.workspaceId);
      const ws = s.revokeWorkspace(p.workspaceId, p.retainSanitized);
      emitStateChanged('workspace_revoked', p.workspaceId);
      return ws as WorkerMethodMap[M]['result'];
    }

    case 'listReviews': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['listReviews']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return [] as WorkerMethodMap[M]['result'];
      }
      return s.listReviews(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'getReview': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['getReview']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return null as WorkerMethodMap[M]['result'];
      }
      return s.getReviewById(p.workspaceId, p.reviewId) as WorkerMethodMap[M]['result'];
    }

    case 'diffReviews': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['diffReviews']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return null as WorkerMethodMap[M]['result'];
      }
      const after = s.getReviewById(p.workspaceId, p.afterId);
      if (!after) return null as WorkerMethodMap[M]['result'];
      const before = p.beforeId !== null ? s.getReviewById(p.workspaceId, p.beforeId) : null;
      return diffSnapshots(before, after) as WorkerMethodMap[M]['result'];
    }

    case 'listChecks': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['listChecks']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return [] as WorkerMethodMap[M]['result'];
      }
      return s.listChecks(p.workspaceId, p.limit ?? 100) as WorkerMethodMap[M]['result'];
    }

    case 'listDecisions': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['listDecisions']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return [] as WorkerMethodMap[M]['result'];
      }
      return s.listDecisions(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'getEvidenceFile': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['getEvidenceFile']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws) {
        return {
          workspaceId: p.workspaceId,
          relativePath: p.relativePath,
          readable: false,
          sha256: null,
          sizeBytes: null,
          contentPreview: null,
          truncated: false,
          reason: 'workspace_not_found',
        } as WorkerMethodMap[M]['result'];
      }
      if (ws.revoked) {
        return {
          workspaceId: p.workspaceId,
          relativePath: p.relativePath,
          readable: false,
          sha256: null,
          sizeBytes: null,
          contentPreview: null,
          truncated: false,
          reason: 'workspace_revoked',
        } as WorkerMethodMap[M]['result'];
      }
      if (ws.reauthRequired) {
        return {
          workspaceId: p.workspaceId,
          relativePath: p.relativePath,
          readable: false,
          sha256: null,
          sizeBytes: null,
          contentPreview: null,
          truncated: false,
          reason: 'reauth_required',
        } as WorkerMethodMap[M]['result'];
      }
      return readAuthorizedEvidencePreview(
        ws.workspaceId,
        ws.rootPath,
        ws.realRootPath,
        p.relativePath,
      ) as WorkerMethodMap[M]['result'];
    }

    case 'saveDecisionDraft': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['saveDecisionDraft']['params'];
      const draft = s.saveDecisionDraft(p);
      emitStateChanged('draft_saved', p.workspaceId);
      return draft as WorkerMethodMap[M]['result'];
    }

    case 'commitDecision': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['commitDecision']['params'];
      const result = s.commitDecision(p, () => r.reconcileNow(p.workspaceId, 'pre-decision'));
      emitStateChanged(result.ok ? 'decision_committed' : 'decision_rejected', p.workspaceId);
      return result as WorkerMethodMap[M]['result'];
    }

    case 'exportHandoffRequest': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['exportHandoffRequest']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        throw new Error('workspace_unavailable');
      }
      const review = s.getReviewById(p.workspaceId, p.reviewId);
      if (!review) throw new Error('review_not_found');
      const decisions = s.listDecisions(p.workspaceId);
      return {
        markdown: buildSanitizedHandoffRequest(ws, review, decisions),
      } as WorkerMethodMap[M]['result'];
    }

    case 'createBackup': {
      const { store: s, config: cfg } = requireInit();
      const p = params as WorkerMethodMap['createBackup']['params'];
      const dir = p?.backupDir || cfg.backupDir;
      const out = s.createAndVerifyBackup(dir, cfg.appVersion, cfg.electronVersion);
      const status = s.getBackupStatus();
      emitStateChanged('backup_verified');
      return { ...out, status } as WorkerMethodMap[M]['result'];
    }

    case 'listBackups': {
      if (!config) throw new Error('worker_not_configured');
      const p = params as WorkerMethodMap['listBackups']['params'];
      return TraceDeskStore.listBackups(p?.backupDir || config.backupDir) as WorkerMethodMap[M]['result'];
    }

    case 'verifyBackup': {
      const p = params as WorkerMethodMap['verifyBackup']['params'];
      return TraceDeskStore.verifyBackupArtifact(
        p.backupPath,
        p.manifestPath,
      ) as WorkerMethodMap[M]['result'];
    }

    case 'restoreBackup': {
      if (!config) throw new Error('worker_not_configured');
      const p = params as WorkerMethodMap['restoreBackup']['params'];

      // Verify backup artifact BEFORE closing any live reconciler/store (fixes HIGH-1).
      const verified = TraceDeskStore.verifyBackupArtifact(p.backupPath, p.manifestPath);
      if (!verified.ok) {
        return verified as WorkerMethodMap[M]['result'];
      }

      if (!store) {
        // Cold recovery path when primary DB was corrupted at startup (fixes STOP-SHIP-3).
        const cold = TraceDeskStore.restoreColdFromVerifiedBackup(
          config.dbPath,
          p.backupPath,
          p.manifestPath,
        );
        if (!cold.ok) return cold as WorkerMethodMap[M]['result'];
        store = new TraceDeskStore(config.dbPath);
        reconciler = startFreshReconciler(store, config);
        const ready = buildReadyPayload(store);
        emitStateChanged('backup_restored');
        return { ok: true, manifest: cold.manifest, ready } as WorkerMethodMap[M]['result'];
      }

      const activeStore = store;
      if (reconciler) {
        reconciler.closeAll();
        reconciler = null;
      }
      try {
        const res = activeStore.restoreFromVerifiedBackup(p.backupPath, p.manifestPath);
        if (!res.ok) {
          return res as WorkerMethodMap[M]['result'];
        }
        reconciler = startFreshReconciler(activeStore, config);
        const ready = buildReadyPayload(activeStore);
        emitStateChanged('backup_restored');
        return { ok: true, manifest: res.manifest, ready } as WorkerMethodMap[M]['result'];
      } finally {
        // Guarantee reconciler is never left closed/bricked if restore threw unexpectedly.
        if (store && !reconciler) {
          reconciler = startFreshReconciler(store, config);
        }
      }
    }

    case 'rebuildHead': {
      const { store: s } = requireInit();
      s.rebuildCurrentHead();
      emitStateChanged('head_rebuilt');
      return { ok: true } as WorkerMethodMap[M]['result'];
    }

    case 'shutdown': {
      if (reconciler) reconciler.closeAll();
      if (store) store.close();
      reconciler = null;
      store = null;
      setImmediate(() => process.exit(0));
      return { ok: true } as WorkerMethodMap[M]['result'];
    }

    default:
      throw new Error(`unknown_worker_method:${String(method)}`);
  }
}

port.on('message', (ev: { data: unknown }) => {
  const req = ev.data as WorkerRequest;
  if (!req || typeof req.id !== 'string' || typeof req.method !== 'string') return;
  try {
    const result = dispatch(req.method, req.params);
    const resp: WorkerResponse = { id: req.id, ok: true, result };
    port.postMessage(resp);
  } catch (err) {
    const resp: WorkerResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    port.postMessage(resp);
  }
});

process.on('SIGTERM', () => {
  try {
    if (reconciler) reconciler.closeAll();
    if (store) store.close();
  } finally {
    process.exit(0);
  }
});
