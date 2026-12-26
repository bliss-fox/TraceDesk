import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { clipboard, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  normalizeRelativePath,
  sanitizeManualMappings,
  validateProjectAllowedPaths,
} from '../core/project-scope.js';
import {
  isPathStrictlyInside,
  normalizeForCompare,
  resolveSafeEntryInScope,
  verifyRootIntegrity,
} from '../core/scope.js';
import { isRegisteredWorktreeOfRepo } from '../core/worktree-git.js';
import type {
  AppPreferences,
  DecisionStatus,
  GlobalDigestOptions,
  HandoffExportOptions,
  ManualDocMapping,
  ProjectScopePreview,
  RunVerdict,
  TaskPriority,
  TaskStatus,
} from '../core/types.js';
import type { WorkerHost } from './worker-host.js';

const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const MAX_TEXT_LEN = 8000;
const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
const VALID_TASK_STATUSES = new Set<TaskStatus>(['open', 'in_progress', 'blocked', 'done', 'archived']);
const VALID_TASK_PRIORITIES = new Set<TaskPriority>(['low', 'normal', 'high']);
const VALID_DECISION_STATUSES = new Set<DecisionStatus>(['active', 'needs_revisit', 'superseded']);
const VALID_RUN_VERDICTS = new Set<RunVerdict>(['pass', 'fail', 'partial']);

const IPC_CHANNELS = [
  'tracedesk:getState',
  'tracedesk:pickFolderForPreview',
  'tracedesk:previewProjectScope',
  'tracedesk:addProject',
  'tracedesk:updateProjectScope',
  'tracedesk:renameWorkspace',
  'tracedesk:pinWorkspace',
  'tracedesk:setPaused',
  'tracedesk:removeWorkspace',
  'tracedesk:reconcileNow',
  'tracedesk:reconcileAll',
  'tracedesk:listSnapshots',
  'tracedesk:pruneSnapshots',
  'tracedesk:listChecks',
  'tracedesk:diffSnapshots',
  'tracedesk:getEvidence',
  'tracedesk:getRepoGitOverview',
  'tracedesk:getCommitDiff',
  'tracedesk:getDirtyFileDiff',
  'tracedesk:searchGlobal',
  'tracedesk:listTasks',
  'tracedesk:createTask',
  'tracedesk:updateTask',
  'tracedesk:deleteTask',
  'tracedesk:importChecklistTasks',
  'tracedesk:listDecisions',
  'tracedesk:createDecision',
  'tracedesk:updateDecision',
  'tracedesk:deleteDecision',
  'tracedesk:listRuns',
  'tracedesk:createRun',
  'tracedesk:updateRun',
  'tracedesk:markRunResolved',
  'tracedesk:deleteRun',
  'tracedesk:buildHandoffBrief',
  'tracedesk:buildGlobalHandoffDigest',
  'tracedesk:updatePreferences',
  'tracedesk:createBackup',
  'tracedesk:listBackups',
  'tracedesk:deleteBackup',
  'tracedesk:openBackupDir',
  'tracedesk:restoreManagedBackup',
  'tracedesk:pickAndRestoreBackup',
  'tracedesk:restartWorker',
  'tracedesk:copyText',
  'tracedesk:openInExplorer',
  'tracedesk:exportMarkdown',
];

function assertTrustedSender(
  event: IpcMainInvokeEvent,
  getWindow: () => BrowserWindow | null,
  expectedRendererUrl: string,
): void {
  const win = getWindow();
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    throw new Error('ipc_unauthorized_sender');
  }
  const frameUrl = event.senderFrame?.url ?? '';
  if (frameUrl !== expectedRendererUrl) {
    throw new Error('ipc_unexpected_sender_frame');
  }
}

function assertWorkspaceId(val: unknown): string {
  if (typeof val !== 'string' || !WORKSPACE_ID_RE.test(val)) {
    throw new Error('invalid_workspace_id');
  }
  return val;
}

function assertPositiveInt(val: unknown, name: string): number {
  if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
    throw new Error(`invalid_${name}`);
  }
  return val;
}

function assertBoundedString(val: unknown, name: string, max = MAX_TEXT_LEN): string {
  if (typeof val !== 'string' || val.length > max || val.includes('\0')) {
    throw new Error(`invalid_${name}`);
  }
  return val;
}

