import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  createScenarioBFixture,
  createScenarioCFixture,
  createScenarioDFixture,
  createTempWorkspaceRoot,
  gitRun,
  P2B_BASELINE_REFS,
  P2B_EXPECTATIONS,
  sha256Hex,
  writeFiles,
} from './p2b-expectations.mjs';
import {
  aggregateDeliveryRuns,
  evaluateRemoteVerification,
  hashAuthorizedDeliveryFile,
  loadDeliverySourcesFromWorktree,
  reverseLookupDeliveryFile,
} from '../dist/core/delivery-verify.js';
import { evaluateProjectBatch } from '../dist/core/project-adapters.js';
import { previewProjectScope, readProjectScopeDoubleCheck } from '../dist/core/project-scope.js';
import { WorkspaceReconciler } from '../dist/core/reconciler.js';
import { TraceDeskStore } from '../dist/core/store.js';
import { PROJECT_EVALUATOR_VERSION, SCHEMA_VERSION, WORKTREE_EVALUATOR_VERSION } from '../dist/core/types.js';
import { deliveryLookupContext, evaluateProjectWorktreeDoubleCheck } from '../dist/core/worktree-domain.js';
import {
  compareCommitsInRepo,
  detectProjectWorkflowMode,
  isSafeGitRefInput,
  previewWorktreeRegistry,
  resolveCommitOidInRepo,
  resolveSafeGitDirs,
} from '../dist/core/worktree-git.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '..', '..');

function makeStoreEnv(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p2b-store-'));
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
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  });
  return { dataDir, dbPath, backupDir, store, reconciler };
}

test('P2B-01 · Scenario A：TraceDesk 真实历史回放（同交接异代码、主线分叉/吸收/快进、四版同 client 树与旧边界保留）', () => {
  const dirs = resolveSafeGitDirs(repoRoot);
  assert.equal(dirs.isGitRepo, true);
  assert.equal(dirs.error, null);

  // 1. 35ba83a vs e78d4b1: SAME handoff blob, DIFFERENT client code tree!
  const cmpHandoffVsCode = compareCommitsInRepo({
    realRootPath: repoRoot,
    overrideArgs: dirs.overrideArgs,
    repoInstanceId: dirs.repoInstanceId,
    baseLabel: 'P1归档(35ba83a)',
    baseRef: P2B_BASELINE_REFS.tracedesk.p1Archived,
    targetLabel: 'C1代码(e78d4b1)',
    targetRef: P2B_BASELINE_REFS.tracedesk.p21aC1Code,
    subpaths: ['docs/CURRENT_HANDOFF.md', 'client'],
  });
  const handoffSub = cmpHandoffVsCode.scopedTrees.find((s) => s.subpath === 'docs/CURRENT_HANDOFF.md');
  const clientSub = cmpHandoffVsCode.scopedTrees.find((s) => s.subpath === 'client');
  assert.equal(handoffSub?.sameTree, true, '35ba83a and e78d4b1 have identical CURRENT_HANDOFF.md');
  assert.equal(clientSub?.sameTree, false, '35ba83a and e78d4b1 have different client/ trees');

  // 2. Mainline e5cabc7 vs 39aa927 (1/7), 729712f (0/8), 8390759 (0/9), 95d83c4 (0/10)
  for (const row of P2B_EXPECTATIONS.scenarioA_tracedeskHistory.mainVsTargets) {
    const cmp = compareCommitsInRepo({
      realRootPath: repoRoot,
      overrideArgs: dirs.overrideArgs,
      repoInstanceId: dirs.repoInstanceId,
      baseLabel: 'main(e5cabc7)',
      baseRef: P2B_BASELINE_REFS.tracedesk.agentsWorkflowMain,
      targetLabel: row.target,
      targetRef: row.target,
      subpaths: ['client'],
    });
    assert.equal(cmp.mainOnlyCount, row.mainOnly, `${row.target} mainOnlyCount`);
    assert.equal(cmp.targetOnlyCount, row.targetOnly, `${row.target} targetOnlyCount`);
    assert.equal(cmp.mainContainsTarget, false, 'Target branch absorbing main MUST NOT report mainContainsTarget=true');
    if (row.mainOnly === 0) {
      assert.equal(cmp.targetContainsMain, true);
      assert.equal(cmp.canFastForwardMainToTarget, true);
    } else {
      assert.equal(cmp.diverged, true);
      assert.equal(cmp.canFastForwardMainToTarget, false);
    }
    const cTree = cmp.scopedTrees.find((s) => s.subpath === 'client');
    assert.equal(cTree?.targetTree, P2B_EXPECTATIONS.scenarioA_tracedeskHistory.sharedClientTree);
  }

  // 3. After fast-forward: 95d83c4 vs 95d83c4 = 0/0, mainContainsTarget = true
  const cmpFf = compareCommitsInRepo({
    realRootPath: repoRoot,
    overrideArgs: dirs.overrideArgs,
    repoInstanceId: dirs.repoInstanceId,
    baseLabel: 'main(95d83c4)',
    baseRef: P2B_BASELINE_REFS.tracedesk.p21aC3r3Archive,
    targetLabel: '95d83c4',
    targetRef: P2B_BASELINE_REFS.tracedesk.p21aC3r3Archive,
    subpaths: ['client'],
  });
  assert.equal(cmpFf.mainOnlyCount, 0);
  assert.equal(cmpFf.targetOnlyCount, 0);
  assert.equal(cmpFf.mainContainsTarget, true);

  // 4. Verify handoff transition 8390759 (awaiting_owner) -> 95d83c4 (limited_scope) preserves P1 archive, 4 rejections, soak boundary & A unverified items
  const readCommitDocs = (commit) => ({
    'docs/CURRENT_HANDOFF.md': execFileSync('git', ['show', `${commit}:docs/CURRENT_HANDOFF.md`], {
      cwd: repoRoot,
      encoding: 'utf8',
    }),
    'docs/PROJECT_MEMORY.md': execFileSync('git', ['show', `${commit}:docs/PROJECT_MEMORY.md`], {
      cwd: repoRoot,
      encoding: 'utf8',
    }),
    'README.md': execFileSync('git', ['show', `${commit}:README.md`], {
      cwd: repoRoot,
      encoding: 'utf8',
    }),
  });

  const tmp = createTempWorkspaceRoot('td-p2b-scenA-');
  try {
    writeFiles(tmp.base, readCommitDocs(P2B_BASELINE_REFS.tracedesk.p21aC3r3Handoff));
    const prev1 = previewProjectScope(tmp.base);
    const r1 = readProjectScopeDoubleCheck(tmp.base, tmp.base, {
      profile: 'tracedesk',
      allowedPaths: prev1.proposedAllowedPaths,
      manualMappings: [],
      permissions: { allowRead: true, allowRetainHistory: true, allowGit: false, allowNetwork: false, allowOutbound: false },
      directoryHint: 'td-a1',
    });
    assert.equal(r1.ok, true);
    const ov1 = evaluateProjectBatch(r1.batch, 'TraceDesk 8390759', 'real_project');
    assert.equal(ov1.stage.status, 'awaiting_owner');
    assert.ok(ov1.gaps.some((g) => g.reason.includes('b4cc808')));

    writeFiles(tmp.base, readCommitDocs(P2B_BASELINE_REFS.tracedesk.p21aC3r3Archive));
    const r2 = readProjectScopeDoubleCheck(tmp.base, tmp.base, {
      profile: 'tracedesk',
      allowedPaths: prev1.proposedAllowedPaths,
      manualMappings: [],
      permissions: { allowRead: true, allowRetainHistory: true, allowGit: false, allowNetwork: false, allowOutbound: false },
      directoryHint: 'td-a2',
    });
    assert.equal(r2.ok, true);
    const ov2 = evaluateProjectBatch(r2.batch, 'TraceDesk 95d83c4', 'real_project');
    assert.equal(ov2.stage.status, 'limited_scope');
    assert.ok(ov2.gaps.some((g) => g.reason.includes('b4cc808')), 'P1 #2 soak scope must stay preserved');
  } finally {
    tmp.dispose();
  }
});

test('交接自识别 · 负责人安排下一步时不派开发任务，归档排版不改变阶段顺序', (t) => {
  const tmp = createTempWorkspaceRoot('td-owner-action-');
  t.after(() => tmp.dispose());
  const path = 'docs/CURRENT_HANDOFF.md';
  const archived = (phase) => '## 已归档历史基线（' + phase + ' 候选 #3 rev 2 · `35ba83a`）\n\n已归档。\n';
  function evaluate(action, order) {
    writeFiles(tmp.base, { [path]: [
      '# TraceDesk 当前交接｜P2.1-B 开发中', '## 当前状态', '- 当前状态：P2.1-B 开发中。',
      '## 下一项操作与停点', action, ...order.map(archived),
    ].join('\n\n') });
    const read = readProjectScopeDoubleCheck(tmp.base, tmp.base, {
      profile: 'tracedesk', allowedPaths: [path], manualMappings: [], directoryHint: 'sample',
      permissions: { allowRead: true, allowRetainHistory: true, allowGit: false, allowNetwork: false, allowOutbound: false },
    });
    assert.equal(read.ok, true);
    return evaluateProjectBatch(read.batch, 'sample', 'synthetic_sample');
  }
  for (const order of [['P2.1-A', 'P1'], ['P1', 'P2.1-A']]) {
    for (const action of ['1. 复核本地主线版本与下列待办，等待负责人安排阶段验收。', '下一责任角色为项目负责人。暂停开发，待负责人决定是否冻结候选。']) {
      const ov = evaluate(action, order);
      assert.equal(ov.stage.status, 'in_progress');
      assert.equal(ov.nextOwnerRole.value, '项目负责人');
      assert.equal(ov.nextSteps[0].responsibleRole, ov.nextOwnerRole.value);
      assert.match(ov.nextSteps[0].minimumAction, /负责人/);
      assert.equal(ov.currentTasks.length, 0);
      assert.match(ov.noActiveTaskReason, /负责人/);
      assert.deepEqual(ov.stage.stages.map((s) => [s.stageId, s.prerequisite]),
        [['P1', 'P0'], ['P2.1-A', 'P1'], ['P2.1-B', 'P2.1-A']]);
    }
  }
  for (const action of ['由唯一开发写入者继续实现交付核对。', '无需等待负责人安排，继续开发。',
    '下一责任角色为唯一开发写入者。继续修复，完成后等待负责人安排验收。']) {
    const active = evaluate('1. ' + action, []);
    assert.equal(active.nextOwnerRole.value, '唯一开发写入者');
    assert.equal(active.currentTasks.length, 1);
  }
});

