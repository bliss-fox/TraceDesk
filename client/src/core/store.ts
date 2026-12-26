import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createVerifiedConsistentBackup,
  ensureV5CoreTables,
  importMissingLegacyEvidenceFromBackup,
  normalizeLegacyVerdict,
  prepareDatabaseForCurrentSchema,
  previewLegacyEvidenceRecovery,
  readBoundedManifestJson,
  repairDanglingRunLinksOnDb,
  streamHashAndOptionalCopy,
  verifyBackupPair,
  verifySqliteAllowlistAndIntegrity,
  type MigrationPreflightOptions,
  type MigrationPreflightResult,
} from './migration.js';
import { analyzeProjectBatch, buildSnapshotDiff } from './project-analyzer.js';
import {
  MAX_PROJECT_DOC_BYTES,
  normalizeRelativePath,
  probeLinkedFilesInScope,
  probeLiveTrackedFile,
  sanitizeManualMappings,
  validateProjectAllowedPaths,
  type LinkedFileProbe,
  type ProjectReadBatch,
} from './project-scope.js';
import { indexRunsById, isUnresolvedFailure, validateRunResolutionLink } from './run-links.js';
import {
  inspectGitWorktree,
  normalizeForCompare,
  readBoundedFileInScope,
  ScopeSecurityError,
  sha256,
  validateAuthorizedRoot,
} from './scope.js';
import {
  EVALUATOR_VERSION,
  SCHEMA_VERSION,
  type AppPreferences,
  type AttentionFeedItem,
  type BackupListItem,
  type BackupManifest,
  type BackupStatus,
  type CapturedFileMeta,
  type CheckVia,
  type CollectionCheck,
  type DecisionAcknowledgementRecord,
  type DecisionFileReviewView,
  type DecisionRecord,
  type DecisionStatus,
  type EvidenceUnavailableReason,
  type GlobalSearchHit,
  type LegacyArchiveBundle,
  type LegacyCandidateArchiveRecord,
  type LegacyEvidenceImportPreview,
  type LegacyEvidenceImportResult,
  type LegacyRunArchiveRecord,
  type ManualDocMapping,
  type ProjectEvidenceView,
  type ProjectOverview,
  type ProjectScopeConfig,
  type ProjectSnapshot,
  type PruneSnapshotsResult,
  type ReconcileResult,
  type RunLinkRepairReason,
  type RunLinkRepairRecord,
  type RunVerdict,
  type SnapshotDiffResult,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
  type VerificationRunRecord,
  type WindowBoundsSetting,
  type WorkspaceRecord,
  type WorkspaceSummary,
  type WorktreeIdentity,
} from './types.js';

const DEFAULT_PREFERENCES: AppPreferences = {
  defaultPollIntervalMs: 60_000,
  desktopNotificationsEnabled: true,
  theme: 'system',
};

export type TraceDeskStoreOptions = MigrationPreflightOptions;

export type StagedVerifiedBackup = {
  manifest: BackupManifest;
  stagedPath: string;
};

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseNullableJson<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizeWorktreeJson(raw: unknown): WorktreeIdentity | null {
  const parsed = parseNullableJson<Partial<WorktreeIdentity>>(raw);
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    isGitRepo: Boolean(parsed.isGitRepo),
    gitAvailable: parsed.gitAvailable !== false,
    worktreeRoot: typeof parsed.worktreeRoot === 'string' ? parsed.worktreeRoot : null,
    gitDir: typeof parsed.gitDir === 'string' ? parsed.gitDir : null,
    head: typeof parsed.head === 'string' ? parsed.head : null,
    branch: typeof parsed.branch === 'string' ? parsed.branch : null,
    detached: Boolean(parsed.detached),
    upstreamRef: typeof parsed.upstreamRef === 'string' ? parsed.upstreamRef : null,
    aheadCount: typeof parsed.aheadCount === 'number' && Number.isFinite(parsed.aheadCount) ? parsed.aheadCount : null,
    behindCount: typeof parsed.behindCount === 'number' && Number.isFinite(parsed.behindCount) ? parsed.behindCount : null,
    dirty: Boolean(parsed.dirty),
    stagedCount: typeof parsed.stagedCount === 'number' && Number.isFinite(parsed.stagedCount) ? parsed.stagedCount : 0,
    unstagedCount: typeof parsed.unstagedCount === 'number' && Number.isFinite(parsed.unstagedCount) ? parsed.unstagedCount : 0,
    untrackedCount: typeof parsed.untrackedCount === 'number' && Number.isFinite(parsed.untrackedCount) ? parsed.untrackedCount : 0,
    conflictedCount: typeof parsed.conflictedCount === 'number' && Number.isFinite(parsed.conflictedCount) ? parsed.conflictedCount : 0,
    dirtyFiles: Array.isArray(parsed.dirtyFiles) ? parsed.dirtyFiles : [],
    dirtyFilesTruncated: Boolean(parsed.dirtyFilesTruncated),
    statusDigest: typeof parsed.statusDigest === 'string' ? parsed.statusDigest : 'unknown',
    error: typeof parsed.error === 'string' ? parsed.error : null,
  };
}

function normalizeOverviewJson(raw: unknown, fallbackCreatedAt: string): ProjectOverview {
  const parsed = parseJson<Partial<ProjectOverview>>(raw, {});
  const checklists = Array.isArray(parsed.checklists) ? parsed.checklists : [];
  const gaps = Array.isArray(parsed.gaps)
    ? parsed.gaps.filter(
        (g): g is ProjectOverview['gaps'][number] =>
          Boolean(g && typeof g === 'object' && typeof (g as { title?: unknown }).title === 'string'),
      )
    : [];
  return {
    projectName: typeof parsed.projectName === 'string' ? parsed.projectName : '',
    analyzedAt: typeof parsed.analyzedAt === 'string' ? parsed.analyzedAt : fallbackCreatedAt,
    trackedFiles: Array.isArray(parsed.trackedFiles) ? parsed.trackedFiles : [],
    docs: Array.isArray(parsed.docs) ? parsed.docs : [],
    checklists,
    mappedSections: Array.isArray(parsed.mappedSections) ? parsed.mappedSections : [],
    gaps,
    checklistTotal:
      typeof parsed.checklistTotal === 'number' && Number.isFinite(parsed.checklistTotal)
        ? parsed.checklistTotal
        : checklists.length,
    checklistDone:
      typeof parsed.checklistDone === 'number' && Number.isFinite(parsed.checklistDone)
        ? parsed.checklistDone
        : checklists.filter((c) => Boolean(c.checked)).length,
    hasErrors: Boolean(parsed.hasErrors) || gaps.some((g) => g.severity === 'error'),
  };
}

function normalizeScopeJson(raw: unknown): ProjectScopeConfig {
  const parsed = parseJson<Record<string, unknown>>(raw, {});
  const rawAllowed = Array.isArray(parsed.allowedPaths)
    ? parsed.allowedPaths.filter((p): p is string => typeof p === 'string')
    : [];
  let allowedPaths: string[] = [];
  try {
    allowedPaths = validateProjectAllowedPaths(rawAllowed);
  } catch {
    allowedPaths = [];
  }
  const manualMappings = sanitizeManualMappings(
    Array.isArray(parsed.manualMappings) ? (parsed.manualMappings as ManualDocMapping[]) : [],
    allowedPaths,
  );
  const perms = (parsed.permissions ?? {}) as Record<string, unknown>;
  const allowGit =
    typeof parsed.allowGit === 'boolean'
      ? parsed.allowGit
      : typeof perms.allowGit === 'boolean'
        ? perms.allowGit
        : true;
  const allowRetainHistory =
    typeof parsed.allowRetainHistory === 'boolean'
      ? parsed.allowRetainHistory
      : typeof perms.allowRetainHistory === 'boolean'
        ? perms.allowRetainHistory
        : true;
  return { allowedPaths, manualMappings, allowGit, allowRetainHistory };
}

export class TraceDeskStore {
  readonly dbPath: string;
  private readonly storeOptions: TraceDeskStoreOptions;
  private lastMigrationResult: MigrationPreflightResult;
  private db: DatabaseSync;

  constructor(dbPath: string, options: TraceDeskStoreOptions = {}) {
    this.dbPath = dbPath;
    this.storeOptions = options;
    mkdirSync(dirname(dbPath), { recursive: true });
    // Unified preflight + staged conversion BEFORE opening live handle for writes.
    this.lastMigrationResult = prepareDatabaseForCurrentSchema(dbPath, options);
    this.db = this.openDatabase(dbPath);
    this.initSchema();
  }

  getLastMigrationResult(): MigrationPreflightResult {
    return this.lastMigrationResult;
  }

  private openDatabase(path: string): DatabaseSync {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = DELETE;');
    db.exec('PRAGMA synchronous = FULL;');
    return db;
  }

  private initSchema(): void {
    ensureV5CoreTables(this.db);
    this.db
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('schema_version', String(SCHEMA_VERSION));
    this.db
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('evaluator_version', EVALUATOR_VERSION);
    this.withImmediateTx(() => {
      repairDanglingRunLinksOnDb(this.db);
    });
  }

  getSqliteInfo(): { sqliteVersion: string; journalMode: string; dbSizeBytes: number | null } {
    const ver = this.db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    const jm = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    let dbSizeBytes: number | null = null;
    try {
      dbSizeBytes = statSync(this.dbPath).size;
    } catch {
      dbSizeBytes = null;
    }
    return { sqliteVersion: ver.v, journalMode: jm.journal_mode, dbSizeBytes };
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  // ── Settings ────────────────────────────────────────────────────────────────

  getPreferences(): AppPreferences {
    const row = this.db.prepare("SELECT value_json FROM app_settings WHERE key = 'preferences'").get() as
      | { value_json: string }
      | undefined;
    const saved = parseJson<Partial<AppPreferences>>(row?.value_json, {});
    return {
      defaultPollIntervalMs:
        typeof saved.defaultPollIntervalMs === 'number' && saved.defaultPollIntervalMs >= 5_000
          ? Math.min(3_600_000, Math.floor(saved.defaultPollIntervalMs))
          : DEFAULT_PREFERENCES.defaultPollIntervalMs,
      desktopNotificationsEnabled:
        typeof saved.desktopNotificationsEnabled === 'boolean'
          ? saved.desktopNotificationsEnabled
          : DEFAULT_PREFERENCES.desktopNotificationsEnabled,
      theme: saved.theme === 'light' || saved.theme === 'dark' || saved.theme === 'system' ? saved.theme : 'system',
    };
  }

  updatePreferences(patch: Partial<AppPreferences>): AppPreferences {
    const cur = this.getPreferences();
    const next: AppPreferences = {
      defaultPollIntervalMs:
        typeof patch.defaultPollIntervalMs === 'number' && Number.isFinite(patch.defaultPollIntervalMs)
          ? Math.max(5_000, Math.min(3_600_000, Math.floor(patch.defaultPollIntervalMs)))
          : cur.defaultPollIntervalMs,
      desktopNotificationsEnabled:
        typeof patch.desktopNotificationsEnabled === 'boolean'
          ? patch.desktopNotificationsEnabled
          : cur.desktopNotificationsEnabled,
      theme:
        patch.theme === 'light' || patch.theme === 'dark' || patch.theme === 'system' ? patch.theme : cur.theme,
    };
    this.db
      .prepare(
        `INSERT INTO app_settings(key, value_json, updated_at) VALUES ('preferences', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(next), nowIso());
    return next;
  }

  getWindowBounds(): WindowBoundsSetting | null {
    const row = this.db.prepare("SELECT value_json FROM app_settings WHERE key = 'window_bounds'").get() as
      | { value_json: string }
      | undefined;
    const b = parseNullableJson<WindowBoundsSetting>(row?.value_json);
    if (!b || typeof b.width !== 'number' || typeof b.height !== 'number') return null;
    return b;
  }

  saveWindowBounds(bounds: WindowBoundsSetting): void {
    this.db
      .prepare(
        `INSERT INTO app_settings(key, value_json, updated_at) VALUES ('window_bounds', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(bounds), nowIso());
  }

  // ── Workspaces ──────────────────────────────────────────────────────────────

  private mapWorkspace(row: Record<string, unknown>): WorkspaceRecord {
    return {
      workspaceId: String(row.workspace_id),
      label: String(row.label),
      rootPath: String(row.root_path),
      realRootPath: String(row.real_root_path),
      authGeneration: Number(row.auth_generation),
      pinned: Number(row.pinned) === 1,
      paused: Number(row.paused) === 1,
      notificationsEnabled: Number(row.notifications_enabled) === 1,
      pollIntervalMs: row.poll_interval_ms == null ? null : Number(row.poll_interval_ms),
      projectScope: normalizeScopeJson(row.project_scope_json),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastSignalAt: (row.last_signal_at as string | null) ?? null,
      lastSuccessCheckAt: (row.last_success_check_at as string | null) ?? null,
      lastSnapshotAt: (row.last_snapshot_at as string | null) ?? null,
      lastCheckState: String(row.last_check_state) as WorkspaceRecord['lastCheckState'],
      lastCheckReason: (row.last_check_reason as string | null) ?? null,
      lastWorktree: normalizeWorktreeJson(row.last_worktree_json),
    };
  }

  listWorkspaces(): WorkspaceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM workspaces ORDER BY pinned DESC, updated_at DESC, created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapWorkspace(r));
  }

