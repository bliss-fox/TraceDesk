import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * P2.1-B Frozen Acceptance Expectations & Self-Contained Multi-Worktree Synthetic Fixtures.
 *
 * Written BEFORE implementation per P2.1-B Section 6:
 * "六、先冻结可验收的样本，再实施。固定公开材料与隔离合成副本分开标识，
 *  不要求用户授权所有真实位置，不向公共仓库写真实路径、原包、私人材料或数据库。
 *  不得依赖开发者本机目录才能跑测试。"
 *
 * All multi-worktree repos are created in isolated OS temporary directories and cleaned up
 * by `dispose()`. Public TraceDesk Git commit replay uses only git objects already in the
 * repository under test (never any machine-specific worktree path).
 */

export const P2B_BASELINE_REFS = {
  tracedesk: {
    p1Archived: '35ba83a379728e5626736be8071fc01a0e7e5210',
    p21aC1Code: 'e78d4b1',
    agentsWorkflowMain: 'e5cabc7',
    p21aC3r3Code: '39aa927a825a963f572952219015ec74786ae11a',
    p21aC3r3Merge: '729712f',
    p21aC3r3Handoff: '8390759',
    p21aC3r3Archive: '95d83c442ab3a3fc71dc42b7c3e93f3c51a6178f',
    olderBranchPoint: 'ee1b0b055b483b4d44412fc419bfcc64a69a3b60',
    expectedClientTree: '040733cc282dec93687aea98828436f27ff467a2',
  },
};

export const P2B_EXPECTATIONS = {
  scenarioA_tracedeskHistory: {
    handoffIdenticalCodeDifferent: ['35ba83a', 'e78d4b1'],
    mainVsTargets: [
      { target: '39aa927', mainOnly: 1, targetOnly: 7 },
      { target: '729712f', mainOnly: 0, targetOnly: 8 },
      { target: '8390759', mainOnly: 0, targetOnly: 9 },
      { target: '95d83c4', mainOnly: 0, targetOnly: 10 },
    ],
    afterFastForward: { mainOnly: 0, targetOnly: 0 },
    sharedClientTree: '040733cc282dec93687aea98828436f27ff467a2',
    preserveSoakScopeOnlyP1C2: true,
    preserveAFormatBoundaries: true,
  },
  scenarioB_sameCommitDifferentDeliveryLocation: {
    totalWorktrees: 6,
    currentCommitTrees: 2,
    olderTrees: 4,
    olderBehindMain: 18,
    expectedMatchedPackageTypes: ['release', 'test_build'],
    mustNotClaimMachineWideUnique: true,
    mainTreeHasPackage: false,
    implTreeHasPackage: true,
  },
  scenarioC_genesisSevenTrees: {
    workflowMode: 'main_single_writer',
    totalWorktrees: 7,
    containedOlderTrees: 5,
    specialBranchName: 'ai-01',
    specialBranchOnlyCount: 1,
    mustNotCreateDevTaskForM3: true,
    mustNotForceTaskBranch: true,
  },
  scenarioD_replayDeltaSingleTree: {
    identicalExperimentsTreeAcrossThreeCommits: true,
    fourProbesKeepHistoricalEvidence: true,
    fourOrderReportIsSuggestionOnly: true,
    ruleExamplesCreateZeroTasksOrDeliveries: true,
  },
};

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'TraceDesk P2B Fixture',
  GIT_AUTHOR_EMAIL: 'p2b-fixture@example.invalid',
  GIT_COMMITTER_NAME: 'TraceDesk P2B Fixture',
  GIT_COMMITTER_EMAIL: 'p2b-fixture@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

export function gitRun(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

export function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

export function createTempWorkspaceRoot(prefix = 'td-p2b-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  return {
    base,
    dispose() {
      rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    },
  };
}

/**
 * Scenario B (Primary First Experience):
 * 6 worktrees in one repo instance:
 * - mainWorktree & implWorktree at IDENTICAL latest HEAD (clean Git status on both!)
 * - 4 older worktrees at a commit 18 commits behind main (mainOnly=18, targetOnly=0)
 * - Handoff & delivery manifest declare 4 artifacts (2 release + 2 test_build)
 * - mainWorktree does NOT have the package files at those paths
 * - implWorktree HAS all 4 files with exact matching SHA-256!
 */
