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
import { PROJECT_EVALUATOR_VERSION } from '../dist/core/types.js';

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

test('ReplayDelta · 当前报告已启动时撤下旧建议，冲突或未知状态不推断进度', () => {
  const fx = createTempDir('td-rd-progress-');
  const path = 'docs/CURRENT_HANDOFF.md';
  const files = buildSyntheticReplayDeltaFiles();
  const original = files[path];
  try {
    writeFixtureFiles(fx.root, files);
    const scope = makeProjectScope(previewProjectScope(fx.root), { allowGit: false });
    const evaluate = (text) => {
      writeFileSync(join(fx.root, path), text);
      const read = readProjectScopeDoubleCheck(fx.root, fx.root, scope);
      assert.equal(read.ok, true);
      return evaluateProjectBatch(read.batch, 'ReplayDelta', 'synthetic_sample');
    };
    const change = (statement) => original.replace('当前尚未启动此开发。', statement);
    const started = evaluate(change('当前已启动此开发，四笔订单差异报告正在实施。'));
    assert.equal(started.stage.status, 'in_progress');
    assert.equal(started.currentTasks.length, 1);
    assert.equal(started.currentTasks[0].status, 'in_progress');
    assert.match(started.currentTasks[0].citations[0].excerpt, /当前已启动/);
    assert.equal(started.noActiveTaskReason, null);
    assert.equal(started.nextOwnerRole.value, null);
    assert.doesNotMatch(started.stage.summary, /尚未启动/);
    assert.ok(started.nextSteps.every((s) => s.kind !== 'optional_suggestion'));
    assert.equal(started.confirmationPrompts.length, 0);
    assert.equal(evaluate(change('报告已开工。')).currentTasks.length, 1);
    assert.equal(evaluate(change('已启动。')).stage.status, 'in_progress');
    assert.equal(evaluate(original + '\n## 当前任务\n\n四笔订单差异报告已开工。\n').hasBlockingConflict, true);
    assert.equal(evaluate(change('若报告已开工，请保留样本。')).currentTasks.length, 0);

    const task = (text) => evaluate('# ReplayDelta 当前交接\n\n## 当前任务\n\n' + text);
    const proposal = task('探针已启动，建议下一步研究四笔订单差异报告。');
    assert.equal(proposal.currentTasks.length, 0);
    assert.equal(proposal.nextSteps[0].kind, 'optional_suggestion');
    assert.equal(task('已启动探针，建议下一步研究四笔订单差异报告。').currentTasks.length, 0);
    assert.equal(task('当前任务：四笔订单差异报告已开工。').currentTasks.length, 1);
    assert.equal(task('目前没有证据表明四笔订单差异报告已开工。').nextSteps[0].kind, 'unclear');
    const parallel = task('四笔订单差异报告尚未启动，统一引擎正在开发。');
    assert.equal(parallel.hasBlockingConflict, false);
    assert.equal(parallel.currentTasks.length, 0);
    assert.equal(task('四笔订单差异报告未正式启动。\n\n- 该报告正在实施。').hasBlockingConflict, true);
    assert.equal(task('四笔订单差异报告已开工。停点为提交草案。').currentTasks.length, 1);

    const conflict = evaluate(change('当前尚未启动此开发。四笔订单差异报告已开工。'));
    assert.equal(conflict.hasBlockingConflict, true);
    assert.equal(conflict.stage.status, 'ambiguous');
    assert.equal(conflict.currentTasks.length, 0);
    assert.equal(conflict.nextSteps[0].kind, 'unclear');
    assert.equal(conflict.confirmationPrompts.length, 0);

    const unknown = evaluate('# ReplayDelta 当前交接｜正在整理资料\n\n## 示例\n\n四笔订单差异报告已开工。\n');
    assert.doesNotMatch(unknown.stage.summary + unknown.stage.title, /尚未启动|四组探针|引擎处于设计/);
    assert.equal(unknown.currentTasks.length, 0);
    assert.equal(unknown.nextSteps[0].kind, 'unclear');
    const pending = evaluate(original + '\n> 四笔订单差异报告已开工。\n\n```\n当前已启动此开发。\n```\n');
    assert.equal(pending.nextSteps[0].kind, 'optional_suggestion');
    assert.equal(pending.currentTasks.length, 0);
    assert.equal(pending.confirmationPrompts[0].fieldKey, 'suggestion:replaydelta-four-order-report');
  } finally {
    fx.dispose();
  }
});

test('项目预览 · 首次和再次列举仅取元数据，确认后仅打开勾选的文件', (t) => {
  const fx = createTempDir('td-preview-scope-');
  t.after(() => fx.dispose());
  writeFixtureFiles(fx.root, {
    ...buildSyntheticReplayDeltaFiles(),
    'docs/notes.md': '# PRIVATE_TITLE_917\n',
    'draft.txt': 'PRIVATE_TEXT_918',
    'AGENTS.md': '主仓 main 直接单写',
  });
  const reads = [];
  const read = fs.readFileSync;
  const open = fs.openSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(fx.root)) reads.push(file);
    return read(file, ...args);
  });
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(fx.root)) reads.push(file);
    return open(file, ...args);
  });
  const preview = previewProjectScope(fx.root);
  assert.deepEqual(reads, []);
  const notes = preview.availableDocs.find((d) => d.relativePath === 'docs/notes.md');
  assert.ok(notes.exists && notes.sizeBytes > 0);
  assert.deepEqual(notes.headings, []);
  assert.ok(!preview.proposedAllowedPaths.includes('docs/notes.md'));
  assert.ok(!preview.proposedAllowedPaths.includes('AGENTS.md'));
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_TITLE|PRIVATE_TEXT/);
  const selected = ['docs/CURRENT_HANDOFF.md'];
  const r = readProjectScopeDoubleCheck(fx.root, fx.root, makeProjectScope(preview, {
    allowedPaths: selected, allowGit: false,
  }));
  assert.equal(r.ok, true);
  assert.deepEqual([...new Set(reads)], [join(fx.root, selected[0])]);
  reads.length = 0;
  previewProjectScope(fx.root);
  assert.deepEqual(reads, []);
});

