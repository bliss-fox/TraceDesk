import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  buildSyntheticGenesisFiles,
  buildSyntheticReplayDeltaFiles,
  commitGitFixture,
  createTempDir,
  EXPECTED_SCENARIOS,
  initGitFixture,
  PINNED_REFS,
  writeFixtureFiles,
} from './p2-expectations.mjs';
import { diffProjectSnapshots, evaluateProjectBatch } from '../dist/core/project-adapters.js';
import { previewProjectScope, readProjectScopeDoubleCheck } from '../dist/core/project-scope.js';
import { WorkspaceReconciler } from '../dist/core/reconciler.js';
import { sha256 } from '../dist/core/scope.js';
import { TraceDeskStore } from '../dist/core/store.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '..', '..');

function makeProjectScope(preview, overrides = {}) {
  return {
    profile: overrides.profile ?? preview.detectedProfile,
    allowedPaths: overrides.allowedPaths ?? preview.proposedAllowedPaths,
    manualMappings: overrides.manualMappings ?? [],
    permissions: {
      allowRead: true,
      allowRetainHistory: overrides.allowRetainHistory ?? true,
      allowGit: overrides.allowGit ?? true,
      allowNetwork: false,
      allowOutbound: false,
    },
    directoryHint: preview.directoryHint,
  };
}

test('P2A-01 · Genesis 正常切换（M2.6 待独立验收 → M3 四项待验），隔离旧工作台 M3 与四类版本身份', () => {
  const fx = createTempDir('td-p2-gen-');
  try {
    // 1. M2.6 pending state (mirrors 2cbd2aa)
    writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('m26_pending'));
    const c1 = initGitFixture(fx.root, 'm2.6 pending');
    const prev1 = previewProjectScope(fx.root);
    assert.equal(prev1.detectedProfile, 'genesis');
    const r1 = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev1));
    assert.equal(r1.ok, true);
    const ov1 = evaluateProjectBatch(r1.batch, 'Genesis Synth', 'synthetic_sample');

    assert.equal(ov1.stage.stageId, EXPECTED_SCENARIOS.genesis_2cbd2aa.currentStageId);
    assert.equal(ov1.stage.status, EXPECTED_SCENARIOS.genesis_2cbd2aa.currentStageStatus);
    assert.equal(ov1.hasBlockingConflict, false);
    const m3Row1 = ov1.stage.stages.find((s) => s.stageId === 'M3');
    assert.equal(m3Row1?.status, 'not_started');
    assert.match(ov1.nextOwnerRole.display, /独立验收/);
    assert.equal(ov1.versionContext.localHead, c1);
    assert.equal(ov1.versionContext.worktreeDirty, false);
    assert.ok(ov1.versionContext.identities.some((i) => i.role === 'product_source' && i.value.startsWith('ae1338469133')));
    assert.ok(ov1.stopPoints.some((s) => s.text.includes('M3')));

    // 2. Transition to M3 open (mirrors 0ed6954, including legacy 0.2 workbench M3=通过 distraction!)
    writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('m3_open'));
    const c2 = commitGitFixture(fx.root, 'm2.6 signed and m3 open');
    const prev2 = previewProjectScope(fx.root);
    const r2 = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev2));
    assert.equal(r2.ok, true);
    const ov2 = evaluateProjectBatch(r2.batch, 'Genesis Synth', 'synthetic_sample');

    assert.equal(ov2.stage.stageId, 'M3');
    assert.equal(ov2.stage.status, 'in_progress');
    assert.equal(ov2.hasBlockingConflict, false);
    // Legacy workbench 0.2 M3=通过 must NOT turn M3 into passed!
    const m3Rows = ov2.stage.stages.filter((s) => s.stageId === 'M3');
    assert.equal(m3Rows.length, 1);
    assert.equal(m3Rows[0].status, 'in_progress');
    // M2.2-AI-S1 stays distinct from M3 and M2.2-AI
    assert.equal(ov2.stage.stages.find((s) => s.stageId === 'M2.2-AI-S1')?.status, 'passed');
    assert.equal(ov2.stage.stages.find((s) => s.stageId === 'M2.2-AI')?.status, 'deferred');
    // Four M3 items awaiting owner (NOT failed!)
    assert.equal(ov2.currentTasks.length, 4);
    for (const label of EXPECTED_SCENARIOS.genesis_0ed6954.m3PendingItems) {
      assert.ok(ov2.currentTasks.some((t) => t.title.includes(label) && t.status === 'awaiting_owner'));
    }
    assert.match(ov2.nextOwnerRole.display, /创作者本人/);
    // Four separated version identities
    for (const role of EXPECTED_SCENARIOS.genesis_0ed6954.mustSeparateFourIdentities) {
      assert.ok(ov2.versionContext.identities.some((i) => i.role === role), `missing separated identity ${role}`);
    }
    assert.equal(ov2.versionContext.localHead, c2);
    // Statement consistency check verified
    assert.ok(ov2.localObservations.some((o) => o.status === 'verified' && o.title.includes('M2.6.md')));
    // D12/D14 exception preserved
    assert.ok(ov2.gaps.some((g) => g.kind === 'scope_limitation' && g.reason.includes('D12')));
  } finally {
    fx.dispose();
  }
});