  getWorkspace(workspaceId: string): WorkspaceRecord | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWorkspace(row) : null;
  }

  addWorkspace(input: {
    rootPath: string;
    label?: string;
    allowedPaths: string[];
    manualMappings?: ManualDocMapping[];
    allowGit: boolean;
    allowRetainHistory: boolean;
    notificationsEnabled?: boolean;
    pollIntervalMs?: number | null;
  }): WorkspaceRecord {
    const { rootPath, realRootPath } = validateAuthorizedRoot(input.rootPath);
    const allowedPaths = validateProjectAllowedPaths(input.allowedPaths);
    const manualMappings = sanitizeManualMappings(input.manualMappings, allowedPaths);

    // Prevent adding the exact same canonical directory twice
    const existing = this.listWorkspaces().find(
      (w) => normalizeForCompare(w.realRootPath) === normalizeForCompare(realRootPath),
    );
    if (existing) {
      throw new ScopeSecurityError('workspace_already_exists', `该项目已在工作台中：${existing.label}`);
    }

    const now = nowIso();
    const workspaceId = `ws-${randomUUID().slice(0, 12)}`;
    const cleanLabel = (input.label?.trim() || rootPath.split(/[\\/]/).filter(Boolean).pop() || 'Project').slice(0, 80);
    const scope: ProjectScopeConfig = {
      allowedPaths,
      manualMappings,
      allowGit: Boolean(input.allowGit),
      allowRetainHistory: Boolean(input.allowRetainHistory),
    };

    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO workspaces (
            workspace_id, label, root_path, real_root_path, auth_generation, pinned, paused,
            notifications_enabled, poll_interval_ms, project_scope_json, created_at, updated_at, last_check_state
          ) VALUES (?, ?, ?, ?, 1, 0, 0, ?, ?, ?, ?, ?, 'idle')`,
        )
        .run(
          workspaceId,
          cleanLabel,
          rootPath,
          realRootPath,
          input.notificationsEnabled === false ? 0 : 1,
          typeof input.pollIntervalMs === 'number' && input.pollIntervalMs >= 5000 ? Math.floor(input.pollIntervalMs) : null,
          JSON.stringify(scope),
          now,
          now,
        );
    });

    return this.getWorkspace(workspaceId)!;
  }

  renameWorkspace(workspaceId: string, label: string): WorkspaceRecord {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${workspaceId}`);
    const clean = label.trim().slice(0, 80);
    if (!clean) throw new Error('empty_label');
    this.db.prepare('UPDATE workspaces SET label = ?, updated_at = ? WHERE workspace_id = ?').run(clean, nowIso(), workspaceId);
    return this.getWorkspace(workspaceId)!;
  }

  pinWorkspace(workspaceId: string, pinned: boolean): WorkspaceRecord {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${workspaceId}`);
    this.db
      .prepare('UPDATE workspaces SET pinned = ?, updated_at = ? WHERE workspace_id = ?')
      .run(pinned ? 1 : 0, nowIso(), workspaceId);
    return this.getWorkspace(workspaceId)!;
  }

  setPaused(workspaceId: string, paused: boolean): WorkspaceRecord {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${workspaceId}`);
    this.db
      .prepare('UPDATE workspaces SET paused = ?, updated_at = ? WHERE workspace_id = ?')
      .run(paused ? 1 : 0, nowIso(), workspaceId);
    return this.getWorkspace(workspaceId)!;
  }

  updateProjectScope(
    workspaceId: string,
    update: {
      allowedPaths?: string[];
      manualMappings?: ManualDocMapping[];
      allowGit?: boolean;
      allowRetainHistory?: boolean;
      notificationsEnabled?: boolean;
      pollIntervalMs?: number | null;
    },
  ): WorkspaceRecord {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${workspaceId}`);
    const prev = ws.projectScope;
    const allowedPaths =
      update.allowedPaths !== undefined ? validateProjectAllowedPaths(update.allowedPaths) : prev.allowedPaths;
    const manualMappings = sanitizeManualMappings(
      update.manualMappings !== undefined ? update.manualMappings : prev.manualMappings,
      allowedPaths,
    );
    const nextScope: ProjectScopeConfig = {
      allowedPaths,
      manualMappings,
      allowGit: update.allowGit !== undefined ? Boolean(update.allowGit) : prev.allowGit,
      allowRetainHistory:
        update.allowRetainHistory !== undefined ? Boolean(update.allowRetainHistory) : prev.allowRetainHistory,
    };
    const nextNotify =
      update.notificationsEnabled !== undefined ? Boolean(update.notificationsEnabled) : ws.notificationsEnabled;
    const nextPoll =
      update.pollIntervalMs === undefined
        ? ws.pollIntervalMs
        : update.pollIntervalMs === null
          ? null
          : Math.max(5_000, Math.min(3_600_000, Math.floor(update.pollIntervalMs)));

    let purgedBlobs = false;
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE workspaces
           SET project_scope_json = ?, notifications_enabled = ?, poll_interval_ms = ?, updated_at = ?
           WHERE workspace_id = ?`,
        )
        .run(JSON.stringify(nextScope), nextNotify ? 1 : 0, nextPoll, nowIso(), workspaceId);

      if (prev.allowRetainHistory && !nextScope.allowRetainHistory) {
        this.db.prepare('DELETE FROM project_snapshot_blobs WHERE workspace_id = ?').run(workspaceId);
        purgedBlobs = true;
      }
    });
    if (purgedBlobs) {
      this.db.exec('VACUUM');
    }
    return this.getWorkspace(workspaceId)!;
  }

  /**
   * Standard desktop Remove Project: cascades all local SQLite records for the workspace
   * and reclaims space with VACUUM. Never touches any file in the target repository.
   */
  removeWorkspace(workspaceId: string): boolean {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) return false;
    this.withImmediateTx(() => {
      this.db.prepare('DELETE FROM workspaces WHERE workspace_id = ?').run(workspaceId);
    });
    this.db.exec('VACUUM');
    return true;
  }

  recordSignal(workspaceId: string, expectedAuthGeneration: number): boolean {
    const now = nowIso();
    const res = this.db
      .prepare('UPDATE workspaces SET last_signal_at = ? WHERE workspace_id = ? AND auth_generation = ? AND paused = 0')
      .run(now, workspaceId, expectedAuthGeneration);
    return Number(res.changes) > 0;
  }

  // ── Snapshots, Diff & Evidence ──────────────────────────────────────────────

  private mapSnapshot(row: Record<string, unknown>): ProjectSnapshot {
    const createdAt = String(row.created_at);
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      authGeneration: Number(row.auth_generation),
      fingerprint: String(row.fingerprint),
      via: String(row.via) as CheckVia,
      evaluatorVersion: String(row.evaluator_version),
      createdAt,
      worktree: normalizeWorktreeJson(row.worktree_json) ?? {
        isGitRepo: false,
        gitAvailable: false,
        worktreeRoot: null,
        gitDir: null,
        head: null,
        branch: null,
        detached: false,
        upstreamRef: null,
        aheadCount: null,
        behindCount: null,
        dirty: false,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
        dirtyFiles: [],
        dirtyFilesTruncated: false,
        statusDigest: 'unknown',
        error: null,
      },
      overview: normalizeOverviewJson(row.overview_json, createdAt),
      sourceDigests: parseJson<Record<string, string | null>>(row.source_digests_json, {}),
    };
  }

  private mapCheck(row: Record<string, unknown>): CollectionCheck {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      via: String(row.via) as CheckVia,
      state: String(row.state) as CollectionCheck['state'],
      reason: (row.reason as string | null) ?? null,
      checkedAt: String(row.checked_at),
      snapshotId: row.snapshot_id == null ? null : Number(row.snapshot_id),
      sourceFingerprint: (row.source_fingerprint as string | null) ?? null,
    };
  }

  listProjectSnapshots(workspaceId: string): ProjectSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM project_snapshots WHERE workspace_id = ? ORDER BY id ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapSnapshot(r));
  }

  getProjectSnapshotById(workspaceId: string, snapshotId: number): ProjectSnapshot | null {
    const row = this.db
      .prepare('SELECT * FROM project_snapshots WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, snapshotId) as Record<string, unknown> | undefined;
    return row ? this.mapSnapshot(row) : null;
  }

  getLatestProjectSnapshot(workspaceId: string): ProjectSnapshot | null {
    const row = this.db
      .prepare('SELECT * FROM project_snapshots WHERE workspace_id = ? ORDER BY id DESC LIMIT 1')
      .get(workspaceId) as Record<string, unknown> | undefined;
    return row ? this.mapSnapshot(row) : null;
  }

  listChecks(workspaceId: string, limit = 60): CollectionCheck[] {
    const rows = this.db
      .prepare('SELECT * FROM collection_checks WHERE workspace_id = ? ORDER BY id DESC LIMIT ?')
      .all(workspaceId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapCheck(r));
  }

  getSnapshotBlobs(workspaceId: string, snapshotId: number): Record<string, string> {
    const rows = this.db
      .prepare('SELECT relative_path, content_text FROM project_snapshot_blobs WHERE workspace_id = ? AND snapshot_id = ?')
      .all(workspaceId, snapshotId) as { relative_path: string; content_text: string }[];
    const out: Record<string, string> = {};
    for (const r of rows) out[r.relative_path] = r.content_text;
    return out;
  }

  getActiveDecisionLinkedFiles(workspaceId: string): string[] {
    const rows = this.db
      .prepare("SELECT linked_files_json FROM decisions WHERE workspace_id = ? AND status = 'active'")
      .all(workspaceId) as { linked_files_json: string }[];
    const set = new Set<string>();
    for (const r of rows) {
      for (const f of parseJson<string[]>(r.linked_files_json, [])) {
        set.add(f);
      }
    }
    return [...set].sort();
  }

  /**
   * Returns linked files across active AND pending-review decisions so reconciler
   * fingerprints stay stable when a decision transitions from `active` to `needs_revisit`.
   */
  getMonitoredDecisionLinkedFiles(workspaceId: string): string[] {
    const rows = this.db
      .prepare("SELECT linked_files_json FROM decisions WHERE workspace_id = ? AND status IN ('active', 'needs_revisit')")
      .all(workspaceId) as { linked_files_json: string }[];
    const set = new Set<string>();
    for (const r of rows) {
      for (const f of parseJson<string[]>(r.linked_files_json, [])) {
        set.add(f);
      }
    }
    return [...set].sort();
  }

  applyProjectReconcileRead(
    workspaceId: string,
    expectedAuthGeneration: number,
    via: CheckVia,
    outcome: { ok: true; batch: ProjectReadBatch } | { ok: false; reason: string },
  ): ReconcileResult {
    const now = nowIso();
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws || ws.authGeneration !== expectedAuthGeneration || ws.paused) {
        return {
          workspaceId,
          via,
          state: 'unknown',
          reason: !ws ? 'workspace_not_found' : ws.paused ? 'workspace_paused' : 'stale_generation',
          snapshotAdded: false,
          decisionsFlaggedForRevisit: 0,
          check: null,
          latestSnapshot: null,
        };
      }

      const prevSnap = this.getLatestProjectSnapshot(workspaceId);

      if (!outcome.ok) {
        const chkInfo = this.db
          .prepare(
            `INSERT INTO collection_checks (workspace_id, via, state, reason, checked_at, snapshot_id, source_fingerprint)
             VALUES (?, ?, 'unknown', ?, ?, ?, NULL)`,
          )
          .run(workspaceId, via, outcome.reason, now, prevSnap?.id ?? null);
        this.db
          .prepare(
            `UPDATE workspaces SET last_check_state = 'unknown', last_check_reason = ?, updated_at = ? WHERE workspace_id = ?`,
          )
          .run(outcome.reason, now, workspaceId);
        const check = this.mapCheck(
          this.db.prepare('SELECT * FROM collection_checks WHERE id = ?').get(Number(chkInfo.lastInsertRowid)) as Record<
            string,
            unknown
          >,
        );
        return {
          workspaceId,
          via,
          state: 'unknown',
          reason: outcome.reason,
          snapshotAdded: false,
          decisionsFlaggedForRevisit: 0,
          check,
          latestSnapshot: prevSnap,
        };
      }

      const batch = outcome.batch;
      let snapshotAdded = false;
      let currentSnap = prevSnap;

      const needsNewSnapshot =
        !prevSnap || prevSnap.fingerprint !== batch.fingerprint || prevSnap.evaluatorVersion !== EVALUATOR_VERSION;

      if (needsNewSnapshot) {
        const overview = analyzeProjectBatch(batch, ws.label);
        const ins = this.db
          .prepare(
            `INSERT INTO project_snapshots (
              workspace_id, auth_generation, fingerprint, via, evaluator_version,
              created_at, worktree_json, overview_json, source_digests_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            workspaceId,
            ws.authGeneration,
            batch.fingerprint,
            via,
            EVALUATOR_VERSION,
            now,
            JSON.stringify(batch.worktree),
            JSON.stringify(overview),
            JSON.stringify(batch.sourceDigests),
          );
        const newSnapId = Number(ins.lastInsertRowid);

        if (ws.projectScope.allowRetainHistory) {
          const insBlob = this.db.prepare(`
            INSERT OR REPLACE INTO project_snapshot_blobs (
              workspace_id, snapshot_id, relative_path, sha256, size_bytes, content_text
            ) VALUES (?, ?, ?, ?, ?, ?)
          `);
          for (const f of batch.files) {
            if (f.meta.readable && f.text !== null && f.meta.sha256) {
              insBlob.run(
                workspaceId,
                newSnapId,
                f.meta.relativePath,
                f.meta.sha256,
                f.meta.sizeBytes ?? Buffer.byteLength(f.text, 'utf8'),
                f.text,
              );
            }
          }
        }
        snapshotAdded = true;
        currentSnap = this.getProjectSnapshotById(workspaceId, newSnapId);
      }

      // Check active engineering decisions against latest file digests without overwriting original rationale!
      const mergedDigests: Record<string, string | null> = {
        ...batch.sourceDigests,
        ...batch.linkedFileDigests,
      };
      let decisionsFlaggedForRevisit = 0;
      const activeDecisions = this.db
        .prepare("SELECT * FROM decisions WHERE workspace_id = ? AND status = 'active'")
        .all(workspaceId) as Record<string, unknown>[];

      const flagDecisionStmt = this.db.prepare(`
        UPDATE decisions
        SET status = 'needs_revisit',
            revisit_reason = ?,
            revisit_snapshot_id = ?,
            revisit_baseline_snapshot_ids_json = ?,
            revisit_baseline_digests_json = ?,
            revisit_trigger_digests_json = ?,
            changed_linked_files_json = ?,
            updated_at = ?
        WHERE decision_id = ?
      `);

      for (const row of activeDecisions) {
        const linkedFiles = parseJson<string[]>(row.linked_files_json, []);
        if (linkedFiles.length === 0) continue;
        const baseline = parseJson<Record<string, string | null>>(row.baseline_digests_json, {});
        const baselineSnapIds = parseJson<Record<string, number | null>>(row.baseline_snapshot_ids_json, {});
        const changed: string[] = [];
        const revisitBaselineSnapIds: Record<string, number | null> = {};
        const revisitBaselineDigests: Record<string, string | null> = {};
        const revisitTriggerDigests: Record<string, string | null> = {};
        for (const rel of linkedFiles) {
          if (!(rel in mergedDigests)) continue;
          const prevHash = baseline[rel] ?? null;
          const curHash = mergedDigests[rel] ?? null;
          if (prevHash !== curHash) {
            changed.push(rel);
            revisitBaselineSnapIds[rel] = baselineSnapIds[rel] ?? null;
            revisitBaselineDigests[rel] = prevHash;
            revisitTriggerDigests[rel] = curHash;
          }
        }
        if (changed.length > 0) {
          const snapLabel = currentSnap ? `（快照 #${currentSnap.id}）` : '';
          flagDecisionStmt.run(
            `关联文件已变更：${changed.join(', ')}${snapLabel}`,
            currentSnap?.id ?? null,
            JSON.stringify(revisitBaselineSnapIds),
            JSON.stringify(revisitBaselineDigests),
            JSON.stringify(revisitTriggerDigests),
            JSON.stringify(changed),
            now,
            String(row.decision_id),
          );
          decisionsFlaggedForRevisit++;
        }
      }

      const chkInfo = this.db
        .prepare(
          `INSERT INTO collection_checks (workspace_id, via, state, reason, checked_at, snapshot_id, source_fingerprint)
           VALUES (?, ?, 'readable', NULL, ?, ?, ?)`,
        )
        .run(workspaceId, via, now, currentSnap?.id ?? null, batch.fingerprint);

      this.db
        .prepare(
          `UPDATE workspaces
           SET last_success_check_at = ?,
               last_snapshot_at = COALESCE(?, last_snapshot_at),
               last_check_state = 'readable',
               last_check_reason = NULL,
               last_worktree_json = ?,
               updated_at = ?
           WHERE workspace_id = ?`,
        )
        .run(now, snapshotAdded ? now : null, JSON.stringify(batch.worktree), now, workspaceId);

      const check = this.mapCheck(
        this.db.prepare('SELECT * FROM collection_checks WHERE id = ?').get(Number(chkInfo.lastInsertRowid)) as Record<
          string,
          unknown
        >,
      );

      return {
        workspaceId,
        via,
        state: 'readable',
        reason: null,
        snapshotAdded,
        decisionsFlaggedForRevisit,
        check,
        latestSnapshot: currentSnap,
      };
    });
  }

  diffProjectSnapshots(input: {
    workspaceId: string;
    beforeSnapshotId: number | null;
    afterSnapshotId: number | null;
    compareLive?: boolean;
  }): SnapshotDiffResult {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);

    const beforeSnap =
      input.beforeSnapshotId !== null
        ? this.getProjectSnapshotById(input.workspaceId, input.beforeSnapshotId)
        : null;
    const beforeBlobs = beforeSnap ? this.getSnapshotBlobs(input.workspaceId, beforeSnap.id) : {};

    if (input.compareLive || input.afterSnapshotId === null) {
      const liveDigests: Record<string, string | null> = {};
      const liveBlobs: Record<string, string> = {};
      const liveFiles: CapturedFileMeta[] = [];
      // Strictly probe ONLY currently authorized paths; never probe excluded paths to settle status.
      for (const rel of ws.projectScope.allowedPaths) {
        const probed = probeLiveTrackedFile(ws.rootPath, ws.realRootPath, rel);
        liveFiles.push(probed.meta);
        liveDigests[rel] = probed.meta.sha256;
        if (probed.meta.readable && probed.text !== null) {
          liveBlobs[rel] = probed.text;
        }
      }
      const liveWorktree = ws.projectScope.allowGit ? inspectGitWorktree(ws.realRootPath) : null;
      return buildSnapshotDiff({
        beforeSnapshot: beforeSnap,
        afterSnapshot: null,
        beforeBlobs,
        afterBlobs: liveBlobs,
        liveDigests,
        liveFiles,
        liveAllowedPaths: ws.projectScope.allowedPaths,
        liveWorktree,
      });
    }

    const afterSnap = this.getProjectSnapshotById(input.workspaceId, input.afterSnapshotId);
    if (!afterSnap) throw new Error(`snapshot_not_found:${input.afterSnapshotId}`);
    const afterBlobs = this.getSnapshotBlobs(input.workspaceId, afterSnap.id);

    return buildSnapshotDiff({
      beforeSnapshot: beforeSnap,
      afterSnapshot: afterSnap,
      beforeBlobs,
      afterBlobs,
    });
  }

  getDecisionFileReview(input: {
    workspaceId: string;
    decisionId: string;
    relativePath: string;
  }): DecisionFileReviewView {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);
    const decRow = this.db
      .prepare('SELECT * FROM decisions WHERE workspace_id = ? AND decision_id = ?')
      .get(input.workspaceId, input.decisionId) as Record<string, unknown> | undefined;
    if (!decRow) throw new Error(`decision_not_found:${input.decisionId}`);
    const dec = this.mapDecision(decRow);
    const relPath = normalizeRelativePath(input.relativePath);

    const latestSnap = this.getLatestProjectSnapshot(input.workspaceId);
    const isRevisitTarget =
      dec.status === 'needs_revisit' &&
      (dec.changedLinkedFiles.includes(relPath) || relPath in dec.revisitBaselineDigests);

    const rawBaselineSnapId = isRevisitTarget
      ? (dec.revisitBaselineSnapshotIds[relPath] ?? dec.baselineSnapshotIds[relPath] ?? null)
      : (dec.baselineSnapshotIds[relPath] ?? null);
    const rawTriggerSnapId = isRevisitTarget ? dec.revisitSnapshotId : (latestSnap?.id ?? null);

    const baselineSnap =
      rawBaselineSnapId !== null ? this.getProjectSnapshotById(input.workspaceId, rawBaselineSnapId) : null;
    const triggerSnap =
      rawTriggerSnapId !== null ? this.getProjectSnapshotById(input.workspaceId, rawTriggerSnapId) : null;

    const baselineSha = isRevisitTarget
      ? (dec.revisitBaselineDigests[relPath] ?? dec.baselineDigests[relPath] ?? baselineSnap?.sourceDigests[relPath] ?? null)
      : (dec.baselineDigests[relPath] ?? baselineSnap?.sourceDigests[relPath] ?? null);
    const triggerSha = isRevisitTarget
      ? (dec.revisitTriggerDigests[relPath] ?? triggerSnap?.sourceDigests[relPath] ?? null)
      : (triggerSnap?.sourceDigests[relPath] ?? null);

    const retainHistory = ws.projectScope.allowRetainHistory;
    const baselineBlobs = baselineSnap && retainHistory ? this.getSnapshotBlobs(input.workspaceId, baselineSnap.id) : {};
    const triggerBlobs = triggerSnap && retainHistory ? this.getSnapshotBlobs(input.workspaceId, triggerSnap.id) : {};

    const baselineTextAvailable = Boolean(baselineSnap && retainHistory && relPath in baselineBlobs);
    const triggerTextAvailable = Boolean(triggerSnap && retainHistory && relPath in triggerBlobs);

    let currentSha: string | null = null;
    try {
      const probed = probeLinkedFilesInScope(ws.rootPath, ws.realRootPath, [relPath])[relPath];
      currentSha = probed?.readable ? probed.sha256 : null;
    } catch {
      currentSha = null;
    }

    const wt = latestSnap?.worktree ?? ws.lastWorktree;
    const liveGitDirty = Boolean(
      ws.projectScope.allowGit && wt?.isGitRepo && wt.dirtyFiles.some((f) => f.path === relPath),
    );

    const missingSides: Array<'baseline' | 'trigger'> = [];
    if (!baselineTextAvailable) missingSides.push('baseline');
    if (!triggerTextAvailable) missingSides.push('trigger');

    const reasons: string[] = [];
    if (!retainHistory) {
      reasons.push('该项目已关闭快照正文历史留存，仅保留摘要记录，两侧历史正文均不可用。');
    } else {
      if (!baselineTextAvailable) {
        if (rawBaselineSnapId === null) {
          reasons.push('决策基线在快照之间采样或关联文件未纳入跟踪快照（仅记录基线摘要），缺少基线侧正文。');
        } else if (!baselineSnap) {
          reasons.push(`基线快照 #${rawBaselineSnapId} 已不存在，缺少基线侧正文。`);
        } else {
          reasons.push(`基线快照 #${baselineSnap.id} 未保留「${relPath}」的正文副本（仅记录摘要）。`);
        }
      }
      if (!triggerTextAvailable) {
        if (rawTriggerSnapId === null) {
          reasons.push('尚未记录触发重审的目标快照，缺少对比侧正文。');
        } else if (!triggerSnap) {
          reasons.push(`触发快照 #${rawTriggerSnapId} 已不存在，缺少对比侧正文。`);
        } else {
          reasons.push(`触发快照 #${triggerSnap.id} 未保留「${relPath}」的正文副本（仅记录摘要）。`);
        }
      }
    }

    const diff =
      baselineSnap && triggerSnap
        ? buildSnapshotDiff({
            beforeSnapshot: baselineSnap,
            afterSnapshot: triggerSnap,
            beforeBlobs: baselineBlobs,
            afterBlobs: triggerBlobs,
          })
        : null;

    return {
      workspaceId: input.workspaceId,
      decisionId: dec.decisionId,
      decisionTitle: dec.title,
      decisionStatus: dec.status,
      relativePath: relPath,
      baselineSnapshotId: baselineSnap?.id ?? null,
      triggerSnapshotId: triggerSnap?.id ?? null,
      baselineSha256: baselineSha,
      triggerSha256: triggerSha,
      currentSha256: currentSha,
      baselineTextAvailable,
      triggerTextAvailable,
      missingSides,
      reason: reasons.length > 0 ? reasons.join(' ') : null,
      diff,
      liveGitDirty,
    };
  }

  getProjectSnapshotEvidence(input: {
    workspaceId: string;
    snapshotId: number;
    relativePath: string;
    locator?: string | null;
    lineStart?: number | null;
    lineEnd?: number | null;
  }): ProjectEvidenceView {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);
    const snap = this.getProjectSnapshotById(input.workspaceId, input.snapshotId);
    if (!snap) throw new Error(`snapshot_not_found:${input.snapshotId}`);

    const relPath = normalizeRelativePath(input.relativePath);
    const snapSha =
      typeof snap.sourceDigests[relPath] === 'string' && snap.sourceDigests[relPath]!.length > 0
        ? snap.sourceDigests[relPath]!
        : null;
    const isAuthorized = ws.projectScope.allowedPaths.includes(relPath);

    let currentSha: string | null = null;
    let liveText: string | null = null;
    // Never probe unauthorized / excluded paths on disk.
    if (isAuthorized) {
      try {
        const buf = readBoundedFileInScope(ws.rootPath, ws.realRootPath, relPath, MAX_PROJECT_DOC_BYTES);
        if (!buf.includes(0)) {
          currentSha = sha256(buf);
          liveText = buf.toString('utf8');
        }
      } catch {
        currentSha = null;
      }
    }

    const changedSinceSnapshot = snapSha !== null && currentSha !== null && currentSha !== snapSha;

    // 1. Prefer a verified stored snapshot copy when history retention is permitted.
    if (ws.projectScope.allowRetainHistory) {
      const blobRow = this.db
        .prepare(
          'SELECT sha256, content_text FROM project_snapshot_blobs WHERE workspace_id = ? AND snapshot_id = ? AND relative_path = ?',
        )
        .get(input.workspaceId, input.snapshotId, relPath) as
        | { sha256: string; content_text: string }
        | undefined;

      if (blobRow) {
        const computedBlobSha = sha256(Buffer.from(blobRow.content_text, 'utf8'));
        const blobMatchesStored = Boolean(blobRow.sha256) && computedBlobSha === blobRow.sha256;
        const blobMatchesSnap = snapSha === null || computedBlobSha === snapSha;
        if (blobMatchesStored && blobMatchesSnap) {
          return {
            workspaceId: input.workspaceId,
            snapshotId: snap.id,
            snapshotCreatedAt: snap.createdAt,
            relativePath: relPath,
            locator: input.locator ?? null,
            lineStart: input.lineStart ?? null,
            lineEnd: input.lineEnd ?? null,
            snapshotSha256: snapSha ?? blobRow.sha256,
            currentSha256: currentSha,
            changedSinceSnapshot: Boolean(isAuthorized && (snapSha ?? blobRow.sha256) !== currentSha),
            sourceKind: 'snapshot_blob',
            unavailableReason: null,
            content: blobRow.content_text,
            warning: !isAuthorized
              ? '注意：该路径当前已移出授权跟踪范围，下方展示的是当时冻结的快照历史正文。'
              : (snapSha ?? blobRow.sha256) !== currentSha
                ? '注意：磁盘上的现行文件在快照生成后已发生变化，下方展示的是当时冻结的历史版本。'
                : null,
          };
        }
        return {
          workspaceId: input.workspaceId,
          snapshotId: snap.id,
          snapshotCreatedAt: snap.createdAt,
          relativePath: relPath,
          locator: input.locator ?? null,
          lineStart: input.lineStart ?? null,
          lineEnd: input.lineEnd ?? null,
          snapshotSha256: snapSha,
          currentSha256: currentSha,
          changedSinceSnapshot,
          sourceKind: 'unavailable',
          unavailableReason: 'blob_integrity_mismatch',
          content: null,
          warning: '留存的历史快照正文摘要校验不一致，拒绝展示未经核实的文本。',
        };
      }
    }

    // 2. Mark live text as `live_verified` ONLY if path is still authorized, snapshot digest is non-empty,
    // and current readable file digest matches snapshot digest byte-for-byte.
    if (isAuthorized && snapSha !== null && liveText !== null && currentSha === snapSha) {
      return {
        workspaceId: input.workspaceId,
        snapshotId: snap.id,
        snapshotCreatedAt: snap.createdAt,
        relativePath: relPath,
        locator: input.locator ?? null,
        lineStart: input.lineStart ?? null,
        lineEnd: input.lineEnd ?? null,
        snapshotSha256: snapSha,
        currentSha256: currentSha,
        changedSinceSnapshot: false,
        sourceKind: 'live_verified',
        unavailableReason: null,
        content: liveText,
        warning: null,
      };
    }

    // 3. Otherwise fail closed with an explicit unavailability reason.
    let unavailableReason: EvidenceUnavailableReason;
    let warning: string;
    if (!isAuthorized) {
      unavailableReason = 'path_not_authorized';
      warning = '该路径已移出当前授权跟踪范围（未读取磁盘文件），且无可用的留存历史正文。';
    } else if (snapSha === null) {
      unavailableReason = 'missing_snapshot_digest';
      warning = '该文件在快照生成时缺失、超限或不可读（快照无历史摘要），拒绝将现行文件内容当作历史原件。';
    } else if (currentSha === null || liveText === null) {
      unavailableReason = 'live_unreadable';
      warning = '当前未保留该快照的历史正文，且现行磁盘文件缺失或不可读。';
    } else {
      unavailableReason = 'digest_mismatch';
      warning = '当前未保留该快照的历史正文，且现行磁盘文件摘要与历史快照不一致，拒绝用新文件冒充历史原件。';
    }

    return {
      workspaceId: input.workspaceId,
      snapshotId: snap.id,
      snapshotCreatedAt: snap.createdAt,
      relativePath: relPath,
      locator: input.locator ?? null,
      lineStart: input.lineStart ?? null,
      lineEnd: input.lineEnd ?? null,
      snapshotSha256: snapSha,
      currentSha256: currentSha,
      changedSinceSnapshot: snapSha !== null && currentSha !== snapSha,
      sourceKind: 'unavailable',
      unavailableReason,
      content: null,
      warning,
    };
  }

  // ── Tasks ───────────────────────────────────────────────────────────────────

  private mapTask(row: Record<string, unknown>): TaskRecord {
    return {
      taskId: String(row.task_id),
      workspaceId: String(row.workspace_id),
      title: String(row.title),
      description: String(row.description ?? ''),
      status: String(row.status) as TaskStatus,
      priority: String(row.priority) as TaskPriority,
      branchName: (row.branch_name as string | null) ?? null,
      commitOid: (row.commit_oid as string | null) ?? null,
      sourceFile: (row.source_file as string | null) ?? null,
      sourceLine: row.source_line == null ? null : Number(row.source_line),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listTasks(workspaceId: string): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE workspace_id = ? ORDER BY updated_at DESC, created_at DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  createTask(input: {
    workspaceId: string;
    title: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    branchName?: string | null;
    commitOid?: string | null;
    sourceFile?: string | null;
    sourceLine?: number | null;
  }): TaskRecord {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);
    const title = input.title.trim().slice(0, 200);
    if (!title) throw new Error('empty_task_title');
    const now = nowIso();
    const taskId = `task-${randomUUID().slice(0, 10)}`;
    const status: TaskStatus = input.status ?? 'open';
    const priority: TaskPriority = input.priority ?? 'normal';
    const sourceFile = input.sourceFile ? normalizeRelativePath(input.sourceFile) : null;

    this.db
      .prepare(
        `INSERT INTO tasks (
          task_id, workspace_id, title, description, status, priority,
          branch_name, commit_oid, source_file, source_line, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        input.workspaceId,
        title,
        (input.description ?? '').trim().slice(0, 4000),
        status,
        priority,
        input.branchName?.trim() || null,
        input.commitOid?.trim() || null,
        sourceFile,
        typeof input.sourceLine === 'number' ? input.sourceLine : null,
        now,
        now,
      );

    return this.mapTask(this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as Record<string, unknown>);
  }

  updateTask(input: {
    workspaceId: string;
    taskId: string;
    title?: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    branchName?: string | null;
    commitOid?: string | null;
  }): TaskRecord {
    const existing = this.db
      .prepare('SELECT * FROM tasks WHERE workspace_id = ? AND task_id = ?')
      .get(input.workspaceId, input.taskId) as Record<string, unknown> | undefined;
    if (!existing) throw new Error(`task_not_found:${input.taskId}`);
    const cur = this.mapTask(existing);
    const title = input.title !== undefined ? input.title.trim().slice(0, 200) : cur.title;
    if (!title) throw new Error('empty_task_title');

    this.db
      .prepare(
        `UPDATE tasks
         SET title = ?, description = ?, status = ?, priority = ?, branch_name = ?, commit_oid = ?, updated_at = ?
         WHERE workspace_id = ? AND task_id = ?`,
      )
      .run(
        title,
        input.description !== undefined ? input.description.trim().slice(0, 4000) : cur.description,
        input.status ?? cur.status,
        input.priority ?? cur.priority,
        input.branchName !== undefined ? (input.branchName?.trim() || null) : cur.branchName,
        input.commitOid !== undefined ? (input.commitOid?.trim() || null) : cur.commitOid,
        nowIso(),
        input.workspaceId,
        input.taskId,
      );

    return this.mapTask(
      this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(input.taskId) as Record<string, unknown>,
    );
  }

  deleteTask(workspaceId: string, taskId: string): boolean {
    const res = this.db.prepare('DELETE FROM tasks WHERE workspace_id = ? AND task_id = ?').run(workspaceId, taskId);
    return Number(res.changes) > 0;
  }

  /**
   * Batch-imports unchecked Markdown checklist items as tasks while skipping any item already
   * tracked by (sourceFile, sourceLine) or matching title among non-archived tasks.
   */
  importChecklistTasks(input: {
    workspaceId: string;
    items: Array<{ title: string; sourceFile: string; sourceLine: number }>;
  }): { created: TaskRecord[]; skippedCount: number } {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);
    const existing = this.listTasks(input.workspaceId).filter((t) => t.status !== 'archived');
    const seenLoc = new Set<string>();
    const seenTitles = new Set<string>();
    for (const t of existing) {
      if (t.sourceFile && t.sourceLine !== null) {
        seenLoc.add(`${t.sourceFile}#${t.sourceLine}`);
      }
      seenTitles.add(t.title.trim().toLowerCase());
    }

    const wt = ws.lastWorktree;
    const created: TaskRecord[] = [];
    let skippedCount = 0;

    for (const rawItem of input.items.slice(0, 100)) {
      const title = rawItem.title.trim().slice(0, 200);
      if (!title) {
        skippedCount++;
        continue;
      }
      const sourceFile = normalizeRelativePath(rawItem.sourceFile);
      const sourceLine = Number.isInteger(rawItem.sourceLine) && rawItem.sourceLine > 0 ? rawItem.sourceLine : 1;
      const locKey = `${sourceFile}#${sourceLine}`;
      const titleKey = title.toLowerCase();
      if (seenLoc.has(locKey) || seenTitles.has(titleKey)) {
        skippedCount++;
        continue;
      }
      seenLoc.add(locKey);
      seenTitles.add(titleKey);
      created.push(
        this.createTask({
          workspaceId: input.workspaceId,
          title,
          status: 'open',
          priority: 'normal',
          branchName: wt?.branch ?? null,
          commitOid: wt?.head ?? null,
          sourceFile,
          sourceLine,
        }),
      );
    }

    return { created, skippedCount };
  }

  // ── Engineering Decisions ───────────────────────────────────────────────────

  private mapDecision(row: Record<string, unknown>): DecisionRecord {
    return {
      decisionId: String(row.decision_id),
      workspaceId: String(row.workspace_id),
      title: String(row.title),
      rationale: String(row.rationale ?? ''),
      alternativesRejected: String(row.alternatives_rejected ?? ''),
      constraints: String(row.constraints ?? ''),
      status: String(row.status) as DecisionStatus,
      linkedFiles: parseJson<string[]>(row.linked_files_json, []),
      linkedCommit: (row.linked_commit as string | null) ?? null,
      baselineDigests: parseJson<Record<string, string | null>>(row.baseline_digests_json, {}),
      baselineSnapshotIds: parseJson<Record<string, number | null>>(row.baseline_snapshot_ids_json, {}),
      revisitReason: (row.revisit_reason as string | null) ?? null,
      revisitSnapshotId: row.revisit_snapshot_id == null ? null : Number(row.revisit_snapshot_id),
      revisitBaselineSnapshotIds: parseJson<Record<string, number | null>>(
        row.revisit_baseline_snapshot_ids_json,
        {},
      ),
      revisitBaselineDigests: parseJson<Record<string, string | null>>(row.revisit_baseline_digests_json, {}),
      revisitTriggerDigests: parseJson<Record<string, string | null>>(row.revisit_trigger_digests_json, {}),
      changedLinkedFiles: parseJson<string[]>(row.changed_linked_files_json, []),
      lastAcknowledgedAt: (row.last_acknowledged_at as string | null) ?? null,
      lastAcknowledgementReason: (row.last_acknowledgement_reason as string | null) ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private bindBaselineSnapshots(
    workspaceId: string,
    probes: Record<string, LinkedFileProbe>,
  ): Record<string, number | null> {
    const latestSnap = this.getLatestProjectSnapshot(workspaceId);
    const snapCreatedMs = latestSnap ? Date.parse(latestSnap.createdAt) : Number.NaN;
    const out: Record<string, number | null> = {};
    for (const [relPath, probe] of Object.entries(probes)) {
      if (
        latestSnap &&
        probe.readable &&
        probe.sha256 &&
        relPath in latestSnap.sourceDigests &&
        latestSnap.sourceDigests[relPath] === probe.sha256 &&
        probe.mtimeMs !== null &&
        Number.isFinite(snapCreatedMs) &&
        Math.floor(probe.mtimeMs) <= snapCreatedMs
      ) {
        out[relPath] = latestSnap.id;
      } else {
        out[relPath] = null;
      }
    }
    return out;
  }

  listDecisions(workspaceId: string): DecisionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM decisions WHERE workspace_id = ?
         ORDER BY CASE status WHEN 'needs_revisit' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, updated_at DESC`,
      )
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapDecision(r));
  }

  listDecisionAcknowledgements(
    workspaceId: string,
    decisionId?: string,
  ): DecisionAcknowledgementRecord[] {
    const rows = (
      decisionId
        ? this.db
            .prepare(
              'SELECT * FROM decision_acknowledgements WHERE workspace_id = ? AND decision_id = ? ORDER BY id DESC',
            )
            .all(workspaceId, decisionId)
        : this.db
            .prepare('SELECT * FROM decision_acknowledgements WHERE workspace_id = ? ORDER BY id DESC')
            .all(workspaceId)
    ) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      workspaceId: String(r.workspace_id),
      decisionId: String(r.decision_id),
      action: String(r.action) as DecisionAcknowledgementRecord['action'],
      reason: String(r.reason ?? ''),
      previousStatus: String(r.previous_status) as DecisionStatus,
      newStatus: String(r.new_status) as DecisionStatus,
      baselineDigests: parseJson<Record<string, string | null>>(r.baseline_digests_json, {}),
      revisitSnapshotId: r.revisit_snapshot_id == null ? null : Number(r.revisit_snapshot_id),
      createdAt: String(r.created_at),
    }));
  }

  createDecision(input: {
    workspaceId: string;
    title: string;
    rationale: string;
    alternativesRejected?: string;
    constraints?: string;
    linkedFiles?: string[];
    linkedCommit?: string | null;
  }): DecisionRecord {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);
    const title = input.title.trim().slice(0, 200);
    const rationale = input.rationale.trim().slice(0, 6000);
    if (!title || !rationale) throw new Error('decision_title_and_rationale_required');

    const linkedFiles = [
      ...new Set(
        (input.linkedFiles ?? [])
          .map((p) => p.trim())
          .filter(Boolean)
          .map((p) => normalizeRelativePath(p)),
      ),
    ].sort();
    const probes =
      linkedFiles.length > 0 ? probeLinkedFilesInScope(ws.rootPath, ws.realRootPath, linkedFiles) : {};
    const baselineDigests: Record<string, string | null> = {};
    for (const rel of linkedFiles) {
      baselineDigests[rel] = probes[rel]?.readable ? probes[rel].sha256 : null;
    }
    const baselineSnapshotIds = this.bindBaselineSnapshots(input.workspaceId, probes);

    const now = nowIso();
    const decisionId = `dec-${randomUUID().slice(0, 10)}`;

    this.db
      .prepare(
        `INSERT INTO decisions (
          decision_id, workspace_id, title, rationale, alternatives_rejected, constraints,
          status, linked_files_json, linked_commit, baseline_digests_json, baseline_snapshot_ids_json,
          revisit_reason, revisit_snapshot_id, revisit_baseline_snapshot_ids_json,
          revisit_baseline_digests_json, revisit_trigger_digests_json,
          changed_linked_files_json, last_acknowledged_at, last_acknowledgement_reason,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL, NULL, '{}', '{}', '{}', '[]', NULL, NULL, ?, ?)`,
      )
      .run(
        decisionId,
        input.workspaceId,
        title,
        rationale,
        (input.alternativesRejected ?? '').trim().slice(0, 4000),
        (input.constraints ?? '').trim().slice(0, 4000),
        JSON.stringify(linkedFiles),
        input.linkedCommit?.trim() || null,
        JSON.stringify(baselineDigests),
        JSON.stringify(baselineSnapshotIds),
        now,
        now,
      );

    return this.mapDecision(
      this.db.prepare('SELECT * FROM decisions WHERE decision_id = ?').get(decisionId) as Record<string, unknown>,
    );
  }

  updateDecision(input: {
    workspaceId: string;
    decisionId: string;
    title?: string;
    rationale?: string;
    alternativesRejected?: string;
    constraints?: string;
    status?: DecisionStatus;
    linkedFiles?: string[];
    linkedCommit?: string | null;
    reconfirmActive?: boolean;
    acknowledgementReason?: string | null;
  }): DecisionRecord {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);

    return this.withImmediateTx(() => {
      const existing = this.db
        .prepare('SELECT * FROM decisions WHERE workspace_id = ? AND decision_id = ?')
        .get(input.workspaceId, input.decisionId) as Record<string, unknown> | undefined;
      if (!existing) throw new Error(`decision_not_found:${input.decisionId}`);
      const cur = this.mapDecision(existing);
      const now = nowIso();

      // Strictly separate explicit reconfirmation from metadata/link edits.
      if (input.reconfirmActive) {
        if (
          input.title !== undefined ||
          input.rationale !== undefined ||
          input.alternativesRejected !== undefined ||
          input.constraints !== undefined ||
          input.linkedFiles !== undefined ||
          input.linkedCommit !== undefined
        ) {
          throw new Error('separate_metadata_edit_from_reconfirmation');
        }
        if (
          input.acknowledgementReason !== undefined &&
          input.acknowledgementReason !== null &&
          !input.acknowledgementReason.trim()
        ) {
          throw new Error('acknowledgement_reason_required');
        }

        // Only advance baseline and clear review status when all linked evidence is currently readable.
        const probes =
          cur.linkedFiles.length > 0
            ? probeLinkedFilesInScope(ws.rootPath, ws.realRootPath, cur.linkedFiles)
            : {};
        const unreadable: string[] = [];
        const nextBaselineDigests: Record<string, string | null> = {};
        for (const rel of cur.linkedFiles) {
          const p = probes[rel];
          if (!p || !p.readable || !p.sha256) {
            unreadable.push(`${rel}:${p?.errorCode ?? 'unreadable'}`);
          } else {
            nextBaselineDigests[rel] = p.sha256;
          }
        }
        if (unreadable.length > 0) {
          throw new Error(`reconfirm_evidence_unreadable:${unreadable.join(',')}`);
        }

        const nextBaselineSnapIds = this.bindBaselineSnapshots(input.workspaceId, probes);
        const ackReason = input.acknowledgementReason?.trim().slice(0, 1000) || '';

        this.db
          .prepare(
            `UPDATE decisions
             SET status = 'active',
                 baseline_digests_json = ?,
                 baseline_snapshot_ids_json = ?,
                 revisit_reason = NULL,
                 revisit_snapshot_id = NULL,
                 revisit_baseline_snapshot_ids_json = '{}',
                 revisit_baseline_digests_json = '{}',
                 revisit_trigger_digests_json = '{}',
                 changed_linked_files_json = '[]',
                 last_acknowledged_at = ?,
                 last_acknowledgement_reason = ?,
                 updated_at = ?
             WHERE workspace_id = ? AND decision_id = ?`,
          )
          .run(
            JSON.stringify(nextBaselineDigests),
            JSON.stringify(nextBaselineSnapIds),
            now,
            ackReason || null,
            now,
            input.workspaceId,
            input.decisionId,
          );

        this.db
          .prepare(
            `INSERT INTO decision_acknowledgements (
              workspace_id, decision_id, action, reason, previous_status, new_status,
              baseline_digests_json, revisit_snapshot_id, created_at
            ) VALUES (?, ?, 'reconfirm', ?, ?, 'active', ?, ?, ?)`,
          )
          .run(
            input.workspaceId,
            input.decisionId,
            ackReason,
            cur.status,
            JSON.stringify(nextBaselineDigests),
            cur.revisitSnapshotId,
            now,
          );

        return this.mapDecision(
          this.db.prepare('SELECT * FROM decisions WHERE decision_id = ?').get(input.decisionId) as Record<
            string,
            unknown
          >,
        );
      }

      const title = input.title !== undefined ? input.title.trim().slice(0, 200) : cur.title;
      const rationale = input.rationale !== undefined ? input.rationale.trim().slice(0, 6000) : cur.rationale;
      if (!title || !rationale) throw new Error('decision_title_and_rationale_required');

      if (input.status === 'active' && cur.status === 'needs_revisit') {
        throw new Error('reconfirm_required_to_clear_revisit');
      }

      const prevNormalizedFiles = [...new Set(cur.linkedFiles.map((p) => normalizeRelativePath(p)))].sort();
      const nextLinkedFiles =
        input.linkedFiles !== undefined
          ? [...new Set(input.linkedFiles.map((p) => p.trim()).filter(Boolean).map((p) => normalizeRelativePath(p)))].sort()
          : prevNormalizedFiles;

      const prevSet = new Set(prevNormalizedFiles);
      const nextSet = new Set(nextLinkedFiles);
      const addedPaths = nextLinkedFiles.filter((p) => !prevSet.has(p));

      // Preserve each retained path's original baseline digest & snapshot ID untouched.
      const baselineDigests: Record<string, string | null> = {};
      const baselineSnapshotIds: Record<string, number | null> = {};
      for (const rel of nextLinkedFiles) {
        if (prevSet.has(rel)) {
          baselineDigests[rel] = rel in cur.baselineDigests ? cur.baselineDigests[rel] : null;
          baselineSnapshotIds[rel] = rel in cur.baselineSnapshotIds ? cur.baselineSnapshotIds[rel] : null;
        }
      }
      if (addedPaths.length > 0) {
        const addedProbes = probeLinkedFilesInScope(ws.rootPath, ws.realRootPath, addedPaths);
        const addedSnapIds = this.bindBaselineSnapshots(input.workspaceId, addedProbes);
        for (const rel of addedPaths) {
          baselineDigests[rel] = addedProbes[rel]?.readable ? addedProbes[rel].sha256 : null;
          baselineSnapshotIds[rel] = addedSnapIds[rel] ?? null;
        }
      }

      const status: DecisionStatus = input.status ?? cur.status;
      let revisitReason = cur.revisitReason;
      let revisitSnapshotId = cur.revisitSnapshotId;
      let revisitBaselineSnapshotIds = { ...cur.revisitBaselineSnapshotIds };
      let revisitBaselineDigests = { ...cur.revisitBaselineDigests };
      let revisitTriggerDigests = { ...cur.revisitTriggerDigests };
      let changedLinkedFiles = cur.changedLinkedFiles.filter((p) => nextSet.has(p));
      let lastAcknowledgedAt = cur.lastAcknowledgedAt;
      let lastAcknowledgementReason = cur.lastAcknowledgementReason;

      // Explicitly drop removed links from revisit maps so released snapshot refs can be pruned.
      for (const rel of Object.keys(revisitBaselineSnapshotIds)) {
        if (!nextSet.has(rel)) delete revisitBaselineSnapshotIds[rel];
      }
      for (const rel of Object.keys(revisitBaselineDigests)) {
        if (!nextSet.has(rel)) delete revisitBaselineDigests[rel];
      }
      for (const rel of Object.keys(revisitTriggerDigests)) {
        if (!nextSet.has(rel)) delete revisitTriggerDigests[rel];
      }

      if (status === 'superseded') {
        revisitReason = null;
        revisitSnapshotId = null;
        revisitBaselineSnapshotIds = {};
        revisitBaselineDigests = {};
        revisitTriggerDigests = {};
        changedLinkedFiles = [];
        const ackReason = input.acknowledgementReason?.trim().slice(0, 1000) || '';
        if (cur.status !== 'superseded' && (ackReason || cur.status === 'needs_revisit')) {
          lastAcknowledgedAt = now;
          lastAcknowledgementReason = ackReason || lastAcknowledgementReason;
          this.db
            .prepare(
              `INSERT INTO decision_acknowledgements (
                workspace_id, decision_id, action, reason, previous_status, new_status,
                baseline_digests_json, revisit_snapshot_id, created_at
              ) VALUES (?, ?, 'supersede', ?, ?, 'superseded', ?, ?, ?)`,
            )
            .run(
              input.workspaceId,
              input.decisionId,
              ackReason,
              cur.status,
              JSON.stringify(baselineDigests),
              cur.revisitSnapshotId,
              now,
            );
        }
      }

      this.db
        .prepare(
          `UPDATE decisions
           SET title = ?, rationale = ?, alternatives_rejected = ?, constraints = ?,
               status = ?, linked_files_json = ?, linked_commit = ?,
               baseline_digests_json = ?, baseline_snapshot_ids_json = ?,
               revisit_reason = ?, revisit_snapshot_id = ?,
               revisit_baseline_snapshot_ids_json = ?, revisit_baseline_digests_json = ?,
               revisit_trigger_digests_json = ?, changed_linked_files_json = ?,
               last_acknowledged_at = ?, last_acknowledgement_reason = ?, updated_at = ?
           WHERE workspace_id = ? AND decision_id = ?`,
        )
        .run(
          title,
          rationale,
          input.alternativesRejected !== undefined ? input.alternativesRejected.trim().slice(0, 4000) : cur.alternativesRejected,
          input.constraints !== undefined ? input.constraints.trim().slice(0, 4000) : cur.constraints,
          status,
          JSON.stringify(nextLinkedFiles),
          input.linkedCommit !== undefined ? (input.linkedCommit?.trim() || null) : cur.linkedCommit,
          JSON.stringify(baselineDigests),
          JSON.stringify(baselineSnapshotIds),
          revisitReason,
          revisitSnapshotId,
          JSON.stringify(revisitBaselineSnapshotIds),
          JSON.stringify(revisitBaselineDigests),
          JSON.stringify(revisitTriggerDigests),
          JSON.stringify(changedLinkedFiles),
          lastAcknowledgedAt,
          lastAcknowledgementReason,
          now,
          input.workspaceId,
          input.decisionId,
        );

      return this.mapDecision(
        this.db.prepare('SELECT * FROM decisions WHERE decision_id = ?').get(input.decisionId) as Record<
          string,
          unknown
        >,
      );
    });
  }

  deleteDecision(workspaceId: string, decisionId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM decisions WHERE workspace_id = ? AND decision_id = ?')
      .run(workspaceId, decisionId);
    return Number(res.changes) > 0;
  }

  // ── Verification Runs & Counterexamples ─────────────────────────────────────

  private mapRun(row: Record<string, unknown>): VerificationRunRecord {
    return {
      runId: String(row.run_id),
      workspaceId: String(row.workspace_id),
      title: String(row.title),
      verdict: String(row.verdict) as RunVerdict,
      command: String(row.command ?? ''),
      commitOid: (row.commit_oid as string | null) ?? null,
      branchName: (row.branch_name as string | null) ?? null,
      artifactRef: String(row.artifact_ref ?? ''),
      outputExcerpt: String(row.output_excerpt ?? ''),
      conclusion: String(row.conclusion ?? ''),
      isCounterexample: Number(row.is_counterexample) === 1,
      relatedDecisionId: (row.related_decision_id as string | null) ?? null,
      resolvedByRunId: (row.resolved_by_run_id as string | null) ?? null,
      createdAt: String(row.created_at),
    };
  }

  listRuns(workspaceId: string): VerificationRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM verification_runs WHERE workspace_id = ? ORDER BY created_at DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRun(r));
  }

  createRun(input: {
    workspaceId: string;
    title: string;
    verdict: RunVerdict;
    command?: string;
    commitOid?: string | null;
    branchName?: string | null;
    artifactRef?: string;
    outputExcerpt?: string;
    conclusion?: string;
    isCounterexample?: boolean;
    relatedDecisionId?: string | null;
    resolvedByRunId?: string | null;
    resolvesRunId?: string | null;
  }): VerificationRunRecord {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);
    const title = input.title.trim().slice(0, 200);
    if (!title) throw new Error('empty_run_title');
    const runId = `run-${randomUUID().slice(0, 10)}`;
    const now = nowIso();
    const isCounterexample = input.isCounterexample ?? input.verdict === 'fail';
    const resolvedByRunId = input.resolvedByRunId?.trim() || null;
    const resolvesRunId = input.resolvesRunId?.trim() || null;

    return this.withImmediateTx(() => {
      if (resolvedByRunId) {
        const existingRuns = indexRunsById(this.listRuns(input.workspaceId));
        const check = validateRunResolutionLink(
          {
            runId,
            workspaceId: input.workspaceId,
            verdict: input.verdict,
            resolvedByRunId,
          },
          existingRuns,
        );
        if (!check.valid) {
          throw new Error(`invalid_resolution_link:${check.reason}`);
        }
      }

      if (resolvesRunId) {
        if (input.verdict !== 'pass') {
          throw new Error('invalid_resolution_link:target_not_pass');
        }
        const failTarget = this.db
          .prepare('SELECT run_id, workspace_id, verdict FROM verification_runs WHERE run_id = ?')
          .get(resolvesRunId) as { run_id: string; workspace_id: string; verdict: string } | undefined;
        if (!failTarget) {
          throw new Error('invalid_resolution_link:target_missing');
        }
        if (failTarget.workspace_id !== input.workspaceId) {
          throw new Error('invalid_resolution_link:cross_workspace_target');
        }
        if (failTarget.verdict !== 'fail') {
          throw new Error('invalid_resolution_link:non_fail_source');
        }
      }

      this.db
        .prepare(
          `INSERT INTO verification_runs (
            run_id, workspace_id, title, verdict, command, commit_oid, branch_name,
            artifact_ref, output_excerpt, conclusion, is_counterexample,
            related_decision_id, resolved_by_run_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          input.workspaceId,
          title,
          input.verdict,
          (input.command ?? '').trim().slice(0, 1000),
          input.commitOid?.trim() || null,
          input.branchName?.trim() || null,
          (input.artifactRef ?? '').trim().slice(0, 500),
          (input.outputExcerpt ?? '').trim().slice(0, 8000),
          (input.conclusion ?? '').trim().slice(0, 4000),
          isCounterexample ? 1 : 0,
          input.relatedDecisionId || null,
          resolvedByRunId,
          now,
        );

      // If this follow-up PASS run resolves a prior failed counterexample, link it WITHOUT altering the original failure.
      if (resolvesRunId && input.verdict === 'pass') {
        this.db
          .prepare('UPDATE verification_runs SET resolved_by_run_id = ? WHERE workspace_id = ? AND run_id = ?')
          .run(runId, input.workspaceId, resolvesRunId);
      }

      return this.mapRun(
        this.db.prepare('SELECT * FROM verification_runs WHERE run_id = ?').get(runId) as Record<string, unknown>,
      );
    });
  }

  /**
   * Edits a verification run's metadata/notes WITHOUT ever mutating its historical `verdict`
   * or `is_counterexample` flag, preserving counterexample honesty.
   */
  updateRun(input: {
    workspaceId: string;
    runId: string;
    title?: string;
    command?: string;
    commitOid?: string | null;
    branchName?: string | null;
    artifactRef?: string;
    outputExcerpt?: string;
    conclusion?: string;
    relatedDecisionId?: string | null;
  }): VerificationRunRecord {
    const existing = this.db
      .prepare('SELECT * FROM verification_runs WHERE workspace_id = ? AND run_id = ?')
      .get(input.workspaceId, input.runId) as Record<string, unknown> | undefined;
    if (!existing) throw new Error(`run_not_found:${input.runId}`);
    const cur = this.mapRun(existing);
    const title = input.title !== undefined ? input.title.trim().slice(0, 200) : cur.title;
    if (!title) throw new Error('empty_run_title');

    this.db
      .prepare(
        `UPDATE verification_runs
         SET title = ?, command = ?, commit_oid = ?, branch_name = ?,
             artifact_ref = ?, output_excerpt = ?, conclusion = ?, related_decision_id = ?
         WHERE workspace_id = ? AND run_id = ?`,
      )
      .run(
        title,
        input.command !== undefined ? input.command.trim().slice(0, 1000) : cur.command,
        input.commitOid !== undefined ? (input.commitOid?.trim() || null) : cur.commitOid,
        input.branchName !== undefined ? (input.branchName?.trim() || null) : cur.branchName,
        input.artifactRef !== undefined ? input.artifactRef.trim().slice(0, 500) : cur.artifactRef,
        input.outputExcerpt !== undefined ? input.outputExcerpt.trim().slice(0, 8000) : cur.outputExcerpt,
        input.conclusion !== undefined ? input.conclusion.trim().slice(0, 4000) : cur.conclusion,
        input.relatedDecisionId !== undefined ? (input.relatedDecisionId || null) : cur.relatedDecisionId,
        input.workspaceId,
        input.runId,
      );

    return this.mapRun(
      this.db.prepare('SELECT * FROM verification_runs WHERE run_id = ?').get(input.runId) as Record<string, unknown>,
    );
  }

  /**
   * Prunes older snapshots for a workspace while ALWAYS keeping:
   * - the newest `keepLatest` snapshots,
   * - baseline snapshots referenced by `active` decisions, and
   * - BOTH ends (baseline + triggering snapshot) of pending `needs_revisit` decision comparisons.
   * Reports how many extra snapshots were retained solely for decision baselines/reviews.
   */
  pruneSnapshots(workspaceId: string, keepLatest = 20): PruneSnapshotsResult {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${workspaceId}`);
    const keep = Math.max(1, Math.min(200, Math.floor(keepLatest)));

    const allIds = (
      this.db
        .prepare('SELECT id FROM project_snapshots WHERE workspace_id = ? ORDER BY id DESC')
        .all(workspaceId) as { id: number }[]
    ).map((r) => Number(r.id));
    const allIdSet = new Set(allIds);

    const latestWindowIds = new Set<number>(allIds.slice(0, keep));
    const decisionProtectedIds = new Set<number>();

    const decisionRows = this.db
      .prepare(
        `SELECT status, baseline_snapshot_ids_json, revisit_snapshot_id, revisit_baseline_snapshot_ids_json
         FROM decisions
         WHERE workspace_id = ? AND status IN ('active', 'needs_revisit')`,
      )
      .all(workspaceId) as Array<{
      status: string;
      baseline_snapshot_ids_json: string;
      revisit_snapshot_id: number | null;
      revisit_baseline_snapshot_ids_json: string;
    }>;

    for (const row of decisionRows) {
      const baseMap = parseJson<Record<string, number | null>>(row.baseline_snapshot_ids_json, {});
      for (const id of Object.values(baseMap)) {
        if (typeof id === 'number' && Number.isInteger(id) && allIdSet.has(id)) {
          decisionProtectedIds.add(id);
        }
      }
      if (row.status === 'needs_revisit') {
        if (row.revisit_snapshot_id != null && allIdSet.has(Number(row.revisit_snapshot_id))) {
          decisionProtectedIds.add(Number(row.revisit_snapshot_id));
        }
        const revBaseMap = parseJson<Record<string, number | null>>(row.revisit_baseline_snapshot_ids_json, {});
        for (const id of Object.values(revBaseMap)) {
          if (typeof id === 'number' && Number.isInteger(id) && allIdSet.has(id)) {
            decisionProtectedIds.add(id);
          }
        }
      }
    }

    const extraProtectedIds = [...decisionProtectedIds]
      .filter((id) => !latestWindowIds.has(id))
      .sort((a, b) => a - b);
    const protectedIds = new Set<number>([...latestWindowIds, ...extraProtectedIds]);

    const toDelete = allIds.filter((id) => !protectedIds.has(id));
    if (toDelete.length === 0) {
      return {
        deletedCount: 0,
        remainingCount: allIds.length,
        extraProtectedCount: extraProtectedIds.length,
        protectedSnapshotIds: extraProtectedIds,
      };
    }

    this.withImmediateTx(() => {
      const delBlobs = this.db.prepare('DELETE FROM project_snapshot_blobs WHERE workspace_id = ? AND snapshot_id = ?');
      const clearCheckRef = this.db.prepare(
        'UPDATE collection_checks SET snapshot_id = NULL WHERE workspace_id = ? AND snapshot_id = ?',
      );
      const delSnap = this.db.prepare('DELETE FROM project_snapshots WHERE workspace_id = ? AND id = ?');
      for (const id of toDelete) {
        delBlobs.run(workspaceId, id);
        clearCheckRef.run(workspaceId, id);
        delSnap.run(workspaceId, id);
      }
    });

    try {
      this.db.exec('VACUUM');
    } catch {
      // non-fatal
    }
    return {
      deletedCount: toDelete.length,
      remainingCount: allIds.length - toDelete.length,
      extraProtectedCount: extraProtectedIds.length,
      protectedSnapshotIds: extraProtectedIds,
    };
  }

  /**
   * Links a historical failed counterexample to a distinct, existing PASS run in the SAME workspace
   * WITHOUT deleting, hiding, or mutating the original failure evidence.
   */
  markRunResolved(workspaceId: string, runId: string, resolvedByRunId: string | null): VerificationRunRecord {
    const cleanTarget = resolvedByRunId?.trim() || null;
    return this.withImmediateTx(() => {
      const existingRow = this.db
        .prepare('SELECT * FROM verification_runs WHERE workspace_id = ? AND run_id = ?')
        .get(workspaceId, runId) as Record<string, unknown> | undefined;
      if (!existingRow) throw new Error(`run_not_found:${runId}`);
      const existing = this.mapRun(existingRow);

      if (cleanTarget !== null) {
        // Query across ALL workspaces so cross-project links get an explicit cross_workspace_target error.
        const targetRow = this.db
          .prepare('SELECT run_id, workspace_id, verdict FROM verification_runs WHERE run_id = ?')
          .get(cleanTarget) as { run_id: string; workspace_id: string; verdict: RunVerdict } | undefined;
        const lookupMap = new Map<string, Pick<VerificationRunRecord, 'runId' | 'workspaceId' | 'verdict'>>();
        if (targetRow) {
          lookupMap.set(targetRow.run_id, {
            runId: targetRow.run_id,
            workspaceId: targetRow.workspace_id,
            verdict: targetRow.verdict,
          });
        }
        const check = validateRunResolutionLink(
          {
            runId: existing.runId,
            workspaceId: existing.workspaceId,
            verdict: existing.verdict,
            resolvedByRunId: cleanTarget,
          },
          lookupMap,
        );
        if (!check.valid) {
          throw new Error(`invalid_resolution_link:${check.reason}`);
        }
      }

      this.db
        .prepare('UPDATE verification_runs SET resolved_by_run_id = ? WHERE workspace_id = ? AND run_id = ?')
        .run(cleanTarget, workspaceId, runId);
      return this.mapRun(
        this.db.prepare('SELECT * FROM verification_runs WHERE run_id = ?').get(runId) as Record<string, unknown>,
      );
    });
  }

  /**
   * Deletes a verification run and atomically clears all inbound `resolved_by_run_id` references
   * in the same transaction so linked failures immediately return to unresolved.
   */
  deleteRun(workspaceId: string, runId: string): boolean {
    return this.withImmediateTx(() => {
      this.db
        .prepare(
          'UPDATE verification_runs SET resolved_by_run_id = NULL WHERE workspace_id = ? AND resolved_by_run_id = ?',
        )
        .run(workspaceId, runId);
      const res = this.db
        .prepare('DELETE FROM verification_runs WHERE workspace_id = ? AND run_id = ?')
        .run(workspaceId, runId);
      return Number(res.changes) > 0;
    });
  }

  listRunLinkRepairs(workspaceId: string): RunLinkRepairRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM run_link_repairs WHERE workspace_id = ? ORDER BY id DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      workspaceId: String(r.workspace_id),
      runId: String(r.run_id),
      invalidResolvedByRunId: String(r.invalid_resolved_by_run_id),
      reason: String(r.reason) as RunLinkRepairReason,
      repairedAt: String(r.repaired_at),
    }));
  }

  repairDanglingRunLinks(): number {
    return this.withImmediateTx(() => repairDanglingRunLinksOnDb(this.db));
  }

  // ── Read-Only Legacy Evidence Archive & Recovery ────────────────────────────

  listLegacyCandidates(workspaceId: string): LegacyCandidateArchiveRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM legacy_candidates_archive WHERE workspace_id = ? ORDER BY original_updated_at DESC, archive_id ASC',
      )
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => ({
      archiveId: String(r.archive_id),
      workspaceId: String(r.workspace_id),
      candidateId: String(r.candidate_id),
      taskId: (r.task_id as string | null) ?? null,
      roundLabel: String(r.round_label ?? ''),
      candidateLabel: String(r.candidate_label ?? ''),
      revisionLabel: String(r.revision_label ?? ''),
      ruleVersion: (r.rule_version as string | null) ?? null,
      baselineCommit: (r.baseline_commit as string | null) ?? null,
      frozenCodeCommit: (r.frozen_code_commit as string | null) ?? null,
      workingCopyScope: String(r.working_copy_scope ?? ''),
      integrationCommit: (r.integration_commit as string | null) ?? null,
      handoffCommit: (r.handoff_commit as string | null) ?? null,
      signoffOrArchiveCommit: (r.signoff_or_archive_commit as string | null) ?? null,
      buildInputs: parseNullableJson<Record<string, unknown>>(r.build_inputs_json),
      artifacts: parseJson<Array<Record<string, unknown>>>(r.artifacts_json, []),
      ownerDecision: parseNullableJson<Record<string, unknown>>(r.owner_decision_json),
      sourceSchemaVersion: Number(r.source_schema_version ?? 3),
      archivedAt: String(r.archived_at),
      originalCreatedAt: String(r.original_created_at),
      originalUpdatedAt: String(r.original_updated_at),
    }));
  }

  listLegacyRuns(workspaceId: string): LegacyRunArchiveRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM legacy_runs_archive WHERE workspace_id = ? ORDER BY original_created_at DESC, archive_id ASC',
      )
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => ({
      archiveId: String(r.archive_id),
      workspaceId: String(r.workspace_id),
      sourceTable: String(r.source_table),
      originalRowId: r.original_row_id == null ? null : Number(r.original_row_id),
      candidateId: (r.candidate_id as string | null) ?? null,
      candidateLabel: (r.candidate_label as string | null) ?? null,
      revisionLabel: (r.revision_label as string | null) ?? null,
      projectNs: String(r.project_ns ?? ''),
      sourceNs: String(r.source_ns ?? ''),
      runId: (r.run_id as string | null) ?? null,
      batchId: (r.batch_id as string | null) ?? null,
      contentSha256: String(r.content_sha256 ?? ''),
      loadedArtifacts: parseJson<string[]>(r.loaded_artifacts_json, []),
      originalVerdict: normalizeLegacyVerdict(r.original_verdict),
      method: String(r.method ?? ''),
      forwardedBy: parseJson<string[]>(r.forwarded_by_json, []),
      importCount: Number(r.import_count ?? 1),
      worktreeReusePermitted: Number(r.worktree_reuse_permitted) === 1,
      scopeNote: String(r.scope_note ?? ''),
      conflictFlag: Number(r.conflict_flag) === 1,
      conflictDetail: (r.conflict_detail as string | null) ?? null,
      sourceSchemaVersion: Number(r.source_schema_version ?? 3),
      archivedAt: String(r.archived_at),
      originalCreatedAt: String(r.original_created_at),
      originalUpdatedAt: String(r.original_updated_at),
    }));
  }

  getLegacyArchive(workspaceId: string): LegacyArchiveBundle {
    return {
      candidates: this.listLegacyCandidates(workspaceId),
      runs: this.listLegacyRuns(workspaceId),
    };
  }

  previewLegacyEvidenceImport(
    sourceBackupPath: string,
    sourceManifestPath?: string,
  ): LegacyEvidenceImportPreview {
    return previewLegacyEvidenceRecovery(this.db, sourceBackupPath, sourceManifestPath);
  }

  importMissingLegacyEvidence(
    sourceBackupPath: string,
    options: { sourceManifestPath?: string; confirmWorkspaceIds?: string[] } = {},
  ): LegacyEvidenceImportResult {
    return importMissingLegacyEvidenceFromBackup(this.db, sourceBackupPath, options);
  }

  // ── Dashboard Summaries ─────────────────────────────────────────────────────

  buildWorkspaceSummaries(): WorkspaceSummary[] {
    return this.listWorkspaces().map((ws) => {
      const latestSnapshot = this.getLatestProjectSnapshot(ws.workspaceId);
      const snapshotCount = Number(
        (
          this.db
            .prepare('SELECT COUNT(*) AS c FROM project_snapshots WHERE workspace_id = ?')
            .get(ws.workspaceId) as { c: number }
        ).c,
      );
      const taskCounts = this.db
        .prepare('SELECT status, COUNT(*) AS c FROM tasks WHERE workspace_id = ? GROUP BY status')
        .all(ws.workspaceId) as { status: string; c: number }[];
      let openTaskCount = 0;
      let inProgressTaskCount = 0;
      let blockedTaskCount = 0;
      let totalTaskCount = 0;
      for (const r of taskCounts) {
        const c = Number(r.c);
        totalTaskCount += c;
        if (r.status === 'open') openTaskCount = c;
        else if (r.status === 'in_progress') inProgressTaskCount = c;
        else if (r.status === 'blocked') blockedTaskCount = c;
      }

      const decCounts = this.db
        .prepare('SELECT status, COUNT(*) AS c FROM decisions WHERE workspace_id = ? GROUP BY status')
        .all(ws.workspaceId) as { status: string; c: number }[];
      let activeDecisionCount = 0;
      let revisitDecisionCount = 0;
      for (const r of decCounts) {
        if (r.status === 'active') activeDecisionCount = Number(r.c);
        else if (r.status === 'needs_revisit') revisitDecisionCount = Number(r.c);
      }

      const runs = this.listRuns(ws.workspaceId);
      const runsById = indexRunsById(runs);
      const unresolvedFailCount = runs.filter((r) => isUnresolvedFailure(r, runsById)).length;
      const latestRun = runs[0] ?? null;

      const legacyCandidates = this.listLegacyCandidates(ws.workspaceId);
      const legacyRuns = this.listLegacyRuns(ws.workspaceId);
      const legacyArchivedFailCount = legacyRuns.filter((r) => r.originalVerdict === 'fail').length;
      const legacyArchivedBlockedCount = legacyRuns.filter((r) => r.originalVerdict === 'blocked').length;
      const legacyArchivedUnverifiedCount = legacyRuns.filter((r) => r.originalVerdict === 'unverified').length;

      const needsAttention =
        ws.lastCheckState === 'unknown' ||
        revisitDecisionCount > 0 ||
        unresolvedFailCount > 0 ||
        blockedTaskCount > 0 ||
        Boolean(latestSnapshot?.overview.hasErrors);

      return {
        workspace: ws,
        latestSnapshot,
        snapshotCount,
        openTaskCount,
        inProgressTaskCount,
        blockedTaskCount,
        totalTaskCount,
        activeDecisionCount,
        revisitDecisionCount,
        unresolvedFailCount,
        totalRunCount: runs.length,
        latestRun,
        legacyArchivedCandidateCount: legacyCandidates.length,
        legacyArchivedRunCount: legacyRuns.length,
        legacyArchivedFailCount,
        legacyArchivedBlockedCount,
        legacyArchivedUnverifiedCount,
        needsAttention,
      };
    });
  }

  // ── Cross-Project Attention Feed & Global Search ────────────────────────────

  listAttentionFeed(limit = 20): AttentionFeedItem[] {
    const cap = Math.max(1, Math.min(Math.floor(limit), 50));
    const items: AttentionFeedItem[] = [];

    for (const ws of this.listWorkspaces()) {
      if (ws.lastCheckState === 'unknown') {
        items.push({
          kind: 'check_error',
          workspaceId: ws.workspaceId,
          workspaceLabel: ws.label,
          targetTab: 'overview',
          itemId: null,
          title: '项目采集状态未知',
          detail: ws.lastCheckReason || '最近一次扫描未能读取项目文件或 Git 状态',
          severity: 'error',
          updatedAt: ws.lastSignalAt ?? ws.updatedAt,
        });
      }

      for (const d of this.listDecisions(ws.workspaceId)) {
        if (d.status !== 'needs_revisit') continue;
        const detail = d.changedLinkedFiles.length
          ? `关联文件变更：${d.changedLinkedFiles.slice(0, 3).join(', ')}${d.changedLinkedFiles.length > 3 ? ` 等 ${d.changedLinkedFiles.length} 项` : ''}`
          : d.revisitReason || '关联文件或约束可能已变化，建议重新确认';
        items.push({
          kind: 'revisit_decision',
          workspaceId: ws.workspaceId,
          workspaceLabel: ws.label,
          targetTab: 'memory',
          itemId: d.decisionId,
          title: d.title,
          detail,
          severity: 'warn',
          updatedAt: d.updatedAt,
        });
      }

      const wsRuns = this.listRuns(ws.workspaceId);
      const wsRunsById = indexRunsById(wsRuns);
      for (const r of wsRuns) {
        if (!isUnresolvedFailure(r, wsRunsById)) continue;
        items.push({
          kind: 'unresolved_fail',
          workspaceId: ws.workspaceId,
          workspaceLabel: ws.label,
          targetTab: 'memory',
          itemId: r.runId,
          title: r.title,
          detail: r.conclusion || r.command || '失败反证尚未关联后续通过记录',
          severity: 'error',
          updatedAt: r.createdAt,
        });
      }

      for (const t of this.listTasks(ws.workspaceId)) {
        if (t.status !== 'blocked') continue;
        items.push({
          kind: 'blocked_task',
          workspaceId: ws.workspaceId,
          workspaceLabel: ws.label,
          targetTab: 'tasks',
          itemId: t.taskId,
          title: t.title,
          detail: t.description || (t.branchName ? `分支 ${t.branchName}` : '任务处于阻塞状态'),
          severity: 'warn',
          updatedAt: t.updatedAt,
        });
      }
    }

    const kindRank: Record<AttentionFeedItem['kind'], number> = {
      unresolved_fail: 0,
      check_error: 1,
      revisit_decision: 2,
      blocked_task: 3,
    };
    items.sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
      if (kindRank[a.kind] !== kindRank[b.kind]) return kindRank[a.kind] - kindRank[b.kind];
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return items.slice(0, cap);
  }

  searchGlobal(rawQuery: string, limit = 40): GlobalSearchHit[] {
    const cap = Math.max(1, Math.min(Math.floor(limit), 80));
    const q = rawQuery.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const workspaces = this.listWorkspaces();

    // Empty query returns quick-jump workspace list + top attention items
    if (tokens.length === 0) {
      const quick: GlobalSearchHit[] = [];
      for (const ws of workspaces) {
        const br = ws.lastWorktree?.branch ? `分支 ${ws.lastWorktree.branch}` : '非 Git / 未启用 Git';
        quick.push({
          kind: 'workspace',
          workspaceId: ws.workspaceId,
          workspaceLabel: ws.label,
          targetTab: 'overview',
          itemId: ws.workspaceId,
          title: ws.label,
          subtitle: ws.rootPath,
          snippet: br,
          badge: ws.pinned ? '置顶项目' : '项目',
          severity: ws.lastCheckState === 'unknown' ? 'error' : 'normal',
          snapshotId: null,
          relativePath: null,
          lineStart: null,
        });
      }
      for (const att of this.listAttentionFeed(8)) {
        quick.push({
          kind:
            att.kind === 'revisit_decision'
              ? 'decision'
              : att.kind === 'unresolved_fail'
                ? 'run'
                : att.kind === 'blocked_task'
                  ? 'task'
                  : 'workspace',
          workspaceId: att.workspaceId,
          workspaceLabel: att.workspaceLabel,
          targetTab: att.targetTab,
          itemId: att.itemId,
          title: att.title,
          subtitle: att.workspaceLabel,
          snippet: att.detail,
          badge:
            att.kind === 'revisit_decision'
              ? '建议重审'
              : att.kind === 'unresolved_fail'
                ? '未解反证'
                : att.kind === 'blocked_task'
                  ? '阻塞任务'
                  : '采集异常',
          severity: att.severity,
          snapshotId: null,
          relativePath: null,
          lineStart: null,
        });
      }
      return quick.slice(0, cap);
    }

    const scoreFields = (fields: Array<{ text: string; weight: number }>): number => {
      const lowered = fields.map((f) => ({ text: f.text.toLowerCase(), weight: f.weight }));
      const combined = lowered.map((f) => f.text).join('\n');
      for (const tok of tokens) {
        if (!combined.includes(tok)) return 0;
      }
      let score = 0;
      for (const f of lowered) {
        if (!f.text) continue;
        if (f.text === q) score += f.weight * 5;
        else if (f.text.startsWith(q)) score += f.weight * 3;
        else if (f.text.includes(q)) score += f.weight * 2;
        for (const tok of tokens) {
          if (f.text.includes(tok)) score += f.weight;
        }
      }
      return score;
    };

    const clip = (s: string, maxLen = 140): string => {
      const oneLine = s.replace(/\s+/g, ' ').trim();
      return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
    };

    const scored: Array<{ score: number; hit: GlobalSearchHit }> = [];

    for (const ws of workspaces) {
      const wsScore = scoreFields([
        { text: ws.label, weight: 10 },
        { text: ws.rootPath, weight: 4 },
        { text: ws.lastWorktree?.branch ?? '', weight: 5 },
        { text: ws.lastWorktree?.head ?? '', weight: 2 },
      ]);
      if (wsScore > 0) {
        scored.push({
          score: wsScore + (ws.pinned ? 2 : 0),
          hit: {
            kind: 'workspace',
            workspaceId: ws.workspaceId,
            workspaceLabel: ws.label,
            targetTab: 'overview',
            itemId: ws.workspaceId,
            title: ws.label,
            subtitle: ws.rootPath,
            snippet: ws.lastWorktree?.branch ? `当前分支：${ws.lastWorktree.branch}` : '打开项目总览',
            badge: '项目',
            severity: ws.lastCheckState === 'unknown' ? 'error' : 'normal',
            snapshotId: null,
            relativePath: null,
            lineStart: null,
          },
        });
      }

      for (const d of this.listDecisions(ws.workspaceId)) {
        const s = scoreFields([
          { text: d.title, weight: 10 },
          { text: d.rationale, weight: 5 },
          { text: d.alternativesRejected, weight: 3 },
          { text: d.constraints, weight: 3 },
          { text: d.linkedFiles.join(' '), weight: 6 },
          { text: d.linkedCommit ?? '', weight: 3 },
          { text: d.status, weight: 2 },
        ]);
        if (s > 0) {
          scored.push({
            score: s + (d.status === 'needs_revisit' ? 4 : 0),
            hit: {
              kind: 'decision',
              workspaceId: ws.workspaceId,
              workspaceLabel: ws.label,
              targetTab: 'memory',
              itemId: d.decisionId,
              title: d.title,
              subtitle: d.linkedFiles.length ? `关联 ${d.linkedFiles.slice(0, 2).join(', ')}` : ws.label,
              snippet: clip(d.rationale || d.constraints || d.revisitReason || ''),
              badge:
                d.status === 'needs_revisit'
                  ? '决策 · 建议重审'
                  : d.status === 'superseded'
                    ? '决策 · 已替代'
                    : '工程决策',
              severity: d.status === 'needs_revisit' ? 'warn' : 'normal',
              snapshotId: null,
              relativePath: null,
              lineStart: null,
            },
          });
        }
      }

      const wsRuns = this.listRuns(ws.workspaceId);
      const wsRunsById = indexRunsById(wsRuns);
      for (const r of wsRuns) {
        const s = scoreFields([
          { text: r.title, weight: 10 },
          { text: r.conclusion, weight: 6 },
          { text: r.command, weight: 5 },
          { text: r.outputExcerpt, weight: 3 },
          { text: r.artifactRef, weight: 3 },
          { text: r.branchName ?? '', weight: 2 },
          { text: r.commitOid ?? '', weight: 3 },
          { text: r.verdict, weight: 2 },
        ]);
        if (s > 0) {
          const unresolvedFail = isUnresolvedFailure(r, wsRunsById);
          scored.push({
            score: s + (unresolvedFail ? 4 : 0),
            hit: {
              kind: 'run',
              workspaceId: ws.workspaceId,
              workspaceLabel: ws.label,
              targetTab: 'memory',
              itemId: r.runId,
              title: r.title,
              subtitle: r.command ? clip(r.command, 80) : ws.label,
              snippet: clip(r.conclusion || r.outputExcerpt || r.artifactRef || ''),
              badge: unresolvedFail ? '未解反证 · FAIL' : `验证 · ${r.verdict.toUpperCase()}`,
              severity: unresolvedFail ? 'error' : r.verdict === 'partial' ? 'warn' : 'normal',
              snapshotId: null,
              relativePath: null,
              lineStart: null,
            },
          });
        }
      }

      for (const c of this.listLegacyCandidates(ws.workspaceId)) {
        const s = scoreFields([
          { text: c.candidateLabel, weight: 9 },
          { text: c.candidateId, weight: 8 },
          { text: c.revisionLabel, weight: 5 },
          { text: c.roundLabel, weight: 4 },
          { text: c.workingCopyScope, weight: 3 },
        ]);
        if (s > 0) {
          scored.push({
            score: s,
            hit: {
              kind: 'legacy_candidate',
              workspaceId: ws.workspaceId,
              workspaceLabel: ws.label,
              targetTab: 'memory',
              itemId: c.archiveId,
              title: `${c.candidateLabel || c.candidateId}${c.revisionLabel ? ` · ${c.revisionLabel}` : ''}`,
              subtitle: `历史归档候选 · ${c.candidateId}`,
              snippet: clip(`${c.roundLabel} ${c.workingCopyScope}`.trim()),
              badge: `历史候选 (v${c.sourceSchemaVersion})`,
              severity: 'normal',
              snapshotId: null,
              relativePath: null,
              lineStart: null,
            },
          });
        }
      }

      for (const lr of this.listLegacyRuns(ws.workspaceId)) {
        const s = scoreFields([
          { text: lr.runId ?? '', weight: 9 },
          { text: lr.candidateLabel ?? '', weight: 7 },
          { text: lr.candidateId ?? '', weight: 7 },
          { text: lr.revisionLabel ?? '', weight: 5 },
          { text: lr.sourceNs, weight: 5 },
          { text: lr.batchId ?? '', weight: 5 },
          { text: lr.originalVerdict, weight: 4 },
          { text: lr.scopeNote, weight: 4 },
          { text: lr.conflictDetail ?? '', weight: 4 },
          { text: lr.contentSha256, weight: 3 },
        ]);
        if (s > 0) {
          scored.push({
            score: s + (lr.originalVerdict === 'fail' ? 2 : 0),
            hit: {
              kind: 'legacy_run',
              workspaceId: ws.workspaceId,
              workspaceLabel: ws.label,
              targetTab: 'memory',
              itemId: lr.archiveId,
              title: lr.runId || lr.candidateLabel || lr.archiveId,
              subtitle: `历史归档 · ${lr.sourceNs}${lr.batchId ? ` · 批次 ${lr.batchId}` : ''}`,
              snippet: clip(lr.conflictDetail || lr.scopeNote || lr.contentSha256),
              badge: `历史归档 · ${lr.originalVerdict.toUpperCase()}`,
              severity: lr.originalVerdict === 'fail' ? 'error' : lr.originalVerdict === 'blocked' || lr.conflictFlag ? 'warn' : 'normal',
              snapshotId: null,
              relativePath: null,
              lineStart: null,
            },
          });
        }
      }

      for (const t of this.listTasks(ws.workspaceId)) {
        const s = scoreFields([
          { text: t.title, weight: 10 },
          { text: t.description, weight: 5 },
          { text: t.branchName ?? '', weight: 3 },
          { text: t.sourceFile ?? '', weight: 4 },
          { text: t.status, weight: 2 },
        ]);
        if (s > 0) {
          const statusLabel: Record<TaskStatus, string> = {
            open: '待办',
            in_progress: '进行中',
            blocked: '阻塞',
            done: '已完成',
            archived: '归档',
          };
          scored.push({
            score: s + (t.status === 'blocked' ? 3 : 0),
            hit: {
              kind: 'task',
              workspaceId: ws.workspaceId,
              workspaceLabel: ws.label,
              targetTab: 'tasks',
              itemId: t.taskId,
              title: t.title,
              subtitle: t.sourceFile ? `来源 ${t.sourceFile}${t.sourceLine ? `:L${t.sourceLine}` : ''}` : ws.label,
              snippet: clip(t.description || (t.branchName ? `分支 ${t.branchName}` : '')),
              badge: `任务 · ${statusLabel[t.status]}`,
              severity: t.status === 'blocked' ? 'warn' : 'normal',
              snapshotId: null,
              relativePath: null,
              lineStart: null,
            },
          });
        }
      }

      const snap = this.getLatestProjectSnapshot(ws.workspaceId);
      if (snap) {
        for (const doc of snap.overview.docs) {
          const headingText = doc.headings.map((h) => h.title).join(' ');
          const s = scoreFields([
            { text: doc.title, weight: 9 },
            { text: doc.relativePath, weight: 8 },
            { text: headingText, weight: 5 },
            { text: doc.excerpt, weight: 3 },
          ]);
          if (s > 0) {
            const matchedHeading = doc.headings.find((h) =>
              tokens.some((tok) => h.title.toLowerCase().includes(tok)),
            );
            scored.push({
              score: s,
              hit: {
                kind: 'doc',
                workspaceId: ws.workspaceId,
                workspaceLabel: ws.label,
                targetTab: 'overview',
                itemId: doc.relativePath,
                title: doc.title || doc.relativePath,
                subtitle: doc.relativePath,
                snippet: matchedHeading
                  ? `章节 L${matchedHeading.line}：${clip(matchedHeading.title, 100)}`
                  : clip(doc.excerpt || `${doc.lineCount} 行`),
                badge: '跟踪文档',
                severity: 'normal',
                snapshotId: snap.id,
                relativePath: doc.relativePath,
                lineStart: matchedHeading ? matchedHeading.line : 1,
              },
            });
          }
        }
      }
    }

    const sevRank: Record<GlobalSearchHit['severity'], number> = { error: 0, warn: 1, normal: 2 };
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (sevRank[a.hit.severity] !== sevRank[b.hit.severity]) {
        return sevRank[a.hit.severity] - sevRank[b.hit.severity];
      }
      return a.hit.title.localeCompare(b.hit.title);
    });
    return scored.slice(0, cap).map((entry) => entry.hit);
  }

  // ── Backups & Restore ───────────────────────────────────────────────────────

  getBackupStatus(): BackupStatus {
    const getMeta = (k: string) =>
      (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null;
    const lastBackupPath = getMeta('last_verified_backup_path');
    const lastManifestPath = getMeta('last_verified_backup_manifest');
    const lastVerifiedAt = getMeta('last_verified_backup_at');
    const lastBackupSha256 = getMeta('last_verified_backup_sha256');
    const exists = Boolean(lastBackupPath && lastManifestPath && existsSync(lastBackupPath) && existsSync(lastManifestPath));
    return {
      verified: exists,
      lastVerifiedAt: exists ? lastVerifiedAt : null,
      lastBackupPath: exists ? lastBackupPath : null,
      lastManifestPath: exists ? lastManifestPath : null,
      lastBackupSha256: exists ? lastBackupSha256 : null,
    };
  }

  createAndVerifyBackup(
    backupDir: string,
    appVersion: string,
    electronVersion: string | null = null,
  ): { backupPath: string; manifestPath: string; manifest: BackupManifest } {
    const res = createVerifiedConsistentBackup({
      sourceDb: this.db,
      backupDir,
      filePrefix: 'tracedesk-backup',
      appVersion,
      electronVersion,
    });

    this.withImmediateTx(() => {
      const upsert = this.db.prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      );
      upsert.run('last_verified_backup_at', res.manifest.verifiedAt);
      upsert.run('last_verified_backup_path', res.backupPath);
      upsert.run('last_verified_backup_manifest', res.manifestPath);
      upsert.run('last_verified_backup_sha256', res.manifest.dbSha256);
    });

    return res;
  }

  static listBackups(backupDir: string): BackupListItem[] {
    if (!existsSync(backupDir)) return [];
    const items: BackupListItem[] = [];
    for (const name of readdirSync(backupDir)) {
      if (!name.endsWith('.manifest.json')) continue;
      const manifestPath = join(backupDir, name);
      const base = name.slice(0, -'.manifest.json'.length);
      const backupPath = join(backupDir, `${base}.sqlite`);
      const check = TraceDeskStore.verifyBackupArtifact(backupPath, manifestPath);
      if (check.ok) {
        items.push({ backupPath, manifestPath, manifest: check.manifest, valid: true, reason: null });
      } else {
        try {
          const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
          items.push({ backupPath, manifestPath, manifest: rawManifest, valid: false, reason: check.reason });
        } catch {
          // skip corrupted manifest
        }
      }
    }
    return items.sort((a, b) => (b.manifest.createdAt || '').localeCompare(a.manifest.createdAt || ''));
  }

  static verifyBackupArtifact(
    backupPath: string,
    manifestPath: string,
  ): { ok: true; manifest: BackupManifest } | { ok: false; reason: string } {
    return verifyBackupPair(backupPath, manifestPath);
  }

  static stageAndVerifyBackup(
    backupPath: string,
    manifestPath: string,
    stagingDir: string,
  ): { ok: true; manifest: BackupManifest; stagedPath: string } | { ok: false; reason: string } {
    const stagedPath = join(stagingDir, `.restore-staging-${process.pid}-${Date.now()}-${randomUUID().slice(0, 6)}.sqlite`);
    try {
      if (!existsSync(backupPath) || !existsSync(manifestPath)) {
        return { ok: false, reason: 'backup_or_manifest_missing' };
      }
      const manifest = readBoundedManifestJson(manifestPath);
      if (!Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion < 1 || manifest.schemaVersion > SCHEMA_VERSION) {
        return { ok: false, reason: `unsupported_schema_version:${manifest.schemaVersion}` };
      }
      const { sha256: actualSha } = streamHashAndOptionalCopy(backupPath, stagedPath);
      if (actualSha !== manifest.dbSha256) {
        rmSync(stagedPath, { force: true });
        return { ok: false, reason: 'backup_sha256_mismatch' };
      }
      const check = verifySqliteAllowlistAndIntegrity(stagedPath, manifest.schemaVersion);
      if (!check.ok) {
        rmSync(stagedPath, { force: true });
        return check;
      }
      return { ok: true, manifest, stagedPath };
    } catch (err) {
      if (existsSync(stagedPath)) {
        try { rmSync(stagedPath, { force: true }); } catch { /* ignore */ }
      }
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  static restoreColdFromVerifiedBackup(
    dbPath: string,
    backupPath: string,
    manifestPath: string,
    preStaged?: StagedVerifiedBackup,
    options: TraceDeskStoreOptions = {},
  ): { ok: true; manifest: BackupManifest } | { ok: false; reason: string } {
    const ownedStaging = !preStaged;
    let staged: StagedVerifiedBackup | null = preStaged ?? null;
    if (!staged) {
      const res = TraceDeskStore.stageAndVerifyBackup(backupPath, manifestPath, dirname(dbPath));
      if (!res.ok) return res;
      staged = { manifest: res.manifest, stagedPath: res.stagedPath };
    }

    mkdirSync(dirname(dbPath), { recursive: true });
    const preRestoreCopy = `${dbPath}.pre-restore.${Date.now()}`;
    let hadExisting = false;
    let restoredStore: TraceDeskStore | null = null;
    try {
      // Run unified preflight & staged conversion on the staged backup BEFORE touching dbPath.
      prepareDatabaseForCurrentSchema(staged.stagedPath, {
        ...options,
        preUpgradeBackupDir: options.preUpgradeBackupDir ?? join(dirname(dbPath), 'pre-upgrade-backups'),
      });

      if (existsSync(dbPath)) {
        copyFileSync(dbPath, preRestoreCopy);
        hadExisting = true;
      }
      for (const suffix of ['-journal', '-wal', '-shm']) {
        if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix, { force: true });
      }
      copyFileSync(staged.stagedPath, dbPath);
      restoredStore = new TraceDeskStore(dbPath, options);
      restoredStore.close();
      restoredStore = null;
      if (existsSync(preRestoreCopy)) rmSync(preRestoreCopy, { force: true });
      return { ok: true, manifest: staged.manifest };
    } catch (err) {
      if (restoredStore) {
        try { restoredStore.close(); } catch { /* ignore */ }
      }
      for (const suffix of ['-journal', '-wal', '-shm']) {
        if (existsSync(dbPath + suffix)) {
          try { rmSync(dbPath + suffix, { force: true }); } catch { /* ignore */ }
        }
      }
      if (hadExisting && existsSync(preRestoreCopy)) {
        try { copyFileSync(preRestoreCopy, dbPath); } catch { /* ignore */ }
      }
      if (existsSync(preRestoreCopy)) {
        try { rmSync(preRestoreCopy, { force: true }); } catch { /* ignore */ }
      }
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      if (ownedStaging && staged && existsSync(staged.stagedPath)) {
        try { rmSync(staged.stagedPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  restoreFromVerifiedBackup(
    backupPath: string,
    manifestPath: string,
    preStaged?: StagedVerifiedBackup,
    options: TraceDeskStoreOptions = {},
  ): { ok: true; manifest: BackupManifest } | { ok: false; reason: string } {
    const ownedStaging = !preStaged;
    let staged: StagedVerifiedBackup | null = preStaged ?? null;
    if (!staged) {
      const res = TraceDeskStore.stageAndVerifyBackup(backupPath, manifestPath, dirname(this.dbPath));
      if (!res.ok) return res;
      staged = { manifest: res.manifest, stagedPath: res.stagedPath };
    }

    const rollbackCopy = `${this.dbPath}.pre-restore.${Date.now()}`;
    let closedLive = false;
    try {
      // Run unified preflight & staged conversion on the staged copy BEFORE closing/replacing live DB.
      const migResult = prepareDatabaseForCurrentSchema(staged.stagedPath, {
        ...this.storeOptions,
        ...options,
        preUpgradeBackupDir:
          options.preUpgradeBackupDir ??
          this.storeOptions.preUpgradeBackupDir ??
          join(dirname(this.dbPath), 'pre-upgrade-backups'),
      });

      this.db.close();
      closedLive = true;
      if (existsSync(this.dbPath)) {
        copyFileSync(this.dbPath, rollbackCopy);
      }
      for (const suffix of ['-journal', '-wal', '-shm']) {
        if (existsSync(this.dbPath + suffix)) rmSync(this.dbPath + suffix, { force: true });
      }
      copyFileSync(staged.stagedPath, this.dbPath);
      this.db = this.openDatabase(this.dbPath);
      closedLive = false;
      this.initSchema();
      this.lastMigrationResult = migResult;
      if (existsSync(rollbackCopy)) rmSync(rollbackCopy, { force: true });
      return { ok: true, manifest: staged.manifest };
    } catch (err) {
      if (!closedLive && existsSync(rollbackCopy)) {
        try { this.db.close(); } catch { /* ignore */ }
        closedLive = true;
      }
      if (closedLive) {
        for (const suffix of ['-journal', '-wal', '-shm']) {
          if (existsSync(this.dbPath + suffix)) {
            try { rmSync(this.dbPath + suffix, { force: true }); } catch { /* ignore */ }
          }
        }
        if (existsSync(rollbackCopy)) {
          try { copyFileSync(rollbackCopy, this.dbPath); } catch { /* ignore */ }
          try { rmSync(rollbackCopy, { force: true }); } catch { /* ignore */ }
        }
        this.db = this.openDatabase(this.dbPath);
      }
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      if (ownedStaging && staged && existsSync(staged.stagedPath)) {
        try { rmSync(staged.stagedPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }
}
