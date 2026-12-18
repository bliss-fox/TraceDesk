# TraceDesk

**本地优先的 AI 协同研发工作台 · A local-first workbench for AI-assisted software engineering**

TraceDesk 将架构决策、代码变更、实际构建与独立复验放在同一个任务里。面向使用 Codex 的开发团队，它要让每一项交付判断都能追溯到具体的验收条款、可执行产物和原始记录。

TraceDesk connects architecture decisions, code changes, build artifacts, and independent verification within a single task. It is designed for teams working with Codex who need to trace a release decision back to a specific requirement, executable, and test run.

[系统设计 / Design](docs/design.md) · [交接模板 / Handoff template](templates/handoff.md) · [示例评审 / Worked review](examples/cancel.md) · [C++20 实验室 / C++20 lab](#lab)

## 产品蓝图 · Product blueprint

**从一个待决问题进入项目。** 打开工作台，先看阻塞交付的条款。进入任务后，对照本轮改动、候选构建、失效的验证记录和首个行为差异。评审者能沿着一次失败找到原始输出，导出最小复现步骤，再把明确的修复范围交给开发者。

**Start with a pending decision.** Open a requirement blocking delivery. Inspect the current patch, candidate build, stale checks, and first behavioral divergence. Follow a failed assertion to the raw output, export a reproducer, and hand the developer a scoped repair task.

**把一次修复留给后续版本。** 返工沿用同一任务编号，每轮保留自己的输入、运行结果与决定。下一次修改命中同一规则时，项目记忆能找回当初为什么接受这个设计、哪条反例约束它，以及哪些检查需要重跑。

**Carry the reasoning into the next revision.** Each repair adds a round to the same task. Inputs, observations, and decisions remain attached to their original round. When a later change touches the same rule, recover the rationale, the counterexample that shaped it, and the checks that need a fresh run.

## 核心架构 · Target architecture

```mermaid
flowchart LR
    P["项目与构建<br/>Git · Artifacts"] --> I["本地索引<br/>SQLite"]
    R["测试与回放<br/>Runs · Traces"] --> I
    I --> E["条款与覆盖<br/>Evidence checks"]
    E --> T["任务评审<br/>Review workspace"]
    T --> C["角色交接<br/>Codex"]
    T --> H["人工裁决<br/>Owner"]
    T -.-> L["隔离练习<br/>C++20 lab"]
```

**运行记录保留历史，验收结论随构建、输入和规则重新计算。** 修改判据时，旧结果仍可查阅。界面分别呈现实际观察、自动规则判定、AI 提出的解释和负责人决定。

**Preserve what each run observed. Recompute what it proves for the current build.** A rule change leaves the original record intact. The workbench distinguishes observations, automated checks, model hypotheses, and human decisions.

| 数据 / Record | 保存的关键信息 | What the record establishes |
| --- | --- | --- |
| 验收条款 / Requirement | 项目、任务、条款版本、必测案例、允许误差与停止条件 | Which rule, mandatory cases, tolerances, and stop conditions govern this round. |
| 候选产物 / Candidate | Git 提交、未提交变更摘要、实际加载的产物指纹、配置和环境 | Which binary ran, including local changes and the effective configuration. |
| 运行记录 / Run | 执行者、输入顺序、命令、批次、退出码、逐项断言、原始文件与摘要 | Who ran what, in which order, and where to inspect each assertion and its source. |
| 决策 / Decision | 支持与反对的证据、例外理由、责任人、适用版本及后续修订 | Who accepted a finding or exception, its scope, and what later superseded it. |

**自研与复用。** 工作台负责版本匹配、覆盖检查、矛盾定位和增量交接。桌面端候选为 Tauri、React 与 TypeScript。SQLite 保存本地关联索引，原始记录留在项目中。查询材料、写入记录、执行命令分别授权，日志里的命令按文本处理。

**Build and reuse.** TraceDesk owns version matching, coverage checks, conflict detection, and incremental handoffs. The proposed desktop stack is Tauri, React, and TypeScript. SQLite indexes relationships locally while projects retain source artifacts. Reading records, writing evidence, and executing commands require separate grants. Commands found in logs remain inert text.

### 证据如何改变结论 · How evidence affects a decision

| 情形 / Observation | 处理方式 / Review outcome |
| --- | --- |
| 上一构建通过 / Passed on an older build | 保留旧结论，本版对应条款未验。<br>Keep the historical result. Mark the current requirement unverified. |
| 进程返回 0，必测项被跳过 / Successful exit with a required case skipped | 指出缺失案例和复验条件。<br>Identify the missing case and specify how to rerun it. |
| 同条件下先失败后通过 / Conflicting runs under identical conditions | 并列保留两次记录，调查不稳定性。<br>Keep both observations and investigate nondeterminism. |
| 输入重排或记录中断 / Reordered inputs or incomplete traces | 定位第一个不可比区间，暂缓版本归因。<br>Identify the first incomparable interval and suspend attribution. |

## Codex 协作 · Working with Codex

一个任务对应三份上下文。每轮只传递变化项和必要的原始材料。独立性来自复验者亲自检查候选产物、记录观察，再与开发者的解释对照。

One task supplies three role-specific contexts. Each round carries the changes and the source material needed for that role. Reviewers inspect the candidate and record their own observations before reading the implementer’s interpretation.

| 角色 / Role | 本轮交付 | Handoff |
| --- | --- | --- |
| 架构 / Design | 冻结需求、反例、验收条款和停止条件。 | Define the scope, counterexample, acceptance checks, and stopping point. |
| 开发 / Implementation | 指定一名正式写入者，提交补丁、构建指纹、自测记录和缺项。 | One designated writer supplies the patch, build identity, test results, and outstanding gaps. |
| 独立验收 / Review | 按冻结条件复验，提交原始依据、失败与未验项。 | Reproduce against the agreed criteria and attach source records, failures, and unverified items. |
| 负责人 / Owner | 接受、要求补验或退回，保存理由和适用范围。 | Accept, request more evidence, or return the change with a reason and scope. |

**接口演进。** 先用 Markdown 任务文件交接，长期规则放在 `AGENTS.md`，重复步骤可封装为 Skills。后续通过本地 MCP 只读查询授权记录。需要自动执行时，采集工作台发起的 `codex exec --json` 调用。持续会话和审批按需评估 App Server。

**Integration path.** Start with Markdown handoffs, repository rules in `AGENTS.md`, and reusable Skills. A local MCP service can later expose approved records through read-only queries. For automation, capture events from `codex exec --json` runs initiated by the workbench. Consider App Server for persistent sessions and approvals.

工作台只处理明确选取的材料。发送给模型之前显示范围，已有私人对话不进入项目索引。<br>
The workbench previews selected material before sharing it with a model. Existing private conversations stay outside the project index.

### 从仿真故障到修复 · From a simulation failure to a verified fix

1. **[Genesis](https://github.com/bliss-fox/Genesis)** 保留设计修订、运行代次、撤销事件和写回记录，定义迟到结果何时必须丢弃。<br>
   Genesis owns the design revision, run identity, cancellation events, and writes to the active result. It defines when a late result must be discarded.
2. **[ReplayDelta](https://github.com/bliss-fox/ReplayDelta)** 核对实际输入，定位第一次违规写回，缩减仍能触发同一错误的事件序列。<br>
   ReplayDelta checks the consumed inputs, locates the first invalid write, and reduces the trace while preserving the failure.
3. **TraceDesk** 将反例与候选构建关联。修复后，在新构建上复验反例、原始场景和相邻正常案例，交由负责人裁决。<br>
   TraceDesk links the reproducer to the candidate. After the fix, reviewers run the reduced case, original scenario, and neighboring controls on the new build before the owner decides.

联合设计推演 / Integration study · [多速率控制时序回归](https://github.com/bliss-fox/bliss-fox/blob/main/notes/control-timing.md) · [Control timing in multirate simulation](https://github.com/bliss-fox/bliss-fox/blob/main/notes/control-timing.en.md)

<a id="lab"></a>

## C++20 实验室 · C++20 lab

从一次真实故障提炼可独立复现的练习。以异步取消为例，`std::stop_token` 能表达停止请求，界面还得判断一个已经入队的结果是否仍有权更新当前视图。

Derive an isolated exercise from a real defect. In a cancellation race, `std::stop_token` communicates a stop request. The UI must still decide whether a result already in its queue is authorized to update the view.

- **预测 / Predict**　先预测取消、重试和乱序完成后哪些结果可写回。<br>Predict which results may commit after cancellation, retry, and out-of-order completion.
- **修改 / Implement**　AI 准备可控队列与故障版本，开发者独立编写接收条件，验证测试能抓住错误。<br>AI prepares a controlled queue and a faulty variant. The developer writes the acceptance guard and checks that the test catches the fault.
- **迁移 / Transfer**　保持设计修订不变，交换运行代次的完成顺序，无提示复测。<br>Keep the design revision fixed, reverse completion order across runs, and solve the variant without hints.

个人练习单独记录提示、补丁和复测结果，不参与项目放行。<br>
Hints, personal patches, and transfer results are tracked separately from release evidence.

## 当前可用 · Available today

仓库提供手工交接协议、合成评审案例和两道 C++20 推演题。桌面应用、自动采集、项目适配器和可编译实验室仍在设计中。<br>
The repository provides a manual handoff protocol, a synthetic review, and two C++20 reasoning exercises. The desktop app, automated collection, project adapters, and compiled lab remain in design.

复制[交接模板](templates/handoff.md)，在现有 Codex 窗口按角色引用同一份任务。以下为[取消案例](examples/cancel.md)的独立复验指令。<br>
Copy the [handoff template](templates/handoff.md) and reference the same task in your existing Codex sessions. Use this review request for the [synthetic cancellation case](examples/cancel.md).

> **示例 / Example · G-18**<br>
> 在构建 G18 上保留结果 A。确认 B 已开始后再取消。记录停止确认耗时，排空队列后核对当前结果。示例要求为 250 ms 以内且仍显示 A。缺少运行态或队列结束记录时标为未验。提交观察和原始依据，停在修改之前。
>
> On build G18, retain result A. Confirm B has started before cancelling it. Measure the time to acknowledgment and drain the queue. This case requires an acknowledgment within 250 ms and A still visible afterward. Mark the check unverified if the start or drain record is missing. Return observations and source evidence before making any edits.

<details>
<summary>示例覆盖对照 · Inspect the sample coverage</summary>

[![G18 缺少运行中取消的记录 / Build G18 lacks evidence for cancellation during execution](docs/coverage.svg)](examples/cancel.md)

G17 的通过记录仍可查阅。G18 只有排队取消的证据，运行中取消需要补验。<br>
G17’s passing run remains available. G18 covers cancellation while queued and still needs a run that cancels active work.

</details>

[验收案例 / Review walkthrough](examples/cancel.md) · [异步取消与轨迹比较 / C++20 exercises](docs/field-notes.md) · [设计取舍与评估方法 / Design and evaluation](docs/design.md)

**产品评估 / Product evaluation**　对照现有脚本、任务文件与完整工作台，固定验收标准，比较整理耗时、交接往返次数和复现成功率。混入过期构建、缺项和正常对照，分别统计错误放行与误报。

Compare scripts, file-based handoffs, and the full workbench under the same acceptance criteria. Measure preparation time, handoff rounds, and reproduction success. Include stale builds, missing checks, and valid controls to measure false approvals and false alarms separately.

## 维护与交接 · Project handoff

[项目愿景 / Vision](docs/PROJECT_VISION.md) · [技术取舍与经验 / Engineering memory](docs/PROJECT_MEMORY.md) · [当前交接 / Current handoff](docs/CURRENT_HANDOFF.md) · [换机核对 / Migration](docs/PROJECT_MEMORY.md#move) · [接手约定 / Agent guide](AGENTS.md)