test('P2A-02 · Genesis 异常对照：签署缺件、40位错号、缺必备行、交接超前、链接不扩权与格式漂移', () => {
  // (a) Missing signoff file
  {
    const fx = createTempDir('td-p2-miss-');
    try {
      writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('signoff_missing'));
      const prev = previewProjectScope(fx.root);
      const scope = makeProjectScope(prev, {
        allowedPaths: [...new Set([...prev.proposedAllowedPaths, 'docs/reviews/M2.6.md'])],
        allowGit: false,
      });
      const r = readProjectScopeDoubleCheck(fx.root, fx.root, scope);
      assert.equal(r.ok, true);
      const ov = evaluateProjectBatch(r.batch, 'Genesis Missing Signoff', 'synthetic_sample');
      assert.equal(ov.hasBlockingConflict, true);
      assert.equal(ov.stage.status, 'ambiguous');
      assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.title.includes('M2.6.md')));
    } finally {
      fx.dispose();
    }
  }

  // (b) Wrong 40-hex commit in review H1
  {
    const fx = createTempDir('td-p2-badhash-');
    try {
      writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('signoff_wrong_hash'));
      const prev = previewProjectScope(fx.root);
      const r = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: false }));
      assert.equal(r.ok, true);
      const ov = evaluateProjectBatch(r.batch, 'Genesis Bad Hash', 'synthetic_sample');
      assert.equal(ov.hasBlockingConflict, true);
      assert.ok(ov.localObservations.some((o) => o.status === 'mismatch' && o.detail.includes('40 位受测提交号不一致')));
    } finally {
      fx.dispose();
    }
  }

  // (c) Missing 保护 row in M2.6.md
  {
    const fx = createTempDir('td-p2-badrow-');
    try {
      writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('signoff_missing_row'));
      const prev = previewProjectScope(fx.root);
      const r = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: false }));
      assert.equal(r.ok, true);
      const ov = evaluateProjectBatch(r.batch, 'Genesis Missing Row', 'synthetic_sample');
      assert.equal(ov.hasBlockingConflict, true);
      assert.ok(ov.localObservations.some((o) => o.status === 'mismatch' && o.detail.includes('保护')));
    } finally {
      fx.dispose();
    }
  }

  // (d) Handoff ahead of release table (CURRENT_HANDOFF claims M3 entered while release table says M2.6 待独立验收 & M3 未启动)
  {
    const fx = createTempDir('td-p2-ahead-');
    try {
      writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('handoff_ahead'));
      const prev = previewProjectScope(fx.root);
      const r = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: false }));
      assert.equal(r.ok, true);
      const ov = evaluateProjectBatch(r.batch, 'Genesis Handoff Ahead', 'synthetic_sample');
      assert.equal(ov.hasBlockingConflict, true);
      assert.equal(ov.stage.stageId, 'M2.6'); // Keeps authoritative table stage, refuses promotion to M3!
      assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.title.includes('交接文档超前')));
      // Other confirmed fields (like M2.2 D12/D14 exceptions & stopPoints) are NOT wiped out!
      assert.ok(ov.gaps.some((g) => g.kind === 'scope_limitation' && g.reason.includes('D12')));
      assert.ok(ov.stopPoints.length > 0);
    } finally {
      fx.dispose();
    }
  }

  // (e) Unapproved review link is NOT auto-read (document links treated strictly as data!)
  {
    const fx = createTempDir('td-p2-unapproved-');
    try {
      writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('m3_open'));
      const prev = previewProjectScope(fx.root);
      const scopeWithoutReview = makeProjectScope(prev, {
        allowedPaths: ['docs/ARCHITECTURE.md', 'docs/CURRENT_HANDOFF.md'],
        allowGit: false,
      });
      const r = readProjectScopeDoubleCheck(fx.root, fx.root, scopeWithoutReview);
      assert.equal(r.ok, true);
      assert.equal(r.batch.files.some((f) => f.meta.relativePath === 'docs/reviews/M2.6.md'), false);
      const ov = evaluateProjectBatch(r.batch, 'Genesis Unapproved Link', 'synthetic_sample');
      assert.ok(ov.gaps.some((g) => g.kind === 'missing_material' && g.title.includes('不在已批准读取清单中')));
    } finally {
      fx.dispose();
    }
  }

  // (f) Format drift (missing 4-column table, contains PASS & high stage numbers -> MUST NOT guess progress!)
  {
    const fx = createTempDir('td-p2-drift-');
    try {
      writeFixtureFiles(fx.root, {
        'docs/ARCHITECTURE.md': '# Genesis\n\nPASS M99 2026-12-20 全部完成\n',
        'docs/CURRENT_HANDOFF.md': '# Genesis 当前交接\n\nPASS\n',
      });
      const scope = {
        profile: 'genesis',
        allowedPaths: ['docs/ARCHITECTURE.md', 'docs/CURRENT_HANDOFF.md'],
        manualMappings: [],
        permissions: { allowRead: true, allowRetainHistory: true, allowGit: false, allowNetwork: false, allowOutbound: false },
        directoryHint: 'drift',
      };
      const r = readProjectScopeDoubleCheck(fx.root, fx.root, scope);
      assert.equal(r.ok, true);
      const ov = evaluateProjectBatch(r.batch, 'Genesis Drift', 'synthetic_sample');
      assert.equal(ov.stage.status, 'ambiguous');
      assert.equal(ov.hasBlockingConflict, true);
      assert.ok(ov.gaps.some((g) => g.kind === 'unsupported_structure'));
    } finally {
      fx.dispose();
    }
  }
});

test('P2A-03 · ReplayDelta 仅建议未开工、不猜责任人、旧样本 PASS 不记本机亲跑、未授 Git 不宣称树一致', () => {
  const fx = createTempDir('td-p2-rd-');
  try {
    writeFixtureFiles(fx.root, buildSyntheticReplayDeltaFiles());
    const prev = previewProjectScope(fx.root);
    assert.equal(prev.detectedProfile, 'replaydelta');

    // Without Git authorization: tree hash must NOT be claimed verified!
    const rNoGit = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: false }));
    assert.equal(rNoGit.ok, true);
    const ov = evaluateProjectBatch(rNoGit.batch, 'ReplayDelta Synth', 'synthetic_sample');

    assert.equal(ov.currentTasks.length, 0);
    assert.equal(ov.nextOwnerRole.value, null);
    assert.match(ov.nextOwnerRole.display, /未指定/);
    assert.equal(ov.nextSteps.length, 1);
    assert.equal(ov.nextSteps[0].kind, 'optional_suggestion');
    assert.equal(ov.nextSteps[0].status, 'suggested');
    for (const kw of EXPECTED_SCENARIOS.replaydelta_27c730e.requiredThreeContrasts) {
      assert.ok(ov.nextSteps[0].minimumAction.includes(kw), `missing contrast keyword: ${kw}`);
    }
    // All 4 warehouse sample outputs are strictly sample_only (NOT local run!)
    const samples = ov.localObservations.filter((o) => o.status === 'sample_only');
    assert.equal(samples.length, 4);
    assert.ok(samples.every((s) => /不记作本机亲跑|非本机亲跑/.test(s.detail)));
    // Tree check unavailable without Git auth
    assert.ok(ov.localObservations.some((o) => o.status === 'unavailable' && o.title.includes('未授权 Git')));
    // Version identities separated
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'last_dir_change' && i.value.startsWith('9a917c8')));
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value.startsWith('d50fee6')));
  } finally {
    fx.dispose();
  }
});