export function createScenarioBFixture(options = {}) {
  const olderBehindCount = options.olderBehindCount ?? 18;
  const tmp = createTempWorkspaceRoot('td-p2b-scenB-');
  const mainRoot = join(tmp.base, 'main-tree');
  const implRoot = join(tmp.base, 'impl-tree');
  const olderRoots = [1, 2, 3, 4].map((i) => join(tmp.base, `old-tree-${i}`));

  mkdirSync(mainRoot, { recursive: true });
  gitRun(mainRoot, 'init', '-b', 'main');
  gitRun(mainRoot, 'config', 'core.autocrlf', 'false');

  // Initial base commit (represents ee1b0b0)
  writeFiles(mainRoot, {
    '.gitignore': 'client/out/\n',
    'README.md': '# TraceDesk Synthetic Scenario B\n',
    'AGENTS.md': [
      '# TraceDesk 跨 Agent 接手与维护约定',
      '',
      '## Codex、Antigravity 与 T3 的 Git 工作流',
      '- 每个可独立验收的功能从已核实的 `main` 建一条短期分支，例如 `codex/p2-1-b-worktrees`。',
      '- 一项任务同一时刻只有一名正式写入者，其他窗口可并行设计和只读复验。',
      '',
    ].join('\n'),
    'client/src/app.txt': 'v0\n',
  });
  gitRun(mainRoot, 'add', '-A');
  gitRun(mainRoot, 'commit', '-m', 'base commit');
  const olderCommit = gitRun(mainRoot, 'rev-parse', 'HEAD');

  // Create 4 older worktrees at olderCommit
  for (let i = 0; i < olderRoots.length; i++) {
    gitRun(mainRoot, 'worktree', 'add', '-b', `t3/old-${i + 1}`, olderRoots[i], olderCommit);
  }

  // Advance main by olderBehindCount commits so older trees are 18/0 behind!
  const relExeBytes = Buffer.from('SYNTHETIC_RELEASE_EXE_BINARY_C3R3_PAYLOAD_V1');
  const relAsarBytes = Buffer.from('SYNTHETIC_RELEASE_ASAR_ARCHIVE_C3R3_NO_BRIDGE_V1');
  const testExeBytes = Buffer.from('SYNTHETIC_TEST_EXE_BINARY_C3R3_PAYLOAD_V1');
  const testAsarBytes = Buffer.from('SYNTHETIC_TEST_ASAR_ARCHIVE_C3R3_WITH_BRIDGE_V1');

  const relExeSha = sha256Hex(relExeBytes).toUpperCase();
  const relAsarSha = sha256Hex(relAsarBytes).toUpperCase();
  const testExeSha = sha256Hex(testExeBytes).toUpperCase();
  const testAsarSha = sha256Hex(testAsarBytes).toUpperCase();

  let frozenCodeCommit = olderCommit;
  for (let step = 1; step <= olderBehindCount - 2; step++) {
    writeFiles(mainRoot, {
      'client/src/app.txt': `v${step}\n`,
    });
    gitRun(mainRoot, 'add', '-A');
    gitRun(mainRoot, 'commit', '-m', `advance ${step}`);
    if (step === olderBehindCount - 2) {
      frozenCodeCommit = gitRun(mainRoot, 'rev-parse', 'HEAD');
    }
  }

  // Commit N-1: verification handoff
  const handoffText = [
    '# TraceDesk 当前交接｜P2.1-A 已验收归档（候选 #3 rev 3）',
    '',
    `2026-12-20 · 第 4 版（P2.1-A 候选 #3 rev 3 代码 \`${frozenCodeCommit.slice(0, 7)}\`，负责人已限定接受归档）`,
    '',
    '## 负责人裁决与 P2.1-A 归档结论（2026-12-20）',
    '',
    `- **裁决**　负责人接受 P2.1-A 候选 #3 rev 3（代码提交 \`${frozenCodeCommit.slice(0, 7)}\`，独立复验结论 \`ACCEPT\`），完成 P2.1-A 阶段归档。`,
    '- **验收范围**　限定为 Windows 本地单用户离线环境。',
    '- **停点**　P2.1-A 验收归档后停止，P2.1-B 暂不启动功能开发。本次不发布二进制 Release。',
    '',
    `## P2.1-A 候选 #3 rev 3 隔离打包产物身份（对应代码 \`${frozenCodeCommit.slice(0, 7)}\`）`,
    '',
    '| 产物 | 路径 | SHA-256 |',
    '| --- | --- | --- |',
    `| P2.1-A 候选 #3 rev 3 正式发布可执行文件（无测试桥） | \`client/out/p2.1-a-c3r3-release/TraceDesk-win32-x64/TraceDesk.exe\` | \`${relExeSha}\` |`,
    `| P2.1-A 候选 #3 rev 3 正式发布应用归档（21 文件，无 test-control.js） | \`client/out/p2.1-a-c3r3-release/TraceDesk-win32-x64/resources/app.asar\` | \`${relAsarSha}\` |`,
    `| P2.1-A 候选 #3 rev 3 测试专用可执行文件（含命名管道桥） | \`client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/TraceDesk.exe\` | \`${testExeSha}\` |`,
    `| P2.1-A 候选 #3 rev 3 测试专用应用归档（22 文件） | \`client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar\` | \`${testAsarSha}\` |`,
    '',
    '## 下一项操作与停点',
    '',
    '1. **P2.1-A 已验收归档**　保留原始交接与旧包。',
    '2. **P2.1-B 前置停点（暂不启动功能开发）**　等待负责人指示。',
    '',
  ].join('\n');

  writeFiles(mainRoot, {
    'docs/CURRENT_HANDOFF.md': handoffText,
    'docs/PROJECT_MEMORY.md': '# TraceDesk 长期记忆\n\nP1 候选 #2 (`b4cc808`) 30 分钟长测仅属 P1 候选 #2。\n',
  });
  gitRun(mainRoot, 'add', '-A');
  gitRun(mainRoot, 'commit', '-m', 'docs(handoff): verification handoff');
  const handoffCommit = gitRun(mainRoot, 'rev-parse', 'HEAD');

  // Commit N: archive commit (main head = impl head)
  const manifestObj = {
    schemaVersion: 1,
    kind: 'tracedesk-delivery-manifest',
    taskId: 'P2.1-A',
    round: 'round-3',
    candidate: '候选 #3',
    revision: 'rev 3',
    ruleVersion: 'p2.1a-eval-v3',
    baselineCommit: olderCommit,
    frozenCodeCommit,
    integrationCommit: frozenCodeCommit,
    handoffCommit,
    workflowMode: 'short_task_branch',
    buildInputs: {
      sourceCommit: frozenCodeCommit,
      workingTreeScope: 'clean',
      config: 'electron-45.8.2-win32-x64-asar-fuses',
      dependencies: ['electron@45.8.2', 'node:sqlite@3.54.1'],
      targetPlatform: 'win32-x64',
      buildId: 'build-p21a-c3r3-01',
      builtAt: '2026-12-20T09:00:00Z',
    },
    artifacts: [
      {
        id: 'rel-exe',
        label: 'P2.1-A 候选 #3 rev 3 正式发布可执行文件',
        role: 'release_exe',
        packageType: 'release',
        relativePath: 'client/out/p2.1-a-c3r3-release/TraceDesk-win32-x64/TraceDesk.exe',
        expectedSha256: relExeSha.toLowerCase(),
        loadedBy: 'TraceDesk.exe (production fuses)',
      },
      {
        id: 'rel-asar',
        label: 'P2.1-A 候选 #3 rev 3 正式发布应用归档',
        role: 'release_asar',
        packageType: 'release',
        relativePath: 'client/out/p2.1-a-c3r3-release/TraceDesk-win32-x64/resources/app.asar',
        expectedSha256: relAsarSha.toLowerCase(),
        loadedBy: 'TraceDesk.exe (OnlyLoadAppFromAsar)',
      },
      {
        id: 'test-exe',
        label: 'P2.1-A 候选 #3 rev 3 测试专用可执行文件',
        role: 'test_exe',
        packageType: 'test_build',
        relativePath: 'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/TraceDesk.exe',
        expectedSha256: testExeSha.toLowerCase(),
        loadedBy: 'TraceDesk.exe (test pipe harness)',
      },
      {
        id: 'test-asar',
        label: 'P2.1-A 候选 #3 rev 3 测试专用应用归档',
        role: 'test_asar',
        packageType: 'test_build',
        relativePath: 'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar',
        expectedSha256: testAsarSha.toLowerCase(),
        loadedBy: 'TraceDesk.exe (test pipe harness)',
      },
    ],
    runs: [
      {
        project: 'TraceDesk',
        sourceNamespace: 'independent-verifier',
        runId: 'run-c3r3-01',
        batchId: 'batch-1',
        contentSha256: sha256Hex('c3r3-independent-accept-v1'),
        loadedArtifacts: [testExeSha.toLowerCase(), testAsarSha.toLowerCase()],
        verdict: 'pass',
        method: 'direct_run',
        forwardedBy: ['verifier-agent'],
        worktreeReusePermitted: false,
        scopeNote: '独立复验实测测试包 49/49 PASS',
      },
    ],
    ownerDecision: {
      status: 'accepted_limited',
      owner: '负责人',
      decidedAt: '2026-12-20T10:00:00Z',
      scopeNote: '限定为 Windows 本地单用户离线环境',
      expiresAt: null,
    },
  };

  writeFiles(mainRoot, {
    'docs/delivery-manifest.json': JSON.stringify(manifestObj, null, 2),
  });
  gitRun(mainRoot, 'add', '-A');
  gitRun(mainRoot, 'commit', '-m', 'docs: record owner acceptance and delivery manifest');
  const latestCommit = gitRun(mainRoot, 'rev-parse', 'HEAD');

  // Create implWorktree at EXACT SAME latestCommit (clean Git status on both!)
  gitRun(mainRoot, 'worktree', 'add', '-b', 't3/hi-1', implRoot, latestCommit);

  // Place ALL FOUR git-ignored binary package files ONLY in implRoot (NOT in mainRoot!)
  writeFiles(implRoot, {
    'client/out/p2.1-a-c3r3-release/TraceDesk-win32-x64/TraceDesk.exe': relExeBytes,
    'client/out/p2.1-a-c3r3-release/TraceDesk-win32-x64/resources/app.asar': relAsarBytes,
    'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/TraceDesk.exe': testExeBytes,
    'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar': testAsarBytes,
  });

  return {
    tmp,
    mainRoot,
    implRoot,
    olderRoots,
    olderCommit,
    frozenCodeCommit,
    handoffCommit,
    latestCommit,
    manifestPath: 'docs/delivery-manifest.json',
    hashes: {
      relExeSha: relExeSha.toLowerCase(),
      relAsarSha: relAsarSha.toLowerCase(),
      testExeSha: testExeSha.toLowerCase(),
      testAsarSha: testAsarSha.toLowerCase(),
    },
    dispose() {
      tmp.dispose();
    },
  };
}

