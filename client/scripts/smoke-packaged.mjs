import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(clientDir, 'package.json'), 'utf8'));
const outDir = join(clientDir, 'out');
const unpackedDir = join(outDir, 'TraceDesk-win32-x64');
const exePath = join(unpackedDir, 'TraceDesk.exe');
const asarPath = join(unpackedDir, 'resources', 'app.asar');
const zipPath = join(outDir, `TraceDesk-win32-x64-${pkg.version}.zip`);

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex').toUpperCase();
}

function listFilesRecursive(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(relative(root, full).replace(/\\/g, '/'));
    }
  };
  walk(root);
  return out.sort();
}

function snapshotDirHashes(root) {
  const map = new Map();
  for (const rel of listFilesRecursive(root)) {
    map.set(rel, sha256File(join(root, rel)));
  }
  return map;
}

async function waitFor(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

function stopProcessTree(pid) {
  if (!pid) return;
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // already exited
  }
}

assert.equal(existsSync(exePath), true, `Missing packaged executable: ${exePath}`);
assert.equal(existsSync(asarPath), true, `Missing packaged ASAR: ${asarPath}`);
assert.equal(existsSync(zipPath), true, `Missing portable ZIP: ${zipPath}`);

const tempRoot = mkdtempSync(join(tmpdir(), 'tracedesk-smoke-'));
try {
  // 1. Extract portable ZIP and verify 100% file manifest & SHA-256 parity with unpacked dir
  const extractDir = join(tempRoot, 'extracted');
  mkdirSync(extractDir, { recursive: true });
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
    ],
    { stdio: 'inherit' },
  );

  const extractedAppDir = join(extractDir, 'TraceDesk-win32-x64');
  assert.equal(existsSync(extractedAppDir), true, 'ZIP must contain TraceDesk-win32-x64 root folder');

  const unpackedFiles = listFilesRecursive(unpackedDir);
  const extractedFiles = listFilesRecursive(extractedAppDir);
  assert.deepEqual(extractedFiles, unpackedFiles, 'Extracted ZIP file list must match unpacked directory');
  for (const rel of unpackedFiles) {
    assert.equal(
      sha256File(join(extractedAppDir, rel)),
      sha256File(join(unpackedDir, rel)),
      `Byte mismatch inside portable ZIP for ${rel}`,
    );
  }

  // 2. Prepare synthetic read-only workspace and isolated --data-dir seeded with legacy v3 DB
  const synthRepo = join(tempRoot, 'synth-repo');
  mkdirSync(join(synthRepo, 'docs'), { recursive: true });
  writeFileSync(join(synthRepo, 'README.md'), '# Smoke Repo\n\n- [ ] Verify packaged build\n', 'utf8');
  writeFileSync(join(synthRepo, 'docs', 'notes.md'), '# Notes\n\nPackaged smoke test.\n', 'utf8');
  const repoBefore = snapshotDirHashes(synthRepo);

  const isolatedDataDir = join(tempRoot, 'appdata');
  mkdirSync(isolatedDataDir, { recursive: true });
  const dbPath = join(isolatedDataDir, 'tracedesk.sqlite');

  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '3');
    CREATE TABLE workspaces (
      workspace_id TEXT PRIMARY KEY, label TEXT NOT NULL, root_path TEXT NOT NULL, real_root_path TEXT NOT NULL,
      auth_generation INTEGER NOT NULL DEFAULT 1, scope_version TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0, reauth_required INTEGER NOT NULL DEFAULT 0,
      retain_sanitized INTEGER NOT NULL DEFAULT 0, notifications_enabled INTEGER NOT NULL DEFAULT 1,
      poll_interval_ms INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      last_signal_at TEXT, last_success_check_at TEXT, last_review_at TEXT,
      last_check_state TEXT NOT NULL DEFAULT 'idle', last_check_reason TEXT, last_worktree_json TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project_p2', source_class TEXT NOT NULL DEFAULT 'real_project',
      project_profile TEXT, project_scope_json TEXT
    );
    CREATE TABLE project_candidates (
      candidate_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, task_id TEXT, round_label TEXT NOT NULL,
      candidate_label TEXT NOT NULL, revision_label TEXT NOT NULL, rule_version TEXT, baseline_commit TEXT,
      frozen_code_commit TEXT, working_copy_scope TEXT NOT NULL, integration_commit TEXT, handoff_commit TEXT,
      signoff_or_archive_commit TEXT, build_inputs_json TEXT, artifacts_json TEXT NOT NULL,
      owner_decision_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE project_delivery_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, candidate_id TEXT,
      project_ns TEXT NOT NULL, source_ns TEXT NOT NULL, run_id TEXT, batch_id TEXT,
      content_sha256 TEXT NOT NULL, loaded_artifacts_json TEXT NOT NULL, verdict TEXT NOT NULL,
      method TEXT NOT NULL, forwarded_by_json TEXT NOT NULL, import_count INTEGER NOT NULL DEFAULT 1,
      worktree_reuse_permitted INTEGER NOT NULL DEFAULT 0, scope_note TEXT NOT NULL,
      conflict_flag INTEGER NOT NULL DEFAULT 0, conflict_detail TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  seed
    .prepare(
      `INSERT INTO workspaces (workspace_id, label, root_path, real_root_path, scope_version, created_at, updated_at, workspace_kind, project_scope_json)
       VALUES ('ws-smoke', 'SmokeRepo', ?, ?, 'v2', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'project_p2', ?)`,
    )
    .run(
      synthRepo,
      synthRepo,
      JSON.stringify({ allowedPaths: ['README.md', 'docs/notes.md'], permissions: { allowGit: false, allowRetainHistory: true } }),
    );
  seed
    .prepare(
      `INSERT INTO project_candidates VALUES ('cand-smoke', 'ws-smoke', NULL, 'R1', 'Smoke Cand #1', 'rev 1', NULL, NULL, NULL, 'clean', NULL, NULL, NULL, NULL, '[]', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    .run();
  seed
    .prepare(
      `INSERT INTO project_delivery_runs (workspace_id, candidate_id, project_ns, source_ns, run_id, batch_id, content_sha256, loaded_artifacts_json, verdict, method, forwarded_by_json, scope_note, conflict_flag, created_at, updated_at)
       VALUES ('ws-smoke', 'cand-smoke', 'proj', 'smoke', 'smoke-fail-1', 'b1', 'deadbeef', '["app.asar"]', 'fail', 'direct_run', '[]', 'legacy failure preserved', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    .run();
  seed.close();

  // 3. Launch packaged TraceDesk.exe with isolated --data-dir (run 1: v3 -> v5 upgrade + initial reconcile)
  const runPackagedOnce = async (expectSnapCountAtLeast) => {
    const child = spawn(exePath, [`--data-dir=${isolatedDataDir}`], {
      stdio: 'ignore',
      windowsHide: false,
    });
    try {
      const upgraded = await waitFor(() => {
        if (!existsSync(dbPath) || statSync(dbPath).size === 0) return false;
        try {
          const ro = new DatabaseSync(dbPath, { readOnly: true });
          try {
            const v = ro.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
            if (!v || Number(v.value) !== 5) return false;
            const snaps = ro.prepare('SELECT COUNT(*) AS c FROM project_snapshots').get();
            return Number(snaps.c) >= expectSnapCountAtLeast;
          } finally {
            ro.close();
          }
        } catch {
          return false;
        }
      }, 20_000, 300);
      assert.equal(upgraded, true, 'Packaged TraceDesk failed to migrate DB to v5 and reconcile within timeout');
      // Give the BrowserWindow a moment to settle
      await new Promise((r) => setTimeout(r, 800));
    } finally {
      stopProcessTree(child.pid);
      await new Promise((r) => setTimeout(r, 600));
    }
  };

  await runPackagedOnce(1);

  // Verify pre-upgrade v3 backup exists in isolated backups/ dir with schemaVersion: 3
  const backupsDir = join(isolatedDataDir, 'backups');
  assert.equal(existsSync(backupsDir), true);
  const manifests = readdirSync(backupsDir).filter((n) => n.endsWith('.manifest.json'));
  assert.ok(manifests.length >= 1, 'Expected verified pre-upgrade v3 backup manifest');
  const preManifest = JSON.parse(readFileSync(join(backupsDir, manifests[0]), 'utf8'));
  assert.equal(preManifest.schemaVersion, 3, 'Pre-upgrade backup manifest must record source schemaVersion=3');

  // Verify DB integrity, archive preservation, and zero target workspace modification
  const checkAfterRun1 = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(checkAfterRun1.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(Number(checkAfterRun1.prepare('SELECT COUNT(*) AS c FROM legacy_candidates_archive').get().c), 1);
    assert.equal(Number(checkAfterRun1.prepare('SELECT COUNT(*) AS c FROM legacy_runs_archive').get().c), 1);
    assert.equal(
      checkAfterRun1.prepare('SELECT original_verdict FROM legacy_runs_archive').get().original_verdict,
      'fail',
    );
  } finally {
    checkAfterRun1.close();
  }

  // 4. Restart packaged executable against the same --data-dir (zero duplicates)
  await runPackagedOnce(1);
  const checkAfterRestart = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(checkAfterRestart.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(Number(checkAfterRestart.prepare('SELECT COUNT(*) AS c FROM legacy_candidates_archive').get().c), 1);
    assert.equal(Number(checkAfterRestart.prepare('SELECT COUNT(*) AS c FROM legacy_runs_archive').get().c), 1);
  } finally {
    checkAfterRestart.close();
  }

  // 5. Confirm synthetic target repository was NEVER modified
  const repoAfter = snapshotDirHashes(synthRepo);
  assert.deepEqual([...repoAfter.entries()], [...repoBefore.entries()], 'Target workspace must remain strictly read-only');

  console.log(`Packaged smoke test PASSED (${unpackedFiles.length} ZIP files verified byte-for-byte):`);
  console.log(`  ZIP  SHA-256: ${sha256File(zipPath)}`);
  console.log(`  EXE  SHA-256: ${sha256File(exePath)}`);
  console.log(`  ASAR SHA-256: ${sha256File(asarPath)}`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
