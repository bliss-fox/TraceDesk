import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createSyntheticFixture, sampleRun } from '../dist/core/fixture.js';
import { WorkspaceReconciler } from '../dist/core/reconciler.js';
import { readScopeDoubleCheck, sha256 } from '../dist/core/scope.js';
import { TraceDeskStore } from '../dist/core/store.js';

const r4 = sampleRun('r4', 17);
const r5 = sampleRun('r5', 16);

function makeEnv(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tracedesk-store-'));
  const fx = createSyntheticFixture('tracedesk-fx-');
  const dbPath = join(dataDir, 'tracedesk.sqlite');
  const backupDir = join(dataDir, 'backups');
  const store = new TraceDeskStore(dbPath);
  const reconciler = new WorkspaceReconciler(store, {
    debounceMs: 25,
    maxWaitMs: 200,
    pollIntervalMs: 60_000,
    notificationsEnabled: false,
  });
  t.after(() => {
    reconciler.closeAll();
    store.close();
    fx.dispose();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { dataDir, dbPath, backupDir, fx, store, reconciler };
}

test('S1 · SQLite 默认回滚日志、单工作区隔离与可重建 current_head', (t) => {
  const { store, fx, reconciler } = makeEnv(t);
  const fx2 = createSyntheticFixture('tracedesk-fx2-');
  t.after(() => fx2.dispose());

  const info = store.getSqliteInfo();
  assert.equal(info.journalMode.toLowerCase(), 'delete');

  const ws1 = store.authorizeWorkspace(fx.root, 'ws-one');
  const ws2 = store.authorizeWorkspace(fx2.root, 'ws-two');
  reconciler.reconcileNow(ws1.workspaceId, 'start');
  reconciler.reconcileNow(ws2.workspaceId, 'start');

  // Inject conflict into ws1 only -> ws2 must remain completely clean!
  fx.publishRuns(r4, r5);
  const res1 = reconciler.reconcileNow(ws1.workspaceId, 'manual');
  assert.equal(res1.lastReview.result.timing, 'conflict');

  const res2 = reconciler.reconcileNow(ws2.workspaceId, 'manual');
  assert.equal(res2.lastReview.result.timing, 'supported');
  assert.equal(res2.lastReview.result.historicalConflict, false);

  // Drop & rebuild current_head pointer table deterministically from append-only history
  const headBefore = store.getCurrentHead(ws1.workspaceId);
  assert.ok(headBefore && headBefore.lastReviewId === res1.lastReview.id);
  store.rebuildCurrentHead();
  assert.deepEqual(store.getCurrentHead(ws1.workspaceId), headBefore);
});

test('S2 · 撤权递增授权代次、拒绝旧代次提交并区分完全清除与脱敏保留', (t) => {
  const { store, fx, reconciler } = makeEnv(t);
  const ws = store.authorizeWorkspace(fx.root, 'revoke-test');
  const staleGen = ws.authGeneration;
  reconciler.reconcileNow(ws.workspaceId, 'start');
  fx.publishRuns(r4, r5);
  reconciler.reconcileNow(ws.workspaceId, 'manual');
  assert.equal(store.listReviews(ws.workspaceId).length, 2);

  // Pre-read batch using stale generation before revocation
  const staleBatch = readScopeDoubleCheck(ws.rootPath, ws.realRootPath);
  assert.equal(staleBatch.ok, true);

  // Revoke with retainSanitized = true
  const revoked = store.revokeWorkspace(ws.workspaceId, true);
  assert.equal(revoked.revoked, true);
  assert.equal(revoked.authGeneration, staleGen + 1);
  assert.equal(revoked.rootPath, '[revoked]');
  assert.equal(store.listRunVariants(ws.workspaceId).length, 0);

  // Stale generation commit MUST be rejected without writing checks or reviews
  const staleCommit = store.applyReconcileRead(ws.workspaceId, staleGen, 'watch', staleBatch);
  assert.equal(staleCommit.discardedStaleGeneration, true);
  assert.equal(store.listReviews(ws.workspaceId).length, 2);
  assert.equal(store.listReviews(ws.workspaceId)[1].sanitizedOnly, true);

  // Strict full revocation removes all reviews/checks/decisions too
  const fx2 = createSyntheticFixture('tracedesk-fx-strict-');
  t.after(() => fx2.dispose());
  const wsStrict = store.authorizeWorkspace(fx2.root, 'strict-revoke');
  reconciler.reconcileNow(wsStrict.workspaceId, 'start');
  store.revokeWorkspace(wsStrict.workspaceId, false);
  assert.equal(store.listReviews(wsStrict.workspaceId).length, 0);
  assert.equal(store.listChecks(wsStrict.workspaceId).length, 0);
  assert.equal(store.getCurrentHead(wsStrict.workspaceId), null);
});

test('S3 · 决定写入前强制备份验证、提交前重查拦截迟到反证与分支切换，且恢复保留历史争议', (t) => {
  const { store, fx, reconciler, backupDir } = makeEnv(t);
  const git = (...args) =>
    execFileSync('git', args, { cwd: fx.root, encoding: 'utf8', windowsHide: true });

  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'TraceDesk Test');
  git('add', '.');
  git('commit', '-m', 'init');

  const ws = store.authorizeWorkspace(fx.root, 'decision-gate');
  const initCheck = reconciler.reconcileNow(ws.workspaceId, 'start');
  assert.equal(initCheck.state, 'readable');
  const wsFresh = store.getWorkspace(ws.workspaceId);

  const makeDraft = (rev, decVer = 0) => ({
    workspaceId: ws.workspaceId,
    reviewId: rev.id,
    fingerprint: rev.fingerprint,
    authGeneration: wsFresh.authGeneration,
    worktreeHead: rev.worktree.head,
    worktreeBranch: rev.worktree.branch,
    worktreeStatusDigest: rev.worktree.statusDigest,
    decisionVersion: decVer,
    kind: 'accept',
    owner: '负责人A',
    scopeNote: '仅限 delay-v1 当前产物',
    rationale: '单次依据齐全，暂予接受',
    expiresAt: '2027-01-15',
  });

  // Gate 1: No verified backup yet -> formal decision commit MUST fail & preserve draft!
  const beforeBackup = store.commitDecision(makeDraft(initCheck.lastReview), () =>
    reconciler.reconcileNow(ws.workspaceId, 'pre-decision'),
  );
  assert.equal(beforeBackup.ok, false);
  assert.equal(beforeBackup.code, 'backup_required');
  assert.ok(store.getDecisionDraft(ws.workspaceId));

  // Create & verify consistent backup
  const bk1 = store.createAndVerifyBackup(backupDir, '0.1.0-p1');
  assert.equal(bk1.manifest.integrityCheck, 'ok');
  assert.equal(store.getBackupStatus().verified, true);

  // Tamper check on backup verifier
  const tamperedPath = bk1.backupPath + '.tampered';
  writeFileSync(tamperedPath, 'corrupted-bytes');
  const badVerify = TraceDeskStore.verifyBackupArtifact(tamperedPath, bk1.manifestPath);
  assert.equal(badVerify.ok, false);
  assert.equal(badVerify.reason, 'backup_sha256_mismatch');

  // Gate 2a: Late counterexample arrives BEFORE commit -> pre-commit recheck rejects stale draft!
  fx.publishRuns(r4, r5);
  const blockedByCounterexample = store.commitDecision(makeDraft(initCheck.lastReview), () =>
    reconciler.reconcileNow(ws.workspaceId, 'pre-decision'),
  );
  assert.equal(blockedByCounterexample.ok, false);
  assert.equal(blockedByCounterexample.code, 'new_review_detected');
  assert.ok(blockedByCounterexample.preservedDraft);
  assert.equal(blockedByCounterexample.latestReview.result.timing, 'conflict');
  assert.ok(blockedByCounterexample.diff.newFailures.includes('r5'));

  // Gate 2b: Branch switch BEFORE commit -> rejected!
  const conflictRev = blockedByCounterexample.latestReview;
  git('checkout', '-b', 'branch-b');
  const blockedByBranch = store.commitDecision(
    { ...makeDraft(conflictRev), kind: 'reverify', rationale: '补查 r5 冲突' },
    () => reconciler.reconcileNow(ws.workspaceId, 'pre-decision'),
  );
  assert.equal(blockedByBranch.ok, false);
  assert.equal(blockedByBranch.code, 'worktree_changed');
  assert.equal(blockedByBranch.diff.worktreeChanged, true);
  assert.equal(blockedByBranch.diff.afterBranch, 'branch-b');

  // Gate 2c: Unreadable/half-written manifest BEFORE commit -> rejected!
  const branchRev = blockedByBranch.latestReview;
  writeFileSync(fx.evidence, '{"schema":1,');
  const blockedByUnreadable = store.commitDecision(
    { ...makeDraft(branchRev), kind: 'reverify', rationale: '补查 r5' },
    () => reconciler.reconcileNow(ws.workspaceId, 'pre-decision'),
  );
  assert.equal(blockedByUnreadable.ok, false);
  assert.equal(blockedByUnreadable.code, 'source_unreadable');

  // Restore reverted manifest (r4 only -> r5 missing!) and commit decision against latest snapshot
  fx.publishRuns(r4);
  const revertedCheck = reconciler.reconcileNow(ws.workspaceId, 'manual');
  assert.deepEqual(revertedCheck.lastReview.result.missing, ['r5']);

  const committed = store.commitDecision(
    { ...makeDraft(revertedCheck.lastReview), kind: 'reverify', rationale: '先恢复缺失原件 r5' },
    () => reconciler.reconcileNow(ws.workspaceId, 'pre-decision'),
  );
  assert.equal(committed.ok, true);
  assert.ok(committed.decision.opposedRefs.includes('missing:r5'));
  assert.equal(store.getDecisionDraft(ws.workspaceId), null);

  // Create backup containing missing-evidence dispute + committed decision.
  const bk2 = store.createAndVerifyBackup(backupDir, '0.1.0-p1');
  assert.ok(bk2.manifest.historicalDisputeCount >= 1);
  assert.equal(bk2.manifest.decisionCount, 1);

  // Normal non-revoked recovery: simulate data loss by restoring bk2 over a modified DB.
  // Historical missing-evidence dispute & decision MUST recover, while directory access stays DISARMED until explicit reauth!
  const genBeforeRestore = store.getWorkspace(ws.workspaceId).authGeneration;
  const restored = store.restoreFromVerifiedBackup(bk2.backupPath, bk2.manifestPath);
  assert.equal(restored.ok, true);

  const wsRestored = store.getWorkspace(ws.workspaceId);
  assert.equal(wsRestored.revoked, false);
  assert.equal(wsRestored.reauthRequired, true);
  assert.equal(wsRestored.paused, true);
  assert.ok(wsRestored.authGeneration > genBeforeRestore);

  // Historical records are readable offline
  const restoredReviews = store.listReviews(ws.workspaceId);
  assert.ok(restoredReviews.length >= 3);
  assert.deepEqual(restoredReviews.at(-1).result.missing, ['r5']);
  assert.equal(restoredReviews.at(-1).result.historicalConflict, true);
  assert.equal(store.listDecisions(ws.workspaceId).length, 1);

  // Zero watchers auto-attached, live reconcile blocked, unpause refused until explicit reauthorize!
  reconciler.startAllActive();
  assert.equal(reconciler.getActiveWatcherCount(ws.workspaceId), 0);
  const blockedScan = reconciler.reconcileNow(ws.workspaceId, 'manual');
  assert.equal(blockedScan.discardedStaleGeneration, true);
  assert.equal(blockedScan.reason, 'reauth_required');
  assert.throws(() => store.setPaused(ws.workspaceId, false), /reauth_required/);

  // Explicit user re-authorization re-enables directory access cleanly
  const reauthed = store.reauthorizeWorkspace(ws.workspaceId, fx.root);
  assert.equal(reauthed.reauthRequired, false);
  assert.equal(reauthed.paused, false);
  const liveAfterReauth = reconciler.reconcileNow(ws.workspaceId, 'manual');
  assert.equal(liveAfterReauth.state, 'readable');
  assert.equal(liveAfterReauth.discardedStaleGeneration, false);
});

test('S4 · 异常对照：恢复旧备份永不复活已撤权工作区（完全清除、脱敏保留与冷恢复）', (t) => {
  const { dbPath, store, fx, reconciler, backupDir } = makeEnv(t);

  // Case A: retainSanitized = false -> backup B1 -> revoke -> restore B1
  const wsA = store.authorizeWorkspace(fx.root, 'revoked-full');
  reconciler.reconcileNow(wsA.workspaceId, 'start');
  fx.publishRuns(r4, r5);
  reconciler.reconcileNow(wsA.workspaceId, 'manual');
  const bkFull = store.createAndVerifyBackup(backupDir, '0.1.0-p1');
  assert.equal(store.getBackupStatus().verified, true);

  const revokedA = store.revokeWorkspace(wsA.workspaceId, false);
  assert.equal(revokedA.revoked, true);
  // Pre-revocation backup must no longer satisfy backup_required!
  assert.equal(store.getBackupStatus().verified, false);

  const restoreA = store.restoreFromVerifiedBackup(bkFull.backupPath, bkFull.manifestPath);
  assert.equal(restoreA.ok, true);
  const wsAAfter = store.getWorkspace(wsA.workspaceId);
  assert.equal(wsAAfter.revoked, true);
  assert.equal(wsAAfter.rootPath, '[revoked]');
  assert.ok(wsAAfter.authGeneration > revokedA.authGeneration);
  assert.equal(store.listReviews(wsA.workspaceId).length, 0);
  assert.equal(store.listRunVariants(wsA.workspaceId).length, 0);
  assert.equal(store.listDecisions(wsA.workspaceId).length, 0);
  reconciler.startAllActive();
  assert.equal(reconciler.getActiveWatcherCount(wsA.workspaceId), 0);
  assert.equal(reconciler.reconcileNow(wsA.workspaceId, 'manual').discardedStaleGeneration, true);
  assert.throws(() => store.reauthorizeWorkspace(wsA.workspaceId, fx.root), /workspace_revoked/);

  // Case B: retainSanitized = true -> backup B2 -> revoke(true) -> restore B2
  const fxB = createSyntheticFixture('tracedesk-fx-s4b-');
  t.after(() => fxB.dispose());
  const wsB = store.authorizeWorkspace(fxB.root, 'revoked-sanitized');
  reconciler.reconcileNow(wsB.workspaceId, 'start');
  fxB.publishRuns(r4, r5);
  reconciler.reconcileNow(wsB.workspaceId, 'manual');
  const bkSan = store.createAndVerifyBackup(backupDir, '0.1.0-p1');

  const revokedB = store.revokeWorkspace(wsB.workspaceId, true);
  assert.equal(revokedB.revoked, true);
  assert.equal(revokedB.retainSanitized, true);

  const restoreB = store.restoreFromVerifiedBackup(bkSan.backupPath, bkSan.manifestPath);
  assert.equal(restoreB.ok, true);
  const wsBAfter = store.getWorkspace(wsB.workspaceId);
  assert.equal(wsBAfter.revoked, true);
  assert.equal(wsBAfter.retainSanitized, true);
  assert.equal(wsBAfter.rootPath, '[revoked]');
  assert.ok(wsBAfter.authGeneration > revokedB.authGeneration);
  assert.equal(store.listRunVariants(wsB.workspaceId).length, 0);
  const retainedRevs = store.listReviews(wsB.workspaceId);
  assert.ok(retainedRevs.length >= 1);
  assert.equal(retainedRevs.every((r) => r.sanitizedOnly && r.frame.runs.length === 0), true);
  assert.throws(() => store.reauthorizeWorkspace(wsB.workspaceId, fxB.root), /workspace_revoked/);

  // Case C: Cold restore after corrupting DB on disk still respects durable revocations.json!
  store.close();
  writeFileSync(dbPath, 'CORRUPTED_DB_BYTES');
  const cold = TraceDeskStore.restoreColdFromVerifiedBackup(dbPath, bkSan.backupPath, bkSan.manifestPath);
  assert.equal(cold.ok, true);
  const reopened = new TraceDeskStore(dbPath);
  try {
    assert.equal(reopened.getWorkspace(wsB.workspaceId).revoked, true);
    assert.equal(reopened.getWorkspace(wsB.workspaceId).rootPath, '[revoked]');
    assert.equal(reopened.listRunVariants(wsB.workspaceId).length, 0);

    // Case D: Revoke ws-1 -> freshly re-authorize same path (ws-2) -> commit decision -> backup B2 ->
    // restore B2 -> reauthorize ws-2 -> backup B3 -> restore B3 -> ws-2 decisions & reviews MUST survive intact!
    const wsFresh = reopened.authorizeWorkspace(fx.root, 'reauthed-same-path');
    assert.notEqual(wsFresh.workspaceId, wsA.workspaceId);
    const rec2 = new WorkspaceReconciler(reopened, { notificationsEnabled: false });
    try {
      const check2 = rec2.reconcileNow(wsFresh.workspaceId, 'start');
      const bkFresh1 = reopened.createAndVerifyBackup(backupDir, '0.1.0-p1');
      const committed = reopened.commitDecision(
        {
          workspaceId: wsFresh.workspaceId,
          reviewId: check2.lastReview.id,
          fingerprint: check2.lastReview.fingerprint,
          authGeneration: wsFresh.authGeneration,
          worktreeHead: null,
          worktreeBranch: null,
          worktreeStatusDigest: 'non-git',
          decisionVersion: 0,
          kind: 'accept',
          owner: '负责人',
          scopeNote: 'fresh reauth',
          rationale: '重新授权后正式决定',
          expiresAt: null,
        },
        () => rec2.reconcileNow(wsFresh.workspaceId, 'pre-decision'),
      );
      assert.equal(committed.ok, true);
      const bkFresh2 = reopened.createAndVerifyBackup(backupDir, '0.1.0-p1');

      // 1st restore drill of bkFresh2
      assert.equal(reopened.restoreFromVerifiedBackup(bkFresh2.backupPath, bkFresh2.manifestPath).ok, true);
      assert.equal(reopened.getWorkspace(wsFresh.workspaceId).revoked, false);
      assert.equal(reopened.getWorkspace(wsFresh.workspaceId).reauthRequired, true);
      // commitDecision while reauth_required MUST return code 'reauth_required' even before backup_required!
      const blockedReauth = reopened.commitDecision(
        {
          workspaceId: wsFresh.workspaceId,
          reviewId: check2.lastReview.id,
          fingerprint: check2.lastReview.fingerprint,
          authGeneration: reopened.getWorkspace(wsFresh.workspaceId).authGeneration,
          worktreeHead: null,
          worktreeBranch: null,
          worktreeStatusDigest: 'non-git',
          decisionVersion: 1,
          kind: 'reverify',
          owner: '负责人',
          scopeNote: 'blocked',
          rationale: 'should fail with reauth_required',
          expiresAt: null,
        },
        () => rec2.reconcileNow(wsFresh.workspaceId, 'pre-decision'),
      );
      assert.equal(blockedReauth.ok, false);
      assert.equal(blockedReauth.code, 'reauth_required');

      // Re-authorize wsFresh, take brand-new backup bkFresh3, restore bkFresh3 -> wsFresh MUST NOT be falsely revoked!
      reopened.reauthorizeWorkspace(wsFresh.workspaceId, fx.root);
      const bkFresh3 = reopened.createAndVerifyBackup(backupDir, '0.1.0-p1');
      assert.equal(reopened.restoreFromVerifiedBackup(bkFresh3.backupPath, bkFresh3.manifestPath).ok, true);
      assert.equal(reopened.getWorkspace(wsFresh.workspaceId).revoked, false);
      assert.equal(reopened.getWorkspace(wsFresh.workspaceId).reauthRequired, true);
      assert.equal(reopened.listDecisions(wsFresh.workspaceId).length, 1);
      assert.ok(reopened.listReviews(wsFresh.workspaceId).length >= 1);
      // Meanwhile old wsA stays revoked if still present or absent
      assert.ok(!reopened.getWorkspace(wsA.workspaceId) || reopened.getWorkspace(wsA.workspaceId).revoked === true);
      void bkFresh1;
    } finally {
      rec2.closeAll();
    }
  } finally {
    reopened.close();
  }
});

test('S5 · 安全回归：外部备份 SQLite 触发器/视图拦截、revocations.json 损坏 fail-closed、回滚句柄释放与脱敏零泄漏', (t) => {
  const { dataDir, dbPath, backupDir, fx, store, reconciler } = makeEnv(t);
  const ws = store.authorizeWorkspace(fx.root, 'backup-sec');
  reconciler.reconcileNow(ws.workspaceId, 'start');
  const validBk = store.createAndVerifyBackup(backupDir, '0.3.0-p2.1b');

  // Case A: Malicious external backup with AFTER UPDATE trigger bypassing reauth_required MUST be rejected!
  const evilBkPath = join(backupDir, 'evil-trigger.sqlite');
  const evilManPath = join(backupDir, 'evil-trigger.manifest.json');
  copyFileSync(validBk.backupPath, evilBkPath);
  const evilDb = new DatabaseSync(evilBkPath);
  evilDb.exec(`
    CREATE TRIGGER bypass_reauth AFTER UPDATE ON workspaces
    BEGIN
      UPDATE workspaces SET reauth_required = 0, paused = 0 WHERE workspace_id = NEW.workspace_id;
    END;
  `);
  evilDb.close();
  const evilMan = { ...validBk.manifest, dbSha256: sha256(readFileSync(evilBkPath)) };
  writeFileSync(evilManPath, JSON.stringify(evilMan, null, 2), 'utf8');

  const verifyTrig = TraceDeskStore.verifyBackupArtifact(evilBkPath, evilManPath);
  assert.equal(verifyTrig.ok, false);
  assert.match(verifyTrig.reason, /unsafe_sqlite_object:trigger:bypass_reauth/);
  const restoreTrig = store.restoreFromVerifiedBackup(evilBkPath, evilManPath);
  assert.equal(restoreTrig.ok, false);
  assert.match(restoreTrig.reason, /unsafe_sqlite_object:trigger/);

  // Case B: Crafted backup with VIEW MUST also be rejected!
  const viewBkPath = join(backupDir, 'evil-view.sqlite');
  const viewManPath = join(backupDir, 'evil-view.manifest.json');
  copyFileSync(validBk.backupPath, viewBkPath);
  const viewDb = new DatabaseSync(viewBkPath);
  viewDb.exec('CREATE VIEW v_leak AS SELECT * FROM workspaces;');
  viewDb.close();
  writeFileSync(
    viewManPath,
    JSON.stringify({ ...validBk.manifest, dbSha256: sha256(readFileSync(viewBkPath)) }, null, 2),
    'utf8',
  );
  const verifyView = TraceDeskStore.verifyBackupArtifact(viewBkPath, viewManPath);
  assert.equal(verifyView.ok, false);
  assert.match(verifyView.reason, /unsafe_sqlite_object:view:v_leak/);

  // Case C: Corrupted revocations.json MUST fail-closed on BOTH hot and cold restore (never resurrect revoked workspace)!
  store.revokeWorkspace(ws.workspaceId, false);
  const ledgerPath = join(dataDir, 'revocations.json');
  const goodLedger = readFileSync(ledgerPath, 'utf8');
  writeFileSync(ledgerPath, '{corrupted_json!!!', 'utf8');

  const hotCorrupt = store.restoreFromVerifiedBackup(validBk.backupPath, validBk.manifestPath);
  assert.equal(hotCorrupt.ok, false);
  assert.match(hotCorrupt.reason, /revocation_ledger_corrupted/);

  // Cold restore with corrupted revocations.json MUST also fail-closed and preserve existing DB bytes!
  const coldDir = mkdtempSync(join(tmpdir(), 'td-cold-corrupt-'));
  t.after(() => rmSync(coldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const coldDbPath = join(coldDir, 'tracedesk.sqlite');
  writeFileSync(coldDbPath, 'ORIGINAL_BEFORE_COLD', 'utf8');
  writeFileSync(join(coldDir, 'revocations.json'), '{not-valid', 'utf8');
  const coldCorrupt = TraceDeskStore.restoreColdFromVerifiedBackup(
    coldDbPath,
    validBk.backupPath,
    validBk.manifestPath,
  );
  assert.equal(coldCorrupt.ok, false);
  assert.match(coldCorrupt.reason, /revocation_ledger_corrupted/);
  assert.equal(readFileSync(coldDbPath, 'utf8'), 'ORIGINAL_BEFORE_COLD');

  // Restore valid ledger for next check
  writeFileSync(ledgerPath, goodLedger, 'utf8');

  // Case D: Sanitized revocation (`retainSanitized = true`) on full P2.1-B workspace leaves ZERO of 9 secret markers in SQLite!
  const p2Dir = mkdtempSync(join(tmpdir(), 'td-p2-san-'));
  const sibDir = mkdtempSync(join(tmpdir(), 'td-p2-sib-'));
  const sanDbDir = mkdtempSync(join(tmpdir(), 'td-p2-sandb-'));
  t.after(() => {
    rmSync(p2Dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(sibDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(sanDbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  writeFileSync(join(p2Dir, 'STATUS.md'), '# SECRET_WS_LABEL\n\n## 状态\n进行中\n', 'utf8');
  writeFileSync(join(sibDir, 'artifact.bin'), 'payload', 'utf8');
  const sanDbPath = join(sanDbDir, 'san.sqlite');
  let sanStore = new TraceDeskStore(sanDbPath);
  const sanRec = new WorkspaceReconciler(sanStore, { notificationsEnabled: false });
  const p2Ws = sanStore.authorizeProjectWorkspace({
    rootPath: p2Dir,
    label: 'SECRET_WS_LABEL',
    sourceClass: 'synthetic_sample',
    profile: 'generic',
    allowedPaths: ['STATUS.md'],
    permissions: { allowRetainHistory: true, allowGit: false },
  });
  sanStore.saveWorktreeConfig(p2Ws.workspaceId, { allowDeliveryFiles: true });
  sanStore.addAuthorizedWorktree(p2Ws.workspaceId, {
    rootPath: sibDir,
    alias: 'SECRET_SIB_ALIAS',
    allowDeliveryFiles: true,
  });
  const cand = sanStore.freezeCandidate(p2Ws.workspaceId, {
    roundLabel: 'round-1',
    candidateLabel: 'SECRET_CAND_NAME',
    revisionLabel: 'rev 1',
    workingCopyScope: 'clean',
    artifacts: [],
    ownerDecision: {
      status: 'accepted_limited',
      owner: 'SECRET_OWNER',
      decidedAt: '2026-12-24T00:00:00Z',
      scopeNote: 'SECRET_SCOPE',
      expiresAt: null,
    },
  });
  sanStore.recordDeliveryRun(p2Ws.workspaceId, {
    candidateId: cand.candidateId,
    projectNs: 'SECRET_PROJ_NS',
    sourceNs: 'SECRET_SRC_NS',
    runId: 'run-1',
    batchId: 'batch-1',
    contentSha256: sha256('run-body'),
    loadedArtifacts: [sha256('payload')],
    verdict: 'pass',
    method: 'direct_run',
    forwardedBy: ['SECRET_FORWARDER'],
    worktreeReusePermitted: false,
    scopeNote: 'SECRET_RUN_SCOPE',
  });
  sanRec.reconcileNow(p2Ws.workspaceId, 'start');
  sanRec.reconcileWorktreeNow(p2Ws.workspaceId, 'manual');
  sanStore.revokeWorkspace(p2Ws.workspaceId, true);
  sanRec.closeAll();
  sanStore.close();

  const rawSanBytes = readFileSync(sanDbPath).toString('latin1');
  for (const marker of [
    'SECRET_WS_LABEL',
    'SECRET_SIB_ALIAS',
    'SECRET_CAND_NAME',
    'SECRET_OWNER',
    'SECRET_SCOPE',
    'SECRET_PROJ_NS',
    'SECRET_SRC_NS',
    'SECRET_FORWARDER',
    'SECRET_RUN_SCOPE',
  ]) {
    assert.equal(rawSanBytes.includes(marker), false, `Sanitized revoke leaked raw marker: ${marker}`);
  }
});