/**
 * Scenario C (Genesis 7-worktree layout):
 * - Direct single-writer on `main` (`main_single_writer`), no forced task branch
 * - 5 older worktrees already contained in `main`
 * - 1 special branch `ai-01` diverged from `main` (mainOnly=88 or configurable, branchOnly=1)
 * - 5 distinct commit identities separated cleanly; M3 is 4 owner checks (no dev task fabricated!)
 */
export function createScenarioCFixture(options = {}) {
  const mainAheadOfSpecial = options.mainAheadOfSpecial ?? 12; // compact by default, supports 88 for exact replay
  const tmp = createTempWorkspaceRoot('td-p2b-scenC-');
  const mainRoot = join(tmp.base, 'genesis-main');
  const olderRoots = [1, 2, 3, 4, 5].map((i) => join(tmp.base, `genesis-old-${i}`));
  const specialRoot = join(tmp.base, 'genesis-ai-01');

  mkdirSync(mainRoot, { recursive: true });
  gitRun(mainRoot, 'init', '-b', 'main');
  gitRun(mainRoot, 'config', 'core.autocrlf', 'false');

  writeFiles(mainRoot, {
    'AGENTS.md': '# Genesis 开发约定\n\n采用主仓 `main` 直接单写模式；专项实验另约分支，不强制所有阶段建开发分支。\n',
    'src/sim.cpp': '// v0\n',
  });
  gitRun(mainRoot, 'add', '-A');
  gitRun(mainRoot, 'commit', '-m', 'genesis base');
  const baseCommit = gitRun(mainRoot, 'rev-parse', 'HEAD');

  // Create special branch ai-01 from baseCommit with 1 branch-only commit
  gitRun(mainRoot, 'worktree', 'add', '-b', 'ai-01', specialRoot, baseCommit);
  writeFiles(specialRoot, { 'docs/ai-experiment.md': '# AI-01 special experiment\n' });
  gitRun(specialRoot, 'add', '-A');
  gitRun(specialRoot, 'commit', '-m', 'ai-01 special commit');
  const specialCommit = gitRun(specialRoot, 'rev-parse', 'HEAD');

  // Create 5 older worktrees along main history (all contained in final main!)
  let productCommit = baseCommit;
  let testedCommit = baseCommit;
  let signoffCommit = baseCommit;
  let handoffEditCommit = baseCommit;

  for (let i = 1; i <= mainAheadOfSpecial; i++) {
    writeFiles(mainRoot, { 'src/sim.cpp': `// step ${i}\n` });
    gitRun(mainRoot, 'add', '-A');
    gitRun(mainRoot, 'commit', '-m', `main commit ${i}`);
    const cur = gitRun(mainRoot, 'rev-parse', 'HEAD');
    if (i <= 5) {
      gitRun(mainRoot, 'worktree', 'add', '-b', `old/wt-${i}`, olderRoots[i - 1], cur);
    }
    if (i === mainAheadOfSpecial - 4) productCommit = cur;
    if (i === mainAheadOfSpecial - 3) testedCommit = cur;
    if (i === mainAheadOfSpecial - 2) signoffCommit = cur;
    if (i === mainAheadOfSpecial - 1) handoffEditCommit = cur;
  }

  // Write Genesis docs on main tip referencing separated product/tested/signoff commits
  const arch = [
    '# Genesis 架构基线',
    '',
    '<a id="genesis-release"></a>',
    '',
    '#### Genesis 阶段放行',
    '',
    '| 阶段 | 前置阶段 | 状态 | 独立放行记录 |',
    '| --- | --- | --- | --- |',
    `| M2.6 | M2.5 | 通过 | [${testedCommit}](reviews/M2.6.md) |`,
    '| M3 | M2.6 | 开发中 | — |',
    '',
    '**当前阶段为 [M3 首台机械](GENESIS_ROADMAP.md#m3)。** M3.1 未启动。',
    '',
  ].join('\n');
  const reviewM26 = [
    `# M2.6 独立通过 · ${testedCommit}`,
    '',
    '| 编号 | 结论 | 证据 |',
    '| --- | --- | --- |',
    '| 创作 | 通过 | C1–C5 通过。 |',
    '| 保护 | 通过 | P1–P6 通过。 |',
    '',
  ].join('\n');
  const handoff = [
    '# Genesis 当前交接｜M3 首台机械（已进入，四项待验）',
    '',
    `**M2.6 创作与保护均通过，已进入 M3。** 以 \`${signoffCommit.slice(0, 7)}\` 的签署状态为准。`,
    '',
    '## 下一项本人操作与停点',
    '',
    '下一责任角色为项目负责人和创作者本人。',
    '',
    '- 亲手创造、带载运行、因果对照、重开再改四项由本人现场核验；不派开发任务、不强制分支。',
    '- M3 未通过前停在本阶段，不提前开发 M3.1。',
    '',
    '## 已验版本和复现入口',
    '',
    `- M2.6 冻结工单受测提交 \`${testedCommit}\`。产品和测试来自 \`${productCommit.slice(0, 12)}\`。`,
    '',
  ].join('\n');

  writeFiles(mainRoot, {
    'docs/ARCHITECTURE.md': arch,
    'docs/reviews/M2.6.md': reviewM26,
    'docs/CURRENT_HANDOFF.md': handoff,
  });
  gitRun(mainRoot, 'add', '-A');
  gitRun(mainRoot, 'commit', '-m', 'docs: genesis M3 handoff');
  const currentReadCommit = gitRun(mainRoot, 'rev-parse', 'HEAD');

  return {
    tmp,
    mainRoot,
    olderRoots,
    specialRoot,
    baseCommit,
    specialCommit,
    productCommit,
    testedCommit,
    signoffCommit,
    handoffEditCommit,
    currentReadCommit,
    expectedMainOnlyVsSpecial: mainAheadOfSpecial + 1,
    dispose() {
      tmp.dispose();
    },
  };
}

