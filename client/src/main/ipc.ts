import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import {
  dialog,
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron';
import { createSyntheticFixture, type SyntheticFixture } from '../core/fixture.js';
import { isPathStrictlyInside } from '../core/scope.js';
import type {
  DecisionKind,
  DeliveryArtifactRole,
  DeliveryArtifactSpec,
  DeliveryBuildInputs,
  DeliveryOwnerDecision,
  DeliveryPackageType,
  DeliveryRunInput,
  EpistemicLevel,
  ManualDeliveryFileSpec,
  ManualDocMapping,
  ManualMappingRole,
  ProjectConfirmationChoice,
  ProjectProfile,
  ProjectTaskStatus,
  RemoteVerificationReceipt,
  SourceClass,
  TaskBindingAction,
  WorkflowMode,
  WorktreeRoleHint,
} from '../core/types.js';
import type { WorkerHost } from './worker-host.js';

const WORKSPACE_ID_RE = /^ws-[a-f0-9]{8}$/;
const WORKTREE_KEY_RE = /^(?:primary|wt-[a-f0-9]{8})$/;
const TASK_ID_RE = /^task-[a-f0-9]{8}$/;
const WORKFLOW_MODES = new Set<WorkflowMode>([
  'main_single_writer',
  'short_task_branch',
  'direct_doc_edit',
  'special_agreement',
  'unspecified',
]);
const WORKTREE_ROLES = new Set<WorktreeRoleHint>([
  'formal_writer',
  'readonly_verifier',
  'mainline_ref',
  'other',
]);
const TASK_STATUSES = new Set<ProjectTaskStatus>([
  'active',
  'awaiting_verification',
  'awaiting_owner',
  'accepted',
  'accepted_limited',
  'paused',
  'discussion_only',
  'archived',
]);
const BINDING_ACTIONS = new Set<TaskBindingAction>([
  'bind_commit_only',
  'track_round_here',
  'new_local_task',
  'discussion_only',
  'defer_binding',
  'split_task',
  'correct_binding',
  'undo_binding',
]);
const PKG_TYPES = new Set<DeliveryPackageType>(['release', 'test_build', 'code_only', 'other']);
const ART_ROLES = new Set<DeliveryArtifactRole>([
  'release_exe',
  'release_asar',
  'test_exe',
  'test_asar',
  'binary',
  'library',
  'doc',
  'other',
]);
const EPISTEMIC_LEVELS = new Set<EpistemicLevel>([
  'machine_measured',
  'project_record',
  'user_specified',
  'revocable_suggestion',
  'unknown',
  'conflict',
]);
const DECISION_KINDS = new Set<DecisionKind>(['accept', 'reverify', 'reject']);
const PROJECT_PROFILES = new Set<ProjectProfile>(['genesis', 'replaydelta', 'tracedesk', 'generic']);
const SOURCE_CLASSES = new Set<SourceClass>(['real_project', 'synthetic_sample']);
const MAPPING_ROLES = new Set<ManualMappingRole>(['status', 'tasks', 'next_step', 'stop_points', 'evidence']);
const CONFIRMATION_CHOICES = new Set<ProjectConfirmationChoice>([
  'adopt',
  'defer',
  'reject',
  'custom_priority',
  'select_source',
  'undecided',
]);
const MAX_TEXT_LEN = 4000;
const BACKUP_FILE_RE = /^[A-Za-z0-9._-]+\.sqlite$/;

function normalizeFileUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'file:') return '';
    u.hash = '';
    u.search = '';
    const str = u.toString();
    return process.platform === 'win32' ? str.toLowerCase() : str;
  } catch {
    return '';
  }
}

function assertTrustedSender(
  event: IpcMainInvokeEvent,
  getWindow: () => BrowserWindow | null,
  expectedRendererUrl: string,
): void {
  const win = getWindow();
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    throw new Error('ipc_untrusted_window');
  }
  const frameUrl = normalizeFileUrl(event.senderFrame?.url ?? '');
  if (!frameUrl || frameUrl !== normalizeFileUrl(expectedRendererUrl)) {
    throw new Error('ipc_untrusted_origin');
  }
}

export function assertWorkspaceId(val: unknown): string {
  if (typeof val !== 'string' || !WORKSPACE_ID_RE.test(val)) {
    throw new Error('invalid_workspace_id');
  }
  return val;
}

export function assertPositiveInt(val: unknown, name: string): number {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
    throw new Error(`invalid_${name}`);
  }
  return val;
}

export function assertBoundedString(val: unknown, name: string, max = MAX_TEXT_LEN): string {
  if (typeof val !== 'string' || val.length > max) {
    throw new Error(`invalid_${name}`);
  }
  return val;
}