test('P2B-02 · Scenario B（第一条可体验路径）：主树同提交无包 → 精准定位实施树测试包与正式包、反查 SHA-256 及全部对抗变体', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const fx = createScenarioBFixture({ olderBehindCount: 18 });
  t.after(() => fx.dispose());

  // 1. Authorize ONLY mainRoot initially (with allowGit = true)
  const prev = previewProjectScope(fx.mainRoot);
  const ws = store.authorizeProjectWorkspace({
    rootPath: fx.mainRoot,
    label: 'TraceDesk Main',
    sourceClass: 'synthetic_sample',
    profile: 'tracedesk',
    allowedPaths: [...prev.proposedAllowedPaths, 'AGENTS.md'],
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  reconciler.reconcileNow(ws.workspaceId, 'start');

  // By default, P2.1-B permissions are all OFF (zero permission creep!)
  const initCfg = store.getWorktreeConfig(ws.workspaceId);
  assert.equal(initCfg.allowWorktreeRegistry, false);
  assert.equal(initCfg.allowWorktreeHistory, false);
  assert.equal(initCfg.allowDeliveryFiles, false);

  // 2. Preview registry (reads ONLY <commonDir>, zero probing of sibling directories!)
  const regPreview = previewWorktreeRegistry(
    ws.workspaceId,
    ws.rootPath,
    ws.realRootPath,
    true,
    ws.projectScope.allowedPaths,
    [],
  );
  assert.equal(regPreview.isGitRepo, true);
  assert.equal(regPreview.entries.length, 6, 'Should discover all 6 worktrees from common admin dir');
  assert.equal(regPreview.detectedWorkflowMode, 'short_task_branch');

  // Enable registry & delivery verification WITHOUT authorizing implRoot yet -> unauthorized impl tree MUST NOT be claimed clean or matched!
  store.saveWorktreeConfig(ws.workspaceId, {
    allowWorktreeRegistry: true,
    allowDeliveryFiles: true,
    mainlineRef: 'main',
    deliveryManifestPaths: [fx.manifestPath],
  });
  const snapBeforeSib = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapBeforeSib.overview.worktrees.length, 6);
  const unauthImpl = snapBeforeSib.overview.worktrees.find((w) => w.branch === 't3/hi-1');
  assert.equal(unauthImpl.authorizationState, 'registry_only');
  assert.equal(unauthImpl.workingCopy.known, false);
  assert.equal(unauthImpl.workingCopy.clean, null, 'Unauthorized registry tree MUST NEVER be reported clean');
  const olderTrees = snapBeforeSib.overview.worktrees.filter((w) => w.branch?.startsWith('t3/old-'));
  assert.equal(olderTrees.length, 4);
  for (const ot of olderTrees) {
    assert.equal(ot.vsMainline.mainOnlyCount, 18);
    assert.equal(ot.vsMainline.targetOnlyCount, 0);
  }
  assert.equal(snapBeforeSib.overview.primarySummary.recommendedVerifyPackage.worktreeKey, null);

  // 3. Now explicitly authorize implRoot (same HEAD, clean Git, contains both release & test_build packages!)
  const primaryDirs = resolveSafeGitDirs(ws.realRootPath);
  const addedImpl = store.addAuthorizedWorktree(ws.workspaceId, {
    rootPath: fx.implRoot,
    alias: '实施树 (t3/hi-1)',
    roleHint: 'formal_writer',
    allowContentRead: true,
    allowDeliveryFiles: true,
    primaryRepoInstanceId: primaryDirs.repoInstanceId,
  });
  assert.equal(addedImpl.warning, null);

  const snapMatched = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  const ov = snapMatched.overview;

  // Both main & impl have identical HEAD & clean Git status!
  const mainWt = ov.worktrees.find((w) => w.worktreeKey === 'primary');
  const implWt = ov.worktrees.find((w) => w.worktreeKey === addedImpl.added.worktreeKey);
  assert.equal(mainWt.headOid, fx.latestCommit);
  assert.equal(implWt.headOid, fx.latestCommit);
  assert.equal(mainWt.workingCopy.clean, true);
  assert.equal(implWt.workingCopy.clean, true);
  assert.equal(implWt.vsMainline.mainOnlyCount, 0);
  assert.equal(implWt.vsMainline.targetOnlyCount, 0);

  // Primary first experience: finds test_build in implWt AND separately lists release in implWt, with mainWt missing!
  assert.equal(ov.primarySummary.recommendedVerifyPackage.packageType, 'test_build');
  assert.equal(ov.primarySummary.recommendedVerifyPackage.worktreeKey, addedImpl.added.worktreeKey);
  assert.equal(ov.primarySummary.recommendedVerifyPackage.worktreeAlias, '实施树 (t3/hi-1)');
  assert.match(ov.primarySummary.recommendedVerifyPackage.basis, /不宣称全机唯一/);
  assert.equal(ov.deliveryByPackageType.testBuild.length, 2);
  assert.equal(ov.deliveryByPackageType.release.length, 2);
  for (const d of [...ov.deliveryByPackageType.testBuild, ...ov.deliveryByPackageType.release]) {
    assert.equal(d.reviewStatus, 'verified');
    assert.deepEqual(d.matchedWorktreeKeys, [addedImpl.added.worktreeKey]);
    const mainChk = d.diskChecks.find((c) => c.worktreeKey === 'primary');
    const implChk = d.diskChecks.find((c) => c.worktreeKey === addedImpl.added.worktreeKey);
    assert.equal(mainChk.status, 'missing_at_path');
    assert.equal(implChk.status, 'matched');
    assert.match(d.coverageNote, /不宣称全机唯一/);
  }
  // Test build loaded record verified from manifest run, release loaded record unrecorded (strictly separated!)
  assert.equal(ov.deliveryByPackageType.testBuild[0].loadedRecordStatus, 'verified');
  assert.equal(ov.deliveryByPackageType.release[0].loadedRecordStatus, 'mismatch');
  // Unverified backup & remote still transparently reported!
  assert.equal(ov.statusAxes.remoteVerification.status, 'not_checked_offline');
  assert.equal(ov.statusAxes.recoverableBackup.status, 'committed_in_git');
  assert.match(ov.statusAxes.recoverableBackup.detail, /缺少已验证本机 SQLite 备份/);

  // Sanitized handoff locator has full commit, alias, packageType, digests — and ZERO private paths!
  assert.equal(ov.handoffLocator.fullCommitOid, fx.frozenCodeCommit);
  assert.equal(ov.handoffLocator.packageType, 'test_build');
  assert.equal(ov.handoffLocator.previewText.includes(fx.tmp.base), false);
  assert.equal(ov.handoffLocator.previewText.includes(fx.implRoot), false);

  // 4. Reverse SHA-256 lookup on implRoot test app.asar!
  const sources = loadDeliverySourcesFromWorktree(ws.rootPath, ws.realRootPath, [
    fx.manifestPath, 'docs/CURRENT_HANDOFF.md',
  ]).sources;
  assert.equal(sources.length, 2);
  const revOk = reverseLookupDeliveryFile({
    worktree: {
      worktreeKey: addedImpl.added.worktreeKey,
      alias: addedImpl.added.alias,
      rootPath: fx.implRoot,
      realRootPath: addedImpl.added.realRootPath,
      allowDeliveryFiles: true,
      authorizationState: 'authorized',
      headOid: fx.latestCommit,
    },
    relativePath: 'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar',
    allowDeliveryFilesGlobal: true,
    sources,
    candidates: [],
    runs: ov.runsSummary.runs,
    remoteReceipts: [],
  });
  assert.equal(revOk.readable, true);
  assert.equal(revOk.actualSha256, fx.hashes.testAsarSha);
  assert.equal(revOk.matches.length, 1);
  assert.equal(revOk.matches[0].packageType, 'test_build');
  assert.ok(revOk.matches[0].source.includes(fx.manifestPath));
  assert.ok(revOk.matches[0].source.includes('docs/CURRENT_HANDOFF.md'));

  // 5. Adversarial variant: Swap ONLY test app.asar -> ONLY test app.asar fails; release & test exe stay matched!
  writeFileSync(
    join(fx.implRoot, 'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar'),
    Buffer.from('TAMPERED_ASAR_BYTES'),
  );
  const snapTampered = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  const testAsarItem = snapTampered.overview.deliveryByPackageType.testBuild.find((d) => d.artifact.role === 'test_asar');
  const testExeItem = snapTampered.overview.deliveryByPackageType.testBuild.find((d) => d.artifact.role === 'test_exe');
  const relAsarItem = snapTampered.overview.deliveryByPackageType.release.find((d) => d.artifact.role === 'release_asar');
  assert.equal(testAsarItem.reviewStatus, 'mismatch');
  assert.equal(testExeItem.reviewStatus, 'verified');
  assert.equal(relAsarItem.reviewStatus, 'verified');
  assert.equal(snapTampered.overview.primarySummary.recommendedVerifyPackage.worktreeKey, null,
    '完整正式包不能替代缺件或内容不符的测试包');
  assert.equal(snapTampered.overview.handoffLocator.packageType, 'none');

  // Reverse lookup on tampered app.asar detects same-path hash collision!
  const revTampered = reverseLookupDeliveryFile({
    worktree: {
      worktreeKey: addedImpl.added.worktreeKey,
      alias: addedImpl.added.alias,
      rootPath: fx.implRoot,
      realRootPath: addedImpl.added.realRootPath,
      allowDeliveryFiles: true,
      authorizationState: 'authorized',
      headOid: fx.latestCommit,
    },
    relativePath: 'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar',
    allowDeliveryFilesGlobal: true,
    sources,
    candidates: [],
    runs: ov.runsSummary.runs,
    remoteReceipts: [],
  });
  assert.equal(revTampered.matches.length, 0);
  assert.equal(revTampered.samePathHashCollisions.length, 1);

  // 6. Adversarial variant: Build timestamp earlier than commit timestamp -> explicitly flagged!
  const earlierManifest = JSON.parse(readFileSync(join(fx.mainRoot, fx.manifestPath), 'utf8'));
  earlierManifest.buildInputs.builtAt = '2020-01-01T00:00:00Z';
  writeFileSync(join(fx.mainRoot, fx.manifestPath), JSON.stringify(earlierManifest, null, 2));
  const snapEarlyBuild = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.ok(
    snapEarlyBuild.overview.deliveries.some((d) => d.gaps.some((g) => g.includes('构建时间早于目标提交'))),
    'Build earlier than commit must be flagged in artifact gaps',
  );
});

test('交付包 · 按同树全件推荐，跨树分散时保留明细和缺口，补齐后恢复', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const fx = createScenarioBFixture({ olderBehindCount: 3 });
  t.after(() => fx.dispose());
  const ws = store.authorizeProjectWorkspace({
    rootPath: fx.mainRoot, label: 'main', sourceClass: 'synthetic_sample', profile: 'tracedesk',
    allowedPaths: ['docs/CURRENT_HANDOFF.md'], permissions: { allowRetainHistory: true, allowGit: true },
  });
  store.saveWorktreeConfig(ws.workspaceId, {
    allowWorktreeRegistry: true, allowDeliveryFiles: true, mainlineRef: 'main',
    deliveryManifestPaths: [fx.manifestPath],
  });
  const impl = store.addAuthorizedWorktree(ws.workspaceId, {
    rootPath: fx.implRoot, alias: 'impl', roleHint: 'formal_writer',
    allowContentRead: true, allowDeliveryFiles: true,
    primaryRepoInstanceId: resolveSafeGitDirs(ws.realRootPath).repoInstanceId,
  }).added;
  const check = () => reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  const { artifacts } = JSON.parse(readFileSync(join(fx.mainRoot, fx.manifestPath), 'utf8'));
  const exeFiles = Object.fromEntries(artifacts.filter((a) => a.role.endsWith('_exe'))
    .map(({ relativePath }) => [relativePath, readFileSync(join(fx.implRoot, relativePath))]));
  // Both EXEs are now on both trees. Only impl has the matching ASARs.
  writeFiles(fx.mainRoot, exeFiles);
  const full = check().overview;
  assert.equal(full.primarySummary.recommendedVerifyPackage.worktreeKey, impl.worktreeKey);
  assert.equal(full.handoffLocator.worktreeAlias, 'impl');
  assert.equal(full.handoffLocator.verifiedDigests.length, 4);
  assert.ok(full.handoffLocator.verifiedDigests.every((d) => d.worktreeAlias === 'impl'));

  for (const rel of Object.keys(exeFiles)) unlinkSync(join(fx.implRoot, rel));
  const split = check().overview;
  for (const group of [split.deliveryByPackageType.testBuild, split.deliveryByPackageType.release]) {
    assert.equal(group.length, 2);
    assert.ok(group.every((d) => d.reviewStatus === 'verified'));
    assert.ok(!group[0].matchedWorktreeKeys.some((key) => group[1].matchedWorktreeKeys.includes(key)));
  }
  const rec = split.primarySummary.recommendedVerifyPackage;
  assert.equal(rec.worktreeKey, null);
  assert.equal(rec.worktreeAlias, null);
  assert.doesNotMatch(rec.label + rec.basis, /2\/2/);
  for (const kind of ['测试包', '正式包']) {
    assert.ok(rec.unverifiedGaps.some((s) => s.includes(kind) && s.includes('分散')));
  }
  assert.equal(split.handoffLocator.worktreeAlias, null);
  assert.match(split.handoffLocator.previewText, /未定位完整包/);
  assert.match(split.handoffLocator.previewText, /分散/);

  writeFiles(fx.implRoot, exeFiles);
  const restored = check();
  assert.equal(restored.overview.primarySummary.recommendedVerifyPackage.worktreeKey, impl.worktreeKey);
  assert.equal(check().id, restored.id);
});

test('交付包 · 清单或交接表缺路径或摘要时不把剩余文件视为完整包', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const tmp = createTempWorkspaceRoot('td-bad-declaration-');
  t.after(() => tmp.dispose());
  const handoff = 'docs/CURRENT_HANDOFF.md';
  const sha = sha256Hex('abc');
  const table = [
    '# TraceDesk 当前交接', '', '| 产物 | 路径 | SHA-256 |', '| --- | --- | --- |',
    `| 测试包可执行文件 | aa.bin | ${sha} |`,
  ].join('\n');
  writeFiles(tmp.base, { [handoff]: table, 'aa.bin': 'abc', 'bb.bin': 'abc' });
  const ws = store.authorizeProjectWorkspace({
    rootPath: tmp.base, label: 'test', sourceClass: 'synthetic_sample', profile: 'tracedesk',
    allowedPaths: [handoff], permissions: { allowRetainHistory: true, allowGit: false },
  });
  const check = () => reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot.overview;
  const assertIncomplete = (overview) => {
    assert.equal(overview.primarySummary.recommendedVerifyPackage.packageType, 'none');
    assert.equal(overview.handoffLocator.worktreeAlias, null);
    assert.ok(overview.gaps.some((g) => g.id.startsWith('manifest-warning:')));
    assert.equal(overview.deliveryByPackageType.testBuild[0].reviewStatus, 'verified');
  };
  store.saveWorktreeConfig(ws.workspaceId, { allowDeliveryFiles: true, deliveryManifestPaths: ['manifest.json'] });
  for (const relativePath of [undefined, '../outside.bin']) {
    writeFiles(tmp.base, { 'manifest.json': JSON.stringify({
      schemaVersion: 1, kind: 'tracedesk-delivery-manifest',
      artifacts: [
        { packageType: 'test_build', relativePath: 'aa.bin', expectedSha256: sha },
        { packageType: 'test_build', relativePath, expectedSha256: sha },
      ],
    }) });
    assertIncomplete(check());
  }
  store.saveWorktreeConfig(ws.workspaceId, { deliveryManifestPaths: [] });
  for (const cells of ['bb.bin | 待补', ` | ${sha}`]) {
    writeFiles(tmp.base, { [handoff]: `${table}\n| 测试包应用归档 | ${cells} |` });
    assertIncomplete(check());
  }
  writeFiles(tmp.base, { [handoff]: `${table}\n| 测试包应用归档 | bb.bin | ${sha} |` });
  assert.match(check().primarySummary.recommendedVerifyPackage.label, /2\/2/);
});