test('P2A-04 · TraceDesk 自身对照：f340507（待负责人裁决）与 35ba83a（P1 限定接受归档）严格区分，不从 P2 规划推断已开工', () => {
  const fxA = createTempDir('td-p2-self-a-');
  const fxB = createTempDir('td-p2-self-b-');
  try {
    for (const [commit, fx] of [
      [PINNED_REFS.tracedesk.awaitingOwner, fxA],
      [PINNED_REFS.tracedesk.p1Archived, fxB],
    ]) {
      const handoff = execFileSync('git', ['show', `${commit}:docs/CURRENT_HANDOFF.md`], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      const mem = execFileSync('git', ['show', `${commit}:docs/PROJECT_MEMORY.md`], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      writeFixtureFiles(fx.root, {
        'docs/CURRENT_HANDOFF.md': handoff,
        'docs/PROJECT_MEMORY.md': mem,
      });
    }

    const prevA = previewProjectScope(fxA.root);
    assert.equal(prevA.detectedProfile, 'tracedesk');
    const rA = readProjectScopeDoubleCheck(fxA.root, fxA.root, makeProjectScope(prevA, { allowGit: false }));
    assert.equal(rA.ok, true);
    const ovA = evaluateProjectBatch(rA.batch, 'TraceDesk f340507', 'real_project');
    assert.equal(ovA.stage.status, 'awaiting_owner');
    assert.equal(ovA.currentTasks.length, 0);
    assert.match(ovA.nextOwnerRole.display, /负责人/);
    assert.ok(ovA.gaps.some((g) => g.reason.includes('候选 #2')));

    const prevB = previewProjectScope(fxB.root);
    assert.equal(prevB.detectedProfile, 'tracedesk');
    const rB = readProjectScopeDoubleCheck(fxB.root, fxB.root, makeProjectScope(prevB, { allowGit: false }));
    assert.equal(rB.ok, true);
    const ovB = evaluateProjectBatch(rB.batch, 'TraceDesk 35ba83a', 'real_project');
    assert.equal(ovB.stage.status, 'limited_scope');
    assert.equal(ovB.currentTasks.length, 0);
    assert.match(ovB.noActiveTaskReason ?? '', /不得从 P2 规划推断已开工/);
    assert.ok(ovB.stage.stages.some((s) => s.stageId === 'P2' && s.status === 'not_started'));
    assert.ok(ovB.gaps.some((g) => g.reason.includes('候选 #2')));
    assert.notEqual(ovA.stage.status, ovB.stage.status);
  } finally {
    fxA.dispose();
    fxB.dispose();
  }
});

test('P2A-05 · 无 Git 未知普通仓库：缺材料报缺口（不套用 Genesis），支持手动选择文档与段落映射', () => {
  const fxEmpty = createTempDir('td-p2-empty-');
  const fxCustom = createTempDir('td-p2-generic-');
  try {
    // Empty repo -> explicit missing_material gap, never applies Genesis rules
    const prevEmpty = previewProjectScope(fxEmpty.root);
    assert.equal(prevEmpty.detectedProfile, 'generic');
    const rEmpty = readProjectScopeDoubleCheck(fxEmpty.root, fxEmpty.root, makeProjectScope(prevEmpty, { allowGit: false }));
    assert.equal(rEmpty.ok, true);
    const ovEmpty = evaluateProjectBatch(rEmpty.batch, 'Unknown Empty', 'real_project');
    assert.equal(ovEmpty.stage.status, 'unrecorded');
    assert.ok(ovEmpty.gaps.some((g) => g.kind === 'missing_material'));
    assert.equal(ovEmpty.versionContext.samplingMode, 'file_snapshot_only');

    // Non-git custom repo with manual section mappings
    writeFixtureFiles(fxCustom.root, {
      'STATUS.md': `# 内部工具 X

## 当前状态

阶段 B 待复验（已完成本地冒烟）。

## 当前任务

- 核对导出字段对齐
- 尚未启动的远期重构（应跳过）

## 下一步建议

- 建议先补齐边界单测

## 禁止事项

- 复验通过前不发版
`,
    });
    const prevCust = previewProjectScope(fxCustom.root);
    assert.equal(prevCust.detectedProfile, 'generic');
    const scope = makeProjectScope(prevCust, {
      profile: 'generic',
      allowedPaths: ['STATUS.md'],
      manualMappings: [
        { relativePath: 'STATUS.md', sectionHeading: '当前状态', role: 'status' },
        { relativePath: 'STATUS.md', sectionHeading: '当前任务', role: 'tasks' },
        { relativePath: 'STATUS.md', sectionHeading: '下一步建议', role: 'next_step' },
        { relativePath: 'STATUS.md', sectionHeading: '禁止事项', role: 'stop_points' },
      ],
      allowGit: false,
    });
    const rCust = readProjectScopeDoubleCheck(fxCustom.root, fxCustom.root, scope);
    assert.equal(rCust.ok, true);
    const ovCust = evaluateProjectBatch(rCust.batch, 'Tool X', 'real_project');
    assert.equal(ovCust.versionContext.samplingMode, 'file_snapshot_only');
    assert.equal(ovCust.stage.status, 'awaiting_verification');
    assert.equal(ovCust.currentTasks.length, 1); // Skipped 尚未启动 item!
    assert.equal(ovCust.nextSteps[0].kind, 'optional_suggestion');
    assert.equal(ovCust.stopPoints.length, 1);
    assert.match(ovCust.stopPoints[0].text, /不发版/);
  } finally {
    fxEmpty.dispose();
    fxCustom.dispose();
  }
});

test('P2A-06 · 历史依据不串版：当前文件改动后打开旧快照依据仍展示历史原件并醒目警示', () => {
  const fx = createTempDir('td-p2-verev-');
  const dbDir = createTempDir('td-p2-verev-db-');
  let store = null;
  let reconciler = null;
  try {
    writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('m26_pending'));
    store = new TraceDeskStore(join(dbDir.root, 'tracedesk.sqlite'));
    reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });

    const prev = previewProjectScope(fx.root);
    const ws = store.authorizeProjectWorkspace({
      rootPath: fx.root,
      label: 'Genesis Versioned Evidence',
      sourceClass: 'synthetic_sample',
      profile: 'genesis',
      allowedPaths: [...new Set([...prev.proposedAllowedPaths, 'docs/reviews/M2.6.md'])],
      permissions: { allowRetainHistory: true, allowGit: false },
    });
    const c1 = reconciler.reconcileNow(ws.workspaceId, 'start');
    assert.equal(c1.state, 'readable');
    assert.equal(c1.added, true);
    const snap1 = c1.lastProjectSnapshot;

    // Mutate live file to m3_open -> Snapshot #2
    writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('m3_open'));
    const c2 = reconciler.reconcileNow(ws.workspaceId, 'manual');
    assert.equal(c2.state, 'readable');
    assert.equal(c2.added, true);
    const snap2 = c2.lastProjectSnapshot;
    assert.notEqual(snap1.id, snap2.id);

    // Open Snapshot #1's docs/CURRENT_HANDOFF.md -> MUST return Snapshot #1's historical text + liveChangedWarning!
    const ev1 = store.getProjectSnapshotEvidence({
      workspaceId: ws.workspaceId,
      snapshotId: snap1.id,
      relativePath: 'docs/CURRENT_HANDOFF.md',
    });
    assert.equal(ev1.readable, true);
    assert.equal(ev1.liveMatchesSnapshot, false);
    assert.ok(ev1.liveChangedWarning?.includes('不以现文件冒充历史原件'));
    assert.match(ev1.contentPreview, /待独立复验/);
    assert.doesNotMatch(ev1.contentPreview, /本次移交仅整理产品方向/);

    // Contrast: when allowRetainHistory=false, create new Snapshot #3 without blob, then mutate live file ->
    // MUST refuse to present mutated live file as historical Snapshot #3 original!
    store.updateProjectScope(ws.workspaceId, { permissions: { allowRetainHistory: false } });
    writeFileSync(
      join(fx.root, 'docs/CURRENT_HANDOFF.md'),
      readFileSync(join(fx.root, 'docs/CURRENT_HANDOFF.md'), 'utf8') + '\n<!-- snap3 no-blob -->\n',
      'utf8',
    );
    const c3 = reconciler.reconcileNow(ws.workspaceId, 'manual');
    assert.equal(c3.state, 'readable');
    assert.equal(c3.added, true);
    const snap3 = c3.lastProjectSnapshot;
    writeFileSync(join(fx.root, 'docs/CURRENT_HANDOFF.md'), '# Genesis 当前交接｜已改写\n', 'utf8');
    const ev3 = store.getProjectSnapshotEvidence({
      workspaceId: ws.workspaceId,
      snapshotId: snap3.id,
      relativePath: 'docs/CURRENT_HANDOFF.md',
    });
    assert.equal(ev3.readable, false);
    assert.equal(ev3.reason, 'live_file_changed_historical_blob_unavailable');
    assert.ok(ev3.liveChangedWarning?.includes('拒绝将现文件冒充为历史原件'));

    const diff = diffProjectSnapshots(snap1, snap2);
    assert.equal(diff.stageChanged, true);
    assert.ok(diff.changedFiles.includes('docs/CURRENT_HANDOFF.md'));
  } finally {
    reconciler?.closeAll();
    store?.close();
    fx.dispose();
    dbDir.dispose();
  }
});