test('P2A-04 · TraceDesk 自身三版对照：f340507（P1 #3 待裁决）、35ba83a（P1 归档）与 3630eff（P2.1-A #2 待裁决）精准区分且顺序切换不回退', () => {
  const fxA = createTempDir('td-p2-self-a-');
  const fxB = createTempDir('td-p2-self-b-');
  const fxC = createTempDir('td-p2-self-c-');
  const fxSeq = createTempDir('td-p2-self-seq-');
  const dbDir = createTempDir('td-p2-self-db-');
  let store = null;
  let reconciler = null;
  const extractTraceDeskRev = (commit) => ({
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
  try {
    const revA = extractTraceDeskRev(PINNED_REFS.tracedesk.awaitingOwner);
    const revB = extractTraceDeskRev(PINNED_REFS.tracedesk.p1Archived);
    const revC = extractTraceDeskRev(PINNED_REFS.tracedesk.p21aC2Handoff);
    writeFixtureFiles(fxA.root, revA);
    writeFixtureFiles(fxB.root, revB);
    writeFixtureFiles(fxC.root, revC);

    // 1. f340507: P1 Candidate #3 rev 2 awaiting owner (NOT accepted!)
    const prevA = previewProjectScope(fxA.root);
    assert.equal(prevA.detectedProfile, 'tracedesk');
    const rA = readProjectScopeDoubleCheck(fxA.root, fxA.root, makeProjectScope(prevA, { allowGit: false }));
    assert.equal(rA.ok, true);
    const ovA = evaluateProjectBatch(rA.batch, 'TraceDesk f340507', 'real_project');
    assert.equal(ovA.stage.status, 'awaiting_owner');
    assert.equal(ovA.hasBlockingConflict, false);
    assert.match(ovA.stage.title, /P1.*候选\s*#3/);
    assert.equal(ovA.stage.title.includes('已验收归档'), false);
    assert.equal(ovA.currentTasks.length, 0);
    assert.match(ovA.nextOwnerRole.display, /负责人/);
    assert.ok(ovA.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value.startsWith('8eb7e6b')));
    assert.ok(ovA.gaps.some((g) => g.id === 'tracedesk:c2-soak-boundary' && g.reason.includes('b4cc808')));

    // 2. 35ba83a: P1 accepted limited-scope & archived; P2 NOT started coding
    const prevB = previewProjectScope(fxB.root);
    assert.equal(prevB.detectedProfile, 'tracedesk');
    const rB = readProjectScopeDoubleCheck(fxB.root, fxB.root, makeProjectScope(prevB, { allowGit: false }));
    assert.equal(rB.ok, true);
    const ovB = evaluateProjectBatch(rB.batch, 'TraceDesk 35ba83a', 'real_project');
    assert.equal(ovB.stage.status, 'limited_scope');
    assert.equal(ovB.hasBlockingConflict, false);
    assert.match(ovB.stage.title, /P1.*归档/);
    assert.equal(ovB.currentTasks.length, 0);
    assert.match(ovB.noActiveTaskReason ?? '', /不得从 P2 规划推断已开工/);
    assert.ok(ovB.stage.stages.some((s) => s.stageId === 'P1' && s.status === 'limited_scope'));
    assert.ok(ovB.stage.stages.some((s) => s.stageId === 'P2' && s.status === 'not_started'));
    assert.ok(ovB.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value.startsWith('8eb7e6b')));
    assert.ok(ovB.gaps.some((g) => g.id === 'tracedesk:c2-soak-boundary' && g.reason.includes('b4cc808')));
    assert.notEqual(ovA.stage.status, ovB.stage.status);

    // 3. 3630eff: P2.1-A Candidate #2, code f746bc5, ACCEPT, awaiting owner; P1 archived, A #1 rejected!
    const prevC = previewProjectScope(fxC.root);
    assert.equal(prevC.detectedProfile, 'tracedesk');
    const rC = readProjectScopeDoubleCheck(fxC.root, fxC.root, makeProjectScope(prevC, { allowGit: false }));
    assert.equal(rC.ok, true);
    const ovC = evaluateProjectBatch(rC.batch, 'TraceDesk 3630eff', 'real_project');
    assert.equal(ovC.stage.status, 'awaiting_owner');
    assert.equal(ovC.hasBlockingConflict, false);
    assert.match(ovC.stage.stageId ?? '', /P2\.1-A/i);
    assert.equal((ovC.stage.stageId ?? '').includes('P1-candidate-3'), false);
    assert.match(ovC.stage.title, /P2\.1-A.*候选\s*#2/);
    assert.equal(ovC.stage.title.includes('P1 候选 #3'), false);
    assert.match(ovC.stage.summary, /P2\.1-A.*候选\s*#2/);
    assert.match(ovC.stage.summary, /f746bc5/);
    assert.equal(ovC.stage.summary.includes('P2 未启动'), false);
    assert.equal(ovC.stage.summary.includes('尚未启动'), false);
    assert.equal(ovC.currentTasks.length, 0);
    assert.match(ovC.nextOwnerRole.display, /项目负责人/);
    assert.ok(ovC.nextSteps.length >= 1);
    assert.match(ovC.nextSteps[0].title, /P2\.1-A.*候选\s*#2/);
    assert.equal(ovC.nextSteps[0].title.includes('P1 候选 #3'), false);
    assert.match(ovC.nextSteps[0].minimumAction, /P2\.1-A.*候选\s*#2/);
    assert.match(ovC.nextSteps[0].minimumAction, /接受|补验|退回/);
    // Stage rows: P1 archived (limited_scope) + P2.1-A awaiting_owner; NO fake "P2: not_started"!
    assert.ok(ovC.stage.stages.some((s) => s.stageId === 'P1' && s.status === 'limited_scope'));
    assert.ok(ovC.stage.stages.some((s) => s.stageId === 'P2.1-A' && s.status === 'awaiting_owner'));
    assert.equal(ovC.stage.stages.some((s) => s.stageId === 'P2' && s.status === 'not_started'), false);
    // Version identities: f746bc5 as tested_commit, 35ba83a as historical archive, NOT 8eb7e6b as current tested_commit!
    assert.ok(ovC.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value.startsWith('f746bc5')));
    assert.equal(ovC.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value.startsWith('8eb7e6b')), false);
    assert.ok(ovC.versionContext.identities.some((i) => i.value.startsWith('35ba83a')));
    // Historical rejection of P2.1-A #1 (e78d4b1) preserved
    assert.ok(
      ovC.gaps.some((g) => g.reason.includes('e78d4b1') || g.title.includes('历史退回')) ||
        ovC.stage.summary.includes('e78d4b1'),
    );
    // 30-min soak citation must point to the dedicated historical performance line (b4cc808), NOT a test bullet, and disambiguate P1 #2!
    const soakGap = ovC.gaps.find((g) => g.id === 'tracedesk:c2-soak-boundary');
    assert.ok(soakGap, 'must keep 30-min soak boundary gap');
    assert.match(soakGap.title, /P1\s*候选\s*#2/);
    assert.match(soakGap.reason, /P1\s*候选\s*#2.*b4cc808/);
    assert.match(soakGap.citations[0]?.excerpt ?? '', /历史性能结果|b4cc808/);

    // 4. Sequential switching on a single workspace (f340507 -> 35ba83a -> 3630eff) + pendingReason verification
    writeFixtureFiles(fxSeq.root, revA);
    store = new TraceDeskStore(join(dbDir.root, 'seq.sqlite'));
    reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });
    const prevSeq = previewProjectScope(fxSeq.root);
    const ws = store.authorizeProjectWorkspace({
      rootPath: fxSeq.root,
      label: 'TraceDesk Seq',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevSeq.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });

    reconciler.reconcileNow(ws.workspaceId, 'start');
    const sum1 = store.buildWorkspaceSummaries().find((s) => s.workspace.workspaceId === ws.workspaceId);
    assert.equal(sum1.needsReview, true);
    assert.match(sum1.pendingReason ?? '', /P1.*候选\s*#3/);

    writeFixtureFiles(fxSeq.root, revB);
    reconciler.reconcileNow(ws.workspaceId, 'manual');
    const sum2 = store.buildWorkspaceSummaries().find((s) => s.workspace.workspaceId === ws.workspaceId);
    assert.equal(sum2.needsReview, false);
    assert.equal(sum2.pendingReason, null);

    writeFixtureFiles(fxSeq.root, revC);
    reconciler.reconcileNow(ws.workspaceId, 'manual');
    const sum3 = store.buildWorkspaceSummaries().find((s) => s.workspace.workspaceId === ws.workspaceId);
    assert.equal(sum3.needsReview, true);
    assert.match(sum3.pendingReason ?? '', /P2\.1-A.*候选\s*#2/);
    assert.equal((sum3.pendingReason ?? '').includes('P1 候选 #3'), false);
    assert.equal(store.listProjectSnapshots(ws.workspaceId).length, 3);
  } finally {
    reconciler?.closeAll();
    store?.close();
    fxA.dispose();
    fxB.dispose();
    fxC.dispose();
    fxSeq.dispose();
    dbDir.dispose();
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

test('P2A-12 · TraceDesk 合成反例与正常对照：换阶段/候选号、旧归档与新待裁决并存、历史字样、仅示例提及、标题与正文冲突、关键身份缺失', () => {
  const evalTraceDeskText = (handoffMd, label = 'TraceDesk Synth') => {
    const fx = createTempDir('td-p2-syn-');
    try {
      writeFixtureFiles(fx.root, { 'docs/CURRENT_HANDOFF.md': handoffMd });
      const prev = previewProjectScope(fx.root);
      const r = readProjectScopeDoubleCheck(
        fx.root,
        fx.root,
        makeProjectScope(prev, { profile: 'tracedesk', allowedPaths: ['docs/CURRENT_HANDOFF.md'], allowGit: false }),
      );
      assert.equal(r.ok, true);
      return evaluateProjectBatch(r.batch, label, 'synthetic_sample');
    } finally {
      fx.dispose();
    }
  };

  // 1. Swapped stage & candidate number (proves zero hardcoding to P1 #3 or P2.1-A #2!)
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜P2.1-B 候选 #4 rev 1 独立复验通过，待负责人裁决

2026-12-22 · 第 5 版（P2.1-B 候选 #4 rev 1 代码 \`abc1234\` 独立复验 ACCEPT，停在待负责人裁决）

## P2.1-B 当前状态与停点（待负责人裁决）

- **候选 #4 rev 1（代码提交 \`abc1234\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：修复全部复验项。
- **停点**：停在 P2.1-B 候选 #4 rev 1 交付，待负责人裁决。

## 下一项操作与停点

1. 请项目负责人审阅 P2.1-B 候选 #4 rev 1（代码 \`abc1234\`），决定接受、补验或退回。
2. 未经授权不合入 main，不启动 P2.1-C。
`);
    assert.equal(ov.stage.status, 'awaiting_owner');
    assert.equal(ov.hasBlockingConflict, false);
    assert.match(ov.stage.title, /P2\.1-B.*候选\s*#4\s*rev\s*1/i);
    assert.equal(ov.stage.title.includes('P1 候选 #3'), false);
    assert.equal(ov.stage.title.includes('P2.1-A'), false);
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === 'abc1234'));
    assert.match(ov.nextSteps[0].title, /P2\.1-B.*候选\s*#4\s*rev\s*1/i);
    assert.equal(ov.gaps.some((g) => g.id === 'tracedesk:c2-soak-boundary'), false);
  }

  // 2. Old archived stage + new stage awaiting owner coexisting (with prior rejected candidate!)
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜P2.1-A 候选 #3 独立复验通过，待负责人裁决

2026-12-21 · 第 5 版（P1 已于 \`35ba83a\` 验收归档 · P2.1-A 候选 #3 代码 \`cafe001\` 独立复验 \`ACCEPT\`，待负责人裁决）

## P2.1-A 当前状态与停点（待负责人裁决）

- **候选演进（候选 #1 → #2 → #3）**：
  - **候选 #1（本地提交 \`e78d4b1\`，独立复验退回 \`REJECT\`）**：首轮退回。
  - **候选 #2（本地提交 \`f746bc5\`，定向补验退回 \`REJECT\`）**：三版对照发现自识别硬编码。
  - **候选 #3（本地提交 \`cafe001\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：修复泛化解析与旧快照升级。
- **停点**：严格停在 P2.1-A 候选 #3 交付，待负责人裁决。

## 已归档历史基线（P1 候选 #3 rev 2 · \`35ba83a\`）

2026-12-20 负责人已接受 P1 候选 #3 rev 2（代码 \`8eb7e6b\`），完成 P1 归档并合入 \`main\`（\`35ba83a\`）。

## 下一项操作与停点

1. 请项目负责人对 P2.1-A 候选 #3（代码 \`cafe001\`）决定接受、补验或退回。
2. 不合入 main，不开启 P2.1-B 或 P2.2。
`);
    assert.equal(ov.stage.status, 'awaiting_owner');
    assert.equal(ov.hasBlockingConflict, false);
    assert.match(ov.stage.title, /P2\.1-A.*候选\s*#3/);
    assert.ok(ov.stage.stages.some((s) => s.stageId === 'P1' && s.status === 'limited_scope'));
    assert.ok(ov.stage.stages.some((s) => s.stageId === 'P2.1-A' && s.status === 'awaiting_owner'));
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === 'cafe001'));
    assert.ok(ov.versionContext.identities.some((i) => i.value === '35ba83a'));
    assert.ok(ov.gaps.some((g) => g.reason.includes('e78d4b1') && g.reason.includes('f746bc5')));
  }

  // 3. Currently accepted & archived while historical text still mentions "待负责人裁决"
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜P2.1-A 已验收归档（候选 #3，待启动 P2.1-B 规划）

2026-12-23 · 第 6 版（P2.1-A 候选 #3 已由负责人接受归档）

## 负责人裁决与 P2.1-A 归档结论（2026-12-23）

- **裁决**：负责人**接受** P2.1-A 候选 #3（代码提交 \`5566778\`，独立复验结论 \`ACCEPT\`），完成 P2.1-A 阶段归档。
- **验收范围**：限定为 Windows 本地单用户离线只读环境。
- **停点**：P2.1-A 归档后即停止。P2.1-B 先开展独立规划，暂不启动功能开发。

## P2.1-A 演进与历史记录

- **候选 #2（本地提交 \`f746bc5\`，已退回）**：曾停在待负责人裁决，后经补验退回。

## 依据与核对

- 对照样本 \`f340507\`（待负责人裁决）与 \`3630eff\`（待负责人裁决）均已核对通过。

## 下一项操作与停点

1. **P2.1-A 阶段已归档停止**：完成归档。
2. **P2.1-B 前置停点（暂不启动功能开发）**：先完成规划确认。
`);
    assert.equal(ov.stage.status, 'limited_scope');
    assert.equal(ov.hasBlockingConflict, false);
    assert.match(ov.stage.title, /P2\.1-A.*归档/);
    assert.equal(ov.stage.status === 'awaiting_owner', false);
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '5566778'));
    assert.ok(ov.stage.stages.some((s) => s.stageId === 'P2.1-A' && s.status === 'limited_scope'));
    assert.ok(ov.stage.stages.some((s) => s.stageId === 'P2.1-B' && s.status === 'not_started'));
  }

  // 4. Mentioned ONLY in example section, blockquote, or fenced code block -> MUST NOT trigger awaiting_owner or archived!
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜状态整理中

2026-12-24 · 草稿

## 当前说明

正在核对公开文档格式，尚未形成新的候选交付记录。

> 示例引用：P1 候选 #3 独立复验通过，待负责人裁决；负责人接受归档。

\`\`\`markdown
# TraceDesk 当前交接｜P2.1-A 候选 #9 待负责人裁决
负责人接受 P2.1-A 候选 #9 归档。
\`\`\`

## 示例与推演

- 若后续出现「待负责人裁决」或「负责人接受归档」，应按正文结构识别。
`);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.equal(ov.hasBlockingConflict, false);
    assert.notEqual(ov.stage.status, 'awaiting_owner');
    assert.notEqual(ov.stage.status, 'limited_scope');
    assert.ok(ov.gaps.some((g) => g.kind === 'unsupported_structure' || g.kind === 'missing_material'));
  }

  // 5a. H1 vs Body status conflict (H1 claims archived, active body says awaiting owner) -> blocker conflict, no fabricated ruling!
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜P2.1-A 已验收归档（候选 #2）

2026-12-21 · 冲突样本 A

## P2.1-A 当前状态与停点（待负责人裁决）

- **候选 #2（本地提交 \`f746bc5\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：等待负责人裁决。

## 下一项操作与停点

1. 停在负责人裁决之前：请负责人决定对 P2.1-A 候选 #2 接受、补验或退回。
`);
    assert.equal(ov.hasBlockingConflict, true);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
    assert.ok(ov.confirmationPrompts.length >= 1);
    assert.equal(ov.nextSteps[0]?.kind, 'blocked_prerequisite');
  }

  // 5b. H1 vs Body subject/candidate conflict (H1 says P2.1-A #2, active body says P1 #3!)
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜P2.1-A 候选 #2 独立复验通过，待负责人裁决

2026-12-21 · 冲突样本 B

## P1 当前状态与停点（待负责人裁决）

- **P1 候选 #3（代码提交 \`8eb7e6b\`，待负责人裁决）**：停在负责人裁决之前。

## 下一项操作与停点

1. 请项目负责人对 P1 候选 #3（代码 \`8eb7e6b\`）决定接受、补验或退回。
`);
    assert.equal(ov.hasBlockingConflict, true);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
    assert.ok(ov.confirmationPrompts.length >= 1);
    assert.equal(ov.nextSteps[0]?.kind, 'blocked_prerequisite');
  }

  // 5c. Status section vs Next-steps section internal conflict (status says P2.1-A #2, next-step says P1 #3!)
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜P2.1-A 候选 #2 独立复验通过，待负责人裁决