test('项目约定 · 只有勾选 AGENTS.md 后才读取其工作流', (t) => {
  const tmp = createTempWorkspaceRoot('td-wf-permission-');
  t.after(() => tmp.dispose());
  writeFiles(tmp.base, { 'AGENTS.md': '主仓 main 直接单写' });
  assert.equal(detectProjectWorkflowMode(tmp.base, tmp.base, []).mode, 'unspecified');
  assert.equal(detectProjectWorkflowMode(tmp.base, tmp.base, ['AGENTS.md']).mode, 'main_single_writer');
});

test('项目约定 · 纯文件模式的工作树核对不打开未授权的 Git 配置或交付清单', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const tmp = createTempWorkspaceRoot('td-file-only-');
  t.after(() => tmp.dispose());
  gitRun(tmp.base, 'init', '-b', 'main');
  writeFiles(tmp.base, { 'STATUS.md': '# Test', 'AGENTS.md': '主仓 main 直接单写', 'manifest.json': '{}' });
  const ws = store.authorizeProjectWorkspace({
    rootPath: tmp.base, label: 'file-only', sourceClass: 'synthetic_sample', profile: 'generic',
    allowedPaths: ['STATUS.md'], permissions: { allowRetainHistory: false, allowGit: false },
  });
  store.saveWorktreeConfig(ws.workspaceId, {
    allowDeliveryFiles: false, deliveryManifestPaths: ['manifest.json'],
  });
  const reads = [];
  const read = fs.readFileSync;
  const open = fs.openSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(tmp.base)) reads.push(file);
    return read(file, ...args);
  });
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(tmp.base)) reads.push(file);
    return open(file, ...args);
  });
  const result = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot.overview;
  assert.deepEqual(reads, []);
  assert.equal(result.workflowMode, 'unspecified');
  assert.equal(result.worktrees[0].workingCopy.known, false);
  assert.equal(result.worktrees[0].branch, null);
});

function makeDecisionFixture(t) {
  const { store, reconciler } = makeStoreEnv(t);
  const tmp = createTempWorkspaceRoot('td-decision-');
  t.after(() => tmp.dispose());
  writeFiles(tmp.base, { 'STATUS.md': '# Status', 'pkg.bin': 'sample' });
  const { workspaceId: id } = store.authorizeProjectWorkspace({
    rootPath: tmp.base, label: 'Decision', sourceClass: 'synthetic_sample', profile: 'generic',
    allowedPaths: ['STATUS.md'], permissions: { allowRetainHistory: true, allowGit: false },
  });
  const check = () => reconciler.reconcileWorktreeNow(id, 'manual').snapshot;
  const artifact = { id: 'pkg', label: 'B only', role: 'binary', packageType: 'test_build',
    relativePath: 'pkg.bin', expectedSha256: sha256Hex('sample') };
  const write = (patch, path = 'b.json') => writeFiles(tmp.base, { [path]: JSON.stringify({
    kind: 'tracedesk-delivery-manifest', schemaVersion: 1, taskId: 'B', round: 'R1',
    candidate: 'C-B', revision: 'rev1', artifacts: [artifact], ...patch,
  }) });
  store.saveWorktreeConfig(id, { allowDeliveryFiles: true, deliveryManifestPaths: ['b.json'] });
  return { id, store, check, write, artifact };
}

test('主线包含 · 独立核对冻结对象，查看树切换不能改变结论', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const tmp = createTempWorkspaceRoot('td-frozen-main-');
  t.after(() => tmp.dispose());
  const root = join(tmp.base, 'main');
  const impl = join(tmp.base, 'impl');
  writeFiles(root, { 'STATUS.md': '# status' });
  gitRun(root, 'init', '-b', 'main');
  gitRun(root, 'add', 'STATUS.md');
  gitRun(root, 'commit', '-qm', 'base');
  const a = gitRun(root, 'rev-parse', 'HEAD');
  gitRun(root, 'worktree', 'add', '-b', 'impl', impl, 'HEAD');
  gitRun(impl, 'commit', '--allow-empty', '-qm', 'same tree');
  const same = gitRun(impl, 'rev-parse', 'HEAD');
  writeFiles(impl, { 'feature.txt': 'feature' });
  gitRun(impl, 'add', 'feature.txt');
  gitRun(impl, 'commit', '-qm', 'only on impl');
  const b = gitRun(impl, 'rev-parse', 'HEAD');
  const { workspaceId: id } = store.authorizeProjectWorkspace({
    rootPath: root, label: 'Primary', sourceClass: 'synthetic_sample', profile: 'generic',
    allowedPaths: ['STATUS.md'], permissions: { allowGit: true, allowRetainHistory: true },
  });
  store.saveWorktreeConfig(id, { allowDeliveryFiles: true, deliveryManifestPaths: ['b.json'] });
  const { worktreeKey } = store.addAuthorizedWorktree(id, {
    rootPath: impl, alias: 'Implementation', roleHint: 'other',
    primaryRepoInstanceId: resolveSafeGitDirs(root).repoInstanceId,
  }).added;
  for (const [oid, status] of [[b, 'not_in_main'], [a, 'included_in_main'],
    [same, 'same_tree_different_commit'], ['a'.repeat(40), 'unknown'], [null, 'unknown']]) {
    writeFiles(root, { 'b.json': JSON.stringify({ kind: 'tracedesk-delivery-manifest', schemaVersion: 1,
      taskId: 'B', round: 'R1', frozenCodeCommit: oid, artifacts: [] }) });
    for (const viewingWorktreeKey of ['primary', worktreeKey]) {
      store.saveWorktreeConfig(id, { viewingWorktreeKey });
      const { overview } = reconciler.reconcileWorktreeNow(id, 'manual').snapshot;
      const axis = overview.statusAxes.mainlineInclusion;
      assert.equal(axis.status, status, axis.detail);
      assert.equal(overview.primarySummary.recommendedVerifyCodeOid, status === 'unknown' ? null : oid);
      if (status !== 'unknown') assert.ok(axis.detail.includes(oid.slice(0, 7)));
      const viewing = overview.worktrees.find((w) => w.worktreeKey === viewingWorktreeKey);
      assert.equal(overview.statusAxes.versionComparison.status, viewing.vsMainline.directionSummary);
    }
  }
});

test('文件反查 · 正式依据、历史记录、跨树许可和到期信息与总览一致', (t) => {
  const { store, id, write, check, artifact } = makeDecisionFixture(t);
  const run = { runId: 'r1', batchId: 'batch', verdict: 'fail', loadedArtifacts: [artifact.expectedSha256] };
  const ownerDecision = { status: 'accepted_limited', scopeNote: 'sample', expiresAt: '2020-01-01T12:00:00Z' };
  const lookup = () => {
    const cfg = store.getWorktreeConfig(id);
    const { target, sources } = deliveryLookupContext(store.getWorkspace(id), cfg, 'primary');
    return reverseLookupDeliveryFile({ worktree: target, relativePath: artifact.relativePath,
      allowDeliveryFilesGlobal: cfg.allowDeliveryFiles, sources, candidates: [], runs: [], remoteReceipts: [] });
  };
  write({ ownerDecision, runs: [run] });
  assert.equal(check().overview.statusAxes.ownerDecision.status, 'expired');
  const hit = lookup().matches[0];
  assert.match(hit.runsSummary, /r1:fail.*本来源/);
  assert.match(hit.decisionSummary, /已到期.*accepted_limited.*sample.*2020/);
  write({ runs: [{ ...run, scopeNote: '跨树' }] });
  assert.match(lookup().matches[0].runsSummary, /仅历史命中/);
  write({ runs: [run, { ...run, verdict: 'pass' }] });
  assert.match(lookup().matches[0].runsSummary, /内容冲突/);
  store.saveWorktreeConfig(id, { allowDeliveryFiles: false });
  assert.equal(lookup().readable, false);
});

test('加载记录 · 摘要命中与运行裁决分开，失败反证和未验不能变成通过', (t) => {
  const { check, write, artifact } = makeDecisionFixture(t);
  const run = (verdict, loadedArtifacts = [artifact.expectedSha256]) =>
    ({ runId: verdict, batchId: 'batch', verdict, loadedArtifacts });
  for (const verdict of ['pass', 'blocked', 'unverified', 'fail']) {
    for (const [hashes, expected] of [[[artifact.expectedSha256], verdict === 'pass' ? 'verified' : 'matched'],
      [[sha256Hex('other')], 'mismatch'], [[], 'unrecorded']]) {
      write({ runs: [run(verdict, hashes)] });
      const file = check().overview.deliveries[0];
      assert.equal(file.reviewStatus, 'verified');
      assert.equal(file.loadedRecordStatus, expected, file.loadedRecordDetail);
      if (expected === 'matched') assert.ok(file.loadedRecordDetail.includes(verdict));
    }
  }
  write({ runs: [run('pass'), run('fail')] });
  const mixed = check().overview.deliveries[0];
  assert.equal(mixed.loadedRecordStatus, 'matched');
  assert.match(mixed.loadedRecordDetail, /失败/);
  assert.ok(mixed.gaps.some((g) => g.includes('失败')));
});

test('限定接受 · 同一原件跨过有效期只重评一次，保留原裁决与无期限对照', (t) => {
  const deadline = '2030-01-01T12:00:00Z';
  const now = Date.parse(deadline);
  t.mock.timers.enable({ apis: ['Date'], now: now - 1000 });
  const { id, store, check, write } = makeDecisionFixture(t);
  const ownerDecision = { status: 'accepted_limited', scopeNote: 'sample', expiresAt: deadline };
  write({ ownerDecision });
  const before = check();
  assert.equal(before.overview.statusAxes.ownerDecision.status, 'accepted_limited');
  t.mock.timers.setTime(now);
  const expired = check();
  assert.equal(expired.overview.statusAxes.ownerDecision.status, 'expired');
  assert.match(expired.overview.statusAxes.ownerDecision.detail, /accepted_limited.*sample/);
  assert.ok(expired.overview.gaps.some((g) => g.title.includes('到期')));
  t.mock.timers.setTime(now + 60000);
  assert.equal(check().id, expired.id);
  assert.deepEqual(store.listWorktreeSnapshots(id).map((s) => s.overview.statusAxes.ownerDecision.status),
    ['accepted_limited', 'expired']);
  write({ ownerDecision: { ...ownerDecision, status: 'accepted', expiresAt: '2030-01-01T20:00:00+08:00' } });
  assert.equal(check().overview.statusAxes.ownerDecision.status, 'expired');
  for (const expiresAt of ['invalid', '2030-02-30T12:00:00Z']) {
    write({ ownerDecision: { ...ownerDecision, expiresAt } });
    assert.equal(check().overview.statusAxes.ownerDecision.status, 'invalid_expiry');
  }
  write({ ownerDecision: { ...ownerDecision, expiresAt: null } });
  assert.equal(check().overview.statusAxes.ownerDecision.status, 'accepted_limited');
  write({ ownerDecision: { ...ownerDecision, status: 'rejected' } });
  assert.equal(check().overview.statusAxes.ownerDecision.status, 'rejected');
});

test('跨树许可 · 已入库的同一运行在清单转交时仍能提醒，不增加导入次数', (t) => {
  const { id, store, check, write, artifact } = makeDecisionFixture(t);
  const run = { projectNs: 'sample', sourceNs: 'lab', runId: 'r1', batchId: 'batch',
    contentSha256: sha256Hex('run'), loadedArtifacts: [artifact.expectedSha256], method: 'direct_run',
    verdict: 'pass', forwardedBy: [], worktreeReusePermitted: false, scopeNote: 'local' };
  store.recordDeliveryRun(id, run);
  for (const cross of [false, true]) {
    write({ runs: [{ ...run, project: run.projectNs, sourceNamespace: run.sourceNs,
      scopeNote: cross ? 'cross-worktree' : 'local' }] });
    const { overview } = check();
    assert.equal(overview.runsSummary.uniqueRunCount, 1);
    assert.equal(overview.runsSummary.runs[0].importCount, 1);
    assert.equal(overview.runsSummary.unpermittedCrossTreeCount, cross ? 1 : 0);
    assert.equal(overview.deliveries[0].loadedRecordStatus, cross ? 'unrecorded' : 'verified');
  }
});

