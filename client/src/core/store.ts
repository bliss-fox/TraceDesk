import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { analyzeProjectBatch, buildSnapshotDiff } from './project-analyzer.js';
import {
  hashLinkedFilesInScope,
  MAX_PROJECT_DOC_BYTES,
  normalizeRelativePath,
  sanitizeManualMappings,
  validateProjectAllowedPaths,
  type ProjectReadBatch,
} from './project-scope.js';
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
  type CheckVia,
  type CollectionCheck,
  type DecisionRecord,
  type DecisionStatus,
  type GlobalSearchHit,
  type ManualDocMapping,
  type ProjectEvidenceView,
  type ProjectOverview,
  type ProjectScopeConfig,
  type ProjectSnapshot,
  type ReconcileResult,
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

const MAX_BACKUP_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;

const DEFAULT_PREFERENCES: AppPreferences = {
  defaultPollIntervalMs: 60_000,
  desktopNotificationsEnabled: true,
  theme: 'system',
};

// Allowlist covering v4 tables plus legacy v1–v3 tables so old backups can be safely verified & auto-migrated.
const ALLOWED_SQLITE_TABLES = new Set<string>([
  'meta',
  'app_settings',
  'workspaces',
  'project_snapshots',
  'project_snapshot_blobs',
  'collection_checks',
  'tasks',
  'decisions',
  'verification_runs',
  'sqlite_sequence',
  // Legacy v1–v3 tables accepted only during backup inspection before v4 migration cleans them up
  'source_revisions',
  'run_variants',
  'reviews',
  'decision_drafts',
  'current_head',
  'project_confirmations',
  'project_worktree_configs',
  'project_worktree_snapshots',
  'project_tasks',
  'project_task_bindings',
  'project_candidates',
  'project_delivery_runs',
]);

const LEGACY_OBSOLETE_TABLES = [
  'source_revisions',
  'run_variants',
  'reviews',
  'decision_drafts',
  'current_head',
  'project_confirmations',
  'project_worktree_configs',
  'project_worktree_snapshots',
  'project_tasks',
  'project_task_bindings',
  'project_candidates',
  'project_delivery_runs',
];

export type StagedVerifiedBackup = {
  manifest: BackupManifest;
  stagedPath: string;
};

function nowIso(): string {
  return new Date().toISOString();
}