/**
 * Scenario D (ReplayDelta 1-worktree layout):
 * - 3 commits with IDENTICAL `experiments/` tree hash
 * - 4 probes retain historical evidence (not re-run)
 * - 4-order report is an unstarted suggestion; dev rule examples MUST NOT create branches/tasks/deliveries
 */
export function createScenarioDFixture() {
  const tmp = createTempWorkspaceRoot('td-p2b-scenD-');
  const mainRoot = join(tmp.base, 'replaydelta-main');
  mkdirSync(mainRoot, { recursive: true });
  gitRun(mainRoot, 'init', '-b', 'main');
  gitRun(mainRoot, 'config', 'core.autocrlf', 'false');

  writeFiles(mainRoot, {
    'README.md': '# ReplayDelta\n\n四组探针已复现，统一回放引擎处于设计阶段。\n',
    'experiments/README.md': '# Experiments\n',
    'experiments/cross-check/result.txt': 'first_input_difference position=1\nPASS\n',
    'experiments/smoke/run.log': 'PASS\n',
    'experiments/liquibook-check/result.txt': 'PASS\n',
    'experiments/sqlite-check/result.txt': '通过 10/10。\n',
  });
  gitRun(mainRoot, 'add', '-A');
  gitRun(mainRoot, 'commit', '-m', 'c1: experiments');
  const c1 = gitRun(mainRoot, 'rev-parse', 'HEAD');

  writeFiles(mainRoot, {
    'AGENTS.md': [
      '# ReplayDelta 协作约定',
      '',
      '示例（非真实任务）：若未来启动引擎开发，可使用 `codex/example-branch` 建分支，交付 `example-pkg.zip`。',
      '',
    ].join('\n'),
  });
  gitRun(mainRoot, 'add', '-A');
  gitRun(mainRoot, 'commit', '-m', 'c2: docs rules');
  const c2 = gitRun(mainRoot, 'rev-parse', 'HEAD');

  writeFiles(mainRoot, {
    'docs/CURRENT_HANDOFF.md': [
      '# ReplayDelta 当前交接｜四组探针已复现，统一回放引擎处于设计阶段',
      '',
      `实验目录最后一次变更为 \`${c1}\`。2026-12-18 取 \`${c2}\` 离线复现，本轮未重跑，沿用旧依据。`,
      '',
      '| 复核对象 | 观察与适用范围 | 可追溯原件 |',
      '| --- | --- | --- |',
      '| MCAP × Liquibook | 第 1 条输入不同 | [输出](../experiments/cross-check/result.txt) |',
      '| 队列与读取 | 报预期错误 | [日志](../experiments/smoke/run.log) |',
      '| 部分成交与撤单 | 撤余 6 | [输出](../experiments/liquibook-check/result.txt) |',
      '| SQLite 单写者 | 10/10 | [输出](../experiments/sqlite-check/result.txt) |',
      '',
      '## 下一项建议与停点',
      '',
      '**先交付一份能区分输入重排与实现错误的报告。** 建议沿用四笔订单，先做三种可手算的对照。当前尚未启动此开发。',
      '',
      '1. 保留两种读取顺序。',
      '2. 固定两路序列，刻意截断标为缺证。',
      '3. 隔离副本中人为注入成交差异。',
      '',
    ].join('\n'),
  });
  gitRun(mainRoot, 'add', '-A');
  gitRun(mainRoot, 'commit', '-m', 'c3: current handoff');
  const c3 = gitRun(mainRoot, 'rev-parse', 'HEAD');
  const expTree = gitRun(mainRoot, 'rev-parse', `${c3}:experiments`);

  return {
    tmp,
    mainRoot,
    commits: [c1, c2, c3],
    expTree,
    dispose() {
      tmp.dispose();
    },
  };
}