test('运行冲突 · 重复声明只保留一份，摘要相同但加载或结论矛盾都需隔离', (t) => {
  const { store, id, check, write, artifact } = makeDecisionFixture(t);
  const run = { projectNs: 'sample', sourceNs: 'lab', runId: 'r1', batchId: 'b1',
    contentSha256: sha256Hex('input'), loadedArtifacts: [artifact.expectedSha256], method: 'direct_run',
    verdict: 'pass', forwardedBy: [], worktreeReusePermitted: true, scopeNote: '' };
  store.recordDeliveryRun(id, run);
  const copy = { ...run, project: run.projectNs, sourceNamespace: run.sourceNs };
  for (const patch of [{ contentSha256: sha256Hex('other') }, { verdict: 'fail' }, { loadedArtifacts: [] }]) {
    write({ runs: [copy, { ...copy, ...patch }] });
    const { overview } = check();
    assert.equal(overview.runsSummary.conflictCount, 1);
    assert.equal(overview.runsSummary.runs.length, 2);
    assert.ok(overview.runsSummary.runs.every((r) => r.conflictFlag));
    assert.equal(overview.deliveries[0].loadedRecordStatus, 'unrecorded');
  }
  write({ runs: [copy] });
  store.recordDeliveryRun(id, { ...run, verdict: 'fail' });
  assert.equal(store.listDeliveryRuns(id).length, 2);
  assert.equal(check().overview.runsSummary.conflictCount, 1);
});

test('裁决快照 · 只改决定、范围或修订也要追加，重复刷新不增加记录', (t) => {
  const { id, store, check, write } = makeDecisionFixture(t);
  const statuses = ['accepted', 'rejected', 'rejected', 'rejected', 'undecided'];
  for (const [i, status] of statuses.entries()) {
    const revision = i >= 3 ? 'rev2' : 'rev1';
    const scopeNote = i >= 2 ? 'current scope' : 'old scope';
    write({ revision, ownerDecision: i === 4 ? null : { status, scopeNote } });
    const result = check();
    assert.equal(result.overview.statusAxes.ownerDecision.status, status);
    if (i !== 4) assert.ok(result.overview.statusAxes.ownerDecision.detail.includes(scopeNote));
    assert.equal(result.overview.handoffLocator.revisionLabel, revision);
    assert.equal(check().id, result.id);
  }
  assert.deepEqual(store.listWorktreeSnapshots(id).map((s) => s.overview.statusAxes.ownerDecision.status), statuses);
});

test('裁决归属 · 只采用当前任务本轮清单，未匹配的包与运行保留在历史明细', (t) => {
  const { store, id, check, write, artifact } = makeDecisionFixture(t);
  write({ ownerDecision: { status: 'accepted' }, runs: [{
    runId: 'run-b', batchId: 'batch-b', loadedArtifacts: [artifact.expectedSha256], verdict: 'pass',
  }] });
  const current = store.createTask(id, {
    projectTaskKey: 'A', title: 'A', deliveryGoal: 'A only', roundLabel: 'R2', formalWriterWorktreeKey: 'primary',
  });
  const unmatched = check().overview;
  assert.equal(unmatched.handoffLocator.taskKey, 'A');
  assert.equal(unmatched.handoffLocator.roundLabel, 'R2');
  assert.equal(unmatched.handoffLocator.candidateLabel, null);
  assert.equal(unmatched.handoffLocator.packageType, 'none');
  assert.deepEqual(unmatched.handoffLocator.verifiedDigests, []);
  assert.equal(unmatched.statusAxes.ownerDecision.status, 'undecided');
  assert.equal(unmatched.deliveries.length, 1);
  assert.equal(unmatched.runsSummary.uniqueRunCount, 1);
  assert.ok(unmatched.gaps.some((g) => g.id === 'delivery:unmatched'));

  store.saveWorktreeConfig(id, { deliveryManifestPaths: ['b.json', 'a.json'] });
  const patch = { taskId: 'A', candidate: 'C-A', artifacts: [{ ...artifact, label: 'A only' }],
    ownerDecision: { status: 'accepted_limited', scopeNote: 'Windows only' } };
  for (const round of [null, 'R1']) {
    write({ ...patch, round }, 'a.json');
    assert.equal(check().overview.handoffLocator.candidateLabel, null);
  }
  write({ ...patch, round: 'R2' }, 'a.json');
  const matched = check().overview;
  assert.equal(matched.statusAxes.ownerDecision.status, 'accepted_limited');
  assert.match(matched.statusAxes.ownerDecision.detail, /Windows only/);
  assert.equal(matched.handoffLocator.candidateLabel, 'C-A');
  assert.equal(matched.handoffLocator.verifiedDigests[0].label, 'A only');
  assert.equal(matched.deliveries[0].loadedRecordStatus, 'unrecorded');
  assert.equal(matched.runsSummary.uniqueRunCount, 1);

  const frozen = { taskId: current.taskId, roundLabel: 'R2', candidateLabel: 'frozen-A', revisionLabel: 'rev3' };
  store.freezeCandidate(id, frozen);
  const other = store.createTask(id, { projectTaskKey: 'B', title: 'B', deliveryGoal: 'B only', roundLabel: 'R1' });
  store.freezeCandidate(id, { ...frozen, taskId: other.taskId, roundLabel: 'R1', candidateLabel: 'other-task',
    artifacts: [artifact], ownerDecision: { status: 'accepted' } });
  store.freezeCandidate(id, { ...frozen, roundLabel: 'R1', candidateLabel: 'old-round', artifacts: [artifact] });
  const selected = check().overview;
  assert.equal(selected.handoffLocator.candidateLabel, 'frozen-A');
  assert.equal(selected.handoffLocator.revisionLabel, 'rev3');
  assert.equal(selected.handoffLocator.packageType, 'code_only');
  assert.equal(selected.statusAxes.ownerDecision.status, 'undecided');
  assert.equal(selected.deliveries.length, 1);

  store.freezeCandidate(id, { ...frozen, revisionLabel: 'rev4', artifacts: [{ ...artifact, label: 'A rev4' }],
    ownerDecision: { status: 'reverify', scopeNote: 'recheck A rev4' } });
  const revised = check().overview;
  assert.equal(revised.handoffLocator.revisionLabel, 'rev4');
  assert.equal(revised.handoffLocator.verifiedDigests[0].label, 'A rev4');
  assert.equal(revised.statusAxes.ownerDecision.status, 'reverify');
  assert.equal(revised.deliveries[0].loadedRecordStatus, 'unrecorded');
});

test('裁决归属 · 同一运行被两份清单转交时，按当前清单核对跨树复用许可', (t) => {
  const { store, id, check, write, artifact } = makeDecisionFixture(t);
  store.createTask(id, { projectTaskKey: 'A', title: 'A', roundLabel: 'R2', deliveryGoal: 'A' });
  const run = { runId: 'run', batchId: 'batch', contentSha256: sha256Hex('one run'),
    loadedArtifacts: [artifact.expectedSha256], verdict: 'pass' };
  write({ runs: [run] });
  for (const allowed of [false, true]) {
    write({ taskId: 'A', round: 'R2', candidate: 'C-A',
      runs: [{ ...run, scopeNote: '跨树', worktreeReusePermitted: allowed }] }, 'a.json');
    for (const deliveryManifestPaths of [['b.json', 'a.json'], ['a.json', 'b.json']]) {
      store.saveWorktreeConfig(id, { deliveryManifestPaths });
      const { overview } = check();
      assert.equal(overview.runsSummary.uniqueRunCount, 1);
      assert.equal(overview.runsSummary.unpermittedCrossTreeCount, allowed ? 0 : 1);
      assert.equal(overview.deliveries[0].loadedRecordStatus, allowed ? 'verified' : 'unrecorded');
    }
  }
});

test('裁决归属 · 无法唯一关联的清单不按文件顺序或同名任务猜测', (t) => {
  const { store, id, check, write } = makeDecisionFixture(t);
  const task = { projectTaskKey: 'B', title: 'B', roundLabel: 'R1', deliveryGoal: 'same name' };
  const first = store.createTask(id, { ...task, formalWriterWorktreeKey: 'primary' });
  write({ ownerDecision: { status: 'accepted' } });
  write({ revision: 'rev2', ownerDecision: { status: 'rejected' } }, 'second.json');
  store.saveWorktreeConfig(id, { deliveryManifestPaths: ['b.json', 'second.json'] });
  assert.equal(check().overview.statusAxes.ownerDecision.status, 'undecided');
  store.saveWorktreeConfig(id, { deliveryManifestPaths: ['b.json'] });
  assert.equal(check().overview.statusAxes.ownerDecision.status, 'accepted');
  store.createTask(id, task);
  assert.equal(check().overview.handoffLocator.packageType, 'none');
  write({ taskId: first.taskId, ownerDecision: { status: 'rejected' } });
  assert.equal(check().overview.statusAxes.ownerDecision.status, 'rejected');
});