function escapeSqlString(val: string): string {
  return val.replace(/'/g, "''");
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

function streamHashAndOptionalCopy(srcPath: string, destPath?: string): { sha256: string; sizeBytes: number } {
  const srcFd = openSync(srcPath, 'r');
  let dstFd: number | null = null;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) throw new Error('backup_not_regular_file');
    if (st.size > MAX_BACKUP_BYTES) throw new Error('backup_too_large');
    if (destPath) {
      mkdirSync(dirname(destPath), { recursive: true });
      dstFd = openSync(destPath, 'w');
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(srcFd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_BACKUP_BYTES) throw new Error('backup_too_large');
      const view = n === chunk.length ? chunk : chunk.subarray(0, n);
      hash.update(view);
      if (dstFd !== null) {
        let written = 0;
        while (written < n) written += writeSync(dstFd, view, written, n - written);
      }
    }
    return { sha256: hash.digest('hex'), sizeBytes: total };
  } catch (err) {
    if (dstFd !== null) {
      try { closeSync(dstFd); } catch { /* ignore */ }
      dstFd = null;
    }
    if (destPath && existsSync(destPath)) {
      try { rmSync(destPath, { force: true }); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    try { closeSync(srcFd); } catch { /* ignore */ }
    if (dstFd !== null) {
      try { closeSync(dstFd); } catch { /* ignore */ }
    }
  }
}

function readBoundedManifestJson(manifestPath: string): BackupManifest {
  const fd = openSync(manifestPath, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) {
      throw new Error('backup_manifest_invalid_size');
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    return JSON.parse(buf.subarray(0, offset).toString('utf8')) as BackupManifest;
  } finally {
    closeSync(fd);
  }
}

function verifySqliteSnapshotAllowlistAndIntegrity(
  sqlitePath: string,
  manifest: BackupManifest,
): { ok: true } | { ok: false; reason: string } {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (integrity.integrity_check !== 'ok') {
      return { ok: false, reason: `integrity_failed:${integrity.integrity_check}` };
    }

    // Strict sqlite_master allowlist: zero triggers, zero views, zero virtual tables, zero unknown tables.
    const masterRows = db
      .prepare('SELECT type, name, tbl_name, sql FROM sqlite_master')
      .all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
    for (const obj of masterRows) {
      if (obj.type !== 'table' && obj.type !== 'index') {
        return { ok: false, reason: `unsafe_sqlite_object:${obj.type}:${obj.name}` };
      }
      if (!ALLOWED_SQLITE_TABLES.has(obj.tbl_name)) {
        return { ok: false, reason: `unexpected_sqlite_table:${obj.tbl_name}` };
      }
      if (obj.type === 'table' && obj.sql && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(obj.sql)) {
        return { ok: false, reason: `virtual_table_rejected:${obj.name}` };
      }
    }

    const schemaRow = db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    if (schemaRow && Number(schemaRow.value) !== manifest.schemaVersion) {
      return { ok: false, reason: `schema_version_mismatch:${schemaRow.value}:${manifest.schemaVersion}` };
    }
    return { ok: true };
  } finally {
    db.close();
  }
}

export class TraceDeskStore {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = this.openDatabase(dbPath);
    this.initSchema();
  }

  private openDatabase(path: string): DatabaseSync {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = DELETE;');
    db.exec('PRAGMA synchronous = FULL;');
    return db;
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { name: string } | undefined;
    return Boolean(row);
  }

  private getTableColumns(name: string): Set<string> {
    const rows = this.db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
    return new Set(rows.map((r) => r.name));
  }

  private initSchema(): void {
    // Detect and smoothly migrate legacy v1–v3 databases before creating v4 tables.
    const existingWs = this.tableExists('workspaces');
    const existingSchemaRow = this.tableExists('meta')
      ? (this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined)
      : undefined;
    const prevVersion = existingSchemaRow ? Number(existingSchemaRow.value) : existingWs ? 1 : 0;

    if (existingWs && prevVersion < SCHEMA_VERSION) {
      this.migrateLegacyToV4();
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        workspace_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        root_path TEXT NOT NULL,
        real_root_path TEXT NOT NULL,
        auth_generation INTEGER NOT NULL DEFAULT 1,
        pinned INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        notifications_enabled INTEGER NOT NULL DEFAULT 1,
        poll_interval_ms INTEGER,
        project_scope_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_signal_at TEXT,
        last_success_check_at TEXT,
        last_snapshot_at TEXT,
        last_check_state TEXT NOT NULL DEFAULT 'idle',
        last_check_reason TEXT,
        last_worktree_json TEXT
      );

      CREATE TABLE IF NOT EXISTS project_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        auth_generation INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        via TEXT NOT NULL,
        evaluator_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        worktree_json TEXT NOT NULL,
        overview_json TEXT NOT NULL,
        source_digests_json TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_snapshots_ws_id ON project_snapshots(workspace_id, id);

      CREATE TABLE IF NOT EXISTS project_snapshot_blobs (
        workspace_id TEXT NOT NULL,
        snapshot_id INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        content_text TEXT NOT NULL,
        PRIMARY KEY(workspace_id, snapshot_id, relative_path),
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS collection_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        via TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        checked_at TEXT NOT NULL,
        snapshot_id INTEGER,
        source_fingerprint TEXT,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_checks_ws_id ON collection_checks(workspace_id, id);

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'normal',
        branch_name TEXT,
        commit_oid TEXT,
        source_file TEXT,
        source_line INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_ws ON tasks(workspace_id, updated_at);

      CREATE TABLE IF NOT EXISTS decisions (
        decision_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        alternatives_rejected TEXT NOT NULL DEFAULT '',
        constraints TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        linked_files_json TEXT NOT NULL DEFAULT '[]',
        linked_commit TEXT,
        baseline_digests_json TEXT NOT NULL DEFAULT '{}',
        revisit_reason TEXT,
        revisit_snapshot_id INTEGER,
        changed_linked_files_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_decisions_ws ON decisions(workspace_id, updated_at);

      CREATE TABLE IF NOT EXISTS verification_runs (
        run_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        verdict TEXT NOT NULL,
        command TEXT NOT NULL DEFAULT '',
        commit_oid TEXT,
        branch_name TEXT,
        artifact_ref TEXT NOT NULL DEFAULT '',
        output_excerpt TEXT NOT NULL DEFAULT '',
        conclusion TEXT NOT NULL DEFAULT '',
        is_counterexample INTEGER NOT NULL DEFAULT 0,
        related_decision_id TEXT,
        resolved_by_run_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_runs_ws ON verification_runs(workspace_id, created_at);
    `);

    this.db
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('schema_version', String(SCHEMA_VERSION));
    this.db
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('evaluator_version', EVALUATOR_VERSION);
  }

  /**
   * Smoothly migrates legacy v1–v3 databases into schema v4:
   * - Preserves real project workspaces, snapshots, snapshot blobs, and tasks.
   * - Drops synthetic_p1 toy workspaces, revoked zombie rows, and obsolete P1/P2b ceremony tables.
   */
  private migrateLegacyToV4(): void {
    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.withImmediateTx(() => {
        const wsCols = this.getTableColumns('workspaces');
        const hasKind = wsCols.has('workspace_kind');
        const hasRevoked = wsCols.has('revoked');

        const legacyRows = this.db.prepare('SELECT * FROM workspaces').all() as Record<string, unknown>[];
        const keepRows = legacyRows.filter((r) => {
          if (hasRevoked && Number(r.revoked) === 1) return false;
          if (hasKind && String(r.workspace_kind) === 'synthetic_p1') return false;
          return typeof r.real_root_path === 'string' && r.real_root_path.length > 0;
        });
        const keptIds = new Set(keepRows.map((r) => String(r.workspace_id)));

        // Capture legacy project_tasks before dropping obsolete tables
        const legacyTasks: Record<string, unknown>[] = this.tableExists('project_tasks')
          ? (this.db.prepare('SELECT * FROM project_tasks').all() as Record<string, unknown>[])
          : [];

        // Rebuild workspaces table in clean v4 shape
        this.db.exec('DROP TABLE IF EXISTS workspaces_v4_tmp');
        this.db.exec(`
          CREATE TABLE workspaces_v4_tmp (
            workspace_id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            root_path TEXT NOT NULL,
            real_root_path TEXT NOT NULL,
            auth_generation INTEGER NOT NULL DEFAULT 1,
            pinned INTEGER NOT NULL DEFAULT 0,
            paused INTEGER NOT NULL DEFAULT 0,
            notifications_enabled INTEGER NOT NULL DEFAULT 1,
            poll_interval_ms INTEGER,
            project_scope_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_signal_at TEXT,
            last_success_check_at TEXT,
            last_snapshot_at TEXT,
            last_check_state TEXT NOT NULL DEFAULT 'idle',
            last_check_reason TEXT,
            last_worktree_json TEXT
          )
        `);

        const insertWs = this.db.prepare(`
          INSERT INTO workspaces_v4_tmp (
            workspace_id, label, root_path, real_root_path, auth_generation, pinned, paused,
            notifications_enabled, poll_interval_ms, project_scope_json, created_at, updated_at,
            last_signal_at, last_success_check_at, last_snapshot_at, last_check_state, last_check_reason, last_worktree_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const r of keepRows) {
          const scope = normalizeScopeJson(r.project_scope_json);
          insertWs.run(
            String(r.workspace_id),
            String(r.label ?? 'Project'),
            String(r.root_path),
            String(r.real_root_path),
            Number(r.auth_generation ?? 1),
            wsCols.has('pinned') ? Number(r.pinned ?? 0) : 0,
            Number(r.paused ?? 0),
            Number(r.notifications_enabled ?? 1),
            r.poll_interval_ms == null ? null : Number(r.poll_interval_ms),
            JSON.stringify(scope),
            String(r.created_at ?? nowIso()),
            String(r.updated_at ?? nowIso()),
            (r.last_signal_at as string | null) ?? null,
            (r.last_success_check_at as string | null) ?? null,
            (r.last_snapshot_at as string | null) ?? (r.last_review_at as string | null) ?? null,
            String(r.last_check_state ?? 'idle'),
            (r.last_check_reason as string | null) ?? null,
            (r.last_worktree_json as string | null) ?? null,
          );
        }

        this.db.exec('DROP TABLE workspaces');
        this.db.exec('ALTER TABLE workspaces_v4_tmp RENAME TO workspaces');

        // Replace legacy P1 `decisions` table if it has the old schema
        if (this.tableExists('decisions')) {
          const decCols = this.getTableColumns('decisions');
          if (!decCols.has('decision_id')) {
            this.db.exec('DROP TABLE decisions');
          }
        }

        // Replace legacy `collection_checks` if it has old columns
        if (this.tableExists('collection_checks')) {
          const chkCols = this.getTableColumns('collection_checks');
          if (!chkCols.has('snapshot_id')) {
            this.db.exec('DROP TABLE collection_checks');
          }
        }

        // Prune orphaned rows in project_snapshots / project_snapshot_blobs
        if (this.tableExists('project_snapshots')) {
          if (keptIds.size === 0) {
            this.db.exec('DELETE FROM project_snapshots');
          } else {
            const rows = this.db.prepare('SELECT DISTINCT workspace_id FROM project_snapshots').all() as { workspace_id: string }[];
            const del = this.db.prepare('DELETE FROM project_snapshots WHERE workspace_id = ?');
            for (const row of rows) {
              if (!keptIds.has(row.workspace_id)) del.run(row.workspace_id);
            }
          }
        }
        if (this.tableExists('project_snapshot_blobs')) {
          if (keptIds.size === 0) {
            this.db.exec('DELETE FROM project_snapshot_blobs');
          } else {
            const rows = this.db.prepare('SELECT DISTINCT workspace_id FROM project_snapshot_blobs').all() as { workspace_id: string }[];
            const del = this.db.prepare('DELETE FROM project_snapshot_blobs WHERE workspace_id = ?');
            for (const row of rows) {
              if (!keptIds.has(row.workspace_id)) del.run(row.workspace_id);
            }
          }
        }

        // Create tasks table and migrate surviving legacy project_tasks
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS tasks (
            task_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'open',
            priority TEXT NOT NULL DEFAULT 'normal',
            branch_name TEXT,
            commit_oid TEXT,
            source_file TEXT,
            source_line INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
          )
        `);
        const insTask = this.db.prepare(`
          INSERT OR IGNORE INTO tasks (
            task_id, workspace_id, title, description, status, priority,
            branch_name, commit_oid, source_file, source_line, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'normal', NULL, NULL, NULL, NULL, ?, ?)
        `);
        for (const t of legacyTasks) {
          const wsId = String(t.workspace_id ?? '');
          if (!keptIds.has(wsId)) continue;
          const oldStatus = String(t.status ?? 'active');
          const status: TaskStatus =
            Number(t.archived ?? 0) === 1
              ? 'archived'
              : oldStatus === 'accepted' || oldStatus === 'accepted_limited'
                ? 'done'
                : oldStatus === 'paused'
                  ? 'blocked'
                  : 'in_progress';
          insTask.run(
            String(t.task_id ?? `task-${randomUUID().slice(0, 8)}`),
            wsId,
            String(t.title ?? 'Migrated task'),
            String(t.delivery_goal ?? ''),
            status,
            String(t.created_at ?? nowIso()),
            String(t.updated_at ?? nowIso()),
          );
        }

        for (const tbl of LEGACY_OBSOLETE_TABLES) {
          this.db.exec(`DROP TABLE IF EXISTS ${tbl}`);
        }
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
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
            changed_linked_files_json = ?,
            updated_at = ?
        WHERE decision_id = ?
      `);

      for (const row of activeDecisions) {
        const linkedFiles = parseJson<string[]>(row.linked_files_json, []);
        if (linkedFiles.length === 0) continue;
        const baseline = parseJson<Record<string, string | null>>(row.baseline_digests_json, {});
        const changed: string[] = [];
        for (const rel of linkedFiles) {
          if (!(rel in mergedDigests)) continue;
          const prevHash = baseline[rel] ?? null;
          const curHash = mergedDigests[rel] ?? null;
          if (prevHash !== curHash) changed.push(rel);
        }
        if (changed.length > 0) {
          const snapLabel = currentSnap ? `（快照 #${currentSnap.id}）` : '';
          flagDecisionStmt.run(
            `关联文件已变更：${changed.join(', ')}${snapLabel}`,
            currentSnap?.id ?? null,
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
      for (const rel of ws.projectScope.allowedPaths) {
        try {
          const buf = readBoundedFileInScope(ws.rootPath, ws.realRootPath, rel, MAX_PROJECT_DOC_BYTES);
          if (!buf.includes(0)) {
            liveDigests[rel] = sha256(buf);
            liveBlobs[rel] = buf.toString('utf8');
          } else {
            liveDigests[rel] = null;
          }
        } catch {
          liveDigests[rel] = null;
        }
      }
      const liveWorktree = ws.projectScope.allowGit ? inspectGitWorktree(ws.realRootPath) : null;
      return buildSnapshotDiff({
        beforeSnapshot: beforeSnap,
        afterSnapshot: null,
        beforeBlobs,
        afterBlobs: liveBlobs,
        liveDigests,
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
    const snapSha = snap.sourceDigests[relPath] ?? null;

    let currentSha: string | null = null;
    let liveText: string | null = null;
    try {
      const buf = readBoundedFileInScope(ws.rootPath, ws.realRootPath, relPath, MAX_PROJECT_DOC_BYTES);
      if (!buf.includes(0)) {
        currentSha = sha256(buf);
        liveText = buf.toString('utf8');
      }
    } catch {
      currentSha = null;
    }

    const changedSinceSnapshot = snapSha !== null && currentSha !== snapSha;
    const blobRow = this.db
      .prepare(
        'SELECT content_text FROM project_snapshot_blobs WHERE workspace_id = ? AND snapshot_id = ? AND relative_path = ?',
      )
      .get(input.workspaceId, input.snapshotId, relPath) as { content_text: string } | undefined;

    if (blobRow) {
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
        sourceKind: 'snapshot_blob',
        content: blobRow.content_text,
        warning: changedSinceSnapshot
          ? '注意：磁盘上的现行文件在快照生成后已发生变化，下方展示的是当时冻结的历史版本。'
          : null,
      };
    }

    if (!changedSinceSnapshot && liveText !== null) {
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
        content: liveText,
        warning: null,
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
      content: null,
      warning: '当前未保留该快照的历史正文，且磁盘文件已变更或不可读，拒绝用新文件冒充旧快照。',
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
      revisitReason: (row.revisit_reason as string | null) ?? null,
      revisitSnapshotId: row.revisit_snapshot_id == null ? null : Number(row.revisit_snapshot_id),
      changedLinkedFiles: parseJson<string[]>(row.changed_linked_files_json, []),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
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
    const baselineDigests =
      linkedFiles.length > 0 ? hashLinkedFilesInScope(ws.rootPath, ws.realRootPath, linkedFiles) : {};
    const now = nowIso();
    const decisionId = `dec-${randomUUID().slice(0, 10)}`;

    this.db
      .prepare(
        `INSERT INTO decisions (
          decision_id, workspace_id, title, rationale, alternatives_rejected, constraints,
          status, linked_files_json, linked_commit, baseline_digests_json,
          revisit_reason, revisit_snapshot_id, changed_linked_files_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, NULL, '[]', ?, ?)`,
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
  }): DecisionRecord {
    const ws = this.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${input.workspaceId}`);
    const existing = this.db
      .prepare('SELECT * FROM decisions WHERE workspace_id = ? AND decision_id = ?')
      .get(input.workspaceId, input.decisionId) as Record<string, unknown> | undefined;
    if (!existing) throw new Error(`decision_not_found:${input.decisionId}`);
    const cur = this.mapDecision(existing);

    const title = input.title !== undefined ? input.title.trim().slice(0, 200) : cur.title;
    const rationale = input.rationale !== undefined ? input.rationale.trim().slice(0, 6000) : cur.rationale;
    if (!title || !rationale) throw new Error('decision_title_and_rationale_required');

    const linkedFiles =
      input.linkedFiles !== undefined
        ? [...new Set(input.linkedFiles.map((p) => p.trim()).filter(Boolean).map((p) => normalizeRelativePath(p)))].sort()
        : cur.linkedFiles;

    let status: DecisionStatus = input.reconfirmActive ? 'active' : (input.status ?? cur.status);
    let baselineDigests = cur.baselineDigests;
    let revisitReason = cur.revisitReason;
    let revisitSnapshotId = cur.revisitSnapshotId;
    let changedLinkedFiles = cur.changedLinkedFiles;

    if (input.reconfirmActive || input.linkedFiles !== undefined) {
      baselineDigests = linkedFiles.length > 0 ? hashLinkedFilesInScope(ws.rootPath, ws.realRootPath, linkedFiles) : {};
    }
    if (input.reconfirmActive || status === 'superseded') {
      revisitReason = null;
      revisitSnapshotId = null;
      changedLinkedFiles = [];
    }

    this.db
      .prepare(
        `UPDATE decisions
         SET title = ?, rationale = ?, alternatives_rejected = ?, constraints = ?,
             status = ?, linked_files_json = ?, linked_commit = ?,
             baseline_digests_json = ?, revisit_reason = ?, revisit_snapshot_id = ?,
             changed_linked_files_json = ?, updated_at = ?
         WHERE workspace_id = ? AND decision_id = ?`,
      )
      .run(
        title,
        rationale,
        input.alternativesRejected !== undefined ? input.alternativesRejected.trim().slice(0, 4000) : cur.alternativesRejected,
        input.constraints !== undefined ? input.constraints.trim().slice(0, 4000) : cur.constraints,
        status,
        JSON.stringify(linkedFiles),
        input.linkedCommit !== undefined ? (input.linkedCommit?.trim() || null) : cur.linkedCommit,
        JSON.stringify(baselineDigests),
        revisitReason,
        revisitSnapshotId,
        JSON.stringify(changedLinkedFiles),
        nowIso(),
        input.workspaceId,
        input.decisionId,
      );

    return this.mapDecision(
      this.db.prepare('SELECT * FROM decisions WHERE decision_id = ?').get(input.decisionId) as Record<string, unknown>,
    );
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
        input.resolvedByRunId || null,
        now,
      );

    // If this follow-up PASS run resolves a prior failed counterexample, link it WITHOUT altering the original failure.
    if (input.resolvesRunId && input.verdict === 'pass') {
      const target = this.db
        .prepare('SELECT run_id, verdict FROM verification_runs WHERE workspace_id = ? AND run_id = ?')
        .get(input.workspaceId, input.resolvesRunId) as { run_id: string; verdict: string } | undefined;
      if (target && target.verdict === 'fail') {
        this.db
          .prepare('UPDATE verification_runs SET resolved_by_run_id = ? WHERE workspace_id = ? AND run_id = ?')
          .run(runId, input.workspaceId, target.run_id);
      }
    }

    return this.mapRun(
      this.db.prepare('SELECT * FROM verification_runs WHERE run_id = ?').get(runId) as Record<string, unknown>,
    );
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
   * Prunes older snapshots for a workspace while ALWAYS keeping the newest `keepLatest`
   * snapshots and any snapshot currently referenced by a `needs_revisit` decision.
   * Never touches tasks, decisions, or verification runs.
   */
  pruneSnapshots(workspaceId: string, keepLatest = 20): { deletedCount: number; remainingCount: number } {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`workspace_not_found:${workspaceId}`);
    const keep = Math.max(1, Math.min(200, Math.floor(keepLatest)));

    const allIds = (
      this.db
        .prepare('SELECT id FROM project_snapshots WHERE workspace_id = ? ORDER BY id DESC')
        .all(workspaceId) as { id: number }[]
    ).map((r) => Number(r.id));

    const protectedIds = new Set<number>(allIds.slice(0, keep));
    const revisitRows = this.db
      .prepare(
        'SELECT revisit_snapshot_id FROM decisions WHERE workspace_id = ? AND revisit_snapshot_id IS NOT NULL',
      )
      .all(workspaceId) as { revisit_snapshot_id: number }[];
    for (const r of revisitRows) protectedIds.add(Number(r.revisit_snapshot_id));

    const toDelete = allIds.filter((id) => !protectedIds.has(id));
    if (toDelete.length === 0) {
      return { deletedCount: 0, remainingCount: allIds.length };
    }

    this.db.exec('BEGIN');
    try {
      const delBlobs = this.db.prepare('DELETE FROM project_snapshot_blobs WHERE snapshot_id = ?');
      const clearCheckRef = this.db.prepare(
        'UPDATE collection_checks SET snapshot_id = NULL WHERE workspace_id = ? AND snapshot_id = ?',
      );
      const delSnap = this.db.prepare('DELETE FROM project_snapshots WHERE workspace_id = ? AND id = ?');
      for (const id of toDelete) {
        delBlobs.run(id);
        clearCheckRef.run(workspaceId, id);
        delSnap.run(workspaceId, id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    try {
      this.db.exec('VACUUM');
    } catch {
      // non-fatal
    }
    return { deletedCount: toDelete.length, remainingCount: allIds.length - toDelete.length };
  }

  /**
   * Links a historical failed counterexample to a subsequent follow-up pass run
   * WITHOUT deleting, hiding, or mutating the original failure evidence.
   */
  markRunResolved(workspaceId: string, runId: string, resolvedByRunId: string | null): VerificationRunRecord {
    const existing = this.db
      .prepare('SELECT * FROM verification_runs WHERE workspace_id = ? AND run_id = ?')
      .get(workspaceId, runId);
    if (!existing) throw new Error(`run_not_found:${runId}`);
    this.db
      .prepare('UPDATE verification_runs SET resolved_by_run_id = ? WHERE workspace_id = ? AND run_id = ?')
      .run(resolvedByRunId, workspaceId, runId);
    return this.mapRun(
      this.db.prepare('SELECT * FROM verification_runs WHERE run_id = ?').get(runId) as Record<string, unknown>,
    );
  }

  deleteRun(workspaceId: string, runId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM verification_runs WHERE workspace_id = ? AND run_id = ?')
      .run(workspaceId, runId);
    return Number(res.changes) > 0;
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
      const unresolvedFailCount = runs.filter((r) => r.verdict === 'fail' && !r.resolvedByRunId).length;
      const latestRun = runs[0] ?? null;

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

      for (const r of this.listRuns(ws.workspaceId)) {
        if (r.verdict !== 'fail' || r.resolvedByRunId) continue;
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

      for (const r of this.listRuns(ws.workspaceId)) {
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
          const unresolvedFail = r.verdict === 'fail' && !r.resolvedByRunId;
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
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const baseName = `tracedesk-backup-${stamp}-${randomUUID().slice(0, 6)}`;
    const partPath = join(backupDir, `${baseName}.sqlite.part`);
    const backupPath = join(backupDir, `${baseName}.sqlite`);
    const manifestPath = join(backupDir, `${baseName}.manifest.json`);

    if (existsSync(partPath)) rmSync(partPath, { force: true });
    this.db.exec(`VACUUM INTO '${escapeSqlString(partPath)}'`);

    const checkDb = new DatabaseSync(partPath, { readOnly: true });
    let manifest: BackupManifest;
    try {
      const integrity = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (integrity.integrity_check !== 'ok') {
        throw new Error(`backup integrity_check failed: ${integrity.integrity_check}`);
      }
      const count = (tbl: string) =>
        Number((checkDb.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get() as { c: number }).c);
      const sqliteInfo = this.getSqliteInfo();
      const verifiedAt = nowIso();
      const wsCount = count('workspaces');
      const snapCount = count('project_snapshots');
      const taskCount = count('tasks');
      const decCount = count('decisions');
      const runCount = count('verification_runs');
      checkDb.close();

      renameSync(partPath, backupPath);
      const dbSha256 = streamHashAndOptionalCopy(backupPath).sha256;

      manifest = {
        schemaVersion: SCHEMA_VERSION,
        evaluatorVersion: EVALUATOR_VERSION,
        appVersion,
        electronVersion,
        nodeVersion: process.versions.node,
        sqliteVersion: sqliteInfo.sqliteVersion,
        journalMode: sqliteInfo.journalMode,
        createdAt: verifiedAt,
        verifiedAt,
        backupFile: `${baseName}.sqlite`,
        dbSha256,
        workspaceCount: wsCount,
        snapshotCount: snapCount,
        taskCount,
        decisionCount: decCount,
        runCount,
        integrityCheck: integrity.integrity_check,
      };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    } catch (err) {
      try { checkDb.close(); } catch { /* ignore */ }
      rmSync(partPath, { force: true });
      throw err;
    }

    this.withImmediateTx(() => {
      const upsert = this.db.prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      );
      upsert.run('last_verified_backup_at', manifest.verifiedAt);
      upsert.run('last_verified_backup_path', backupPath);
      upsert.run('last_verified_backup_manifest', manifestPath);
      upsert.run('last_verified_backup_sha256', manifest.dbSha256);
    });

    return { backupPath, manifestPath, manifest };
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
    try {
      if (!existsSync(backupPath) || !existsSync(manifestPath)) {
        return { ok: false, reason: 'backup_or_manifest_missing' };
      }
      const manifest = readBoundedManifestJson(manifestPath);
      if (manifest.schemaVersion < 1 || manifest.schemaVersion > SCHEMA_VERSION) {
        return { ok: false, reason: `unsupported_schema_version:${manifest.schemaVersion}` };
      }
      const { sha256: actualSha } = streamHashAndOptionalCopy(backupPath);
      if (actualSha !== manifest.dbSha256) return { ok: false, reason: 'backup_sha256_mismatch' };
      const check = verifySqliteSnapshotAllowlistAndIntegrity(backupPath, manifest);
      if (!check.ok) return check;
      return { ok: true, manifest };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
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
      if (manifest.schemaVersion < 1 || manifest.schemaVersion > SCHEMA_VERSION) {
        return { ok: false, reason: `unsupported_schema_version:${manifest.schemaVersion}` };
      }
      const { sha256: actualSha } = streamHashAndOptionalCopy(backupPath, stagedPath);
      if (actualSha !== manifest.dbSha256) {
        rmSync(stagedPath, { force: true });
        return { ok: false, reason: 'backup_sha256_mismatch' };
      }
      const check = verifySqliteSnapshotAllowlistAndIntegrity(stagedPath, manifest);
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
      if (existsSync(dbPath)) {
        copyFileSync(dbPath, preRestoreCopy);
        hadExisting = true;
      }
      for (const suffix of ['-journal', '-wal', '-shm']) {
        if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix, { force: true });
      }
      copyFileSync(staged.stagedPath, dbPath);
      restoredStore = new TraceDeskStore(dbPath);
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
      if (existsSync(rollbackCopy)) rmSync(rollbackCopy, { force: true });
      return { ok: true, manifest: staged.manifest };
    } catch (err) {
      if (!closedLive) {
        try { this.db.close(); } catch { /* ignore */ }
      }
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
