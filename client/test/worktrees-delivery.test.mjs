import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  hashAuthorizedDeliveryFile,
  loadDeliverySourcesFromWorktree,
  reverseLookupDeliveryFile,
} from '../dist/core/delivery-verify.js';
import { evaluateProjectBatch } from '../dist/core/project-adapters.js';
import { previewProjectScope, readProjectScopeDoubleCheck } from '../dist/core/project-scope.js';
import { WorkspaceReconciler } from '../dist/core/reconciler.js';
import { TraceDeskStore } from '../dist/core/store.js';
import { PROJECT_EVALUATOR_VERSION, SCHEMA_VERSION, WORKTREE_EVALUATOR_VERSION } from '../dist/core/types.js';
import { evaluateProjectWorktreeDoubleCheck } from '../dist/core/worktree-domain.js';
import {
  compareCommitsInRepo,
  detectProjectWorkflowMode,
  isSafeGitRefInput,
  previewWorktreeRegistry,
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
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(tmp.base)) reads.push(file);
    return read(file, ...args);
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
      UPDATE project_snapshots SET evaluator_version = 'p2.1b-eval-v1',
        overview_json = json_set(overview_json, '$.stage.summary', '旧判断');
      UPDATE project_worktree_snapshots SET evaluator_version = 'p2.1b-wt-v2',
        overview_json = json_set(overview_json, '$.primarySummary.recommendedVerifyPackage.label', '旧推荐');
    `);
  } finally {
    db.close();
  }
  reconciler.reconcileNow(workspaceId, 'manual');
  reconciler.reconcileNow(workspaceId, 'manual');
  const project = store.listProjectSnapshots(workspaceId);
  const trees = store.listWorktreeSnapshots(workspaceId);
  assert.deepEqual(project.map((s) => s.evaluatorVersion), ['p2.1b-eval-v1', PROJECT_EVALUATOR_VERSION]);
  assert.deepEqual(trees.map((s) => s.evaluatorVersion), ['p2.1b-wt-v2', WORKTREE_EVALUATOR_VERSION]);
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

  // Resolve conflict by undoing conflicting binding + formal handoff (stop Codex -> hand off to Antigravity on implKey, keeping same task!)
  store.undoTaskBinding(ws.workspaceId, badBind.id);
  store.handoffTaskWriter(ws.workspaceId, {
    taskId: t1.taskId,
    stopCurrentWriter: true,
  });
  const snapStopped = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
  assert.equal(snapStopped.overview.primarySummary.formalWriterConflict, null);
  assert.match(snapStopped.overview.primarySummary.formalWriterLabel, /已停写/);

  store.handoffTaskWriter(ws.workspaceId, {
    taskId: t1.taskId,
    newWriterWorktreeKey: implKey,
    newWriterTool: 'Antigravity',
  });
  const snapHandedOff = reconciler.reconcileWorktreeNow(ws.workspaceId, 'manual').snapshot;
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

  // 3. Add sibling worktree with secret alias + enable history -> backup -> revoke sibling -> verify ZERO bytes of sibling in SQLite!
  const secretAlias = 'SECRET_SIBLING_TOKEN_98765';
  const dirs = resolveSafeGitDirs(fx.mainRoot);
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
  store.saveTaskBinding(ws.workspaceId, {
    action: 'bind_commit_only',
    worktreeKey: sib.added.worktreeKey,
    commitOid: fx.latestCommit,
    note: 'SECRET_BINDING_NOTE_43210',
  });
  rec.reconcileWorktreeNow(ws.workspaceId, 'manual');

  // Create v3 backup BEFORE revocation
  const v3Bk = store.createAndVerifyBackup(backupDir, '0.3.0-p2.1b');
  assert.equal(v3Bk.manifest.schemaVersion, SCHEMA_VERSION);

  // Disable history -> cached commit history immediately scrubbed!
  store.saveWorktreeConfig(ws.workspaceId, { allowWorktreeHistory: false });
  assert.equal(store.getLatestWorktreeSnapshot(ws.workspaceId).overview.history.commits.length, 0);

  // Revoke ONLY the sibling worktree -> primary stays alive, ZERO bytes of secretAlias or secret note remain in SQLite!
  store.revokeAuthorizedWorktree(ws.workspaceId, sib.added.worktreeKey);
  rec.closeAll();
  store.close();

  const rawBytesAfterSibRevoke = readFileSync(dbPath);
  assert.equal(rawBytesAfterSibRevoke.includes(Buffer.from(secretAlias)), false, 'Revoked sibling alias must be scrubbed from SQLite');
  assert.equal(rawBytesAfterSibRevoke.includes(Buffer.from('SECRET_BINDING_NOTE_43210')), false, 'Revoked sibling binding note must be scrubbed');
  assert.equal(rawBytesAfterSibRevoke.includes(Buffer.from(fx.implRoot)), false, 'Revoked sibling path must be scrubbed');

  // 4. Restore v3 backup -> workspace AND its sibling tree MUST both be disarmed (reauthRequired = true)!
  store = new TraceDeskStore(dbPath);
  const restV3 = store.restoreFromVerifiedBackup(v3Bk.backupPath, v3Bk.manifestPath);
  assert.equal(restV3.ok, true);
  assert.equal(store.getWorkspace(ws.workspaceId).reauthRequired, true);
  const restoredCfg = store.getWorktreeConfig(ws.workspaceId);
  assert.equal(restoredCfg.authorizedWorktrees[0].reauthRequired, true);

  // Reauthorize primary ONLY -> sibling MUST still stay reauthRequired until explicitly reauthorized!
  store.reauthorizeWorkspace(ws.workspaceId, fx.mainRoot);
  assert.equal(store.getWorkspace(ws.workspaceId).reauthRequired, false);
  assert.equal(store.getWorktreeConfig(ws.workspaceId).authorizedWorktrees[0].reauthRequired, true);

  // Explicitly reauthorize sibling -> now readable again!
  store.reauthorizeSiblingWorktree(ws.workspaceId, sib.added.worktreeKey, fx.implRoot, dirs.repoInstanceId);
  assert.equal(store.getWorktreeConfig(ws.workspaceId).authorizedWorktrees[0].reauthRequired, false);

  // 5. Full workspace revocation -> ZERO bytes of primary/sibling paths remain, AND restoring v2 backup NEVER resurrects it!
  store.revokeWorkspace(ws.workspaceId, false);
  store.close();
  const rawBytesAfterFullRevoke = readFileSync(dbPath);
  assert.equal(rawBytesAfterFullRevoke.includes(Buffer.from(fx.mainRoot)), false);
  assert.equal(rawBytesAfterFullRevoke.includes(Buffer.from(fx.implRoot)), false);

  store = new TraceDeskStore(dbPath);
  const restV2 = store.restoreFromVerifiedBackup(v2BackupPath, v2ManifestPath);
  assert.equal(restV2.ok, true);
  assert.equal(store.getWorkspace(ws.workspaceId).revoked, true, 'Restoring v2 backup must NEVER resurrect revoked workspace');
  store.close();
});