test('升级修复前的 B 快照 · 材料不变也各追加一次重评，保留原记录', (t) => {
  const { store, dbPath, reconciler } = makeStoreEnv(t);
  const tmp = createTempWorkspaceRoot('td-b-upgrade-');
  t.after(() => tmp.dispose());
  const path = 'docs/CURRENT_HANDOFF.md';
  writeFiles(tmp.base, {
    [path]: '# ReplayDelta 当前交接\n\n## 下一项建议与停点\n\n四笔订单差异报告已启动。\n',
  });
  const { workspaceId } = store.authorizeProjectWorkspace({
    rootPath: tmp.base, label: 'Upgrade', sourceClass: 'synthetic_sample', profile: 'replaydelta',
    allowedPaths: [path], permissions: { allowGit: false, allowRetainHistory: true },
  });
  reconciler.reconcileNow(workspaceId, 'start');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      UPDATE project_snapshots SET evaluator_version = 'p2.1b-eval-v2',
        overview_json = json_set(overview_json, '$.stage.summary', '旧判断');
      UPDATE project_worktree_snapshots SET evaluator_version = 'p2.1b-wt-v3',
        overview_json = json_set(overview_json, '$.primarySummary.recommendedVerifyPackage.label', '旧推荐');
    `);
  } finally {
    db.close();
  }
  reconciler.reconcileNow(workspaceId, 'manual');
  reconciler.reconcileNow(workspaceId, 'manual');
  const project = store.listProjectSnapshots(workspaceId);
  const trees = store.listWorktreeSnapshots(workspaceId);
  assert.deepEqual(project.map((s) => s.evaluatorVersion), ['p2.1b-eval-v2', PROJECT_EVALUATOR_VERSION]);
  assert.deepEqual(trees.map((s) => s.evaluatorVersion), ['p2.1b-wt-v3', WORKTREE_EVALUATOR_VERSION]);
  assert.equal(project[0].overview.stage.summary, '旧判断');
  assert.equal(project[1].overview.stage.status, 'in_progress');
  assert.equal(trees[0].overview.primarySummary.recommendedVerifyPackage.label, '旧推荐');
  assert.notEqual(trees[1].overview.primarySummary.recommendedVerifyPackage.label, '旧推荐');
});

test('P2B-03 · Scenario C（Genesis 七树形态）：main 直接单写、5 树已包含、ai-01 分叉、五身份分列且 M3 不派开发任务', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const fx = createScenarioCFixture({ mainAheadOfSpecial: 12 });
  t.after(() => fx.dispose());

  const prev = previewProjectScope(fx.mainRoot);
  assert.equal(prev.detectedProfile, 'genesis');
  const ws = store.authorizeProjectWorkspace({
    rootPath: fx.mainRoot,
    label: 'Genesis 7-Tree',
    sourceClass: 'synthetic_sample',
    profile: 'genesis',
    allowedPaths: [...prev.proposedAllowedPaths, 'AGENTS.md'],
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  reconciler.reconcileNow(ws.workspaceId, 'start');
  store.saveWorktreeConfig(ws.workspaceId, { allowWorktreeRegistry: true, mainlineRef: 'main' });
  const snap = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  const ov = snap.overview;

  assert.equal(ov.workflowMode, 'main_single_writer');
  assert.equal(ov.worktrees.length, 7);

  // 5 older trees are all contained in main!
  const older = ov.worktrees.filter((w) => w.branch?.startsWith('old/wt-'));
  assert.equal(older.length, 5);
  for (const o of older) {
    assert.equal(o.vsMainline.mainContainsTarget, true);
    assert.equal(o.vsMainline.targetOnlyCount, 0);
  }

  // Special branch ai-01 diverged: mainOnly = expectedMainOnlyVsSpecial, targetOnly = 1
  const ai01 = ov.worktrees.find((w) => w.branch === 'ai-01');
  assert.ok(ai01);
  assert.equal(ai01.vsMainline.mainOnlyCount, fx.expectedMainOnlyVsSpecial);
  assert.equal(ai01.vsMainline.targetOnlyCount, 1);
  assert.equal(ai01.vsMainline.diverged, true);

  // P2.1-A overview preserves 4 M3 owner field checks & separated identities, and P2.1-B fabricates ZERO dev tasks!
  const aSnap = store.listProjectSnapshots(ws.workspaceId).at(-1);
  assert.equal(aSnap.overview.stage.stageId, 'M3');
  assert.equal(aSnap.overview.currentTasks.length, 4);
  for (const role of ['reading_version', 'signoff_commit', 'tested_commit', 'product_source']) {
    assert.ok(aSnap.overview.versionContext.identities.some((i) => i.role === role));
  }
  assert.equal(ov.tasks.length, 0, 'M3 owner field checks must NOT fabricate a local dev task');
});

test('P2B-04 · Scenario D（ReplayDelta 一树形态）：三版同 experiments 树、四组沿用旧依据、建议与规则示例不生成任务与交付，显式启动后支持多对照', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const fx = createScenarioDFixture();
  t.after(() => fx.dispose());

  const prev = previewProjectScope(fx.mainRoot);
  assert.equal(prev.detectedProfile, 'replaydelta');
  const ws = store.authorizeProjectWorkspace({
    rootPath: fx.mainRoot,
    label: 'ReplayDelta 1-Tree',
    sourceClass: 'synthetic_sample',
    profile: 'replaydelta',
    allowedPaths: prev.proposedAllowedPaths,
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  reconciler.reconcileNow(ws.workspaceId, 'start');
  store.saveWorktreeConfig(ws.workspaceId, { allowWorktreeRegistry: true, mainlineRef: 'main' });
  const snap = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;

  // All 3 commits have identical experiments/ tree!
  const dirs = resolveSafeGitDirs(fx.mainRoot);
  const cmp13 = compareCommitsInRepo({
    realRootPath: fx.mainRoot,
    overrideArgs: dirs.overrideArgs,
    repoInstanceId: dirs.repoInstanceId,
    baseLabel: 'c1',
    baseRef: fx.commits[0],
    targetLabel: 'c3',
    targetRef: fx.commits[2],
    subpaths: ['experiments'],
  });
  assert.equal(cmp13.scopedTrees[0].sameTree, true);
  assert.equal(cmp13.scopedTrees[0].baseTree, fx.expTree);

  // Rule examples in AGENTS.md & 4-order suggestion do NOT fabricate branches, tasks, or deliveries!
  assert.equal(snap.overview.tasks.length, 0);
  assert.equal(snap.overview.deliveries.length, 0);
  assert.equal(snap.overview.worktrees.length, 1);
  const aSnap = store.listProjectSnapshots(ws.workspaceId).at(-1);
  assert.equal(aSnap.overview.currentTasks.length, 0);
  assert.equal(aSnap.overview.nextSteps[0].kind, 'optional_suggestion');
  assert.equal(snap.overview.statusAxes.ownerDecision.status, 'undecided');
  assert.equal(snap.overview.statusAxes.ownerDecision.epistemic, 'unknown');

  // Positive control: once user explicitly starts a single task with multiple contrasts, it tracks cleanly!
  const started = store.createTask(ws.workspaceId, {
    projectTaskKey: 'RD-REPORT-01',
    title: '四笔订单差异报告',
    deliveryGoal: '交付可手算的三种对照（输入重排 / 截断 / 人为注入）',
    roundLabel: 'round-1',
    formalWriterWorktreeKey: 'primary',
  });
  store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'ReplayDelta',
    sourceNs: 'local-runner',
    runId: 'contrast-1-reorder',
    batchId: 'b1',
    contentSha256: sha256Hex('reorder-pass'),
    loadedArtifacts: [],
    verdict: 'pass',
    method: 'direct_run',
    forwardedBy: ['dev'],
    worktreeReusePermitted: false,
    scopeNote: '对照 1：输入重排暂停归因',
  });
  store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'ReplayDelta',
    sourceNs: 'local-runner',
    runId: 'contrast-2-truncate',
    batchId: 'b1',
    contentSha256: sha256Hex('truncate-pass'),
    loadedArtifacts: [],
    verdict: 'pass',
    method: 'direct_run',
    forwardedBy: ['dev'],
    worktreeReusePermitted: false,
    scopeNote: '对照 2：截断标缺证',
  });
  const snapStarted = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapStarted.overview.tasks.length, 1);
  assert.equal(snapStarted.overview.tasks[0].taskId, started.taskId);
  assert.equal(snapStarted.overview.runsSummary.uniqueRunCount, 2);
});

test('P2B-05 · Scenario E1：无 Git、未首提、分离头、未检出分支、独立克隆不自动合并、浅历史、同树异提交（变基/压缩/回退）与无共同历史', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const tmp = createTempWorkspaceRoot('td-p2b-e1-');
  t.after(() => tmp.dispose());

  // 1. Non-Git unknown project
  const nonGitDir = join(tmp.base, 'non-git');
  writeFiles(nonGitDir, { 'STATUS.md': '# Unknown Project\n\nStill planning.\n' });
  const prevNonGit = previewProjectScope(nonGitDir);
  const wsNonGit = store.authorizeProjectWorkspace({
    rootPath: nonGitDir,
    label: 'Unknown Non-Git',
    sourceClass: 'synthetic_sample',
    profile: 'generic',
    allowedPaths: ['STATUS.md'],
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  reconciler.reconcileNow(wsNonGit.workspaceId, 'start');
  const regNonGit = previewWorktreeRegistry(wsNonGit.workspaceId, nonGitDir, nonGitDir, true, ['STATUS.md'], []);
  assert.equal(regNonGit.isGitRepo, false);
  assert.ok(regNonGit.fallbackManualPickReason);

  // 2. Unborn repo (git init, no commits yet)
  const unbornDir = join(tmp.base, 'unborn');
  mkdirSync(unbornDir, { recursive: true });
  gitRun(unbornDir, 'init', '-b', 'main');
  writeFiles(unbornDir, { 'README.md': '# Unborn\n' });
  const wsUnborn = store.authorizeProjectWorkspace({
    rootPath: unbornDir,
    label: 'Unborn Repo',
    sourceClass: 'synthetic_sample',
    profile: 'generic',
    allowedPaths: ['README.md'],
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  reconciler.reconcileNow(wsUnborn.workspaceId, 'start');
  const snapUnborn = reconciler.reconcileWorktreeNow(wsUnborn.workspaceId, 'manual').snapshot;
  assert.equal(snapUnborn.overview.worktrees[0].unbornHead, true);
  assert.equal(snapUnborn.overview.worktrees[0].headOid, null);

  // 3. Separate clones with IDENTICAL remote URL & IDENTICAL HEAD -> MUST NOT auto-merge!
  const bareOrigin = join(tmp.base, 'origin.git');
  mkdirSync(bareOrigin, { recursive: true });
  gitRun(bareOrigin, 'init', '--bare', '-b', 'main');
  const cloneA = join(tmp.base, 'clone-a');
  const cloneB = join(tmp.base, 'clone-b');
  mkdirSync(cloneA, { recursive: true });
  gitRun(cloneA, 'init', '-b', 'main');
  gitRun(cloneA, 'config', 'core.autocrlf', 'false');
  gitRun(cloneA, 'remote', 'add', 'origin', bareOrigin);
  writeFiles(cloneA, { 'README.md': '# Clone Test\n', 'code.txt': 'v1\n' });
  gitRun(cloneA, 'add', '-A');
  gitRun(cloneA, 'commit', '-m', 'c1');
  gitRun(cloneA, 'push', '-u', 'origin', 'main');
  gitRun(tmp.base, 'clone', bareOrigin, cloneB);

  const wsCloneA = store.authorizeProjectWorkspace({
    rootPath: cloneA,
    label: 'Clone A',
    sourceClass: 'synthetic_sample',
    profile: 'generic',
    allowedPaths: ['README.md'],
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  reconciler.reconcileNow(wsCloneA.workspaceId, 'start');
  const dirsA = resolveSafeGitDirs(wsCloneA.realRootPath);
  const addedCloneB = store.addAuthorizedWorktree(wsCloneA.workspaceId, {
    rootPath: cloneB,
    alias: 'Separate Clone B',
    primaryRepoInstanceId: dirsA.repoInstanceId,
  });
  assert.ok(addedCloneB.warning?.includes('独立仓库实例'), 'Separate clone must explicitly warn and NOT merge');
  const snapClones = reconciler.reconcileWorktreeNow(wsCloneA.workspaceId, 'manual').snapshot;
  const wtB = snapClones.overview.worktrees.find((w) => w.worktreeKey === addedCloneB.added.worktreeKey);
  assert.equal(wtB.sameRepoInstance, false);
  assert.notEqual(wtB.repoInstanceId, dirsA.repoInstanceId);

  // 4. Unchecked-out branch, detached HEAD, squash/revert same-tree-different-commit, orphan no-common-history, shallow clone!
  gitRun(cloneA, 'branch', 'unchecked-out-feat');
  // Squash / revert producing IDENTICAL root tree at a DIFFERENT commit OID
  writeFiles(cloneA, { 'code.txt': 'v2\n' });
  gitRun(cloneA, 'add', '-A');
  gitRun(cloneA, 'commit', '-m', 'c2');
  writeFiles(cloneA, { 'code.txt': 'v1\n' });
  gitRun(cloneA, 'add', '-A');
  gitRun(cloneA, 'commit', '-m', 'revert to v1');
  const cRevert = gitRun(cloneA, 'rev-parse', 'HEAD');
  const c1 = gitRun(cloneA, 'rev-parse', 'unchecked-out-feat');

  const cmpSameTree = compareCommitsInRepo({
    realRootPath: cloneA,
    overrideArgs: dirsA.overrideArgs,
    repoInstanceId: dirsA.repoInstanceId,
    baseLabel: 'c1',
    baseRef: c1,
    targetLabel: 'revert',
    targetRef: cRevert,
  });
  assert.equal(cmpSameTree.sameTreeAsBase, true);
  assert.notEqual(cmpSameTree.baseOid, cmpSameTree.targetOid);
  assert.equal(cmpSameTree.mainContainsTarget, false);

  // Orphan branch -> no common history!
  const orphanWt = join(tmp.base, 'orphan-wt');
  gitRun(cloneA, 'worktree', 'add', '--orphan', '-b', 'orphan-line', orphanWt);
  writeFiles(orphanWt, { 'orphan.txt': 'disjoint\n' });
  gitRun(orphanWt, 'add', '-A');
  gitRun(orphanWt, 'commit', '-m', 'orphan root');
  const cOrphan = gitRun(orphanWt, 'rev-parse', 'HEAD');
  const cmpDisjoint = compareCommitsInRepo({
    realRootPath: cloneA,
    overrideArgs: dirsA.overrideArgs,
    repoInstanceId: dirsA.repoInstanceId,
    baseLabel: 'main',
    baseRef: 'main',
    targetLabel: 'orphan',
    targetRef: cOrphan,
  });
  assert.equal(cmpDisjoint.noCommonHistory, true);
  assert.equal(cmpDisjoint.mainContainsTarget, false);

  // Detached HEAD & unchecked-out branch detection via pure-node registry!
  const detWt = join(tmp.base, 'detached-wt');
  gitRun(cloneA, 'worktree', 'add', '--detach', detWt, c1);
  const reg = previewWorktreeRegistry(wsCloneA.workspaceId, cloneA, wsCloneA.realRootPath, true, ['README.md'], []);
  assert.ok(reg.uncheckedOutBranches.some((b) => b.branch === 'unchecked-out-feat'));
  assert.ok(reg.entries.some((e) => e.detached === true && e.headOid === c1));

  // Shallow clone detection
  const shallowDir = join(tmp.base, 'shallow-clone');
  gitRun(cloneA, 'push', 'origin', 'main');
  gitRun(tmp.base, 'clone', '--depth', '1', `file://${bareOrigin.replace(/\\/g, '/')}`, shallowDir);
  const shallowDirs = resolveSafeGitDirs(shallowDir);
  const cmpShallow = compareCommitsInRepo({
    realRootPath: shallowDir,
    overrideArgs: shallowDirs.overrideArgs,
    repoInstanceId: shallowDirs.repoInstanceId,
    baseLabel: 'HEAD',
    baseRef: 'HEAD',
    targetLabel: 'HEAD',
    targetRef: 'HEAD',
  });
  assert.equal(cmpShallow.shallowHistory, true);
});

