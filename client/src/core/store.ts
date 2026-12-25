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
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson, describePendingReview, diffSnapshots, evaluate, merge } from './domain.js';
import { evaluateProjectBatch } from './project-adapters.js';
import {
  MAX_PROJECT_DOC_BYTES,
  normalizeRelativePath,
  sanitizeManualMappings,
  validateProjectAllowedPaths,
  type ProjectReadBatch,
} from './project-scope.js';
import {
  readBoundedFileInScope,
  ScopeSecurityError,
  sha256,
  validateAuthorizedRoot,
  type ScopedReadBatch,
} from './scope.js';
import { runEvidenceKey } from './delivery-verify.js';
import { defaultWorktreeConfig } from './worktree-domain.js';
import { clampHistoryLimit, isSafeGitRefInput, validateSiblingWorktreeCandidate } from './worktree-git.js';
import {
  EVALUATOR_VERSION,
  PROJECT_EVALUATOR_VERSION,
  PROJECT_SCOPE_VERSION,
  SCHEMA_VERSION,
  SCOPE_VERSION,
  WORKTREE_EVALUATOR_VERSION,
  type AuthorizedWorktreeEntry,
  type BackupListItem,
  type BackupManifest,
  type BackupStatus,
  type CheckVia,
  type CollectionCheck,
  type CommitDecisionResult,
  type DecisionDraft,
  type DecisionKind,
  type DecisionRecord,
  type DeliveryArtifactSpec,
  type DeliveryBuildInputs,
  type DeliveryOwnerDecision,
  type DeliveryRunInput,
  type DeliveryRunRecord,
  type EpistemicLevel,
  type ManualDeliveryFileSpec,
  type ProjectCandidateRecord,
  type ProjectConfirmationChoice,
  type ProjectConfirmationRecord,
  type ProjectEvidenceView,
  type ProjectOverview,
  type ProjectProfile,
  type ProjectScopeConfig,
  type ProjectSnapshot,
  type ProjectTaskBindingRecord,
  type ProjectTaskRecord,
  type ProjectTaskStatus,
  type ProjectWorktreeConfig,
  type ProjectWorktreeOverview,
  type ProjectWorktreeSnapshot,
  type ReconcileResult,
  type RegistryWorktreeConstraint,
  type RemoteVerificationReceipt,
  type ReviewSnapshot,
  type Run,
  type SourceClass,
  type TaskBindingAction,
  type WorkflowMode,
  type WorkspaceKind,
  type WorkspaceRecord,
  type WorkspaceSummary,
  type WorktreeIdentity,
  type WorktreeRoleHint,
} from './types.js';

const MAX_BACKUP_BYTES = 512 * 1024 * 1024; // 512 MiB hard upper bound for backup streaming
const MAX_MANIFEST_BYTES = 256 * 1024; // 256 KiB hard upper bound for backup manifest JSON

const ALLOWED_SQLITE_TABLES = new Set<string>([
  'meta',
  'workspaces',
  'source_revisions',
  'run_variants',
  'reviews',
  'collection_checks',
  'decisions',
  'decision_drafts',
  'current_head',
  'project_snapshots',
  'project_snapshot_blobs',
  'project_confirmations',
  'project_worktree_configs',
  'project_worktree_snapshots',
  'project_tasks',
  'project_task_bindings',
  'project_candidates',
  'project_delivery_runs',
  'sqlite_sequence',
]);

export type StagedVerifiedBackup = {
  manifest: BackupManifest;
  stagedPath: string;
};

function streamHashAndOptionalCopy(srcPath: string, destPath?: string): { sha256: string; sizeBytes: number } {
  const srcFd = openSync(srcPath, 'r');
  let dstFd: number | null = null;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) {
      throw new Error('backup_not_regular_file');
    }
    if (st.size > MAX_BACKUP_BYTES) {
      throw new Error('backup_too_large');
    }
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
      if (total > MAX_BACKUP_BYTES) {
        throw new Error('backup_too_large');
      }
      const view = n === chunk.length ? chunk : chunk.subarray(0, n);
      hash.update(view);
      if (dstFd !== null) {
        let written = 0;
        while (written < n) {
          written += writeSync(dstFd, view, written, n - written);
        }
      }
    }
    return { sha256: hash.digest('hex'), sizeBytes: total };
  } catch (err) {
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // ignore
      }
      dstFd = null;
    }
    if (destPath && existsSync(destPath)) {
      try {
        rmSync(destPath, { force: true });
      } catch {
        // ignore
      }
    }
    throw err;
  } finally {
    try {
      closeSync(srcFd);
    } catch {
      // ignore
    }
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // ignore
      }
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
    const integrity = db.prepare('PRAGMA integrity_check').get() as {
      integrity_check: string;
    };
    if (integrity.integrity_check !== 'ok') {
      return { ok: false, reason: `integrity_failed:${integrity.integrity_check}` };
    }

    // Strict sqlite_master allowlist: zero triggers, zero views, zero virtual tables, zero unknown tables!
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

    const revCount = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM reviews').get() as { c: number }).c,
    );
    if (revCount !== manifest.reviewCount) {
      return { ok: false, reason: 'review_count_mismatch' };
    }
    return { ok: true };
  } finally {
    db.close();
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function escapeSqlString(val: string): string {
  return val.replace(/'/g, "''");
}

function parseJson<T>(raw: unknown): T {
  return JSON.parse(String(raw)) as T;
}

function parseNullableJson<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined || raw === '') return null;
  return JSON.parse(String(raw)) as T;
}

type RevocationLedgerEntry = {
  workspaceId: string;
  realRootPathSha256: string | null;
  revokedAt: string;
  retainSanitized: boolean;
  minAuthGeneration: number;
};

type RevokedWorktreeLedgerEntry = {
  workspaceId: string;
  worktreeKey: string;
  realRootPathSha256: string | null;
  revokedAt: string;
};

type RevocationLedger = {
  schemaVersion: 1;
  entries: RevocationLedgerEntry[];
  worktreeEntries: RevokedWorktreeLedgerEntry[];
};

function hashNormalizedRootPath(realRootPath: string): string | null {
  if (!realRootPath || realRootPath.startsWith('[revoked')) return null;
  const cleaned = normalize(realRootPath).replace(/[\\/]+$/, '');
  const canonical = process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
  return sha256(canonical);
}

function revocationLedgerPathFor(dbPath: string): string {
  return join(dirname(dbPath), 'revocations.json');
}

