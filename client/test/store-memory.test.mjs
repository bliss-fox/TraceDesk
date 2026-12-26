import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { buildGlobalHandoffDigest, buildProjectHandoffBrief } from '../dist/core/handoff-export.js';
import { readProjectScopeDoubleCheck } from '../dist/core/project-scope.js';
import { WorkspaceReconciler } from '../dist/core/reconciler.js';
import { TraceDeskStore } from '../dist/core/store.js';

const temps = [];
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

after(() => {
  for (const d of temps) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('SQLite v5 store, legacy migration, engineering memory & backups', () => {
  it('migrates legacy v3 database to v4 while dropping synthetic_p1 and revoked zombies', () => {
    const dir = makeTemp('td-mig-');
    const repoDir = makeTemp('td-mig-repo-');
    writeFileSync(join(repoDir, 'README.md'), '# Legacy Repo\n', 'utf8');
    const dbPath = join(dir, 'legacy.sqlite');

    // Construct a realistic v3 database with both a real project_p2 row and synthetic/revoked rows
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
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
        workspace_kind TEXT NOT NULL DEFAULT 'synthetic_p1', source_class TEXT NOT NULL DEFAULT 'real_project',
        project_profile TEXT, project_scope_json TEXT
      );
      CREATE TABLE reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT);
      CREATE TABLE project_snapshots (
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
        sanitized_only INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE project_tasks (
        task_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_task_key TEXT NOT NULL,
        title TEXT NOT NULL, delivery_goal TEXT NOT NULL, round_label TEXT NOT NULL,
        workflow_mode TEXT NOT NULL, status TEXT NOT NULL, stop_points_json TEXT NOT NULL,
        origin TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
      );
    `);
    raw
      .prepare(
        `INSERT INTO workspaces (
          workspace_id, label, root_path, real_root_path, scope_version, revoked, created_at, updated_at, last_worktree_json, workspace_kind, project_scope_json
        ) VALUES (?, ?, ?, ?, 'v2', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?, ?, ?)`,
      )
      .run(
        'ws-real',
        'RealProj',
        repoDir,
        repoDir,
        0,
        JSON.stringify({ isGitRepo: true, branch: 'main', head: 'abc1234', dirty: false, stagedCount: 0, unstagedCount: 0, untrackedCount: 0 }),
        'project_p2',
        JSON.stringify({ allowedPaths: ['README.md'], permissions: { allowGit: false, allowRetainHistory: true } }),
      );
    // Insert a legacy v3 snapshot whose overview_json and worktree_json lack v4 fields (docs/checklists/dirtyFiles/conflictedCount)
    raw
      .prepare(
        `INSERT INTO project_snapshots (
          workspace_id, auth_generation, fingerprint, via, evaluator_version, created_at, worktree_json, overview_json, source_digests_json, sanitized_only
        ) VALUES ('ws-real', 1, 'legacy-fp', 'start', 'p2a-v1', '2026-01-01T00:00:00Z', ?, ?, ?, 0)`,
      )
      .run(
        JSON.stringify({ isGitRepo: true, branch: 'main', head: 'abc1234', dirty: true, stagedCount: 1, unstagedCount: 0, untrackedCount: 0 }),
        JSON.stringify({ projectProfile: 'generic', fields: [], capturedFiles: [] }),
        JSON.stringify({ 'README.md': 'deadbeef' }),
      );
    raw
      .prepare(
        `INSERT INTO workspaces (
          workspace_id, label, root_path, real_root_path, scope_version, revoked, created_at, updated_at, workspace_kind
        ) VALUES ('ws-synth', 'Toy', ?, ?, 'v1', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'synthetic_p1')`,
      )
      .run(repoDir, repoDir);
    raw
      .prepare(
        `INSERT INTO workspaces (
          workspace_id, label, root_path, real_root_path, scope_version, revoked, created_at, updated_at, workspace_kind
        ) VALUES ('ws-rev', 'Zombie', ?, ?, 'v2', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'project_p2')`,
      )
      .run(repoDir, repoDir);
    raw
      .prepare(
        `INSERT INTO project_tasks VALUES ('pt-1', 'ws-real', 'K1', 'Carry over task', 'Goal', 'R1', 'main', 'active', '[]', 'user', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0)`,
      )
      .run();
    raw.close();

    const store = new TraceDeskStore(dbPath);
    try {
      const workspaces = store.listWorkspaces();
      assert.equal(workspaces.length, 1);
      assert.equal(workspaces[0].workspaceId, 'ws-real');
      assert.deepEqual(workspaces[0].projectScope.allowedPaths, ['README.md']);
      assert.equal(workspaces[0].projectScope.allowGit, false);

      const tasks = store.listTasks('ws-real');
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].title, 'Carry over task');
      assert.equal(tasks[0].status, 'in_progress');

      // Legacy v3 snapshots and last_worktree_json must normalize safely to v4 shapes (no undefined arrays / NaN)
      const snaps = store.listProjectSnapshots('ws-real');
      assert.equal(snaps.length, 1);
      assert.ok(Array.isArray(snaps[0].overview.docs));
      assert.ok(Array.isArray(snaps[0].overview.checklists));
      assert.ok(Array.isArray(snaps[0].overview.mappedSections));
      assert.ok(Array.isArray(snaps[0].worktree.dirtyFiles));
      assert.equal(snaps[0].worktree.conflictedCount, 0);

      const summaries = store.buildWorkspaceSummaries();
      assert.equal(summaries.length, 1);
      const brief = buildProjectHandoffBrief({
        workspace: workspaces[0],
        latestSnapshot: snaps[0],
        recentDiff: null,
        commits: [],
        tasks,
        decisions: [],
        runs: [],
      });
      assert.match(brief, /RealProj — 工程交接简报/);
    } finally {
      store.close();
    }
  });

  it('supports full workspace CRUD, true cascade removal without touching disk, and decision revisit loop', () => {
    const dataDir = makeTemp('td-store-');
    const repoDir = makeTemp('td-repo-');
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    const readmePath = join(repoDir, 'README.md');
    const enginePath = join(repoDir, 'src', 'engine.ts');
    writeFileSync(readmePath, '# My Repo\n\n- [ ] First task\n', 'utf8');
    writeFileSync(enginePath, 'export const version = 1;\n', 'utf8');

    const store = new TraceDeskStore(join(dataDir, 'tracedesk.sqlite'));
    try {
      const ws = store.addWorkspace({
        rootPath: repoDir,
        label: 'My Repo',
        allowedPaths: ['README.md'],
        allowGit: false,
        allowRetainHistory: true,
      });

      // Duplicate path rejected
      assert.throws(() =>
        store.addWorkspace({
          rootPath: repoDir,
          label: 'Dup',
          allowedPaths: ['README.md'],
          allowGit: false,
          allowRetainHistory: true,
        }),
      );

      // Rename & pin
      const renamed = store.renameWorkspace(ws.workspaceId, 'Renamed Repo');
      assert.equal(renamed.label, 'Renamed Repo');
      const pinned = store.pinWorkspace(ws.workspaceId, true);
      assert.equal(pinned.pinned, true);

      // Snapshot #1
      const r1 = readProjectScopeDoubleCheck(ws.rootPath, ws.realRootPath, ws.projectScope, []);
      assert.equal(r1.ok, true);
      const rec1 = store.applyProjectReconcileRead(ws.workspaceId, ws.authGeneration, 'start', r1);
      assert.equal(rec1.snapshotAdded, true);
      const snap1Id = rec1.latestSnapshot.id;

      // Create engineering decision linked to BOTH a tracked doc AND an untracked source file (`src/engine.ts`)
      const dec = store.createDecision({
        workspaceId: ws.workspaceId,
        title: 'Keep deterministic engine v1',
        rationale: 'Matches baseline measurements',
        alternativesRejected: 'Heuristic solver',
        constraints: 'Single-threaded',
        linkedFiles: ['README.md', 'src/engine.ts'],
      });
      assert.equal(dec.status, 'active');
      assert.ok(dec.baselineDigests['src/engine.ts']);

      // Modify `src/engine.ts` and `README.md` on disk
      writeFileSync(enginePath, 'export const version = 2;\n', 'utf8');
      writeFileSync(readmePath, '# My Repo\n\n- [x] First task\n- [ ] Second task\n', 'utf8');

      // Reconcile passing active decision linked files
      const linked = store.getActiveDecisionLinkedFiles(ws.workspaceId);
      assert.deepEqual(linked, ['README.md', 'src/engine.ts']);
      const r2 = readProjectScopeDoubleCheck(ws.rootPath, ws.realRootPath, ws.projectScope, linked);
      assert.equal(r2.ok, true);
      const rec2 = store.applyProjectReconcileRead(ws.workspaceId, ws.authGeneration, 'manual', r2);
      assert.equal(rec2.snapshotAdded, true);
      assert.equal(rec2.decisionsFlaggedForRevisit, 1);

      const decAfter = store.listDecisions(ws.workspaceId)[0];
      assert.equal(decAfter.status, 'needs_revisit');
      assert.deepEqual(decAfter.changedLinkedFiles, ['README.md', 'src/engine.ts']);
      assert.equal(decAfter.rationale, 'Matches baseline measurements');
      assert.equal(decAfter.alternativesRejected, 'Heuristic solver');

      // Re-confirm active refreshes baseline digests
      const reconfirmed = store.updateDecision({
        workspaceId: ws.workspaceId,
        decisionId: dec.decisionId,
        reconfirmActive: true,
      });
      assert.equal(reconfirmed.status, 'active');
      assert.equal(reconfirmed.changedLinkedFiles.length, 0);

      // Snapshot-to-snapshot line diff
      const snapDiff = store.diffProjectSnapshots({
        workspaceId: ws.workspaceId,
        beforeSnapshotId: snap1Id,
        afterSnapshotId: rec2.latestSnapshot.id,
      });
      assert.equal(snapDiff.modifiedCount, 1);
      assert.equal(snapDiff.files[0].relativePath, 'README.md');
      assert.ok(snapDiff.files[0].addedLines >= 2);
      assert.ok(snapDiff.files[0].removedLines >= 1);

      // Live disk diff after an uncommitted edit
      writeFileSync(readmePath, '# My Repo\n\n- [x] First task\n- [x] Second task\n', 'utf8');
      const liveDiff = store.diffProjectSnapshots({
        workspaceId: ws.workspaceId,
        beforeSnapshotId: rec2.latestSnapshot.id,
        afterSnapshotId: null,
        compareLive: true,
      });
      assert.equal(liveDiff.comparingWithLive, true);
      assert.equal(liveDiff.modifiedCount, 1);

      // Versioned evidence reader warns live file changed since snapshot #1
      const ev = store.getProjectSnapshotEvidence({
        workspaceId: ws.workspaceId,
        snapshotId: snap1Id,
        relativePath: 'README.md',
        lineStart: 1,
        lineEnd: 3,
      });
      assert.equal(ev.sourceKind, 'snapshot_blob');
      assert.equal(ev.changedSinceSnapshot, true);
      assert.match(ev.content, /- \[ \] First task/);

      // Verification runs: fail counterexample + later pass run BOTH preserved
      const failRun = store.createRun({
        workspaceId: ws.workspaceId,
        title: 'Boundary fail',
        verdict: 'fail',
        conclusion: 'Broke on empty input',
        isCounterexample: true,
      });
      const passRun = store.createRun({
        workspaceId: ws.workspaceId,
        title: 'After fix pass',
        verdict: 'pass',
        conclusion: 'All green',
      });
      store.markRunResolved(ws.workspaceId, failRun.runId, passRun.runId);
      const runs = store.listRuns(ws.workspaceId);
      assert.equal(runs.length, 2);
      assert.ok(runs.some((r) => r.runId === failRun.runId && r.verdict === 'fail' && r.resolvedByRunId === passRun.runId));

      // Tasks CRUD
      const task = store.createTask({ workspaceId: ws.workspaceId, title: 'Ship v1', status: 'in_progress' });
      assert.equal(store.updateTask({ workspaceId: ws.workspaceId, taskId: task.taskId, status: 'done' }).status, 'done');

      // Remove workspace cascades all SQLite records and NEVER touches target repo files!
      assert.equal(store.removeWorkspace(ws.workspaceId), true);
      assert.equal(store.listWorkspaces().length, 0);
      assert.equal(store.listProjectSnapshots(ws.workspaceId).length, 0);
      assert.equal(store.listDecisions(ws.workspaceId).length, 0);
      assert.equal(store.listRuns(ws.workspaceId).length, 0);
      assert.equal(store.listTasks(ws.workspaceId).length, 0);
      assert.equal(existsSync(readmePath), true);
      assert.equal(existsSync(enginePath), true);
    } finally {
      store.close();
    }
  });

  it('creates verified SQLite backups, blocks tampered or trigger-injected backups, and restores cleanly', () => {
    const dataDir = makeTemp('td-bk-');
    const repoDir = makeTemp('td-bk-repo-');
    writeFileSync(join(repoDir, 'README.md'), '# Backup Test\n', 'utf8');
    const dbPath = join(dataDir, 'tracedesk.sqlite');
    const backupDir = join(dataDir, 'backups');

    const store = new TraceDeskStore(dbPath);
    try {
      const ws = store.addWorkspace({
        rootPath: repoDir,
        label: 'KeepMe',
        allowedPaths: ['README.md'],
        allowGit: false,
        allowRetainHistory: true,
      });
      store.createDecision({
        workspaceId: ws.workspaceId,
        title: 'Saved Decision',
        rationale: 'Must survive restore',
      });

      const bk = store.createAndVerifyBackup(backupDir, '1.0.0-dev', '45.8.2');
      assert.equal(bk.manifest.workspaceCount, 1);
      assert.equal(bk.manifest.decisionCount, 1);
      assert.equal(TraceDeskStore.listBackups(backupDir).length, 1);

      // Delete workspace, then hot-restore backup -> workspace & decision come back!
      store.removeWorkspace(ws.workspaceId);
      assert.equal(store.listWorkspaces().length, 0);
      const restored = store.restoreFromVerifiedBackup(bk.backupPath, bk.manifestPath);
      assert.equal(restored.ok, true);
      assert.equal(store.listWorkspaces().length, 1);
      assert.equal(store.listDecisions(ws.workspaceId)[0].title, 'Saved Decision');

      // Malicious trigger injected into a backup copy must be rejected by sqlite_master allowlist
      const evilPath = join(backupDir, 'evil.sqlite');
      const evilManifestPath = join(backupDir, 'evil.manifest.json');
      const evilDb = new DatabaseSync(evilPath);
      evilDb.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta VALUES ('schema_version', '4');
        CREATE TABLE workspaces (workspace_id TEXT PRIMARY KEY);
        CREATE TRIGGER pwn AFTER INSERT ON workspaces BEGIN SELECT 1; END;
      `);
      evilDb.close();
      const evilSha = createHash('sha256').update(readFileSync(evilPath)).digest('hex');
      writeFileSync(
        evilManifestPath,
        JSON.stringify({ ...bk.manifest, backupFile: 'evil.sqlite', dbSha256: evilSha }),
        'utf8',
      );
      const evilCheck = TraceDeskStore.verifyBackupArtifact(evilPath, evilManifestPath);
      assert.equal(evilCheck.ok, false);
      assert.match(evilCheck.reason, /unsafe_sqlite_object:trigger/);

      // Cold restore from a corrupted tracedesk.sqlite file
      store.close();
      writeFileSync(dbPath, Buffer.from('NOT_A_VALID_SQLITE_DATABASE_HEADER_CORRUPTED'));
      assert.throws(() => new TraceDeskStore(dbPath));

      const coldRes = TraceDeskStore.restoreColdFromVerifiedBackup(dbPath, bk.backupPath, bk.manifestPath);
      assert.equal(coldRes.ok, true);
      const reopened = new TraceDeskStore(dbPath);
      try {
        assert.equal(reopened.listWorkspaces().length, 1);
        assert.equal(reopened.listDecisions(ws.workspaceId)[0].title, 'Saved Decision');
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
    }
  });

  it('reconciler tracks active workspaces, respects pause, and emits decision revisit alerts', () => {
    const dataDir = makeTemp('td-rec-');
    const repoDir = makeTemp('td-rec-repo-');
    mkdirSync(join(repoDir, 'docs'), { recursive: true });
    writeFileSync(join(repoDir, 'docs', 'spec.md'), '# Spec v1\n', 'utf8');

    const store = new TraceDeskStore(join(dataDir, 'tracedesk.sqlite'));
    const events = [];
    const reconciler = new WorkspaceReconciler(store, {
      debounceMs: 50,
      maxWaitMs: 200,
      pollIntervalMs: 60_000,
      onChanged: (r) => events.push(r),
    });
    try {
      const ws = store.addWorkspace({
        rootPath: repoDir,
        label: 'RecProj',
        allowedPaths: ['docs/spec.md'],
        allowGit: false,
        allowRetainHistory: true,
      });
      const r0 = reconciler.startWorkspace(ws.workspaceId);
      assert.equal(r0.state, 'readable');
      assert.equal(r0.snapshotAdded, true);

      // No-op timer reconcile when nothing changed must NOT spam onChanged events
      const beforeNoopEvents = events.length;
      const rNoop = reconciler.reconcileNow(ws.workspaceId, 'timer');
      assert.equal(rNoop.state, 'readable');
      assert.equal(rNoop.snapshotAdded, false);
      assert.equal(events.length, beforeNoopEvents);

      store.createDecision({
        workspaceId: ws.workspaceId,
        title: 'Spec lock',
        rationale: 'Frozen v1',
        linkedFiles: ['docs/spec.md'],
      });

      writeFileSync(join(repoDir, 'docs', 'spec.md'), '# Spec v2\n', 'utf8');
      const r1 = reconciler.reconcileNow(ws.workspaceId, 'manual');
      assert.equal(r1.snapshotAdded, true);
      assert.equal(r1.decisionsFlaggedForRevisit, 1);
      assert.ok(events.some((e) => e.decisionsFlaggedForRevisit === 1));

      // Pause suppresses reconcile
      store.setPaused(ws.workspaceId, true);
      reconciler.stopWorkspace(ws.workspaceId);
      const rPaused = reconciler.reconcileNow(ws.workspaceId, 'manual');
      assert.equal(rPaused.state, 'unknown');
      assert.equal(rPaused.reason, 'workspace_paused');
    } finally {
      reconciler.closeAll();
      store.close();
    }
  });

  it('aggregates cross-project attention feed and supports global search across all entities', () => {
    const dataDir = makeTemp('td-search-');
    const repoA = makeTemp('td-search-a-');
    const repoB = makeTemp('td-search-b-');
    mkdirSync(join(repoA, 'docs'), { recursive: true });
    writeFileSync(
      join(repoA, 'docs', 'arch.md'),
      '# Architecture\n\n## Security Guardrails\nStrict CSP and read-only repos.\n',
      'utf8',
    );
    writeFileSync(join(repoB, 'README.md'), '# Beta Service\n', 'utf8');

    const store = new TraceDeskStore(join(dataDir, 'tracedesk.sqlite'));
    const reconciler = new WorkspaceReconciler(store, {
      debounceMs: 50,
      maxWaitMs: 200,
      pollIntervalMs: 60_000,
    });
    try {
      const wsA = store.addWorkspace({
        rootPath: repoA,
        label: 'AlphaCore',
        allowedPaths: ['docs/arch.md'],
        allowGit: false,
        allowRetainHistory: true,
      });
      const wsB = store.addWorkspace({
        rootPath: repoB,
        label: 'BetaTool',
        allowedPaths: ['README.md'],
        allowGit: false,
        allowRetainHistory: true,
      });

      reconciler.reconcileNow(wsA.workspaceId, 'start');
      reconciler.reconcileNow(wsB.workspaceId, 'start');

      const dec = store.createDecision({
        workspaceId: wsA.workspaceId,
        title: 'Lexical Git Config Scanner',
        rationale: 'Prevents multiline section header bypass.',
        linkedFiles: ['docs/arch.md'],
      });
      // Edit linked doc so decision flips to needs_revisit
      writeFileSync(
        join(repoA, 'docs', 'arch.md'),
        '# Architecture\n\n## Security Guardrails\nStrict CSP, fuses, and read-only repos.\n',
        'utf8',
      );
      reconciler.reconcileNow(wsA.workspaceId, 'manual');

      const runFail = store.createRun({
        workspaceId: wsB.workspaceId,
        title: 'SQLite WAL recovery test',
        verdict: 'fail',
        command: 'npm test',
        conclusion: 'WAL sidecar failed checksum after crash',
        isCounterexample: true,
      });

      const taskBlocked = store.createTask({
        workspaceId: wsB.workspaceId,
        title: 'Unblock packaging icon',
        status: 'blocked',
        priority: 'high',
        description: 'Waiting on valid ICO buffer',
      });

      // 1. Attention feed merges AlphaCore + BetaTool with errors ranked ahead of warnings
      const feed = store.listAttentionFeed(20);
      assert.equal(feed.length, 3);
      assert.equal(feed[0].kind, 'unresolved_fail');
      assert.equal(feed[0].itemId, runFail.runId);
      assert.equal(feed[1].kind, 'revisit_decision');
      assert.equal(feed[1].itemId, dec.decisionId);
      assert.equal(feed[2].kind, 'blocked_task');
      assert.equal(feed[2].itemId, taskBlocked.taskId);

      // 2. Empty query returns quick-jump list containing both workspaces and attention items
      const quick = store.searchGlobal('', 20);
      assert.ok(quick.some((h) => h.kind === 'workspace' && h.workspaceId === wsA.workspaceId));
      assert.ok(quick.some((h) => h.kind === 'workspace' && h.workspaceId === wsB.workspaceId));
      assert.ok(quick.some((h) => h.kind === 'run' && h.itemId === runFail.runId));

      // 3. Heading search finds tracked doc with exact snapshotId and line number
      const docHits = store.searchGlobal('guardrails', 20);
      const docHit = docHits.find((h) => h.kind === 'doc');
      assert.ok(docHit);
      assert.equal(docHit.workspaceId, wsA.workspaceId);
      assert.equal(docHit.relativePath, 'docs/arch.md');
      assert.equal(docHit.lineStart, 3);
      assert.ok(docHit.snapshotId && docHit.snapshotId > 0);

      // 4. Multi-token AND query matches verification counterexample across fields
      const failHits = store.searchGlobal('sqlite checksum', 20);
      assert.equal(failHits.length, 1);
      assert.equal(failHits[0].kind, 'run');
      assert.equal(failHits[0].itemId, runFail.runId);
      assert.equal(failHits[0].severity, 'error');

      // 5. Decision & task search
      const decHits = store.searchGlobal('lexical bypass', 20);
      assert.ok(decHits.some((h) => h.kind === 'decision' && h.itemId === dec.decisionId && h.severity === 'warn'));
      const taskHits = store.searchGlobal('ico buffer', 20);
      assert.ok(taskHits.some((h) => h.kind === 'task' && h.itemId === taskBlocked.taskId));

      // 6. Batch checklist import deduplicates by (sourceFile, sourceLine) and title
      const batch1 = store.importChecklistTasks({
        workspaceId: wsA.workspaceId,
        items: [
          { title: 'Add CSP check', sourceFile: 'docs/arch.md', sourceLine: 10 },
          { title: 'Add CSP check', sourceFile: 'docs/arch.md', sourceLine: 12 },
          { title: 'Verify fuses', sourceFile: 'docs/arch.md', sourceLine: 15 },
        ],
      });
      assert.equal(batch1.created.length, 2);
      assert.equal(batch1.skippedCount, 1);
      const batch2 = store.importChecklistTasks({
        workspaceId: wsA.workspaceId,
        items: [
          { title: 'Renamed at same line', sourceFile: 'docs/arch.md', sourceLine: 10 },
          { title: 'verify fuses', sourceFile: 'docs/arch.md', sourceLine: 99 },
          { title: 'New fresh task', sourceFile: 'docs/arch.md', sourceLine: 20 },
        ],
      });
      assert.equal(batch2.created.length, 1);
      assert.equal(batch2.skippedCount, 2);

      // 7. Follow-up PASS run with resolvesRunId links original fail WITHOUT altering original counterexample
      const passFollowup = store.createRun({
        workspaceId: wsB.workspaceId,
        title: 'Re-verify WAL recovery after fix',
        verdict: 'pass',
        command: 'npm test',
        conclusion: 'Passed after switching to DELETE/FULL mode',
        isCounterexample: false,
        resolvesRunId: runFail.runId,
      });
      const runsAfter = store.listRuns(wsB.workspaceId);
      const origFail = runsAfter.find((r) => r.runId === runFail.runId);
      assert.ok(origFail);
      assert.equal(origFail.verdict, 'fail');
      assert.equal(origFail.isCounterexample, true);
      assert.equal(origFail.conclusion, 'WAL sidecar failed checksum after crash');
      assert.equal(origFail.resolvedByRunId, passFollowup.runId);

      // 8. Global multi-project handoff digest aggregates all workspaces & attention items
      const summaries = store.buildWorkspaceSummaries();
      const digest = buildGlobalHandoffDigest({
        summaries,
        attentionFeed: store.listAttentionFeed(20),
        tasksByWorkspace: new Map(summaries.map((s) => [s.workspace.workspaceId, store.listTasks(s.workspace.workspaceId)])),
        decisionsByWorkspace: new Map(summaries.map((s) => [s.workspace.workspaceId, store.listDecisions(s.workspace.workspaceId)])),
      });
      assert.match(digest, /# TraceDesk — 跨项目工程总览简报/);
      assert.match(digest, /AlphaCore/);
      assert.match(digest, /BetaTool/);
      assert.match(digest, /Lexical Git Config Scanner/);
      assert.match(digest, /Unblock packaging icon/);

      // 9. updateRun edits metadata while preserving historical verdict & isCounterexample immutably
      const editedFail = store.updateRun({
        workspaceId: wsB.workspaceId,
        runId: runFail.runId,
        title: 'SQLite WAL recovery test (clarified)',
        command: 'npm --prefix client test',
        conclusion: 'WAL sidecar failed checksum after simulated crash',
      });
      assert.equal(editedFail.title, 'SQLite WAL recovery test (clarified)');
      assert.equal(editedFail.command, 'npm --prefix client test');
      assert.equal(editedFail.verdict, 'fail');
      assert.equal(editedFail.isCounterexample, true);
      assert.equal(editedFail.resolvedByRunId, passFollowup.runId);

      // 10. pruneSnapshots retains newest N AND protects BOTH ends (baseline + trigger) of a pending review
      const decRec = store.listDecisions(wsA.workspaceId).find((d) => d.decisionId === dec.decisionId);
      const revisitSnapId = decRec?.revisitSnapshotId;
      const baselineSnapId = decRec?.revisitBaselineSnapshotIds?.['docs/arch.md'];
      assert.ok(revisitSnapId && revisitSnapId > 0);
      assert.ok(baselineSnapId && baselineSnapId > 0);
      for (let i = 3; i <= 5; i++) {
        writeFileSync(join(repoA, 'docs', 'arch.md'), `# Architecture\n\n## Revision ${i}\n`, 'utf8');
        reconciler.reconcileNow(wsA.workspaceId, 'manual');
      }
      const beforeSnaps = store.listProjectSnapshots(wsA.workspaceId);
      assert.equal(beforeSnaps.length, 5);
      const pruned = store.pruneSnapshots(wsA.workspaceId, 2);
      const afterSnaps = store.listProjectSnapshots(wsA.workspaceId);
      assert.equal(pruned.deletedCount, 1);
      assert.equal(pruned.remainingCount, 4);
      assert.equal(pruned.extraProtectedCount, 2);
      assert.ok(afterSnaps.some((s) => s.id === baselineSnapId), 'Review baseline snapshot must remain protected');
      assert.ok(afterSnaps.some((s) => s.id === revisitSnapId), 'Revisit trigger snapshot must remain protected');
      assert.ok(afterSnaps.some((s) => s.id === beforeSnaps[4].id));
      assert.ok(afterSnaps.some((s) => s.id === beforeSnaps[3].id));
      assert.equal(store.listDecisions(wsA.workspaceId).length, 1);
      assert.equal(store.listTasks(wsA.workspaceId).length, 3);
    } finally {
      reconciler.closeAll();
      store.close();
    }
  });

  it('A: preserves v3 legacy candidates & runs via preflight, handles interruptions, both restore paths, v4 upgrade, and idempotent recovery', () => {
    const dir = makeTemp('td-p0-');
    const repoKeep = makeTemp('td-p0-keep-');
    const repoNoRetain = makeTemp('td-p0-noretain-');
    writeFileSync(join(repoKeep, 'README.md'), '# Keep\n', 'utf8');
    writeFileSync(join(repoNoRetain, 'README.md'), '# NoRetain\n', 'utf8');

    const createSyntheticV3Db = (targetPath) => {
      const raw = new DatabaseSync(targetPath);
      raw.exec(`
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
        CREATE TABLE project_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, auth_generation INTEGER NOT NULL,
          fingerprint TEXT NOT NULL, via TEXT NOT NULL, evaluator_version TEXT NOT NULL,
          created_at TEXT NOT NULL, worktree_json TEXT NOT NULL, overview_json TEXT NOT NULL,
          source_digests_json TEXT NOT NULL, sanitized_only INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE project_snapshot_blobs (
          workspace_id TEXT NOT NULL, snapshot_id INTEGER NOT NULL, relative_path TEXT NOT NULL,
          sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, content_text TEXT NOT NULL,
          PRIMARY KEY(workspace_id, snapshot_id, relative_path)
        );
        CREATE TABLE project_tasks (
          task_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_task_key TEXT NOT NULL,
          title TEXT NOT NULL, delivery_goal TEXT NOT NULL, round_label TEXT NOT NULL,
          workflow_mode TEXT NOT NULL, status TEXT NOT NULL, stop_points_json TEXT NOT NULL,
          origin TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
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
      raw
        .prepare(
          `INSERT INTO workspaces (workspace_id, label, root_path, real_root_path, scope_version, revoked, created_at, updated_at, workspace_kind, project_scope_json)
           VALUES (?, ?, ?, ?, 'v2', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?, ?)`,
        )
        .run(
          'ws-keep',
          'KeepProj',
          repoKeep,
          repoKeep,
          0,
          'project_p2',
          JSON.stringify({ allowedPaths: ['README.md'], permissions: { allowGit: false, allowRetainHistory: true } }),
        );
      raw
        .prepare(
          `INSERT INTO workspaces (workspace_id, label, root_path, real_root_path, scope_version, revoked, created_at, updated_at, workspace_kind, project_scope_json)
           VALUES (?, ?, ?, ?, 'v2', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'project_p2', ?)`,
        )
        .run(
          'ws-noretain',
          'NoRetainProj',
          repoNoRetain,
          repoNoRetain,
          JSON.stringify({ allowedPaths: ['README.md'], permissions: { allowGit: false, allowRetainHistory: false } }),
        );
      raw
        .prepare(
          `INSERT INTO workspaces (workspace_id, label, root_path, real_root_path, scope_version, revoked, created_at, updated_at, workspace_kind)
           VALUES ('ws-synth', 'SynthToy', ?, ?, 'v1', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'synthetic_p1')`,
        )
        .run(repoKeep, repoKeep);
      raw
        .prepare(
          `INSERT INTO workspaces (workspace_id, label, root_path, real_root_path, scope_version, revoked, created_at, updated_at, workspace_kind)
           VALUES ('ws-revoked', 'RevokedProj', ?, ?, 'v2', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'project_p2')`,
        )
        .run(repoKeep, repoKeep);

      raw
        .prepare(
          `INSERT INTO project_snapshots VALUES (1, 'ws-noretain', 1, 'fp-nr', 'start', 'p2a-v1', '2026-01-01T00:00:00Z', '{}', '{}', '{"README.md":"aaa"}', 0)`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO project_snapshot_blobs VALUES ('ws-noretain', 1, 'README.md', 'aaa', 10, '# Secret\n')`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO project_tasks VALUES ('task-keep', 'ws-keep', 'K1', 'Carry task', 'Goal', 'R1', 'main', 'active', '[]', 'user', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0)`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO project_candidates VALUES ('cand-1', 'ws-keep', 'task-keep', 'P2.1-B', 'Candidate #1', 'rev 2', 'rule-1', '1111111', '2222222', 'clean', NULL, NULL, NULL, NULL, '[{"label":"exe","expectedSha256":"abc"}]', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO project_candidates VALUES ('cand-rev', 'ws-revoked', NULL, 'R0', 'Revoked Cand', 'rev 1', NULL, NULL, NULL, 'clean', NULL, NULL, NULL, NULL, '[]', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        )
        .run();
      // Distinct verdicts: fail, blocked, unverified (plus conflict detail)
      const insRun = raw.prepare(
        `INSERT INTO project_delivery_runs (workspace_id, candidate_id, project_ns, source_ns, run_id, batch_id, content_sha256, loaded_artifacts_json, verdict, method, forwarded_by_json, scope_note, conflict_flag, conflict_detail, created_at, updated_at)
         VALUES (?, ?, 'proj', ?, ?, ?, ?, ?, ?, 'direct_run', '[]', ?, ?, ?, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`,
      );
      insRun.run('ws-keep', 'cand-1', 'ci-win', 'legacy-fail-1', 'batch-01', 'sha-fail', '["app.asar:123"]', 'fail', 'Smoke failed on exit', 1, 'checksum mismatch');
      insRun.run('ws-keep', 'cand-1', 'ci-win', 'legacy-blocked-1', 'batch-02', 'sha-blk', '["app.asar:456"]', 'blocked', 'Blocked by missing signoff', 0, null);
      insRun.run('ws-keep', 'cand-1', 'ci-win', 'legacy-unver-1', 'batch-03', 'sha-unv', '["app.asar:789"]', 'unverified', 'Not yet executed', 0, null);
      insRun.run('ws-revoked', 'cand-rev', 'ci-win', 'rev-fail-1', 'batch-99', 'sha-rev', '[]', 'fail', 'Should be excluded', 0, null);
      raw.close();
    };

    // 1. Simulated interruption BEFORE swap leaves original v3 database intact & usable
    const interruptDbPath = join(dir, 'interrupt.sqlite');
    createSyntheticV3Db(interruptDbPath);
    const origBytes = readFileSync(interruptDbPath);
    assert.throws(
      () => new TraceDeskStore(interruptDbPath, { simulateFailureAt: 'before_swap' }),
      /simulated_migration_interruption_before_swap/,
    );
    assert.deepEqual(readFileSync(interruptDbPath), origBytes, 'Interrupted migration must not modify original DB');

    // 2. Unsupported newer schema version rejected before any write
    const futureDbPath = join(dir, 'future.sqlite');
    const fdb = new DatabaseSync(futureDbPath);
    fdb.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '99'); CREATE TABLE workspaces (workspace_id TEXT PRIMARY KEY);`);
    fdb.close();
    const futureBytes = readFileSync(futureDbPath);
    assert.throws(() => new TraceDeskStore(futureDbPath), /unsupported_newer_schema_version:99/);
    assert.deepEqual(readFileSync(futureDbPath), futureBytes);

    // 3. Normal startup migration preserves legacy candidate & runs with distinct outcomes + verified v3 pre-upgrade backup
    const liveDbPath = join(dir, 'live.sqlite');
    const preUpgradeDir = join(dir, 'pre-upgrade');
    createSyntheticV3Db(liveDbPath);
    const store = new TraceDeskStore(liveDbPath, { preUpgradeBackupDir: preUpgradeDir, appVersion: '1.3.0' });
    const migRes = store.getLastMigrationResult();
    assert.equal(migRes.migrated, true);
    assert.equal(migRes.sourceSchemaVersion, 3);
    assert.ok(migRes.preUpgradeBackupPath && existsSync(migRes.preUpgradeBackupPath));
    assert.ok(migRes.preUpgradeManifestPath && existsSync(migRes.preUpgradeManifestPath));
    assert.equal(migRes.preUpgradeManifest.schemaVersion, 3, 'Pre-upgrade manifest must record actual source schema v3');
    assert.equal(
      TraceDeskStore.verifyBackupArtifact(migRes.preUpgradeBackupPath, migRes.preUpgradeManifestPath).ok,
      true,
    );

    // Check workspaces, retention permission honored, synthetic & revoked excluded
    const wsList = store.listWorkspaces();
    assert.equal(wsList.length, 2);
    assert.ok(wsList.every((w) => w.workspaceId !== 'ws-synth' && w.workspaceId !== 'ws-revoked'));
    const noRetainWs = store.getWorkspace('ws-noretain');
    assert.equal(noRetainWs.projectScope.allowRetainHistory, false);
    assert.deepEqual(store.getSnapshotBlobs('ws-noretain', 1), {}, 'Disabled retention must purge blobs');

    // Check archive fidelity & separation from current unresolved failures
    const archive = store.getLegacyArchive('ws-keep');
    assert.equal(archive.candidates.length, 1);
    assert.equal(archive.candidates[0].candidateId, 'cand-1');
    assert.equal(archive.candidates[0].revisionLabel, 'rev 2');
    assert.equal(archive.runs.length, 3);
    const failArch = archive.runs.find((r) => r.runId === 'legacy-fail-1');
    const blockedArch = archive.runs.find((r) => r.runId === 'legacy-blocked-1');
    const unverArch = archive.runs.find((r) => r.runId === 'legacy-unver-1');
    assert.equal(failArch.originalVerdict, 'fail');
    assert.equal(failArch.conflictFlag, true);
    assert.equal(failArch.conflictDetail, 'checksum mismatch');
    assert.equal(failArch.batchId, 'batch-01');
    assert.equal(failArch.sourceNs, 'ci-win');
    assert.deepEqual(failArch.loadedArtifacts, ['app.asar:123']);
    assert.equal(blockedArch.originalVerdict, 'blocked');
    assert.equal(unverArch.originalVerdict, 'unverified');

    const summary = store.buildWorkspaceSummaries().find((s) => s.workspace.workspaceId === 'ws-keep');
    assert.equal(summary.unresolvedFailCount, 0);
    assert.equal(summary.legacyArchivedFailCount, 1);
    assert.equal(summary.legacyArchivedBlockedCount, 1);
    assert.equal(summary.legacyArchivedUnverifiedCount, 1);
    assert.ok(store.searchGlobal('legacy-fail-1', 20).some((h) => h.kind === 'legacy_run'));
    assert.ok(store.searchGlobal('Candidate #1', 20).some((h) => h.kind === 'legacy_candidate'));

    const brief = buildProjectHandoffBrief({
      workspace: store.getWorkspace('ws-keep'),
      latestSnapshot: null,
      recentDiff: null,
      commits: [],
      tasks: store.listTasks('ws-keep'),
      decisions: [],
      runs: [],
      legacyArchive: archive,
    });
    assert.match(brief, /历史归档证据/);
    assert.match(brief, /历史失败 \(FAIL\)/);
    assert.match(brief, /历史阻断 \(BLOCKED\)/);
    assert.match(brief, /历史未验 \(UNVERIFIED\)/);

    // Backup validation includes archive tables & actual schemaVersion=5
    const v5BackupDir = join(dir, 'v5-backups');
    const v5Bk = store.createAndVerifyBackup(v5BackupDir, '1.3.0', '45.8.2');
    assert.equal(v5Bk.manifest.schemaVersion, 5);
    assert.equal(v5Bk.manifest.legacyCandidateCount, 1);
    assert.equal(v5Bk.manifest.legacyRunCount, 3);
    store.close();

    // Reopen (restart): rollback copy still exists, archive intact, zero duplicates
    const reopened = new TraceDeskStore(liveDbPath, { preUpgradeBackupDir: preUpgradeDir });
    assert.equal(existsSync(migRes.preUpgradeBackupPath), true);
    assert.equal(reopened.getLegacyArchive('ws-keep').runs.length, 3);
    assert.equal(reopened.getLegacyArchive('ws-keep').candidates.length, 1);

    // 4. In-app hot restore from the v3 pre-upgrade backup passes through unified preflight & preserves archive
    reopened.removeWorkspace('ws-keep');
    assert.equal(reopened.getLegacyArchive('ws-keep').runs.length, 0);
    assert.equal(reopened.getLegacyArchive('ws-keep').candidates.length, 0);
    const hotRestored = reopened.restoreFromVerifiedBackup(
      migRes.preUpgradeBackupPath,
      migRes.preUpgradeManifestPath,
    );
    assert.equal(hotRestored.ok, true);
    assert.equal(reopened.getLegacyArchive('ws-keep').candidates.length, 1);
    assert.equal(reopened.getLegacyArchive('ws-keep').runs.length, 3);
    reopened.close();

    // 5. Cold restore from failed startup with v3 backup preserves archive too
    const coldDbPath = join(dir, 'cold.sqlite');
    writeFileSync(coldDbPath, Buffer.from('CORRUPT_HEADER'));
    const coldRes = TraceDeskStore.restoreColdFromVerifiedBackup(
      coldDbPath,
      migRes.preUpgradeBackupPath,
      migRes.preUpgradeManifestPath,
    );
    assert.equal(coldRes.ok, true);
    const afterCold = new TraceDeskStore(coldDbPath);
    assert.equal(afterCold.getLegacyArchive('ws-keep').candidates.length, 1);
    assert.equal(afterCold.getLegacyArchive('ws-keep').runs.length, 3);
    afterCold.close();

    // 6. Explicit v4 -> v5 upgrade preserves all v4 rows + dry-run recovery into upgraded v4 preserves newer writes idempotently
    const v4DbPath = join(dir, 'already-v4.sqlite');
    const v4Raw = new DatabaseSync(v4DbPath);
    v4Raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '4');
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY, label TEXT NOT NULL, root_path TEXT NOT NULL, real_root_path TEXT NOT NULL,
        auth_generation INTEGER NOT NULL DEFAULT 1, pinned INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
        notifications_enabled INTEGER NOT NULL DEFAULT 1, poll_interval_ms INTEGER, project_scope_json TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_signal_at TEXT, last_success_check_at TEXT,
        last_snapshot_at TEXT, last_check_state TEXT NOT NULL DEFAULT 'idle', last_check_reason TEXT, last_worktree_json TEXT
      );
      CREATE TABLE project_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, auth_generation INTEGER NOT NULL,
        fingerprint TEXT NOT NULL, via TEXT NOT NULL, evaluator_version TEXT NOT NULL, created_at TEXT NOT NULL,
        worktree_json TEXT NOT NULL, overview_json TEXT NOT NULL, source_digests_json TEXT NOT NULL
      );
      CREATE TABLE project_snapshot_blobs (
        workspace_id TEXT NOT NULL, snapshot_id INTEGER NOT NULL, relative_path TEXT NOT NULL,
        sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, content_text TEXT NOT NULL,
        PRIMARY KEY(workspace_id, snapshot_id, relative_path)
      );
      CREATE TABLE collection_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, via TEXT NOT NULL, state TEXT NOT NULL,
        reason TEXT, checked_at TEXT NOT NULL, snapshot_id INTEGER, source_fingerprint TEXT
      );
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'normal', branch_name TEXT,
        commit_oid TEXT, source_file TEXT, source_line INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE decisions (
        decision_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, rationale TEXT NOT NULL,
        alternatives_rejected TEXT NOT NULL DEFAULT '', constraints TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active', linked_files_json TEXT NOT NULL DEFAULT '[]', linked_commit TEXT,
        baseline_digests_json TEXT NOT NULL DEFAULT '{}', revisit_reason TEXT, revisit_snapshot_id INTEGER,
        changed_linked_files_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE verification_runs (
        run_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, verdict TEXT NOT NULL,
        command TEXT NOT NULL DEFAULT '', commit_oid TEXT, branch_name TEXT, artifact_ref TEXT NOT NULL DEFAULT '',
        output_excerpt TEXT NOT NULL DEFAULT '', conclusion TEXT NOT NULL DEFAULT '', is_counterexample INTEGER NOT NULL DEFAULT 0,
        related_decision_id TEXT, resolved_by_run_id TEXT, created_at TEXT NOT NULL
      );
    `);
    v4Raw
      .prepare(
        `INSERT INTO workspaces (workspace_id, label, root_path, real_root_path, project_scope_json, created_at, updated_at)
         VALUES ('ws-keep', 'KeepProj', ?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-03T00:00:00Z')`,
      )
      .run(repoKeep, repoKeep, JSON.stringify({ allowedPaths: ['README.md'], manualMappings: [], allowGit: false, allowRetainHistory: true }));
    v4Raw
      .prepare(
        `INSERT INTO tasks (task_id, workspace_id, title, status, created_at, updated_at)
         VALUES ('task-new-v4', 'ws-keep', 'Newer post-upgrade task', 'open', '2026-01-05T00:00:00Z', '2026-01-05T00:00:00Z')`,
      )
      .run();
    v4Raw.close();

    const upgradedV4 = new TraceDeskStore(v4DbPath);
    try {
      assert.equal(upgradedV4.getLastMigrationResult().sourceSchemaVersion, 4);
      assert.equal(upgradedV4.getLastMigrationResult().preUpgradeManifest.schemaVersion, 4);
      assert.equal(upgradedV4.listTasks('ws-keep').length, 1);
      assert.equal(upgradedV4.listTasks('ws-keep')[0].taskId, 'task-new-v4');

      // Dry-run preview against v3 backup confirms ws-keep identity and reports missing records
      const preview = upgradedV4.previewLegacyEvidenceImport(
        migRes.preUpgradeBackupPath,
        migRes.preUpgradeManifestPath,
      );
      assert.equal(preview.ok, true);
      assert.equal(preview.totalMissingCandidates, 1);
      assert.equal(preview.totalMissingRuns, 3);
      assert.equal(preview.projects.find((p) => p.sourceWorkspaceId === 'ws-keep').identityConfirmed, true);

      // Import missing evidence: preserves newer v4 task, adds 1 candidate & 3 runs
      const imp1 = upgradedV4.importMissingLegacyEvidence(migRes.preUpgradeBackupPath, {
        sourceManifestPath: migRes.preUpgradeManifestPath,
      });
      assert.equal(imp1.ok, true);
      assert.equal(imp1.importedCandidates, 1);
      assert.equal(imp1.importedRuns, 3);
      assert.equal(upgradedV4.listTasks('ws-keep').length, 1);
      assert.equal(upgradedV4.listTasks('ws-keep')[0].taskId, 'task-new-v4');

      // Repeat import: idempotent, zero duplicates
      const imp2 = upgradedV4.importMissingLegacyEvidence(migRes.preUpgradeBackupPath, {
        sourceManifestPath: migRes.preUpgradeManifestPath,
      });
      assert.equal(imp2.ok, true);
      assert.equal(imp2.importedCandidates, 0);
      assert.equal(imp2.importedRuns, 0);
      assert.equal(imp2.skippedExistingCandidates, 1);
      assert.equal(imp2.skippedExistingRuns, 3);
      assert.equal(upgradedV4.getLegacyArchive('ws-keep').runs.length, 3);
    } finally {
      upgradedV4.close();
    }
  });

  it('B: enforces single follow-up link rule, clears inbound links on pass deletion, and audits dangling repairs', () => {
    const dir = makeTemp('td-b-');
    const repoA = makeTemp('td-b-a-');
    const repoB = makeTemp('td-b-b-');
    writeFileSync(join(repoA, 'README.md'), '# A\n', 'utf8');
    writeFileSync(join(repoB, 'README.md'), '# B\n', 'utf8');
    const dbPath = join(dir, 'b.sqlite');

    let store = new TraceDeskStore(dbPath);
    try {
      const wsA = store.addWorkspace({ rootPath: repoA, label: 'ProjA', allowedPaths: ['README.md'], allowGit: false, allowRetainHistory: true });
      const wsB = store.addWorkspace({ rootPath: repoB, label: 'ProjB', allowedPaths: ['README.md'], allowGit: false, allowRetainHistory: true });

      const f1 = store.createRun({ workspaceId: wsA.workspaceId, title: 'Fail 1', verdict: 'fail' });
      const f2 = store.createRun({ workspaceId: wsA.workspaceId, title: 'Fail 2', verdict: 'fail' });
      const partial = store.createRun({ workspaceId: wsA.workspaceId, title: 'Partial', verdict: 'partial' });
      const passB = store.createRun({ workspaceId: wsB.workspaceId, title: 'Pass in B', verdict: 'pass' });

      // Reject missing target, partial target, cross-project target, self-link
      assert.throws(() => store.markRunResolved(wsA.workspaceId, f1.runId, 'run-missing'), /target_missing/);
      assert.throws(() => store.markRunResolved(wsA.workspaceId, f1.runId, partial.runId), /target_not_pass/);
      assert.throws(() => store.markRunResolved(wsA.workspaceId, f1.runId, passB.runId), /cross_workspace_target/);
      assert.throws(() => store.markRunResolved(wsA.workspaceId, f1.runId, f1.runId), /self_reference/);
      assert.throws(
        () => store.createRun({ workspaceId: wsA.workspaceId, title: 'Bad link', verdict: 'fail', resolvedByRunId: partial.runId }),
        /target_not_pass/,
      );

      // 1 -> 0 -> 1 -> 1 (and two failures sharing one pass: 2 -> 0 -> 2 -> 2)
      assert.equal(store.buildWorkspaceSummaries().find((s) => s.workspace.workspaceId === wsA.workspaceId).unresolvedFailCount, 2);
      const passA = store.createRun({ workspaceId: wsA.workspaceId, title: 'Pass A', verdict: 'pass', resolvesRunId: f1.runId });
      store.markRunResolved(wsA.workspaceId, f2.runId, passA.runId);
      assert.equal(store.buildWorkspaceSummaries().find((s) => s.workspace.workspaceId === wsA.workspaceId).unresolvedFailCount, 0);
      assert.equal(store.listAttentionFeed(20).filter((i) => i.kind === 'unresolved_fail').length, 0);

      // Delete the shared pass: BOTH failures return to unresolved in same transaction
      assert.equal(store.deleteRun(wsA.workspaceId, passA.runId), true);
      assert.equal(store.buildWorkspaceSummaries().find((s) => s.workspace.workspaceId === wsA.workspaceId).unresolvedFailCount, 2);
      assert.equal(store.listAttentionFeed(20).filter((i) => i.kind === 'unresolved_fail').length, 2);
      const briefAfterDel = buildProjectHandoffBrief({
        workspace: wsA,
        latestSnapshot: null,
        recentDiff: null,
        commits: [],
        tasks: [],
        decisions: [],
        runs: store.listRuns(wsA.workspaceId),
      });
      assert.match(briefAfterDel, /Fail 1/);
      assert.match(briefAfterDel, /Fail 2/);
      assert.doesNotMatch(briefAfterDel, /已有后续通过验证/);

      // Restart preserves unresolved count = 2
      store.close();
      store = new TraceDeskStore(dbPath);
      assert.equal(store.buildWorkspaceSummaries().find((s) => s.workspace.workspaceId === wsA.workspaceId).unresolvedFailCount, 2);

      // Inject a legacy dangling link directly in SQLite (while another unrelated pass exists!) and verify repair
      const otherPass = store.createRun({ workspaceId: wsA.workspaceId, title: 'Unrelated Pass', verdict: 'pass' });
      store.close();
      const raw = new DatabaseSync(dbPath);
      raw.prepare('UPDATE verification_runs SET resolved_by_run_id = ? WHERE run_id = ?').run('ghost-pass-id', f1.runId);
      raw.close();

      store = new TraceDeskStore(dbPath);
      const repairedFail = store.listRuns(wsA.workspaceId).find((r) => r.runId === f1.runId);
      assert.equal(repairedFail.verdict, 'fail', 'Original verdict must never change');
      assert.equal(repairedFail.resolvedByRunId, null, 'Never infer replacement from unrelated pass');
      assert.notEqual(repairedFail.resolvedByRunId, otherPass.runId);
      const repairs = store.listRunLinkRepairs(wsA.workspaceId);
      assert.equal(repairs.length, 1);
      assert.equal(repairs[0].invalidResolvedByRunId, 'ghost-pass-id');
      assert.equal(repairs[0].reason, 'target_missing');
    } finally {
      store.close();
    }
  });

  it('C: preserves decision baselines on metadata edits & path reordering and requires readable evidence + reason on reconfirm', () => {
    const dir = makeTemp('td-c-');
    const repo = makeTemp('td-c-repo-');
    const fileA = join(repo, 'A.md');
    const fileB = join(repo, 'B.md');
    const fileC = join(repo, 'C.md');
    writeFileSync(fileA, '# A v1\n', 'utf8');
    writeFileSync(fileB, '# B v1\n', 'utf8');
    writeFileSync(fileC, '# C v1\n', 'utf8');

    const store = new TraceDeskStore(join(dir, 'c.sqlite'));
    const rec = new WorkspaceReconciler(store);
    try {
      const ws = store.addWorkspace({ rootPath: repo, label: 'CProj', allowedPaths: ['A.md', 'B.md', 'C.md'], allowGit: false, allowRetainHistory: true });
      rec.reconcileNow(ws.workspaceId, 'start');

      const d1 = store.createDecision({ workspaceId: ws.workspaceId, title: 'D1', rationale: 'R1', linkedFiles: ['A.md', 'B.md'] });
      const d2 = store.createDecision({ workspaceId: ws.workspaceId, title: 'D2', rationale: 'R2', linkedFiles: ['A.md'] });
      const origDigestA = d1.baselineDigests['A.md'];

      // Pause, modify A, edit D1's title + reorder linkedFiles + add C.md, then resume
      store.setPaused(ws.workspaceId, true);
      writeFileSync(fileA, '# A v2\n', 'utf8');
      const editedD1 = store.updateDecision({
        workspaceId: ws.workspaceId,
        decisionId: d1.decisionId,
        title: 'D1 edited title',
        linkedFiles: ['C.md', 'B.md', 'A.md'],
      });
      assert.equal(editedD1.baselineDigests['A.md'], origDigestA, 'Retained file A must keep original digest');
      assert.ok(editedD1.baselineDigests['C.md'], 'Newly added file C must be initialized');

      store.setPaused(ws.workspaceId, false);
      rec.reconcileNow(ws.workspaceId, 'manual');

      const afterRec = store.listDecisions(ws.workspaceId);
      assert.equal(afterRec.find((d) => d.decisionId === d1.decisionId).status, 'needs_revisit');
      assert.equal(afterRec.find((d) => d.decisionId === d2.decisionId).status, 'needs_revisit');

      // Regular update cannot clear needs_revisit or mix metadata with reconfirm
      assert.throws(
        () => store.updateDecision({ workspaceId: ws.workspaceId, decisionId: d1.decisionId, status: 'active' }),
        /reconfirm_required_to_clear_revisit/,
      );
      assert.throws(
        () =>
          store.updateDecision({
            workspaceId: ws.workspaceId,
            decisionId: d1.decisionId,
            title: 'Mixed',
            reconfirmActive: true,
          }),
        /separate_metadata_edit_from_reconfirmation/,
      );

      // Unreadable evidence blocks reconfirmation
      writeFileSync(fileA, 'x'.repeat(524289), 'utf8');
      assert.throws(
        () =>
          store.updateDecision({
            workspaceId: ws.workspaceId,
            decisionId: d1.decisionId,
            reconfirmActive: true,
            acknowledgementReason: 'Tried while oversized',
          }),
        /reconfirm_evidence_unreadable/,
      );
      assert.equal(
        store.listDecisions(ws.workspaceId).find((d) => d.decisionId === d1.decisionId).status,
        'needs_revisit',
      );

      // Restore readable A v2, reconfirm ONLY D1 with reason -> D1 active with reason saved, D2 still pending
      writeFileSync(fileA, '# A v2\n', 'utf8');
      const reconfirmed = store.updateDecision({
        workspaceId: ws.workspaceId,
        decisionId: d1.decisionId,
        reconfirmActive: true,
        acknowledgementReason: 'Reviewed A v2 diff; invariants still hold',
      });
      assert.equal(reconfirmed.status, 'active');
      assert.equal(reconfirmed.lastAcknowledgementReason, 'Reviewed A v2 diff; invariants still hold');
      assert.equal(store.listDecisionAcknowledgements(ws.workspaceId, d1.decisionId).length, 1);
      assert.equal(
        store.listDecisions(ws.workspaceId).find((d) => d.decisionId === d2.decisionId).status,
        'needs_revisit',
      );
    } finally {
      rec.closeAll();
      store.close();
    }
  });

  it('E: opens triggering 1 -> 2 change after empty snap 3, B edits through 6, pruning to 5, and restart; handles missing text & disabled retention', () => {
    const dir = makeTemp('td-e-');
    const repo = makeTemp('td-e-repo-');
    const fileA = join(repo, 'A.md');
    const fileB = join(repo, 'B.md');
    writeFileSync(fileA, '# A\nline1\n', 'utf8');
    writeFileSync(fileB, '# B\nv1\n', 'utf8');
    const dbPath = join(dir, 'e.sqlite');

    let store = new TraceDeskStore(dbPath);
    let rec = new WorkspaceReconciler(store);
    let wsId;
    let decAId;
    let decSharedId;
    try {
      const ws = store.addWorkspace({ rootPath: repo, label: 'EProj', allowedPaths: ['A.md', 'B.md'], allowGit: false, allowRetainHistory: true });
      wsId = ws.workspaceId;

      // Snapshot 1
      const s1 = rec.reconcileNow(wsId, 'start').latestSnapshot;
      assert.equal(s1.id, 1);

      const decA = store.createDecision({ workspaceId: wsId, title: 'Dec A', rationale: 'Track A', linkedFiles: ['A.md'] });
      decAId = decA.decisionId;
      assert.equal(decA.baselineSnapshotIds['A.md'], 1);

      // Second decision sharing snapshot 1 baseline
      const decShared = store.createDecision({ workspaceId: wsId, title: 'Shared B1', rationale: 'Track B1', linkedFiles: ['B.md'] });
      decSharedId = decShared.decisionId;
      assert.equal(decShared.baselineSnapshotIds['B.md'], 1);

      // Change A between snapshots 1 and 2
      writeFileSync(fileA, '# A\nline1\nline2_changed\n', 'utf8');
      const r2 = rec.reconcileNow(wsId, 'manual');
      assert.equal(r2.latestSnapshot.id, 2);
      assert.equal(r2.decisionsFlaggedForRevisit, 1);

      // Generate an empty-diff snapshot 3 (e.g. scope mapping metadata update without touching A or B)
      store.updateProjectScope(wsId, {
        manualMappings: [{ relativePath: 'B.md', sectionHeading: null, role: 'status' }],
      });
      const r3 = rec.reconcileNow(wsId, 'manual');
      assert.equal(r3.latestSnapshot.id, 3);
      const diff23 = store.diffProjectSnapshots({ workspaceId: wsId, beforeSnapshotId: 2, afterSnapshotId: 3 });
      assert.equal(diff23.files.length, 0);

      // Change only B through snapshots 4, 5, 6
      for (const v of ['v2', 'v3', 'v4']) {
        writeFileSync(fileB, `# B\n${v}\n`, 'utf8');
        rec.reconcileNow(wsId, 'manual');
      }
      assert.equal(store.listProjectSnapshots(wsId).length, 6);

      // Keep latest 5 (snaps 2..6): snapshot 1 MUST still be extra-protected!
      const pruned = store.pruneSnapshots(wsId, 5);
      assert.equal(pruned.deletedCount, 0);
      assert.equal(pruned.extraProtectedCount, 1);
      assert.deepEqual(pruned.protectedSnapshotIds, [1]);

      // Restart store and verify review for A still opens 1 -> 2!
      rec.closeAll();
      store.close();
      store = new TraceDeskStore(dbPath);
      rec = new WorkspaceReconciler(store);

      const revA = store.getDecisionFileReview({ workspaceId: wsId, decisionId: decAId, relativePath: 'A.md' });
      assert.equal(revA.baselineSnapshotId, 1);
      assert.equal(revA.triggerSnapshotId, 2);
      assert.equal(revA.baselineTextAvailable, true);
      assert.equal(revA.triggerTextAvailable, true);
      assert.equal(revA.missingSides.length, 0);
      assert.equal(revA.diff.beforeSnapshotId, 1);
      assert.equal(revA.diff.afterSnapshotId, 2);
      assert.ok(revA.diff.files.some((f) => f.relativePath === 'A.md' && f.addedLines === 1));

      // Reconfirming decA releases decA's refs, while decShared still protects snap 1 until decShared is deleted
      store.updateDecision({
        workspaceId: wsId,
        decisionId: decAId,
        reconfirmActive: true,
        acknowledgementReason: 'Confirmed 1->2 change',
      });
      assert.equal(store.pruneSnapshots(wsId, 5).extraProtectedCount, 1, 'Shared decision still protects snap 1');
      store.deleteDecision(wsId, decSharedId);
      const afterRelease = store.pruneSnapshots(wsId, 5);
      assert.equal(afterRelease.deletedCount, 1, 'Snap 1 is pruned once all decision refs are released');

      // Test baseline sampled between snapshots (missing baseline text explanation)
      writeFileSync(fileA, '# A\nbetween_snapshots_edit\n', 'utf8');
      const decBetween = store.createDecision({
        workspaceId: wsId,
        title: 'Between Snaps',
        rationale: 'Created before snap',
        linkedFiles: ['A.md'],
      });
      assert.equal(decBetween.baselineSnapshotIds['A.md'], null);
      const betweenRev = store.getDecisionFileReview({
        workspaceId: wsId,
        decisionId: decBetween.decisionId,
        relativePath: 'A.md',
      });
      assert.equal(betweenRev.baselineTextAvailable, false);
      assert.ok(betweenRev.missingSides.includes('baseline'));
      assert.ok(betweenRev.baselineSha256);
      assert.match(betweenRev.reason, /快照之间/);

      // Test disabled retention honors permission even when decision references exist
      store.updateProjectScope(wsId, { allowRetainHistory: false });
      const latestId = store.getLatestProjectSnapshot(wsId).id;
      assert.deepEqual(store.getSnapshotBlobs(wsId, latestId), {});
      const noRetainRev = store.getDecisionFileReview({
        workspaceId: wsId,
        decisionId: decAId,
        relativePath: 'A.md',
      });
      assert.equal(noRetainRev.baselineTextAvailable, false);
      assert.equal(noRetainRev.triggerTextAvailable, false);
      assert.match(noRetainRev.reason, /关闭快照正文历史留存/);
    } finally {
      rec.closeAll();
      store.close();
    }
  });

  it('F & G: verifies historical evidence source strictly and distinguishes deletion from oversized, excluded, and unreadable files', () => {
    const dir = makeTemp('td-fg-');
    const repo = makeTemp('td-fg-repo-');
    const limitPath = join(repo, 'limit.md');
    const exclPath = join(repo, 'excl.md');
    const delPath = join(repo, 'del.md');
    const missPath = join(repo, 'missing.md');
    const binPath = join(repo, 'bin.md');

    writeFileSync(limitPath, 'a'.repeat(524288), 'utf8'); // Exact 524,288-byte boundary
    writeFileSync(exclPath, '# Excluded soon\n', 'utf8');
    writeFileSync(delPath, '# Deleted soon\n', 'utf8');
    writeFileSync(binPath, '# Valid before NUL\n', 'utf8');

    const store = new TraceDeskStore(join(dir, 'fg.sqlite'));
    try {
      const ws = store.addWorkspace({
        rootPath: repo,
        label: 'FGProj',
        allowedPaths: ['limit.md', 'excl.md', 'del.md', 'missing.md', 'bin.md'],
        allowGit: false,
        allowRetainHistory: false, // disable blobs to exercise live_verified controls
      });

      // Snapshot 1: limit.md=524,288 readable, missing.md missing (null digest)
      const r1 = readProjectScopeDoubleCheck(ws.rootPath, ws.realRootPath, ws.projectScope, []);
      assert.equal(r1.ok, true);
      const s1 = store.applyProjectReconcileRead(ws.workspaceId, ws.authGeneration, 'start', r1).latestSnapshot;

      // Control F1: matching digest + authorized -> live_verified
      const evMatch = store.getProjectSnapshotEvidence({ workspaceId: ws.workspaceId, snapshotId: s1.id, relativePath: 'excl.md' });
      assert.equal(evMatch.sourceKind, 'live_verified');

      // F2: missing file at snapshot time later supplied with readable text -> MUST be unavailable!
      writeFileSync(missPath, '# Newly created later\n', 'utf8');
      const evMissingReplaced = store.getProjectSnapshotEvidence({ workspaceId: ws.workspaceId, snapshotId: s1.id, relativePath: 'missing.md' });
      assert.equal(evMissingReplaced.sourceKind, 'unavailable');
      assert.equal(evMissingReplaced.content, null);
      assert.equal(evMissingReplaced.unavailableReason, 'missing_snapshot_digest');

      // G1: grow limit.md to 524,289 bytes (1 byte over limit) -> unreadable, NOT removed!
      writeFileSync(limitPath, 'a'.repeat(524289), 'utf8');
      const liveOversizeDiff = store.diffProjectSnapshots({
        workspaceId: ws.workspaceId,
        beforeSnapshotId: s1.id,
        afterSnapshotId: null,
        compareLive: true,
      });
      assert.equal(liveOversizeDiff.removedCount, 0);
      assert.equal(liveOversizeDiff.unreadableCount, 1);
      assert.equal(liveOversizeDiff.files.find((f) => f.relativePath === 'limit.md').changeType, 'unreadable');

      // Snapshot 2 while limit.md is 524,289 bytes (no digest) -> then replace limit.md with short text -> F3 unavailable!
      const r2 = readProjectScopeDoubleCheck(ws.rootPath, ws.realRootPath, ws.projectScope, []);
      assert.equal(r2.ok, true);
      const s2 = store.applyProjectReconcileRead(ws.workspaceId, ws.authGeneration, 'manual', r2).latestSnapshot;
      const snapOversizeDiff = store.diffProjectSnapshots({
        workspaceId: ws.workspaceId,
        beforeSnapshotId: s1.id,
        afterSnapshotId: s2.id,
      });
      assert.equal(snapOversizeDiff.removedCount, 0);
      assert.equal(snapOversizeDiff.unreadableCount, 1);

      writeFileSync(limitPath, '# Short text after oversize\n', 'utf8');
      const evOversizeReplaced = store.getProjectSnapshotEvidence({ workspaceId: ws.workspaceId, snapshotId: s2.id, relativePath: 'limit.md' });
      assert.equal(evOversizeReplaced.sourceKind, 'unavailable');
      assert.equal(evOversizeReplaced.content, null);
      assert.equal(evOversizeReplaced.unavailableReason, 'missing_snapshot_digest');

      // Control F4: mismatching digest -> unavailable
      writeFileSync(exclPath, '# Modified excl content\n', 'utf8');
      const evMismatch = store.getProjectSnapshotEvidence({ workspaceId: ws.workspaceId, snapshotId: s1.id, relativePath: 'excl.md' });
      assert.equal(evMismatch.sourceKind, 'unavailable');
      assert.equal(evMismatch.unavailableReason, 'digest_mismatch');

      // G2: Exclude excl.md from scope -> excluded (NOT removed) AND never probed (even if deleted or unreadable on disk!)
      store.updateProjectScope(ws.workspaceId, { allowedPaths: ['limit.md', 'del.md', 'missing.md', 'bin.md'] });
      const evUnauth = store.getProjectSnapshotEvidence({ workspaceId: ws.workspaceId, snapshotId: s1.id, relativePath: 'excl.md' });
      assert.equal(evUnauth.sourceKind, 'unavailable');
      assert.equal(evUnauth.unavailableReason, 'path_not_authorized');
      assert.equal(evUnauth.currentSha256, null, 'Excluded path must never be probed');

      // G3: Read failure (NUL byte in bin.md) -> unreadable (NOT removed)
      writeFileSync(binPath, Buffer.from([0x23, 0x00, 0x41]));

      // G4: Actual deletion of del.md inside authorized scope -> ONLY del.md increments removedCount!
      rmSync(delPath);

      const combinedLiveDiff = store.diffProjectSnapshots({
        workspaceId: ws.workspaceId,
        beforeSnapshotId: s1.id,
        afterSnapshotId: null,
        compareLive: true,
      });
      assert.equal(combinedLiveDiff.removedCount, 1);
      assert.equal(combinedLiveDiff.excludedCount, 1);
      assert.equal(combinedLiveDiff.unreadableCount, 1);
      assert.equal(combinedLiveDiff.files.find((f) => f.relativePath === 'del.md').changeType, 'removed');
      assert.equal(combinedLiveDiff.files.find((f) => f.relativePath === 'excl.md').changeType, 'excluded');
      assert.equal(combinedLiveDiff.files.find((f) => f.relativePath === 'bin.md').changeType, 'unreadable');
    } finally {
      store.close();
    }
  });

  it('H: documents search scope (path, title, headings, excerpt only) and clears hits when workspace is removed', () => {
    const dir = makeTemp('td-h-');
    const repo = makeTemp('td-h-repo-');
    const filler = 'intro '.repeat(45);
    writeFileSync(
      join(repo, 'guide.md'),
      `# Search Scope Guide\n\nEXCERPT_UNIQUE_TOKEN_77 ${filler}\n\nSECOND_PARAGRAPH_BEYOND_EXCERPT_88 details here.\n`,
      'utf8',
    );
    const store = new TraceDeskStore(join(dir, 'h.sqlite'));
    try {
      const ws = store.addWorkspace({
        rootPath: repo,
        label: 'HProj',
        allowedPaths: ['guide.md'],
        allowGit: false,
        allowRetainHistory: true,
      });
      const r1 = readProjectScopeDoubleCheck(ws.rootPath, ws.realRootPath, ws.projectScope, []);
      store.applyProjectReconcileRead(ws.workspaceId, ws.authGeneration, 'start', r1);

      const excerptHits = store.searchGlobal('EXCERPT_UNIQUE_TOKEN_77', 20);
      assert.equal(excerptHits.length, 1);
      assert.equal(excerptHits[0].kind, 'doc');

      const secondParaHits = store.searchGlobal('SECOND_PARAGRAPH_BEYOND_EXCERPT_88', 20);
      assert.equal(secondParaHits.length, 0);

      // Removing workspace clears its search hits immediately
      assert.equal(store.removeWorkspace(ws.workspaceId), true);
      assert.equal(store.searchGlobal('EXCERPT_UNIQUE_TOKEN_77', 20).length, 0);
    } finally {
      store.close();
    }
  });

  it('A2: migrates legacy v1/v2 database with reviews conflicts into read-only archive cleanly', () => {
    const dir = makeTemp('td-v2-');
    const repo = makeTemp('td-v2-repo-');
    writeFileSync(join(repo, 'README.md'), '# V2\n', 'utf8');
    const dbPath = join(dir, 'v2.sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '2');
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY, label TEXT NOT NULL, root_path TEXT NOT NULL, real_root_path TEXT NOT NULL,
        auth_generation INTEGER NOT NULL DEFAULT 1, scope_version TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0, retain_sanitized INTEGER NOT NULL DEFAULT 1,
        notifications_enabled INTEGER NOT NULL DEFAULT 1, poll_interval_ms INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, workspace_kind TEXT NOT NULL DEFAULT 'project_p2',
        project_scope_json TEXT
      );
      CREATE TABLE reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, auth_generation INTEGER NOT NULL,
        fingerprint TEXT NOT NULL, target TEXT NOT NULL, via TEXT NOT NULL, evaluator_version TEXT NOT NULL,
        created_at TEXT NOT NULL, worktree_json TEXT NOT NULL, frame_json TEXT NOT NULL,
        result_json TEXT NOT NULL, source_digests_json TEXT NOT NULL, sanitized_only INTEGER NOT NULL DEFAULT 0
      );
    `);
    raw
      .prepare(
        `INSERT INTO workspaces (workspace_id, label, root_path, real_root_path, scope_version, created_at, updated_at, project_scope_json)
         VALUES ('ws-v2', 'V2Proj', ?, ?, 'v2', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)`,
      )
      .run(repo, repo, JSON.stringify({ allowedPaths: ['README.md'], permissions: { allowGit: false, allowRetainHistory: true } }));
    raw
      .prepare(
        `INSERT INTO reviews (workspace_id, auth_generation, fingerprint, target, via, evaluator_version, created_at, worktree_json, frame_json, result_json, source_digests_json)
         VALUES ('ws-v2', 1, 'fp-v2', 'release-check', 'manual', 'v1', '2026-01-01T00:00:00Z', '{}', '{}', ?, ?)`,
      )
      .run(
        JSON.stringify({ historicalConflict: true, missing: ['artifact.bin'] }),
        JSON.stringify({ 'README.md': 'sha-v2' }),
      );
    raw.close();

    const store = new TraceDeskStore(dbPath);
    try {
      assert.equal(store.getLastMigrationResult().sourceSchemaVersion, 2);
      assert.equal(store.getLastMigrationResult().preUpgradeManifest.schemaVersion, 2);
      const runs = store.listLegacyRuns('ws-v2');
      assert.equal(runs.length, 1);
      assert.equal(runs[0].sourceTable, 'reviews');
      assert.equal(runs[0].originalVerdict, 'fail');
      assert.equal(runs[0].conflictFlag, true);
      assert.match(runs[0].conflictDetail, /artifact\.bin/);
    } finally {
      store.close();
    }
  });
});