test('P2B-06 · Scenario E2：同树多任务、双正式写入者冲突与停写换手、8 类关联与撤销、冻结候选与历史改写对比', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const fx = createScenarioBFixture({ olderBehindCount: 4 });
  t.after(() => fx.dispose());

  const prev = previewProjectScope(fx.mainRoot);
  const ws = store.authorizeProjectWorkspace({
    rootPath: fx.mainRoot,
    label: 'Task Lifecycle',
    sourceClass: 'synthetic_sample',
    profile: 'tracedesk',
    allowedPaths: prev.proposedAllowedPaths,
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  reconciler.reconcileNow(ws.workspaceId, 'start');
  const dirs = resolveSafeGitDirs(ws.realRootPath);
  const implAdded = store.addAuthorizedWorktree(ws.workspaceId, {
    rootPath: fx.implRoot,
    alias: '实施树',
    roleHint: 'other',
    primaryRepoInstanceId: dirs.repoInstanceId,
  });
  const implKey = implAdded.added.worktreeKey;

  // Create two tasks on the same tree & test dual formal writer conflict!
  const t1 = store.createTask(ws.workspaceId, {
    projectTaskKey: 'P2.1-B',
    title: '工作树与交付',
    deliveryGoal: '主树找到实施树测试包',
    roundLabel: 'round-1',
    formalWriterWorktreeKey: implKey,
    formalWriterTool: 'Codex',
  });
  store.createTask(ws.workspaceId, {
    projectTaskKey: 'P2.1-B-DOCS',
    title: '文档校对',
    deliveryGoal: '独立只读校对',
    roundLabel: 'round-1',
    formalWriterWorktreeKey: null,
  });

  // Conflicting track_round_here binding on primary while implKey is already formal writer!
  const badBind = store.saveTaskBinding(ws.workspaceId, {
    taskId: t1.taskId,
    action: 'track_round_here',
    worktreeKey: 'primary',
    commitOid: fx.latestCommit,
    note: '第二写入者冲突测试',
  });
  const snapConflict = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.ok(snapConflict.overview.primarySummary.formalWriterConflict, 'Dual formal writers MUST trigger conflict');

  // Stopping the writer must retire stale track bindings even without manual undo.
  store.handoffTaskWriter(ws.workspaceId, {
    taskId: t1.taskId,
    stopCurrentWriter: true,
  });
  const snapStopped = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapStopped.overview.primarySummary.formalWriterConflict, null);
  assert.match(snapStopped.overview.primarySummary.formalWriterLabel, /已停写/);
  assert.equal(snapStopped.overview.primarySummary.formalWriterWorktreeKey, null);
  assert.equal(snapStopped.overview.bindings.find((b) => b.id === badBind.id).active, false);

  store.handoffTaskWriter(ws.workspaceId, {
    taskId: t1.taskId,
    newWriterWorktreeKey: implKey,
    newWriterTool: 'Antigravity',
  });
  const snapHandedOff = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapHandedOff.overview.primarySummary.formalWriterConflict, null);
  assert.equal(snapHandedOff.overview.primarySummary.formalWriterWorktreeKey, implKey);
  assert.equal(snapHandedOff.overview.tasks.find((x) => x.taskId === t1.taskId).formalWriterTool, 'Antigravity');

  // Exercise remaining binding actions (discussion_only, defer_binding, bind_commit_only, correct_binding)
  store.saveTaskBinding(ws.workspaceId, { action: 'discussion_only', note: '仅讨论，不建任务' });
  store.saveTaskBinding(ws.workspaceId, { action: 'defer_binding', note: '暂不关联' });
  store.saveTaskBinding(ws.workspaceId, {
    taskId: t1.taskId,
    action: 'bind_commit_only',
    commitOid: fx.latestCommit,
    note: '锚定提交',
  });

  // Freeze candidate at fx.latestCommit, then advance branch by 1 commit, then REWRITE history (amend)!
  store.freezeCandidate(ws.workspaceId, {
    taskId: t1.taskId,
    roundLabel: 'round-1',
    candidateLabel: '候选 #1',
    revisionLabel: 'rev 1',
    frozenCodeCommit: fx.latestCommit,
    handoffCommit: fx.latestCommit,
  });

  writeFiles(fx.implRoot, { 'client/src/new-feature.txt': 'step1\n' });
  gitRun(fx.implRoot, 'add', '-A');
  gitRun(fx.implRoot, 'commit', '-m', 'advance 1 after delivery');
  const snapAdvanced = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapAdvanced.overview.deliveredVsNow.branchAdvancedBy, 1);
  assert.equal(snapAdvanced.overview.deliveredVsNow.historyRewritten, false);

  // Rewrite history so frozen commit is no longer ancestor of implRoot HEAD!
  gitRun(fx.implRoot, 'reset', '--hard', 'HEAD~2');
  writeFiles(fx.implRoot, { 'client/src/rewritten.txt': 'rewritten\n' });
  gitRun(fx.implRoot, 'add', '-A');
  gitRun(fx.implRoot, 'commit', '-m', 'rewritten branch tip');
  const snapRewritten = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapRewritten.overview.deliveredVsNow.historyRewritten, true);
  assert.ok(snapRewritten.overview.gaps.some((g) => g.id === 'history-rewritten-since-delivery'));
});

test('P2B-07 · Scenario E3：重复转交不增次数、同身份异文隔离、缺标识待核、远端回执时效、暂存后再改、安全与反越界', (t) => {
  const { store, reconciler } = makeStoreEnv(t);
  const fx = createScenarioBFixture({ olderBehindCount: 3 });
  const outside = mkdtempSync(join(tmpdir(), 'td-p2b-outside-'));
  t.after(() => {
    fx.dispose();
    rmSync(outside, { recursive: true, force: true });
  });

  const prev = previewProjectScope(fx.mainRoot);
  const ws = store.authorizeProjectWorkspace({
    rootPath: fx.mainRoot,
    label: 'Contract & Security',
    sourceClass: 'synthetic_sample',
    profile: 'tracedesk',
    allowedPaths: prev.proposedAllowedPaths,
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  reconciler.reconcileNow(ws.workspaceId, 'start');

  // 1. Same run forwarded by Codex AND Antigravity -> 1 unique run, 2 forwarders, importCount=2!
  const bodySha = sha256Hex('ci-run-42-output');
  store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'TraceDesk',
    sourceNs: 'ci',
    runId: 'run-42',
    batchId: 'b1',
    contentSha256: bodySha,
    loadedArtifacts: [fx.hashes.testAsarSha],
    verdict: 'pass',
    method: 'forwarded_report',
    forwardedBy: ['Codex'],
    worktreeReusePermitted: true,
    scopeNote: '跨树复核许可',
  });
  store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'TraceDesk',
    sourceNs: 'ci',
    runId: 'run-42',
    batchId: 'b1',
    contentSha256: bodySha,
    loadedArtifacts: [fx.hashes.testAsarSha],
    verdict: 'pass',
    method: 'forwarded_report',
    forwardedBy: ['Antigravity'],
    worktreeReusePermitted: true,
    scopeNote: '跨树复核许可',
  });
  // Different runId with identical output -> increases uniqueRunCount to 2!
  store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'TraceDesk',
    sourceNs: 'ci',
    runId: 'run-43',
    batchId: 'b1',
    contentSha256: bodySha,
    loadedArtifacts: [fx.hashes.testAsarSha],
    verdict: 'pass',
    method: 'direct_run',
    forwardedBy: ['verifier'],
    worktreeReusePermitted: false,
    scopeNote: '跨树未许可示例',
  });
  // Same identity (run-44/b1) with DIFFERENT content -> conflict quarantined!
  store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'TraceDesk',
    sourceNs: 'ci',
    runId: 'run-44',
    batchId: 'b1',
    contentSha256: sha256Hex('variant-A'),
    loadedArtifacts: [],
    verdict: 'fail',
    method: 'direct_run',
    forwardedBy: ['a'],
    worktreeReusePermitted: false,
    scopeNote: 'A',
  });
  store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'TraceDesk',
    sourceNs: 'ci',
    runId: 'run-44',
    batchId: 'b1',
    contentSha256: sha256Hex('variant-B'),
    loadedArtifacts: [],
    verdict: 'pass',
    method: 'direct_run',
    forwardedBy: ['b'],
    worktreeReusePermitted: false,
    scopeNote: 'B',
  });
  // Missing runId -> pending!
  store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'TraceDesk',
    sourceNs: 'ci',
    runId: null,
    batchId: null,
    contentSha256: sha256Hex('orphan-run'),
    loadedArtifacts: [],
    verdict: 'pass',
    method: 'material_review',
    forwardedBy: ['x'],
    worktreeReusePermitted: false,
    scopeNote: 'missing id',
  });

  const agg = aggregateDeliveryRuns(store.listDeliveryRuns(ws.workspaceId));
  assert.equal(agg.uniqueRunCount, 2, 'run-42 (deduped) + run-43 = 2 valid unique runs; run-44 quarantined; null pending');
  assert.equal(agg.conflictCount, 1);
  assert.equal(agg.missingIdentityCount, 1);
  assert.equal(agg.unpermittedCrossTreeCount, 1);
  const run42 = agg.normalized.find((r) => r.runId === 'run-42');
  assert.equal(run42.importCount, 2);
  assert.deepEqual(run42.forwardedBy.sort(), ['Antigravity', 'Codex']);

  // 2. Remote verification receipts: offline -> matching -> stale!
  const snapNoRcpt = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapNoRcpt.overview.statusAxes.remoteVerification.status, 'not_checked_offline');

  store.saveWorktreeConfig(ws.workspaceId, {
    remoteReceipts: [
      {
        id: 'rc-1',
        source: 'git ls-remote origin refs/heads/main',
        remoteName: 'origin',
        targetRef: 'refs/heads/main',
        fullOid: fx.latestCommit,
        verifiedAt: '2026-12-20T12:00:00Z',
        note: 'verified',
      },
    ],
  });
  const snapMatchRcpt = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapMatchRcpt.overview.statusAxes.remoteVerification.status, 'verified_by_receipt');

  // Advance main so receipt becomes stale!
  writeFiles(fx.mainRoot, { 'client/src/extra.txt': 'ahead\n' });
  gitRun(fx.mainRoot, 'add', '-A');
  gitRun(fx.mainRoot, 'commit', '-m', 'advance main past receipt');
  const snapStaleRcpt = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapStaleRcpt.overview.statusAxes.remoteVerification.status, 'receipt_stale');

  // 3. Staged-then-edited file shows in BOTH stagedCount and unstagedCount!
  writeFiles(fx.mainRoot, { 'client/src/extra.txt': 'staged-v1\n' });
  gitRun(fx.mainRoot, 'add', 'client/src/extra.txt');
  writeFiles(fx.mainRoot, { 'client/src/extra.txt': 'unstaged-v2\n' });
  const snapStagedEdit = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  const mainWc = snapStagedEdit.overview.worktrees[0].workingCopy;
  assert.equal(mainWc.clean, false);
  assert.ok(mainWc.stagedCount >= 1);
  assert.ok(mainWc.unstagedCount >= 1);

  // 4. Security: Reject arbitrary Git rev expressions, symlinks, hardlinks, traversal!
  assert.equal(isSafeGitRefInput('HEAD~1'), false);
  assert.equal(isSafeGitRefInput('main..HEAD'), false);
  assert.equal(isSafeGitRefInput('@{0}'), false);
  assert.equal(isSafeGitRefInput('--exec=calc'), false);
  assert.equal(isSafeGitRefInput('refs/heads/main'), true);

  writeFileSync(join(outside, 'secret.bin'), 'TOP_SECRET');
  const hlPath = join(fx.implRoot, 'hardlink.bin');
  linkSync(join(outside, 'secret.bin'), hlPath);
  const hlRes = hashAuthorizedDeliveryFile(fx.implRoot, fx.implRoot, 'hardlink.bin');
  assert.equal(hlRes.ok, false);
  assert.equal(hlRes.code, 'hardlink_rejected');

  const juncDir = join(fx.implRoot, 'junc-dir');
  symlinkSync(outside, juncDir, 'junction');
  const juncRes = hashAuthorizedDeliveryFile(fx.implRoot, fx.implRoot, 'junc-dir/secret.bin');
  assert.equal(juncRes.ok, false);
  assert.equal(juncRes.code, 'symlink_or_junction_rejected');

  const travRes = hashAuthorizedDeliveryFile(fx.implRoot, fx.implRoot, '../secret.bin');
  assert.equal(travRes.ok, false);
  assert.equal(travRes.code, 'path_traversal_rejected');
});