2026-12-21 · 冲突样本 C

## P2.1-A 当前状态与停点（待负责人裁决）

- **候选 #2（本地提交 \`f746bc5\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：等待裁决。

## 下一项操作与停点

1. 请项目负责人对 P1 候选 #3（代码 \`8eb7e6b\`）决定接受、补验或退回。
`);
    assert.equal(ov.hasBlockingConflict, true);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
  }

  // 5d. Same-candidate rejected in body while H1 claims awaiting owner -> blocker conflict!
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜P2.1-A 候选 #2 独立复验通过，待负责人裁决

2026-12-21 · 冲突样本 D

## P2.1-A 当前状态与停点

- **候选 #2（本地提交 \`f746bc5\`，独立复验退回 \`REJECT\`）**：发现阻断缺陷。
`);
    assert.equal(ov.hasBlockingConflict, true);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
  }

  // 6. Missing key identity (awaiting owner with no phase or candidate # -> ambiguous, NEVER invents P1 #3!)
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜待负责人裁决

2026-12-21 · 缺省身份样本

## 当前状态与停点

- 独立复验已完成，当前停在负责人裁决之前。

## 下一项操作与停点

1. 请负责人审阅并决定接受、补验或退回。
`);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.equal(ov.stage.title.includes('P1 候选 #3'), false);
    assert.equal(ov.stage.summary.includes('P1 候选 #3'), false);
    assert.equal(ov.nextSteps.some((n) => n.title.includes('P1 候选 #3')), false);
    assert.ok(ov.gaps.some((g) => g.kind === 'missing_material' || g.kind === 'unsupported_structure'));
    assert.ok(ov.confirmationPrompts.length >= 1);
  }

  // 7. Normal control: clean awaiting-owner TraceDesk handoff (zero false conflict)
  {
    const ov = evalTraceDeskText(`# TraceDesk 当前交接｜P3 候选 #1 独立复验通过，待负责人裁决

