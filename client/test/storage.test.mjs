import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSyntheticFixture, sampleRun } from '../dist/core/fixture.js';
import { WorkspaceReconciler } from '../dist/core/reconciler.js';
import { readScopeDoubleCheck } from '../dist/core/scope.js';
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

  // Create backup containing missing-evidence dispute + committed decision, then corrupt & restore!
  const bk2 = store.createAndVerifyBackup(backupDir, '0.1.0-p1');
  assert.ok(bk2.manifest.historicalDisputeCount >= 1);
  assert.equal(bk2.manifest.decisionCount, 1);

  // Revoke workspace destructively, then restore from verified backup -> historical dispute & decision return!
  store.revokeWorkspace(ws.workspaceId, false);
  assert.equal(store.listReviews(ws.workspaceId).length, 0);
  assert.equal(store.listDecisions(ws.workspaceId).length, 0);

  const restored = store.restoreFromVerifiedBackup(bk2.backupPath, bk2.manifestPath);
  assert.equal(restored.ok, true);
  const restoredReviews = store.listReviews(ws.workspaceId);
  assert.ok(restoredReviews.length >= 3);
  assert.deepEqual(restoredReviews.at(-1).result.missing, ['r5']);
  assert.equal(restoredReviews.at(-1).result.historicalConflict, true);
  assert.equal(store.listDecisions(ws.workspaceId).length, 1);
});