test('P2B-08 · Scenario E4：Schema v2 数据库升级与备份兼容、不放宽旧许可、单树撤权与整项撤权字节零残留、恢复后重授权', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p2b-mig-'));
  const dbPath = join(dataDir, 'tracedesk.sqlite');
  const backupDir = join(dataDir, 'backups');
  const fx = createScenarioBFixture({ olderBehindCount: 3 });
  t.after(() => {
    fx.dispose();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  });

  // 1. Seed a genuine Schema v2 SQLite database & v2 backup manifest (simulating P2.1-A c3r3)!
  const initStore = new TraceDeskStore(dbPath);
  const prev = previewProjectScope(fx.mainRoot);
  const ws = initStore.authorizeProjectWorkspace({
    rootPath: fx.mainRoot,
    label: 'V2 Legacy Project',
    sourceClass: 'real_project',
    profile: 'tracedesk',
    allowedPaths: prev.proposedAllowedPaths,
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  const initRec = new WorkspaceReconciler(initStore, { notificationsEnabled: false });
  initRec.reconcileNow(ws.workspaceId, 'start');
  initRec.closeAll();
  initStore.close();

  // Downgrade DB metadata & drop v3 tables to simulate an exact schema v2 database & v2 backup!
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    DROP TABLE IF EXISTS project_worktree_configs;
    DROP TABLE IF EXISTS project_worktree_snapshots;
    DROP TABLE IF EXISTS project_tasks;
    DROP TABLE IF EXISTS project_task_bindings;
    DROP TABLE IF EXISTS project_candidates;
    DROP TABLE IF EXISTS project_delivery_runs;
    UPDATE meta SET value = '2' WHERE key = 'schema_version';
    UPDATE meta SET value = 'p2.1a-eval-v3' WHERE key = 'project_evaluator_version';
    UPDATE project_snapshots SET evaluator_version = 'p2.1a-eval-v3' WHERE workspace_id = '${ws.workspaceId}';
  `);
  rawDb.close();

  // Create a v2 backup copy + manifest
  mkdirSync(backupDir, { recursive: true });
  const v2BackupPath = join(backupDir, 'v2-legacy-backup.sqlite');
  const v2ManifestPath = join(backupDir, 'v2-legacy-backup.manifest.json');
  writeFileSync(v2BackupPath, readFileSync(dbPath));
  writeFileSync(
    v2ManifestPath,
    JSON.stringify({
      schemaVersion: 2,
      evaluatorVersion: 'p1-eval-v1',
      appVersion: '0.2.0-p2.1a',
      electronVersion: '45.8.2',
      nodeVersion: process.versions.node,
      sqliteVersion: '3.54.1',
      journalMode: 'delete',
      createdAt: '2026-12-20T08:00:00Z',
      verifiedAt: '2026-12-20T08:00:00Z',
      backupFile: 'v2-legacy-backup.sqlite',
      dbSha256: sha256Hex(readFileSync(v2BackupPath)),
      workspaceCount: 1,
      reviewCount: 0,
      decisionCount: 0,
      historicalDisputeCount: 0,
      projectSnapshotCount: 1,
      projectConfirmationCount: 0,
      integrityCheck: 'ok',
    }),
  );

  // Verify v2 backup is accepted by v3 verifier!
  const v2Verify = TraceDeskStore.verifyBackupArtifact(v2BackupPath, v2ManifestPath);
  assert.equal(v2Verify.ok, true, 'Schema v3 must stay backward compatible with Schema v2 backups');

  // 2. Open v2 DB in v3 store (and reopen twice to test idempotent repeated migration!)
  let store = new TraceDeskStore(dbPath);
  assert.equal(store.getWorkspace(ws.workspaceId).label, 'V2 Legacy Project');
  // Old allowGit=true MUST NOT loosen into allowWorktreeRegistry / allowWorktreeHistory / allowDeliveryFiles!
  const migratedCfg = store.getWorktreeConfig(ws.workspaceId);
  assert.equal(migratedCfg.allowWorktreeRegistry, false);
  assert.equal(migratedCfg.allowWorktreeHistory, false);
  assert.equal(migratedCfg.allowDeliveryFiles, false);
  assert.equal(migratedCfg.authorizedWorktrees.length, 0);

  // Evaluator upgrade p2.1a-eval-v3 -> p2.1b-eval-v1 appends corrected snapshot without tampering old snapshot!
  let rec = new WorkspaceReconciler(store, { notificationsEnabled: false });
  rec.reconcileNow(ws.workspaceId, 'start');
  const snapsAfterUpgrade = store.listProjectSnapshots(ws.workspaceId);
  assert.equal(snapsAfterUpgrade.length, 2);
  assert.equal(snapsAfterUpgrade[0].evaluatorVersion, 'p2.1a-eval-v3');
  assert.equal(snapsAfterUpgrade[1].evaluatorVersion, PROJECT_EVALUATOR_VERSION);
  // Repeated reconcile is idempotent (no 3rd snapshot!)
  rec.reconcileNow(ws.workspaceId, 'manual');
  assert.equal(store.listProjectSnapshots(ws.workspaceId).length, 2);

  // Reopen DB (idempotent migration)
  rec.closeAll();
  store.close();
  store = new TraceDeskStore(dbPath);
  rec = new WorkspaceReconciler(store, { notificationsEnabled: false });

  // 3. Add TWO sibling worktrees (sibRevoked with secret alias + sibSurviving for disarm-on-restore check) -> backup!
  const secretAlias = 'SECRET_SIBLING_TOKEN_98765';
  const dirs = resolveSafeGitDirs(fx.mainRoot);
  const extraSibDir = mkdtempSync(join(tmpdir(), 'td-p2b-surviving-sib-'));
  t.after(() => rmSync(extraSibDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  writeFiles(extraSibDir, { 'note.txt': 'surviving sibling' });

  store.saveWorktreeConfig(ws.workspaceId, {
    allowWorktreeRegistry: true,
    allowWorktreeHistory: true,
    allowDeliveryFiles: true,
    deliveryManifestPaths: [fx.manifestPath],
  });
  const sib = store.addAuthorizedWorktree(ws.workspaceId, {
    rootPath: fx.implRoot,
    alias: secretAlias,
    allowDeliveryFiles: true,
    primaryRepoInstanceId: dirs.repoInstanceId,
  });
  const sibSurviving = store.addAuthorizedWorktree(ws.workspaceId, {
    rootPath: extraSibDir,
    alias: 'Surviving-Sibling',
    allowDeliveryFiles: true,
    primaryRepoInstanceId: dirs.repoInstanceId,
  });
  store.saveTaskBinding(ws.workspaceId, {
    action: 'bind_commit_only',
    worktreeKey: sib.added.worktreeKey,
    commitOid: fx.latestCommit,
    note: 'SECRET_BINDING_NOTE_43210',
  });
  rec.reconcileWorktreeNow(ws.workspaceId, 'manual');

  // Create v3 backup BEFORE revocation (contains BOTH sib and sibSurviving)
  const v3Bk = store.createAndVerifyBackup(backupDir, '0.3.0-p2.1b');
  assert.equal(v3Bk.manifest.schemaVersion, SCHEMA_VERSION);
  assert.equal(store.getBackupStatus().verified, true);

  // Disable history -> cached commit history immediately scrubbed!
  store.saveWorktreeConfig(ws.workspaceId, { allowWorktreeHistory: false });
  assert.equal(store.getLatestWorktreeSnapshot(ws.workspaceId).overview.history.commits.length, 0);

  // Revoke ONLY `sib` -> primary & sibSurviving stay alive, pre-revocation backup invalidated, ZERO bytes of secretAlias/note/path remain!
  store.revokeAuthorizedWorktree(ws.workspaceId, sib.added.worktreeKey);
  assert.equal(store.getBackupStatus().verified, false, 'Single-sibling revocation must invalidate pre-revocation backup');
  rec.closeAll();
  store.close();

  const rawBytesAfterSibRevoke = readFileSync(dbPath);
  assert.equal(rawBytesAfterSibRevoke.includes(Buffer.from(secretAlias)), false, 'Revoked sibling alias must be scrubbed from SQLite');
  assert.equal(rawBytesAfterSibRevoke.includes(Buffer.from('SECRET_BINDING_NOTE_43210')), false, 'Revoked sibling binding note must be scrubbed');
  assert.equal(rawBytesAfterSibRevoke.includes(Buffer.from(fx.implRoot)), false, 'Revoked sibling path must be scrubbed');

  // 4A. Restore v3 backup -> revoked `sib` MUST NOT resurrect (durable revocations.json!), while `sibSurviving` MUST be disarmed!
  store = new TraceDeskStore(dbPath);
  const restV3 = store.restoreFromVerifiedBackup(v3Bk.backupPath, v3Bk.manifestPath);
  assert.equal(restV3.ok, true);
  assert.equal(store.getWorkspace(ws.workspaceId).reauthRequired, true);
  const restoredCfg = store.getWorktreeConfig(ws.workspaceId);
  assert.equal(
    restoredCfg.authorizedWorktrees.some((a) => a.worktreeKey === sib.added.worktreeKey),
    false,
    'Restoring pre-revocation backup MUST NEVER resurrect a revoked sibling worktree',
  );
  const restoredSurviving = restoredCfg.authorizedWorktrees.find(
    (a) => a.worktreeKey === sibSurviving.added.worktreeKey,
  );
  assert.ok(restoredSurviving, 'Non-revoked sibling must still exist after restore');
  assert.equal(restoredSurviving.reauthRequired, true);
  store.close();
  const rawAfterRestore = readFileSync(dbPath);
  assert.equal(rawAfterRestore.includes(Buffer.from(secretAlias)), false, 'Restored DB must not leak revoked sibling alias');
  assert.equal(rawAfterRestore.includes(Buffer.from(fx.implRoot)), false, 'Restored DB must not leak revoked sibling path');

  // 4B. Reauthorize primary ONLY -> surviving sibling MUST still stay reauthRequired until explicitly reauthorized!
  store = new TraceDeskStore(dbPath);
  store.reauthorizeWorkspace(ws.workspaceId, fx.mainRoot);
  assert.equal(store.getWorkspace(ws.workspaceId).reauthRequired, false);
  assert.equal(
    store.getWorktreeConfig(ws.workspaceId).authorizedWorktrees.find((a) => a.worktreeKey === sibSurviving.added.worktreeKey).reauthRequired,
    true,
  );

  // Explicitly reauthorize surviving sibling -> now readable again!
  store.reauthorizeSiblingWorktree(ws.workspaceId, sibSurviving.added.worktreeKey, extraSibDir, dirs.repoInstanceId);
  assert.equal(
    store.getWorktreeConfig(ws.workspaceId).authorizedWorktrees.find((a) => a.worktreeKey === sibSurviving.added.worktreeKey).reauthRequired,
    false,
  );

  // 5. Full workspace revocation -> ZERO bytes of primary/sibling paths remain, AND restoring v2 backup NEVER resurrects it!
  store.revokeWorkspace(ws.workspaceId, false);
  store.close();
  const rawBytesAfterFullRevoke = readFileSync(dbPath);
  assert.equal(rawBytesAfterFullRevoke.includes(Buffer.from(fx.mainRoot)), false);
  assert.equal(rawBytesAfterFullRevoke.includes(Buffer.from(fx.implRoot)), false);
  assert.equal(rawBytesAfterFullRevoke.includes(Buffer.from(extraSibDir)), false);

  store = new TraceDeskStore(dbPath);
  const restV2 = store.restoreFromVerifiedBackup(v2BackupPath, v2ManifestPath);
  assert.equal(restV2.ok, true);
  assert.equal(store.getWorkspace(ws.workspaceId).revoked, true, 'Restoring v2 backup must NEVER resurrect revoked workspace');
  store.close();
});

test('P2B-09 · 安全与正确性回归：伪造登记拦截、短别名撤权保真、备份刷新指纹、跨树许可与远端回执时区/远端名校验', (t) => {
  const { store, reconciler, backupDir } = makeStoreEnv(t);
  const fx = createScenarioBFixture(t);
  const outsideDir = mkdtempSync(join(tmpdir(), 'td-p2b-outside-'));
  const sibMainAliasDir = mkdtempSync(join(tmpdir(), 'td-p2b-sib-main-'));
  const sibShortAliasDir = mkdtempSync(join(tmpdir(), 'td-p2b-sib-a-'));
  t.after(() => {
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(sibMainAliasDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(sibShortAliasDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  writeFiles(outsideDir, { 'secret.key': 'PRIVATE_KEY' });
  writeFiles(sibMainAliasDir, { 'dummy.txt': 'x' });
  writeFiles(sibShortAliasDir, { 'dummy.txt': 'y' });

  const prev = previewProjectScope(fx.mainRoot);
  const ws = store.authorizeProjectWorkspace({
    rootPath: fx.mainRoot,
    label: 'Hardening-Check',
    sourceClass: 'synthetic_sample',
    profile: 'tracedesk',
    allowedPaths: prev.proposedAllowedPaths,
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  const primaryDirs = resolveSafeGitDirs(fx.mainRoot);

  // 1. Forged registry entry pointing to non-Git outsideDir MUST fail hard when registryConstraint is supplied!
  assert.throws(
    () =>
      store.addAuthorizedWorktree(ws.workspaceId, {
        rootPath: outsideDir,
        alias: '工作树 main',
        allowDeliveryFiles: true,
        primaryRepoInstanceId: primaryDirs.repoInstanceId,
        registryConstraint: {
          expectedRepoInstanceId: primaryDirs.repoInstanceId,
          isMainWorktree: false,
          expectedAdminId: 'forged-admin',
        },
      }),
    (err) => err?.code === 'registry_worktree_mismatch',
  );

  // 2. Short-alias ("main", "a") sibling revocation MUST NOT corrupt surviving primary snapshot protocol fields!
  const sibMain = store.addAuthorizedWorktree(ws.workspaceId, {
    rootPath: sibMainAliasDir,
    alias: 'main',
    primaryRepoInstanceId: primaryDirs.repoInstanceId,
  });
  const sibA = store.addAuthorizedWorktree(ws.workspaceId, {
    rootPath: sibShortAliasDir,
    alias: 'a',
    primaryRepoInstanceId: primaryDirs.repoInstanceId,
  });
  reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual');
  const headBefore = store.getLatestWorktreeSnapshot(ws.workspaceId).overview.worktrees.find(
    (w) => w.worktreeKey === 'primary',
  ).headOid;

  store.revokeAuthorizedWorktree(ws.workspaceId, sibMain.added.worktreeKey);
  store.revokeAuthorizedWorktree(ws.workspaceId, sibA.added.worktreeKey);
  const snapAfterShortRevoke = store.getLatestWorktreeSnapshot(ws.workspaceId);
  assert.equal(snapAfterShortRevoke.overview.mainlineRef, 'main');
  const primaryAfter = snapAfterShortRevoke.overview.worktrees.find((w) => w.worktreeKey === 'primary');
  assert.ok(primaryAfter);
  assert.equal(primaryAfter.authorizationState, 'authorized');
  assert.equal(primaryAfter.worktreeKey, 'primary');
  assert.equal(primaryAfter.headOid, headBefore);

  // 3. Backup verification changes worktree snapshot fingerprint and clears `backup:unverified`!
  reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual');
  const beforeBk = store.getLatestWorktreeSnapshot(ws.workspaceId);
  assert.ok(beforeBk.overview.gaps.some((g) => g.id === 'backup:unverified'));
  store.createAndVerifyBackup(backupDir, '0.3.0-p2.1b');
  const afterBkRes = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual');
  assert.equal(afterBkRes.added, true, 'Backup verification must update worktree snapshot fingerprint');
  assert.equal(afterBkRes.snapshot.overview.gaps.some((g) => g.id === 'backup:unverified'), false);

  // 4. Delivery run dedup preserves differing cross-tree permission & candidateId; aggregate & reverse lookup stay consistent!
  const sha = sha256Hex('pkg-bytes');
  const cand = store.freezeCandidate(ws.workspaceId, {
    roundLabel: 'round-1',
    candidateLabel: 'Cand-1',
    revisionLabel: 'rev 1',
    workingCopyScope: 'clean',
    artifacts: [{ id: 'a1', label: 'Pkg', role: 'binary', packageType: 'test_build', relativePath: 'pkg.bin', expectedSha256: sha }],
  });
  const rUnperm = store.recordDeliveryRun(ws.workspaceId, {
    projectNs: 'td',
    sourceNs: 'ci',
    runId: 'run-ct',
    batchId: 'b-1',
    contentSha256: sha256Hex('run-ct'),
    loadedArtifacts: [sha],
    verdict: 'pass',
    method: 'direct_run',
    forwardedBy: ['win-a'],
    worktreeReusePermitted: false,
    scopeNote: '在实施树复验运行',
  });
  const rPerm = store.recordDeliveryRun(ws.workspaceId, {
    candidateId: cand.candidateId,
    projectNs: 'td',
    sourceNs: 'ci',
    runId: 'run-ct',
    batchId: 'b-1',
    contentSha256: sha256Hex('run-ct'),
    loadedArtifacts: [sha],
    verdict: 'pass',
    method: 'direct_run',
    forwardedBy: ['win-b'],
    worktreeReusePermitted: true,
    scopeNote: '在实施树复验运行',
  });
  assert.equal(rUnperm.worktreeReusePermitted, false);
  assert.equal(rPerm.worktreeReusePermitted, true);
  assert.equal(rPerm.candidateId, cand.candidateId);
  const agg = aggregateDeliveryRuns([rUnperm, rPerm]);
  assert.equal(agg.unpermittedCrossTreeCount, 1);
  assert.equal(agg.normalized[0].worktreeReusePermitted, false);

  writeFiles(fx.mainRoot, { 'pkg.bin': 'pkg-bytes' });
  const revLook = reverseLookupDeliveryFile({
    worktree: {
      worktreeKey: 'primary',
      alias: 'Primary',
      rootPath: fx.mainRoot,
      realRootPath: fx.mainRoot,
      allowDeliveryFiles: true,
      authorizationState: 'authorized',
      headOid: headBefore,
    },
    relativePath: 'pkg.bin',
    allowDeliveryFilesGlobal: true,
    sources: [],
    candidates: [cand],
    runs: [{ ...rUnperm, candidateId: cand.candidateId }],
    remoteReceipts: [],
  });
  assert.equal(revLook.matches.length, 1);
  assert.match(revLook.matches[0].runsSummary, /缺跨树许可/);

  // 5. Remote verification sorts mixed timezones accurately & enforces expected remoteName!
  const oidOld = '1'.repeat(40);
  const oidNew = '2'.repeat(40);
  const tzEval = evaluateRemoteVerification(
    [
      {
        id: 'rc-utc',
        source: 'ls-remote',
        remoteName: 'origin',
        targetRef: 'refs/heads/main',
        fullOid: oidNew,
        verifiedAt: '2026-12-24T12:00:00Z', // 20:00 +08:00 (NEWER!)
        note: '',
      },
      {
        id: 'rc-plus8',
        source: 'ls-remote',
        remoteName: 'origin',
        targetRef: 'refs/heads/main',
        fullOid: oidOld,
        verifiedAt: '2026-12-24T18:00:00+08:00', // 10:00 Z (OLDER!)
        note: '',
      },
    ],
    'main',
    oidNew,
    { refName: 'origin/main', oid: oidNew },
  );
  assert.equal(tzEval.status, 'verified_by_receipt');
  assert.equal(tzEval.receiptId, 'rc-utc');

  const wrongRemote = evaluateRemoteVerification(
    [
      {
        id: 'rc-fork',
        source: 'ls-remote',
        remoteName: 'fork',
        targetRef: 'refs/heads/main',
        fullOid: oidNew,
        verifiedAt: '2026-12-24T12:00:00Z',
        note: '',
      },
    ],
    'main',
    oidNew,
    { refName: 'origin/main', oid: oidNew },
  );
  assert.equal(wrongRemote.status, 'not_checked_offline');
  assert.match(wrongRemote.detail, /fork/);

  // 6. Pure root-file-only project does NOT repeatedly re-attach watchedRootFiles on reconcileNow!
  const rootOnlyDir = mkdtempSync(join(tmpdir(), 'td-p2b-rootonly-'));
  t.after(() => rmSync(rootOnlyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  writeFiles(rootOnlyDir, { 'STATUS.md': '# Root Only\n\n## 状态\n进行中\n' });
  const liveRec = new WorkspaceReconciler(store, { notificationsEnabled: true, pollIntervalMs: 60_000 });
  t.after(() => liveRec.closeAll());
  const wsRootOnly = store.authorizeProjectWorkspace({
    rootPath: rootOnlyDir,
    label: 'Root-Only',
    sourceClass: 'synthetic_sample',
    profile: 'generic',
    allowedPaths: ['STATUS.md'],
    permissions: { allowRetainHistory: false, allowGit: false },
  });
  liveRec.startWorkspace(wsRootOnly.workspaceId);
  const firstListener = liveRec.slots.get(wsRootOnly.workspaceId).watchedRootFiles[0].listener;
  liveRec.reconcileNow(wsRootOnly.workspaceId, 'manual');
  assert.equal(
    liveRec.slots.get(wsRootOnly.workspaceId).watchedRootFiles[0].listener,
    firstListener,
    'Root-file-only reconciler must not thrash watchedRootFiles on every reconcileNow',
  );

  // 7. Regressions from Candidate #1 independent audit (H-1 large packed-refs, H-2 ambiguous short hash, M-2 double-read parity)
  const advRepo = mkdtempSync(join(tmpdir(), 'td-p2b-adv-c1r2-'));
  t.after(() => rmSync(advRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  gitRun(advRepo, 'init', '-b', 'main');
  gitRun(advRepo, 'config', 'user.email', 'adv@example.invalid');
  gitRun(advRepo, 'config', 'user.name', 'Adv Test');
  writeFiles(advRepo, {
    'docs/CURRENT_HANDOFF.md': '# TraceDesk 当前交接｜P2.1-B 开发中\n\n## 当前状态\n- 开发中\n',
    'docs/m.json': JSON.stringify({
      schemaVersion: 1,
      kind: 'tracedesk-delivery-manifest',
      taskId: 'P2.1-B',
      round: 'r1',
      candidate: 'C1',
      artifacts: [],
    }),
  });
  gitRun(advRepo, 'add', '.');
  gitRun(advRepo, 'commit', '-m', 'init');
  const initOid = gitRun(advRepo, 'rev-parse', 'HEAD').trim();
  const advDirs = resolveSafeGitDirs(advRepo);
  assert.equal(advDirs.isGitRepo, true);

  // 7a. H-1: >128 KiB packed-refs (sorted, >140 KiB) MUST still resolve main & HEAD!
  const packedLines = [
    '# pack-refs with: peeled fully-peeled sorted',
    `${initOid} refs/heads/main`,
  ];
  for (let i = 0; i < 2200; i++) {
    packedLines.push(`${initOid} refs/tags/bulk-tag-${String(i).padStart(5, '0')}`);
  }
  writeFileSync(join(advRepo, '.git', 'packed-refs'), `${packedLines.join('\n')}\n`);
  unlinkSync(join(advRepo, '.git', 'refs', 'heads', 'main'));
  assert.ok(readFileSync(join(advRepo, '.git', 'packed-refs')).length > 140 * 1024);
  const resMainPacked = resolveCommitOidInRepo(advRepo, advDirs.overrideArgs, 'main');
  assert.equal(resMainPacked.ok, true);
  if (resMainPacked.ok) assert.equal(resMainPacked.oid, initOid);
  const resHeadPacked = resolveCommitOidInRepo(advRepo, advDirs.overrideArgs, 'HEAD');
  assert.equal(resHeadPacked.ok, true);
  if (resHeadPacked.ok) assert.equal(resHeadPacked.oid, initOid);

  // 7b. H-2: Two distinct commits sharing a 7-char prefix MUST return `ambiguous_short_hash` (not `not_found`)!
  const treeOid = gitRun(advRepo, 'rev-parse', 'HEAD^{tree}').trim();
  let prefix = '';
  const seen = new Map();
  for (let nonce = 0; nonce < 120000; nonce++) {
    const rawCommit = `tree ${treeOid}\nauthor A <a@b> 1700000000 +0000\ncommitter A <a@b> 1700000000 +0000\n\ncollide ${nonce}\n`;
    const bodyBuf = Buffer.from(rawCommit, 'utf8');
    const fullOid = createHash('sha1')
      .update(`commit ${bodyBuf.length}\0`)
      .update(bodyBuf)
      .digest('hex');
    const p7 = fullOid.slice(0, 7);
    if (seen.has(p7)) {
      execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: advRepo, input: seen.get(p7), windowsHide: true });
      execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: advRepo, input: rawCommit, windowsHide: true });
      prefix = p7;
      break;
    }
    seen.set(p7, rawCommit);
  }
  assert.equal(prefix.length, 7, 'Must synthesize a 7-char colliding commit pair');
  const ambRes = resolveCommitOidInRepo(advRepo, advDirs.overrideArgs, prefix);
  assert.equal(ambRes.ok, false);
  if (!ambRes.ok) assert.equal(ambRes.reason, 'ambiguous_short_hash');

  // 7c. M-2: Empty `mainlineRef: ''` and unnormalized `docs//m.json` MUST NOT cause false `inconsistent_cross_tree_read`!
  const wsAdv = store.authorizeProjectWorkspace({
    rootPath: advRepo,
    label: 'Adv-M2',
    sourceClass: 'synthetic_sample',
    profile: 'tracedesk',
    allowedPaths: ['docs/CURRENT_HANDOFF.md'],
    permissions: { allowRetainHistory: false, allowGit: true },
  });
  const baseCfg = store.getWorktreeConfig(wsAdv.workspaceId);
  const dblEmptyMain = evaluateProjectWorktreeDoubleCheck({
    workspace: wsAdv,
    config: { ...baseCfg, mainlineRef: '', allowDeliveryFiles: true, deliveryManifestPaths: ['docs//m.json'] },
    latestProjectSnapshot: null,
    tasks: [],
    bindings: [],
    candidates: [],
    runs: [],
    backupStatus: store.getBackupStatus(),
  });
  assert.equal(dblEmptyMain.ok, true, `Expected double-check to pass cleanly, got: ${dblEmptyMain.ok ? '' : dblEmptyMain.reason}`);
});