2026-12-25 · 正常对照

## P3 当前状态与停点（待负责人裁决）

- **候选 #1（代码提交 \`1122334\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：完成最小闭环。

## 下一项操作与停点

1. 请项目负责人对 P3 候选 #1（代码 \`1122334\`）决定接受、补验或退回。
`);
    assert.equal(ov.stage.status, 'awaiting_owner');
    assert.equal(ov.hasBlockingConflict, false);
    assert.match(ov.stage.title, /P3.*候选\s*#1/);
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '1122334'));
  }
});

test('P2A-13 · 旧快照评估器升级：保留 Candidate #2 (p2.1a-eval-v1) 历史原文与判断，同材料同 HEAD 纠偏为新快照，连续刷新不重复且不恢复已撤权/待重授权工作区', () => {
  const fxActive = createTempDir('td-p2-upg-act-');
  const fxRevoked = createTempDir('td-p2-upg-rev-');
  const fxReauth = createTempDir('td-p2-upg-reauth-');
  const dbDir = createTempDir('td-p2-upg-db-');
  let store = null;
  let reconciler = null;
  try {
    const rev3630 = {
      'docs/CURRENT_HANDOFF.md': execFileSync('git', ['show', `${PINNED_REFS.tracedesk.p21aC2Handoff}:docs/CURRENT_HANDOFF.md`], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
      'docs/PROJECT_MEMORY.md': execFileSync('git', ['show', `${PINNED_REFS.tracedesk.p21aC2Handoff}:docs/PROJECT_MEMORY.md`], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
      'README.md': execFileSync('git', ['show', `${PINNED_REFS.tracedesk.p21aC2Handoff}:README.md`], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
    };
    writeFixtureFiles(fxActive.root, rev3630);
    writeFixtureFiles(fxRevoked.root, rev3630);
    writeFixtureFiles(fxReauth.root, rev3630);
    const headActive = initGitFixture(fxActive.root, 'seed 3630eff');

    const dbPath = join(dbDir.root, 'upgrade.sqlite');
    store = new TraceDeskStore(dbPath);
    reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });

    const prevAct = previewProjectScope(fxActive.root);
    const wsActive = store.authorizeProjectWorkspace({
      rootPath: fxActive.root,
      label: 'TraceDesk Upgrade Active',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevAct.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: true },
    });
    const wsRevoked = store.authorizeProjectWorkspace({
      rootPath: fxRevoked.root,
      label: 'TraceDesk Upgrade Revoked',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevAct.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });
    const wsReauth = store.authorizeProjectWorkspace({
      rootPath: fxReauth.root,
      label: 'TraceDesk Upgrade Reauth',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevAct.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });

    // Seed initial snapshots, then simulate an existing Candidate #2 (`p2.1a-eval-v1`) DB state with the old wrong P1 #3 overview!
    reconciler.reconcileNow(wsActive.workspaceId, 'start');
    reconciler.reconcileNow(wsRevoked.workspaceId, 'start');
    reconciler.reconcileNow(wsReauth.workspaceId, 'start');

    const bk = store.createAndVerifyBackup(join(dbDir.root, 'backups'), '0.2.0-p2.1a', null);
    store.revokeWorkspace(wsRevoked.workspaceId, true);
    const rest = store.restoreFromVerifiedBackup(bk.backupPath, bk.manifestPath);
    assert.equal(rest.ok, true);
    // Re-authorize ONLY wsActive (so wsRevoked remains revoked and wsReauth remains reauthRequired=true, paused=true).
    store.reauthorizeWorkspace(wsActive.workspaceId, fxActive.root);
    const snapBefore = store.listProjectSnapshots(wsActive.workspaceId).at(-1);
    assert.ok(snapBefore);

    reconciler.closeAll();
    reconciler = null;
    store.close();
    store = null;

    // Directly downgrade the stored snapshot row in SQLite to exact Candidate #2 (`p2.1a-eval-v1`) misclassified output,
    // keeping identical fingerprint, files, HEAD, and authorization!
    const oldWrongOverview = structuredClone(snapBefore.overview);
    oldWrongOverview.stage.stageId = 'P1-candidate-3-awaiting-owner';
    oldWrongOverview.stage.title = 'P1 候选 #3 独立复验通过，待负责人裁决';
    oldWrongOverview.stage.summary = 'P1 候选 #3 rev 2 已通过独立复验（ACCEPT），当前停在负责人裁决之前，尚未归档或合入主线，P2 未启动。';
    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare('UPDATE project_snapshots SET evaluator_version = ?, overview_json = ? WHERE workspace_id = ?')
      .run('p2.1a-eval-v1', JSON.stringify(oldWrongOverview), wsActive.workspaceId);
    rawDb
      .prepare('UPDATE project_snapshots SET evaluator_version = ? WHERE workspace_id IN (?, ?)')
      .run('p2.1a-eval-v1', wsReauth.workspaceId, wsRevoked.workspaceId);
    rawDb.prepare("UPDATE meta SET value = 'p2.1a-eval-v1' WHERE key = 'project_evaluator_version'").run();
    rawDb.close();

    // Reopen with upgraded evaluator -> startAllActive() MUST correct wsActive WITHOUT touching files, HEAD, or auth,
    // AND MUST NOT re-enable wsRevoked or wsReauth!
    assert.notEqual(PROJECT_EVALUATOR_VERSION, 'p2.1a-eval-v1', 'Candidate #3 must bump PROJECT_EVALUATOR_VERSION');
    store = new TraceDeskStore(dbPath);
    reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });
    reconciler.startAllActive();

    const snapsAfterUpgrade = store.listProjectSnapshots(wsActive.workspaceId);
    assert.equal(snapsAfterUpgrade.length, 2, 'Upgrade must preserve old snapshot #1 and append corrected snapshot #2');
    assert.equal(snapsAfterUpgrade[0].evaluatorVersion, 'p2.1a-eval-v1');
    assert.equal(snapsAfterUpgrade[0].overview.stage.stageId, 'P1-candidate-3-awaiting-owner');
    assert.equal(snapsAfterUpgrade[1].evaluatorVersion, PROJECT_EVALUATOR_VERSION);
    assert.equal(snapsAfterUpgrade[1].fingerprint, snapsAfterUpgrade[0].fingerprint, 'Input fingerprint unchanged');
    assert.equal(snapsAfterUpgrade[1].overview.versionContext.localHead, headActive);
    assert.match(snapsAfterUpgrade[1].overview.stage.title, /P2\.1-A.*候选\s*#2/);
    assert.ok(snapsAfterUpgrade[1].overview.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value.startsWith('f746bc5')));

    // Historical evidence blob on Snapshot #1 remains readable & intact!
    const evSnap1 = store.getProjectSnapshotEvidence({
      workspaceId: wsActive.workspaceId,
      snapshotId: snapsAfterUpgrade[0].id,
      relativePath: 'docs/CURRENT_HANDOFF.md',
    });
    assert.equal(evSnap1.readable, true);
    assert.match(evSnap1.contentPreview ?? '', /P2\.1-A 候选 #2/);

    // Consecutive refreshes MUST NOT add duplicate snapshots!
    const r2 = reconciler.reconcileNow(wsActive.workspaceId, 'manual');
    const r3 = reconciler.reconcileNow(wsActive.workspaceId, 'timer');
    assert.equal(r2.added, false);
    assert.equal(r3.added, false);
    assert.equal(store.listProjectSnapshots(wsActive.workspaceId).length, 2);

    // Revoked & reauthRequired workspaces MUST NOT be re-enabled or re-evaluated!
    assert.equal(store.getWorkspace(wsRevoked.workspaceId).revoked, true);
    assert.equal(store.getWorkspace(wsReauth.workspaceId).reauthRequired, true);
    assert.equal(store.getWorkspace(wsReauth.workspaceId).paused, true);
    assert.equal(store.listProjectSnapshots(wsReauth.workspaceId).at(-1).evaluatorVersion, 'p2.1a-eval-v1');
  } finally {
    reconciler?.closeAll();
    store?.close();
    fxActive.dispose();
    fxRevoked.dispose();
    fxReauth.dispose();
    dbDir.dispose();
  }
});

test('P2A-14 · 独立复验 C3 rev 1 四项缺陷回归（H-C3-1 演进补验/退回措辞与长行、H-C3-2 三级标题冲突与数据保真、M-C3-1 替代归档基线标题、L-C3-1 基线提交不劫持受测提交）', () => {
  const evalMd = (md) => {
    const fx = createTempDir('td-p2-c3r2-');
    try {
      writeFixtureFiles(fx.root, { 'docs/CURRENT_HANDOFF.md': md });
      const prev = previewProjectScope(fx.root);
      const r = readProjectScopeDoubleCheck(
        fx.root,
        fx.root,
        makeProjectScope(prev, { profile: 'tracedesk', allowedPaths: ['docs/CURRENT_HANDOFF.md'], allowGit: false }),
      );
      assert.equal(r.ok, true);
      return evaluateProjectBatch(r.batch, 'TraceDesk C3r2', 'synthetic_sample');
    } finally {
      fx.dispose();
    }
  };

  // H-C3-1a (B1): H1 omits candidate #, C2 uses "负责人要求补验", C3 is latest active -> MUST show C3 & 5f00b5f, NOT C2!
  {
    const ov = evalMd(`# TraceDesk 当前交接｜P2.1-A 最终收尾，待负责人裁决