export function validateDraftPayload(raw: unknown) {
  if (!raw || typeof raw !== 'object') throw new Error('invalid_draft_payload');
  const p = raw as Record<string, unknown>;
  const kind = p.kind as DecisionKind;
  if (!DECISION_KINDS.has(kind)) throw new Error('invalid_decision_kind');
  if (
    typeof p.decisionVersion !== 'number' ||
    !Number.isSafeInteger(p.decisionVersion) ||
    p.decisionVersion < 0
  ) {
    throw new Error('invalid_decision_version');
  }
  return {
    workspaceId: assertWorkspaceId(p.workspaceId),
    reviewId: assertPositiveInt(p.reviewId, 'reviewId'),
    fingerprint: assertBoundedString(p.fingerprint, 'fingerprint', 128),
    authGeneration: assertPositiveInt(p.authGeneration, 'authGeneration'),
    worktreeHead:
      p.worktreeHead === null ? null : assertBoundedString(p.worktreeHead, 'worktreeHead', 128),
    worktreeBranch:
      p.worktreeBranch === null ? null : assertBoundedString(p.worktreeBranch, 'worktreeBranch', 256),
    worktreeStatusDigest:
      p.worktreeStatusDigest === null
        ? null
        : assertBoundedString(p.worktreeStatusDigest, 'worktreeStatusDigest', 128),
    decisionVersion: p.decisionVersion,
    kind,
    owner: assertBoundedString(p.owner, 'owner', 120),
    scopeNote: assertBoundedString(p.scopeNote, 'scopeNote', 500),
    rationale: assertBoundedString(p.rationale, 'rationale', MAX_TEXT_LEN),
    expiresAt:
      p.expiresAt === null || p.expiresAt === ''
        ? null
        : assertBoundedString(p.expiresAt, 'expiresAt', 64),
  };
}

function validateAllowedPathsArg(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 24) throw new Error('invalid_allowed_paths');
  return raw.map((item) => assertBoundedString(item, 'allowedPath', 256));
}

function validateManualMappingsArg(raw: unknown): ManualDocMapping[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 24) throw new Error('invalid_manual_mappings');
  const out: ManualDocMapping[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new Error('invalid_manual_mapping');
    const obj = item as Record<string, unknown>;
    const role = obj.role as ManualMappingRole;
    if (!MAPPING_ROLES.has(role)) throw new Error('invalid_manual_mapping_role');
    out.push({
      relativePath: assertBoundedString(obj.relativePath, 'relativePath', 256),
      sectionHeading:
        obj.sectionHeading === null || obj.sectionHeading === undefined || obj.sectionHeading === ''
          ? null
          : assertBoundedString(obj.sectionHeading, 'sectionHeading', 160),
      role,
    });
  }
  return out;
}

function resolveManagedBackupPair(
  backupDir: string,
  backupFileName: unknown,
): { backupPath: string; manifestPath: string } {
  const name = assertBoundedString(backupFileName, 'backupFileName', 200);
  if (!BACKUP_FILE_RE.test(name) || name.includes('..') || basename(name) !== name) {
    throw new Error('invalid_backup_filename');
  }
  const realBackupDir = realpathSync(resolve(backupDir));
  const backupPath = resolve(realBackupDir, name);
  const manifestPath = resolve(realBackupDir, name.replace(/\.sqlite$/, '.manifest.json'));
  if (!isPathStrictlyInside(realBackupDir, backupPath) || !isPathStrictlyInside(realBackupDir, manifestPath)) {
    throw new Error('backup_path_outside_managed_dir');
  }
  if (!existsSync(backupPath) || !existsSync(manifestPath)) {
    throw new Error('backup_or_manifest_missing');
  }
  return { backupPath, manifestPath };
}