function readRevocationLedger(dbPath: string): RevocationLedger {
  const p = revocationLedgerPathFor(dbPath);
  if (!existsSync(p)) return { schemaVersion: 1, entries: [], worktreeEntries: [] };
  let parsed: Partial<RevocationLedger>;
  try {
    parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<RevocationLedger>;
  } catch (err) {
    throw new Error(
      `revocation_ledger_corrupted:${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (
    !parsed ||
    parsed.schemaVersion !== 1 ||
    !Array.isArray(parsed.entries) ||
    (parsed.worktreeEntries !== undefined && !Array.isArray(parsed.worktreeEntries))
  ) {
    throw new Error('revocation_ledger_corrupted:invalid_schema');
  }
  return {
    schemaVersion: 1,
    entries: parsed.entries,
    worktreeEntries: parsed.worktreeEntries ?? [],
  };
}

function writeRevocationLedger(dbPath: string, ledger: RevocationLedger): void {
  const p = revocationLedgerPathFor(dbPath);
  mkdirSync(dirname(p), { recursive: true });
  const part = `${p}.${process.pid}.${Date.now()}.part`;
  writeFileSync(part, JSON.stringify(ledger, null, 2), 'utf8');
  renameSync(part, p);
}

function recordRevocationInLedger(dbPath: string, entry: RevocationLedgerEntry): void {
  const ledger = readRevocationLedger(dbPath);
  const idx = ledger.entries.findIndex((e) => e.workspaceId === entry.workspaceId);
  if (idx >= 0) {
    const prev = ledger.entries[idx];
    ledger.entries[idx] = {
      workspaceId: entry.workspaceId,
      realRootPathSha256: entry.realRootPathSha256 ?? prev.realRootPathSha256,
      // Keep original revocation timestamp immutable so repeated restores never advance revokedAt past newer re-authorized workspaces.
      revokedAt: prev.revokedAt <= entry.revokedAt ? prev.revokedAt : entry.revokedAt,
      retainSanitized: entry.retainSanitized && prev.retainSanitized,
      minAuthGeneration: Math.max(prev.minAuthGeneration, entry.minAuthGeneration),
    };
  } else {
    ledger.entries.push(entry);
  }
  writeRevocationLedger(dbPath, ledger);
}

function recordWorktreeRevocationInLedger(dbPath: string, entry: RevokedWorktreeLedgerEntry): void {
  const ledger = readRevocationLedger(dbPath);
  const idx = ledger.worktreeEntries.findIndex(
    (e) => e.workspaceId === entry.workspaceId && e.worktreeKey === entry.worktreeKey,
  );
  if (idx >= 0) {
    const prev = ledger.worktreeEntries[idx];
    ledger.worktreeEntries[idx] = {
      workspaceId: entry.workspaceId,
      worktreeKey: entry.worktreeKey,
      realRootPathSha256: entry.realRootPathSha256 ?? prev.realRootPathSha256,
      revokedAt: prev.revokedAt <= entry.revokedAt ? prev.revokedAt : entry.revokedAt,
    };
  } else {
    ledger.worktreeEntries.push(entry);
  }
  writeRevocationLedger(dbPath, ledger);
}

export class TraceDeskStore {
  readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = this.openDatabase(dbPath);
    this.initSchema();
  }

  private openDatabase(path: string): DatabaseSync {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec('PRAGMA secure_delete = ON');
    // Keep default rollback journal (DELETE) per design.md §5.
    db.exec('PRAGMA journal_mode = DELETE');
    return db;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        workspace_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        root_path TEXT NOT NULL,
        real_root_path TEXT NOT NULL,
        auth_generation INTEGER NOT NULL DEFAULT 1,
        scope_version TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0,
        reauth_required INTEGER NOT NULL DEFAULT 0,
        retain_sanitized INTEGER NOT NULL DEFAULT 0,
        notifications_enabled INTEGER NOT NULL DEFAULT 1,
        poll_interval_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_signal_at TEXT,
        last_success_check_at TEXT,
        last_review_at TEXT,
        last_check_state TEXT NOT NULL DEFAULT 'idle',
        last_check_reason TEXT,
        last_worktree_json TEXT
      );

      CREATE TABLE IF NOT EXISTS source_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        auth_generation INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        target_sha256 TEXT NOT NULL,
        manifest_sha256 TEXT NOT NULL,
        matcher_sha256 TEXT NOT NULL,
        worktree_json TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        UNIQUE(workspace_id, auth_generation, fingerprint),
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS run_variants (
        workspace_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        body_sha256 TEXT NOT NULL,
        body_json TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        import_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(workspace_id, run_id, body_sha256),
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        auth_generation INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        target TEXT NOT NULL,
        via TEXT NOT NULL,
        evaluator_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        worktree_json TEXT NOT NULL,
        frame_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        source_digests_json TEXT NOT NULL,
        sanitized_only INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_reviews_ws_id ON reviews(workspace_id, id);

      CREATE TABLE IF NOT EXISTS collection_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        auth_generation INTEGER NOT NULL,
        via TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        checked_at TEXT NOT NULL,
        last_review_id INTEGER,
        worktree_json TEXT,
        source_fingerprint TEXT,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_checks_ws_id ON collection_checks(workspace_id, id);

      CREATE TABLE IF NOT EXISTS decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        review_id INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        auth_generation INTEGER NOT NULL,
        worktree_head TEXT,
        worktree_branch TEXT,
        decision_version INTEGER NOT NULL,
        kind TEXT NOT NULL,
        owner TEXT NOT NULL,
        scope_note TEXT NOT NULL,
        rationale TEXT NOT NULL,
        expires_at TEXT,
        opposed_refs_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'committed',
        superseded_by INTEGER,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_decisions_ws_id ON decisions(workspace_id, id);

      CREATE TABLE IF NOT EXISTS decision_drafts (
        workspace_id TEXT PRIMARY KEY,
        review_id INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        auth_generation INTEGER NOT NULL,
        worktree_head TEXT,
        worktree_branch TEXT,
        worktree_status_digest TEXT,
        decision_version INTEGER NOT NULL,
        kind TEXT NOT NULL,
        owner TEXT NOT NULL,
        scope_note TEXT NOT NULL,
        rationale TEXT NOT NULL,
        expires_at TEXT,
        updated_at TEXT NOT NULL,
        stale_reason TEXT,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      -- Rebuildable pointer table per design.md §5.
      CREATE TABLE IF NOT EXISTS current_head (
        workspace_id TEXT PRIMARY KEY,
        last_review_id INTEGER,
        last_check_id INTEGER,
        last_decision_id INTEGER,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      -- P2.1-A read-only project overview snapshots (additive, P1 tables untouched).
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
        sanitized_only INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_snapshots_ws_id ON project_snapshots(workspace_id, id);

      -- Versioned read-only snapshot text blobs so opening historical evidence never misrepresents edited live files.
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

      -- Local-only user confirmations bound to specific authoritative file digests.
      CREATE TABLE IF NOT EXISTS project_confirmations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        field_key TEXT NOT NULL,
        target_label TEXT NOT NULL,
        choice TEXT NOT NULL,
        note TEXT NOT NULL,
        bound_digests_json TEXT NOT NULL,
        bound_snapshot_id INTEGER NOT NULL,
        validity TEXT NOT NULL DEFAULT 'valid',
        invalidated_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        superseded_by INTEGER,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_confirmations_ws ON project_confirmations(workspace_id, id);

      -- P2.1-B worktree, task & delivery tables (schema v3, additive, zero loosening of v1/v2 permissions).
      CREATE TABLE IF NOT EXISTS project_worktree_configs (
        workspace_id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS project_worktree_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        auth_generation INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        via TEXT NOT NULL,
        evaluator_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        overview_json TEXT NOT NULL,
        sanitized_only INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_wt_snapshots_ws ON project_worktree_snapshots(workspace_id, id);

      CREATE TABLE IF NOT EXISTS project_tasks (
        task_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_task_key TEXT NOT NULL,
        title TEXT NOT NULL,
        delivery_goal TEXT NOT NULL,
        round_label TEXT NOT NULL,
        workflow_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        formal_writer_worktree_key TEXT,
        formal_writer_tool TEXT,
        formal_writer_stopped INTEGER NOT NULL DEFAULT 0,
        stop_points_json TEXT NOT NULL,
        origin TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_tasks_ws ON project_tasks(workspace_id, updated_at);

      CREATE TABLE IF NOT EXISTS project_task_bindings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        task_id TEXT,
        action TEXT NOT NULL,
        worktree_key TEXT,
        commit_oid TEXT,
        branch_name TEXT,
        handoff_path TEXT,
        note TEXT NOT NULL,
        epistemic_level TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        superseded_by INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_task_bindings_ws ON project_task_bindings(workspace_id, id);

      CREATE TABLE IF NOT EXISTS project_candidates (
        candidate_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT,
        round_label TEXT NOT NULL,
        candidate_label TEXT NOT NULL,
        revision_label TEXT NOT NULL,
        rule_version TEXT,
        baseline_commit TEXT,
        frozen_code_commit TEXT,
        working_copy_scope TEXT NOT NULL,
        integration_commit TEXT,
        handoff_commit TEXT,
        signoff_or_archive_commit TEXT,
        build_inputs_json TEXT,
        artifacts_json TEXT NOT NULL,
        owner_decision_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_candidates_ws ON project_candidates(workspace_id, updated_at);

      CREATE TABLE IF NOT EXISTS project_delivery_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        candidate_id TEXT,
        project_ns TEXT NOT NULL,
        source_ns TEXT NOT NULL,
        run_id TEXT,
        batch_id TEXT,
        content_sha256 TEXT NOT NULL,
        loaded_artifacts_json TEXT NOT NULL,
        verdict TEXT NOT NULL,
        method TEXT NOT NULL,
        forwarded_by_json TEXT NOT NULL,
        import_count INTEGER NOT NULL DEFAULT 1,
        worktree_reuse_permitted INTEGER NOT NULL DEFAULT 0,
        scope_note TEXT NOT NULL,
        conflict_flag INTEGER NOT NULL DEFAULT 0,
        conflict_detail TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_delivery_runs_ws ON project_delivery_runs(workspace_id, id);
    `);

    // Idempotent column migrations for P1 databases & backups.
    const cols = this.db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'reauth_required')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN reauth_required INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.some((c) => c.name === 'workspace_kind')) {
      this.db.exec("ALTER TABLE workspaces ADD COLUMN workspace_kind TEXT NOT NULL DEFAULT 'synthetic_p1'");
    }
    if (!cols.some((c) => c.name === 'source_class')) {
      this.db.exec("ALTER TABLE workspaces ADD COLUMN source_class TEXT NOT NULL DEFAULT 'synthetic_sample'");
    }
    if (!cols.some((c) => c.name === 'project_profile')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN project_profile TEXT');
    }
    if (!cols.some((c) => c.name === 'project_scope_json')) {
      this.db.exec('ALTER TABLE workspaces ADD COLUMN project_scope_json TEXT');
    }

    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run('schema_version', String(SCHEMA_VERSION));
    this.db
      .prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)')
      .run('evaluator_version', EVALUATOR_VERSION);
    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run('project_evaluator_version', PROJECT_EVALUATOR_VERSION);
    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run('worktree_evaluator_version', WORKTREE_EVALUATOR_VERSION);
  }

  getSqliteInfo(): { sqliteVersion: string; journalMode: string } {
    const vRow = this.db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    const jRow = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    return { sqliteVersion: vRow.v, journalMode: jRow.journal_mode };
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error if transaction already closed
      }
      throw err;
    }
  }

  private mapWorkspace(row: Record<string, unknown>): WorkspaceRecord {
    const kind = (row.workspace_kind ? String(row.workspace_kind) : 'synthetic_p1') as WorkspaceKind;
    const sourceClass = (
      row.source_class
        ? String(row.source_class)
        : kind === 'project_p2'
          ? 'real_project'
          : 'synthetic_sample'
    ) as SourceClass;
    return {
      workspaceId: String(row.workspace_id),
      workspaceKind: kind,
      sourceClass,
      projectProfile: row.project_profile ? (String(row.project_profile) as ProjectProfile) : null,
      projectScope: parseNullableJson<ProjectScopeConfig>(row.project_scope_json),
      label: String(row.label),
      rootPath: String(row.root_path),
      realRootPath: String(row.real_root_path),
      authGeneration: Number(row.auth_generation),
      scopeVersion: String(row.scope_version),
      paused: Number(row.paused) === 1,
      revoked: Number(row.revoked) === 1,
      reauthRequired: Number(row.reauth_required ?? 0) === 1,
      retainSanitized: Number(row.retain_sanitized) === 1,
      notificationsEnabled: row.notifications_enabled === undefined ? true : Number(row.notifications_enabled) === 1,
      pollIntervalMs:
        row.poll_interval_ms !== null && row.poll_interval_ms !== undefined
          ? Number(row.poll_interval_ms)
          : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastSignalAt: row.last_signal_at ? String(row.last_signal_at) : null,
      lastSuccessCheckAt: row.last_success_check_at ? String(row.last_success_check_at) : null,
      lastReviewAt: row.last_review_at ? String(row.last_review_at) : null,
      lastCheckState: String(row.last_check_state) as WorkspaceRecord['lastCheckState'],
      lastCheckReason: row.last_check_reason ? String(row.last_check_reason) : null,
      lastWorktree: parseNullableJson<WorktreeIdentity>(row.last_worktree_json),
    };
  }

  private mapProjectSnapshot(row: Record<string, unknown>): ProjectSnapshot {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      authGeneration: Number(row.auth_generation),
      fingerprint: String(row.fingerprint),
      via: String(row.via) as CheckVia,
      evaluatorVersion: String(row.evaluator_version),
      createdAt: String(row.created_at),
      worktree: parseJson<WorktreeIdentity>(row.worktree_json),
      overview: parseJson<ProjectOverview>(row.overview_json),
      sourceDigests: parseJson<Record<string, string | null>>(row.source_digests_json),
      sanitizedOnly: Number(row.sanitized_only ?? 0) === 1,
    };
  }

  private mapProjectConfirmation(row: Record<string, unknown>): ProjectConfirmationRecord {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      fieldKey: String(row.field_key),
      targetLabel: String(row.target_label),
      choice: String(row.choice) as ProjectConfirmationChoice,
      note: String(row.note),
      boundDigests: parseJson<Record<string, string | null>>(row.bound_digests_json),
      boundSnapshotId: Number(row.bound_snapshot_id),
      validity: String(row.validity) as ProjectConfirmationRecord['validity'],
      invalidatedReason: row.invalidated_reason ? String(row.invalidated_reason) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      supersededBy:
        row.superseded_by !== null && row.superseded_by !== undefined
          ? Number(row.superseded_by)
          : null,
    };
  }

  private mapReview(row: Record<string, unknown>): ReviewSnapshot {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      authGeneration: Number(row.auth_generation),
      fingerprint: String(row.fingerprint),
      target: String(row.target),
      via: String(row.via) as CheckVia,
      evaluatorVersion: String(row.evaluator_version),
      createdAt: String(row.created_at),
      worktree: parseJson<WorktreeIdentity>(row.worktree_json),
      frame: parseJson(row.frame_json),
      result: parseJson(row.result_json),
      sourceDigests: parseJson(row.source_digests_json),
      sanitizedOnly: Number(row.sanitized_only) === 1,
    };
  }

  private mapCheck(row: Record<string, unknown>): CollectionCheck {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      authGeneration: Number(row.auth_generation),
      via: String(row.via) as CheckVia,
      state: String(row.state) as CollectionCheck['state'],
      reason: row.reason ? String(row.reason) : null,
      checkedAt: String(row.checked_at),
      lastReviewId: row.last_review_id !== null && row.last_review_id !== undefined
        ? Number(row.last_review_id)
        : null,
      worktree: parseNullableJson<WorktreeIdentity>(row.worktree_json),
      sourceFingerprint: row.source_fingerprint ? String(row.source_fingerprint) : null,
    };
  }

  private mapDecision(row: Record<string, unknown>): DecisionRecord {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      reviewId: Number(row.review_id),
      fingerprint: String(row.fingerprint),
      authGeneration: Number(row.auth_generation),
      worktreeHead: row.worktree_head ? String(row.worktree_head) : null,
      worktreeBranch: row.worktree_branch ? String(row.worktree_branch) : null,
      decisionVersion: Number(row.decision_version),
      kind: String(row.kind) as DecisionKind,
      owner: String(row.owner),
      scopeNote: String(row.scope_note),
      rationale: String(row.rationale),
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      opposedRefs: parseJson<string[]>(row.opposed_refs_json),
      createdAt: String(row.created_at),
      status: String(row.status) as DecisionRecord['status'],
      supersededBy:
        row.superseded_by !== null && row.superseded_by !== undefined
          ? Number(row.superseded_by)
          : null,
    };
  }

  private mapDraft(row: Record<string, unknown>): DecisionDraft {
    return {
      workspaceId: String(row.workspace_id),
      reviewId: Number(row.review_id),
      fingerprint: String(row.fingerprint),
      authGeneration: Number(row.auth_generation),
      worktreeHead: row.worktree_head ? String(row.worktree_head) : null,
      worktreeBranch: row.worktree_branch ? String(row.worktree_branch) : null,
      worktreeStatusDigest: row.worktree_status_digest ? String(row.worktree_status_digest) : null,
      decisionVersion: Number(row.decision_version),
      kind: String(row.kind) as DecisionKind,
      owner: String(row.owner),
      scopeNote: String(row.scope_note),
      rationale: String(row.rationale),
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      updatedAt: String(row.updated_at),
      staleReason: row.stale_reason ? String(row.stale_reason) : null,
    };
  }

  authorizeWorkspace(
    inputRootPath: string,
    label?: string,
    options?: { notificationsEnabled?: boolean; pollIntervalMs?: number },
  ): WorkspaceRecord {
    const { rootPath, realRootPath } = validateAuthorizedRoot(inputRootPath);
    const derivedLabel =
      label?.trim() ||
      rootPath
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .at(-1) ||
      'workspace';

    return this.withImmediateTx(() => {
      const existing = this.db
        .prepare("SELECT * FROM workspaces WHERE real_root_path = ? AND workspace_kind = 'synthetic_p1' AND revoked = 0")
        .get(realRootPath) as Record<string, unknown> | undefined;
      if (existing) {
        return this.mapWorkspace(existing);
      }

      const now = nowIso();
      const workspaceId = 'ws-' + randomUUID().slice(0, 8);
      const notif = options?.notificationsEnabled === false ? 0 : 1;
      const pollMs = typeof options?.pollIntervalMs === 'number' ? options.pollIntervalMs : null;
      this.db
        .prepare(
          `INSERT INTO workspaces(
            workspace_id, workspace_kind, source_class, project_profile, project_scope_json,
            label, root_path, real_root_path, auth_generation,
            scope_version, paused, revoked, retain_sanitized, notifications_enabled, poll_interval_ms,
            created_at, updated_at, last_check_state
          ) VALUES (?, 'synthetic_p1', 'synthetic_sample', NULL, NULL, ?, ?, ?, 1, ?, 0, 0, 0, ?, ?, ?, ?, 'idle')`,
        )
        .run(workspaceId, derivedLabel, rootPath, realRootPath, SCOPE_VERSION, notif, pollMs, now, now);

      this.db
        .prepare(
          `INSERT INTO current_head(workspace_id, last_review_id, last_check_id, last_decision_id, updated_at)
           VALUES (?, NULL, NULL, NULL, ?)`,
        )
        .run(workspaceId, now);

      const created = this.db
        .prepare('SELECT * FROM workspaces WHERE workspace_id = ?')
        .get(workspaceId) as Record<string, unknown>;
      return this.mapWorkspace(created);
    });
  }

  authorizeProjectWorkspace(input: {
    rootPath: string;
    label?: string;
    sourceClass: SourceClass;
    profile: ProjectProfile;
    allowedPaths: string[];
    manualMappings?: ProjectScopeConfig['manualMappings'];
    permissions: {
      allowRetainHistory: boolean;
      allowGit: boolean;
    };
    notificationsEnabled?: boolean;
    pollIntervalMs?: number;
  }): WorkspaceRecord {
    const { rootPath, realRootPath } = validateAuthorizedRoot(input.rootPath);
    const allowedPaths = validateProjectAllowedPaths(input.allowedPaths);
    const manualMappings = sanitizeManualMappings(input.manualMappings, allowedPaths);
    const dirHint =
      rootPath
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .at(-1) || 'project';
    const derivedLabel = input.label?.trim() || dirHint;
    const scopeConfig: ProjectScopeConfig = {
      profile: input.profile,
      allowedPaths,
      manualMappings,
      permissions: {
        allowRead: true,
        allowRetainHistory: Boolean(input.permissions.allowRetainHistory),
        allowGit: Boolean(input.permissions.allowGit),
        allowNetwork: false,
        allowOutbound: false,
      },
      directoryHint: dirHint,
    };

    return this.withImmediateTx(() => {
      const existing = this.db
        .prepare("SELECT * FROM workspaces WHERE real_root_path = ? AND workspace_kind = 'project_p2' AND revoked = 0")
        .get(realRootPath) as Record<string, unknown> | undefined;
      if (existing) {
        return this.mapWorkspace(existing);
      }

      const now = nowIso();
      const workspaceId = 'ws-' + randomUUID().slice(0, 8);
      const notif = input.notificationsEnabled === false ? 0 : 1;
      const pollMs = typeof input.pollIntervalMs === 'number' ? input.pollIntervalMs : null;

      this.db
        .prepare(
          `INSERT INTO workspaces(
            workspace_id, workspace_kind, source_class, project_profile, project_scope_json,
            label, root_path, real_root_path, auth_generation,
            scope_version, paused, revoked, reauth_required, retain_sanitized, notifications_enabled, poll_interval_ms,
            created_at, updated_at, last_check_state
          ) VALUES (?, 'project_p2', ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, 0, 0, ?, ?, ?, ?, 'idle')`,
        )
        .run(
          workspaceId,
          input.sourceClass,
          input.profile,
          JSON.stringify(scopeConfig),
          derivedLabel,
          rootPath,
          realRootPath,
          PROJECT_SCOPE_VERSION,
          notif,
          pollMs,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO current_head(workspace_id, last_review_id, last_check_id, last_decision_id, updated_at)
           VALUES (?, NULL, NULL, NULL, ?)`,
        )
        .run(workspaceId, now);

      return this.getWorkspace(workspaceId)!;
    });
  }

  updateProjectScope(
    workspaceId: string,
    update: {
      profile?: ProjectProfile;
      sourceClass?: SourceClass;
      allowedPaths?: string[];
      manualMappings?: ProjectScopeConfig['manualMappings'];
      permissions?: { allowRetainHistory?: boolean; allowGit?: boolean };
    },
  ): WorkspaceRecord {
    let purgedBlobs = false;
    const updated = this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.workspaceKind !== 'project_p2' || !ws.projectScope) throw new Error('not_project_workspace');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const nextProfile = update.profile ?? ws.projectScope.profile;
      const nextSourceClass = update.sourceClass ?? ws.sourceClass;
      const nextAllowed =
        update.allowedPaths !== undefined
          ? validateProjectAllowedPaths(update.allowedPaths)
          : ws.projectScope.allowedPaths;
      const nextMappings =
        update.manualMappings !== undefined
          ? sanitizeManualMappings(update.manualMappings, nextAllowed)
          : sanitizeManualMappings(ws.projectScope.manualMappings, nextAllowed);

      const nextScope: ProjectScopeConfig = {
        profile: nextProfile,
        allowedPaths: nextAllowed,
        manualMappings: nextMappings,
        permissions: {
          allowRead: true,
          allowRetainHistory:
            update.permissions?.allowRetainHistory ?? ws.projectScope.permissions.allowRetainHistory,
          allowGit: update.permissions?.allowGit ?? ws.projectScope.permissions.allowGit,
          allowNetwork: false,
          allowOutbound: false,
        },
        directoryHint: ws.projectScope.directoryHint,
      };

      const now = nowIso();
      const nextGen = ws.authGeneration + 1;
      this.db
        .prepare(
          `UPDATE workspaces
           SET source_class = ?, project_profile = ?, project_scope_json = ?,
               auth_generation = ?, updated_at = ?
           WHERE workspace_id = ?`,
        )
        .run(nextSourceClass, nextProfile, JSON.stringify(nextScope), nextGen, now, workspaceId);

      // Fix L-2: If user revoked history-text retention, immediately purge previously stored snapshot text blobs.
      if (ws.projectScope.permissions.allowRetainHistory && !nextScope.permissions.allowRetainHistory) {
        this.db.prepare('DELETE FROM project_snapshot_blobs WHERE workspace_id = ?').run(workspaceId);
        purgedBlobs = true;
      }

      return this.getWorkspace(workspaceId)!;
    });

    if (purgedBlobs) {
      try {
        this.db.exec('VACUUM');
      } catch {
        // ignore
      }
    }
    return updated;
  }

  updateWatchPolicy(
    workspaceId: string,
    policy: { notificationsEnabled?: boolean; pollIntervalMs?: number },
  ): WorkspaceRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      const nextNotif =
        policy.notificationsEnabled !== undefined ? (policy.notificationsEnabled ? 1 : 0) : ws.notificationsEnabled ? 1 : 0;
      const nextPoll =
        policy.pollIntervalMs !== undefined ? policy.pollIntervalMs : ws.pollIntervalMs;
      this.db
        .prepare(
          'UPDATE workspaces SET notifications_enabled = ?, poll_interval_ms = ?, updated_at = ? WHERE workspace_id = ?',
        )
        .run(nextNotif, nextPoll, nowIso(), workspaceId);
      return this.getWorkspace(workspaceId)!;
    });
  }

  getWorkspace(workspaceId: string): WorkspaceRecord | null {
    const row = this.db
      .prepare('SELECT * FROM workspaces WHERE workspace_id = ?')
      .get(workspaceId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkspace(row) : null;
  }

  listWorkspaces(): WorkspaceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM workspaces ORDER BY created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapWorkspace(r));
  }

  setPaused(workspaceId: string, paused: boolean): WorkspaceRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (!paused && ws.reauthRequired) throw new Error('reauth_required');
      const now = nowIso();
      this.db
        .prepare(
          `UPDATE workspaces
           SET paused = ?, updated_at = ?,
               last_check_state = CASE WHEN ? = 1 THEN 'paused' ELSE last_check_state END
           WHERE workspace_id = ?`,
        )
        .run(paused ? 1 : 0, now, paused ? 1 : 0, workspaceId);
      return this.getWorkspace(workspaceId)!;
    });
  }

  /**
   * Explicitly re-grants directory access for a restored (non-revoked) workspace.
   * Revoked workspaces can NEVER be resumed via this method.
   */
  reauthorizeWorkspace(workspaceId: string, inputRootPath: string): WorkspaceRecord {
    const { rootPath, realRootPath } = validateAuthorizedRoot(inputRootPath);
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      const now = nowIso();
      const nextGen = ws.authGeneration + 1;
      this.db
        .prepare(
          `UPDATE workspaces
           SET root_path = ?, real_root_path = ?, auth_generation = ?,
               paused = 0, reauth_required = 0, updated_at = ?,
               last_check_state = 'idle', last_check_reason = NULL
           WHERE workspace_id = ?`,
        )
        .run(rootPath, realRootPath, nextGen, now, workspaceId);
      return this.getWorkspace(workspaceId)!;
    });
  }

  private scrubWorkspaceAsRevokedTx(
    ws: WorkspaceRecord,
    retainSanitized: boolean,
    nextGen: number,
    reason: string,
    now: string,
  ): void {
    // Fix H-1: Scrub label & project_scope_json on BOTH full wipe and sanitized retain so directory basenames never leak!
    const scrubbedLabel = retainSanitized ? `[revoked:${ws.workspaceId}]` : '[revoked]';
    this.db
      .prepare(
        `UPDATE workspaces
         SET auth_generation = ?, paused = 1, revoked = 1, reauth_required = 0, retain_sanitized = ?,
             label = ?, root_path = '[revoked]', real_root_path = ?, project_scope_json = NULL,
             updated_at = ?, last_check_state = 'revoked', last_check_reason = ?,
             last_worktree_json = NULL
         WHERE workspace_id = ?`,
      )
      .run(
        nextGen,
        retainSanitized ? 1 : 0,
        scrubbedLabel,
        `[revoked:${ws.workspaceId}]`,
        now,
        reason,
        ws.workspaceId,
      );

    // Always purge local evidence caches, raw run copies, source revisions, drafts, P2 raw snapshot blobs, and P2.1-B worktree configs/paths.
    this.db.prepare('DELETE FROM decision_drafts WHERE workspace_id = ?').run(ws.workspaceId);
    this.db.prepare('DELETE FROM run_variants WHERE workspace_id = ?').run(ws.workspaceId);
    this.db.prepare('DELETE FROM source_revisions WHERE workspace_id = ?').run(ws.workspaceId);
    this.db.prepare('DELETE FROM project_snapshot_blobs WHERE workspace_id = ?').run(ws.workspaceId);
    this.db.prepare('DELETE FROM project_worktree_configs WHERE workspace_id = ?').run(ws.workspaceId);

    if (!retainSanitized) {
      this.db.prepare('DELETE FROM reviews WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM project_snapshots WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM project_confirmations WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM project_worktree_snapshots WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM project_tasks WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM project_task_bindings WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM project_candidates WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM project_delivery_runs WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM collection_checks WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM decisions WHERE workspace_id = ?').run(ws.workspaceId);
      this.db.prepare('DELETE FROM current_head WHERE workspace_id = ?').run(ws.workspaceId);
    } else {
      const reviewRows = this.db
        .prepare('SELECT id, worktree_json, frame_json FROM reviews WHERE workspace_id = ?')
        .all(ws.workspaceId) as { id: number; worktree_json: string; frame_json: string }[];
      const upd = this.db.prepare(
        'UPDATE reviews SET worktree_json = ?, frame_json = ?, sanitized_only = 1 WHERE id = ?',
      );
      for (const row of reviewRows) {
        const wt = parseJson<WorktreeIdentity>(row.worktree_json);
        wt.worktreeRoot = null;
        wt.gitDir = null;
        wt.error = null;
        const frame = parseJson<{ target: string; key: string }>(row.frame_json);
        const sanitizedFrame = { target: frame.target, key: frame.key, runs: [] };
        upd.run(JSON.stringify(wt), JSON.stringify(sanitizedFrame), row.id);
      }

      // Whitelist-reconstruct sanitized P2 project snapshots so zero paths, excerpts, titles, or labels leak!
      const p2Rows = this.db
        .prepare('SELECT id, worktree_json, overview_json FROM project_snapshots WHERE workspace_id = ?')
        .all(ws.workspaceId) as { id: number; worktree_json: string; overview_json: string }[];
      const updP2 = this.db.prepare(
        'UPDATE project_snapshots SET worktree_json = ?, overview_json = ?, sanitized_only = 1 WHERE id = ?',
      );
      for (const row of p2Rows) {
        const wt = parseJson<WorktreeIdentity>(row.worktree_json);
        wt.worktreeRoot = null;
        wt.gitDir = null;
        wt.branch = null;
        wt.error = null;
        const ov = parseJson<ProjectOverview>(row.overview_json);
        const scrubCitation = <
          T extends {
            relativePath: string | null;
            locator: string;
            excerpt: string;
            derivationReason: string | null;
          },
        >(
          c: T,
        ): T => ({
          ...c,
          relativePath: c.relativePath ? '[sanitized]' : null,
          locator: '[sanitized]',
          excerpt: '[sanitized after revocation]',
          derivationReason: c.derivationReason ? '[sanitized]' : null,
        });
        const scrubCitations = <
          T extends {
            relativePath: string | null;
            locator: string;
            excerpt: string;
            derivationReason: string | null;
          },
        >(
          cits: T[],
        ): T[] => cits.map(scrubCitation);

        const sanitizedOv: ProjectOverview = {
          profile: ov.profile,
          sourceClass: ov.sourceClass,
          projectName: scrubbedLabel,
          checkedAt: ov.checkedAt,
          versionContext: {
            samplingMode: ov.versionContext.samplingMode,
            gitAuthorized: false,
            localHead: ov.versionContext.localHead,
            branch: null,
            detached: ov.versionContext.detached,
            branchScopeLabel: '[sanitized]',
            worktreeDirty: ov.versionContext.worktreeDirty,
            worktreeStatusDigest: ov.versionContext.worktreeStatusDigest,
            trackingRef: null,
            remoteSyncStatus: 'not_checked_offline',
            remoteSyncNote: '[sanitized after revocation]',
            identities: ov.versionContext.identities.map((id) => ({
              role: id.role,
              label: '[sanitized]',
              value: id.value,
              origin: id.origin,
              note: '[sanitized]',
              citation: id.citation ? scrubCitation(id.citation) : null,
            })),
            files: ov.versionContext.files.map((f) => ({
              relativePath: '[sanitized]',
              exists: f.exists,
              readable: f.readable,
              sha256: f.sha256,
              sizeBytes: f.sizeBytes,
              errorCode: f.errorCode,
              errorMessage: f.errorMessage ? '[sanitized]' : null,
            })),
          },
          stage: {
            stageId: ov.stage.stageId,
            title: '[sanitized]',
            projectWording: '[sanitized]',
            status: ov.stage.status,
            origin: ov.stage.origin,
            summary: '[sanitized after revocation]',
            stages: ov.stage.stages.map((s) => ({
              stageId: s.stageId,
              prerequisite: s.prerequisite,
              projectWording: '[sanitized]',
              status: s.status,
              releaseRecordRef: null,
              releaseCommit: s.releaseCommit,
              citation: scrubCitation(s.citation),
            })),
            citations: scrubCitations(ov.stage.citations),
          },
          currentTasks: ov.currentTasks.map((t) => ({
            id: t.id,
            title: '[sanitized]',
            projectWording: '[sanitized]',
            status: t.status,
            origin: t.origin,
            ownerRole: null,
            detail: '[sanitized after revocation]',
            citations: scrubCitations(t.citations),
          })),
          noActiveTaskReason: ov.noActiveTaskReason ? '[sanitized]' : null,
          nextOwnerRole: {
            value: null,
            display: '[sanitized]',
            origin: ov.nextOwnerRole.origin,
            citations: scrubCitations(ov.nextOwnerRole.citations),
          },
          nextSteps: ov.nextSteps.map((n) => ({
            id: n.id,
            kind: n.kind,
            title: '[sanitized]',
            minimumAction: '[sanitized after revocation]',
            responsibleRole: null,
            preconditions: [],
            origin: n.origin,
            status: n.status,
            citations: scrubCitations(n.citations),
          })),
          stopPoints: ov.stopPoints.map((sp) => ({
            id: sp.id,
            text: '[sanitized after revocation]',
            scope: '[sanitized]',
            origin: sp.origin,
            citations: scrubCitations(sp.citations),
          })),
          gaps: ov.gaps.map((g) => ({
            id: g.id,
            kind: g.kind,
            severity: g.severity,
            title: '[sanitized]',
            reason: '[sanitized after revocation]',
            origin: g.origin,
            citations: scrubCitations(g.citations),
          })),
          localObservations: ov.localObservations.map((o) => ({
            id: o.id,
            title: '[sanitized]',
            status: o.status,
            detail: '[sanitized after revocation]',
            citations: scrubCitations(o.citations),
          })),
          confirmationPrompts: [],
          hasBlockingConflict: ov.hasBlockingConflict,
          promotionBlockedReason: ov.promotionBlockedReason ? '[sanitized after revocation]' : null,
        };
        updP2.run(JSON.stringify(wt), JSON.stringify(sanitizedOv), row.id);
      }

      this.db
        .prepare("UPDATE project_confirmations SET target_label = '[sanitized]', note = '[sanitized]' WHERE workspace_id = ?")
        .run(ws.workspaceId);

      // Whitelist-reconstruct sanitized P2.1-B worktree snapshots so ZERO labels, aliases, owners, scopes, namespaces, or forwarders leak!
      const wtSnapRows = this.db
        .prepare('SELECT id, overview_json FROM project_worktree_snapshots WHERE workspace_id = ?')
        .all(ws.workspaceId) as { id: number; overview_json: string }[];
      const updWtSnap = this.db.prepare(
        'UPDATE project_worktree_snapshots SET overview_json = ?, sanitized_only = 1 WHERE id = ?',
      );
      for (const row of wtSnapRows) {
        const ov = parseJson<ProjectWorktreeOverview>(row.overview_json);
        const sanitizedWtOv: ProjectWorktreeOverview = {
          sampledAt: ov.sampledAt,
          evaluatorVersion: ov.evaluatorVersion,
          repoInstanceId: null,
          workflowMode: ov.workflowMode,
          workflowReason: '[sanitized after revocation]',
          mainlineRef: '[sanitized]',
          mainlineOid: ov.mainlineOid,
          viewingWorktreeKey: 'primary',
          formalBasisWorktreeKey: 'primary',
          primarySummary: {
            viewingLocationLabel: '[sanitized]',
            formalWriterLabel: '[sanitized]',
            formalWriterWorktreeKey: null,
            formalWriterConflict: ov.primarySummary.formalWriterConflict ? '[sanitized conflict]' : null,
            recommendedVerifyCodeOid: null,
            recommendedVerifyPackage: {
              packageType: ov.primarySummary.recommendedVerifyPackage.packageType,
              worktreeKey: null,
              worktreeAlias: '[sanitized]',
              label: '[sanitized]',
              basis: '[sanitized after revocation]',
              unverifiedGaps: [],
            },
            uncommittedWithoutBackupCount: ov.primarySummary.uncommittedWithoutBackupCount,
            uncommittedSummary: '[sanitized]',
            relativeToMainlineSummary: '[sanitized]',
            latestDeliverySummary: '[sanitized]',
            minimalGaps: ov.primarySummary.minimalGaps.map(() => '[sanitized gap]'),
            nextUserDecisions: [],
          },
          worktrees: [],
          uncheckedOutBranches: [],
          statusAxes: {
            versionComparison: {
              status: ov.statusAxes.versionComparison.status,
              detail: '[sanitized after revocation]',
              epistemic: ov.statusAxes.versionComparison.epistemic,
            },
            ownerDecision: {
              status: ov.statusAxes.ownerDecision.status,
              detail: '[sanitized after revocation]',
              epistemic: ov.statusAxes.ownerDecision.epistemic,
            },
            mainlineInclusion: {
              status: ov.statusAxes.mainlineInclusion.status,
              detail: '[sanitized after revocation]',
              epistemic: ov.statusAxes.mainlineInclusion.epistemic,
            },
            remoteVerification: {
              status: ov.statusAxes.remoteVerification.status,
              detail: '[sanitized after revocation]',
              receiptId: null,
              epistemic: ov.statusAxes.remoteVerification.epistemic,
            },
            releaseStatus: {
              status: ov.statusAxes.releaseStatus.status,
              detail: '[sanitized after revocation]',
              epistemic: ov.statusAxes.releaseStatus.epistemic,
            },
            recoverableBackup: {
              status: ov.statusAxes.recoverableBackup.status,
              detail: '[sanitized after revocation]',
              epistemic: ov.statusAxes.recoverableBackup.epistemic,
            },
          },
          deliveredVsNow: null,
          deliveries: [],
          deliveryByPackageType: { release: [], testBuild: [], other: [] },
          runsSummary: {
            uniqueRunCount: ov.runsSummary.uniqueRunCount,
            totalForwardCount: ov.runsSummary.totalForwardCount,
            conflictCount: ov.runsSummary.conflictCount,
            missingIdentityCount: ov.runsSummary.missingIdentityCount,
            unpermittedCrossTreeCount: ov.runsSummary.unpermittedCrossTreeCount,
            runs: [],
          },
          tasks: [],
          bindings: [],
          candidates: [],
          relations: [],
          cluesOnly: [],
          gaps: ov.gaps.map((g) => ({
            id: g.id,
            severity: g.severity,
            title: '[sanitized]',
            reason: '[sanitized after revocation]',
            epistemic: g.epistemic,
            minimalAction: '[sanitized]',
          })),
          handoffLocator: {
            projectLabel: scrubbedLabel,
            taskKey: null,
            roundLabel: null,
            candidateLabel: null,
            revisionLabel: null,
            fullCommitOid: null,
            worktreeAlias: null,
            packageType: 'none',
            verifiedDigests: [],
            gaps: [],
            previewText: '[sanitized after revocation]',
          },
          history: { authorized: false, limit: 0, truncated: false, shallow: false, commits: [] },
          permissionsSnapshot: {
            allowGit: false,
            allowWorktreeRegistry: false,
            allowWorktreeHistory: false,
            allowDeliveryFiles: false,
            authorizedWorktreeCount: 0,
          },
        };
        updWtSnap.run(JSON.stringify(sanitizedWtOv), row.id);
      }
      this.db
        .prepare("UPDATE project_tasks SET project_task_key = '[sanitized]', title = '[sanitized]', delivery_goal = '[sanitized]', formal_writer_worktree_key = NULL, formal_writer_tool = NULL, stop_points_json = '[]' WHERE workspace_id = ?")
        .run(ws.workspaceId);
      this.db
        .prepare("UPDATE project_task_bindings SET worktree_key = NULL, branch_name = NULL, handoff_path = NULL, note = '[sanitized]' WHERE workspace_id = ?")
        .run(ws.workspaceId);
      this.db
        .prepare("UPDATE project_candidates SET candidate_label = '[sanitized]', revision_label = '[sanitized]', working_copy_scope = '[sanitized]', artifacts_json = '[]', build_inputs_json = NULL, owner_decision_json = NULL WHERE workspace_id = ?")
        .run(ws.workspaceId);
      this.db
        .prepare("UPDATE project_delivery_runs SET project_ns = '[sanitized]', source_ns = '[sanitized]', forwarded_by_json = '[]', scope_note = '[sanitized]', conflict_detail = CASE WHEN conflict_detail IS NOT NULL THEN '[sanitized]' ELSE NULL END WHERE workspace_id = ?")
        .run(ws.workspaceId);

      this.db
        .prepare(
          `UPDATE collection_checks
           SET worktree_json = NULL,
               reason = CASE WHEN reason IS NOT NULL THEN 'sanitized_after_revocation' ELSE NULL END
           WHERE workspace_id = ?`,
        )
        .run(ws.workspaceId);
    }
  }

  private invalidateVerifiedBackupMetaTx(): void {
    this.db
      .prepare(
        `DELETE FROM meta WHERE key IN (
          'last_verified_backup_at',
          'last_verified_backup_path',
          'last_verified_backup_manifest',
          'last_verified_backup_sha256'
        )`,
      )
      .run();
  }

  revokeWorkspace(workspaceId: string, retainSanitized = false): WorkspaceRecord {
    let ledgerEntry: RevocationLedgerEntry | null = null;
    const record = this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      const now = nowIso();
      const nextGen = ws.authGeneration + 1;
      ledgerEntry = {
        workspaceId: ws.workspaceId,
        realRootPathSha256: hashNormalizedRootPath(ws.realRootPath),
        revokedAt: now,
        retainSanitized,
        minAuthGeneration: nextGen,
      };

      this.scrubWorkspaceAsRevokedTx(ws, retainSanitized, nextGen, 'revoked_by_user', now);
      // Pre-revocation backups still contain revoked paths/evidence and must NOT satisfy backup_required.
      this.invalidateVerifiedBackupMetaTx();

      return this.getWorkspace(workspaceId)!;
    });

    if (ledgerEntry) {
      recordRevocationInLedger(this.dbPath, ledgerEntry);
    }

    // Physically compact and zero freed SQLite pages so revoked local paths cannot linger on disk.
    try {
      this.db.exec('VACUUM');
    } catch {
      // ignore if VACUUM transiently fails; secure_delete already zeroed deleted rows
    }
    return record;
  }

  /**
   * Post-restore authorization enforcement (Candidate #3 STOP-SHIP fix):
   * 1. Any workspace revoked previously (tracked in durable revocations.json outside SQLite)
   *    stays permanently revoked & scrubbed — restoring an older backup NEVER resurrects it.
   * 2. Every non-revoked restored workspace is disarmed (`paused = 1, reauth_required = 1`,
   *    bumped `auth_generation`) so historical records are inspectable offline WITHOUT
   *    automatically re-granting directory watching or live filesystem access.
   */
  enforcePostRestoreAuthorizationPolicy(backupCreatedAt: string): {
    revokedEnforcedCount: number;
    disarmedWorkspaceCount: number;
  } {
    const ledger = readRevocationLedger(this.dbPath);
    let revokedEnforcedCount = 0;
    let disarmedWorkspaceCount = 0;

    this.withImmediateTx(() => {
      const now = nowIso();
      // Clamp backupCreatedAt to `now` so a crafted future manifest timestamp cannot bypass path-matched revocations.
      const effectiveBackupTime =
        backupCreatedAt && backupCreatedAt <= now ? backupCreatedAt : now;
      const workspaces = this.listWorkspaces();
      for (const ws of workspaces) {
        const rootHash = hashNormalizedRootPath(ws.realRootPath);
        const byId = ledger.entries.find((e) => e.workspaceId === ws.workspaceId);
        const byPath = rootHash
          ? ledger.entries.find(
              (e) =>
                e.realRootPathSha256 === rootHash &&
                (ws.createdAt > now || e.revokedAt >= ws.createdAt || e.revokedAt >= effectiveBackupTime),
            )
          : undefined;
        const matched = byId ?? byPath;

        if (ws.revoked || matched) {
          const retainSanitized = matched
            ? ws.revoked
              ? ws.retainSanitized && matched.retainSanitized
              : matched.retainSanitized
            : ws.retainSanitized;
          const nextGen =
            Math.max(ws.authGeneration, matched?.minAuthGeneration ?? ws.authGeneration) + 1;
          const preservedRevokedAt = matched?.revokedAt ?? ws.updatedAt;
          this.scrubWorkspaceAsRevokedTx(
            ws,
            retainSanitized,
            nextGen,
            'revoked_preserved_across_restore',
            preservedRevokedAt,
          );
          revokedEnforcedCount += 1;
        } else {
          // Never-revoked workspace: preserve historical snapshots/decisions read-only,
          // disarm directory access until explicit user re-authorization.
          const nextGen = ws.authGeneration + 1;
          this.db
            .prepare(
              `UPDATE workspaces
               SET auth_generation = ?, paused = 1, reauth_required = 1,
                   updated_at = ?, last_check_state = 'reauth_required',
                   last_check_reason = 'restored_from_backup_reauth_required'
               WHERE workspace_id = ?`,
            )
            .run(nextGen, now, ws.workspaceId);

          // Enforce durable sibling-worktree revocations first, and disarm all surviving siblings!
          const wtCfgRow = this.db
            .prepare('SELECT config_json FROM project_worktree_configs WHERE workspace_id = ?')
            .get(ws.workspaceId) as { config_json: string } | undefined;
          if (wtCfgRow) {
            const cfg = parseJson<ProjectWorktreeConfig>(wtCfgRow.config_json);
            const revokedSibs: AuthorizedWorktreeEntry[] = [];
            const survivingSibs: AuthorizedWorktreeEntry[] = [];
            for (const aw of cfg.authorizedWorktrees ?? []) {
              const sibHash = hashNormalizedRootPath(aw.realRootPath);
              const sibRevoked = ledger.worktreeEntries.find(
                (e) =>
                  e.workspaceId === ws.workspaceId &&
                  (e.worktreeKey === aw.worktreeKey ||
                    (sibHash !== null &&
                      e.realRootPathSha256 === sibHash &&
                      (aw.authorizedAt > now || e.revokedAt >= aw.authorizedAt || e.revokedAt >= effectiveBackupTime))),
              );
              if (sibRevoked) {
                revokedSibs.push(aw);
              } else {
                survivingSibs.push({ ...aw, reauthRequired: true });
              }
            }
            cfg.authorizedWorktrees = survivingSibs;
            cfg.updatedAt = now;
            for (const target of revokedSibs) {
              this.scrubRevokedSiblingTx(ws.workspaceId, cfg, target, now);
              revokedEnforcedCount += 1;
            }
            this.db
              .prepare('UPDATE project_worktree_configs SET config_json = ?, updated_at = ? WHERE workspace_id = ?')
              .run(JSON.stringify(cfg), now, ws.workspaceId);
          }

          disarmedWorkspaceCount += 1;
        }
      }

      if (revokedEnforcedCount > 0) {
        this.invalidateVerifiedBackupMetaTx();
      }
    });

    if (revokedEnforcedCount > 0) {
      try {
        this.db.exec('VACUUM');
      } catch {
        // ignore
      }
    }
    this.rebuildCurrentHead();
    return { revokedEnforcedCount, disarmedWorkspaceCount };
  }

  recordSignal(workspaceId: string, expectedAuthGeneration: number): boolean {
    return this.withImmediateTx(() => {
      const now = nowIso();
      const info = this.db
        .prepare(
          `UPDATE workspaces
           SET last_signal_at = ?, updated_at = ?
           WHERE workspace_id = ? AND auth_generation = ? AND revoked = 0 AND paused = 0 AND reauth_required = 0`,
        )
        .run(now, now, workspaceId, expectedAuthGeneration);
      return Number(info.changes) > 0;
    });
  }

  applyReconcileRead(
    workspaceId: string,
    expectedAuthGeneration: number,
    via: CheckVia,
    outcome: { ok: true; batch: ScopedReadBatch } | { ok: false; reason: string },
  ): ReconcileResult {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (
        !ws ||
        ws.revoked ||
        ws.paused ||
        ws.reauthRequired ||
        ws.authGeneration !== expectedAuthGeneration
      ) {
        return {
          workspaceId,
          authGeneration: expectedAuthGeneration,
          via,
          state: 'unknown',
          reason: ws?.reauthRequired ? 'reauth_required' : 'stale_or_revoked_generation',
          added: false,
          discardedStaleGeneration: true,
          check: null,
          lastReview: null,
        };
      }

      const now = nowIso();
      const reviews = this.listReviews(workspaceId);
      let lastReview = reviews.at(-1) ?? null;

      if (!outcome.ok) {
        const checkInsert = this.db
          .prepare(
            `INSERT INTO collection_checks(
              workspace_id, auth_generation, via, state, reason, checked_at, last_review_id, worktree_json, source_fingerprint
            ) VALUES (?, ?, ?, 'unknown', ?, ?, ?, NULL, NULL)`,
          )
          .run(workspaceId, expectedAuthGeneration, via, outcome.reason, now, lastReview?.id ?? null);
        const checkId = Number(checkInsert.lastInsertRowid);

        this.db
          .prepare(
            `UPDATE workspaces
             SET last_check_state = 'unknown', last_check_reason = ?, updated_at = ?
             WHERE workspace_id = ?`,
          )
          .run(outcome.reason, now, workspaceId);

        this.upsertCurrentHead(workspaceId, lastReview?.id ?? null, checkId, this.getLatestDecision(workspaceId)?.id ?? null, now);

        const check = this.getCheckById(checkId);
        return {
          workspaceId,
          authGeneration: expectedAuthGeneration,
          via,
          state: 'unknown',
          reason: outcome.reason,
          added: false,
          discardedStaleGeneration: false,
          check,
          lastReview,
        };
      }

      const { batch } = outcome;
      let added = false;
      if (batch.fingerprint !== lastReview?.fingerprint) {
        const priorConflict = reviews.some(
          (r) => r.frame.target === batch.frame.target && r.result.historicalConflict,
        );
        const knownRuns = this.listRunVariants(workspaceId);
        const result = evaluate(batch.frame, knownRuns, priorConflict);

        const upsertRun = this.db.prepare(
          `INSERT INTO run_variants(workspace_id, run_id, body_sha256, body_json, first_seen_at, last_seen_at, import_count)
           VALUES (?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT(workspace_id, run_id, body_sha256) DO UPDATE SET
             last_seen_at = excluded.last_seen_at,
             import_count = import_count + 1`,
        );
        for (const r of merge([], batch.frame.runs)) {
          const bodyJson = canonicalJson(r);
          upsertRun.run(workspaceId, r.id, sha256(bodyJson), bodyJson, now, now);
        }

        this.db
          .prepare(
            `INSERT OR IGNORE INTO source_revisions(
              workspace_id, auth_generation, fingerprint, target_sha256, manifest_sha256, matcher_sha256, worktree_json, first_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            workspaceId,
            expectedAuthGeneration,
            batch.fingerprint,
            batch.sourceDigests.targetSha256,
            batch.sourceDigests.manifestSha256,
            batch.sourceDigests.matcherSha256,
            JSON.stringify(batch.worktree),
            now,
          );

        const revInsert = this.db
          .prepare(
            `INSERT INTO reviews(
              workspace_id, auth_generation, fingerprint, target, via, evaluator_version,
              created_at, worktree_json, frame_json, result_json, source_digests_json, sanitized_only
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .run(
            workspaceId,
            expectedAuthGeneration,
            batch.fingerprint,
            batch.frame.target,
            via,
            EVALUATOR_VERSION,
            now,
            JSON.stringify(batch.worktree),
            JSON.stringify(batch.frame),
            JSON.stringify(result),
            JSON.stringify(batch.sourceDigests),
          );
        const newReviewId = Number(revInsert.lastInsertRowid);
        lastReview = this.getReviewById(workspaceId, newReviewId);
        added = true;

        // Mark any existing decision draft as stale (while preserving it!).
        this.db
          .prepare(
            `UPDATE decision_drafts
             SET stale_reason = 'new_review_detected', updated_at = ?
             WHERE workspace_id = ? AND (review_id != ? OR fingerprint != ?)`,
          )
          .run(now, workspaceId, newReviewId, batch.fingerprint);
      }

      const checkInsert = this.db
        .prepare(
          `INSERT INTO collection_checks(
            workspace_id, auth_generation, via, state, reason, checked_at, last_review_id, worktree_json, source_fingerprint
          ) VALUES (?, ?, ?, 'readable', NULL, ?, ?, ?, ?)`,
        )
        .run(
          workspaceId,
          expectedAuthGeneration,
          via,
          now,
          lastReview?.id ?? null,
          JSON.stringify(batch.worktree),
          batch.fingerprint,
        );
      const checkId = Number(checkInsert.lastInsertRowid);

      this.db
        .prepare(
          `UPDATE workspaces
           SET last_success_check_at = ?,
               last_review_at = CASE WHEN ? = 1 THEN ? ELSE last_review_at END,
               last_check_state = 'readable',
               last_check_reason = NULL,
               last_worktree_json = ?,
               updated_at = ?
           WHERE workspace_id = ?`,
        )
        .run(now, added ? 1 : 0, now, JSON.stringify(batch.worktree), now, workspaceId);

      this.upsertCurrentHead(
        workspaceId,
        lastReview?.id ?? null,
        checkId,
        this.getLatestDecision(workspaceId)?.id ?? null,
        now,
      );

      return {
        workspaceId,
        authGeneration: expectedAuthGeneration,
        via,
        state: 'readable',
        reason: null,
        added,
        discardedStaleGeneration: false,
        check: this.getCheckById(checkId),
        lastReview,
      };
    });
  }

  applyProjectReconcileRead(
    workspaceId: string,
    expectedAuthGeneration: number,
    via: CheckVia,
    outcome: { ok: true; batch: ProjectReadBatch } | { ok: false; reason: string },
  ): ReconcileResult {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (
        !ws ||
        ws.workspaceKind !== 'project_p2' ||
        ws.revoked ||
        ws.paused ||
        ws.reauthRequired ||
        ws.authGeneration !== expectedAuthGeneration
      ) {
        return {
          workspaceId,
          authGeneration: expectedAuthGeneration,
          via,
          state: 'unknown',
          reason: ws?.reauthRequired ? 'reauth_required' : 'stale_or_revoked_generation',
          added: false,
          discardedStaleGeneration: true,
          check: null,
          lastReview: null,
          lastProjectSnapshot: null,
        };
      }

      const now = nowIso();
      const snaps = this.listProjectSnapshots(workspaceId);
      let lastSnap = snaps.at(-1) ?? null;

      if (!outcome.ok) {
        const checkInsert = this.db
          .prepare(
            `INSERT INTO collection_checks(
              workspace_id, auth_generation, via, state, reason, checked_at, last_review_id, worktree_json, source_fingerprint
            ) VALUES (?, ?, ?, 'unknown', ?, ?, ?, NULL, NULL)`,
          )
          .run(workspaceId, expectedAuthGeneration, via, outcome.reason, now, lastSnap?.id ?? null);
        const checkId = Number(checkInsert.lastInsertRowid);

        this.db
          .prepare(
            `UPDATE workspaces
             SET last_check_state = 'unknown', last_check_reason = ?, updated_at = ?
             WHERE workspace_id = ?`,
          )
          .run(outcome.reason, now, workspaceId);

        this.upsertCurrentHead(workspaceId, lastSnap?.id ?? null, checkId, null, now);

        return {
          workspaceId,
          authGeneration: expectedAuthGeneration,
          via,
          state: 'unknown',
          reason: outcome.reason,
          added: false,
          discardedStaleGeneration: false,
          check: this.getCheckById(checkId),
          lastReview: null,
          lastProjectSnapshot: lastSnap,
        };
      }

      const { batch } = outcome;
      let added = false;

      if (
        batch.fingerprint !== lastSnap?.fingerprint ||
        lastSnap?.evaluatorVersion !== PROJECT_EVALUATOR_VERSION
      ) {
        const overview = evaluateProjectBatch(batch, ws.label, ws.sourceClass);
        const ins = this.db
          .prepare(
            `INSERT INTO project_snapshots(
              workspace_id, auth_generation, fingerprint, via, evaluator_version,
              created_at, worktree_json, overview_json, source_digests_json, sanitized_only
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .run(
            workspaceId,
            expectedAuthGeneration,
            batch.fingerprint,
            via,
            PROJECT_EVALUATOR_VERSION,
            now,
            JSON.stringify(batch.worktree),
            JSON.stringify(overview),
            JSON.stringify(batch.sourceDigests),
          );
        const newSnapId = Number(ins.lastInsertRowid);

        if (batch.scopeConfig.permissions.allowRetainHistory) {
          const insBlob = this.db.prepare(
            `INSERT OR REPLACE INTO project_snapshot_blobs(
              workspace_id, snapshot_id, relative_path, sha256, size_bytes, content_text
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          );
          for (const f of batch.files) {
            if (f.meta.exists && f.meta.readable && f.meta.sha256 && f.text !== null) {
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

        // Precision invalidation: ONLY invalidate user confirmations whose bound critical source files changed!
        const activeConfirmations = this.db
          .prepare(
            "SELECT * FROM project_confirmations WHERE workspace_id = ? AND validity = 'valid' AND superseded_by IS NULL",
          )
          .all(workspaceId) as Record<string, unknown>[];
        const updInvalid = this.db.prepare(
          "UPDATE project_confirmations SET validity = 'invalidated', invalidated_reason = ?, updated_at = ? WHERE id = ?",
        );
        for (const row of activeConfirmations) {
          const bound = parseJson<Record<string, string | null>>(row.bound_digests_json);
          const changedBoundPaths: string[] = [];
          for (const [rel, oldSha] of Object.entries(bound)) {
            const curSha = batch.sourceDigests[rel] ?? null;
            if (curSha !== oldSha) {
              changedBoundPaths.push(rel);
            }
          }
          if (changedBoundPaths.length > 0) {
            updInvalid.run(
              `关键依据已变更，仅需重核该项：${changedBoundPaths.join(', ')}`,
              now,
              Number(row.id),
            );
          }
        }

        lastSnap = this.getProjectSnapshotById(workspaceId, newSnapId);
        added = true;
      }

      const checkInsert = this.db
        .prepare(
          `INSERT INTO collection_checks(
            workspace_id, auth_generation, via, state, reason, checked_at, last_review_id, worktree_json, source_fingerprint
          ) VALUES (?, ?, ?, 'readable', NULL, ?, ?, ?, ?)`,
        )
        .run(
          workspaceId,
          expectedAuthGeneration,
          via,
          now,
          lastSnap?.id ?? null,
          JSON.stringify(batch.worktree),
          batch.fingerprint,
        );
      const checkId = Number(checkInsert.lastInsertRowid);

      this.db
        .prepare(
          `UPDATE workspaces
           SET last_success_check_at = ?,
               last_review_at = CASE WHEN ? = 1 THEN ? ELSE last_review_at END,
               last_check_state = 'readable',
               last_check_reason = NULL,
               last_worktree_json = ?,
               updated_at = ?
           WHERE workspace_id = ?`,
        )
        .run(now, added ? 1 : 0, now, JSON.stringify(batch.worktree), now, workspaceId);

      this.upsertCurrentHead(workspaceId, lastSnap?.id ?? null, checkId, null, now);

      return {
        workspaceId,
        authGeneration: expectedAuthGeneration,
        via,
        state: 'readable',
        reason: null,
        added,
        discardedStaleGeneration: false,
        check: this.getCheckById(checkId),
        lastReview: null,
        lastProjectSnapshot: lastSnap,
      };
    });
  }

  listProjectSnapshots(workspaceId: string): ProjectSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM project_snapshots WHERE workspace_id = ? ORDER BY id ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapProjectSnapshot(r));
  }

  getProjectSnapshotById(workspaceId: string, snapshotId: number): ProjectSnapshot | null {
    const row = this.db
      .prepare('SELECT * FROM project_snapshots WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, snapshotId) as Record<string, unknown> | undefined;
    return row ? this.mapProjectSnapshot(row) : null;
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
    const locator = input.locator ?? null;
    const lineStart = input.lineStart ?? null;
    const lineEnd = input.lineEnd ?? null;

    let cleanRel: string;
    try {
      cleanRel = normalizeRelativePath(input.relativePath);
    } catch (err) {
      return {
        workspaceId: input.workspaceId,
        snapshotId: input.snapshotId,
        relativePath: input.relativePath,
        readable: false,
        snapshotSha256: null,
        liveSha256: null,
        liveMatchesSnapshot: false,
        liveChangedWarning: null,
        sizeBytes: null,
        contentPreview: null,
        truncated: false,
        reason: err instanceof Error ? err.message : 'invalid_relative_path',
        locator,
        lineStart,
        lineEnd,
      };
    }

    if (!ws) {
      return {
        workspaceId: input.workspaceId,
        snapshotId: input.snapshotId,
        relativePath: cleanRel,
        readable: false,
        snapshotSha256: null,
        liveSha256: null,
        liveMatchesSnapshot: false,
        liveChangedWarning: null,
        sizeBytes: null,
        contentPreview: null,
        truncated: false,
        reason: 'workspace_not_found',
        locator,
        lineStart,
        lineEnd,
      };
    }
    if (ws.revoked) {
      return {
        workspaceId: input.workspaceId,
        snapshotId: input.snapshotId,
        relativePath: cleanRel,
        readable: false,
        snapshotSha256: null,
        liveSha256: null,
        liveMatchesSnapshot: false,
        liveChangedWarning: null,
        sizeBytes: null,
        contentPreview: null,
        truncated: false,
        reason: ws.retainSanitized ? 'sanitized_after_revocation' : 'workspace_revoked',
        locator,
        lineStart,
        lineEnd,
      };
    }

    const snap = this.getProjectSnapshotById(input.workspaceId, input.snapshotId);
    if (!snap) {
      return {
        workspaceId: input.workspaceId,
        snapshotId: input.snapshotId,
        relativePath: cleanRel,
        readable: false,
        snapshotSha256: null,
        liveSha256: null,
        liveMatchesSnapshot: false,
        liveChangedWarning: null,
        sizeBytes: null,
        contentPreview: null,
        truncated: false,
        reason: 'snapshot_not_found',
        locator,
        lineStart,
        lineEnd,
      };
    }

    const blobRow = this.db
      .prepare(
        'SELECT sha256, size_bytes, content_text FROM project_snapshot_blobs WHERE workspace_id = ? AND snapshot_id = ? AND relative_path = ?',
      )
      .get(input.workspaceId, input.snapshotId, cleanRel) as
      | { sha256: string; size_bytes: number; content_text: string }
      | undefined;

    const snapSha = blobRow?.sha256 ?? snap.sourceDigests[cleanRel] ?? null;

    // Never read live disk when workspace is disarmed after backup restore (`reauthRequired`)!
    let liveSha: string | null = null;
    let liveReadError: string | null = null;
    let liveText: string | null = null;
    if (!ws.reauthRequired && ws.projectScope?.allowedPaths.includes(cleanRel)) {
      try {
        const liveBuf = readBoundedFileInScope(
          ws.rootPath,
          ws.realRootPath,
          cleanRel,
          MAX_PROJECT_DOC_BYTES,
        );
        liveSha = sha256(liveBuf);
        liveText = liveBuf.toString('utf8');
      } catch (err) {
        liveReadError = err instanceof Error ? err.message : String(err);
      }
    }

    const maxPreview = 48 * 1024;
    if (blobRow) {
      const liveMatchesSnapshot = Boolean(!ws.reauthRequired && liveSha && liveSha === blobRow.sha256);
      let liveChangedWarning: string | null = null;
      if (ws.reauthRequired) {
        liveChangedWarning = `工作区处于备份恢复待重新授权态（已禁止读盘）；下方为历史快照 #${input.snapshotId} 留存原件。`;
      } else if (!liveMatchesSnapshot) {
        liveChangedWarning = liveSha
          ? `当前工作区文件已变更（现 SHA-256 ${liveSha.slice(0, 12)} ≠ 快照 ${blobRow.sha256.slice(0, 12)}）；下方展示历史快照 #${input.snapshotId} 留存原件，不以现文件冒充历史原件。`
          : `当前工作区文件不可读或已缺失（${liveReadError ?? '未在当前批准范围'}）；下方展示历史快照 #${input.snapshotId} 留存原件。`;
      }
      const truncated = blobRow.content_text.length > maxPreview;
      return {
        workspaceId: input.workspaceId,
        snapshotId: input.snapshotId,
        relativePath: cleanRel,
        readable: true,
        snapshotSha256: blobRow.sha256,
        liveSha256: liveSha,
        liveMatchesSnapshot,
        liveChangedWarning,
        sizeBytes: blobRow.size_bytes,
        contentPreview: truncated
          ? blobRow.content_text.slice(0, maxPreview) + '\n…(已截断显示)'
          : blobRow.content_text,
        truncated,
        reason: null,
        locator,
        lineStart,
        lineEnd,
      };
    }

    // No snapshot blob retained (e.g. allowRetainHistory=false): ONLY display live file if SHA-256 matches snapshot EXACTLY!
    if (snapSha && liveSha && liveSha === snapSha && liveText !== null) {
      const truncated = liveText.length > maxPreview;
      return {
        workspaceId: input.workspaceId,
        snapshotId: input.snapshotId,
        relativePath: cleanRel,
        readable: true,
        snapshotSha256: snapSha,
        liveSha256: liveSha,
        liveMatchesSnapshot: true,
        liveChangedWarning: null,
        sizeBytes: Buffer.byteLength(liveText, 'utf8'),
        contentPreview: truncated ? liveText.slice(0, maxPreview) + '\n…(已截断显示)' : liveText,
        truncated,
        reason: null,
        locator,
        lineStart,
        lineEnd,
      };
    }

    // Refuse to present a changed live file as if it were the historical snapshot's original!
    return {
      workspaceId: input.workspaceId,
      snapshotId: input.snapshotId,
      relativePath: cleanRel,
      readable: false,
      snapshotSha256: snapSha,
      liveSha256: liveSha,
      liveMatchesSnapshot: false,
      liveChangedWarning:
        snapSha && liveSha && liveSha !== snapSha
          ? `当前文件已变更（现 ${liveSha.slice(0, 12)} ≠ 历史快照 ${snapSha.slice(0, 12)}），且未保留历史正文副本；拒绝将现文件冒充为历史原件。`
          : ws.reauthRequired
            ? '工作区待重新授权，且该快照未保留历史正文副本。'
            : null,
      sizeBytes: null,
      contentPreview: null,
      truncated: false,
      reason:
        snapSha && liveSha && liveSha !== snapSha
          ? 'live_file_changed_historical_blob_unavailable'
          : ws.reauthRequired
            ? 'reauth_required'
            : (liveReadError ?? 'historical_evidence_unavailable'),
      locator,
      lineStart,
      lineEnd,
    };
  }

  listProjectConfirmations(workspaceId: string): ProjectConfirmationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM project_confirmations WHERE workspace_id = ? ORDER BY id DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapProjectConfirmation(r));
  }

  saveProjectConfirmation(input: {
    workspaceId: string;
    fieldKey: string;
    targetLabel: string;
    choice: ProjectConfirmationChoice;
    note: string;
    boundPaths: string[];
    boundSnapshotId: number;
  }): ProjectConfirmationRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(input.workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.workspaceKind !== 'project_p2') throw new Error('not_project_workspace');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const snap = this.getProjectSnapshotById(input.workspaceId, input.boundSnapshotId);
      if (!snap) throw new Error('snapshot_not_found');

      const boundDigests: Record<string, string | null> = {};
      const paths = input.boundPaths.length
        ? input.boundPaths.map((p) => normalizeRelativePath(p))
        : Object.keys(snap.sourceDigests);
      for (const rel of paths) {
        boundDigests[rel] = snap.sourceDigests[rel] ?? null;
      }

      const now = nowIso();
      const prevRows = this.db
        .prepare(
          'SELECT id FROM project_confirmations WHERE workspace_id = ? AND field_key = ? AND superseded_by IS NULL',
        )
        .all(input.workspaceId, input.fieldKey) as { id: number }[];

      const ins = this.db
        .prepare(
          `INSERT INTO project_confirmations(
            workspace_id, field_key, target_label, choice, note,
            bound_digests_json, bound_snapshot_id, validity, invalidated_reason,
            created_at, updated_at, superseded_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'valid', NULL, ?, ?, NULL)`,
        )
        .run(
          input.workspaceId,
          input.fieldKey.trim(),
          input.targetLabel.trim().slice(0, 200),
          input.choice,
          input.note.trim().slice(0, 2000),
          JSON.stringify(boundDigests),
          snap.id,
          now,
          now,
        );
      const newId = Number(ins.lastInsertRowid);

      const updPrev = this.db.prepare(
        'UPDATE project_confirmations SET superseded_by = ?, updated_at = ? WHERE id = ?',
      );
      for (const prev of prevRows) {
        updPrev.run(newId, now, prev.id);
      }

      const created = this.db
        .prepare('SELECT * FROM project_confirmations WHERE id = ?')
        .get(newId) as Record<string, unknown>;
      return this.mapProjectConfirmation(created);
    });
  }

  revokeProjectConfirmation(workspaceId: string, confirmationId: number): ProjectConfirmationRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');
      const existing = this.db
        .prepare('SELECT * FROM project_confirmations WHERE workspace_id = ? AND id = ?')
        .get(workspaceId, confirmationId) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('confirmation_not_found');
      const now = nowIso();
      this.db
        .prepare(
          "UPDATE project_confirmations SET validity = 'revoked', invalidated_reason = 'revoked_by_user', updated_at = ? WHERE id = ?",
        )
        .run(now, confirmationId);
      const updated = this.db
        .prepare('SELECT * FROM project_confirmations WHERE id = ?')
        .get(confirmationId) as Record<string, unknown>;
      return this.mapProjectConfirmation(updated);
    });
  }

  private upsertCurrentHead(
    workspaceId: string,
    lastReviewId: number | null,
    lastCheckId: number | null,
    lastDecisionId: number | null,
    updatedAt: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO current_head(workspace_id, last_review_id, last_check_id, last_decision_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           last_review_id = excluded.last_review_id,
           last_check_id = excluded.last_check_id,
           last_decision_id = excluded.last_decision_id,
           updated_at = excluded.updated_at`,
      )
      .run(workspaceId, lastReviewId, lastCheckId, lastDecisionId, updatedAt);
  }

  /**
   * Rebuilds the `current_head` pointer table purely from persisted append-only history,
   * verifying design.md §5 (caches/pointers are discardable; history & decisions are durable).
   */
  rebuildCurrentHead(): void {
    this.withImmediateTx(() => {
      this.db.exec('DELETE FROM current_head');
      const now = nowIso();
      const workspaces = this.listWorkspaces();
      for (const ws of workspaces) {
        if (ws.revoked && !ws.retainSanitized) continue;
        const lastReview =
          ws.workspaceKind === 'project_p2'
            ? this.listProjectSnapshots(ws.workspaceId).at(-1) ?? null
            : this.listReviews(ws.workspaceId).at(-1) ?? null;
        const lastCheck = this.listChecks(ws.workspaceId, 1)[0] ?? null;
        const lastDecision = ws.workspaceKind === 'project_p2' ? null : this.getLatestDecision(ws.workspaceId);
        this.upsertCurrentHead(
          ws.workspaceId,
          lastReview?.id ?? null,
          lastCheck?.id ?? null,
          lastDecision?.id ?? null,
          now,
        );
      }
    });
  }

  getCurrentHead(workspaceId: string): {
    lastReviewId: number | null;
    lastCheckId: number | null;
    lastDecisionId: number | null;
  } | null {
    const row = this.db
      .prepare('SELECT last_review_id, last_check_id, last_decision_id FROM current_head WHERE workspace_id = ?')
      .get(workspaceId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      lastReviewId: row.last_review_id !== null ? Number(row.last_review_id) : null,
      lastCheckId: row.last_check_id !== null ? Number(row.last_check_id) : null,
      lastDecisionId: row.last_decision_id !== null ? Number(row.last_decision_id) : null,
    };
  }

  listRunVariants(workspaceId: string): Run[] {
    const rows = this.db
      .prepare('SELECT body_json FROM run_variants WHERE workspace_id = ? ORDER BY first_seen_at ASC')
      .all(workspaceId) as { body_json: string }[];
    return rows.map((r) => parseJson<Run>(r.body_json));
  }

  listReviews(workspaceId: string): ReviewSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM reviews WHERE workspace_id = ? ORDER BY id ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapReview(r));
  }

  getReviewById(workspaceId: string, reviewId: number): ReviewSnapshot | null {
    const row = this.db
      .prepare('SELECT * FROM reviews WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, reviewId) as Record<string, unknown> | undefined;
    return row ? this.mapReview(row) : null;
  }

  private getCheckById(checkId: number): CollectionCheck | null {
    const row = this.db
      .prepare('SELECT * FROM collection_checks WHERE id = ?')
      .get(checkId) as Record<string, unknown> | undefined;
    return row ? this.mapCheck(row) : null;
  }

  listChecks(workspaceId: string, limit = 100): CollectionCheck[] {
    const rows = this.db
      .prepare('SELECT * FROM collection_checks WHERE workspace_id = ? ORDER BY id DESC LIMIT ?')
      .all(workspaceId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapCheck(r));
  }

  listDecisions(workspaceId: string): DecisionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM decisions WHERE workspace_id = ? ORDER BY id DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapDecision(r));
  }

  getLatestDecision(workspaceId: string): DecisionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM decisions WHERE workspace_id = ? ORDER BY id DESC LIMIT 1')
      .get(workspaceId) as Record<string, unknown> | undefined;
    return row ? this.mapDecision(row) : null;
  }

  getDecisionDraft(workspaceId: string): DecisionDraft | null {
    const row = this.db
      .prepare('SELECT * FROM decision_drafts WHERE workspace_id = ?')
      .get(workspaceId) as Record<string, unknown> | undefined;
    return row ? this.mapDraft(row) : null;
  }

  saveDecisionDraft(input: {
    workspaceId: string;
    reviewId: number;
    fingerprint: string;
    authGeneration: number;
    worktreeHead: string | null;
    worktreeBranch: string | null;
    worktreeStatusDigest: string | null;
    decisionVersion: number;
    kind: DecisionKind;
    owner: string;
    scopeNote: string;
    rationale: string;
    expiresAt: string | null;
  }): DecisionDraft {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(input.workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      const now = nowIso();
      const latestReview = this.listReviews(input.workspaceId).at(-1) ?? null;
      const latestDecision = this.getLatestDecision(input.workspaceId);
      const currentDecVer = latestDecision?.decisionVersion ?? 0;
      let staleReason: string | null = null;
      if (ws.authGeneration !== input.authGeneration) {
        staleReason = 'stale_generation';
      } else if (
        !latestReview ||
        latestReview.id !== input.reviewId ||
        latestReview.fingerprint !== input.fingerprint
      ) {
        staleReason = 'new_review_detected';
      } else if (
        (ws.lastWorktree?.head ?? null) !== input.worktreeHead ||
        (ws.lastWorktree?.branch ?? null) !== input.worktreeBranch ||
        (ws.lastWorktree?.statusDigest ?? null) !== input.worktreeStatusDigest
      ) {
        staleReason = 'worktree_changed';
      } else if (currentDecVer !== input.decisionVersion) {
        staleReason = 'decision_version_conflict';
      }
      this.db
        .prepare(
          `INSERT INTO decision_drafts(
            workspace_id, review_id, fingerprint, auth_generation,
            worktree_head, worktree_branch, worktree_status_digest,
            decision_version, kind, owner, scope_note, rationale, expires_at, updated_at, stale_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id) DO UPDATE SET
            review_id = excluded.review_id,
            fingerprint = excluded.fingerprint,
            auth_generation = excluded.auth_generation,
            worktree_head = excluded.worktree_head,
            worktree_branch = excluded.worktree_branch,
            worktree_status_digest = excluded.worktree_status_digest,
            decision_version = excluded.decision_version,
            kind = excluded.kind,
            owner = excluded.owner,
            scope_note = excluded.scope_note,
            rationale = excluded.rationale,
            expires_at = excluded.expires_at,
            updated_at = excluded.updated_at,
            stale_reason = excluded.stale_reason`,
        )
        .run(
          input.workspaceId,
          input.reviewId,
          input.fingerprint,
          input.authGeneration,
          input.worktreeHead,
          input.worktreeBranch,
          input.worktreeStatusDigest,
          input.decisionVersion,
          input.kind,
          input.owner.trim(),
          input.scopeNote.trim(),
          input.rationale.trim(),
          input.expiresAt ? input.expiresAt.trim() : null,
          now,
          staleReason,
        );
      return this.getDecisionDraft(input.workspaceId)!;
    });
  }

  getBackupStatus(): BackupStatus {
    const get = (key: string) => {
      const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
        | { value: string }
        | undefined;
      return r?.value ?? null;
    };
    const lastVerifiedAt = get('last_verified_backup_at');
    const lastBackupPath = get('last_verified_backup_path');
    const lastManifestPath = get('last_verified_backup_manifest');
    const lastBackupSha256 = get('last_verified_backup_sha256');
    if (!lastVerifiedAt || !lastBackupPath || !lastManifestPath || !lastBackupSha256) {
      return {
        verified: false,
        lastVerifiedAt,
        lastBackupPath,
        lastManifestPath,
        lastBackupSha256,
        verificationError: 'no_backup_recorded',
      };
    }
    if (!existsSync(lastBackupPath) || !existsSync(lastManifestPath)) {
      return {
        verified: false,
        lastVerifiedAt,
        lastBackupPath,
        lastManifestPath,
        lastBackupSha256,
        verificationError: 'backup_or_manifest_missing',
      };
    }
    try {
      const actualSha = streamHashAndOptionalCopy(lastBackupPath).sha256;
      if (actualSha !== lastBackupSha256) {
        return {
          verified: false,
          lastVerifiedAt,
          lastBackupPath,
          lastManifestPath,
          lastBackupSha256,
          verificationError: 'backup_sha256_mismatch',
        };
      }
      const manifest = readBoundedManifestJson(lastManifestPath);
      if (
        manifest.dbSha256 !== lastBackupSha256 ||
        (manifest.schemaVersion !== SCHEMA_VERSION &&
          manifest.schemaVersion !== 2 &&
          manifest.schemaVersion !== 1)
      ) {
        return {
          verified: false,
          lastVerifiedAt,
          lastBackupPath,
          lastManifestPath,
          lastBackupSha256,
          verificationError: 'backup_manifest_mismatch',
        };
      }
      return {
        verified: true,
        lastVerifiedAt,
        lastBackupPath,
        lastManifestPath,
        lastBackupSha256,
        verificationError: null,
      };
    } catch (err) {
      return {
        verified: false,
        lastVerifiedAt,
        lastBackupPath,
        lastManifestPath,
        lastBackupSha256,
        verificationError: err instanceof Error ? err.message : String(err),
      };
    }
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
        items.push({
          backupPath,
          manifestPath,
          manifest: check.manifest,
          valid: true,
          reason: null,
        });
      } else {
        try {
          const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
          items.push({
            backupPath,
            manifestPath,
            manifest: rawManifest,
            valid: false,
            reason: check.reason,
          });
        } catch {
          // skip unreadable manifest
        }
      }
    }
    return items.sort((a, b) => (b.manifest.createdAt || '').localeCompare(a.manifest.createdAt || ''));
  }

  static restoreColdFromVerifiedBackup(
    dbPath: string,
    backupPath: string,
    manifestPath: string,
    preStaged?: StagedVerifiedBackup,
  ): { ok: true; manifest: BackupManifest } | { ok: false; reason: string } {
    const ownedStaging = !preStaged;
    let staged: StagedVerifiedBackup | null = preStaged ?? null;
    try {
      if (!staged) {
        const res = TraceDeskStore.stageAndVerifyBackup(backupPath, manifestPath, dirname(dbPath));
        if (!res.ok) return res;
        staged = { manifest: res.manifest, stagedPath: res.stagedPath };
      }
      // Fail-closed BEFORE touching live DB if revocations.json exists and is corrupted!
      readRevocationLedger(dbPath);
    } catch (err) {
      if (ownedStaging && staged && existsSync(staged.stagedPath)) {
        try { rmSync(staged.stagedPath, { force: true }); } catch { /* ignore */ }
      }
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }

    mkdirSync(dirname(dbPath), { recursive: true });
    const preRestoreCopy = `${dbPath}.corrupted.${Date.now()}`;
    let hadExisting = false;
    let restoredStore: TraceDeskStore | null = null;
    try {
      if (existsSync(dbPath)) {
        copyFileSync(dbPath, preRestoreCopy);
        hadExisting = true;
      }
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = dbPath + suffix;
        if (existsSync(sidecar)) rmSync(sidecar, { force: true });
      }
      copyFileSync(staged.stagedPath, dbPath);
      restoredStore = new TraceDeskStore(dbPath);
      restoredStore.enforcePostRestoreAuthorizationPolicy(staged.manifest.createdAt);
      restoredStore.close();
      restoredStore = null;
      return { ok: true, manifest: staged.manifest };
    } catch (err) {
      if (restoredStore) {
        try { restoredStore.close(); } catch { /* ignore */ }
        restoredStore = null;
      }
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = dbPath + suffix;
        if (existsSync(sidecar)) {
          try { rmSync(sidecar, { force: true }); } catch { /* ignore */ }
        }
      }
      if (hadExisting && existsSync(preRestoreCopy)) {
        try { copyFileSync(preRestoreCopy, dbPath); } catch { /* ignore */ }
      }
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      if (ownedStaging && staged && existsSync(staged.stagedPath)) {
        try { rmSync(staged.stagedPath, { force: true }); } catch { /* ignore */ }
      }
    }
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

    // VACUUM INTO creates a transactionally consistent snapshot of the SQLite DB.
    if (existsSync(partPath)) rmSync(partPath, { force: true });
    this.db.exec(`VACUUM INTO '${escapeSqlString(partPath)}'`);

    // Independently open the snapshot and verify integrity + schema + dispute readability.
    const checkDb = new DatabaseSync(partPath, { readOnly: true });
    let manifest: BackupManifest;
    try {
      const integrityRow = checkDb.prepare('PRAGMA integrity_check').get() as {
        integrity_check: string;
      };
      if (integrityRow.integrity_check !== 'ok') {
        throw new Error(`backup integrity_check failed: ${integrityRow.integrity_check}`);
      }
      const schemaRow = checkDb
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      if (Number(schemaRow?.value) !== SCHEMA_VERSION) {
        throw new Error(`unexpected backup schema_version: ${schemaRow?.value}`);
      }

      const wsCount = Number(
        (checkDb.prepare('SELECT COUNT(*) AS c FROM workspaces').get() as { c: number }).c,
      );
      const revCount = Number(
        (checkDb.prepare('SELECT COUNT(*) AS c FROM reviews').get() as { c: number }).c,
      );
      const decCount = Number(
        (checkDb.prepare('SELECT COUNT(*) AS c FROM decisions').get() as { c: number }).c,
      );
      const projectSnapCount = Number(
        (checkDb.prepare('SELECT COUNT(*) AS c FROM project_snapshots').get() as { c: number }).c,
      );
      const projectConfCount = Number(
        (checkDb.prepare('SELECT COUNT(*) AS c FROM project_confirmations').get() as { c: number }).c,
      );
      const disputeRows = checkDb.prepare('SELECT result_json FROM reviews').all() as {
        result_json: string;
      }[];
      let historicalDisputeCount = 0;
      for (const r of disputeRows) {
        const parsed = parseJson<{ historicalConflict: boolean; missing: string[] }>(r.result_json);
        if (parsed.historicalConflict || parsed.missing.length > 0) historicalDisputeCount++;
      }

      const sqliteInfo = this.getSqliteInfo();
      const verifiedAt = nowIso();
      checkDb.close();

      renameSync(partPath, backupPath);
      const dbSha256 = sha256(readFileSync(backupPath));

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
        reviewCount: revCount,
        decisionCount: decCount,
        historicalDisputeCount,
        projectSnapshotCount: projectSnapCount,
        projectConfirmationCount: projectConfCount,
        integrityCheck: integrityRow.integrity_check,
      };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    } catch (err) {
      try {
        checkDb.close();
      } catch {
        // ignore
      }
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

  static verifyBackupArtifact(
    backupPath: string,
    manifestPath: string,
  ): { ok: true; manifest: BackupManifest } | { ok: false; reason: string } {
    try {
      if (!existsSync(backupPath) || !existsSync(manifestPath)) {
        return { ok: false, reason: 'backup_or_manifest_missing' };
      }
      const manifest = readBoundedManifestJson(manifestPath);
      if (
        manifest.schemaVersion !== SCHEMA_VERSION &&
        manifest.schemaVersion !== 2 &&
        manifest.schemaVersion !== 1
      ) {
        return { ok: false, reason: `unsupported_schema_version:${manifest.schemaVersion}` };
      }
      const { sha256: actualSha } = streamHashAndOptionalCopy(backupPath);
      if (actualSha !== manifest.dbSha256) {
        return { ok: false, reason: 'backup_sha256_mismatch' };
      }
      const check = verifySqliteSnapshotAllowlistAndIntegrity(backupPath, manifest);
      if (!check.ok) return check;
      return { ok: true, manifest };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Streams `backupPath` ONCE into a private staging copy while hashing, verifies SHA-256,
   * integrity, and strict `sqlite_master` allowlist (zero triggers/views/virtual tables).
   * Eliminates double verification and backup-file TOCTOU before swap.
   */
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
      if (
        manifest.schemaVersion !== SCHEMA_VERSION &&
        manifest.schemaVersion !== 2 &&
        manifest.schemaVersion !== 1
      ) {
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

  restoreFromVerifiedBackup(
    backupPath: string,
    manifestPath: string,
    preStaged?: StagedVerifiedBackup,
  ): { ok: true; manifest: BackupManifest } | { ok: false; reason: string } {
    const ownedStaging = !preStaged;
    let staged: StagedVerifiedBackup | null = preStaged ?? null;
    try {
      if (!staged) {
        const res = TraceDeskStore.stageAndVerifyBackup(backupPath, manifestPath, dirname(this.dbPath));
        if (!res.ok) return res;
        staged = { manifest: res.manifest, stagedPath: res.stagedPath };
      }
      // Fail-closed BEFORE closing/swapping DB if revocations.json exists and is corrupted!
      readRevocationLedger(this.dbPath);

      // Preserve any live revocations in the durable ledger BEFORE closing/swapping the DB.
      for (const ws of this.listWorkspaces()) {
        if (ws.revoked) {
          recordRevocationInLedger(this.dbPath, {
            workspaceId: ws.workspaceId,
            realRootPathSha256: hashNormalizedRootPath(ws.realRootPath),
            revokedAt: ws.updatedAt,
            retainSanitized: ws.retainSanitized,
            minAuthGeneration: ws.authGeneration,
          });
        }
      }
    } catch (err) {
      if (ownedStaging && staged && existsSync(staged.stagedPath)) {
        try { rmSync(staged.stagedPath, { force: true }); } catch { /* ignore */ }
      }
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }

    const preRestoreCopy = `${this.dbPath}.pre-restore.${Date.now()}`;
    this.db.close();
    try {
      if (existsSync(this.dbPath)) {
        copyFileSync(this.dbPath, preRestoreCopy);
      }
      // Remove any stale SQLite sidecar files before swapping in the verified snapshot.
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = this.dbPath + suffix;
        if (existsSync(sidecar)) rmSync(sidecar, { force: true });
      }
      copyFileSync(staged.stagedPath, this.dbPath);
      this.db = this.openDatabase(this.dbPath);
      this.initSchema();
      this.enforcePostRestoreAuthorizationPolicy(staged.manifest.createdAt);
      rmSync(preRestoreCopy, { force: true });
      return { ok: true, manifest: staged.manifest };
    } catch (err) {
      // Close the newly opened DB handle BEFORE overwriting live.sqlite to avoid Windows EPERM handle leaks!
      try {
        this.db.close();
      } catch {
        // already closed
      }
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = this.dbPath + suffix;
        if (existsSync(sidecar)) {
          try { rmSync(sidecar, { force: true }); } catch { /* ignore */ }
        }
      }
      if (existsSync(preRestoreCopy)) {
        copyFileSync(preRestoreCopy, this.dbPath);
        rmSync(preRestoreCopy, { force: true });
      }
      this.db = this.openDatabase(this.dbPath);
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      if (ownedStaging && staged && existsSync(staged.stagedPath)) {
        try { rmSync(staged.stagedPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  commitDecision(
    draftInput: {
      workspaceId: string;
      reviewId: number;
      fingerprint: string;
      authGeneration: number;
      worktreeHead: string | null;
      worktreeBranch: string | null;
      worktreeStatusDigest: string | null;
      decisionVersion: number;
      kind: DecisionKind;
      owner: string;
      scopeNote: string;
      rationale: string;
      expiresAt: string | null;
    },
    precheckReconcile: () => ReconcileResult,
  ): CommitDecisionResult {
    if (!draftInput.owner.trim() || !draftInput.rationale.trim()) {
      return {
        ok: false,
        code: 'invalid_draft',
        message: '责任人与决定理由不能为空。',
        preservedDraft: null,
        latestReview: null,
        diff: null,
      };
    }

    const wsInitial = this.getWorkspace(draftInput.workspaceId);
    if (!wsInitial) {
      return {
        ok: false,
        code: 'workspace_not_found',
        message: '未找到对应工作区。',
        preservedDraft: null,
        latestReview: null,
        diff: null,
      };
    }
    if (wsInitial.revoked) {
      return {
        ok: false,
        code: 'workspace_revoked',
        message: '工作区已撤权，拒绝提交决定。',
        preservedDraft: null,
        latestReview: null,
        diff: null,
      };
    }
    if (wsInitial.reauthRequired) {
      return {
        ok: false,
        code: 'reauth_required',
        message: '该工作区系从备份恢复，需重新授权目录访问并完成可读核对后方可提交决定。',
        preservedDraft: this.getDecisionDraft(draftInput.workspaceId),
        latestReview: this.listReviews(draftInput.workspaceId).at(-1) ?? null,
        diff: null,
      };
    }

    // Preserve user draft BEFORE any gate check so nothing typed is ever lost.
    const savedDraft = this.saveDecisionDraft(draftInput);

    // Gate 1: Require at least one verified consistent backup before formal decision writes.
    const backup = this.getBackupStatus();
    if (!backup.verified) {
      return {
        ok: false,
        code: 'backup_required',
        message: '按 P1 要求，必须先完成一次一致性备份并校验恢复，才允许正式写入人工决定。草稿已保留。',
        preservedDraft: savedDraft,
        latestReview: this.listReviews(draftInput.workspaceId).at(-1) ?? null,
        diff: null,
      };
    }

    // Gate 2: Re-check authorized sources synchronously BEFORE committing.
    const recheck = precheckReconcile();

    return this.withImmediateTx<CommitDecisionResult>(() => {
      const ws = this.getWorkspace(draftInput.workspaceId);
      if (!ws) {
        return {
          ok: false,
          code: 'workspace_not_found',
          message: '工作区不存在。',
          preservedDraft: null,
          latestReview: null,
          diff: null,
        };
      }
      if (ws.revoked) {
        return {
          ok: false,
          code: 'workspace_revoked',
          message: '提交前工作区已被撤权，禁止使用旧草稿签署。',
          preservedDraft: null,
          latestReview: null,
          diff: null,
        };
      }
      if (ws.reauthRequired) {
        return this.rejectWithPreservedDraft(
          draftInput.workspaceId,
          'reauth_required',
          '该工作区系从备份恢复，需重新授权目录访问并完成可读核对后方可提交决定。',
          draftInput.reviewId,
        );
      }
      if (ws.paused) {
        return this.rejectWithPreservedDraft(
          draftInput.workspaceId,
          'workspace_paused',
          '工作区当前已暂停核对，恢复并完成一次可读核对后再提交。',
          draftInput.reviewId,
        );
      }
      if (ws.authGeneration !== draftInput.authGeneration) {
        return this.rejectWithPreservedDraft(
          draftInput.workspaceId,
          'stale_generation',
          `授权代次已变化（草稿 #${draftInput.authGeneration} → 当前 #${ws.authGeneration}），禁止用旧代次签署。`,
          draftInput.reviewId,
        );
      }
      if (recheck.state !== 'readable' || ws.lastCheckState !== 'readable') {
        return this.rejectWithPreservedDraft(
          draftInput.workspaceId,
          'source_unreadable',
          `提交前复查失败（${recheck.reason ?? ws.lastCheckReason ?? '来源不可读'}），禁止沿用旧草稿签署，草稿已保留。`,
          draftInput.reviewId,
        );
      }

      const reviews = this.listReviews(draftInput.workspaceId);
      const latestReview = reviews.at(-1) ?? null;
      const wt = ws.lastWorktree;
      const wtChanged =
        (wt?.head ?? null) !== draftInput.worktreeHead ||
        (wt?.branch ?? null) !== draftInput.worktreeBranch ||
        (wt?.statusDigest ?? null) !== draftInput.worktreeStatusDigest;

      if (
        !latestReview ||
        latestReview.id !== draftInput.reviewId ||
        latestReview.fingerprint !== draftInput.fingerprint
      ) {
        const draftRev = this.getReviewById(draftInput.workspaceId, draftInput.reviewId);
        const onlyWorktreeChanged = Boolean(
          wtChanged &&
            draftRev &&
            latestReview &&
            draftRev.sourceDigests.targetSha256 === latestReview.sourceDigests.targetSha256 &&
            draftRev.sourceDigests.manifestSha256 === latestReview.sourceDigests.manifestSha256 &&
            draftRev.sourceDigests.matcherSha256 === latestReview.sourceDigests.matcherSha256 &&
            draftRev.sourceDigests.extraManifestDigest === latestReview.sourceDigests.extraManifestDigest,
        );
        if (onlyWorktreeChanged) {
          return this.rejectWithPreservedDraft(
            draftInput.workspaceId,
            'worktree_changed',
            `提交前工作树状态发生变化（草稿 ${draftInput.worktreeBranch ?? '-'}@${draftInput.worktreeHead?.slice(0, 7) ?? '-'} → 当前 ${wt?.branch ?? '-'}@${wt?.head?.slice(0, 7) ?? '-'}），已拦截签署并保留草稿。`,
            draftInput.reviewId,
          );
        }
        return this.rejectWithPreservedDraft(
          draftInput.workspaceId,
          'new_review_detected',
          `提交前检测到新证据或材料变化（草稿基准复核 #${draftInput.reviewId} → 最新复核 #${latestReview?.id ?? '无'}），已拦截签署并保留草稿。`,
          draftInput.reviewId,
        );
      }

      if (wtChanged) {
        return this.rejectWithPreservedDraft(
          draftInput.workspaceId,
          'worktree_changed',
          `提交前工作树状态发生变化（草稿 ${draftInput.worktreeBranch ?? '-'}@${draftInput.worktreeHead?.slice(0, 7) ?? '-'} → 当前 ${wt?.branch ?? '-'}@${wt?.head?.slice(0, 7) ?? '-'}），已拦截签署并保留草稿。`,
          draftInput.reviewId,
        );
      }

      const latestDecision = this.getLatestDecision(draftInput.workspaceId);
      const currentDecisionVersion = latestDecision?.decisionVersion ?? 0;
      if (currentDecisionVersion !== draftInput.decisionVersion) {
        return this.rejectWithPreservedDraft(
          draftInput.workspaceId,
          'decision_version_conflict',
          `决定版本已更新（草稿基准 v${draftInput.decisionVersion} → 当前 v${currentDecisionVersion}），请刷新后重审。`,
          draftInput.reviewId,
        );
      }

      const nextDecisionVersion = currentDecisionVersion + 1;
      const now = nowIso();
      const opposedRefs = [
        ...latestReview.result.fails.map((id) => `fail:${id}`),
        ...latestReview.result.missing.map((id) => `missing:${id}`),
        ...latestReview.result.collisions.map((id) => `collision:${id}`),
        ...latestReview.result.historicalFailures.map((id) => `historical_fail:${id}`),
      ];

      const ins = this.db
        .prepare(
          `INSERT INTO decisions(
            workspace_id, review_id, fingerprint, auth_generation,
            worktree_head, worktree_branch, decision_version,
            kind, owner, scope_note, rationale, expires_at, opposed_refs_json, created_at, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed')`,
        )
        .run(
          draftInput.workspaceId,
          latestReview.id,
          latestReview.fingerprint,
          ws.authGeneration,
          wt?.head ?? null,
          wt?.branch ?? null,
          nextDecisionVersion,
          draftInput.kind,
          draftInput.owner.trim(),
          draftInput.scopeNote.trim(),
          draftInput.rationale.trim(),
          draftInput.expiresAt ? draftInput.expiresAt.trim() : null,
          JSON.stringify(opposedRefs),
          now,
        );
      const newDecisionId = Number(ins.lastInsertRowid);

      if (latestDecision) {
        this.db
          .prepare("UPDATE decisions SET status = 'superseded', superseded_by = ? WHERE id = ?")
          .run(newDecisionId, latestDecision.id);
      }

      this.db.prepare('DELETE FROM decision_drafts WHERE workspace_id = ?').run(draftInput.workspaceId);

      const latestCheck = this.listChecks(draftInput.workspaceId, 1)[0] ?? null;
      this.upsertCurrentHead(
        draftInput.workspaceId,
        latestReview.id,
        latestCheck?.id ?? null,
        newDecisionId,
        now,
      );

      const committed = this.db
        .prepare('SELECT * FROM decisions WHERE id = ?')
        .get(newDecisionId) as Record<string, unknown>;
      return { ok: true, decision: this.mapDecision(committed) };
    });
  }

  private rejectWithPreservedDraft(
    workspaceId: string,
    code: Extract<CommitDecisionResult, { ok: false }>['code'],
    message: string,
    draftReviewId: number,
  ): Extract<CommitDecisionResult, { ok: false }> {
    const now = nowIso();
    this.db
      .prepare('UPDATE decision_drafts SET stale_reason = ?, updated_at = ? WHERE workspace_id = ?')
      .run(code, now, workspaceId);
    const preservedDraft = this.getDecisionDraft(workspaceId);
    const reviews = this.listReviews(workspaceId);
    const latestReview = reviews.at(-1) ?? null;
    const draftReview = this.getReviewById(workspaceId, draftReviewId);
    const diff = latestReview ? diffSnapshots(draftReview, latestReview) : null;
    return {
      ok: false,
      code,
      message,
      preservedDraft,
      latestReview,
      diff,
    };
  }

  buildWorkspaceSummaries(): WorkspaceSummary[] {
    const workspaces = this.listWorkspaces();
    return workspaces.map((ws) => {
      const latestCheck = this.listChecks(ws.workspaceId, 1)[0] ?? null;
      const checkCount = Number(
        (
          this.db
            .prepare('SELECT COUNT(*) AS c FROM collection_checks WHERE workspace_id = ?')
            .get(ws.workspaceId) as { c: number }
        ).c,
      );

      if (ws.workspaceKind === 'project_p2') {
        const snaps = this.listProjectSnapshots(ws.workspaceId);
        const latestProjectSnapshot = snaps.at(-1) ?? null;
        const latestWorktreeSnapshot =
          ws.revoked && !ws.retainSanitized ? null : this.getLatestWorktreeSnapshot(ws.workspaceId);
        const confirmations = this.listProjectConfirmations(ws.workspaceId);
        const activeConfs = confirmations.filter((c) => c.supersededBy === null);
        const invalidatedCount = activeConfs.filter((c) => c.validity === 'invalidated').length;
        const hasWtBlocker = Boolean(
          latestWorktreeSnapshot?.overview.primarySummary.formalWriterConflict ||
            latestWorktreeSnapshot?.overview.gaps.some((g) => g.severity === 'blocker'),
        );
        let needsReview = false;
        let pendingReason: string | null = null;
        if (ws.revoked) {
          needsReview = false;
        } else if (ws.reauthRequired) {
          needsReview = true;
          pendingReason = '从备份恢复，待重新授权目录访问';
        } else if (ws.lastCheckState === 'unknown') {
          needsReview = true;
          pendingReason = `当前状态未知（${ws.lastCheckReason ?? '读取失败'}）`;
        } else if (latestProjectSnapshot?.overview.hasBlockingConflict) {
          needsReview = true;
          pendingReason =
            latestProjectSnapshot.overview.promotionBlockedReason ?? '存在跨来源冲突或前置签署异常';
        } else if (hasWtBlocker) {
          needsReview = true;
          pendingReason =
            latestWorktreeSnapshot?.overview.primarySummary.formalWriterConflict ??
            latestWorktreeSnapshot?.overview.gaps.find((g) => g.severity === 'blocker')?.title ??
            '工作树或交付核对存在阻断冲突';
        } else if (invalidatedCount > 0) {
          needsReview = true;
          pendingReason = `${invalidatedCount} 项个人确认因关键依据变化需重核`;
        } else if (
          latestProjectSnapshot?.overview.stage.status === 'awaiting_owner' ||
          latestProjectSnapshot?.overview.stage.status === 'awaiting_verification' ||
          latestProjectSnapshot?.overview.stage.status === 'rejected' ||
          latestProjectSnapshot?.overview.stage.status === 'ambiguous'
        ) {
          needsReview = true;
          pendingReason = `${latestProjectSnapshot.overview.stage.title}（${latestProjectSnapshot.overview.stage.projectWording}）`;
        }

        return {
          workspace: ws,
          latestReview: null,
          latestProjectSnapshot,
          latestWorktreeSnapshot,
          latestCheck,
          reviewCount: 0,
          projectSnapshotCount: snaps.length,
          projectConfirmationCount: activeConfs.filter((c) => c.validity === 'valid').length,
          invalidatedConfirmationCount: invalidatedCount,
          checkCount,
          decisionCount: 0,
          needsReview,
          pendingReason,
          draft: null,
          latestDecision: null,
          decisionNeedsReevaluation: false,
        };
      }

      const reviews = this.listReviews(ws.workspaceId);
      const latestReview = reviews.at(-1) ?? null;
      const decisions = this.listDecisions(ws.workspaceId);
      const latestDecision = decisions[0] ?? null;
      const draft = this.getDecisionDraft(ws.workspaceId);
      const pending = describePendingReview(ws, latestReview, latestDecision);
      return {
        workspace: ws,
        latestReview,
        latestProjectSnapshot: null,
        latestCheck,
        reviewCount: reviews.length,
        projectSnapshotCount: 0,
        projectConfirmationCount: 0,
        invalidatedConfirmationCount: 0,
        checkCount,
        decisionCount: decisions.length,
        needsReview: pending.needsReview,
        pendingReason: pending.pendingReason,
        draft,
        latestDecision,
        decisionNeedsReevaluation: pending.decisionNeedsReevaluation,
      };
    });
  }

  // ============================
  // P2.1-B: Worktree Config, Snapshots, Tasks, Bindings, Candidates & Runs
  // ============================

  getWorktreeConfig(workspaceId: string): ProjectWorktreeConfig {
    const row = this.db
      .prepare('SELECT config_json FROM project_worktree_configs WHERE workspace_id = ?')
      .get(workspaceId) as { config_json: string } | undefined;
    if (!row) return defaultWorktreeConfig(workspaceId);
    const parsed = parseJson<Partial<ProjectWorktreeConfig>>(row.config_json);
    const base = defaultWorktreeConfig(workspaceId);
    return {
      ...base,
      ...parsed,
      workspaceId,
      historyLimit: clampHistoryLimit(parsed.historyLimit),
      authorizedWorktrees: Array.isArray(parsed.authorizedWorktrees) ? parsed.authorizedWorktrees : [],
      deliveryManifestPaths: Array.isArray(parsed.deliveryManifestPaths) ? parsed.deliveryManifestPaths : [],
      manualDeliveryFiles: Array.isArray(parsed.manualDeliveryFiles) ? parsed.manualDeliveryFiles : [],
      remoteReceipts: Array.isArray(parsed.remoteReceipts) ? parsed.remoteReceipts : [],
    };
  }

  saveWorktreeConfig(
    workspaceId: string,
    patch: {
      allowWorktreeRegistry?: boolean;
      allowWorktreeHistory?: boolean;
      allowDeliveryFiles?: boolean;
      historyLimit?: number;
      mainlineRef?: string;
      workflowMode?: WorkflowMode;
      formalBasisWorktreeKey?: string | null;
      viewingWorktreeKey?: string | null;
      deliveryManifestPaths?: string[];
      manualDeliveryFiles?: ManualDeliveryFileSpec[];
      remoteReceipts?: RemoteVerificationReceipt[];
    },
  ): ProjectWorktreeConfig {
    let purgedHistory = false;
    const saved = this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.workspaceKind !== 'project_p2') throw new Error('not_project_workspace');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const prev = this.getWorktreeConfig(workspaceId);
      let nextMainline = prev.mainlineRef;
      if (patch.mainlineRef !== undefined) {
        if (!isSafeGitRefInput(patch.mainlineRef)) {
          throw new Error('invalid_mainline_ref');
        }
        nextMainline = patch.mainlineRef.trim();
      }

      const nextManifests =
        patch.deliveryManifestPaths !== undefined
          ? [...new Set(patch.deliveryManifestPaths.map((p) => normalizeRelativePath(p)))].slice(0, 16)
          : prev.deliveryManifestPaths;

      const nextManualFiles =
        patch.manualDeliveryFiles !== undefined
          ? patch.manualDeliveryFiles.slice(0, 24).map((mf) => {
              let cleanSha: string | null = null;
              if (mf.expectedSha256 !== null && mf.expectedSha256 !== undefined && mf.expectedSha256.trim() !== '') {
                if (!/^[0-9a-f]{64}$/i.test(mf.expectedSha256.trim())) {
                  throw new Error('invalid_expected_sha256');
                }
                cleanSha = mf.expectedSha256.trim().toLowerCase();
              }
              return {
                ...mf,
                relativePath: normalizeRelativePath(mf.relativePath),
                expectedSha256: cleanSha,
              };
            })
          : prev.manualDeliveryFiles;

      const nextReceipts =
        patch.remoteReceipts !== undefined
          ? patch.remoteReceipts.slice(0, 32).map((r) => {
              if (!r || typeof r.fullOid !== 'string' || !/^[0-9a-f]{40}$/i.test(r.fullOid.trim())) {
                throw new Error('invalid_remote_receipt_oid');
              }
              return {
                ...r,
                fullOid: r.fullOid.trim().toLowerCase(),
              };
            })
          : prev.remoteReceipts;

      const now = nowIso();
      const next: ProjectWorktreeConfig = {
        ...prev,
        allowWorktreeRegistry: patch.allowWorktreeRegistry ?? prev.allowWorktreeRegistry,
        allowWorktreeHistory: patch.allowWorktreeHistory ?? prev.allowWorktreeHistory,
        allowDeliveryFiles: patch.allowDeliveryFiles ?? prev.allowDeliveryFiles,
        historyLimit:
          patch.historyLimit !== undefined ? clampHistoryLimit(patch.historyLimit) : prev.historyLimit,
        mainlineRef: nextMainline,
        workflowMode: patch.workflowMode ?? prev.workflowMode,
        formalBasisWorktreeKey:
          patch.formalBasisWorktreeKey !== undefined
            ? patch.formalBasisWorktreeKey
            : prev.formalBasisWorktreeKey,
        viewingWorktreeKey:
          patch.viewingWorktreeKey !== undefined ? patch.viewingWorktreeKey : prev.viewingWorktreeKey,
        deliveryManifestPaths: nextManifests,
        manualDeliveryFiles: nextManualFiles,
        remoteReceipts: nextReceipts,
        updatedAt: now,
      };

      const nextGen = ws.authGeneration + 1;
      this.db
        .prepare('UPDATE workspaces SET auth_generation = ?, updated_at = ? WHERE workspace_id = ?')
        .run(nextGen, now, workspaceId);

      this.db
        .prepare(
          `INSERT INTO project_worktree_configs(workspace_id, config_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET
             config_json = excluded.config_json,
             updated_at = excluded.updated_at`,
        )
        .run(workspaceId, JSON.stringify(next), now);

      // If history permission was turned OFF, immediately scrub cached commit history from stored snapshots!
      if (prev.allowWorktreeHistory && !next.allowWorktreeHistory) {
        const snapRows = this.db
          .prepare('SELECT id, overview_json FROM project_worktree_snapshots WHERE workspace_id = ?')
          .all(workspaceId) as { id: number; overview_json: string }[];
        const updSnap = this.db.prepare(
          'UPDATE project_worktree_snapshots SET overview_json = ? WHERE id = ?',
        );
        for (const r of snapRows) {
          const ov = parseJson<ProjectWorktreeOverview>(r.overview_json);
          ov.history = { authorized: false, limit: next.historyLimit, truncated: false, shallow: false, commits: [] };
          updSnap.run(JSON.stringify(ov), r.id);
        }
        purgedHistory = true;
      }

      return next;
    });

    if (purgedHistory) {
      try {
        this.db.exec('VACUUM');
      } catch {
        // ignore
      }
    }
    return saved;
  }

  addAuthorizedWorktree(
    workspaceId: string,
    input: {
      rootPath: string;
      alias?: string;
      roleHint?: WorktreeRoleHint;
      allowContentRead?: boolean;
      allowDeliveryFiles?: boolean;
      primaryRepoInstanceId?: string | null;
      registryConstraint?: RegistryWorktreeConstraint;
    },
  ): { config: ProjectWorktreeConfig; added: AuthorizedWorktreeEntry; warning: string | null } {
    const preWs = this.getWorkspace(workspaceId);
    if (!preWs) throw new Error('workspace_not_found');
    if (preWs.workspaceKind !== 'project_p2') throw new Error('not_project_workspace');
    if (preWs.revoked) throw new Error('workspace_revoked');
    if (preWs.reauthRequired) throw new Error('reauth_required');

    const validated = validateSiblingWorktreeCandidate(
      input.rootPath,
      input.primaryRepoInstanceId ?? null,
    );
    if (input.registryConstraint) {
      const rc = input.registryConstraint;
      const matchesInstance =
        validated.isGitRepo &&
        validated.sameRepoInstance &&
        validated.repoInstanceId === rc.expectedRepoInstanceId;
      const matchesIdentity = rc.isMainWorktree
        ? validated.isMainWorktree
        : !validated.isMainWorktree && validated.adminId === rc.expectedAdminId;
      if (!matchesInstance || !matchesIdentity) {
        throw new ScopeSecurityError(
          'registry_worktree_mismatch',
          '登记条目指向的目录不属于同一 Git 仓库实例或双向工作树标识不匹配，已拒绝直接授权，请改用「手动选择目录添加…」。',
        );
      }
    }
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.workspaceKind !== 'project_p2') throw new Error('not_project_workspace');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const cfg = this.getWorktreeConfig(workspaceId);
      const normNew = process.platform === 'win32'
        ? normalize(validated.realRootPath).toLowerCase()
        : normalize(validated.realRootPath);

      // Check if primary root itself
      const normPrimary = process.platform === 'win32'
        ? normalize(ws.realRootPath).toLowerCase()
        : normalize(ws.realRootPath);
      if (normNew === normPrimary) {
        throw new Error('worktree_is_already_primary');
      }

      const now = nowIso();
      const existingIdx = cfg.authorizedWorktrees.findIndex((a) => {
        const na = process.platform === 'win32'
          ? normalize(a.realRootPath).toLowerCase()
          : normalize(a.realRootPath);
        return na === normNew;
      });

      const entry: AuthorizedWorktreeEntry =
        existingIdx >= 0
          ? {
              ...cfg.authorizedWorktrees[existingIdx],
              alias: input.alias?.trim() || cfg.authorizedWorktrees[existingIdx].alias,
              roleHint: input.roleHint ?? cfg.authorizedWorktrees[existingIdx].roleHint,
              allowContentRead: input.allowContentRead ?? cfg.authorizedWorktrees[existingIdx].allowContentRead,
              allowDeliveryFiles:
                input.allowDeliveryFiles ?? cfg.authorizedWorktrees[existingIdx].allowDeliveryFiles,
              expectedRepoInstanceId: validated.repoInstanceId,
              expectedAdminId: validated.adminId,
              reauthRequired: false,
            }
          : {
              worktreeKey: 'wt-' + randomUUID().slice(0, 8),
              alias: input.alias?.trim() || validated.suggestedAlias,
              rootPath: validated.rootPath,
              realRootPath: validated.realRootPath,
              expectedRepoInstanceId: validated.repoInstanceId,
              expectedAdminId: validated.adminId,
              roleHint: input.roleHint ?? 'other',
              allowContentRead: input.allowContentRead ?? true,
              allowDeliveryFiles: input.allowDeliveryFiles ?? cfg.allowDeliveryFiles,
              reauthRequired: false,
              authorizedAt: now,
            };

      if (existingIdx >= 0) cfg.authorizedWorktrees[existingIdx] = entry;
      else cfg.authorizedWorktrees.push(entry);

      cfg.updatedAt = now;
      const nextGen = ws.authGeneration + 1;
      this.db
        .prepare('UPDATE workspaces SET auth_generation = ?, updated_at = ? WHERE workspace_id = ?')
        .run(nextGen, now, workspaceId);
      this.db
        .prepare(
          `INSERT INTO project_worktree_configs(workspace_id, config_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET
             config_json = excluded.config_json,
             updated_at = excluded.updated_at`,
        )
        .run(workspaceId, JSON.stringify(cfg), now);

      return { config: cfg, added: entry, warning: validated.warning };
    });
  }

  private scrubRevokedSiblingTx(
    workspaceId: string,
    cfg: ProjectWorktreeConfig,
    target: AuthorizedWorktreeEntry,
    now: string,
  ): void {
    const worktreeKey = target.worktreeKey;
    cfg.authorizedWorktrees = (cfg.authorizedWorktrees ?? []).filter((a) => a.worktreeKey !== worktreeKey);
    cfg.manualDeliveryFiles = (cfg.manualDeliveryFiles ?? []).filter((mf) => mf.worktreeKey !== worktreeKey);
    if (cfg.viewingWorktreeKey === worktreeKey) cfg.viewingWorktreeKey = 'primary';
    if (cfg.formalBasisWorktreeKey === worktreeKey) cfg.formalBasisWorktreeKey = 'primary';
    cfg.updatedAt = now;

    // Clear revoked tree from tasks & capture deleted binding notes/IDs before deleting so snapshots are scrubbed without corrupting protocol fields!
    const doomedBindings = this.db
      .prepare('SELECT id, note FROM project_task_bindings WHERE workspace_id = ? AND worktree_key = ?')
      .all(workspaceId, worktreeKey) as { id: number; note: string }[];
    const doomedBindingIds = new Set(doomedBindings.map((b) => b.id));
    const doomedNotes = doomedBindings.map((b) => b.note).filter((n) => Boolean(n && n.length > 0));

    this.db
      .prepare(
        'UPDATE project_tasks SET formal_writer_worktree_key = NULL, updated_at = ? WHERE workspace_id = ? AND formal_writer_worktree_key = ?',
      )
      .run(now, workspaceId, worktreeKey);
    this.db
      .prepare('DELETE FROM project_task_bindings WHERE workspace_id = ? AND worktree_key = ?')
      .run(workspaceId, worktreeKey);

    const exactNeedles = [target.rootPath, target.realRootPath, worktreeKey, ...doomedNotes].filter(
      (s): s is string => Boolean(s && s.length > 0),
    );
    const aliasNeedle = target.alias?.trim() ?? '';
    const scrubProse = (text: string): string => {
      let out = text;
      for (const n of exactNeedles) {
        if (out.includes(n)) out = out.split(n).join('[已撤权工作树]');
      }
      if (aliasNeedle) {
        if (aliasNeedle.length >= 4) {
          if (out.includes(aliasNeedle)) out = out.split(aliasNeedle).join('[已撤权工作树]');
        } else if (out === aliasNeedle) {
          out = '[已撤权工作树]';
        }
      }
      return out;
    };

    const snapRows = this.db
      .prepare('SELECT id, overview_json FROM project_worktree_snapshots WHERE workspace_id = ?')
      .all(workspaceId) as { id: number; overview_json: string }[];
    const updSnap = this.db.prepare(
      'UPDATE project_worktree_snapshots SET overview_json = ? WHERE id = ?',
    );
    for (const row of snapRows) {
      const ov = parseJson<ProjectWorktreeOverview>(row.overview_json);
      ov.worktrees = ov.worktrees.filter((w) => w.worktreeKey !== worktreeKey);
      ov.bindings = (ov.bindings ?? []).filter(
        (b) => b.worktreeKey !== worktreeKey && !doomedBindingIds.has(b.id),
      );
      ov.deliveries = ov.deliveries.map((d) => {
        const touched =
          d.diskChecks.some((c) => c.worktreeKey === worktreeKey) ||
          d.matchedWorktreeKeys.includes(worktreeKey) ||
          (aliasNeedle.length >= 4 && d.coverageNote.includes(aliasNeedle));
        return {
          ...d,
          diskChecks: d.diskChecks.filter((c) => c.worktreeKey !== worktreeKey),
          matchedWorktreeKeys: d.matchedWorktreeKeys.filter((k) => k !== worktreeKey),
          coverageNote: touched ? '[已撤权工作树记录已移除]' : scrubProse(d.coverageNote),
        };
      });
      ov.deliveryByPackageType = {
        release: ov.deliveries.filter((d) => d.artifact.packageType === 'release'),
        testBuild: ov.deliveries.filter((d) => d.artifact.packageType === 'test_build'),
        other: ov.deliveries.filter(
          (d) => d.artifact.packageType !== 'release' && d.artifact.packageType !== 'test_build',
        ),
      };
      ov.relations = ov.relations
        .filter(
          (r) =>
            !r.targetId.includes(worktreeKey) &&
            !r.sourceId.includes(worktreeKey) &&
            ![...doomedBindingIds].some((id) => r.evidenceLocator === `binding#${id}`),
        )
        .map((r) => ({ ...r, note: scrubProse(r.note) }));
      ov.cluesOnly = ov.cluesOnly
        .filter((c) => !(aliasNeedle && (c.text === aliasNeedle || (aliasNeedle.length >= 4 && c.text.includes(aliasNeedle)))))
        .map((c) => ({ ...c, text: scrubProse(c.text), note: scrubProse(c.note) }));

      if (ov.viewingWorktreeKey === worktreeKey) {
        ov.viewingWorktreeKey = 'primary';
        ov.primarySummary.viewingLocationLabel = '[原位置已撤权]';
      } else {
        ov.primarySummary.viewingLocationLabel = scrubProse(ov.primarySummary.viewingLocationLabel);
      }
      if (ov.formalBasisWorktreeKey === worktreeKey) {
        ov.formalBasisWorktreeKey = 'primary';
      }
      if (ov.primarySummary.formalWriterWorktreeKey === worktreeKey) {
        ov.primarySummary.formalWriterWorktreeKey = null;
        ov.primarySummary.formalWriterLabel = '[已撤权工作树]';
      } else {
        ov.primarySummary.formalWriterLabel = scrubProse(ov.primarySummary.formalWriterLabel);
      }
      if (ov.primarySummary.formalWriterConflict) {
        ov.primarySummary.formalWriterConflict = scrubProse(ov.primarySummary.formalWriterConflict);
      }
      ov.primarySummary.uncommittedSummary = scrubProse(ov.primarySummary.uncommittedSummary);
      ov.primarySummary.relativeToMainlineSummary = scrubProse(ov.primarySummary.relativeToMainlineSummary);
      ov.primarySummary.latestDeliverySummary = scrubProse(ov.primarySummary.latestDeliverySummary);
      ov.primarySummary.minimalGaps = ov.primarySummary.minimalGaps.map(scrubProse);
      ov.primarySummary.nextUserDecisions = ov.primarySummary.nextUserDecisions.map(scrubProse);

      if (ov.primarySummary.recommendedVerifyPackage.worktreeKey === worktreeKey) {
        ov.primarySummary.recommendedVerifyPackage = {
          ...ov.primarySummary.recommendedVerifyPackage,
          worktreeKey: null,
          worktreeAlias: null,
          label: '[原位置已撤权]',
          basis: '[原位置已撤权]',
          unverifiedGaps: ov.primarySummary.recommendedVerifyPackage.unverifiedGaps.map(scrubProse),
        };
      } else {
        ov.primarySummary.recommendedVerifyPackage = {
          ...ov.primarySummary.recommendedVerifyPackage,
          label: scrubProse(ov.primarySummary.recommendedVerifyPackage.label),
          basis: scrubProse(ov.primarySummary.recommendedVerifyPackage.basis),
          unverifiedGaps: ov.primarySummary.recommendedVerifyPackage.unverifiedGaps.map(scrubProse),
        };
      }

      if (ov.handoffLocator.worktreeAlias === target.alias) {
        ov.handoffLocator.worktreeAlias = null;
        ov.handoffLocator.previewText = '[原位置已撤权，需重新核对]';
      } else {
        ov.handoffLocator.previewText = scrubProse(ov.handoffLocator.previewText);
      }
      ov.handoffLocator.gaps = ov.handoffLocator.gaps.map(scrubProse);
      ov.handoffLocator.verifiedDigests = ov.handoffLocator.verifiedDigests.filter(
        (v) => v.worktreeAlias !== target.alias,
      );

      ov.workflowReason = scrubProse(ov.workflowReason);
      for (const axisKey of [
        'versionComparison',
        'ownerDecision',
        'mainlineInclusion',
        'remoteVerification',
        'releaseStatus',
        'recoverableBackup',
      ] as const) {
        ov.statusAxes[axisKey].detail = scrubProse(ov.statusAxes[axisKey].detail);
      }
      if (ov.deliveredVsNow) {
        ov.deliveredVsNow = {
          ...ov.deliveredVsNow,
          summary: scrubProse(ov.deliveredVsNow.summary),
        };
      }
      ov.gaps = ov.gaps.map((g) => ({
        ...g,
        title: scrubProse(g.title),
        reason: scrubProse(g.reason),
        minimalAction: scrubProse(g.minimalAction),
      }));

      updSnap.run(JSON.stringify(ov), row.id);
    }
  }

  /**
   * Revokes a single authorized sibling worktree, recording durable ledger revocation,
   * invalidating pre-revocation backup metadata, and scrubbing its path, alias, bindings,
   * and derived prose from SQLite (with VACUUM) without corrupting surviving protocol fields!
   */
  revokeAuthorizedWorktree(workspaceId: string, worktreeKey: string): ProjectWorktreeConfig {
    if (worktreeKey === 'primary') {
      throw new Error('cannot_revoke_primary_via_sibling_method');
    }
    let ledgerEntry: RevokedWorktreeLedgerEntry | null = null;
    const updatedCfg = this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');

      const cfg = this.getWorktreeConfig(workspaceId);
      const target = cfg.authorizedWorktrees.find((a) => a.worktreeKey === worktreeKey);
      if (!target) throw new Error('authorized_worktree_not_found');

      const now = nowIso();
      ledgerEntry = {
        workspaceId,
        worktreeKey,
        realRootPathSha256: hashNormalizedRootPath(target.realRootPath),
        revokedAt: now,
      };

      this.scrubRevokedSiblingTx(workspaceId, cfg, target, now);

      const nextGen = ws.authGeneration + 1;
      this.db
        .prepare('UPDATE workspaces SET auth_generation = ?, updated_at = ? WHERE workspace_id = ?')
        .run(nextGen, now, workspaceId);
      this.db
        .prepare(
          `INSERT INTO project_worktree_configs(workspace_id, config_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET
             config_json = excluded.config_json,
             updated_at = excluded.updated_at`,
        )
        .run(workspaceId, JSON.stringify(cfg), now);

      // Pre-revocation backups still contain the revoked sibling path/records and must NOT satisfy backup_required!
      this.invalidateVerifiedBackupMetaTx();

      return cfg;
    });

    if (ledgerEntry) {
      recordWorktreeRevocationInLedger(this.dbPath, ledgerEntry);
    }

    try {
      this.db.exec('VACUUM');
    } catch {
      // ignore
    }
    return updatedCfg;
  }

  reauthorizeSiblingWorktree(
    workspaceId: string,
    worktreeKey: string,
    inputRootPath: string,
    primaryRepoInstanceId?: string | null,
  ): ProjectWorktreeConfig {
    // Check workspace & target existence BEFORE probing the filesystem!
    const preWs = this.getWorkspace(workspaceId);
    if (!preWs) throw new Error('workspace_not_found');
    if (preWs.revoked) throw new Error('workspace_revoked');
    if (preWs.reauthRequired) throw new Error('primary_workspace_reauth_required');
    const preCfg = this.getWorktreeConfig(workspaceId);
    if (!preCfg.authorizedWorktrees.some((a) => a.worktreeKey === worktreeKey)) {
      throw new Error('authorized_worktree_not_found');
    }

    const validated = validateSiblingWorktreeCandidate(inputRootPath, primaryRepoInstanceId ?? null);
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('primary_workspace_reauth_required');

      const cfg = this.getWorktreeConfig(workspaceId);
      const idx = cfg.authorizedWorktrees.findIndex((a) => a.worktreeKey === worktreeKey);
      if (idx < 0) throw new Error('authorized_worktree_not_found');

      const now = nowIso();
      cfg.authorizedWorktrees[idx] = {
        ...cfg.authorizedWorktrees[idx],
        rootPath: validated.rootPath,
        realRootPath: validated.realRootPath,
        expectedRepoInstanceId: validated.repoInstanceId,
        expectedAdminId: validated.adminId,
        reauthRequired: false,
      };
      cfg.updatedAt = now;

      const nextGen = ws.authGeneration + 1;
      this.db
        .prepare('UPDATE workspaces SET auth_generation = ?, updated_at = ? WHERE workspace_id = ?')
        .run(nextGen, now, workspaceId);
      this.db
        .prepare(
          `INSERT INTO project_worktree_configs(workspace_id, config_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET
             config_json = excluded.config_json,
             updated_at = excluded.updated_at`,
        )
        .run(workspaceId, JSON.stringify(cfg), now);

      return cfg;
    });
  }

  private mapWorktreeSnapshot(row: Record<string, unknown>): ProjectWorktreeSnapshot {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      authGeneration: Number(row.auth_generation),
      fingerprint: String(row.fingerprint),
      via: String(row.via) as CheckVia,
      evaluatorVersion: String(row.evaluator_version),
      createdAt: String(row.created_at),
      overview: parseJson<ProjectWorktreeOverview>(row.overview_json),
      sanitizedOnly: Number(row.sanitized_only ?? 0) === 1,
    };
  }

  applyWorktreeSnapshot(
    workspaceId: string,
    expectedAuthGeneration: number,
    via: CheckVia,
    evaluated: { ok: true; overview: ProjectWorktreeOverview; fingerprint: string } | { ok: false; reason: string },
  ): { added: boolean; discardedStaleGeneration: boolean; snapshot: ProjectWorktreeSnapshot | null; reason: string | null } {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (
        !ws ||
        ws.workspaceKind !== 'project_p2' ||
        ws.revoked ||
        ws.paused ||
        ws.reauthRequired ||
        ws.authGeneration !== expectedAuthGeneration
      ) {
        return {
          added: false,
          discardedStaleGeneration: true,
          snapshot: null,
          reason: ws?.reauthRequired ? 'reauth_required' : 'stale_or_revoked_generation',
        };
      }

      const lastSnap = this.getLatestWorktreeSnapshot(workspaceId);
      if (!evaluated.ok) {
        return {
          added: false,
          discardedStaleGeneration: false,
          snapshot: lastSnap,
          reason: evaluated.reason,
        };
      }

      if (
        lastSnap &&
        lastSnap.fingerprint === evaluated.fingerprint &&
        lastSnap.evaluatorVersion === WORKTREE_EVALUATOR_VERSION
      ) {
        return {
          added: false,
          discardedStaleGeneration: false,
          snapshot: lastSnap,
          reason: null,
        };
      }

      const now = nowIso();
      const ins = this.db
        .prepare(
          `INSERT INTO project_worktree_snapshots(
            workspace_id, auth_generation, fingerprint, via, evaluator_version, created_at, overview_json, sanitized_only
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          workspaceId,
          expectedAuthGeneration,
          evaluated.fingerprint,
          via,
          WORKTREE_EVALUATOR_VERSION,
          now,
          JSON.stringify(evaluated.overview),
        );
      const id = Number(ins.lastInsertRowid);
      const row = this.db
        .prepare('SELECT * FROM project_worktree_snapshots WHERE id = ?')
        .get(id) as Record<string, unknown>;
      return {
        added: true,
        discardedStaleGeneration: false,
        snapshot: this.mapWorktreeSnapshot(row),
        reason: null,
      };
    });
  }

  listWorktreeSnapshots(workspaceId: string): ProjectWorktreeSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM project_worktree_snapshots WHERE workspace_id = ? ORDER BY id ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapWorktreeSnapshot(r));
  }

  getLatestWorktreeSnapshot(workspaceId: string): ProjectWorktreeSnapshot | null {
    const row = this.db
      .prepare('SELECT * FROM project_worktree_snapshots WHERE workspace_id = ? ORDER BY id DESC LIMIT 1')
      .get(workspaceId) as Record<string, unknown> | undefined;
    return row ? this.mapWorktreeSnapshot(row) : null;
  }

  private mapTask(row: Record<string, unknown>): ProjectTaskRecord {
    return {
      taskId: String(row.task_id),
      workspaceId: String(row.workspace_id),
      projectTaskKey: String(row.project_task_key),
      title: String(row.title),
      deliveryGoal: String(row.delivery_goal),
      roundLabel: String(row.round_label),
      workflowMode: String(row.workflow_mode) as WorkflowMode,
      status: String(row.status) as ProjectTaskStatus,
      formalWriterWorktreeKey: row.formal_writer_worktree_key ? String(row.formal_writer_worktree_key) : null,
      formalWriterTool: row.formal_writer_tool ? String(row.formal_writer_tool) : null,
      formalWriterStopped: Number(row.formal_writer_stopped ?? 0) === 1,
      stopPoints: parseJson<string[]>(row.stop_points_json),
      origin: String(row.origin) as EpistemicLevel,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      archived: Number(row.archived ?? 0) === 1,
    };
  }

  listTasks(workspaceId: string): ProjectTaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM project_tasks WHERE workspace_id = ? ORDER BY updated_at DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  createTask(
    workspaceId: string,
    input: {
      projectTaskKey: string;
      title: string;
      deliveryGoal: string;
      roundLabel?: string;
      workflowMode?: WorkflowMode;
      status?: ProjectTaskStatus;
      formalWriterWorktreeKey?: string | null;
      formalWriterTool?: string | null;
      stopPoints?: string[];
      origin?: EpistemicLevel;
    },
  ): ProjectTaskRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const now = nowIso();
      const taskId = 'task-' + randomUUID().slice(0, 8);
      this.db
        .prepare(
          `INSERT INTO project_tasks(
            task_id, workspace_id, project_task_key, title, delivery_goal, round_label,
            workflow_mode, status, formal_writer_worktree_key, formal_writer_tool,
            formal_writer_stopped, stop_points_json, origin, created_at, updated_at, archived
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0)`,
        )
        .run(
          taskId,
          workspaceId,
          input.projectTaskKey.trim().slice(0, 80),
          input.title.trim().slice(0, 160),
          input.deliveryGoal.trim().slice(0, 500),
          (input.roundLabel ?? 'round-1').trim().slice(0, 64),
          input.workflowMode ?? 'unspecified',
          input.status ?? 'active',
          input.formalWriterWorktreeKey ?? null,
          input.formalWriterTool?.trim().slice(0, 80) ?? null,
          JSON.stringify((input.stopPoints ?? []).slice(0, 12)),
          input.origin ?? 'user_specified',
          now,
          now,
        );
      const row = this.db
        .prepare('SELECT * FROM project_tasks WHERE task_id = ?')
        .get(taskId) as Record<string, unknown>;
      return this.mapTask(row);
    });
  }

  handoffTaskWriter(
    workspaceId: string,
    input: {
      taskId: string;
      stopCurrentWriter?: boolean;
      newWriterWorktreeKey?: string | null;
      newWriterTool?: string | null;
      roundLabel?: string;
      status?: ProjectTaskStatus;
    },
  ): ProjectTaskRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const row = this.db
        .prepare('SELECT * FROM project_tasks WHERE workspace_id = ? AND task_id = ?')
        .get(workspaceId, input.taskId) as Record<string, unknown> | undefined;
      if (!row) throw new Error('task_not_found');
      const existing = this.mapTask(row);
      const now = nowIso();

      const nextStopped =
        input.newWriterWorktreeKey !== undefined && input.newWriterWorktreeKey !== null
          ? 0
          : input.stopCurrentWriter !== undefined
            ? input.stopCurrentWriter
              ? 1
              : 0
            : existing.formalWriterStopped
              ? 1
              : 0;
      const nextWriterKey =
        input.newWriterWorktreeKey !== undefined
          ? input.newWriterWorktreeKey
          : existing.formalWriterWorktreeKey;
      const nextTool =
        input.newWriterTool !== undefined ? input.newWriterTool : existing.formalWriterTool;
      const nextRound = input.roundLabel?.trim() || existing.roundLabel;
      const nextStatus = input.status ?? existing.status;

      // A handoff supersedes prior writing locations, not the task's other evidence.
      if (nextStopped || input.newWriterWorktreeKey !== undefined || nextRound !== existing.roundLabel) {
        this.db.prepare(
          `UPDATE project_task_bindings SET active = 0, updated_at = ?
           WHERE workspace_id = ? AND task_id = ? AND active = 1 AND action = 'track_round_here'`,
        ).run(now, workspaceId, input.taskId);
      }

      this.db
        .prepare(
          `UPDATE project_tasks
           SET formal_writer_worktree_key = ?, formal_writer_tool = ?,
               formal_writer_stopped = ?, round_label = ?, status = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(nextWriterKey, nextTool, nextStopped, nextRound, nextStatus, now, input.taskId);

      const updated = this.db
        .prepare('SELECT * FROM project_tasks WHERE task_id = ?')
        .get(input.taskId) as Record<string, unknown>;
      return this.mapTask(updated);
    });
  }

  private mapBinding(row: Record<string, unknown>): ProjectTaskBindingRecord {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      taskId: row.task_id ? String(row.task_id) : null,
      action: String(row.action) as TaskBindingAction,
      worktreeKey: row.worktree_key ? String(row.worktree_key) : null,
      commitOid: row.commit_oid ? String(row.commit_oid) : null,
      branchName: row.branch_name ? String(row.branch_name) : null,
      handoffPath: row.handoff_path ? String(row.handoff_path) : null,
      note: String(row.note),
      epistemicLevel: String(row.epistemic_level) as EpistemicLevel,
      active: Number(row.active ?? 1) === 1,
      supersededBy:
        row.superseded_by !== null && row.superseded_by !== undefined ? Number(row.superseded_by) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listTaskBindings(workspaceId: string): ProjectTaskBindingRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM project_task_bindings WHERE workspace_id = ? ORDER BY id DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapBinding(r));
  }

  saveTaskBinding(
    workspaceId: string,
    input: {
      taskId?: string | null;
      action: TaskBindingAction;
      worktreeKey?: string | null;
      commitOid?: string | null;
      branchName?: string | null;
      handoffPath?: string | null;
      note?: string;
      epistemicLevel?: EpistemicLevel;
      supersedesBindingId?: number | null;
    },
  ): ProjectTaskBindingRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const now = nowIso();
      const normHandoff = input.handoffPath ? normalizeRelativePath(input.handoffPath) : null;
      const commitOid =
        input.commitOid && /^[0-9a-f]{7,40}$/i.test(input.commitOid.trim())
          ? input.commitOid.trim().toLowerCase()
          : null;

      const ins = this.db
        .prepare(
          `INSERT INTO project_task_bindings(
            workspace_id, task_id, action, worktree_key, commit_oid, branch_name,
            handoff_path, note, epistemic_level, active, superseded_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
        )
        .run(
          workspaceId,
          input.taskId ?? null,
          input.action,
          input.worktreeKey ?? null,
          commitOid,
          input.branchName?.trim().slice(0, 160) ?? null,
          normHandoff,
          (input.note ?? '').trim().slice(0, 1000),
          input.epistemicLevel ?? 'user_specified',
          now,
          now,
        );
      const newId = Number(ins.lastInsertRowid);

      if (input.supersedesBindingId) {
        this.db
          .prepare(
            'UPDATE project_task_bindings SET active = 0, superseded_by = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
          )
          .run(newId, now, workspaceId, input.supersedesBindingId);
      }

      // If `correct_binding` on a task, supersede prior active track_round_here bindings for that task cleanly!
      if (input.action === 'correct_binding' && input.taskId) {
        this.db
          .prepare(
            "UPDATE project_task_bindings SET active = 0, superseded_by = ?, updated_at = ? WHERE workspace_id = ? AND task_id = ? AND id != ? AND active = 1 AND action = 'track_round_here'",
          )
          .run(newId, now, workspaceId, input.taskId, newId);
        if (input.worktreeKey) {
          this.db
            .prepare(
              'UPDATE project_tasks SET formal_writer_worktree_key = ?, formal_writer_stopped = 0, updated_at = ? WHERE workspace_id = ? AND task_id = ?',
            )
            .run(input.worktreeKey, now, workspaceId, input.taskId);
        }
      }

      const created = this.db
        .prepare('SELECT * FROM project_task_bindings WHERE id = ?')
        .get(newId) as Record<string, unknown>;
      return this.mapBinding(created);
    });
  }

  undoTaskBinding(workspaceId: string, bindingId: number): ProjectTaskBindingRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const row = this.db
        .prepare('SELECT * FROM project_task_bindings WHERE workspace_id = ? AND id = ?')
        .get(workspaceId, bindingId) as Record<string, unknown> | undefined;
      if (!row) throw new Error('binding_not_found');

      const now = nowIso();
      this.db
        .prepare('UPDATE project_task_bindings SET active = 0, updated_at = ? WHERE id = ?')
        .run(now, bindingId);
      const updated = this.db
        .prepare('SELECT * FROM project_task_bindings WHERE id = ?')
        .get(bindingId) as Record<string, unknown>;
      return this.mapBinding(updated);
    });
  }

  private mapCandidate(row: Record<string, unknown>): ProjectCandidateRecord {
    return {
      candidateId: String(row.candidate_id),
      workspaceId: String(row.workspace_id),
      taskId: row.task_id ? String(row.task_id) : null,
      roundLabel: String(row.round_label),
      candidateLabel: String(row.candidate_label),
      revisionLabel: String(row.revision_label),
      ruleVersion: row.rule_version ? String(row.rule_version) : null,
      baselineCommit: row.baseline_commit ? String(row.baseline_commit) : null,
      frozenCodeCommit: row.frozen_code_commit ? String(row.frozen_code_commit) : null,
      workingCopyScope: String(row.working_copy_scope),
      integrationCommit: row.integration_commit ? String(row.integration_commit) : null,
      handoffCommit: row.handoff_commit ? String(row.handoff_commit) : null,
      signoffOrArchiveCommit: row.signoff_or_archive_commit ? String(row.signoff_or_archive_commit) : null,
      buildInputs: parseNullableJson<DeliveryBuildInputs>(row.build_inputs_json),
      artifacts: parseJson<DeliveryArtifactSpec[]>(row.artifacts_json),
      ownerDecision: parseNullableJson<DeliveryOwnerDecision>(row.owner_decision_json),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listCandidates(workspaceId: string): ProjectCandidateRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM project_candidates WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapCandidate(r));
  }

  freezeCandidate(
    workspaceId: string,
    input: {
      taskId?: string | null;
      roundLabel: string;
      candidateLabel: string;
      revisionLabel?: string;
      ruleVersion?: string | null;
      baselineCommit?: string | null;
      frozenCodeCommit?: string | null;
      workingCopyScope?: string;
      integrationCommit?: string | null;
      handoffCommit?: string | null;
      signoffOrArchiveCommit?: string | null;
      buildInputs?: DeliveryBuildInputs | null;
      artifacts?: DeliveryArtifactSpec[];
      ownerDecision?: DeliveryOwnerDecision | null;
    },
  ): ProjectCandidateRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const now = nowIso();
      const candidateId = 'cand-' + randomUUID().slice(0, 8);
      const normArtifacts = (input.artifacts ?? []).map((a) => ({
        ...a,
        relativePath: normalizeRelativePath(a.relativePath),
        expectedSha256:
          a.expectedSha256 && /^[0-9a-f]{64}$/i.test(a.expectedSha256.trim())
            ? a.expectedSha256.trim().toLowerCase()
            : null,
      }));
      const normHex = (v: string | null | undefined) =>
        v && /^[0-9a-f]{7,40}$/i.test(v.trim()) ? v.trim().toLowerCase() : null;

      this.db
        .prepare(
          `INSERT INTO project_candidates(
            candidate_id, workspace_id, task_id, round_label, candidate_label, revision_label,
            rule_version, baseline_commit, frozen_code_commit, working_copy_scope,
            integration_commit, handoff_commit, signoff_or_archive_commit,
            build_inputs_json, artifacts_json, owner_decision_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          candidateId,
          workspaceId,
          input.taskId ?? null,
          input.roundLabel.trim().slice(0, 64),
          input.candidateLabel.trim().slice(0, 120),
          (input.revisionLabel ?? 'rev 1').trim().slice(0, 64),
          input.ruleVersion?.trim().slice(0, 80) ?? null,
          normHex(input.baselineCommit),
          normHex(input.frozenCodeCommit),
          (input.workingCopyScope ?? 'clean').trim().slice(0, 120),
          normHex(input.integrationCommit),
          normHex(input.handoffCommit),
          normHex(input.signoffOrArchiveCommit),
          input.buildInputs ? JSON.stringify(input.buildInputs) : null,
          JSON.stringify(normArtifacts),
          input.ownerDecision ? JSON.stringify(input.ownerDecision) : null,
          now,
          now,
        );
      const row = this.db
        .prepare('SELECT * FROM project_candidates WHERE candidate_id = ?')
        .get(candidateId) as Record<string, unknown>;
      return this.mapCandidate(row);
    });
  }

  private mapDeliveryRun(row: Record<string, unknown>): DeliveryRunRecord {
    return {
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      candidateId: row.candidate_id ? String(row.candidate_id) : null,
      projectNs: String(row.project_ns),
      sourceNs: String(row.source_ns),
      runId: row.run_id ? String(row.run_id) : null,
      batchId: row.batch_id ? String(row.batch_id) : null,
      contentSha256: String(row.content_sha256),
      loadedArtifacts: parseJson<string[]>(row.loaded_artifacts_json),
      verdict: String(row.verdict) as DeliveryRunRecord['verdict'],
      method: String(row.method) as DeliveryRunRecord['method'],
      forwardedBy: parseJson<string[]>(row.forwarded_by_json),
      importCount: Number(row.import_count ?? 1),
      worktreeReusePermitted: Number(row.worktree_reuse_permitted ?? 0) === 1,
      scopeNote: String(row.scope_note),
      conflictFlag: Number(row.conflict_flag ?? 0) === 1,
      conflictDetail: row.conflict_detail ? String(row.conflict_detail) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listDeliveryRuns(workspaceId: string): DeliveryRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM project_delivery_runs WHERE workspace_id = ? ORDER BY id ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map((r) => this.mapDeliveryRun(r));
  }

  /**
   * Records a delivery verification run strictly adhering to `docs/review-contract.md`:
   * - Same (projectNs, sourceNs, runId, batchId) + same contentSha256 -> increments importCount & adds forwardedBy WITHOUT creating a new run!
   * - Same (projectNs, sourceNs, runId, batchId) + different contentSha256 -> preserves BOTH variants & marks conflict_flag = 1!
   * - Different runId with same contentSha256 -> separate runs!
   * - Missing runId or batchId -> stored with missing-identity pending note!
   */
  recordDeliveryRun(workspaceId: string, input: DeliveryRunInput): DeliveryRunRecord {
    return this.withImmediateTx(() => {
      const ws = this.getWorkspace(workspaceId);
      if (!ws) throw new Error('workspace_not_found');
      if (ws.revoked) throw new Error('workspace_revoked');
      if (ws.reauthRequired) throw new Error('reauth_required');

      const now = nowIso();
      const projectNs = input.projectNs.trim().slice(0, 100);
      const sourceNs = input.sourceNs.trim().slice(0, 100);
      const runId = input.runId?.trim().slice(0, 120) || null;
      const batchId = input.batchId?.trim().slice(0, 120) || null;
      const contentSha = input.contentSha256.trim().toLowerCase();
      const loaded = input.loadedArtifacts.map((x) => x.trim().toLowerCase()).filter(Boolean);
      const forwarders = input.forwardedBy.map((x) => x.trim()).filter(Boolean);

      if (runId && batchId) {
        const sameIdRows = this.db
          .prepare(
            'SELECT * FROM project_delivery_runs WHERE workspace_id = ? AND project_ns = ? AND source_ns = ? AND run_id = ? AND batch_id = ?',
          )
          .all(workspaceId, projectNs, sourceNs, runId, batchId) as Record<string, unknown>[];

        const evidence = runEvidenceKey({ contentSha256: contentSha, verdict: input.verdict, loadedArtifacts: loaded });
        const exactMatch = sameIdRows.find((r) => {
          const mapped = this.mapDeliveryRun(r);
          if (runEvidenceKey(mapped) !== evidence) return false;
          // Preserve distinct cross-tree permission declarations rather than silently discarding them.
          if (mapped.worktreeReusePermitted !== Boolean(input.worktreeReusePermitted)) return false;
          if (mapped.candidateId && input.candidateId && mapped.candidateId !== input.candidateId) return false;
          return true;
        });
        if (exactMatch) {
          const prevForwarders = parseJson<string[]>(exactMatch.forwarded_by_json);
          const mergedForwarders = [...new Set([...prevForwarders, ...forwarders])];
          const nextCount = Number(exactMatch.import_count ?? 1) + 1;
          const nextCandidateId = (exactMatch.candidate_id as string | null) ?? input.candidateId ?? null;
          this.db
            .prepare(
              'UPDATE project_delivery_runs SET candidate_id = ?, forwarded_by_json = ?, import_count = ?, updated_at = ? WHERE id = ?',
            )
            .run(nextCandidateId, JSON.stringify(mergedForwarders), nextCount, now, Number(exactMatch.id));
          const updated = this.db
            .prepare('SELECT * FROM project_delivery_runs WHERE id = ?')
            .get(Number(exactMatch.id)) as Record<string, unknown>;
          return this.mapDeliveryRun(updated);
        }

        // Preserve all conflicting evidence, including contradictory verdicts for a stated digest.
        // Same identity + same evidence key with only differing cross-tree permission is NOT a content/verdict conflict.
        const hasIdentityCollision = sameIdRows.some((r) => runEvidenceKey(this.mapDeliveryRun(r)) !== evidence);
        const conflictDetail = hasIdentityCollision
          ? `同身份运行 (${projectNs}/${sourceNs}/${runId}/${batchId}) 的内容摘要、运行结论或加载记录冲突，已隔离。`
          : null;
        if (hasIdentityCollision) {
          this.db
            .prepare(
              'UPDATE project_delivery_runs SET conflict_flag = 1, conflict_detail = ?, updated_at = ? WHERE workspace_id = ? AND project_ns = ? AND source_ns = ? AND run_id = ? AND batch_id = ?',
            )
            .run(conflictDetail, now, workspaceId, projectNs, sourceNs, runId, batchId);
        }

        const ins = this.db
          .prepare(
            `INSERT INTO project_delivery_runs(
              workspace_id, candidate_id, project_ns, source_ns, run_id, batch_id,
              content_sha256, loaded_artifacts_json, verdict, method, forwarded_by_json,
              import_count, worktree_reuse_permitted, scope_note, conflict_flag, conflict_detail,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            workspaceId,
            input.candidateId ?? null,
            projectNs,
            sourceNs,
            runId,
            batchId,
            contentSha,
            JSON.stringify(loaded),
            input.verdict,
            input.method,
            JSON.stringify(forwarders),
            input.worktreeReusePermitted ? 1 : 0,
            input.scopeNote.trim().slice(0, 500),
            hasIdentityCollision ? 1 : 0,
            conflictDetail,
            now,
            now,
          );
        const created = this.db
          .prepare('SELECT * FROM project_delivery_runs WHERE id = ?')
          .get(Number(ins.lastInsertRowid)) as Record<string, unknown>;
        return this.mapDeliveryRun(created);
      }

      // Missing runId or batchId -> store as pending without merging!
      const ins = this.db
        .prepare(
          `INSERT INTO project_delivery_runs(
            workspace_id, candidate_id, project_ns, source_ns, run_id, batch_id,
            content_sha256, loaded_artifacts_json, verdict, method, forwarded_by_json,
            import_count, worktree_reuse_permitted, scope_note, conflict_flag, conflict_detail,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?)`,
        )
        .run(
          workspaceId,
          input.candidateId ?? null,
          projectNs,
          sourceNs,
          runId,
          batchId,
          contentSha,
          JSON.stringify(loaded),
          input.verdict,
          input.method,
          JSON.stringify(forwarders),
          input.worktreeReusePermitted ? 1 : 0,
          input.scopeNote.trim().slice(0, 500),
          '缺少运行 ID 或批次号，暂存待核',
          now,
          now,
        );
      const created = this.db
        .prepare('SELECT * FROM project_delivery_runs WHERE id = ?')
        .get(Number(ins.lastInsertRowid)) as Record<string, unknown>;
      return this.mapDeliveryRun(created);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