## P2.1-A 当前状态与停点（待负责人裁决）

- **候选演进（候选 #1 → #2 → #3）**：
  - **候选 #1（本地提交 \`e78d4b1\`，独立复验退回 \`REJECT\`）**：首轮退回。
  - **候选 #2（本地提交 \`f746bc5\`，独立复验 \`ACCEPT\`，负责人要求补验）**：定向补验发现三版自识别问题。
  - **候选 #3（本地提交 \`5f00b5f\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：修复并补验通过。
`);
    assert.equal(ov.hasBlockingConflict, false);
    assert.equal(ov.stage.stageId, 'P2.1-A-candidate-3-awaiting-owner');
    assert.match(ov.stage.title, /P2\.1-A\s*候选\s*#3/);
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '5f00b5f'));
  }

  // H-C3-1b (D1.3/D1.4/D1.5/B2/B4): Owner rulings ("负责人裁决补验", "负责人裁决退回", "负责人退回", "后由候选 #3 补充修复") & >100-char bullet
  for (const c2Note of [
    '本地提交 `f746bc5`，独立复验通过，但负责人裁决补验后转入下一候选',
    '本地提交 `f746bc5`，负责人裁决退回',
    '本地提交 `f746bc5`，负责人退回',
    '本地提交 `f746bc5`，定向补验发现三版自识别问题，后由候选 #3 补充修复',
    `本地提交 \`f746bc5\`，${'这是一段超过一百字符的详细背景说明用于验证不会因为前一百字符截断而遗漏退回标记'.repeat(3)}，最终已退回`,
  ]) {
    const ov = evalMd(`# TraceDesk 当前交接｜P2.1-A 候选 #3 独立复验通过，待负责人裁决

## P2.1-A 当前状态与停点（待负责人裁决）

- **候选 #2（${c2Note}）**：保留历史证据。
- **候选 #3（本地提交 \`5f00b5f\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：修复全部缺陷。

## 下一项操作与停点

1. 请项目负责人对 P2.1-A 候选 #3（代码 \`5f00b5f\`）决定接受、补验或退回。
`);
    assert.equal(ov.hasBlockingConflict, false, `false conflict for C2 note: ${c2Note}`);
    assert.equal(ov.stage.stageId, 'P2.1-A-candidate-3-awaiting-owner');
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '5f00b5f'));
  }

  // H-C3-2a (B3): Level-3 subsection declaring same-candidate REJECT MUST trigger H1-vs-body conflict!
  {
    const ov = evalMd(`# TraceDesk 当前交接｜P2.1-A 候选 #3 独立复验通过，待负责人裁决

## P2.1-A 当前状态与停点

### 独立复验结果

- **候选 #3（本地提交 \`5f00b5f\`，独立复验退回 \`REJECT\`）**：发现阻断缺陷。
`);
    assert.equal(ov.hasBlockingConflict, true);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
  }

  // H-C3-2b (D2.3): Level-3 subsections preserve tested_commit and stopPoints!
  {
    const ov = evalMd(`# TraceDesk 当前交接｜P2.1-A 候选 #2 独立复验通过，待负责人裁决

## P2.1-A 当前状态与停点（待负责人裁决）

### 候选 #2 进展

- 冻结代码 \`d00d123\`，独立复验结论 \`ACCEPT\`。

### 停点

- 严禁未经授权合入 main。
`);
    assert.equal(ov.hasBlockingConflict, false);
    assert.equal(ov.stage.stageId, 'P2.1-A-candidate-2-awaiting-owner');
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === 'd00d123'));
    assert.ok(ov.stopPoints.some((s) => s.text.includes('严禁未经授权合入 main')));
  }

  // M-C3-1 (D2.4): Alternate historical archive heading "## P1 已归档基线" must NOT cause false conflict!
  {
    const ov = evalMd(`# TraceDesk 当前交接｜P2.1-A 候选 #3 独立复验通过，待负责人裁决

## P2.1-A 当前状态与停点（待负责人裁决）

- **候选 #3（本地提交 \`5f00b5f\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：等待裁决。

## P1 已归档基线（候选 #3 rev 2 · \`35ba83a\`）

负责人已接受 P1 候选 #3 rev 2（代码 \`8eb7e6b\`）并合入 \`main\`（\`35ba83a\`）。
`);
    assert.equal(ov.hasBlockingConflict, false);
    assert.equal(ov.stage.stageId, 'P2.1-A-candidate-3-awaiting-owner');
    assert.ok(ov.stage.stages.some((s) => s.stageId === 'P1' && s.status === 'limited_scope'));
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'signoff_commit' && i.value === '35ba83a'));
  }

  // L-C3-1 (B6): Earlier baseline commit mention MUST NOT hijack active candidate tested_commit!
  {
    const ov = evalMd(`# TraceDesk 当前交接｜P2.1-A 候选 #3 独立复验通过，待负责人裁决

## P2.1-A 当前状态与停点（待负责人裁决）

- 本轮基于 P1 归档基线（代码提交 \`8eb7e6b\`）进行扩展，等待负责人最终裁决。
- **候选 #3（本地提交 \`5f00b5f\`，独立复验结论 \`ACCEPT\`，待负责人裁决）**：修复并补验通过。
`);
    assert.equal(ov.hasBlockingConflict, false);
    assert.equal(ov.stage.stageId, 'P2.1-A-candidate-3-awaiting-owner');
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '5f00b5f'));
    assert.equal(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '8eb7e6b'), false);
  }
});