test('P2A-07 · 个人确认精准失效、不误扰无关变化、支持暂缓/更改/撤销且零写入目标项目', () => {
  const fx = createTempDir('td-p2-conf-');
  const dbDir = createTempDir('td-p2-conf-db-');
  try {
    writeFixtureFiles(fx.root, buildSyntheticReplayDeltaFiles());
    const origHandoffSha = sha256(readFileSync(join(fx.root, 'docs/CURRENT_HANDOFF.md')));
    const store = new TraceDeskStore(join(dbDir.root, 'tracedesk.sqlite'));
    const reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });

    const prev = previewProjectScope(fx.root);
    const ws = store.authorizeProjectWorkspace({
      rootPath: fx.root,
      label: 'ReplayDelta Confirm',
      sourceClass: 'synthetic_sample',
      profile: 'replaydelta',
      allowedPaths: prev.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });
    const r1 = reconciler.reconcileNow(ws.workspaceId, 'start');
    const snap1 = r1.lastProjectSnapshot;

    // Save two confirmations bound to different files
    const confHandoff = store.saveProjectConfirmation({
      workspaceId: ws.workspaceId,
      fieldKey: 'suggestion:replaydelta-four-order-report',
      targetLabel: '四笔订单差异报告建议',
      choice: 'adopt',
      note: '先手工演练三组对照',
      boundPaths: ['docs/CURRENT_HANDOFF.md'],
      boundSnapshotId: snap1.id,
    });
    const confReadme = store.saveProjectConfirmation({
      workspaceId: ws.workspaceId,
      fieldKey: 'personal_priority',
      targetLabel: '实验文档优先',
      choice: 'defer',
      note: '暂缓',
      boundPaths: ['experiments/README.md'],
      boundSnapshotId: snap1.id,
    });
    assert.equal(confHandoff.validity, 'valid');
    assert.equal(confReadme.validity, 'valid');

    // Target repo file MUST remain untouched!
    assert.equal(sha256(readFileSync(join(fx.root, 'docs/CURRENT_HANDOFF.md'))), origHandoffSha);

    // Unrelated file changes (README.md) -> NEITHER confirmation invalidated!
    writeFileSync(join(fx.root, 'README.md'), '# ReplayDelta\n\n仅更新背景介绍。\n', 'utf8');
    reconciler.reconcileNow(ws.workspaceId, 'manual');
    const afterUnrelated = store.listProjectConfirmations(ws.workspaceId);
    assert.equal(afterUnrelated.find((c) => c.id === confHandoff.id)?.validity, 'valid');
    assert.equal(afterUnrelated.find((c) => c.id === confReadme.id)?.validity, 'valid');

    // Bound file changes (docs/CURRENT_HANDOFF.md) -> ONLY confHandoff invalidated, confReadme stays valid!
    writeFileSync(
      join(fx.root, 'docs/CURRENT_HANDOFF.md'),
      readFileSync(join(fx.root, 'docs/CURRENT_HANDOFF.md'), 'utf8') + '\n补充说明。\n',
      'utf8',
    );
    const r3 = reconciler.reconcileNow(ws.workspaceId, 'manual');
    const afterBoundChange = store.listProjectConfirmations(ws.workspaceId);
    assert.equal(afterBoundChange.find((c) => c.id === confHandoff.id)?.validity, 'invalidated');
    assert.equal(afterBoundChange.find((c) => c.id === confReadme.id)?.validity, 'valid');

    // Supersede (change) & revoke confirmation
    const updated = store.saveProjectConfirmation({
      workspaceId: ws.workspaceId,
      fieldKey: 'suggestion:replaydelta-four-order-report',
      targetLabel: '四笔订单差异报告建议',
      choice: 'undecided',
      note: '重新评估中',
      boundPaths: ['docs/CURRENT_HANDOFF.md'],
      boundSnapshotId: r3.lastProjectSnapshot.id,
    });
    assert.equal(updated.validity, 'valid');
    const revoked = store.revokeProjectConfirmation(ws.workspaceId, confReadme.id);
    assert.equal(revoked.validity, 'revoked');

    reconciler.closeAll();
    store.close();
  } finally {
    fx.dispose();
    dbDir.dispose();
  }
});

