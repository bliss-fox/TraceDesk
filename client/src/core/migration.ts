import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeManualMappings, validateProjectAllowedPaths } from './project-scope.js';
import { normalizeForCompare, sha256 } from './scope.js';
import {
  EVALUATOR_VERSION,
  SCHEMA_VERSION,
  type BackupManifest,
  type LegacyEvidenceImportPreview,
  type LegacyEvidenceImportProjectPreview,
  type LegacyEvidenceImportResult,
  type LegacyVerdict,
  type ManualDocMapping,
  type ProjectScopeConfig,
  type RunLinkRepairReason,
  type TaskStatus,
} from './types.js';

export const MAX_BACKUP_BYTES = 512 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 256 * 1024;

// Allowlist covering schema v5 tables (including read-only legacy archive & repair audit tables)
// plus legacy v1–v3 tables accepted during backup/source inspection before migration cleans them up.
export const ALLOWED_SQLITE_TABLES = new Set<string>([
  'meta',
  'app_settings',
  'workspaces',
  'project_snapshots',
  'project_snapshot_blobs',
  'collection_checks',
  'tasks',
  'decisions',
  'decision_acknowledgements',
  'verification_runs',
  'run_link_repairs',
  'legacy_candidates_archive',
  'legacy_runs_archive',
  'sqlite_sequence',
  // Legacy v1–v3 tables accepted during preflight/backup inspection before staged migration archives & drops them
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

export const LEGACY_OBSOLETE_TABLES = [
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

export type MigrationSimulateFailureStage =
  | 'preflight_backup'
  | 'before_convert'
  | 'during_convert'
  | 'before_swap';

export type MigrationPreflightOptions = {
  preUpgradeBackupDir?: string;
  appVersion?: string;
  electronVersion?: string | null;
  simulateFailureAt?: MigrationSimulateFailureStage;
};

export type MigrationPreflightResult = {
  migrated: boolean;
  sourceSchemaVersion: number;
  preUpgradeBackupPath: string | null;
  preUpgradeManifestPath: string | null;
  preUpgradeManifest: BackupManifest | null;
};

function nowIso(): string {
  return new Date().toISOString();
}

export function escapeSqlString(val: string): string {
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

export function normalizeLegacyScopeJson(
  raw: unknown,
  legacyRetainSanitized?: unknown,
): ProjectScopeConfig {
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
        : legacyRetainSanitized !== undefined
          ? Number(legacyRetainSanitized) === 1
          : true;
  return { allowedPaths, manualMappings, allowGit, allowRetainHistory };
}

export function streamHashAndOptionalCopy(
  srcPath: string,
  destPath?: string,
): { sha256: string; sizeBytes: number } {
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

export function readBoundedManifestJson(manifestPath: string): BackupManifest {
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

export function tableExistsOnDb(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | undefined;
  return Boolean(row);
}

export function getTableColumnsOnDb(db: DatabaseSync, name: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

export function countTableIfExists(db: DatabaseSync, name: string): number {
  if (!tableExistsOnDb(db, name)) return 0;
  return Number((db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get() as { c: number }).c);
}

export function detectSqliteSchemaVersion(db: DatabaseSync): number {
  if (tableExistsOnDb(db, 'meta')) {
    const row = db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    if (row) {
      const parsed = Number(row.value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`invalid_schema_version:${row.value}`);
      }
      return parsed;
    }
  }
  if (tableExistsOnDb(db, 'workspaces')) {
    return 1;
  }
  return 0;
}

export function verifySqliteAllowlistAndIntegrity(
  sqlitePath: string,
  expectedSchemaVersion?: number,
): { ok: true; actualSchemaVersion: number } | { ok: false; reason: string } {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (integrity.integrity_check !== 'ok') {
      return { ok: false, reason: `integrity_failed:${integrity.integrity_check}` };
    }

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

    const actualSchemaVersion = detectSqliteSchemaVersion(db);
    if (expectedSchemaVersion !== undefined && actualSchemaVersion !== expectedSchemaVersion) {
      return {
        ok: false,
        reason: `schema_version_mismatch:${actualSchemaVersion}:${expectedSchemaVersion}`,
      };
    }
    return { ok: true, actualSchemaVersion };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    db.close();
  }
}

export function verifyBackupPair(
  backupPath: string,
  manifestPath: string,
): { ok: true; manifest: BackupManifest } | { ok: false; reason: string } {
  try {
    if (!existsSync(backupPath) || !existsSync(manifestPath)) {
      return { ok: false, reason: 'backup_or_manifest_missing' };
    }
    const manifest = readBoundedManifestJson(manifestPath);
    if (!Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion < 1 || manifest.schemaVersion > SCHEMA_VERSION) {
      return { ok: false, reason: `unsupported_schema_version:${manifest.schemaVersion}` };
    }
    const { sha256: actualSha } = streamHashAndOptionalCopy(backupPath);
    if (actualSha !== manifest.dbSha256) return { ok: false, reason: 'backup_sha256_mismatch' };
    const check = verifySqliteAllowlistAndIntegrity(backupPath, manifest.schemaVersion);
    if (!check.ok) return check;
    return { ok: true, manifest };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function createVerifiedConsistentBackup(input: {
  sourceDb?: DatabaseSync;
  sourceDbPath?: string;
  backupDir: string;
  filePrefix: string;
  appVersion: string;
  electronVersion: string | null;
}): { backupPath: string; manifestPath: string; manifest: BackupManifest } {
  mkdirSync(input.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `${input.filePrefix}-${stamp}-${randomUUID().slice(0, 6)}`;
  const partPath = join(input.backupDir, `${baseName}.sqlite.part`);
  const backupPath = join(input.backupDir, `${baseName}.sqlite`);
  const manifestPath = join(input.backupDir, `${baseName}.manifest.json`);

  if (existsSync(partPath)) rmSync(partPath, { force: true });

  if (input.sourceDb) {
    input.sourceDb.exec(`VACUUM INTO '${escapeSqlString(partPath)}'`);
  } else if (input.sourceDbPath) {
    let roDb: DatabaseSync | null = null;
    try {
      roDb = new DatabaseSync(input.sourceDbPath, { readOnly: true });
      roDb.exec(`VACUUM INTO '${escapeSqlString(partPath)}'`);
    } catch (roErr) {
      if (roDb) {
        try { roDb.close(); } catch { /* ignore */ }
        roDb = null;
      }
      if (existsSync(partPath)) {
        try { rmSync(partPath, { force: true }); } catch { /* ignore */ }
      }
      // Only fall back to non-readOnly open when a WAL sidecar prevents readOnly VACUUM INTO.
      if (existsSync(`${input.sourceDbPath}-wal`)) {
        const walDb = new DatabaseSync(input.sourceDbPath);
        try {
          walDb.exec(`VACUUM INTO '${escapeSqlString(partPath)}'`);
        } finally {
          walDb.close();
        }
      } else {
        throw roErr;
      }
    } finally {
      if (roDb) {
        try { roDb.close(); } catch { /* ignore */ }
      }
    }
  } else {
    throw new Error('backup_source_required');
  }

  let checkDb: DatabaseSync | null = null;
  let manifest: BackupManifest;
  try {
    const allowCheck = verifySqliteAllowlistAndIntegrity(partPath);
    if (!allowCheck.ok) {
      throw new Error(`backup_verification_failed:${allowCheck.reason}`);
    }
    const actualSchemaVersion = allowCheck.actualSchemaVersion;
    if (actualSchemaVersion < 1) {
      throw new Error(`backup_unexpected_schema_version:${actualSchemaVersion}`);
    }

    checkDb = new DatabaseSync(partPath, { readOnly: true });
    const sqliteVer = (checkDb.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
    const journalMode = (checkDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
    const evalRow = tableExistsOnDb(checkDb, 'meta')
      ? (checkDb.prepare("SELECT value FROM meta WHERE key = 'evaluator_version'").get() as { value: string } | undefined)
      : undefined;

    const wsCount = countTableIfExists(checkDb, 'workspaces');
    const snapCount = countTableIfExists(checkDb, 'project_snapshots');
    const taskCount = tableExistsOnDb(checkDb, 'tasks')
      ? countTableIfExists(checkDb, 'tasks')
      : countTableIfExists(checkDb, 'project_tasks');
    const decCount = countTableIfExists(checkDb, 'decisions');
    const runCount = tableExistsOnDb(checkDb, 'verification_runs')
      ? countTableIfExists(checkDb, 'verification_runs')
      : countTableIfExists(checkDb, 'project_delivery_runs');
    const legacyCandidateCount = tableExistsOnDb(checkDb, 'legacy_candidates_archive')
      ? countTableIfExists(checkDb, 'legacy_candidates_archive')
      : countTableIfExists(checkDb, 'project_candidates');
    const legacyRunCount = tableExistsOnDb(checkDb, 'legacy_runs_archive')
      ? countTableIfExists(checkDb, 'legacy_runs_archive')
      : countTableIfExists(checkDb, 'project_delivery_runs');
    const runLinkRepairCount = countTableIfExists(checkDb, 'run_link_repairs');
    checkDb.close();
    checkDb = null;

    renameSync(partPath, backupPath);
    const dbSha256 = streamHashAndOptionalCopy(backupPath).sha256;
    const verifiedAt = nowIso();

    manifest = {
      schemaVersion: actualSchemaVersion,
      evaluatorVersion: evalRow?.value ?? EVALUATOR_VERSION,
      appVersion: input.appVersion,
      electronVersion: input.electronVersion,
      nodeVersion: process.versions.node,
      sqliteVersion: sqliteVer,
      journalMode,
      createdAt: verifiedAt,
      verifiedAt,
      backupFile: `${baseName}.sqlite`,
      dbSha256,
      workspaceCount: wsCount,
      snapshotCount: snapCount,
      taskCount,
      decisionCount: decCount,
      runCount,
      legacyCandidateCount,
      legacyRunCount,
      runLinkRepairCount,
      integrityCheck: 'ok',
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const verified = verifyBackupPair(backupPath, manifestPath);
    if (!verified.ok) {
      throw new Error(`backup_self_verify_failed:${verified.reason}`);
    }
    return { backupPath, manifestPath, manifest };
  } catch (err) {
    if (checkDb) {
      try { checkDb.close(); } catch { /* ignore */ }
    }
    for (const p of [partPath, backupPath, manifestPath]) {
      if (existsSync(p)) {
        try { rmSync(p, { force: true }); } catch { /* ignore */ }
      }
    }
    throw err;
  }
}

export function normalizeLegacyVerdict(raw: unknown): LegacyVerdict {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'pass' || s === 'passed') return 'pass';
  if (s === 'fail' || s === 'failed') return 'fail';
  if (s === 'blocked') return 'blocked';
  return 'unverified';
}

export function makeLegacyCandidateArchiveId(workspaceId: string, candidateId: string): string {
  return `${workspaceId}:${candidateId}`;
}

export function makeLegacyRunArchiveId(parts: {
  workspaceId: string;
  sourceTable: string;
  originalRowId: number | null;
  candidateId: string | null;
  projectNs: string;
  sourceNs: string;
  runId: string | null;
  batchId: string | null;
  contentSha256: string;
  originalVerdict: LegacyVerdict;
  method: string;
  originalCreatedAt: string;
}): string {
  return `leg-${sha256(
    JSON.stringify([
      parts.workspaceId,
      parts.sourceTable,
      parts.originalRowId,
      parts.candidateId,
      parts.projectNs,
      parts.sourceNs,
      parts.runId,
      parts.batchId,
      parts.contentSha256,
      parts.originalVerdict,
      parts.method,
      parts.originalCreatedAt,
    ]),
  ).slice(0, 24)}`;
}

export function ensureV5CoreTables(db: DatabaseSync): void {
  db.exec(`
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
      baseline_snapshot_ids_json TEXT NOT NULL DEFAULT '{}',
      revisit_reason TEXT,
      revisit_snapshot_id INTEGER,
      revisit_baseline_snapshot_ids_json TEXT NOT NULL DEFAULT '{}',
      revisit_baseline_digests_json TEXT NOT NULL DEFAULT '{}',
      revisit_trigger_digests_json TEXT NOT NULL DEFAULT '{}',
      changed_linked_files_json TEXT NOT NULL DEFAULT '[]',
      last_acknowledged_at TEXT,
      last_acknowledgement_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_decisions_ws ON decisions(workspace_id, updated_at);

    CREATE TABLE IF NOT EXISTS decision_acknowledgements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      decision_id TEXT NOT NULL,
      action TEXT NOT NULL,
      reason TEXT NOT NULL,
      previous_status TEXT NOT NULL,
      new_status TEXT NOT NULL,
      baseline_digests_json TEXT NOT NULL,
      revisit_snapshot_id INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      FOREIGN KEY(decision_id) REFERENCES decisions(decision_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_dec_acks_ws ON decision_acknowledgements(workspace_id, decision_id, id);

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

    CREATE TABLE IF NOT EXISTS run_link_repairs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      invalid_resolved_by_run_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      repaired_at TEXT NOT NULL,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_run_link_repairs_ws ON run_link_repairs(workspace_id, id);

    CREATE TABLE IF NOT EXISTS legacy_candidates_archive (
      archive_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      task_id TEXT,
      round_label TEXT NOT NULL DEFAULT '',
      candidate_label TEXT NOT NULL DEFAULT '',
      revision_label TEXT NOT NULL DEFAULT '',
      rule_version TEXT,
      baseline_commit TEXT,
      frozen_code_commit TEXT,
      working_copy_scope TEXT NOT NULL DEFAULT '',
      integration_commit TEXT,
      handoff_commit TEXT,
      signoff_or_archive_commit TEXT,
      build_inputs_json TEXT,
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      owner_decision_json TEXT,
      source_schema_version INTEGER NOT NULL,
      archived_at TEXT NOT NULL,
      original_created_at TEXT NOT NULL,
      original_updated_at TEXT NOT NULL,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_legacy_candidates_ws ON legacy_candidates_archive(workspace_id, original_updated_at);

    CREATE TABLE IF NOT EXISTS legacy_runs_archive (
      archive_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      source_table TEXT NOT NULL,
      original_row_id INTEGER,
      candidate_id TEXT,
      candidate_label TEXT,
      revision_label TEXT,
      project_ns TEXT NOT NULL DEFAULT '',
      source_ns TEXT NOT NULL DEFAULT '',
      run_id TEXT,
      batch_id TEXT,
      content_sha256 TEXT NOT NULL DEFAULT '',
      loaded_artifacts_json TEXT NOT NULL DEFAULT '[]',
      original_verdict TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT '',
      forwarded_by_json TEXT NOT NULL DEFAULT '[]',
      import_count INTEGER NOT NULL DEFAULT 1,
      worktree_reuse_permitted INTEGER NOT NULL DEFAULT 0,
      scope_note TEXT NOT NULL DEFAULT '',
      conflict_flag INTEGER NOT NULL DEFAULT 0,
      conflict_detail TEXT,
      source_schema_version INTEGER NOT NULL,
      archived_at TEXT NOT NULL,
      original_created_at TEXT NOT NULL,
      original_updated_at TEXT NOT NULL,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_legacy_runs_ws ON legacy_runs_archive(workspace_id, original_created_at);
  `);
}

type LegacyExtractedCandidate = {
  archiveId: string;
  workspaceId: string;
  candidateId: string;
  taskId: string | null;
  roundLabel: string;
  candidateLabel: string;
  revisionLabel: string;
  ruleVersion: string | null;
  baselineCommit: string | null;
  frozenCodeCommit: string | null;
  workingCopyScope: string;
  integrationCommit: string | null;
  handoffCommit: string | null;
  signoffOrArchiveCommit: string | null;
  buildInputsJson: string | null;
  artifactsJson: string;
  ownerDecisionJson: string | null;
  sourceSchemaVersion: number;
  originalCreatedAt: string;
  originalUpdatedAt: string;
};

type LegacyExtractedRun = {
  archiveId: string;
  workspaceId: string;
  sourceTable: string;
  originalRowId: number | null;
  candidateId: string | null;
  candidateLabel: string | null;
  revisionLabel: string | null;
  projectNs: string;
  sourceNs: string;
  runId: string | null;
  batchId: string | null;
  contentSha256: string;
  loadedArtifactsJson: string;
  originalVerdict: LegacyVerdict;
  method: string;
  forwardedByJson: string;
  importCount: number;
  worktreeReusePermitted: number;
  scopeNote: string;
  conflictFlag: number;
  conflictDetail: string | null;
  sourceSchemaVersion: number;
  originalCreatedAt: string;
  originalUpdatedAt: string;
};

function extractLegacyWorkspaceFilter(db: DatabaseSync): {
  keptRows: Record<string, unknown>[];
  keptIds: Set<string>;
  retainHistoryByWs: Map<string, boolean>;
} {
  const wsCols = getTableColumnsOnDb(db, 'workspaces');
  const hasKind = wsCols.has('workspace_kind');
  const hasRevoked = wsCols.has('revoked');
  const hasRetainSanitized = wsCols.has('retain_sanitized');
  const rows = db.prepare('SELECT * FROM workspaces').all() as Record<string, unknown>[];
  const keptRows = rows.filter((r) => {
    if (hasRevoked && Number(r.revoked) === 1) return false;
    if (hasKind && String(r.workspace_kind) === 'synthetic_p1') return false;
    return typeof r.real_root_path === 'string' && r.real_root_path.length > 0;
  });
  const keptIds = new Set<string>();
  const retainHistoryByWs = new Map<string, boolean>();
  for (const r of keptRows) {
    const wsId = String(r.workspace_id);
    keptIds.add(wsId);
    const scope = normalizeLegacyScopeJson(
      r.project_scope_json,
      hasRetainSanitized ? r.retain_sanitized : undefined,
    );
    retainHistoryByWs.set(wsId, scope.allowRetainHistory);
  }
  return { keptRows, keptIds, retainHistoryByWs };
}

function extractLegacyArchiveRecordsFromDb(
  db: DatabaseSync,
  sourceVersion: number,
  keptIds: Set<string>,
): { candidates: LegacyExtractedCandidate[]; runs: LegacyExtractedRun[] } {
  const candidates: LegacyExtractedCandidate[] = [];
  const candidateMetaMap = new Map<string, { candidateLabel: string; revisionLabel: string }>();

  if (tableExistsOnDb(db, 'legacy_candidates_archive')) {
    const rows = db.prepare('SELECT * FROM legacy_candidates_archive').all() as Record<string, unknown>[];
    for (const r of rows) {
      const wsId = String(r.workspace_id ?? '');
      if (!keptIds.has(wsId)) continue;
      const candId = String(r.candidate_id ?? '');
      const candLabel = String(r.candidate_label ?? '');
      const revLabel = String(r.revision_label ?? '');
      candidateMetaMap.set(`${wsId}:${candId}`, { candidateLabel: candLabel, revisionLabel: revLabel });
      candidates.push({
        archiveId: String(r.archive_id ?? makeLegacyCandidateArchiveId(wsId, candId)),
        workspaceId: wsId,
        candidateId: candId,
        taskId: (r.task_id as string | null) ?? null,
        roundLabel: String(r.round_label ?? ''),
        candidateLabel: candLabel,
        revisionLabel: revLabel,
        ruleVersion: (r.rule_version as string | null) ?? null,
        baselineCommit: (r.baseline_commit as string | null) ?? null,
        frozenCodeCommit: (r.frozen_code_commit as string | null) ?? null,
        workingCopyScope: String(r.working_copy_scope ?? ''),
        integrationCommit: (r.integration_commit as string | null) ?? null,
        handoffCommit: (r.handoff_commit as string | null) ?? null,
        signoffOrArchiveCommit: (r.signoff_or_archive_commit as string | null) ?? null,
        buildInputsJson: (r.build_inputs_json as string | null) ?? null,
        artifactsJson: String(r.artifacts_json ?? '[]'),
        ownerDecisionJson: (r.owner_decision_json as string | null) ?? null,
        sourceSchemaVersion: Number(r.source_schema_version ?? sourceVersion),
        originalCreatedAt: String(r.original_created_at ?? nowIso()),
        originalUpdatedAt: String(r.original_updated_at ?? nowIso()),
      });
    }
  } else if (tableExistsOnDb(db, 'project_candidates')) {
    const rows = db.prepare('SELECT * FROM project_candidates').all() as Record<string, unknown>[];
    for (const r of rows) {
      const wsId = String(r.workspace_id ?? '');
      if (!keptIds.has(wsId)) continue;
      const candId = String(r.candidate_id ?? '');
      const candLabel = String(r.candidate_label ?? '');
      const revLabel = String(r.revision_label ?? '');
      candidateMetaMap.set(`${wsId}:${candId}`, { candidateLabel: candLabel, revisionLabel: revLabel });
      candidates.push({
        archiveId: makeLegacyCandidateArchiveId(wsId, candId),
        workspaceId: wsId,
        candidateId: candId,
        taskId: (r.task_id as string | null) ?? null,
        roundLabel: String(r.round_label ?? ''),
        candidateLabel: candLabel,
        revisionLabel: revLabel,
        ruleVersion: (r.rule_version as string | null) ?? null,
        baselineCommit: (r.baseline_commit as string | null) ?? null,
        frozenCodeCommit: (r.frozen_code_commit as string | null) ?? null,
        workingCopyScope: String(r.working_copy_scope ?? ''),
        integrationCommit: (r.integration_commit as string | null) ?? null,
        handoffCommit: (r.handoff_commit as string | null) ?? null,
        signoffOrArchiveCommit: (r.signoff_or_archive_commit as string | null) ?? null,
        buildInputsJson: (r.build_inputs_json as string | null) ?? null,
        artifactsJson: String(r.artifacts_json ?? '[]'),
        ownerDecisionJson: (r.owner_decision_json as string | null) ?? null,
        sourceSchemaVersion: sourceVersion,
        originalCreatedAt: String(r.created_at ?? nowIso()),
        originalUpdatedAt: String(r.updated_at ?? r.created_at ?? nowIso()),
      });
    }
  }

  const runs: LegacyExtractedRun[] = [];
  if (tableExistsOnDb(db, 'legacy_runs_archive')) {
    const rows = db.prepare('SELECT * FROM legacy_runs_archive').all() as Record<string, unknown>[];
    for (const r of rows) {
      const wsId = String(r.workspace_id ?? '');
      if (!keptIds.has(wsId)) continue;
      runs.push({
        archiveId: String(r.archive_id),
        workspaceId: wsId,
        sourceTable: String(r.source_table ?? 'project_delivery_runs'),
        originalRowId: r.original_row_id == null ? null : Number(r.original_row_id),
        candidateId: (r.candidate_id as string | null) ?? null,
        candidateLabel: (r.candidate_label as string | null) ?? null,
        revisionLabel: (r.revision_label as string | null) ?? null,
        projectNs: String(r.project_ns ?? ''),
        sourceNs: String(r.source_ns ?? ''),
        runId: (r.run_id as string | null) ?? null,
        batchId: (r.batch_id as string | null) ?? null,
        contentSha256: String(r.content_sha256 ?? ''),
        loadedArtifactsJson: String(r.loaded_artifacts_json ?? '[]'),
        originalVerdict: normalizeLegacyVerdict(r.original_verdict),
        method: String(r.method ?? ''),
        forwardedByJson: String(r.forwarded_by_json ?? '[]'),
        importCount: Number(r.import_count ?? 1),
        worktreeReusePermitted: Number(r.worktree_reuse_permitted ?? 0),
        scopeNote: String(r.scope_note ?? ''),
        conflictFlag: Number(r.conflict_flag ?? 0),
        conflictDetail: (r.conflict_detail as string | null) ?? null,
        sourceSchemaVersion: Number(r.source_schema_version ?? sourceVersion),
        originalCreatedAt: String(r.original_created_at ?? nowIso()),
        originalUpdatedAt: String(r.original_updated_at ?? nowIso()),
      });
    }
  } else {
    if (tableExistsOnDb(db, 'project_delivery_runs')) {
      const rows = db.prepare('SELECT * FROM project_delivery_runs').all() as Record<string, unknown>[];
      for (const r of rows) {
        const wsId = String(r.workspace_id ?? '');
        if (!keptIds.has(wsId)) continue;
        const candId = (r.candidate_id as string | null) ?? null;
        const candMeta = candId ? candidateMetaMap.get(`${wsId}:${candId}`) : undefined;
        const originalRowId = r.id == null ? null : Number(r.id);
        const projectNs = String(r.project_ns ?? '');
        const sourceNs = String(r.source_ns ?? '');
        const runId = (r.run_id as string | null) ?? null;
        const batchId = (r.batch_id as string | null) ?? null;
        const contentSha256 = String(r.content_sha256 ?? '');
        const originalVerdict = normalizeLegacyVerdict(r.verdict);
        const method = String(r.method ?? '');
        const originalCreatedAt = String(r.created_at ?? nowIso());
        const originalUpdatedAt = String(r.updated_at ?? originalCreatedAt);
        runs.push({
          archiveId: makeLegacyRunArchiveId({
            workspaceId: wsId,
            sourceTable: 'project_delivery_runs',
            originalRowId,
            candidateId: candId,
            projectNs,
            sourceNs,
            runId,
            batchId,
            contentSha256,
            originalVerdict,
            method,
            originalCreatedAt,
          }),
          workspaceId: wsId,
          sourceTable: 'project_delivery_runs',
          originalRowId,
          candidateId: candId,
          candidateLabel: candMeta?.candidateLabel ?? null,
          revisionLabel: candMeta?.revisionLabel ?? null,
          projectNs,
          sourceNs,
          runId,
          batchId,
          contentSha256,
          loadedArtifactsJson: String(r.loaded_artifacts_json ?? '[]'),
          originalVerdict,
          method,
          forwardedByJson: String(r.forwarded_by_json ?? '[]'),
          importCount: Number(r.import_count ?? 1),
          worktreeReusePermitted: Number(r.worktree_reuse_permitted ?? 0),
          scopeNote: String(r.scope_note ?? ''),
          conflictFlag: Number(r.conflict_flag ?? 0),
          conflictDetail: (r.conflict_detail as string | null) ?? null,
          sourceSchemaVersion: sourceVersion,
          originalCreatedAt,
          originalUpdatedAt,
        });
      }
    }

    if (tableExistsOnDb(db, 'reviews')) {
      const revCols = getTableColumnsOnDb(db, 'reviews');
      if (revCols.has('result_json')) {
        const rows = db.prepare('SELECT * FROM reviews').all() as Record<string, unknown>[];
        for (const r of rows) {
          const wsId = String(r.workspace_id ?? '');
          if (!keptIds.has(wsId)) continue;
          const resObj = parseJson<Record<string, unknown>>(r.result_json, {});
          const hasConflict = Boolean(resObj.historicalConflict);
          const missing = Array.isArray(resObj.missing) ? resObj.missing : [];
          const rawVerdict =
            typeof resObj.verdict === 'string'
              ? resObj.verdict
              : hasConflict || missing.length > 0
                ? 'fail'
                : typeof resObj.status === 'string' && resObj.status === 'blocked'
                  ? 'blocked'
                  : typeof resObj.status === 'string' && resObj.status === 'unverified'
                    ? 'unverified'
                    : 'pass';
          const originalVerdict = normalizeLegacyVerdict(rawVerdict);
          const originalRowId = r.id == null ? null : Number(r.id);
          const digestsObj = parseJson<Record<string, unknown>>(r.source_digests_json, {});
          const loadedArtifacts = Object.entries(digestsObj).map(([k, v]) => `${k}:${String(v ?? '')}`);
          const fingerprint = String(r.fingerprint ?? '');
          const target = String(r.target ?? '');
          const via = String(r.via ?? '');
          const originalCreatedAt = String(r.created_at ?? nowIso());
          runs.push({
            archiveId: makeLegacyRunArchiveId({
              workspaceId: wsId,
              sourceTable: 'reviews',
              originalRowId,
              candidateId: null,
              projectNs: target,
              sourceNs: 'legacy_reviews',
              runId: originalRowId !== null ? `review-${originalRowId}` : null,
              batchId: null,
              contentSha256: fingerprint,
              originalVerdict,
              method: via,
              originalCreatedAt,
            }),
            workspaceId: wsId,
            sourceTable: 'reviews',
            originalRowId,
            candidateId: null,
            candidateLabel: null,
            revisionLabel: null,
            projectNs: target,
            sourceNs: 'legacy_reviews',
            runId: originalRowId !== null ? `review-${originalRowId}` : null,
            batchId: null,
            contentSha256: fingerprint,
            loadedArtifactsJson: JSON.stringify(loadedArtifacts),
            originalVerdict,
            method: via,
            forwardedByJson: '[]',
            importCount: 1,
            worktreeReusePermitted: 0,
            scopeNote: target ? `legacy review target: ${target}` : 'legacy review record',
            conflictFlag: hasConflict || missing.length > 0 ? 1 : 0,
            conflictDetail:
              hasConflict || missing.length > 0
                ? JSON.stringify({ historicalConflict: hasConflict, missing })
                : null,
            sourceSchemaVersion: sourceVersion,
            originalCreatedAt,
            originalUpdatedAt: originalCreatedAt,
          });
        }
      }
    }
  }

  return { candidates, runs };
}

/**
 * Repairs invalid or dangling `resolved_by_run_id` pointers in `verification_runs`
 * without altering original verdicts or inferring replacement runs.
 */
export function repairDanglingRunLinksOnDb(db: DatabaseSync): number {
  if (!tableExistsOnDb(db, 'verification_runs') || !tableExistsOnDb(db, 'run_link_repairs')) {
    return 0;
  }
  const allRuns = db
    .prepare('SELECT run_id, workspace_id, verdict, resolved_by_run_id FROM verification_runs')
    .all() as Array<{
    run_id: string;
    workspace_id: string;
    verdict: string;
    resolved_by_run_id: string | null;
  }>;

  const byId = new Map(allRuns.map((r) => [r.run_id, r]));
  const clearStmt = db.prepare(
    'UPDATE verification_runs SET resolved_by_run_id = NULL WHERE workspace_id = ? AND run_id = ?',
  );
  const logStmt = db.prepare(
    `INSERT INTO run_link_repairs (workspace_id, run_id, invalid_resolved_by_run_id, reason, repaired_at)
     VALUES (?, ?, ?, ?, ?)`,
  );

  let repaired = 0;
  const now = nowIso();
  for (const r of allRuns) {
    if (!r.resolved_by_run_id) continue;
    let invalidReason: RunLinkRepairReason | null = null;
    if (r.verdict !== 'fail') {
      invalidReason = 'non_fail_source';
    } else if (r.resolved_by_run_id === r.run_id) {
      invalidReason = 'self_reference';
    } else {
      const target = byId.get(r.resolved_by_run_id);
      if (!target) {
        invalidReason = 'target_missing';
      } else if (target.workspace_id !== r.workspace_id) {
        invalidReason = 'cross_workspace_target';
      } else if (target.verdict !== 'pass') {
        invalidReason = 'target_not_pass';
      }
    }
    if (invalidReason) {
      clearStmt.run(r.workspace_id, r.run_id);
      logStmt.run(r.workspace_id, r.run_id, r.resolved_by_run_id, invalidReason, now);
      repaired++;
    }
  }
  return repaired;
}

function convertLegacyV1ToV3ToV5(db: DatabaseSync, sourceVersion: number): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const wsCols = getTableColumnsOnDb(db, 'workspaces');
      const hasRetainSanitized = wsCols.has('retain_sanitized');
      const { keptRows, keptIds, retainHistoryByWs } = extractLegacyWorkspaceFilter(db);
      const { candidates, runs } = extractLegacyArchiveRecordsFromDb(db, sourceVersion, keptIds);

      const legacyTasks: Record<string, unknown>[] = tableExistsOnDb(db, 'project_tasks')
        ? (db.prepare('SELECT * FROM project_tasks').all() as Record<string, unknown>[])
        : [];

      db.exec('DROP TABLE IF EXISTS workspaces_v5_tmp');
      db.exec(`
        CREATE TABLE workspaces_v5_tmp (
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

      const insertWs = db.prepare(`
        INSERT INTO workspaces_v5_tmp (
          workspace_id, label, root_path, real_root_path, auth_generation, pinned, paused,
          notifications_enabled, poll_interval_ms, project_scope_json, created_at, updated_at,
          last_signal_at, last_success_check_at, last_snapshot_at, last_check_state, last_check_reason, last_worktree_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const r of keptRows) {
        const scope = normalizeLegacyScopeJson(
          r.project_scope_json,
          hasRetainSanitized ? r.retain_sanitized : undefined,
        );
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

      db.exec('DROP TABLE workspaces');
      db.exec('ALTER TABLE workspaces_v5_tmp RENAME TO workspaces');

      if (tableExistsOnDb(db, 'decisions')) {
        const decCols = getTableColumnsOnDb(db, 'decisions');
        if (!decCols.has('decision_id')) {
          db.exec('DROP TABLE decisions');
        }
      }
      if (tableExistsOnDb(db, 'collection_checks')) {
        const chkCols = getTableColumnsOnDb(db, 'collection_checks');
        if (!chkCols.has('snapshot_id')) {
          db.exec('DROP TABLE collection_checks');
        }
      }

      // Prune orphaned rows in project_snapshots / project_snapshot_blobs AND honor allowRetainHistory=false!
      if (tableExistsOnDb(db, 'project_snapshots')) {
        if (keptIds.size === 0) {
          db.exec('DELETE FROM project_snapshots');
        } else {
          const rows = db.prepare('SELECT DISTINCT workspace_id FROM project_snapshots').all() as {
            workspace_id: string;
          }[];
          const del = db.prepare('DELETE FROM project_snapshots WHERE workspace_id = ?');
          for (const row of rows) {
            if (!keptIds.has(row.workspace_id)) del.run(row.workspace_id);
          }
        }
      }
      if (tableExistsOnDb(db, 'project_snapshot_blobs')) {
        if (keptIds.size === 0) {
          db.exec('DELETE FROM project_snapshot_blobs');
        } else {
          const rows = db.prepare('SELECT DISTINCT workspace_id FROM project_snapshot_blobs').all() as {
            workspace_id: string;
          }[];
          const del = db.prepare('DELETE FROM project_snapshot_blobs WHERE workspace_id = ?');
          for (const row of rows) {
            if (!keptIds.has(row.workspace_id) || retainHistoryByWs.get(row.workspace_id) === false) {
              del.run(row.workspace_id);
            }
          }
        }
      }

      ensureV5CoreTables(db);

      const insTask = db.prepare(`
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

      const archivedAt = nowIso();
      const insCand = db.prepare(`
        INSERT OR IGNORE INTO legacy_candidates_archive (
          archive_id, workspace_id, candidate_id, task_id, round_label, candidate_label,
          revision_label, rule_version, baseline_commit, frozen_code_commit, working_copy_scope,
          integration_commit, handoff_commit, signoff_or_archive_commit, build_inputs_json,
          artifacts_json, owner_decision_json, source_schema_version, archived_at,
          original_created_at, original_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const c of candidates) {
        insCand.run(
          c.archiveId,
          c.workspaceId,
          c.candidateId,
          c.taskId,
          c.roundLabel,
          c.candidateLabel,
          c.revisionLabel,
          c.ruleVersion,
          c.baselineCommit,
          c.frozenCodeCommit,
          c.workingCopyScope,
          c.integrationCommit,
          c.handoffCommit,
          c.signoffOrArchiveCommit,
          c.buildInputsJson,
          c.artifactsJson,
          c.ownerDecisionJson,
          c.sourceSchemaVersion,
          archivedAt,
          c.originalCreatedAt,
          c.originalUpdatedAt,
        );
      }

      const insRun = db.prepare(`
        INSERT OR IGNORE INTO legacy_runs_archive (
          archive_id, workspace_id, source_table, original_row_id, candidate_id,
          candidate_label, revision_label, project_ns, source_ns, run_id, batch_id,
          content_sha256, loaded_artifacts_json, original_verdict, method, forwarded_by_json,
          import_count, worktree_reuse_permitted, scope_note, conflict_flag, conflict_detail,
          source_schema_version, archived_at, original_created_at, original_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of runs) {
        insRun.run(
          r.archiveId,
          r.workspaceId,
          r.sourceTable,
          r.originalRowId,
          r.candidateId,
          r.candidateLabel,
          r.revisionLabel,
          r.projectNs,
          r.sourceNs,
          r.runId,
          r.batchId,
          r.contentSha256,
          r.loadedArtifactsJson,
          r.originalVerdict,
          r.method,
          r.forwardedByJson,
          r.importCount,
          r.worktreeReusePermitted,
          r.scopeNote,
          r.conflictFlag,
          r.conflictDetail,
          r.sourceSchemaVersion,
          archivedAt,
          r.originalCreatedAt,
          r.originalUpdatedAt,
        );
      }

      for (const tbl of LEGACY_OBSOLETE_TABLES) {
        db.exec(`DROP TABLE IF EXISTS ${tbl}`);
      }

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function convertV4ToV5(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    ensureV5CoreTables(db);
    const decCols = getTableColumnsOnDb(db, 'decisions');
    if (!decCols.has('baseline_snapshot_ids_json')) {
      db.exec("ALTER TABLE decisions ADD COLUMN baseline_snapshot_ids_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!decCols.has('revisit_baseline_snapshot_ids_json')) {
      db.exec("ALTER TABLE decisions ADD COLUMN revisit_baseline_snapshot_ids_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!decCols.has('revisit_baseline_digests_json')) {
      db.exec("ALTER TABLE decisions ADD COLUMN revisit_baseline_digests_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!decCols.has('revisit_trigger_digests_json')) {
      db.exec("ALTER TABLE decisions ADD COLUMN revisit_trigger_digests_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!decCols.has('last_acknowledged_at')) {
      db.exec('ALTER TABLE decisions ADD COLUMN last_acknowledged_at TEXT');
    }
    if (!decCols.has('last_acknowledgement_reason')) {
      db.exec('ALTER TABLE decisions ADD COLUMN last_acknowledgement_reason TEXT');
    }

    // Repair any pre-existing dangling follow-up pass references without mutating original verdicts.
    repairDanglingRunLinksOnDb(db);

    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

type ExpectedMigrationInventory = {
  sourceVersion: number;
  workspaceIds: Set<string>;
  retainHistoryByWs: Map<string, boolean>;
  taskIds: Set<string>;
  snapshotIds: Set<number>;
  decisionIds: Set<string>;
  runIds: Set<string>;
  candidateArchiveIds: Set<string>;
  runArchiveIds: Set<string>;
  legacyVerdictCounts: Record<LegacyVerdict, number>;
};

function collectExpectedInventory(backupPath: string, sourceVersion: number): ExpectedMigrationInventory {
  const db = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const verdictCounts: Record<LegacyVerdict, number> = { pass: 0, fail: 0, blocked: 0, unverified: 0 };

    if (sourceVersion >= 1 && sourceVersion <= 3) {
      const { keptIds, retainHistoryByWs } = extractLegacyWorkspaceFilter(db);
      const { candidates, runs } = extractLegacyArchiveRecordsFromDb(db, sourceVersion, keptIds);
      for (const r of runs) verdictCounts[r.originalVerdict]++;

      const taskIds = new Set<string>();
      if (tableExistsOnDb(db, 'project_tasks')) {
        const rows = db.prepare('SELECT task_id, workspace_id FROM project_tasks').all() as Array<{
          task_id: string;
          workspace_id: string;
        }>;
        for (const t of rows) {
          if (keptIds.has(t.workspace_id)) taskIds.add(t.task_id);
        }
      }

      const snapshotIds = new Set<number>();
      if (tableExistsOnDb(db, 'project_snapshots')) {
        const rows = db.prepare('SELECT id, workspace_id FROM project_snapshots').all() as Array<{
          id: number;
          workspace_id: string;
        }>;
        for (const s of rows) {
          if (keptIds.has(s.workspace_id)) snapshotIds.add(Number(s.id));
        }
      }

      return {
        sourceVersion,
        workspaceIds: keptIds,
        retainHistoryByWs,
        taskIds,
        snapshotIds,
        decisionIds: new Set<string>(),
        runIds: new Set<string>(),
        candidateArchiveIds: new Set(candidates.map((c) => c.archiveId)),
        runArchiveIds: new Set(runs.map((r) => r.archiveId)),
        legacyVerdictCounts: verdictCounts,
      };
    }

    // Explicit v4 inventory: every single workspace, task, snapshot, decision, run must survive 1:1.
    const wsRows = db.prepare('SELECT workspace_id, project_scope_json FROM workspaces').all() as Array<{
      workspace_id: string;
      project_scope_json: string;
    }>;
    const workspaceIds = new Set(wsRows.map((w) => w.workspace_id));
    const retainHistoryByWs = new Map(
      wsRows.map((w) => [w.workspace_id, normalizeLegacyScopeJson(w.project_scope_json).allowRetainHistory]),
    );
    const taskIds = new Set(
      (db.prepare('SELECT task_id FROM tasks').all() as Array<{ task_id: string }>).map((t) => t.task_id),
    );
    const snapshotIds = new Set(
      (db.prepare('SELECT id FROM project_snapshots').all() as Array<{ id: number }>).map((s) => Number(s.id)),
    );
    const decisionIds = new Set(
      (db.prepare('SELECT decision_id FROM decisions').all() as Array<{ decision_id: string }>).map(
        (d) => d.decision_id,
      ),
    );
    const runIds = new Set(
      (db.prepare('SELECT run_id FROM verification_runs').all() as Array<{ run_id: string }>).map(
        (r) => r.run_id,
      ),
    );
    return {
      sourceVersion,
      workspaceIds,
      retainHistoryByWs,
      taskIds,
      snapshotIds,
      decisionIds,
      runIds,
      candidateArchiveIds: new Set<string>(),
      runArchiveIds: new Set<string>(),
      legacyVerdictCounts: verdictCounts,
    };
  } finally {
    db.close();
  }
}

function assertSetsEqual<T>(label: string, expected: Set<T>, actual: Set<T>): void {
  if (expected.size !== actual.size) {
    throw new Error(`migration_verify_count_mismatch:${label}:expected_${expected.size}:actual_${actual.size}`);
  }
  for (const item of expected) {
    if (!actual.has(item)) {
      throw new Error(`migration_verify_missing_identity:${label}:${String(item)}`);
    }
  }
}

function verifyConvertedStagedDb(stagedDb: DatabaseSync, expected: ExpectedMigrationInventory): void {
  const integrity = stagedDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
  if (integrity.integrity_check !== 'ok') {
    throw new Error(`migration_verify_integrity_failed:${integrity.integrity_check}`);
  }
  const fkViolations = stagedDb.prepare('PRAGMA foreign_key_check').all() as unknown[];
  if (fkViolations.length > 0) {
    throw new Error(`migration_verify_fk_violations:${fkViolations.length}`);
  }
  const actualVersion = detectSqliteSchemaVersion(stagedDb);
  if (actualVersion !== SCHEMA_VERSION) {
    throw new Error(`migration_verify_version_mismatch:${actualVersion}:${SCHEMA_VERSION}`);
  }

  const actualWs = new Set(
    (stagedDb.prepare('SELECT workspace_id FROM workspaces').all() as Array<{ workspace_id: string }>).map(
      (r) => r.workspace_id,
    ),
  );
  assertSetsEqual('workspaces', expected.workspaceIds, actualWs);

  const actualTasks = new Set(
    (stagedDb.prepare('SELECT task_id FROM tasks').all() as Array<{ task_id: string }>).map((r) => r.task_id),
  );
  assertSetsEqual('tasks', expected.taskIds, actualTasks);

  const actualSnaps = new Set(
    (stagedDb.prepare('SELECT id FROM project_snapshots').all() as Array<{ id: number }>).map((r) => Number(r.id)),
  );
  assertSetsEqual('project_snapshots', expected.snapshotIds, actualSnaps);

  if (expected.sourceVersion === 4) {
    const actualDecs = new Set(
      (stagedDb.prepare('SELECT decision_id FROM decisions').all() as Array<{ decision_id: string }>).map(
        (r) => r.decision_id,
      ),
    );
    assertSetsEqual('decisions', expected.decisionIds, actualDecs);

    const actualRuns = new Set(
      (stagedDb.prepare('SELECT run_id FROM verification_runs').all() as Array<{ run_id: string }>).map(
        (r) => r.run_id,
      ),
    );
    assertSetsEqual('verification_runs', expected.runIds, actualRuns);
  } else {
    const actualCands = new Set(
      (
        stagedDb.prepare('SELECT archive_id FROM legacy_candidates_archive').all() as Array<{
          archive_id: string;
        }>
      ).map((r) => r.archive_id),
    );
    assertSetsEqual('legacy_candidates_archive', expected.candidateArchiveIds, actualCands);

    const actualLegacyRuns = stagedDb
      .prepare('SELECT archive_id, original_verdict FROM legacy_runs_archive')
      .all() as Array<{ archive_id: string; original_verdict: string }>;
    assertSetsEqual(
      'legacy_runs_archive',
      expected.runArchiveIds,
      new Set(actualLegacyRuns.map((r) => r.archive_id)),
    );

    const actualVerdicts: Record<LegacyVerdict, number> = { pass: 0, fail: 0, blocked: 0, unverified: 0 };
    for (const r of actualLegacyRuns) {
      actualVerdicts[normalizeLegacyVerdict(r.original_verdict)]++;
    }
    for (const v of ['pass', 'fail', 'blocked', 'unverified'] as const) {
      if (actualVerdicts[v] !== expected.legacyVerdictCounts[v]) {
        throw new Error(
          `migration_verify_verdict_count_mismatch:${v}:expected_${expected.legacyVerdictCounts[v]}:actual_${actualVerdicts[v]}`,
        );
      }
    }

    // Verify retention permissions honored: zero blobs for workspaces with allowRetainHistory=false.
    for (const [wsId, retain] of expected.retainHistoryByWs.entries()) {
      if (!retain) {
        const blobCount = Number(
          (
            stagedDb
              .prepare('SELECT COUNT(*) AS c FROM project_snapshot_blobs WHERE workspace_id = ?')
              .get(wsId) as { c: number }
          ).c,
        );
        if (blobCount > 0) {
          throw new Error(`migration_verify_retention_violated:${wsId}:blobs_${blobCount}`);
        }
      }
    }
  }
}

/**
 * Single unified preflight + staged migration pipeline used by:
 * 1. Normal startup (`new TraceDeskStore`)
 * 2. In-app restore (`store.restoreFromVerifiedBackup`)
 * 3. Cold recovery from failed startup (`TraceDeskStore.restoreColdFromVerifiedBackup`)
 *
 * Never modifies `targetDbPath` in place before a consistent, independently verified
 * pre-upgrade backup exists and the staged conversion passes identity/count/integrity checks.
 */
export function prepareDatabaseForCurrentSchema(
  targetDbPath: string,
  options: MigrationPreflightOptions = {},
): MigrationPreflightResult {
  if (!existsSync(targetDbPath)) {
    return {
      migrated: false,
      sourceSchemaVersion: 0,
      preUpgradeBackupPath: null,
      preUpgradeManifestPath: null,
      preUpgradeManifest: null,
    };
  }
  const st = statSync(targetDbPath);
  if (st.size === 0) {
    return {
      migrated: false,
      sourceSchemaVersion: 0,
      preUpgradeBackupPath: null,
      preUpgradeManifestPath: null,
      preUpgradeManifest: null,
    };
  }

  // 1. Read-only preflight inspection (zero writes to targetDbPath).
  const check = verifySqliteAllowlistAndIntegrity(targetDbPath);
  if (!check.ok) {
    throw new Error(`preflight_failed:${check.reason}`);
  }
  const sourceVersion = check.actualSchemaVersion;
  if (sourceVersion > SCHEMA_VERSION) {
    throw new Error(`unsupported_newer_schema_version:${sourceVersion}:supported_max_${SCHEMA_VERSION}`);
  }
  if (sourceVersion === 0 || sourceVersion === SCHEMA_VERSION) {
    return {
      migrated: false,
      sourceSchemaVersion: sourceVersion,
      preUpgradeBackupPath: null,
      preUpgradeManifestPath: null,
      preUpgradeManifest: null,
    };
  }
  if (sourceVersion < 1) {
    throw new Error(`unsupported_schema_version:${sourceVersion}`);
  }

  // 2. Create & independently verify a consistent pre-upgrade backup copy BEFORE any schema change.
  const preUpgradeBackupDir =
    options.preUpgradeBackupDir ?? join(dirname(targetDbPath), 'pre-upgrade-backups');
  if (options.simulateFailureAt === 'preflight_backup') {
    throw new Error('simulated_preflight_backup_failure');
  }
  const preBackup = createVerifiedConsistentBackup({
    sourceDbPath: targetDbPath,
    backupDir: preUpgradeBackupDir,
    filePrefix: `tracedesk-pre-upgrade-v${sourceVersion}`,
    appVersion: options.appVersion ?? 'tracedesk',
    electronVersion: options.electronVersion ?? null,
  });

  // 3. Collect expected identities & counts from the verified pre-upgrade backup.
  const expectedInventory = collectExpectedInventory(preBackup.backupPath, sourceVersion);

  // 4. Convert a STAGED copy, never mutating targetDbPath directly.
  const stagedPath = join(
    dirname(targetDbPath),
    `.migrate-stage-${process.pid}-${Date.now()}-${randomUUID().slice(0, 6)}.sqlite`,
  );
  let stagedDb: DatabaseSync | null = null;
  try {
    if (options.simulateFailureAt === 'before_convert') {
      throw new Error('simulated_migration_interruption_before_convert');
    }
    copyFileSync(preBackup.backupPath, stagedPath);
    stagedDb = new DatabaseSync(stagedPath);
    stagedDb.exec('PRAGMA foreign_keys = ON;');
    stagedDb.exec('PRAGMA busy_timeout = 5000;');
    stagedDb.exec('PRAGMA journal_mode = DELETE;');
    stagedDb.exec('PRAGMA synchronous = FULL;');

    // Explicit schema conversion routing: v1–v3 vs v4 (never send v4 through legacy cleanup!).
    if (sourceVersion >= 1 && sourceVersion <= 3) {
      convertLegacyV1ToV3ToV5(stagedDb, sourceVersion);
    } else if (sourceVersion === 4) {
      convertV4ToV5(stagedDb);
    } else {
      throw new Error(`unsupported_migration_path:${sourceVersion}`);
    }

    if (options.simulateFailureAt === 'during_convert') {
      throw new Error('simulated_migration_interruption_during_convert');
    }

    const upsertMeta = stagedDb.prepare(
      'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    upsertMeta.run('schema_version', String(SCHEMA_VERSION));
    upsertMeta.run('evaluator_version', EVALUATOR_VERSION);
    upsertMeta.run('migrated_from_schema_version', String(sourceVersion));
    upsertMeta.run('migrated_at', nowIso());
    upsertMeta.run('pre_upgrade_backup_path', preBackup.backupPath);
    upsertMeta.run('pre_upgrade_manifest_path', preBackup.manifestPath);

    verifyConvertedStagedDb(stagedDb, expectedInventory);
    stagedDb.close();
    stagedDb = null;

    if (options.simulateFailureAt === 'before_swap') {
      throw new Error('simulated_migration_interruption_before_swap');
    }

    // 5. Swap staged DB into targetDbPath while retaining preBackup permanently for rollback/acceptance.
    const swapBackup = `${targetDbPath}.swap-prev.${process.pid}.${Date.now()}`;
    copyFileSync(targetDbPath, swapBackup);
    try {
      for (const suffix of ['-journal', '-wal', '-shm']) {
        if (existsSync(targetDbPath + suffix)) rmSync(targetDbPath + suffix, { force: true });
      }
      copyFileSync(stagedPath, targetDbPath);
      const reopenCheck = verifySqliteAllowlistAndIntegrity(targetDbPath, SCHEMA_VERSION);
      if (!reopenCheck.ok) {
        throw new Error(`post_swap_verify_failed:${reopenCheck.reason}`);
      }
      rmSync(swapBackup, { force: true });
    } catch (swapErr) {
      for (const suffix of ['-journal', '-wal', '-shm']) {
        if (existsSync(targetDbPath + suffix)) {
          try { rmSync(targetDbPath + suffix, { force: true }); } catch { /* ignore */ }
        }
      }
      if (existsSync(swapBackup)) {
        try { copyFileSync(swapBackup, targetDbPath); } catch { /* ignore */ }
        try { rmSync(swapBackup, { force: true }); } catch { /* ignore */ }
      }
      throw swapErr;
    }

    return {
      migrated: true,
      sourceSchemaVersion: sourceVersion,
      preUpgradeBackupPath: preBackup.backupPath,
      preUpgradeManifestPath: preBackup.manifestPath,
      preUpgradeManifest: preBackup.manifest,
    };
  } finally {
    if (stagedDb) {
      try { stagedDb.close(); } catch { /* ignore */ }
    }
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      if (existsSync(stagedPath + suffix)) {
        try { rmSync(stagedPath + suffix, { force: true }); } catch { /* ignore */ }
      }
    }
  }
}

/**
 * Dry-run comparison of an older legacy backup against an already-upgraded v4/v5 store.
 * Confirms project identity (workspace_id + canonical real_root_path) before any import.
 */
export function previewLegacyEvidenceRecovery(
  targetDb: DatabaseSync,
  sourceBackupPath: string,
  sourceManifestPath?: string,
): LegacyEvidenceImportPreview {
  if (!existsSync(sourceBackupPath)) {
    return {
      ok: false,
      reason: 'source_backup_missing',
      sourceSchemaVersion: null,
      projects: [],
      totalMissingCandidates: 0,
      totalMissingRuns: 0,
      totalExistingCandidates: 0,
      totalExistingRuns: 0,
    };
  }
  if (sourceManifestPath) {
    const manifestCheck = verifyBackupPair(sourceBackupPath, sourceManifestPath);
    if (!manifestCheck.ok) {
      return {
        ok: false,
        reason: manifestCheck.reason,
        sourceSchemaVersion: null,
        projects: [],
        totalMissingCandidates: 0,
        totalMissingRuns: 0,
        totalExistingCandidates: 0,
        totalExistingRuns: 0,
      };
    }
  }

  const check = verifySqliteAllowlistAndIntegrity(sourceBackupPath);
  if (!check.ok) {
    return {
      ok: false,
      reason: check.reason,
      sourceSchemaVersion: null,
      projects: [],
      totalMissingCandidates: 0,
      totalMissingRuns: 0,
      totalExistingCandidates: 0,
      totalExistingRuns: 0,
    };
  }
  const sourceVersion = check.actualSchemaVersion;
  if (sourceVersion > SCHEMA_VERSION || sourceVersion < 1) {
    return {
      ok: false,
      reason: `unsupported_schema_version:${sourceVersion}`,
      sourceSchemaVersion: sourceVersion,
      projects: [],
      totalMissingCandidates: 0,
      totalMissingRuns: 0,
      totalExistingCandidates: 0,
      totalExistingRuns: 0,
    };
  }

  const srcDb = new DatabaseSync(sourceBackupPath, { readOnly: true });
  try {
    const { keptRows, keptIds } = extractLegacyWorkspaceFilter(srcDb);
    const { candidates, runs } = extractLegacyArchiveRecordsFromDb(srcDb, sourceVersion, keptIds);

    const targetWsRows = targetDb
      .prepare('SELECT workspace_id, label, real_root_path FROM workspaces')
      .all() as Array<{ workspace_id: string; label: string; real_root_path: string }>;
    const targetById = new Map(targetWsRows.map((w) => [w.workspace_id, w]));
    const targetByRoot = new Map(
      targetWsRows.map((w) => [normalizeForCompare(w.real_root_path), w]),
    );

    const existingCandIds = new Set(
      (
        targetDb.prepare('SELECT archive_id FROM legacy_candidates_archive').all() as Array<{
          archive_id: string;
        }>
      ).map((r) => r.archive_id),
    );
    const existingRunIds = new Set(
      (
        targetDb.prepare('SELECT archive_id FROM legacy_runs_archive').all() as Array<{
          archive_id: string;
        }>
      ).map((r) => r.archive_id),
    );

    const projects: LegacyEvidenceImportProjectPreview[] = [];
    let totalMissingCandidates = 0;
    let totalMissingRuns = 0;
    let totalExistingCandidates = 0;
    let totalExistingRuns = 0;

    for (const row of keptRows) {
      const srcWsId = String(row.workspace_id);
      const srcRoot = String(row.real_root_path);
      const srcLabel = String(row.label ?? 'Project');
      const byId = targetById.get(srcWsId);
      const byRoot = targetByRoot.get(normalizeForCompare(srcRoot));

      let targetWsId: string | null = null;
      let identityConfirmed = false;
      let mismatchReason: string | null = null;

      if (byId && normalizeForCompare(byId.real_root_path) === normalizeForCompare(srcRoot)) {
        targetWsId = byId.workspace_id;
        identityConfirmed = true;
      } else if (byId) {
        mismatchReason = `workspace_id_root_mismatch:${byId.real_root_path}`;
      } else if (byRoot) {
        mismatchReason = `root_matches_different_workspace_id:${byRoot.workspace_id}`;
      } else {
        mismatchReason = 'target_workspace_not_found';
      }

      const wsCands = candidates.filter((c) => c.workspaceId === srcWsId);
      const wsRuns = runs.filter((r) => r.workspaceId === srcWsId);
      let missingC = 0;
      let existingC = 0;
      for (const c of wsCands) {
        if (existingCandIds.has(c.archiveId)) existingC++;
        else missingC++;
      }
      let missingR = 0;
      let existingR = 0;
      for (const r of wsRuns) {
        if (existingRunIds.has(r.archiveId)) existingR++;
        else missingR++;
      }

      if (identityConfirmed) {
        totalMissingCandidates += missingC;
        totalMissingRuns += missingR;
        totalExistingCandidates += existingC;
        totalExistingRuns += existingR;
      }

      projects.push({
        sourceWorkspaceId: srcWsId,
        targetWorkspaceId: targetWsId,
        label: srcLabel,
        realRootPath: srcRoot,
        identityConfirmed,
        mismatchReason,
        missingCandidateCount: missingC,
        existingCandidateCount: existingC,
        missingRunCount: missingR,
        existingRunCount: existingR,
      });
    }

    return {
      ok: true,
      reason: null,
      sourceSchemaVersion: sourceVersion,
      projects,
      totalMissingCandidates,
      totalMissingRuns,
      totalExistingCandidates,
      totalExistingRuns,
    };
  } finally {
    srcDb.close();
  }
}

/**
 * Imports ONLY missing legacy archive records from an older backup into an already-upgraded
 * v5 database for projects whose identity (workspace_id + canonical real_root_path) is confirmed.
 * Preserves all newer workspaces, snapshots, tasks, decisions, and verification runs untouched.
 * Idempotent: repeating the import adds zero duplicates.
 */
export function importMissingLegacyEvidenceFromBackup(
  targetDb: DatabaseSync,
  sourceBackupPath: string,
  options: { sourceManifestPath?: string; confirmWorkspaceIds?: string[] } = {},
): LegacyEvidenceImportResult {
  const preview = previewLegacyEvidenceRecovery(targetDb, sourceBackupPath, options.sourceManifestPath);
  if (!preview.ok || preview.sourceSchemaVersion === null) {
    return {
      ok: false,
      reason: preview.reason ?? 'preview_failed',
      importedCandidates: 0,
      importedRuns: 0,
      skippedExistingCandidates: 0,
      skippedExistingRuns: 0,
      skippedUnmatchedProjects: 0,
    };
  }

  const allowedConfirmed = new Set<string>(
    preview.projects
      .filter((p) => p.identityConfirmed && p.targetWorkspaceId)
      .filter(
        (p) =>
          !options.confirmWorkspaceIds || options.confirmWorkspaceIds.includes(p.sourceWorkspaceId),
      )
      .map((p) => p.sourceWorkspaceId),
  );
  const skippedUnmatchedProjects = preview.projects.filter((p) => !allowedConfirmed.has(p.sourceWorkspaceId)).length;

  const srcDb = new DatabaseSync(sourceBackupPath, { readOnly: true });
  let candidates: LegacyExtractedCandidate[];
  let runs: LegacyExtractedRun[];
  try {
    const extracted = extractLegacyArchiveRecordsFromDb(srcDb, preview.sourceSchemaVersion, allowedConfirmed);
    candidates = extracted.candidates;
    runs = extracted.runs;
  } finally {
    srcDb.close();
  }

  let importedCandidates = 0;
  let skippedExistingCandidates = 0;
  let importedRuns = 0;
  let skippedExistingRuns = 0;
  const archivedAt = nowIso();

  targetDb.exec('BEGIN IMMEDIATE');
  try {
    const insCand = targetDb.prepare(`
      INSERT OR IGNORE INTO legacy_candidates_archive (
        archive_id, workspace_id, candidate_id, task_id, round_label, candidate_label,
        revision_label, rule_version, baseline_commit, frozen_code_commit, working_copy_scope,
        integration_commit, handoff_commit, signoff_or_archive_commit, build_inputs_json,
        artifacts_json, owner_decision_json, source_schema_version, archived_at,
        original_created_at, original_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const c of candidates) {
      const res = insCand.run(
        c.archiveId,
        c.workspaceId,
        c.candidateId,
        c.taskId,
        c.roundLabel,
        c.candidateLabel,
        c.revisionLabel,
        c.ruleVersion,
        c.baselineCommit,
        c.frozenCodeCommit,
        c.workingCopyScope,
        c.integrationCommit,
        c.handoffCommit,
        c.signoffOrArchiveCommit,
        c.buildInputsJson,
        c.artifactsJson,
        c.ownerDecisionJson,
        c.sourceSchemaVersion,
        archivedAt,
        c.originalCreatedAt,
        c.originalUpdatedAt,
      );
      if (Number(res.changes) > 0) importedCandidates++;
      else skippedExistingCandidates++;
    }

    const insRun = targetDb.prepare(`
      INSERT OR IGNORE INTO legacy_runs_archive (
        archive_id, workspace_id, source_table, original_row_id, candidate_id,
        candidate_label, revision_label, project_ns, source_ns, run_id, batch_id,
        content_sha256, loaded_artifacts_json, original_verdict, method, forwarded_by_json,
        import_count, worktree_reuse_permitted, scope_note, conflict_flag, conflict_detail,
        source_schema_version, archived_at, original_created_at, original_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of runs) {
      const res = insRun.run(
        r.archiveId,
        r.workspaceId,
        r.sourceTable,
        r.originalRowId,
        r.candidateId,
        r.candidateLabel,
        r.revisionLabel,
        r.projectNs,
        r.sourceNs,
        r.runId,
        r.batchId,
        r.contentSha256,
        r.loadedArtifactsJson,
        r.originalVerdict,
        r.method,
        r.forwardedByJson,
        r.importCount,
        r.worktreeReusePermitted,
        r.scopeNote,
        r.conflictFlag,
        r.conflictDetail,
        r.sourceSchemaVersion,
        archivedAt,
        r.originalCreatedAt,
        r.originalUpdatedAt,
      );
      if (Number(res.changes) > 0) importedRuns++;
      else skippedExistingRuns++;
    }

    targetDb.exec('COMMIT');
  } catch (err) {
    try { targetDb.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }

  return {
    ok: true,
    reason: null,
    importedCandidates,
    importedRuns,
    skippedExistingCandidates,
    skippedExistingRuns,
    skippedUnmatchedProjects,
  };
}
