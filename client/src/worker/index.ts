import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildSanitizedHandoffRequest, diffSnapshots } from '../core/domain.js';
import { deliveryLookupContext } from '../core/worktree-domain.js';
import { reverseLookupDeliveryFile } from '../core/delivery-verify.js';
import { diffProjectSnapshots } from '../core/project-adapters.js';
import { previewProjectScope } from '../core/project-scope.js';
import { WorkspaceReconciler } from '../core/reconciler.js';
import { readAuthorizedEvidencePreview } from '../core/scope.js';
import { TraceDeskStore } from '../core/store.js';
import {
  compareCommitsInRepo,
  previewWorktreeRegistry,
  resolveSafeGitDirs,
} from '../core/worktree-git.js';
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

/**
 * Stops workspace watchers before a configuration/authorization mutation and ALWAYS
 * restarts them in `finally` if the workspace remains active (even if `fn()` throws a validation error).
 */
function withWorkspaceWatchPaused<T>(
  s: TraceDeskStore,
  r: WorkspaceReconciler,
  workspaceId: string,
  fn: () => T,
): { value: T; recheck: ReturnType<WorkspaceReconciler['startWorkspace']> | null } {
  r.stopWorkspace(workspaceId);
  let value!: T;
  let recheck: ReturnType<WorkspaceReconciler['startWorkspace']> | null = null;
  try {
    value = fn();
  } finally {
    const cur = s.getWorkspace(workspaceId);
    if (cur && !cur.paused && !cur.revoked && !cur.reauthRequired) {
      recheck = r.startWorkspace(workspaceId);
    }
  }
  return { value, recheck };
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
      const { value: workspace, recheck: started } = withWorkspaceWatchPaused(s, r, p.workspaceId, () =>
        s.updateProjectScope(p.workspaceId, {
          profile: p.profile,
          sourceClass: p.sourceClass,
          allowedPaths: p.allowedPaths,
          manualMappings: p.manualMappings,
          permissions: p.permissions,
        }),
      );
      const recheck = started ?? {
        workspaceId: workspace.workspaceId,
        authGeneration: workspace.authGeneration,
        via: 'manual' as const,
        state: 'unknown' as const,
        reason: workspace.paused ? 'workspace_paused' : 'reauth_required',
        added: false,
        discardedStaleGeneration: false,
        check: null,
        lastReview: null,
        lastProjectSnapshot: s.listProjectSnapshots(workspace.workspaceId).at(-1) ?? null,
      };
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
      const { store: s, reconciler: r, config: cfg } = requireInit();
      const p = params as WorkerMethodMap['createBackup']['params'];
      const dir = p?.backupDir || cfg.backupDir;
      const out = s.createAndVerifyBackup(dir, cfg.appVersion, cfg.electronVersion);
      const status = s.getBackupStatus();
      // Refresh active P2 worktree snapshots so `backup:unverified` clears immediately after a verified backup.
      for (const ws of s.listWorkspaces()) {
        if (ws.workspaceKind === 'project_p2' && !ws.revoked && !ws.reauthRequired && !ws.paused) {
          try {
            r.reconcileWorktreeNow(ws.workspaceId, 'manual');
          } catch {
            // non-fatal; backup itself already succeeded
          }
        }
      }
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

      // Single-pass streaming stage & verify BEFORE closing any live reconciler/store.
      const staged = TraceDeskStore.stageAndVerifyBackup(
        p.backupPath,
        p.manifestPath,
        dirname(config.dbPath),
      );
      if (!staged.ok) {
        return staged as WorkerMethodMap[M]['result'];
      }
      const preStaged = { manifest: staged.manifest, stagedPath: staged.stagedPath };

      try {
        if (!store) {
          // Cold recovery path when primary DB was corrupted at startup (fixes STOP-SHIP-3).
          const cold = TraceDeskStore.restoreColdFromVerifiedBackup(
            config.dbPath,
            p.backupPath,
            p.manifestPath,
            preStaged,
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
          const res = activeStore.restoreFromVerifiedBackup(p.backupPath, p.manifestPath, preStaged);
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
      } finally {
        if (existsSync(preStaged.stagedPath)) {
          try {
            rmSync(preStaged.stagedPath, { force: true });
          } catch {
            // ignore
          }
        }
      }
    }

    case 'rebuildHead': {
      const { store: s } = requireInit();
      s.rebuildCurrentHead();
      emitStateChanged('head_rebuilt');
      return { ok: true } as WorkerMethodMap[M]['result'];
    }

    case 'previewWorktreeRegistry': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['previewWorktreeRegistry']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || ws.workspaceKind !== 'project_p2') throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');
      const cfg = s.getWorktreeConfig(p.workspaceId);
      return previewWorktreeRegistry(
        ws.workspaceId,
        ws.rootPath,
        ws.realRootPath,
        Boolean(ws.projectScope?.permissions.allowGit),
        ws.projectScope?.allowedPaths ?? [],
        cfg.authorizedWorktrees,
      ) as WorkerMethodMap[M]['result'];
    }

    case 'getWorktreeConfig': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['getWorktreeConfig']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || ws.workspaceKind !== 'project_p2') throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      return s.getWorktreeConfig(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'saveWorktreeConfig': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['saveWorktreeConfig']['params'];
      const { workspaceId, ...patch } = p;
      const { value: saved } = withWorkspaceWatchPaused(s, r, workspaceId, () =>
        s.saveWorktreeConfig(workspaceId, patch),
      );
      const snap = s.getLatestWorktreeSnapshot(workspaceId);
      emitStateChanged('worktree_config_updated', workspaceId);
      return { config: saved, snapshot: snap } as WorkerMethodMap[M]['result'];
    }

    case 'addAuthorizedWorktree': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['addAuthorizedWorktree']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || ws.workspaceKind !== 'project_p2') throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');
      const primaryDirs = ws.projectScope?.permissions.allowGit ? resolveSafeGitDirs(ws.realRootPath) : null;
      const { value: addedRes } = withWorkspaceWatchPaused(s, r, p.workspaceId, () =>
        s.addAuthorizedWorktree(p.workspaceId, {
          rootPath: p.rootPath,
          alias: p.alias,
          roleHint: p.roleHint,
          allowContentRead: p.allowContentRead,
          allowDeliveryFiles: p.allowDeliveryFiles,
          primaryRepoInstanceId: primaryDirs?.repoInstanceId ?? null,
          registryConstraint: p.registryConstraint,
        }),
      );
      const snap = s.getLatestWorktreeSnapshot(p.workspaceId);
      emitStateChanged('worktree_authorized', p.workspaceId);
      return { ...addedRes, snapshot: snap } as WorkerMethodMap[M]['result'];
    }

    case 'revokeAuthorizedWorktree': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['revokeAuthorizedWorktree']['params'];
      const { value: updatedCfg } = withWorkspaceWatchPaused(s, r, p.workspaceId, () =>
        s.revokeAuthorizedWorktree(p.workspaceId, p.worktreeKey),
      );
      const snap = s.getLatestWorktreeSnapshot(p.workspaceId);
      emitStateChanged('worktree_revoked', p.workspaceId);
      return { config: updatedCfg, snapshot: snap } as WorkerMethodMap[M]['result'];
    }

    case 'reauthorizeSiblingWorktree': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['reauthorizeSiblingWorktree']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || ws.workspaceKind !== 'project_p2') throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('primary_workspace_reauth_required');
      const primaryDirs = ws.projectScope?.permissions.allowGit ? resolveSafeGitDirs(ws.realRootPath) : null;
      const { value: updatedCfg } = withWorkspaceWatchPaused(s, r, p.workspaceId, () =>
        s.reauthorizeSiblingWorktree(
          p.workspaceId,
          p.worktreeKey,
          p.rootPath,
          primaryDirs?.repoInstanceId ?? null,
        ),
      );
      const snap = s.getLatestWorktreeSnapshot(p.workspaceId);
      emitStateChanged('worktree_reauthorized', p.workspaceId);
      return { config: updatedCfg, snapshot: snap } as WorkerMethodMap[M]['result'];
    }

    case 'listWorktreeSnapshots': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['listWorktreeSnapshots']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || (ws.revoked && !ws.retainSanitized)) {
        return [] as WorkerMethodMap[M]['result'];
      }
      return s.listWorktreeSnapshots(p.workspaceId) as WorkerMethodMap[M]['result'];
    }

    case 'reconcileWorktrees': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['reconcileWorktrees']['params'];
      const res = r.reconcileWorktreeNow(p.workspaceId, 'manual');
      emitStateChanged('worktrees_reconciled', p.workspaceId);
      return (res?.snapshot ?? s.getLatestWorktreeSnapshot(p.workspaceId)) as WorkerMethodMap[M]['result'];
    }

    case 'compareCommits': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['compareCommits']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || ws.workspaceKind !== 'project_p2') throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');
      if (!ws.projectScope?.permissions.allowGit) throw new Error('git_not_authorized');
      const dirs = resolveSafeGitDirs(ws.realRootPath);
      if (!dirs.isGitRepo || !dirs.repoInstanceId || dirs.error) {
        throw new Error(dirs.error || 'not_git_repo');
      }
      return compareCommitsInRepo({
        realRootPath: ws.realRootPath,
        overrideArgs: dirs.overrideArgs,
        repoInstanceId: dirs.repoInstanceId,
        baseLabel: p.baseRef,
        baseRef: p.baseRef,
        targetLabel: p.targetRef,
        targetRef: p.targetRef,
        subpaths: p.subpaths,
      }) as WorkerMethodMap[M]['result'];
    }

    case 'reverseLookupDeliveryFile': {
      const { store: s } = requireInit();
      const p = params as WorkerMethodMap['reverseLookupDeliveryFile']['params'];
      const ws = s.getWorkspace(p.workspaceId);
      if (!ws || ws.workspaceKind !== 'project_p2') throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');
      const cfg = s.getWorktreeConfig(p.workspaceId);
      const { target, sources } = deliveryLookupContext(ws, cfg, p.worktreeKey);
      const candidates = s.listCandidates(p.workspaceId);
      const runs = s.listDeliveryRuns(p.workspaceId);
      const receipts = [...cfg.remoteReceipts, ...sources.flatMap((x) => x.remoteReceipts)];
      return reverseLookupDeliveryFile({
        worktree: target,
        relativePath: p.relativePath,
        allowDeliveryFilesGlobal: cfg.allowDeliveryFiles,
        sources,
        candidates,
        runs,
        remoteReceipts: receipts,
      }) as WorkerMethodMap[M]['result'];
    }

    case 'createTask': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['createTask']['params'];
      const { workspaceId, ...rest } = p;
      const task = s.createTask(workspaceId, rest);
      const res = r.reconcileWorktreeNow(workspaceId, 'manual');
      emitStateChanged('task_created', workspaceId);
      return { task, snapshot: res?.snapshot ?? s.getLatestWorktreeSnapshot(workspaceId) } as WorkerMethodMap[M]['result'];
    }

    case 'handoffTaskWriter': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['handoffTaskWriter']['params'];
      const { workspaceId, ...rest } = p;
      const task = s.handoffTaskWriter(workspaceId, rest);
      const res = r.reconcileWorktreeNow(workspaceId, 'manual');
      emitStateChanged('task_writer_handoff', workspaceId);
      return { task, snapshot: res?.snapshot ?? s.getLatestWorktreeSnapshot(workspaceId) } as WorkerMethodMap[M]['result'];
    }

    case 'saveTaskBinding': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['saveTaskBinding']['params'];
      const { workspaceId, ...rest } = p;
      const binding = s.saveTaskBinding(workspaceId, rest);
      const res = r.reconcileWorktreeNow(workspaceId, 'manual');
      emitStateChanged('task_binding_saved', workspaceId);
      return { binding, snapshot: res?.snapshot ?? s.getLatestWorktreeSnapshot(workspaceId) } as WorkerMethodMap[M]['result'];
    }

    case 'undoTaskBinding': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['undoTaskBinding']['params'];
      const binding = s.undoTaskBinding(p.workspaceId, p.bindingId);
      const res = r.reconcileWorktreeNow(p.workspaceId, 'manual');
      emitStateChanged('task_binding_undone', p.workspaceId);
      return { binding, snapshot: res?.snapshot ?? s.getLatestWorktreeSnapshot(p.workspaceId) } as WorkerMethodMap[M]['result'];
    }

    case 'freezeCandidate': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['freezeCandidate']['params'];
      const { workspaceId, ...rest } = p;
      const candidate = s.freezeCandidate(workspaceId, rest);
      const res = r.reconcileWorktreeNow(workspaceId, 'manual');
      emitStateChanged('candidate_frozen', workspaceId);
      return { candidate, snapshot: res?.snapshot ?? s.getLatestWorktreeSnapshot(workspaceId) } as WorkerMethodMap[M]['result'];
    }

    case 'recordDeliveryRun': {
      const { store: s, reconciler: r } = requireInit();
      const p = params as WorkerMethodMap['recordDeliveryRun']['params'];
      const run = s.recordDeliveryRun(p.workspaceId, p.run);
      const res = r.reconcileWorktreeNow(p.workspaceId, 'manual');
      emitStateChanged('delivery_run_recorded', p.workspaceId);
      return { run, snapshot: res?.snapshot ?? s.getLatestWorktreeSnapshot(p.workspaceId) } as WorkerMethodMap[M]['result'];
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