test('P2A-08 · 重复导入幂等、同一脏状态下内容变化、半写保护与恢复、单项目失联隔离', () => {
  const fxA = createTempDir('td-p2-a-');
  const fxB = createTempDir('td-p2-b-');
  const dbDir = createTempDir('td-p2-multi-db-');
  const offlineTarget = `${fxA.root}-moved`;
  try {
    writeFixtureFiles(fxA.root, buildSyntheticGenesisFiles('m3_open'));
    initGitFixture(fxA.root, 'init A');
    writeFixtureFiles(fxB.root, buildSyntheticReplayDeltaFiles());

    const store = new TraceDeskStore(join(dbDir.root, 'tracedesk.sqlite'));
    const reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });

    const prevA = previewProjectScope(fxA.root);
    const wsA = store.authorizeProjectWorkspace({
      rootPath: fxA.root,
      label: 'Project A',
      sourceClass: 'synthetic_sample',
      profile: 'genesis',
      allowedPaths: prevA.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: true },
    });
    const prevB = previewProjectScope(fxB.root);
    const wsB = store.authorizeProjectWorkspace({
      rootPath: fxB.root,
      label: 'Project B',
      sourceClass: 'synthetic_sample',
      profile: 'replaydelta',
      allowedPaths: prevB.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });

    // 1. Initial reconcile + duplicate re-check must NOT add duplicate snapshot!
    const a1 = reconciler.reconcileNow(wsA.workspaceId, 'start');
    assert.equal(a1.added, true);
    const aDup = reconciler.reconcileNow(wsA.workspaceId, 'manual');
    assert.equal(aDup.added, false);
    assert.equal(store.listProjectSnapshots(wsA.workspaceId).length, 1);

    // 2. Same dirty Git state, different file content -> MUST detect content SHA-256 change!
    const handoffPath = join(fxA.root, 'docs/CURRENT_HANDOFF.md');
    const orig = readFileSync(handoffPath, 'utf8');
    writeFileSync(handoffPath, orig + '\n<!-- edit 1 -->\n', 'utf8');
    const aDirty1 = reconciler.reconcileNow(wsA.workspaceId, 'manual');
    assert.equal(aDirty1.added, true);
    assert.equal(aDirty1.lastProjectSnapshot.overview.versionContext.worktreeDirty, true);

    // Second edit with SAME dirty status & SAME byte length!
    writeFileSync(handoffPath, orig + '\n<!-- edit 2 -->\n', 'utf8');
    const aDirty2 = reconciler.reconcileNow(wsA.workspaceId, 'manual');
    assert.equal(aDirty2.added, true);
    assert.equal(store.listProjectSnapshots(wsA.workspaceId).length, 3);

    // 3. Half-write (unclosed code fence) -> current unknown, preserves last complete snapshot #3!
    writeFileSync(handoffPath, orig + '\n```powershell\npartial write without closing fence', 'utf8');
    const aHalf = reconciler.reconcileNow(wsA.workspaceId, 'manual');
    assert.equal(aHalf.state, 'unknown');
    assert.match(aHalf.reason, /half_write_unclosed_fence/);
    assert.equal(store.listProjectSnapshots(wsA.workspaceId).length, 3);

    // Recover from half-write -> readable again!
    writeFileSync(handoffPath, orig, 'utf8');
    const aRec = reconciler.reconcileNow(wsA.workspaceId, 'manual');
    assert.equal(aRec.state, 'readable');

    // 4. Single-project offline: move Project A away; Project B stays completely readable!
    reconciler.reconcileNow(wsB.workspaceId, 'start');
    renameSync(fxA.root, offlineTarget);
    const aOff = reconciler.reconcileNow(wsA.workspaceId, 'manual');
    const bOn = reconciler.reconcileNow(wsB.workspaceId, 'manual');
    assert.equal(aOff.state, 'unknown');
    assert.match(aOff.reason, /root_offline/);
    assert.equal(aOff.lastProjectSnapshot.id, aRec.lastProjectSnapshot.id); // Preserves history!
    assert.equal(bOn.state, 'readable');

    reconciler.closeAll();
    store.close();
  } finally {
    if (existsSync(offlineTarget)) renameSync(offlineTarget, fxA.root);
    fxA.dispose();
    fxB.dispose();
    dbDir.dispose();
  }
});