export function registerIpcHandlers(options: {
  worker: WorkerHost;
  getWindow: () => BrowserWindow | null;
  expectedRendererUrl: string;
  ownedSyntheticFixtures: SyntheticFixture[];
}): void {
  const { worker, getWindow, expectedRendererUrl, ownedSyntheticFixtures } = options;
  // Ephemeral one-time tokens binding native-dialog picked directories so renderer can NEVER supply arbitrary paths.
  const pendingPickedProjects = new Map<string, { rootPath: string; createdAt: number }>();
  // Ephemeral registry preview cache binding (workspaceId, adminId) -> registeredPath so renderer authorizes only by adminId.
  const pendingRegistryEntries = new Map<string, { rootPath: string; createdAt: number }>();

  function assertWorktreeKey(val: unknown): string {
    if (typeof val !== 'string' || !WORKTREE_KEY_RE.test(val)) {
      throw new Error('invalid_worktree_key');
    }
    return val;
  }

  function validateManualDeliveryFilesArg(raw: unknown): ManualDeliveryFileSpec[] {
    if (!Array.isArray(raw) || raw.length > 24) throw new Error('invalid_manual_delivery_files');
    return raw.map((item) => {
      if (!item || typeof item !== 'object') throw new Error('invalid_manual_delivery_file');
      const o = item as Record<string, unknown>;
      const packageType = (PKG_TYPES.has(o.packageType as DeliveryPackageType)
        ? o.packageType
        : 'other') as DeliveryPackageType;
      const role = (ART_ROLES.has(o.role as DeliveryArtifactRole)
        ? o.role
        : 'other') as DeliveryArtifactRole;
      return {
        id: assertBoundedString(o.id ?? `mf-${randomUUID().slice(0, 6)}`, 'id', 64),
        label: assertBoundedString(o.label ?? o.relativePath, 'label', 200),
        relativePath: assertBoundedString(o.relativePath, 'relativePath', 260),
        packageType,
        role,
        expectedSha256:
          o.expectedSha256 === null || o.expectedSha256 === undefined || o.expectedSha256 === ''
            ? null
            : assertBoundedString(o.expectedSha256, 'expectedSha256', 80),
        worktreeKey:
          o.worktreeKey === null || o.worktreeKey === undefined || o.worktreeKey === ''
            ? null
            : assertWorktreeKey(o.worktreeKey),
        notes: assertBoundedString(o.notes ?? '', 'notes', 500),
      };
    });
  }

  function validateRemoteReceiptsArg(raw: unknown): RemoteVerificationReceipt[] {
    if (!Array.isArray(raw) || raw.length > 32) throw new Error('invalid_remote_receipts');
    return raw.map((item) => {
      if (!item || typeof item !== 'object') throw new Error('invalid_remote_receipt');
      const o = item as Record<string, unknown>;
      return {
        id: assertBoundedString(o.id ?? `rcpt-${randomUUID().slice(0, 6)}`, 'id', 64),
        source: assertBoundedString(o.source ?? 'manual', 'source', 160),
        remoteName: assertBoundedString(o.remoteName ?? 'origin', 'remoteName', 80),
        targetRef: assertBoundedString(o.targetRef ?? 'refs/heads/main', 'targetRef', 160),
        fullOid: assertBoundedString(o.fullOid, 'fullOid', 40),
        verifiedAt: assertBoundedString(o.verifiedAt ?? '', 'verifiedAt', 64),
        note: assertBoundedString(o.note ?? '', 'note', 500),
      };
    });
  }

  function handle<T>(
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<T> | T,
  ): void {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedSender(event, getWindow, expectedRendererUrl);
      return fn(event, ...args);
    });
  }

  handle('tracedesk:getState', async () => worker.refreshState());

  handle('tracedesk:chooseWorkspace', async () => {
    const win = getWindow();
    const pick = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择 P1 合成只读工作区目录（含 Genesis/runs.json 等）',
      properties: ['openDirectory'],
    });
    if (pick.canceled || !pick.filePaths[0]) {
      return { canceled: true as const };
    }
    const res = await worker.call('authorizeWorkspace', {
      rootPath: pick.filePaths[0],
    });
    return { canceled: false as const, ...res };
  });

  handle('tracedesk:pickProjectDirectory', async () => {
    const win = getWindow();
    const pick = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择只读项目目录（先预览读取范围与权限，不会自动读取或写入）',
      properties: ['openDirectory'],
    });
    if (pick.canceled || !pick.filePaths[0]) {
      return { canceled: true as const };
    }
    const rootPath = pick.filePaths[0];
    const preview = await worker.call('previewProjectScope', { rootPath });
    const previewToken = randomUUID();
    pendingPickedProjects.set(previewToken, { rootPath, createdAt: Date.now() });
    // Prune stale tokens older than 15 minutes.
    for (const [tok, entry] of pendingPickedProjects) {
      if (Date.now() - entry.createdAt > 15 * 60_000) pendingPickedProjects.delete(tok);
    }
    return { canceled: false as const, previewToken, preview };
  });

  handle('tracedesk:previewExistingProjectScope', async (_ev, workspaceId) => {
    return worker.call('previewExistingProjectScope', {
      workspaceId: assertWorkspaceId(workspaceId),
    });
  });

  handle('tracedesk:authorizeProjectWorkspace', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_project_auth_payload');
    const p = raw as Record<string, unknown>;
    const token = assertBoundedString(p.previewToken, 'previewToken', 128);
    const picked = pendingPickedProjects.get(token);
    if (!picked) throw new Error('invalid_or_expired_preview_token');

    const profile = p.profile as ProjectProfile;
    const sourceClass = p.sourceClass as SourceClass;
    if (!PROJECT_PROFILES.has(profile)) throw new Error('invalid_project_profile');
    if (!SOURCE_CLASSES.has(sourceClass)) throw new Error('invalid_source_class');
    const perms = (p.permissions ?? {}) as Record<string, unknown>;
    if (typeof perms.allowRetainHistory !== 'boolean' || typeof perms.allowGit !== 'boolean') {
      throw new Error('invalid_project_permissions');
    }

    const allowedPaths = validateAllowedPathsArg(p.allowedPaths);
    const manualMappings = validateManualMappingsArg(p.manualMappings);
    const label =
      typeof p.label === 'string' && p.label.trim()
        ? assertBoundedString(p.label.trim(), 'label', 120)
        : undefined;

    pendingPickedProjects.delete(token);
    return worker.call('authorizeProjectWorkspace', {
      rootPath: picked.rootPath,
      label,
      sourceClass,
      profile,
      allowedPaths,
      manualMappings,
      permissions: {
        allowRetainHistory: perms.allowRetainHistory,
        allowGit: perms.allowGit,
      },
    });
  });

  handle('tracedesk:updateProjectScope', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_project_scope_payload');
    const p = raw as Record<string, unknown>;
    const workspaceId = assertWorkspaceId(p.workspaceId);
    const profile = p.profile !== undefined ? (p.profile as ProjectProfile) : undefined;
    if (profile !== undefined && !PROJECT_PROFILES.has(profile)) {
      throw new Error('invalid_project_profile');
    }
    const sourceClass = p.sourceClass !== undefined ? (p.sourceClass as SourceClass) : undefined;
    if (sourceClass !== undefined && !SOURCE_CLASSES.has(sourceClass)) {
      throw new Error('invalid_source_class');
    }
    const allowedPaths = p.allowedPaths !== undefined ? validateAllowedPathsArg(p.allowedPaths) : undefined;
    const manualMappings =
      p.manualMappings !== undefined ? validateManualMappingsArg(p.manualMappings) : undefined;
    let permissions: { allowRetainHistory?: boolean; allowGit?: boolean } | undefined;
    if (p.permissions && typeof p.permissions === 'object') {
      const pm = p.permissions as Record<string, unknown>;
      permissions = {
        allowRetainHistory:
          typeof pm.allowRetainHistory === 'boolean' ? pm.allowRetainHistory : undefined,
        allowGit: typeof pm.allowGit === 'boolean' ? pm.allowGit : undefined,
      };
    }
    return worker.call('updateProjectScope', {
      workspaceId,
      profile,
      sourceClass,
      allowedPaths,
      manualMappings,
      permissions,
    });
  });

  handle('tracedesk:listProjectSnapshots', async (_ev, workspaceId) => {
    return worker.call('listProjectSnapshots', { workspaceId: assertWorkspaceId(workspaceId) });
  });

  handle('tracedesk:diffProjectSnapshots', async (_ev, workspaceId, beforeId, afterId) => {
    const b = beforeId === null || beforeId === undefined ? null : assertPositiveInt(beforeId, 'beforeId');
    return worker.call('diffProjectSnapshots', {
      workspaceId: assertWorkspaceId(workspaceId),
      beforeId: b,
      afterId: assertPositiveInt(afterId, 'afterId'),
    });
  });

  handle('tracedesk:getProjectEvidence', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_evidence_query');
    const p = raw as Record<string, unknown>;
    return worker.call('getProjectEvidence', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      snapshotId: assertPositiveInt(p.snapshotId, 'snapshotId'),
      relativePath: assertBoundedString(p.relativePath, 'relativePath', 256),
      locator:
        p.locator === null || p.locator === undefined
          ? null
          : assertBoundedString(p.locator, 'locator', 256),
      lineStart:
        p.lineStart === null || p.lineStart === undefined
          ? null
          : assertPositiveInt(p.lineStart, 'lineStart'),
      lineEnd:
        p.lineEnd === null || p.lineEnd === undefined
          ? null
          : assertPositiveInt(p.lineEnd, 'lineEnd'),
    });
  });

  handle('tracedesk:listProjectConfirmations', async (_ev, workspaceId) => {
    return worker.call('listProjectConfirmations', { workspaceId: assertWorkspaceId(workspaceId) });
  });

  handle('tracedesk:saveProjectConfirmation', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_confirmation_payload');
    const p = raw as Record<string, unknown>;
    const choice = p.choice as ProjectConfirmationChoice;
    if (!CONFIRMATION_CHOICES.has(choice)) throw new Error('invalid_confirmation_choice');
    return worker.call('saveProjectConfirmation', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      fieldKey: assertBoundedString(p.fieldKey, 'fieldKey', 160),
      targetLabel: assertBoundedString(p.targetLabel, 'targetLabel', 200),
      choice,
      note: assertBoundedString(p.note ?? '', 'note', 2000),
      boundPaths: validateAllowedPathsArg(p.boundPaths ?? []),
      boundSnapshotId: assertPositiveInt(p.boundSnapshotId, 'boundSnapshotId'),
    });
  });

  handle('tracedesk:revokeProjectConfirmation', async (_ev, workspaceId, confirmationId) => {
    return worker.call('revokeProjectConfirmation', {
      workspaceId: assertWorkspaceId(workspaceId),
      confirmationId: assertPositiveInt(confirmationId, 'confirmationId'),
    });
  });

  handle('tracedesk:reauthorizeWorkspace', async (_ev, workspaceId) => {
    const wsId = assertWorkspaceId(workspaceId);
    const win = getWindow();
    const pick = await dialog.showOpenDialog(win ?? undefined!, {
      title: '重新确认并授予该备份恢复工作区的只读目录权限',
      properties: ['openDirectory'],
    });
    if (pick.canceled || !pick.filePaths[0]) {
      return { canceled: true as const };
    }
    const res = await worker.call('reauthorizeWorkspace', {
      workspaceId: wsId,
      rootPath: pick.filePaths[0],
    });
    return { canceled: false as const, ...res };
  });

  handle('tracedesk:createSyntheticWorkspace', async () => {
    const fx = createSyntheticFixture('tracedesk-p1-ui-');
    ownedSyntheticFixtures.push(fx);
    const res = await worker.call('authorizeWorkspace', {
      rootPath: fx.root,
      label: `P0 合成示例 (${fx.root.slice(-6)})`,
      pollIntervalMs: 3000,
    });
    return res;
  });

  handle('tracedesk:reconcileNow', async (_ev, workspaceId) => {
    return worker.call('reconcileNow', { workspaceId: assertWorkspaceId(workspaceId) });
  });

  handle('tracedesk:setPaused', async (_ev, workspaceId, paused) => {
    if (typeof paused !== 'boolean') throw new Error('invalid_paused');
    return worker.call('setPaused', {
      workspaceId: assertWorkspaceId(workspaceId),
      paused,
    });
  });

  handle('tracedesk:revokeWorkspace', async (_ev, workspaceId, retainSanitized) => {
    if (typeof retainSanitized !== 'boolean') throw new Error('invalid_retain_sanitized');
    return worker.call('revokeWorkspace', {
      workspaceId: assertWorkspaceId(workspaceId),
      retainSanitized,
    });
  });

  handle('tracedesk:listReviews', async (_ev, workspaceId) => {
    return worker.call('listReviews', { workspaceId: assertWorkspaceId(workspaceId) });
  });

  handle('tracedesk:getReview', async (_ev, workspaceId, reviewId) => {
    return worker.call('getReview', {
      workspaceId: assertWorkspaceId(workspaceId),
      reviewId: assertPositiveInt(reviewId, 'reviewId'),
    });
  });

  handle('tracedesk:diffReviews', async (_ev, workspaceId, beforeId, afterId) => {
    const b = beforeId === null || beforeId === undefined ? null : assertPositiveInt(beforeId, 'beforeId');
    return worker.call('diffReviews', {
      workspaceId: assertWorkspaceId(workspaceId),
      beforeId: b,
      afterId: assertPositiveInt(afterId, 'afterId'),
    });
  });

  handle('tracedesk:listChecks', async (_ev, workspaceId) => {
    return worker.call('listChecks', {
      workspaceId: assertWorkspaceId(workspaceId),
      limit: 100,
    });
  });

  handle('tracedesk:listDecisions', async (_ev, workspaceId) => {
    return worker.call('listDecisions', { workspaceId: assertWorkspaceId(workspaceId) });
  });

  handle('tracedesk:getEvidenceFile', async (_ev, workspaceId, relativePath) => {
    return worker.call('getEvidenceFile', {
      workspaceId: assertWorkspaceId(workspaceId),
      relativePath: assertBoundedString(relativePath, 'relativePath', 256),
    });
  });

  handle('tracedesk:saveDecisionDraft', async (_ev, payload) => {
    return worker.call('saveDecisionDraft', validateDraftPayload(payload));
  });

  handle('tracedesk:commitDecision', async (_ev, payload) => {
    return worker.call('commitDecision', validateDraftPayload(payload));
  });

  handle('tracedesk:exportHandoffRequest', async (_ev, workspaceId, reviewId) => {
    return worker.call('exportHandoffRequest', {
      workspaceId: assertWorkspaceId(workspaceId),
      reviewId: assertPositiveInt(reviewId, 'reviewId'),
    });
  });

  handle('tracedesk:createBackup', async () => {
    return worker.call('createBackup', {});
  });

  handle('tracedesk:listBackups', async () => {
    const items = await worker.call('listBackups', {});
    // Return sanitized managed backup filenames (never raw user-profile absolute paths).
    return items.map((item) => ({
      backupFile: basename(item.backupPath),
      manifest: item.manifest,
      valid: item.valid,
      reason: item.reason,
    }));
  });

  handle('tracedesk:verifyBackup', async (_ev, backupFileName) => {
    const pair = resolveManagedBackupPair(worker.initParams.backupDir, backupFileName);
    return worker.call('verifyBackup', pair);
  });

  handle('tracedesk:restoreBackup', async (_ev, backupFileName) => {
    const pair = resolveManagedBackupPair(worker.initParams.backupDir, backupFileName);
    const res = await worker.restoreBackup(pair.backupPath, pair.manifestPath);
    if (!res.ok) return res;
    return { ok: true as const, manifest: res.manifest };
  });

  handle('tracedesk:restoreBackupFromDialog', async () => {
    const win = getWindow();
    const pick = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择已验证的 TraceDesk SQLite 备份文件',
      defaultPath: worker.initParams.backupDir,
      filters: [{ name: 'TraceDesk SQLite Backup', extensions: ['sqlite'] }],
      properties: ['openFile'],
    });
    if (pick.canceled || !pick.filePaths[0]) {
      return { canceled: true as const };
    }
    const backupPath = pick.filePaths[0];
    const manifestPath = backupPath.replace(/\.sqlite$/i, '.manifest.json');
    const res = await worker.restoreBackup(backupPath, manifestPath);
    if (!res.ok) return { canceled: false as const, ...res };
    return { canceled: false as const, ok: true as const, manifest: res.manifest };
  });

  handle('tracedesk:restartWorker', async () => {
    await worker.restartManual();
    return worker.refreshState();
  });

  // ============================
  // P2.1-B Worktrees, Tasks & Deliveries IPC (strictly sandboxed, zero arbitrary paths from renderer!)
  // ============================

  handle('tracedesk:previewWorktreeRegistry', async (_ev, workspaceId) => {
    const wsId = assertWorkspaceId(workspaceId);
    const preview = await worker.call('previewWorktreeRegistry', { workspaceId: wsId });
    const now = Date.now();
    for (const entry of preview.entries) {
      if (!entry.isPrimaryWorkspace) {
        pendingRegistryEntries.set(`${wsId}::${entry.adminId}`, {
          rootPath: entry.registeredPath,
          createdAt: now,
        });
      }
    }
    for (const [k, v] of pendingRegistryEntries) {
      if (now - v.createdAt > 15 * 60_000) pendingRegistryEntries.delete(k);
    }
    return preview;
  });

  handle('tracedesk:getWorktreeConfig', async (_ev, workspaceId) => {
    return worker.call('getWorktreeConfig', { workspaceId: assertWorkspaceId(workspaceId) });
  });

  handle('tracedesk:saveWorktreeConfig', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_worktree_config_payload');
    const p = raw as Record<string, unknown>;
    const workspaceId = assertWorkspaceId(p.workspaceId);
    const workflowMode = p.workflowMode !== undefined ? (p.workflowMode as WorkflowMode) : undefined;
    if (workflowMode !== undefined && !WORKFLOW_MODES.has(workflowMode)) {
      throw new Error('invalid_workflow_mode');
    }
    const manifestPaths =
      p.deliveryManifestPaths !== undefined
        ? (() => {
            if (!Array.isArray(p.deliveryManifestPaths) || p.deliveryManifestPaths.length > 16) {
              throw new Error('invalid_delivery_manifest_paths');
            }
            return p.deliveryManifestPaths.map((x) => assertBoundedString(x, 'manifestPath', 260));
          })()
        : undefined;
    return worker.call('saveWorktreeConfig', {
      workspaceId,
      allowWorktreeRegistry:
        typeof p.allowWorktreeRegistry === 'boolean' ? p.allowWorktreeRegistry : undefined,
      allowWorktreeHistory:
        typeof p.allowWorktreeHistory === 'boolean' ? p.allowWorktreeHistory : undefined,
      allowDeliveryFiles:
        typeof p.allowDeliveryFiles === 'boolean' ? p.allowDeliveryFiles : undefined,
      historyLimit: typeof p.historyLimit === 'number' ? p.historyLimit : undefined,
      mainlineRef:
        typeof p.mainlineRef === 'string' ? assertBoundedString(p.mainlineRef, 'mainlineRef', 160) : undefined,
      workflowMode,
      formalBasisWorktreeKey:
        p.formalBasisWorktreeKey === undefined
          ? undefined
          : p.formalBasisWorktreeKey === null
            ? null
            : assertWorktreeKey(p.formalBasisWorktreeKey),
      viewingWorktreeKey:
        p.viewingWorktreeKey === undefined
          ? undefined
          : p.viewingWorktreeKey === null
            ? null
            : assertWorktreeKey(p.viewingWorktreeKey),
      deliveryManifestPaths: manifestPaths,
      manualDeliveryFiles:
        p.manualDeliveryFiles !== undefined ? validateManualDeliveryFilesArg(p.manualDeliveryFiles) : undefined,
      remoteReceipts:
        p.remoteReceipts !== undefined ? validateRemoteReceiptsArg(p.remoteReceipts) : undefined,
    });
  });

  handle('tracedesk:authorizeRegistryWorktree', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_registry_auth_payload');
    const p = raw as Record<string, unknown>;
    const workspaceId = assertWorkspaceId(p.workspaceId);
    const adminId = assertBoundedString(p.adminId, 'adminId', 200);
    const cached = pendingRegistryEntries.get(`${workspaceId}::${adminId}`);
    if (!cached) throw new Error('invalid_or_expired_registry_preview');
    const roleHint = p.roleHint !== undefined ? (p.roleHint as WorktreeRoleHint) : 'other';
    if (!WORKTREE_ROLES.has(roleHint)) throw new Error('invalid_worktree_role');
    return worker.call('addAuthorizedWorktree', {
      workspaceId,
      rootPath: cached.rootPath,
      alias: typeof p.alias === 'string' && p.alias.trim() ? assertBoundedString(p.alias.trim(), 'alias', 120) : undefined,
      roleHint,
      allowContentRead: true,
      allowDeliveryFiles: typeof p.allowDeliveryFiles === 'boolean' ? p.allowDeliveryFiles : true,
    });
  });

  handle('tracedesk:pickSiblingWorktree', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_pick_sibling_payload');
    const p = raw as Record<string, unknown>;
    const workspaceId = assertWorkspaceId(p.workspaceId);
    const roleHint = p.roleHint !== undefined ? (p.roleHint as WorktreeRoleHint) : 'other';
    if (!WORKTREE_ROLES.has(roleHint)) throw new Error('invalid_worktree_role');
    const win = getWindow();
    const pick = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择要关联到该项目的只读工作树或交付目录',
      properties: ['openDirectory'],
    });
    if (pick.canceled || !pick.filePaths[0]) {
      return { canceled: true as const };
    }
    const res = await worker.call('addAuthorizedWorktree', {
      workspaceId,
      rootPath: pick.filePaths[0],
      alias: typeof p.alias === 'string' && p.alias.trim() ? assertBoundedString(p.alias.trim(), 'alias', 120) : undefined,
      roleHint,
      allowContentRead: true,
      allowDeliveryFiles: typeof p.allowDeliveryFiles === 'boolean' ? p.allowDeliveryFiles : true,
    });
    return { canceled: false as const, ...res };
  });

  handle('tracedesk:revokeAuthorizedWorktree', async (_ev, workspaceId, worktreeKey) => {
    return worker.call('revokeAuthorizedWorktree', {
      workspaceId: assertWorkspaceId(workspaceId),
      worktreeKey: assertWorktreeKey(worktreeKey),
    });
  });

  handle('tracedesk:reauthorizeSiblingWorktree', async (_ev, workspaceId, worktreeKey) => {
    const wsId = assertWorkspaceId(workspaceId);
    const wtKey = assertWorktreeKey(worktreeKey);
    const win = getWindow();
    const pick = await dialog.showOpenDialog(win ?? undefined!, {
      title: '重新确认并授予该恢复工作树的只读目录权限',
      properties: ['openDirectory'],
    });
    if (pick.canceled || !pick.filePaths[0]) {
      return { canceled: true as const };
    }
    const res = await worker.call('reauthorizeSiblingWorktree', {
      workspaceId: wsId,
      worktreeKey: wtKey,
      rootPath: pick.filePaths[0],
    });
    return { canceled: false as const, ...res };
  });

  handle('tracedesk:listWorktreeSnapshots', async (_ev, workspaceId) => {
    return worker.call('listWorktreeSnapshots', { workspaceId: assertWorkspaceId(workspaceId) });
  });

  handle('tracedesk:reconcileWorktrees', async (_ev, workspaceId) => {
    return worker.call('reconcileWorktrees', { workspaceId: assertWorkspaceId(workspaceId) });
  });

  handle('tracedesk:compareCommits', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_compare_commits_payload');
    const p = raw as Record<string, unknown>;
    const subpaths = Array.isArray(p.subpaths)
      ? p.subpaths.slice(0, 8).map((s) => assertBoundedString(s, 'subpath', 200))
      : undefined;
    return worker.call('compareCommits', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      baseRef: assertBoundedString(p.baseRef, 'baseRef', 160),
      targetRef: assertBoundedString(p.targetRef, 'targetRef', 160),
      subpaths,
    });
  });

  handle('tracedesk:reverseLookupDeliveryFile', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_reverse_lookup_payload');
    const p = raw as Record<string, unknown>;
    return worker.call('reverseLookupDeliveryFile', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      worktreeKey: assertWorktreeKey(p.worktreeKey),
      relativePath: assertBoundedString(p.relativePath, 'relativePath', 260),
    });
  });

  handle('tracedesk:pickAndReverseLookupDeliveryFile', async (_ev, workspaceId, worktreeKey) => {
    const wsId = assertWorkspaceId(workspaceId);
    const wtKey = assertWorktreeKey(worktreeKey);
    const st = await worker.refreshState();
    const summary = st.workspaces.find((w) => w.workspace.workspaceId === wsId);
    if (!summary) throw new Error('workspace_not_found');
    const cfg = await worker.call('getWorktreeConfig', { workspaceId: wsId });
    const baseDir =
      wtKey === 'primary'
        ? summary.workspace.realRootPath
        : cfg.authorizedWorktrees.find((a) => a.worktreeKey === wtKey)?.realRootPath;
    if (!baseDir) throw new Error('authorized_worktree_not_found');

    const win = getWindow();
    const pick = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择该已授权工作树内的文件以计算 SHA-256 并反查交付清单',
      defaultPath: baseDir,
      properties: ['openFile'],
    });
    if (pick.canceled || !pick.filePaths[0]) {
      return { canceled: true as const };
    }
    const proc = process as NodeJS.Process & { noAsar?: boolean };
    const prevNoAsar = proc.noAsar;
    proc.noAsar = true;
    let pickedReal: string;
    let baseReal: string;
    try {
      pickedReal = realpathSync(pick.filePaths[0]);
      baseReal = realpathSync(baseDir);
    } finally {
      if (prevNoAsar === undefined) delete proc.noAsar;
      else proc.noAsar = prevNoAsar;
    }
    if (!isPathStrictlyInside(baseReal, pickedReal)) {
      throw new Error('picked_file_outside_authorized_worktree');
    }
    const rel = relative(baseReal, pickedReal).replace(/\\/g, '/');
    const result = await worker.call('reverseLookupDeliveryFile', {
      workspaceId: wsId,
      worktreeKey: wtKey,
      relativePath: rel,
    });
    return { canceled: false as const, result };
  });

  handle('tracedesk:createTask', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_create_task_payload');
    const p = raw as Record<string, unknown>;
    const workflowMode = p.workflowMode !== undefined ? (p.workflowMode as WorkflowMode) : 'unspecified';
    if (!WORKFLOW_MODES.has(workflowMode)) throw new Error('invalid_workflow_mode');
    const status = p.status !== undefined ? (p.status as ProjectTaskStatus) : 'active';
    if (!TASK_STATUSES.has(status)) throw new Error('invalid_task_status');
    return worker.call('createTask', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      projectTaskKey: assertBoundedString(p.projectTaskKey, 'projectTaskKey', 80),
      title: assertBoundedString(p.title, 'title', 160),
      deliveryGoal: assertBoundedString(p.deliveryGoal ?? '', 'deliveryGoal', 500),
      roundLabel: typeof p.roundLabel === 'string' ? assertBoundedString(p.roundLabel, 'roundLabel', 64) : 'round-1',
      workflowMode,
      status,
      formalWriterWorktreeKey:
        p.formalWriterWorktreeKey === null || p.formalWriterWorktreeKey === undefined || p.formalWriterWorktreeKey === ''
          ? null
          : assertWorktreeKey(p.formalWriterWorktreeKey),
      formalWriterTool:
        p.formalWriterTool === null || p.formalWriterTool === undefined || p.formalWriterTool === ''
          ? null
          : assertBoundedString(p.formalWriterTool, 'formalWriterTool', 80),
      stopPoints: Array.isArray(p.stopPoints)
        ? p.stopPoints.slice(0, 12).map((s) => assertBoundedString(s, 'stopPoint', 240))
        : [],
      origin: EPISTEMIC_LEVELS.has(p.origin as EpistemicLevel) ? (p.origin as EpistemicLevel) : 'user_specified',
    });
  });

  handle('tracedesk:handoffTaskWriter', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_handoff_writer_payload');
    const p = raw as Record<string, unknown>;
    const taskId = assertBoundedString(p.taskId, 'taskId', 32);
    if (!TASK_ID_RE.test(taskId)) throw new Error('invalid_task_id');
    const status = p.status !== undefined ? (p.status as ProjectTaskStatus) : undefined;
    if (status !== undefined && !TASK_STATUSES.has(status)) throw new Error('invalid_task_status');
    return worker.call('handoffTaskWriter', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      taskId,
      stopCurrentWriter: typeof p.stopCurrentWriter === 'boolean' ? p.stopCurrentWriter : undefined,
      newWriterWorktreeKey:
        p.newWriterWorktreeKey === undefined
          ? undefined
          : p.newWriterWorktreeKey === null || p.newWriterWorktreeKey === ''
            ? null
            : assertWorktreeKey(p.newWriterWorktreeKey),
      newWriterTool:
        p.newWriterTool === undefined
          ? undefined
          : p.newWriterTool === null || p.newWriterTool === ''
            ? null
            : assertBoundedString(p.newWriterTool, 'newWriterTool', 80),
      roundLabel: typeof p.roundLabel === 'string' ? assertBoundedString(p.roundLabel, 'roundLabel', 64) : undefined,
      status,
    });
  });

  handle('tracedesk:saveTaskBinding', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_task_binding_payload');
    const p = raw as Record<string, unknown>;
    const action = p.action as TaskBindingAction;
    if (!BINDING_ACTIONS.has(action)) throw new Error('invalid_binding_action');
    const taskId =
      p.taskId === null || p.taskId === undefined || p.taskId === ''
        ? null
        : assertBoundedString(p.taskId, 'taskId', 32);
    if (taskId && !TASK_ID_RE.test(taskId)) throw new Error('invalid_task_id');
    return worker.call('saveTaskBinding', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      taskId,
      action,
      worktreeKey:
        p.worktreeKey === null || p.worktreeKey === undefined || p.worktreeKey === ''
          ? null
          : assertWorktreeKey(p.worktreeKey),
      commitOid:
        p.commitOid === null || p.commitOid === undefined || p.commitOid === ''
          ? null
          : assertBoundedString(p.commitOid, 'commitOid', 40),
      branchName:
        p.branchName === null || p.branchName === undefined || p.branchName === ''
          ? null
          : assertBoundedString(p.branchName, 'branchName', 160),
      handoffPath:
        p.handoffPath === null || p.handoffPath === undefined || p.handoffPath === ''
          ? null
          : assertBoundedString(p.handoffPath, 'handoffPath', 260),
      note: assertBoundedString(p.note ?? '', 'note', 1000),
      epistemicLevel: EPISTEMIC_LEVELS.has(p.epistemicLevel as EpistemicLevel)
        ? (p.epistemicLevel as EpistemicLevel)
        : 'user_specified',
      supersedesBindingId:
        p.supersedesBindingId === null || p.supersedesBindingId === undefined
          ? null
          : assertPositiveInt(p.supersedesBindingId, 'supersedesBindingId'),
    });
  });

  handle('tracedesk:undoTaskBinding', async (_ev, workspaceId, bindingId) => {
    return worker.call('undoTaskBinding', {
      workspaceId: assertWorkspaceId(workspaceId),
      bindingId: assertPositiveInt(bindingId, 'bindingId'),
    });
  });

  handle('tracedesk:freezeCandidate', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_freeze_candidate_payload');
    const p = raw as Record<string, unknown>;
    const taskId =
      p.taskId === null || p.taskId === undefined || p.taskId === ''
        ? null
        : assertBoundedString(p.taskId, 'taskId', 32);
    if (taskId && !TASK_ID_RE.test(taskId)) throw new Error('invalid_task_id');
    return worker.call('freezeCandidate', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      taskId,
      roundLabel: assertBoundedString(p.roundLabel ?? 'round-1', 'roundLabel', 64),
      candidateLabel: assertBoundedString(p.candidateLabel, 'candidateLabel', 120),
      revisionLabel: assertBoundedString(p.revisionLabel ?? 'rev 1', 'revisionLabel', 64),
      ruleVersion: p.ruleVersion ? assertBoundedString(p.ruleVersion, 'ruleVersion', 80) : null,
      baselineCommit: p.baselineCommit ? assertBoundedString(p.baselineCommit, 'baselineCommit', 40) : null,
      frozenCodeCommit: p.frozenCodeCommit ? assertBoundedString(p.frozenCodeCommit, 'frozenCodeCommit', 40) : null,
      workingCopyScope: assertBoundedString(p.workingCopyScope ?? 'clean', 'workingCopyScope', 120),
      integrationCommit: p.integrationCommit ? assertBoundedString(p.integrationCommit, 'integrationCommit', 40) : null,
      handoffCommit: p.handoffCommit ? assertBoundedString(p.handoffCommit, 'handoffCommit', 40) : null,
      signoffOrArchiveCommit: p.signoffOrArchiveCommit
        ? assertBoundedString(p.signoffOrArchiveCommit, 'signoffOrArchiveCommit', 40)
        : null,
      buildInputs: (p.buildInputs ?? null) as DeliveryBuildInputs | null,
      artifacts: Array.isArray(p.artifacts) ? (p.artifacts as DeliveryArtifactSpec[]).slice(0, 32) : [],
      ownerDecision: (p.ownerDecision ?? null) as DeliveryOwnerDecision | null,
    });
  });

  handle('tracedesk:recordDeliveryRun', async (_ev, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_delivery_run_payload');
    const p = raw as Record<string, unknown>;
    return worker.call('recordDeliveryRun', {
      workspaceId: assertWorkspaceId(p.workspaceId),
      run: p.run as DeliveryRunInput,
    });
  });
}

export { join };