test('P2A-15 · 最终交接 e07dd03 历史退回归属与修订保真、同号修订正反冲突与非冲突对照，以及 E6/E4 交集回归', () => {
  const realHandoff = execFileSync('git', ['show', `${PINNED_REFS.tracedesk.p21aC3r2Handoff}:docs/CURRENT_HANDOFF.md`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const realMem = execFileSync('git', ['show', `${PINNED_REFS.tracedesk.p21aC3r2Handoff}:docs/PROJECT_MEMORY.md`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  const evalTraceDeskFiles = (handoffText, label = 'TraceDesk e07dd03') => {
    const fx = createTempDir('td-p2-c3r3-');
    try {
      writeFixtureFiles(fx.root, {
        'docs/CURRENT_HANDOFF.md': handoffText,
        'docs/PROJECT_MEMORY.md': realMem,
      });
      const prev = previewProjectScope(fx.root);
      const r = readProjectScopeDoubleCheck(
        fx.root,
        fx.root,
        makeProjectScope(prev, {
          profile: 'tracedesk',
          allowedPaths: ['docs/CURRENT_HANDOFF.md', 'docs/PROJECT_MEMORY.md'],
          allowGit: false,
        }),
      );
      assert.equal(r.ok, true);
      return evaluateProjectBatch(r.batch, label, 'real_project');
    } finally {
      fx.dispose();
    }
  };

  // 1. Real e07dd03: current is P2.1-A #3 rev 2 (38c0a4e), P1 archived (35ba83a, 8eb7e6b),
  //    historical rejections MUST be P2.1-A #1 (e78d4b1), P2.1-A #2 (f746bc5), P2.1-A #3 rev 1 (5f00b5f) — NEVER P1!
  {
    const ov = evalTraceDeskFiles(realHandoff, 'TraceDesk e07dd03 real');
    assert.equal(ov.hasBlockingConflict, false);
    assert.equal(ov.stage.status, 'awaiting_owner');
    assert.equal(ov.stage.stageId, 'P2.1-A-candidate-3-awaiting-owner');
    assert.match(ov.stage.title, /P2\.1-A\s*候选\s*#3\s*rev\s*2/);
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '38c0a4e'));
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'signoff_commit' && i.value === '35ba83a' && i.note.includes('8eb7e6b')));
    assert.ok(ov.stage.summary.includes('P2.1-A 候选 #1 (e78d4b1)'), `summary missing A #1: ${ov.stage.summary}`);
    assert.ok(ov.stage.summary.includes('P2.1-A 候选 #2 (f746bc5)'), `summary mislabeled A #2: ${ov.stage.summary}`);
    assert.ok(ov.stage.summary.includes('P2.1-A 候选 #3 rev 1 (5f00b5f)'), `summary mislabeled or dropped rev 1: ${ov.stage.summary}`);
    assert.equal(ov.stage.summary.includes('P1 候选 #2 (f746bc5)'), false);
    assert.equal(ov.stage.summary.includes('P1 候选 #3 (5f00b5f)'), false);
    const histGap = ov.gaps.find((g) => g.id === 'tracedesk:historical-rejections');
    assert.ok(histGap);
    assert.ok(histGap.reason.includes('P2.1-A 候选 #1 (e78d4b1)'));
    assert.ok(histGap.reason.includes('P2.1-A 候选 #2 (f746bc5)'), `histGap mislabeled A #2: ${histGap.reason}`);
    assert.ok(histGap.reason.includes('P2.1-A 候选 #3 rev 1 (5f00b5f)'), `histGap mislabeled A #3 rev 1: ${histGap.reason}`);
    assert.equal(histGap.reason.includes('P1 候选 #2 (f746bc5)'), false);
    assert.equal(histGap.reason.includes('P1 候选 #3 rev 1 (5f00b5f)'), false);
    const soakGap = ov.gaps.find((g) => g.id === 'tracedesk:c2-soak-boundary');
    assert.ok(soakGap && soakGap.reason.includes('P1 候选 #2') && soakGap.reason.includes('b4cc808'));
  }

  // 2A. Synthetic forward conflict: ONLY Line 1 H1 rev 2 -> rev 1; body/meta/table/next unchanged -> MUST block & NOT stitch rev 1 + 38c0a4e!
  {
    const lines = realHandoff.split(/\r?\n/);
    assert.match(lines[0], /rev 2/);
    lines[0] = lines[0].replace('rev 2', 'rev 1');
    const ov = evalTraceDeskFiles(lines.join('\n'), 'e07dd03 H1 rev1 conflict');
    assert.equal(ov.hasBlockingConflict, true);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.equal(ov.stage.stageId, null);
    assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker' && g.reason.includes('rev 1') && g.reason.includes('rev 2')));
    assert.ok(ov.confirmationPrompts.length >= 1);
    assert.equal(ov.nextSteps[0]?.kind, 'blocked_prerequisite');
    assert.equal(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.label.includes('rev 1') && i.value === '38c0a4e'), false);
  }

  // 2B. Synthetic reverse conflicts: H1 stays rev 2; ONLY body current candidate (L12+L67, OR L12 alone, OR L3+L12+L13+L67) changed rev 2 -> rev 1!
  {
    // Variant 2B-1: L12 active bullet only changed rev 2 -> rev 1
    const bodyOnlyL12 = realHandoff.replace(
      '- **候选 #3 rev 2（本地提交 `38c0a4e`',
      '- **候选 #3 rev 1（本地提交 `38c0a4e`',
    );
    const ov1 = evalTraceDeskFiles(bodyOnlyL12, 'e07dd03 L12 rev1 conflict');
    assert.equal(ov1.hasBlockingConflict, true);
    assert.equal(ov1.stage.status, 'ambiguous');
    assert.ok(ov1.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
    assert.ok(ov1.confirmationPrompts.length >= 1);
    assert.equal(ov1.nextSteps[0]?.kind, 'blocked_prerequisite');

    // Variant 2B-2: L12 + L67 changed rev 2 -> rev 1 while H1 stays rev 2
    const bodyL12L67 = bodyOnlyL12.replace(
      /P2\.1-A 候选 #3 rev 2（冻结代码 `38c0a4e`/g,
      'P2.1-A 候选 #3 rev 1（冻结代码 `38c0a4e`',
    );
    const ov2 = evalTraceDeskFiles(bodyL12L67, 'e07dd03 L12+L67 rev1 conflict');
    assert.equal(ov2.hasBlockingConflict, true);
    assert.equal(ov2.stage.status, 'ambiguous');
    assert.ok(ov2.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
    assert.equal(ov2.nextSteps[0]?.kind, 'blocked_prerequisite');

    // Variant 2B-3: L67 next-steps only changed rev 2 -> rev 1 while H1 & L12 stay rev 2
    const bodyOnlyL67 = realHandoff.replace(
      /P2\.1-A 候选 #3 rev 2（冻结代码 `38c0a4e`/g,
      'P2.1-A 候选 #3 rev 1（冻结代码 `38c0a4e`',
    );
    const ov3 = evalTraceDeskFiles(bodyOnlyL67, 'e07dd03 L67 rev1 conflict');
    assert.equal(ov3.hasBlockingConflict, true);
    assert.equal(ov3.stage.status, 'ambiguous');
    assert.ok(ov3.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
  }

  // 2C. Non-conflict control: H1 omits rev 2 while body/meta/table agree on rev 2 & history mentions rev 1 -> NO false conflict!
  {
    const lines = realHandoff.split(/\r?\n/);
    lines[0] = lines[0].replace(' rev 2', '');
    const ov = evalTraceDeskFiles(lines.join('\n'), 'e07dd03 H1 omit rev');
    assert.equal(ov.hasBlockingConflict, false);
    assert.equal(ov.stage.status, 'awaiting_owner');
    assert.match(ov.stage.title, /P2\.1-A\s*候选\s*#3\s*rev\s*2/);
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '38c0a4e'));
  }

  // 2D. Non-conflict control: Next-steps omits rev 2 while H1 & body say rev 2 -> NO false conflict!
  {
    const nextOmitRev = realHandoff.replace(
      '决定对 P2.1-A 候选 #3 rev 2（冻结代码 `38c0a4e`',
      '决定对 P2.1-A 候选 #3（冻结代码 `38c0a4e`',
    );
    const ov = evalTraceDeskFiles(nextOmitRev, 'e07dd03 next omit rev');
    assert.equal(ov.hasBlockingConflict, false);
    assert.equal(ov.stage.status, 'awaiting_owner');
    assert.match(ov.stage.title, /P2\.1-A\s*候选\s*#3\s*rev\s*2/);
  }

  // 3. E6 intersection: stale H1 待负责人裁决 + active body bare 负责人裁决退回 -> MUST escalate to blocking conflict!
  {
    const e6Doc = `# TraceDesk 当前交接｜P2.1-A 候选 #3 rev 2 独立复验通过，待负责人裁决

## P2.1-A 当前状态与停点

- **候选 #3 rev 2（本地提交 \`38c0a4e\`，负责人裁决退回）**：发现新增边界缺陷，退回修改。
`;
    const ov = evalTraceDeskFiles(e6Doc, 'E6 bare owner reject conflict');
    assert.equal(ov.hasBlockingConflict, true);
    assert.equal(ov.stage.status, 'ambiguous');
    assert.ok(ov.gaps.some((g) => g.kind === 'cross_source_conflict' && g.severity === 'blocker'));
    assert.equal(ov.nextSteps[0]?.kind, 'blocked_prerequisite');
  }

  // 4. E4 intersection: unconventional ### 候选 #2 历史退回 placed above ### 候选 #3 待负责人裁决 -> MUST NOT false-conflict!
  {
    const e4Doc = `# TraceDesk 当前交接｜P2.1-A 候选 #3 独立复验通过，待负责人裁决

## P2.1-A 当前状态与停点（待负责人裁决）

### 候选 #2 历史退回

- 本地提交 \`f746bc5\`，定向补验退回。

### 候选 #3 待负责人裁决

- 本地提交 \`38c0a4e\`，独立复验结论 \`ACCEPT\`，待负责人裁决。

## 下一项操作与停点

1. 请项目负责人对 P2.1-A 候选 #3（代码 \`38c0a4e\`）决定接受、补验或退回。
`;
    const ov = evalTraceDeskFiles(e4Doc, 'E4 historical H3 above active H3');
    assert.equal(ov.hasBlockingConflict, false);
    assert.equal(ov.stage.status, 'awaiting_owner');
    assert.equal(ov.stage.stageId, 'P2.1-A-candidate-3-awaiting-owner');
    assert.ok(ov.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === '38c0a4e'));
    const histGap = ov.gaps.find((g) => g.id === 'tracedesk:historical-rejections');
    assert.ok(histGap && histGap.reason.includes('P2.1-A 候选 #2') && histGap.reason.includes('f746bc5'));
  }
});

test('P2A-16 · 旧库评估器升级（rev 2 p2.1a-eval-v2 → rev 3 p2.1a-eval-v3）：e07dd03 同材料同 HEAD 纠偏历史退回归属，不重复新增且不恢复撤权/待重授权工作区', () => {
  assert.notEqual(PROJECT_EVALUATOR_VERSION, 'p2.1a-eval-v2', 'Candidate #3 rev 3 must bump PROJECT_EVALUATOR_VERSION past p2.1a-eval-v2');
  const fxActive = createTempDir('td-p2-r2r3-act-');
  const fxRevoked = createTempDir('td-p2-r2r3-rev-');
  const fxReauth = createTempDir('td-p2-r2r3-reauth-');
  const dbDir = createTempDir('td-p2-r2r3-db-');
  let store = null;
  let reconciler = null;
  try {
    const revE07 = {
      'docs/CURRENT_HANDOFF.md': execFileSync('git', ['show', `${PINNED_REFS.tracedesk.p21aC3r2Handoff}:docs/CURRENT_HANDOFF.md`], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
      'docs/PROJECT_MEMORY.md': execFileSync('git', ['show', `${PINNED_REFS.tracedesk.p21aC3r2Handoff}:docs/PROJECT_MEMORY.md`], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
      'README.md': execFileSync('git', ['show', `${PINNED_REFS.tracedesk.p21aC3r2Handoff}:README.md`], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
    };
    writeFixtureFiles(fxActive.root, revE07);
    writeFixtureFiles(fxRevoked.root, revE07);
    writeFixtureFiles(fxReauth.root, revE07);
    const headActive = initGitFixture(fxActive.root, 'seed e07dd03');

    const dbPath = join(dbDir.root, 'r2-to-r3.sqlite');
    store = new TraceDeskStore(dbPath);
    reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });

    const prevAct = previewProjectScope(fxActive.root);
    const wsActive = store.authorizeProjectWorkspace({
      rootPath: fxActive.root,
      label: 'TraceDesk R2->R3 Active',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevAct.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: true },
    });
    const wsRevoked = store.authorizeProjectWorkspace({
      rootPath: fxRevoked.root,
      label: 'TraceDesk R2->R3 Revoked',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevAct.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });
    const wsReauth = store.authorizeProjectWorkspace({
      rootPath: fxReauth.root,
      label: 'TraceDesk R2->R3 Reauth',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevAct.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });

    reconciler.reconcileNow(wsActive.workspaceId, 'start');
    reconciler.reconcileNow(wsRevoked.workspaceId, 'start');
    reconciler.reconcileNow(wsReauth.workspaceId, 'start');

    const bk = store.createAndVerifyBackup(join(dbDir.root, 'backups'), '0.2.0-p2.1a', null);
    store.revokeWorkspace(wsRevoked.workspaceId, true);
    assert.equal(store.restoreFromVerifiedBackup(bk.backupPath, bk.manifestPath).ok, true);
    store.reauthorizeWorkspace(wsActive.workspaceId, fxActive.root);

    const snapBefore = store.listProjectSnapshots(wsActive.workspaceId).at(-1);
    assert.ok(snapBefore);
    reconciler.closeAll();
    reconciler = null;
    store.close();
    store = null;

    // Downgrade DB rows to exact frozen rev 2 (`p2.1a-eval-v2`) output on e07dd03 (mislabeled P1 #2 / P1 #3)!
    const oldRev2Overview = structuredClone(snapBefore.overview);
    oldRev2Overview.stage.summary =
      'P2.1-A 候选 #3 rev 2（代码 38c0a4e）已通过独立复验（ACCEPT），当前停在负责人裁决之前。 P1 已归档（35ba83a）。 历史退回：P2.1-A 候选 #1 (e78d4b1)、P1 候选 #2 (f746bc5)、P1 候选 #3 (5f00b5f)。';
    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare('UPDATE project_snapshots SET evaluator_version = ?, overview_json = ? WHERE workspace_id = ?')
      .run('p2.1a-eval-v2', JSON.stringify(oldRev2Overview), wsActive.workspaceId);
    rawDb
      .prepare('UPDATE project_snapshots SET evaluator_version = ? WHERE workspace_id IN (?, ?)')
      .run('p2.1a-eval-v2', wsRevoked.workspaceId, wsReauth.workspaceId);
    rawDb.prepare("UPDATE meta SET value = 'p2.1a-eval-v2' WHERE key = 'project_evaluator_version'").run();
    rawDb.close();

    // Reopen with rev 3 evaluator -> MUST keep Snap #1 verbatim & append corrected Snap #2 ONCE!
    store = new TraceDeskStore(dbPath);
    reconciler = new WorkspaceReconciler(store, { notificationsEnabled: false });
    reconciler.startAllActive();

    const snaps = store.listProjectSnapshots(wsActive.workspaceId);
    assert.equal(snaps.length, 2);
    assert.equal(snaps[0].evaluatorVersion, 'p2.1a-eval-v2');
    assert.ok(snaps[0].overview.stage.summary.includes('P1 候选 #2 (f746bc5)'));
    assert.equal(snaps[1].evaluatorVersion, PROJECT_EVALUATOR_VERSION);
    assert.equal(snaps[1].fingerprint, snaps[0].fingerprint);
    assert.equal(snaps[1].overview.versionContext.localHead, headActive);
    assert.ok(snaps[1].overview.stage.summary.includes('P2.1-A 候选 #2 (f746bc5)'));
    assert.ok(snaps[1].overview.stage.summary.includes('P2.1-A 候选 #3 rev 1 (5f00b5f)'));
    assert.equal(snaps[1].overview.stage.summary.includes('P1 候选 #2 (f746bc5)'), false);

    // Consecutive refreshes must NOT duplicate!
    assert.equal(reconciler.reconcileNow(wsActive.workspaceId, 'manual').added, false);
    assert.equal(reconciler.reconcileNow(wsActive.workspaceId, 'timer').added, false);
    assert.equal(store.listProjectSnapshots(wsActive.workspaceId).length, 2);

    // Revoked & reauthRequired MUST remain untouched!
    assert.equal(store.getWorkspace(wsRevoked.workspaceId).revoked, true);
    assert.equal(store.getWorkspace(wsReauth.workspaceId).reauthRequired, true);
    assert.equal(store.getWorkspace(wsReauth.workspaceId).paused, true);
    assert.equal(store.listProjectSnapshots(wsReauth.workspaceId).at(-1).evaluatorVersion, 'p2.1a-eval-v2');
  } finally {
    reconciler?.closeAll();
    store?.close();
    fxActive.dispose();
    fxRevoked.dispose();
    fxReauth.dispose();
    dbDir.dispose();
  }
});

test('P2A-17 · TraceDesk evidenceSections 提取 tested_commit 与 Genesis 泛化阶段冲突/不误标 signoff_commit', (t) => {
  // 1. TraceDesk `## 依据与核对（对应代码 <hash>）` MUST populate tested_commit!
  const tdFx = createTempDir('td-evidence-sec-');
  t.after(() => tdFx.dispose());
  const codeHash = '6d3b56542dbb0017fdf76d954f392858f45a0f5e';
  writeFixtureFiles(tdFx.root, {
    'docs/CURRENT_HANDOFF.md': [
      '# TraceDesk 当前交接｜P2.1-B 开发中',
      '',
      '## 当前状态',
      '- 当前状态：P2.1-B 开发中。负责人尚未作阶段验收决定。',
      '',
      `## 依据与核对（对应代码 \`${codeHash}\`）`,
      '- 开发者已运行本机核对。',
      '',
      '## 下一项操作与停点',
      '1. 下一责任角色为项目负责人。',
      '',
    ].join('\n'),
    'README.md': '# TraceDesk\n',
  });
  const tdPrev = previewProjectScope(tdFx.root);
  const tdRead = readProjectScopeDoubleCheck(
    tdFx.root,
    tdFx.root,
    makeProjectScope(tdPrev, { profile: 'tracedesk', allowGit: false }),
  );
  assert.equal(tdRead.ok, true);
  const tdOv = evaluateProjectBatch(tdRead.batch, 'TraceDesk', 'real_project');
  assert.ok(
    tdOv.versionContext.identities.some((i) => i.role === 'tested_commit' && i.value === codeHash),
    `Expected tested_commit=${codeHash} from evidenceSections heading`,
  );

  // 2. Genesis: M2.6 passed WITHOUT explicit signoff commit in handoff MUST NOT attribute localHead as signoff_commit!
  const gFx = createTempDir('td-gen-signoff-');
  t.after(() => gFx.dispose());
  const gFiles = buildSyntheticGenesisFiles('m3_open');
  gFiles['docs/CURRENT_HANDOFF.md'] = gFiles['docs/CURRENT_HANDOFF.md'].replace(
    /以\s*`[0-9a-f]+`\s*的签署状态为准[。.]?/g,
    '后续文档更新。',
  );
  writeFixtureFiles(gFx.root, gFiles);
  const headOid = initGitFixture(gFx.root, 'later non-signoff commit');
  const gPrev = previewProjectScope(gFx.root);
  const gRead = readProjectScopeDoubleCheck(gFx.root, gFx.root, makeProjectScope(gPrev, { allowGit: true }));
  assert.equal(gRead.ok, true);
  const gOv = evaluateProjectBatch(gRead.batch, 'Genesis', 'synthetic_sample');
  assert.equal(gOv.versionContext.localHead, headOid);
  assert.equal(
    gOv.versionContext.identities.some((i) => i.role === 'signoff_commit' && i.value === headOid),
    false,
    'Later non-signoff localHead MUST NOT be fabricated as signoff_commit',
  );

  // 3. Genesis generalized conflict detection beyond M2.6/M3 (e.g., M3.1)!
  const gConflictFx = createTempDir('td-gen-m31-');
  t.after(() => gConflictFx.dispose());
  const cFiles = buildSyntheticGenesisFiles('m3_open');
  cFiles['docs/ARCHITECTURE.md'] = cFiles['docs/ARCHITECTURE.md'].replace(
    '| M3 | M2.6 | 开发中 | — |',
    '| M3 | M2.6 | 通过 | [aaaaaaa](reviews/M3.md) |\n| M3.1 | M3 | 未启动 | — |',
  );
  cFiles['docs/CURRENT_HANDOFF.md'] = '# Genesis 当前交接｜已进入 M3.1 接触与摩擦\n\n已进入 M3.1 阶段开发。\n';
  writeFixtureFiles(gConflictFx.root, cFiles);
  const cPrev = previewProjectScope(gConflictFx.root);
  const cRead = readProjectScopeDoubleCheck(gConflictFx.root, gConflictFx.root, makeProjectScope(cPrev, { allowGit: false }));
  assert.equal(cRead.ok, true);
  const cOv = evaluateProjectBatch(cRead.batch, 'Genesis-M31', 'synthetic_sample');
  assert.equal(cOv.hasBlockingConflict, true);
  assert.ok(cOv.gaps.some((g) => g.id === 'genesis:handoff-ahead-m3.1'));
});