test('P2A-09 · 安全边界、P1 v1 数据库迁移、撤权与旧备份恢复保护', () => {
  const fx = createTempDir('td-p2-sec-');
  const outside = createTempDir('td-p2-out-');
  const dbDir = createTempDir('td-p2-sec-db-');
  try {
    writeFixtureFiles(fx.root, buildSyntheticGenesisFiles('m3_open'));
    initGitFixture(fx.root, 'init sec');

    // 1. Hardlink & malicious Git config [include] rejection
    const secretFile = join(outside.root, 'secret.md');
    writeFileSync(secretFile, 'PRIVATE SECRET', 'utf8');
    const hardlinkPath = join(fx.root, 'docs', 'hardlink.md');
    linkSync(secretFile, hardlinkPath);
    const scopeHard = {
      profile: 'generic',
      allowedPaths: ['docs/hardlink.md'],
      manualMappings: [],
      permissions: { allowRead: true, allowRetainHistory: true, allowGit: false, allowNetwork: false, allowOutbound: false },
      directoryHint: 'sec',
    };
    const rHard = readProjectScopeDoubleCheck(fx.root, fx.root, scopeHard);
    assert.equal(rHard.ok, false);
    assert.match(rHard.reason, /hardlink_rejected/);
    rmSync(hardlinkPath, { force: true });

    // Symlink rejected as well (if symlink privileges available; junction test always works on Windows!)
    const juncDir = join(fx.root, 'docs', 'linked-dir');
    symlinkSync(outside.root, juncDir, 'junction');
    const rJunc = readProjectScopeDoubleCheck(fx.root, fx.root, {
      ...scopeHard,
      allowedPaths: ['docs/linked-dir/secret.md'],
    });
    assert.equal(rJunc.ok, false);
    assert.match(rJunc.reason, /symlink_or_junction_rejected/);
    rmSync(juncDir, { recursive: true, force: true });

    // Malicious Git [include] rejected when allowGit=true, while allowGit=false still reads safely!
    const gitCfgPath = join(fx.root, '.git', 'config');
    const origGitCfg = readFileSync(gitCfgPath, 'utf8');
    writeFileSync(gitCfgPath, origGitCfg + '\n[include]\n\tpath = C:/nonexistent.cfg\n', 'utf8');
    const prev = previewProjectScope(fx.root);
    const rMalGit = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: true }));
    assert.equal(rMalGit.ok, false);
    assert.match(rMalGit.reason, /git_config_include_rejected/);
    const rNoGitOk = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: false }));
    assert.equal(rNoGitOk.ok, true);
    writeFileSync(gitCfgPath, origGitCfg, 'utf8');

    // 2. Revocation & Backup Restore protection for P2.1-A projects
    const dbPath = join(dbDir.root, 'tracedesk.sqlite');
    const backupDir = join(dbDir.root, 'backups');
    const store = new TraceDeskStore(dbPath);
    const reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });

    const ws1 = store.authorizeProjectWorkspace({
      rootPath: fx.root,
      label: 'Project Revoke Target',
      sourceClass: 'synthetic_sample',
      profile: 'genesis',
      allowedPaths: prev.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: true },
    });
    const rInit = reconciler.reconcileNow(ws1.workspaceId, 'start');
    assert.equal(rInit.state, 'readable');

    // Backup BEFORE revocation
    const bk1 = store.createAndVerifyBackup(backupDir, '0.2.0-p2.1a', null);
    assert.equal(bk1.manifest.projectSnapshotCount, 1);

    // Revoke full-scrub
    store.revokeWorkspace(ws1.workspaceId, false);
    assert.equal(store.listProjectSnapshots(ws1.workspaceId).length, 0);
    const evAfterRevoke = store.getProjectSnapshotEvidence({
      workspaceId: ws1.workspaceId,
      snapshotId: rInit.lastProjectSnapshot.id,
      relativePath: 'docs/CURRENT_HANDOFF.md',
    });
    assert.equal(evAfterRevoke.readable, false);
    assert.equal(evAfterRevoke.reason, 'workspace_revoked');

    // Restore pre-revocation backup -> ws1 MUST stay permanently revoked!
    const rest = store.restoreFromVerifiedBackup(bk1.backupPath, bk1.manifestPath);
    assert.equal(rest.ok, true);
    const ws1After = store.getWorkspace(ws1.workspaceId);
    assert.equal(ws1After.revoked, true);
    assert.equal(store.listProjectSnapshots(ws1.workspaceId).length, 0);

    // Authorize a fresh project ws2, backup, restore -> ws2 MUST become reauth_required=true, paused=true!
    const fx2 = createTempDir('td-p2-reauth-');
    try {
      writeFixtureFiles(fx2.root, buildSyntheticReplayDeltaFiles());
      const prev2 = previewProjectScope(fx2.root);
      const ws2 = store.authorizeProjectWorkspace({
        rootPath: fx2.root,
        label: 'Project Disarm Target',
        sourceClass: 'synthetic_sample',
        profile: 'replaydelta',
        allowedPaths: prev2.proposedAllowedPaths,
        permissions: { allowRetainHistory: true, allowGit: false },
      });
      const r2 = reconciler.reconcileNow(ws2.workspaceId, 'start');
      assert.equal(r2.state, 'readable');
      const bk2 = store.createAndVerifyBackup(backupDir, '0.2.0-p2.1a', null);
      const rest2 = store.restoreFromVerifiedBackup(bk2.backupPath, bk2.manifestPath);
      assert.equal(rest2.ok, true);

      const ws2Disarmed = store.getWorkspace(ws2.workspaceId);
      assert.equal(ws2Disarmed.revoked, false);
      assert.equal(ws2Disarmed.reauthRequired, true);
      assert.equal(ws2Disarmed.paused, true);
      // Historical snapshot remains readable offline with explicit reauth warning (no live disk read!)
      const evDisarmed = store.getProjectSnapshotEvidence({
        workspaceId: ws2.workspaceId,
        snapshotId: r2.lastProjectSnapshot.id,
        relativePath: 'docs/CURRENT_HANDOFF.md',
      });
      assert.equal(evDisarmed.readable, true);
      assert.equal(evDisarmed.liveSha256, null);
      assert.ok(evDisarmed.liveChangedWarning?.includes('待重新授权'));
      // Cannot unpause without explicit reauthorization
      assert.throws(() => store.setPaused(ws2.workspaceId, false), /reauth_required/);
      // Explicit reauthorize restores active access
      store.reauthorizeWorkspace(ws2.workspaceId, fx2.root);
      const r2After = reconciler.reconcileNow(ws2.workspaceId, 'manual');
      assert.equal(r2After.state, 'readable');
    } finally {
      fx2.dispose();
    }

    reconciler.closeAll();
    store.close();

    // 3. Backward compatibility: open a legacy P1 schema_version=1 database seamlessly!
    const legacyDbPath = join(dbDir.root, 'legacy-p1.sqlite');
    const raw = new DatabaseSync(legacyDbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '1'), ('evaluator_version', 'p1-eval-v1');
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY, label TEXT NOT NULL, root_path TEXT NOT NULL,
        real_root_path TEXT NOT NULL, auth_generation INTEGER NOT NULL DEFAULT 1,
        scope_version TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0, retain_sanitized INTEGER NOT NULL DEFAULT 0,
        notifications_enabled INTEGER NOT NULL DEFAULT 1, poll_interval_ms INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_signal_at TEXT,
        last_success_check_at TEXT, last_review_at TEXT,
        last_check_state TEXT NOT NULL DEFAULT 'idle', last_check_reason TEXT, last_worktree_json TEXT
      );
      INSERT INTO workspaces VALUES (
        'ws-11112222', 'Legacy P1', 'C:/legacy', 'C:/legacy', 1, 'p1-scope-v1',
        1, 0, 0, 1, NULL, '2026-12-19T00:00:00Z', '2026-12-19T00:00:00Z',
        NULL, NULL, NULL, 'paused', NULL, NULL
      );
    `);
    raw.close();

    const migrated = new TraceDeskStore(legacyDbPath);
    const legacyWs = migrated.getWorkspace('ws-11112222');
    assert.equal(legacyWs.workspaceKind, 'synthetic_p1');
    assert.equal(legacyWs.sourceClass, 'synthetic_sample');
    assert.equal(legacyWs.projectProfile, null);
    migrated.close();
  } finally {
    fx.dispose();
    outside.dispose();
    dbDir.dispose();
  }
});

test('P2A-10 · 隔离公开只读副本对照（Genesis 2cbd2aa / 89fff27 / 0ed6954 与 ReplayDelta 27c730e / d50fee6）', (t) => {
  const pubBase = join(tmpdir(), 'td-pub');
  const gRepo = join(pubBase, 'G');
  const rRepo = join(pubBase, 'R');
  if (!existsSync(gRepo) || !existsSync(rRepo)) {
    t.skip('Isolated read-only public clones not present in %TEMP%/td-pub; synthetic contrasts covered in P2A-01..P2A-03.');
    return;
  }

  const scratch = createTempDir('td-p2-pubcheck-');
  const checkoutReadOnly = (repo, commit, name) => {
    const dir = join(scratch.root, name);
    execFileSync('git', ['clone', '--no-checkout', repo, dir], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'checkout', '--quiet', commit], { stdio: 'ignore' });
    return dir;
  };

  try {
    // Genesis 2cbd2aa
    const g2cbd = checkoutReadOnly(gRepo, PINNED_REFS.genesis.m26Pending, 'g-2cbd2aa');
    const prev2cbd = previewProjectScope(g2cbd);
    const read2cbd = readProjectScopeDoubleCheck(g2cbd, g2cbd, makeProjectScope(prev2cbd));
    assert.equal(read2cbd.ok, true);
    const ov2cbd = evaluateProjectBatch(read2cbd.batch, 'Genesis@2cbd2aa', 'real_project');
    assert.equal(ov2cbd.stage.stageId, 'M2.6');
    assert.equal(ov2cbd.stage.status, 'awaiting_verification');
    assert.equal(ov2cbd.stage.stages.find((s) => s.stageId === 'M3')?.status, 'not_started');
    assert.equal(ov2cbd.hasBlockingConflict, false);

    // Genesis 89fff27
    const g89 = checkoutReadOnly(gRepo, PINNED_REFS.genesis.m26SignedM3Open, 'g-89fff27');
    const prev89 = previewProjectScope(g89);
    const read89 = readProjectScopeDoubleCheck(g89, g89, makeProjectScope(prev89));
    assert.equal(read89.ok, true);
    const ov89 = evaluateProjectBatch(read89.batch, 'Genesis@89fff27', 'real_project');
    assert.equal(ov89.stage.stageId, 'M3');
    assert.equal(ov89.stage.status, 'in_progress');
    assert.equal(ov89.stage.stages.find((s) => s.stageId === 'M2.6')?.status, 'passed');
    assert.equal(ov89.hasBlockingConflict, false);

    // Genesis 0ed6954
    const g0ed = checkoutReadOnly(gRepo, PINNED_REFS.genesis.m3VisionSync, 'g-0ed6954');
    const prev0ed = previewProjectScope(g0ed);
    const read0ed = readProjectScopeDoubleCheck(g0ed, g0ed, makeProjectScope(prev0ed));
    assert.equal(read0ed.ok, true);
    const ov0ed = evaluateProjectBatch(read0ed.batch, 'Genesis@0ed6954', 'real_project');
    assert.equal(ov0ed.stage.stageId, 'M3');
    assert.equal(ov0ed.stage.status, 'in_progress');
    assert.equal(ov0ed.currentTasks.length, 4);
    assert.match(ov0ed.nextOwnerRole.display, /创作者本人/);
    assert.ok(ov0ed.versionContext.identities.some((i) => i.role === 'signoff_commit' && i.value === '89fff27'));
    assert.ok(ov0ed.versionContext.identities.some((i) => i.role === 'product_source' && i.value.startsWith('ae1338469133')));
    assert.ok(ov0ed.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === PINNED_REFS.genesis.m26Pending));
    assert.equal(ov0ed.versionContext.worktreeDirty, false);

    // ReplayDelta 27c730e
    const r27 = checkoutReadOnly(rRepo, PINNED_REFS.replaydelta.docsSync, 'r-27c730e');
    const prev27 = previewProjectScope(r27);
    const read27 = readProjectScopeDoubleCheck(r27, r27, makeProjectScope(prev27));
    assert.equal(read27.ok, true);
    const ov27 = evaluateProjectBatch(read27.batch, 'ReplayDelta@27c730e', 'real_project');
    assert.equal(ov27.currentTasks.length, 0);
    assert.equal(ov27.nextOwnerRole.value, null);
    assert.equal(ov27.nextSteps[0].kind, 'optional_suggestion');
    assert.ok(ov27.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === PINNED_REFS.replaydelta.offlineRepro));
    assert.ok(ov27.localObservations.some((o) => o.status === 'verified' && o.detail.includes(PINNED_REFS.replaydelta.experimentsTree)));
    assert.equal(ov27.localObservations.filter((o) => o.status === 'sample_only').length, 4);

    // ReplayDelta d50fee6 (no docs/CURRENT_HANDOFF.md)
    const rd5 = checkoutReadOnly(rRepo, PINNED_REFS.replaydelta.offlineRepro, 'r-d50fee6');
    const prevd5 = previewProjectScope(rd5);
    const readd5 = readProjectScopeDoubleCheck(rd5, rd5, makeProjectScope(prevd5));
    assert.equal(readd5.ok, true);
    const ovd5 = evaluateProjectBatch(readd5.batch, 'ReplayDelta@d50fee6', 'real_project');
    assert.equal(ovd5.stage.status, 'unrecorded');
    assert.ok(ovd5.gaps.some((g) => g.kind === 'missing_material' && g.title.includes('CURRENT_HANDOFF.md')));
  } finally {
    scratch.dispose();
  }
});

test('P2A-11 · 独立复验候选 #1 缺陷回归：反向跨来源冲突、当前通过阶段签署核对、越界链接阻断、撤权零残留与重授权门禁', () => {
  // 1. SS-1: Reverse cross-source conflict (release table claims M2.6=通过 & M3=开发中 while handoff says M2.6 待独立验收 or 退回)
  for (const [tag, handoff] of [
    [
      'pending',
      `# Genesis 当前交接｜M2.6 动力与负载（待独立复验）\n\n**下一责任角色为 Codex 独立验收者。** 放行表维持 M2.6「待独立验收」，M3 保持「未启动」。M2.6 独立签署前严禁启动 M3。\n`,
    ],
    [
      'rejected',
      `# Genesis 当前交接｜M2.6 动力与负载（独立验收退回）\n\n**独立验收已退回 M2.6（R1–R4 阻断），下一责任角色为开发者。** M3 保持「未启动」，严禁启动 M3。\n`,
    ],
  ]) {
    const fx = createTempDir(`td-p2-ss1-${tag}-`);
    try {
      const files = buildSyntheticGenesisFiles('m3_open');
      files['docs/CURRENT_HANDOFF.md'] = handoff;
      writeFixtureFiles(fx.root, files);
      const prev = previewProjectScope(fx.root);
      const r = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: false }));
      assert.equal(r.ok, true);
      const ov = evaluateProjectBatch(r.batch, `Reverse ${tag}`, 'synthetic_sample');
      assert.equal(ov.hasBlockingConflict, true, `SS-1 failed for ${tag}`);
      assert.equal(ov.stage.status, 'ambiguous');
      assert.equal(ov.currentTasks.length, 0);
      assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
    } finally {
      fx.dispose();
    }
  }

  // 2. H-2: Current stage marked `通过` with M3 `未启动` and broken M2.6.md signoff MUST fail consistency check!
  {
    const fx = createTempDir('td-p2-h2-');
    try {
      const files = buildSyntheticGenesisFiles('m3_open');
      files['docs/ARCHITECTURE.md'] = files['docs/ARCHITECTURE.md'].replace('| M3 | M2.6 | 开发中 |', '| M3 | M2.6 | 未启动 |');
      files['docs/CURRENT_HANDOFF.md'] = '# Genesis 当前交接｜M2.6 通过（M3 未启动）\n\nM2.6 创作与保护均通过，M3 保持「未启动」。\n';
      files['docs/reviews/M2.6.md'] = '# M2.6 独立通过 · ffffffffffffffffffffffffffffffffffffffff\n\n| 编号 | 结论 | 证据 |\n| --- | --- | --- |\n| 创作 | 退回 | — |\n';
      writeFixtureFiles(fx.root, files);
      const prev = previewProjectScope(fx.root);
      const r = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: false }));
      assert.equal(r.ok, true);
      const ov = evaluateProjectBatch(r.batch, 'H2 Broken Current Passed', 'synthetic_sample');
      assert.equal(ov.hasBlockingConflict, true);
      assert.ok(ov.localObservations.some((o) => o.status === 'mismatch' && o.title.includes('M2.6.md')));
    } finally {
      fx.dispose();
    }
  }

  // 3. M-1: Unapproved signoff must NOT falsely claim verified in summary; traversal link in table MUST block promotion!
  {
    const fx = createTempDir('td-p2-m1-');
    try {
      const files = buildSyntheticGenesisFiles('m3_open');
      writeFixtureFiles(fx.root, files);
      const prev = previewProjectScope(fx.root);
      const rUnapp = readProjectScopeDoubleCheck(
        fx.root,
        fx.root,
        makeProjectScope(prev, {
          allowedPaths: ['docs/ARCHITECTURE.md', 'docs/CURRENT_HANDOFF.md'],
          allowGit: false,
        }),
      );
      assert.equal(rUnapp.ok, true);
      const ovUnapp = evaluateProjectBatch(rUnapp.batch, 'M1 Unapproved', 'synthetic_sample');
      assert.equal(ovUnapp.stage.summary.includes('并完成声明一致性核对'), false);
      assert.ok(ovUnapp.stage.summary.includes('尚未做声明一致性核对'));

      // Traversal link in release table
      files['docs/ARCHITECTURE.md'] = files['docs/ARCHITECTURE.md'].replace('(reviews/M2.6.md)', '(../../secret.md)');
      writeFixtureFiles(fx.root, files);
      const rTrav = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(prev, { allowGit: false }));
      assert.equal(rTrav.ok, true);
      const ovTrav = evaluateProjectBatch(rTrav.batch, 'M1 Traversal', 'synthetic_sample');
      assert.equal(ovTrav.hasBlockingConflict, true);
      assert.ok(ovTrav.gaps.some((g) => g.kind === 'cross_source_conflict' && g.title.includes('非法')));
    } finally {
      fx.dispose();
    }
  }

  // 4. H-1 + L-1 + L-2 + L-3: Raw SQLite canary scrub after VACUUM, reauth confirmation gate, blob purge on disable retain, root-file non-locking watch!
  for (const retainSanitized of [false, true]) {
    const baseTmp = createTempDir('td-p2-h1base-');
    const dbDir = createTempDir('td-p2-h1db-');
    const secretDir = join(baseTmp.root, 'SECRET_PROJ_DIR_CANARY999');
    mkdirSync(secretDir, { recursive: true });
    let store = null;
    let reconciler = null;
    try {
      const files = buildSyntheticGenesisFiles('m3_open');
      files['docs/CURRENT_HANDOFF.md'] = files['docs/CURRENT_HANDOFF.md']
        .replace('以 `89fff27` 的签署状态为准。', '以 `89fff27` 的签署状态为准。CANARY_IDENTITY_EXCERPT')
        .replace('不提前开发 M3.1 接触与摩擦', '不提前开发 M3.1 接触与摩擦 CANARY_STOP_POINT');
      writeFixtureFiles(secretDir, files);
      const dbPath = join(dbDir.root, 'tracedesk.sqlite');
      store = new TraceDeskStore(dbPath);
      reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });

      const prev = previewProjectScope(secretDir);
      const ws = store.authorizeProjectWorkspace({
        rootPath: secretDir,
        label: prev.suggestedLabel,
        sourceClass: 'real_project',
        profile: 'genesis',
        allowedPaths: prev.proposedAllowedPaths,
        permissions: { allowRetainHistory: true, allowGit: false },
      });
      const r1 = reconciler.reconcileNow(ws.workspaceId, 'start');
      assert.equal(r1.state, 'readable');
      store.saveProjectConfirmation({
        workspaceId: ws.workspaceId,
        fieldKey: 'personal_priority',
        targetLabel: '优先核对',
        choice: 'custom_priority',
        note: 'CANARY_CONF_NOTE',
        boundPaths: ['docs/CURRENT_HANDOFF.md'],
        boundSnapshotId: r1.lastProjectSnapshot.id,
      });

      // Test L-2 before revocation: disabling allowRetainHistory immediately purges snapshot blobs!
      store.updateProjectScope(ws.workspaceId, { permissions: { allowRetainHistory: false } });
      const evAfterDisable = store.getProjectSnapshotEvidence({
        workspaceId: ws.workspaceId,
        snapshotId: r1.lastProjectSnapshot.id,
        relativePath: 'docs/CURRENT_HANDOFF.md',
      });
      // Because live file still matches snapshot SHA-256, liveMatchesSnapshot is true; mutate live file -> refused!
      assert.equal(evAfterDisable.liveMatchesSnapshot, true);
      writeFileSync(join(secretDir, 'docs/CURRENT_HANDOFF.md'), '# mutated\n', 'utf8');
      const evAfterMut = store.getProjectSnapshotEvidence({
        workspaceId: ws.workspaceId,
        snapshotId: r1.lastProjectSnapshot.id,
        relativePath: 'docs/CURRENT_HANDOFF.md',
      });
      assert.equal(evAfterMut.readable, false);
      assert.equal(evAfterMut.reason, 'live_file_changed_historical_blob_unavailable');

      // Backup, restore -> verify L-1 (confirmations blocked while reauthRequired=true)
      const bk = store.createAndVerifyBackup(join(dbDir.root, 'backups'), '0.2.0-p2.1a', null);
      const rest = store.restoreFromVerifiedBackup(bk.backupPath, bk.manifestPath);
      assert.equal(rest.ok, true);
      assert.throws(
        () =>
          store.saveProjectConfirmation({
            workspaceId: ws.workspaceId,
            fieldKey: 'personal_priority',
            targetLabel: 'blocked',
            choice: 'defer',
            note: '',
            boundPaths: ['docs/CURRENT_HANDOFF.md'],
            boundSnapshotId: r1.lastProjectSnapshot.id,
          }),
        /reauth_required/,
      );
      const existingConfs = store.listProjectConfirmations(ws.workspaceId);
      assert.throws(
        () => store.revokeProjectConfirmation(ws.workspaceId, existingConfs[0].id),
        /reauth_required/,
      );

      // Revoke and inspect raw SQLite bytes after VACUUM -> ZERO canary leaks!
      store.revokeWorkspace(ws.workspaceId, retainSanitized);
      reconciler.closeAll();
      reconciler = null;
      store.close();
      store = null;

      const rawBytes = readFileSync(dbPath).toString('latin1');
      assert.equal(rawBytes.includes('SECRET_PROJ_DIR_CANARY999'), false, `dir basename leaked (retainSanitized=${retainSanitized})`);
      assert.equal(rawBytes.includes('CANARY_IDENTITY_EXCERPT'), false, `identity excerpt leaked (retainSanitized=${retainSanitized})`);
      assert.equal(rawBytes.includes('CANARY_STOP_POINT'), false, `stop point text leaked (retainSanitized=${retainSanitized})`);
      assert.equal(rawBytes.includes('CANARY_CONF_NOTE'), false, `confirmation note leaked (retainSanitized=${retainSanitized})`);
    } finally {
      reconciler?.closeAll();
      store?.close();
      baseTmp.dispose();
      dbDir.dispose();
    }
  }

  // 5. L-3: Root-only non-Git generic project attaches watchFile without locking root dir on Windows!
  {
    const fx = createTempDir('td-p2-l3-');
    const dbDir = createTempDir('td-p2-l3db-');
    const renamed = `${fx.root}-renamed`;
    let store = null;
    let reconciler = null;
    try {
      writeFixtureFiles(fx.root, { 'STATUS.md': '# Generic\n\n## 状态\n进行中\n' });
      store = new TraceDeskStore(join(dbDir.root, 'tracedesk.sqlite'));
      reconciler = new WorkspaceReconciler(store, { notificationsEnabled: true, pollIntervalMs: 5000 });
      const ws = store.authorizeProjectWorkspace({
        rootPath: fx.root,
        label: 'Root-Only Generic',
        sourceClass: 'real_project',
        profile: 'generic',
        allowedPaths: ['STATUS.md'],
        permissions: { allowRetainHistory: true, allowGit: false },
      });
      reconciler.startWorkspace(ws.workspaceId);
      assert.ok(reconciler.getActiveWatcherCount(ws.workspaceId) >= 1, 'root-level file must be watched');
      // Rename root while watchFile is active -> MUST succeed without Windows EPERM!
      renameSync(fx.root, renamed);
      assert.equal(existsSync(renamed), true);
    } finally {
      reconciler?.closeAll();
      store?.close();
      if (existsSync(renamed)) renameSync(renamed, fx.root);
      fx.dispose();
      dbDir.dispose();
    }
  }
});
