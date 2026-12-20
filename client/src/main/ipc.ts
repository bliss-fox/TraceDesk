import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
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
  ManualDocMapping,
  ManualMappingRole,
  ProjectConfirmationChoice,
  ProjectProfile,
  SourceClass,
} from '../core/types.js';
import type { WorkerHost } from './worker-host.js';

const WORKSPACE_ID_RE = /^ws-[a-f0-9]{8}$/;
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
}

export { join };