function validateAllowedPathsArg(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string')) {
    throw new Error('invalid_allowed_paths');
  }
  return validateProjectAllowedPaths(raw as string[]);
}

function validateManualMappingsArg(raw: unknown, allowedPaths: string[]): ManualDocMapping[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 64) {
    throw new Error('invalid_manual_mappings');
  }
  return sanitizeManualMappings(raw as ManualDocMapping[], allowedPaths);
}

function resolveManagedBackupPair(
  backupDir: string,
  backupFileName: unknown,
): { backupPath: string; manifestPath: string } {
  const name = assertBoundedString(backupFileName, 'backup_file_name', 200);
  if (name !== basename(name) || !/^[A-Za-z0-9._-]+\.sqlite$/.test(name)) {
    throw new Error('invalid_backup_file_name');
  }
  const backupPath = resolve(join(backupDir, name));
  const manifestPath = resolve(join(backupDir, name.replace(/\.sqlite$/i, '.manifest.json')));
  const backupDirReal = existsSync(backupDir) ? realpathSync(backupDir) : resolve(backupDir);
  if (!isPathStrictlyInside(backupDirReal, backupPath) || !isPathStrictlyInside(backupDirReal, manifestPath)) {
    throw new Error('backup_path_outside_managed_dir');
  }
  return { backupPath, manifestPath };
}

