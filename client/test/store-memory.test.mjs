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

describe('SQLite v4 store, legacy migration, engineering memory & backups', () => {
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

      // 10. pruneSnapshots retains newest N AND protects any snapshot referenced by a needs_revisit decision
      const revisitSnapId = store.listDecisions(wsA.workspaceId).find((d) => d.decisionId === dec.decisionId)?.revisitSnapshotId;
      assert.ok(revisitSnapId && revisitSnapId > 0);
      for (let i = 3; i <= 5; i++) {
        writeFileSync(join(repoA, 'docs', 'arch.md'), `# Architecture\n\n## Revision ${i}\n`, 'utf8');
        reconciler.reconcileNow(wsA.workspaceId, 'manual');
      }
      const beforeSnaps = store.listProjectSnapshots(wsA.workspaceId);
      assert.equal(beforeSnaps.length, 5);
      const pruned = store.pruneSnapshots(wsA.workspaceId, 2);
      const afterSnaps = store.listProjectSnapshots(wsA.workspaceId);
      assert.equal(pruned.deletedCount, 2);
      assert.equal(pruned.remainingCount, 3);
      assert.ok(afterSnaps.some((s) => s.id === revisitSnapId), 'Revisit snapshot must remain protected');
      assert.ok(afterSnaps.some((s) => s.id === beforeSnaps[4].id));
      assert.ok(afterSnaps.some((s) => s.id === beforeSnaps[3].id));
      assert.equal(store.listDecisions(wsA.workspaceId).length, 1);
      assert.equal(store.listTasks(wsA.workspaceId).length, 3);
    } finally {
      reconciler.closeAll();
      store.close();
    }
  });
});
