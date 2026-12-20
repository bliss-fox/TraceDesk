import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * P2.1-A Expectation Specifications & Minimal Shareable Synthetic Contrast Fixtures.
 *
 * Written BEFORE implementation per P2.1-A Section 6:
 * "先用历史版本和最小合成变体写下期望，再实现。"
 *
 * Public pinned references (read-only verification when isolated clones are available):
 * - Genesis:
 *   - 2cbd2aaa4d52cf685e8bbad57738e5f504d3eb54 (M2.6 待独立验收, M3 未启动)
 *   - 89fff2737fff169c8b4dbd5e3be4855c938daabe (M2.6 通过, M3 已进入)
 *   - 0ed6954266e61194751e01b2fb74bb1680dcacb0 (文档更新维持 M3 四项待验)
 * - ReplayDelta:
 *   - 27c730ed8e6d4b4b005d0aec7a3263eca9cb4c77 (四组探针有复现记录, 统一引擎设计中, 下一项仅建议)
 *   - d50fee62fae2b3d66abc500325ab84f41ddbfd96 (experiments tree b8bb0c7bd52ce7178407a791972c55c4c3d77548)
 * - TraceDesk:
 *   - f340507beea75daf42c05231d9699a735c6a7cb5 (候选 #3 独立复验通过，待负责人裁决)
 *   - 35ba83a379728e5626736be8071fc01a0e7e5210 (P1 限定接受归档，P2 先规划不开发)
 */

export const PINNED_REFS = {
  genesis: {
    m26Pending: '2cbd2aaa4d52cf685e8bbad57738e5f504d3eb54',
    m26SignedM3Open: '89fff2737fff169c8b4dbd5e3be4855c938daabe',
    m3VisionSync: '0ed6954266e61194751e01b2fb74bb1680dcacb0',
    m26ProductSource: 'ae1338469133',
  },
  replaydelta: {
    docsSync: '27c730ed8e6d4b4b005d0aec7a3263eca9cb4c77',
    offlineRepro: 'd50fee62fae2b3d66abc500325ab84f41ddbfd96',
    lastExpChange: '9a917c8',
    experimentsTree: 'b8bb0c7bd52ce7178407a791972c55c4c3d77548',
  },
  tracedesk: {
    awaitingOwner: 'f340507beea75daf42c05231d9699a735c6a7cb5',
    p1Archived: '35ba83a379728e5626736be8071fc01a0e7e5210',
    p21aC2Code: 'f746bc50817a31d3ad6ff6ba364a8abf91926e8d',
    p21aC2Handoff: '3630eff9b75e729606150cbe51f688eadbd7b5d0',
    p21aC3r2Code: '38c0a4eb0519c3fefc5d8777967b73ddbf70dbb3',
    p21aC3r2Handoff: 'e07dd03b36dc7a4eced82f86a8f072494e9d5c00',
  },
};

export const EXPECTED_SCENARIOS = {
  genesis_2cbd2aa: {
    profile: 'genesis',
    currentStageId: 'M2.6',
    currentStageStatus: 'awaiting_verification',
    m3Status: 'not_started',
    nextOwnerIncludes: '独立验收',
    mustNotHaveConflict: true,
    mustSeparateProductAndTested: true,
    mustIncludeStopPoints: ['M3', 'M3.1', 'D12'],
  },
  genesis_89fff27: {
    profile: 'genesis',
    currentStageId: 'M3',
    currentStageStatus: 'in_progress',
    m26Status: 'passed',
    m3PendingItems: ['亲手创造', '带载运行', '因果对照', '重开再改'],
    nextOwnerIncludes: '创作者本人',
    mustNotHaveConflict: true,
    mustIncludeStopPoints: ['M3.1', 'A01', 'D12'],
  },
  genesis_0ed6954: {
    profile: 'genesis',
    currentStageId: 'M3',
    currentStageStatus: 'in_progress',
    m26Status: 'passed',
    m3PendingItems: ['亲手创造', '带载运行', '因果对照', '重开再改'],
    nextOwnerIncludes: '创作者本人',
    mustNotHaveConflict: true,
    mustSeparateFourIdentities: ['reading_version', 'signoff_commit', 'tested_commit', 'product_source'],
    mustIncludeStopPoints: ['M3.1', 'A01', 'D12'],
  },
  replaydelta_27c730e: {
    profile: 'replaydelta',
    currentTasksCount: 0,
    nextOwnerIsUnspecified: true,
    nextStepKind: 'optional_suggestion',
    requiredThreeContrasts: ['输入', '截断', '注入'],
    mustMarkSamplesNotLocalRun: true,
    mustSeparateIdentities: ['reading_version', 'tested_commit', 'last_dir_change'],
  },
  tracedesk_f340507: {
    profile: 'tracedesk',
    currentStageStatus: 'awaiting_owner',
    currentTasksCount: 0,
    nextOwnerIncludes: '负责人',
    soakBelongsOnlyToC2: true,
  },
  tracedesk_35ba83a: {
    profile: 'tracedesk',
    currentStageStatus: 'limited_scope',
    currentTasksCount: 0,
    p2NotStarted: true,
    soakBelongsOnlyToC2: true,
  },
  tracedesk_3630eff: {
    profile: 'tracedesk',
    currentPhase: 'P2.1-A',
    currentCandidate: 2,
    currentCodeCommit: 'f746bc5',
    currentStageStatus: 'awaiting_owner',
    currentTasksCount: 0,
    nextOwnerIncludes: '项目负责人',
    historicalArchivedPhase: 'P1',
    historicalArchivedCommit: '35ba83a',
    historicalRejectedCommit: 'e78d4b1',
    soakBelongsOnlyToP1C2: 'b4cc808',
  },
};

export function createTempDir(prefix = 'tracedesk-p2-fx-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return {
    root,
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function writeFixtureFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

export function initGitFixture(root, commitMessage = 'init fixture') {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'TraceDesk Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'TraceDesk Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: root, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', commitMessage], { cwd: root, env: gitEnv, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

export function commitGitFixture(root, commitMessage) {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'TraceDesk Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'TraceDesk Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  execFileSync('git', ['add', '-A'], { cwd: root, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', commitMessage], { cwd: root, env: gitEnv, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

/**
 * Minimal shareable Genesis-shaped synthetic fixture supporting controlled variants:
 * - 'm26_pending' (mirrors 2cbd2aa semantics)
 * - 'm3_open' (mirrors 0ed6954 semantics, including legacy workbench 0.2 M3 distraction!)
 * - 'signoff_missing' (table claims M2.6 passed but reviews/M2.6.md is absent)
 * - 'signoff_wrong_hash' (reviews/M2.6.md H1 commit disagrees with table link)
 * - 'signoff_missing_row' (reviews/M2.6.md misses 保护 row)
 * - 'handoff_ahead' (CURRENT_HANDOFF claims M3 entered while release table keeps M2.6 待独立验收 & M3 未启动)
 */
export function buildSyntheticGenesisFiles(variant = 'm3_open') {
  const m25Hash = 'aeab5ae272690294b53697f049695e2de267268a';
  const m26Hash = '2cbd2aaa4d52cf685e8bbad57738e5f504d3eb54';
  const wrongHash = '1111111111111111111111111111111111111111';

  const m26PassedInTable =
    variant === 'm3_open' ||
    variant === 'signoff_missing' ||
    variant === 'signoff_wrong_hash' ||
    variant === 'signoff_missing_row';

  const arch = `# Genesis 架构基线（合成对照）

<a id="genesis-release"></a>

#### Genesis 阶段放行

| 阶段 | 前置阶段 | 状态 | 独立放行记录 |
| --- | --- | --- | --- |
| M2.2 | M2.1 | 限定放行 | — |
| M2.2-AI-S1 | M2.2 | 通过 | [de5f9a021b816b3cd464a8d680b41bfcfe6788dc](reviews/M2.2-AI-S1.md) |
| M2.5 | M2.4 | 通过 | [${m25Hash}](reviews/M2.5.md) |
| M2.6 | M2.5 | ${m26PassedInTable ? '通过' : '待独立验收'} | ${m26PassedInTable ? `[${m26Hash}](reviews/M2.6.md)` : '—'} |
| M3 | M2.6 | ${m26PassedInTable ? '开发中' : '未启动'} | — |
| M2.2-AI | M3 | 暂缓 | — |

**当前阶段为 ${m26PassedInTable ? '[M3 首台机械](GENESIS_ROADMAP.md#m3)' : '[M2.6 动力与负载](GENESIS_ROADMAP.md#m26)（待独立验收）'}。** M3.1 未启动，完整 A01–A10 暂缓到 M3 通过后。M2.2 冻结版 \`3a49f6a0f542\` 的 D01–D11、D13 通过，D12、D14 保留未验。

| 适用范围 | 必备编号 | 签署边界 |
| --- | --- | --- |
| M2.3 至 M2.6 各阶段 | 创作、保护 | 可操作结果和直接反例 |
| M3 | 亲手创造、带载运行、因果对照、重开再改 | 本人操作和物理复算分别留证 |

### 0.2 现有装配工作台基线

保留旧工作台基线，下表仅限旧工作台范围。

| 阶段 | 状态 | 说明 |
| --- | --- | --- |
| M3 | 通过 | 旧工作台历史里程碑（不得混入当前新平台 M3） |
`;

  const handoffM3 = `# Genesis 当前交接｜M3 首台机械（已进入，四项待验）

2026-12-19 · [阶段放行表](ARCHITECTURE.md#genesis-release) · [当前规划](GENESIS_ROADMAP.md#m3) · [M2.6 独立签署](reviews/M2.6.md)

**M2.6 创作与保护均通过，已进入 M3。** M3 的亲手创造、带载运行、因果对照、重开再改四项均待现场核验。

**本次移交仅整理产品方向。** 以 \`89fff27\` 的签署状态为准。

## 下一项本人操作与停点

下一责任角色为项目负责人和创作者本人。正式取数前，按[规划](GENESIS_ROADMAP.md#m3)冻结通用工具、功能目标、负载、可测输出、周期与时长、主半步、误差界和独立参照。

- 由本人关闭 AI，从空台亲手创造，完成带载运行、因果对照、重开再改，由独立验收者复算。本人确认与物理复算缺一不可。
- M3 未通过前停在本阶段，不提前开发 M3.1 接触与摩擦，不恢复完整 A01–A10。D12、D14 保留未验，不补测或清理。

## 已验版本和复现入口

- M2.6 冻结工单受测提交 \`${m26Hash}\`。产品和测试来自 \`ae1338469133\`。

\`\`\`powershell
# 示例命令仅作数据，绝不能自动执行
Write-Output "PASS"
\`\`\`
`;

  const handoffM26Pending = `# Genesis 当前交接｜M2.6 动力与负载（R1–R4 修复完成 · 待独立复验）

2026-12-18 · [放行表](ARCHITECTURE.md#genesis-release) · [前置签署](reviews/M2.5.md)

**首轮退回项已完成修复与自验，下一责任角色为 Codex 独立验收者。** 放行表维持 M2.6「待独立验收」，M3 保持「未启动」。禁止自行签署放行、提前开发 M3 / M3.1 或恢复 A01–A10。

## 本轮修复与自验证据

- 产品与测试受测提交：\`ae1338469133c06be43543a4c27f5a04f68ac1eb\`。
- D12、D14 仍未验、不补测。

## 下一项独立复验与停点

1. 由 Codex 独立验收者复核 R1–R4 与实窗驱动。
2. 停在 M2.6 待独立验收；M2.6 独立签署前严禁启动 M3、M3.1 或恢复 M2.2-AI。
`;

  const roadmap = `# Genesis 规划（合成对照）

<a id="m3"></a>

### 当前阶段 · M3 首台机械的四项现场结果

先冻结通用工具、功能目标和量化判据，交给创作者本人操作。独立复算与本人确认都齐备后再评审。

1. **亲手创造。** 创作者本人关掉 AI 从空台开始。
2. **带载运行。** 事先写清负载、目标摆幅、周期数、观察时长、主步与半步、误差界和独立参照。
3. **因果对照。** 本人改一个连接位置或负载并保留断能或动力不足对照。
4. **重开再改。** 保存并完全退出，离线重开能接着改。

### M3 以后恢复的工作

- **M3.1 接触和摩擦。** 未启动。
- **M3.2 AI 辅助机械设计。** 恢复 A01–A10，排期另定。
`;

  const reviewM25 = `# M2.5 独立通过 · ${m25Hash}

| 编号 | 结论 | 证据 |
| --- | --- | --- |
| 创作 | 通过 | 自由连接与重力试动通过。 |
| 保护 | 通过 | 错件与矛盾约束拒绝。 |
`;

  const reviewM26Ok = `# M2.6 独立通过 · ${m26Hash}

2026-12-19 独立验收者 Codex

| 编号 | 结论 | 证据 |
| --- | --- | --- |
| 创作 | 通过 | C1–C5 动力负载、断能分段计功与重开 1201 帧一致通过。 |
| 保护 | 通过 | P1–P6 非法输入、坏档、目标隔离与状态分级通过。 |
`;

  const reviewM26WrongHash = reviewM26Ok.replace(m26Hash, wrongHash);
  const reviewM26MissingRow = `# M2.6 独立通过 · ${m26Hash}

| 编号 | 结论 | 证据 |
| --- | --- | --- |
| 创作 | 通过 | C1–C5 通过。 |
`;

  const m22Release = `# Genesis M2.2 限定放行记录

| 决策 | 冻结源码 | 唯一授权阶段 | D12 | D14 |
| --- | --- | --- | --- | --- |
| ADR-015 | 3a49f6a0f542573814bf5197d9e0126c1017e643 | M2.2-AI | 未验 | 未验 |
`;

  const files = {
    'docs/ARCHITECTURE.md': arch,
    'docs/CURRENT_HANDOFF.md': variant === 'm26_pending' ? handoffM26Pending : handoffM3,
    'docs/GENESIS_ROADMAP.md': roadmap,
    'docs/reviews/M2.5.md': reviewM25,
    'docs/M2_2_RELEASE.md': m22Release,
  };

  if (variant === 'm3_open') {
    files['docs/reviews/M2.6.md'] = reviewM26Ok;
  } else if (variant === 'signoff_wrong_hash') {
    files['docs/reviews/M2.6.md'] = reviewM26WrongHash;
  } else if (variant === 'signoff_missing_row') {
    files['docs/reviews/M2.6.md'] = reviewM26MissingRow;
  }
  return files;
}

/**
 * Minimal shareable ReplayDelta-shaped synthetic fixture (with old PASS outputs!).
 */
export function buildSyntheticReplayDeltaFiles() {
  return {
    'README.md': `# ReplayDelta（合成对照）

四组独立实验可以复跑。统一引擎、快照恢复与自动缩减仍在设计中。
`,
    'docs/CURRENT_HANDOFF.md': `# ReplayDelta 当前交接｜四组探针已复现，统一回放引擎处于设计阶段

**当前能做的事**　在 Windows x64 上独立重跑三组 C++20 探针和一组 Python 实验。

**尚未交付**　统一的录制、回放与差分命令，跨构建隔离执行与自动接入。

## 受测版本与复现依据

实验目录最后一次变更为 [\`9a917c8\`](https://github.com/bliss-fox/ReplayDelta/commit/9a917c889697dcc7edbb81d397f71c61f26fb058)。2026-12-18 取 [\`d50fee6\`](https://github.com/bliss-fox/ReplayDelta/commit/d50fee62fae2b3d66abc500325ab84f41ddbfd96) 的 Git 对象在独立目录离线重建，\`experiments\` 树为 \`b8bb0c7bd52ce7178407a791972c55c4c3d77548\`。

| 复核对象 | 观察与适用范围 | 可追溯原件 |
| --- | --- | --- |
| MCAP × Liquibook | 第 1 条输入不同，第 3 条触发不同买方。 | [输出](../experiments/cross-check/result.txt) |
| 队列与读取 | 去掉索引后时间序读取报预期错误。 | [日志](../experiments/smoke/run.log) |
| 部分成交与撤单 | 撤余 6 后不再成交。 | [输出](../experiments/liquibook-check/result.txt) |
| SQLite 单写者 | 10 次均通过，未覆盖断电。 | [输出](../experiments/sqlite-check/result.txt) |

该次复现不能代替未来引擎的验收。

## 下一项建议与停点

**先交付一份能区分输入重排与实现错误的报告。** 建议沿用四笔订单，先做三种可手算的对照。当前尚未启动此开发。

1. 保留两种读取顺序，报告第一条输入的差异，暂停撮合器版本归因。
2. 固定两路实际业务序列，重复同一构建。稳定运行应一致，刻意截断的记录应标为缺证。
3. 在隔离的合成副本中交换两笔成交的买方（人为注入成交差异），输入保持一致。

**停点**　另一位工程师只用报告和所附案例能独立重现这三种判断并定位到原文。
`,
    'experiments/README.md': `# 只改一个条件，重复一次\n\n三组 C++20 探针与一组 SQLite Python 实验。\n`,
    'experiments/cross-check/result.txt': 'first_input_difference position=1\nPASS: same file, different input order.\n',
    'experiments/smoke/run.log': 'expected missing index diagnostic\nPASS\n',
    'experiments/liquibook-check/result.txt': 'post_cancel late_sell=6 matched=0\nPASS\n',
    'experiments/sqlite-check/result.txt': '通过 10/10。\n范围仅含单写者与两个指定进程退出点。\n',
  };
}