export function registerIpcHandlers(options: {
  worker: WorkerHost;
  getWindow: () => BrowserWindow | null;
  expectedRendererUrl: string;
}): void {
  const { worker, getWindow, expectedRendererUrl } = options;

  for (const ch of IPC_CHANNELS) {
    ipcMain.removeHandler(ch);
  }

  const pendingPreviews = new Map<string, { rootPath: string; preview: ProjectScopePreview; createdAtMs: number }>();
  const prunePreviews = () => {
    const cutoff = Date.now() - 15 * 60_000;
    for (const [k, v] of pendingPreviews.entries()) {
      if (v.createdAtMs < cutoff) pendingPreviews.delete(k);
    }
  };

  const handle = <A extends unknown[], R>(
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: A) => Promise<R> | R,
  ) => {
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedSender(event, getWindow, expectedRendererUrl);
      return fn(event, ...(args as A));
    });
  };

  handle('tracedesk:getState', () => worker.refreshState());

  handle('tracedesk:pickFolderForPreview', async () => {
    const win = getWindow();
    const opts: Electron.OpenDialogOptions = {
      title: '选择要添加到 TraceDesk 的本地项目目录',
      properties: ['openDirectory'],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true };
    }
    const rootPath = res.filePaths[0];
    const preview = await worker.call('previewProjectScope', { rootPath });
    prunePreviews();
    const previewToken = randomUUID();
    pendingPreviews.set(previewToken, { rootPath: preview.rootPath, preview, createdAtMs: Date.now() });
    return { canceled: false, previewToken, preview };
  });

  handle('tracedesk:previewProjectScope', (_e, workspaceId: unknown) =>
    worker.call('previewWorkspaceScope', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:addProject', async (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_add_project_payload');
    const obj = raw as Record<string, unknown>;
    const token = assertBoundedString(obj.previewToken, 'previewToken', 100);
    prunePreviews();
    const staged = pendingPreviews.get(token);
    if (!staged) throw new Error('preview_token_expired_or_invalid');
    const allowedPaths = validateAllowedPathsArg(obj.allowedPaths);
    const manualMappings = validateManualMappingsArg(obj.manualMappings, allowedPaths);
    const label = assertBoundedString(obj.label ?? staged.preview.suggestedLabel, 'label', 80).trim();
    const res = await worker.call('addProject', {
      rootPath: staged.rootPath,
      label: label || staged.preview.suggestedLabel,
      allowedPaths,
      manualMappings,
      allowGit: Boolean(obj.allowGit),
      allowRetainHistory: Boolean(obj.allowRetainHistory),
    });
    pendingPreviews.delete(token);
    return res;
  });

  handle('tracedesk:updateProjectScope', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_scope_update');
    const obj = raw as Record<string, unknown>;
    const workspaceId = assertWorkspaceId(obj.workspaceId);
    const allowedPaths = obj.allowedPaths !== undefined ? validateAllowedPathsArg(obj.allowedPaths) : undefined;
    let manualMappings: ManualDocMapping[] | undefined;
    if (obj.manualMappings !== undefined) {
      const ws = worker.getCachedState().workspaces.find((w) => w.workspace.workspaceId === workspaceId);
      const effectiveAllowed = allowedPaths ?? ws?.workspace.projectScope.allowedPaths ?? [];
      manualMappings = validateManualMappingsArg(obj.manualMappings, effectiveAllowed);
    }
    return worker.call('updateProjectScope', {
      workspaceId,
      allowedPaths,
      manualMappings,
      allowGit: typeof obj.allowGit === 'boolean' ? obj.allowGit : undefined,
      allowRetainHistory: typeof obj.allowRetainHistory === 'boolean' ? obj.allowRetainHistory : undefined,
      notificationsEnabled: typeof obj.notificationsEnabled === 'boolean' ? obj.notificationsEnabled : undefined,
      pollIntervalMs:
        obj.pollIntervalMs === null
          ? null
          : typeof obj.pollIntervalMs === 'number' && Number.isFinite(obj.pollIntervalMs)
            ? Math.max(5_000, Math.min(3_600_000, Math.floor(obj.pollIntervalMs)))
            : undefined,
    });
  });

  handle('tracedesk:renameWorkspace', (_e, workspaceId: unknown, label: unknown) =>
    worker.call('renameWorkspace', {
      workspaceId: assertWorkspaceId(workspaceId),
      label: assertBoundedString(label, 'label', 80),
    }),
  );

  handle('tracedesk:pinWorkspace', (_e, workspaceId: unknown, pinned: unknown) =>
    worker.call('pinWorkspace', {
      workspaceId: assertWorkspaceId(workspaceId),
      pinned: Boolean(pinned),
    }),
  );

  handle('tracedesk:setPaused', (_e, workspaceId: unknown, paused: unknown) =>
    worker.call('setPaused', {
      workspaceId: assertWorkspaceId(workspaceId),
      paused: Boolean(paused),
    }),
  );

  handle('tracedesk:removeWorkspace', (_e, workspaceId: unknown) =>
    worker.call('removeWorkspace', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:reconcileNow', (_e, workspaceId: unknown) =>
    worker.call('reconcileNow', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:reconcileAll', () => worker.call('reconcileAll', undefined));

  handle('tracedesk:listSnapshots', (_e, workspaceId: unknown) =>
    worker.call('listSnapshots', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:pruneSnapshots', (_e, workspaceId: unknown, keepLatest?: unknown) =>
    worker.call('pruneSnapshots', {
      workspaceId: assertWorkspaceId(workspaceId),
      keepLatest:
        typeof keepLatest === 'number' && Number.isFinite(keepLatest)
          ? Math.max(1, Math.min(200, Math.floor(keepLatest)))
          : 20,
    }),
  );

  handle('tracedesk:listChecks', (_e, workspaceId: unknown) =>
    worker.call('listChecks', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:diffSnapshots', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_diff_request');
    const obj = raw as Record<string, unknown>;
    return worker.call('diffSnapshots', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      beforeSnapshotId:
        obj.beforeSnapshotId === null || obj.beforeSnapshotId === undefined
          ? null
          : assertPositiveInt(obj.beforeSnapshotId, 'beforeSnapshotId'),
      afterSnapshotId:
        obj.afterSnapshotId === null || obj.afterSnapshotId === undefined
          ? null
          : assertPositiveInt(obj.afterSnapshotId, 'afterSnapshotId'),
      compareLive: Boolean(obj.compareLive),
    });
  });

  handle('tracedesk:getDecisionFileReview', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_decision_review_request');
    const obj = raw as Record<string, unknown>;
    return worker.call('getDecisionFileReview', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      decisionId: assertBoundedString(obj.decisionId, 'decisionId', 80),
      relativePath: normalizeRelativePath(assertBoundedString(obj.relativePath, 'relativePath', 260)),
    });
  });

  handle('tracedesk:getEvidence', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_evidence_request');
    const obj = raw as Record<string, unknown>;
    return worker.call('getEvidence', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      snapshotId: assertPositiveInt(obj.snapshotId, 'snapshotId'),
      relativePath: normalizeRelativePath(assertBoundedString(obj.relativePath, 'relativePath', 260)),
      locator: typeof obj.locator === 'string' ? assertBoundedString(obj.locator, 'locator', 260) : null,
      lineStart: typeof obj.lineStart === 'number' && Number.isInteger(obj.lineStart) ? obj.lineStart : null,
      lineEnd: typeof obj.lineEnd === 'number' && Number.isInteger(obj.lineEnd) ? obj.lineEnd : null,
    });
  });

  handle('tracedesk:getRepoGitOverview', (_e, workspaceId: unknown, commitLimit?: unknown) =>
    worker.call('getRepoGitOverview', {
      workspaceId: assertWorkspaceId(workspaceId),
      commitLimit: typeof commitLimit === 'number' && Number.isFinite(commitLimit) ? commitLimit : 40,
    }),
  );

  handle('tracedesk:getCommitDiff', (_e, workspaceId: unknown, oid: unknown) => {
    const cleanOid = assertBoundedString(oid, 'oid', 64).trim();
    if (!/^[0-9a-f]{40}$/i.test(cleanOid)) throw new Error('invalid_commit_oid');
    return worker.call('getCommitDiff', {
      workspaceId: assertWorkspaceId(workspaceId),
      oid: cleanOid,
    });
  });

  handle('tracedesk:getDirtyFileDiff', (_e, workspaceId: unknown, relativePath: unknown) =>
    worker.call('getDirtyFileDiff', {
      workspaceId: assertWorkspaceId(workspaceId),
      relativePath: normalizeRelativePath(assertBoundedString(relativePath, 'relativePath', 260)),
    }),
  );

  handle('tracedesk:searchGlobal', (_e, query: unknown, limit?: unknown) =>
    worker.call('searchGlobal', {
      query: typeof query === 'string' ? assertBoundedString(query, 'query', 200) : '',
      limit: typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(80, Math.floor(limit))) : 40,
    }),
  );

  // Tasks
  handle('tracedesk:listTasks', (_e, workspaceId: unknown) =>
    worker.call('listTasks', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:createTask', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_task_payload');
    const obj = raw as Record<string, unknown>;
    const status = obj.status !== undefined ? (assertBoundedString(obj.status, 'status', 30) as TaskStatus) : 'open';
    if (!VALID_TASK_STATUSES.has(status)) throw new Error('invalid_task_status');
    const priority =
      obj.priority !== undefined ? (assertBoundedString(obj.priority, 'priority', 20) as TaskPriority) : 'normal';
    if (!VALID_TASK_PRIORITIES.has(priority)) throw new Error('invalid_task_priority');
    return worker.call('createTask', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      title: assertBoundedString(obj.title, 'title', 200),
      description: obj.description !== undefined ? assertBoundedString(obj.description, 'description', 4000) : '',
      status,
      priority,
      branchName: typeof obj.branchName === 'string' ? assertBoundedString(obj.branchName, 'branchName', 160) : null,
      commitOid: typeof obj.commitOid === 'string' ? assertBoundedString(obj.commitOid, 'commitOid', 60) : null,
      sourceFile: typeof obj.sourceFile === 'string' ? normalizeRelativePath(obj.sourceFile) : null,
      sourceLine: typeof obj.sourceLine === 'number' && Number.isInteger(obj.sourceLine) ? obj.sourceLine : null,
    });
  });

  handle('tracedesk:updateTask', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_task_payload');
    const obj = raw as Record<string, unknown>;
    const status =
      obj.status !== undefined ? (assertBoundedString(obj.status, 'status', 30) as TaskStatus) : undefined;
    if (status && !VALID_TASK_STATUSES.has(status)) throw new Error('invalid_task_status');
    const priority =
      obj.priority !== undefined ? (assertBoundedString(obj.priority, 'priority', 20) as TaskPriority) : undefined;
    if (priority && !VALID_TASK_PRIORITIES.has(priority)) throw new Error('invalid_task_priority');
    return worker.call('updateTask', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      taskId: assertBoundedString(obj.taskId, 'taskId', 80),
      title: obj.title !== undefined ? assertBoundedString(obj.title, 'title', 200) : undefined,
      description: obj.description !== undefined ? assertBoundedString(obj.description, 'description', 4000) : undefined,
      status,
      priority,
      branchName:
        obj.branchName === null
          ? null
          : typeof obj.branchName === 'string'
            ? assertBoundedString(obj.branchName, 'branchName', 160)
            : undefined,
      commitOid:
        obj.commitOid === null
          ? null
          : typeof obj.commitOid === 'string'
            ? assertBoundedString(obj.commitOid, 'commitOid', 60)
            : undefined,
    });
  });

  handle('tracedesk:deleteTask', (_e, workspaceId: unknown, taskId: unknown) =>
    worker.call('deleteTask', {
      workspaceId: assertWorkspaceId(workspaceId),
      taskId: assertBoundedString(taskId, 'taskId', 80),
    }),
  );

  // Decisions
  handle('tracedesk:listDecisions', (_e, workspaceId: unknown) =>
    worker.call('listDecisions', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:createDecision', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_decision_payload');
    const obj = raw as Record<string, unknown>;
    const linkedFiles = Array.isArray(obj.linkedFiles)
      ? obj.linkedFiles.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(normalizeRelativePath)
      : [];
    return worker.call('createDecision', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      title: assertBoundedString(obj.title, 'title', 200),
      rationale: assertBoundedString(obj.rationale, 'rationale', 6000),
      alternativesRejected:
        obj.alternativesRejected !== undefined
          ? assertBoundedString(obj.alternativesRejected, 'alternativesRejected', 4000)
          : '',
      constraints: obj.constraints !== undefined ? assertBoundedString(obj.constraints, 'constraints', 4000) : '',
      linkedFiles,
      linkedCommit:
        typeof obj.linkedCommit === 'string' ? assertBoundedString(obj.linkedCommit, 'linkedCommit', 60) : null,
    });
  });

  handle('tracedesk:updateDecision', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_decision_payload');
    const obj = raw as Record<string, unknown>;
    const status =
      obj.status !== undefined ? (assertBoundedString(obj.status, 'status', 30) as DecisionStatus) : undefined;
    if (status && !VALID_DECISION_STATUSES.has(status)) throw new Error('invalid_decision_status');
    const linkedFiles =
      obj.linkedFiles !== undefined
        ? Array.isArray(obj.linkedFiles)
          ? obj.linkedFiles
              .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
              .map(normalizeRelativePath)
          : (() => {
              throw new Error('invalid_linked_files');
            })()
        : undefined;
    return worker.call('updateDecision', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      decisionId: assertBoundedString(obj.decisionId, 'decisionId', 80),
      title: obj.title !== undefined ? assertBoundedString(obj.title, 'title', 200) : undefined,
      rationale: obj.rationale !== undefined ? assertBoundedString(obj.rationale, 'rationale', 6000) : undefined,
      alternativesRejected:
        obj.alternativesRejected !== undefined
          ? assertBoundedString(obj.alternativesRejected, 'alternativesRejected', 4000)
          : undefined,
      constraints: obj.constraints !== undefined ? assertBoundedString(obj.constraints, 'constraints', 4000) : undefined,
      status,
      linkedFiles,
      linkedCommit:
        obj.linkedCommit === null
          ? null
          : typeof obj.linkedCommit === 'string'
            ? assertBoundedString(obj.linkedCommit, 'linkedCommit', 60)
            : undefined,
      reconfirmActive: Boolean(obj.reconfirmActive),
      acknowledgementReason:
        obj.acknowledgementReason === null
          ? null
          : typeof obj.acknowledgementReason === 'string'
            ? assertBoundedString(obj.acknowledgementReason, 'acknowledgementReason', 1000)
            : undefined,
    });
  });

  handle('tracedesk:deleteDecision', (_e, workspaceId: unknown, decisionId: unknown) =>
    worker.call('deleteDecision', {
      workspaceId: assertWorkspaceId(workspaceId),
      decisionId: assertBoundedString(decisionId, 'decisionId', 80),
    }),
  );

  // Verification Runs & Legacy Archive
  handle('tracedesk:listRuns', (_e, workspaceId: unknown) =>
    worker.call('listRuns', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:listRunLinkRepairs', (_e, workspaceId: unknown) =>
    worker.call('listRunLinkRepairs', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:listLegacyArchive', (_e, workspaceId: unknown) =>
    worker.call('listLegacyArchive', { workspaceId: assertWorkspaceId(workspaceId) }),
  );

  handle('tracedesk:createRun', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_run_payload');
    const obj = raw as Record<string, unknown>;
    const verdict = assertBoundedString(obj.verdict, 'verdict', 20) as RunVerdict;
    if (!VALID_RUN_VERDICTS.has(verdict)) throw new Error('invalid_run_verdict');
    return worker.call('createRun', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      title: assertBoundedString(obj.title, 'title', 200),
      verdict,
      command: obj.command !== undefined ? assertBoundedString(obj.command, 'command', 1000) : '',
      commitOid: typeof obj.commitOid === 'string' ? assertBoundedString(obj.commitOid, 'commitOid', 60) : null,
      branchName: typeof obj.branchName === 'string' ? assertBoundedString(obj.branchName, 'branchName', 160) : null,
      artifactRef: obj.artifactRef !== undefined ? assertBoundedString(obj.artifactRef, 'artifactRef', 500) : '',
      outputExcerpt: obj.outputExcerpt !== undefined ? assertBoundedString(obj.outputExcerpt, 'outputExcerpt', 8000) : '',
      conclusion: obj.conclusion !== undefined ? assertBoundedString(obj.conclusion, 'conclusion', 4000) : '',
      isCounterexample: typeof obj.isCounterexample === 'boolean' ? obj.isCounterexample : undefined,
      relatedDecisionId:
        typeof obj.relatedDecisionId === 'string' && obj.relatedDecisionId.trim()
          ? assertBoundedString(obj.relatedDecisionId, 'relatedDecisionId', 80)
          : null,
      resolvedByRunId:
        typeof obj.resolvedByRunId === 'string' && obj.resolvedByRunId.trim()
          ? assertBoundedString(obj.resolvedByRunId, 'resolvedByRunId', 80)
          : null,
      resolvesRunId:
        typeof obj.resolvesRunId === 'string' && obj.resolvesRunId.trim()
          ? assertBoundedString(obj.resolvesRunId, 'resolvesRunId', 80)
          : null,
    });
  });

  handle('tracedesk:updateRun', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_run_payload');
    const obj = raw as Record<string, unknown>;
    return worker.call('updateRun', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      runId: assertBoundedString(obj.runId, 'runId', 80),
      title: obj.title !== undefined ? assertBoundedString(obj.title, 'title', 200) : undefined,
      command: obj.command !== undefined ? assertBoundedString(obj.command, 'command', 1000) : undefined,
      commitOid:
        obj.commitOid === null
          ? null
          : typeof obj.commitOid === 'string'
            ? assertBoundedString(obj.commitOid, 'commitOid', 60)
            : undefined,
      branchName:
        obj.branchName === null
          ? null
          : typeof obj.branchName === 'string'
            ? assertBoundedString(obj.branchName, 'branchName', 160)
            : undefined,
      artifactRef: obj.artifactRef !== undefined ? assertBoundedString(obj.artifactRef, 'artifactRef', 500) : undefined,
      outputExcerpt:
        obj.outputExcerpt !== undefined ? assertBoundedString(obj.outputExcerpt, 'outputExcerpt', 8000) : undefined,
      conclusion: obj.conclusion !== undefined ? assertBoundedString(obj.conclusion, 'conclusion', 4000) : undefined,
      relatedDecisionId:
        obj.relatedDecisionId === null
          ? null
          : typeof obj.relatedDecisionId === 'string'
            ? assertBoundedString(obj.relatedDecisionId, 'relatedDecisionId', 80)
            : undefined,
    });
  });

  handle('tracedesk:markRunResolved', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_run_payload');
    const obj = raw as Record<string, unknown>;
    return worker.call('markRunResolved', {
      workspaceId: assertWorkspaceId(obj.workspaceId),
      runId: assertBoundedString(obj.runId, 'runId', 80),
      resolvedByRunId:
        obj.resolvedByRunId === null
          ? null
          : assertBoundedString(obj.resolvedByRunId, 'resolvedByRunId', 80),
    });
  });

  handle('tracedesk:deleteRun', (_e, workspaceId: unknown, runId: unknown) =>
    worker.call('deleteRun', {
      workspaceId: assertWorkspaceId(workspaceId),
      runId: assertBoundedString(runId, 'runId', 80),
    }),
  );

  handle('tracedesk:importChecklistTasks', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_checklist_import_payload');
    const obj = raw as Record<string, unknown>;
    const workspaceId = assertWorkspaceId(obj.workspaceId);
    if (!Array.isArray(obj.items)) throw new Error('invalid_checklist_items');
    const items = obj.items.slice(0, 100).map((it) => {
      if (!it || typeof it !== 'object') throw new Error('invalid_checklist_item');
      const rec = it as Record<string, unknown>;
      return {
        title: assertBoundedString(rec.title, 'title', 200),
        sourceFile: normalizeRelativePath(assertBoundedString(rec.sourceFile, 'sourceFile', 260)),
        sourceLine: assertPositiveInt(rec.sourceLine, 'sourceLine'),
      };
    });
    return worker.call('importChecklistTasks', { workspaceId, items });
  });

  // Handoff brief
  handle('tracedesk:buildHandoffBrief', (_e, workspaceId: unknown, optionsArg?: unknown) => {
    const opts = (optionsArg && typeof optionsArg === 'object' ? optionsArg : {}) as HandoffExportOptions;
    return worker.call('buildHandoffBrief', {
      workspaceId: assertWorkspaceId(workspaceId),
      options: {
        includeRecentCommits: opts.includeRecentCommits !== false,
        includeResolvedRuns: opts.includeResolvedRuns !== false,
        includeDoneTasks: Boolean(opts.includeDoneTasks),
      },
    });
  });

  handle('tracedesk:buildGlobalHandoffDigest', (_e, optionsArg?: unknown) => {
    const opts = (optionsArg && typeof optionsArg === 'object' ? optionsArg : {}) as GlobalDigestOptions;
    return worker.call('buildGlobalHandoffDigest', {
      options: {
        includeCleanRepos: opts.includeCleanRepos !== false,
        includeDoneTasks: Boolean(opts.includeDoneTasks),
      },
    });
  });

  // Settings & Backups
  handle('tracedesk:updatePreferences', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_preferences');
    const obj = raw as Partial<AppPreferences>;
    return worker.call('updatePreferences', {
      defaultPollIntervalMs:
        typeof obj.defaultPollIntervalMs === 'number' ? obj.defaultPollIntervalMs : undefined,
      desktopNotificationsEnabled:
        typeof obj.desktopNotificationsEnabled === 'boolean' ? obj.desktopNotificationsEnabled : undefined,
      theme: obj.theme === 'system' || obj.theme === 'light' || obj.theme === 'dark' ? obj.theme : undefined,
    });
  });

  handle('tracedesk:createBackup', () => worker.call('createBackup', undefined, 60_000));
  handle('tracedesk:listBackups', () => worker.call('listBackups', undefined));

  handle('tracedesk:deleteBackup', (_e, backupFileName: unknown) => {
    const { backupPath, manifestPath } = resolveManagedBackupPair(worker.initParams.backupDir, backupFileName);
    for (const p of [backupPath, manifestPath]) {
      if (!existsSync(p)) continue;
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('unsafe_backup_target');
      rmSync(p, { force: true });
    }
    return { ok: true };
  });

  handle('tracedesk:openBackupDir', async () => {
    const dir = worker.initParams.backupDir;
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const errMsg = await shell.openPath(dir);
    if (errMsg) throw new Error(errMsg);
    return { ok: true };
  });

  handle('tracedesk:restoreManagedBackup', async (_e, backupFileName: unknown) => {
    const { backupPath, manifestPath } = resolveManagedBackupPair(worker.initParams.backupDir, backupFileName);
    const res = await worker.restoreBackup(backupPath, manifestPath);
    return res.ok ? { ok: true } : { ok: false, reason: res.reason };
  });

  handle('tracedesk:pickAndRestoreBackup', async () => {
    const win = getWindow();
    const opts: Electron.OpenDialogOptions = {
      title: '选择要恢复的 TraceDesk 备份 (.sqlite)',
      defaultPath: worker.initParams.backupDir,
      properties: ['openFile'],
      filters: [{ name: 'TraceDesk SQLite Backup', extensions: ['sqlite'] }],
    };
    const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
    const backupPath = picked.filePaths[0];
    if (!/\.sqlite$/i.test(backupPath)) {
      return { ok: false, reason: '请选择 .sqlite 格式的 TraceDesk 备份文件' };
    }
    const manifestPath = backupPath.replace(/\.sqlite$/i, '.manifest.json');
    if (!existsSync(manifestPath)) {
      return { ok: false, reason: '同目录下缺少对应的 .manifest.json 校验文件' };
    }
    const res = await worker.restoreBackup(backupPath, manifestPath);
    return res.ok ? { ok: true } : { ok: false, reason: res.reason };
  });

  handle('tracedesk:restartWorker', async () => {
    await worker.restartManual();
    return worker.refreshState();
  });

  // Desktop OS Integration
  handle('tracedesk:copyText', (_e, text: unknown) => {
    const s = assertBoundedString(text, 'clipboard_text', MAX_EXPORT_BYTES);
    clipboard.writeText(s);
    return { ok: true };
  });

  handle('tracedesk:openInExplorer', async (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_open_explorer_payload');
    const obj = raw as Record<string, unknown>;
    const workspaceId = assertWorkspaceId(obj.workspaceId);
    const summary = worker.getCachedState().workspaces.find((w) => w.workspace.workspaceId === workspaceId);
    if (!summary) throw new Error(`workspace_not_found:${workspaceId}`);
    const ws = summary.workspace;

    if (typeof obj.worktreePath === 'string' && obj.worktreePath.trim()) {
      // Strictly verify the target worktree is an actually registered worktree of the SAME Git repository!
      const candidate = resolve(obj.worktreePath.trim());
      const st = lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('invalid_worktree_dir');
      const candReal = realpathSync(candidate);
      const isPrimaryRoot = normalizeForCompare(candReal) === normalizeForCompare(ws.realRootPath);
      if (!isPrimaryRoot) {
        if (!ws.projectScope.allowGit) throw new Error('git_not_authorized');
        if (!isRegisteredWorktreeOfRepo(ws.realRootPath, candReal)) {
          throw new Error('worktree_outside_authorized_repo');
        }
      }
      const errMsg = await shell.openPath(candReal);
      if (errMsg) throw new Error(errMsg);
      return { ok: true };
    }

    if (typeof obj.relativePath === 'string' && obj.relativePath.trim()) {
      const { targetReal, isDirectory } = resolveSafeEntryInScope(
        ws.rootPath,
        ws.realRootPath,
        obj.relativePath.trim(),
      );
      if (isDirectory) {
        const errMsg = await shell.openPath(targetReal);
        if (errMsg) throw new Error(errMsg);
      } else {
        shell.showItemInFolder(targetReal);
      }
      return { ok: true };
    }

    verifyRootIntegrity(ws.rootPath, ws.realRootPath);
    const errMsg = await shell.openPath(ws.realRootPath);
    if (errMsg) throw new Error(errMsg);
    return { ok: true };
  });

  handle('tracedesk:exportMarkdown', async (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_export_payload');
    const obj = raw as Record<string, unknown>;
    const defaultFileName = assertBoundedString(obj.defaultFileName ?? 'handoff.md', 'defaultFileName', 160).replace(
      /[<>:"/\\|?*\x00-\x1f]/g,
      '-',
    );
    const content = assertBoundedString(obj.content, 'content', MAX_EXPORT_BYTES);
    const win = getWindow();
    const saveOpts: Electron.SaveDialogOptions = {
      title: '导出 Markdown 文件',
      defaultPath: defaultFileName.endsWith('.md') ? defaultFileName : `${defaultFileName}.md`,
      filters: [{ name: 'Markdown Document', extensions: ['md'] }],
    };
    const res = win ? await dialog.showSaveDialog(win, saveOpts) : await dialog.showSaveDialog(saveOpts);
    if (res.canceled || !res.filePath) return { canceled: true };
    writeFileSync(res.filePath, content, 'utf8');
    return { canceled: false, filePath: res.filePath };
  });
}
