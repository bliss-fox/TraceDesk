# TraceDesk

**当 AI 能够替我完成越来越多的工作时，我怎样才能确保自己也在变得越来越强大？**<br>
*As AI takes on more of my work, how can I tell whether I’m growing as an engineer?*

我想做一款本地优先的个人工程工作台。几个月后，换掉模型，关掉对话，我依然能解释当初为什么这样设计，找到足以推翻它的反例，亲手改出下一版。另一个没读过对话的人，也能从这里接着做。

I’m designing a local-first engineering workbench. Months later, with a different model and the chat closed, I want to explain why I chose a design, find a case that could prove me wrong and build the next version. Someone who never saw the conversation should be able to pick up where I left off.

> **最终，我希望自己能够创造出那些让别人也成为创造者的工具。**<br>
> **Ultimately, I want to make tools that help other people become creators too.**<br>
> [三个项目的共同愿景 / Our shared vision](docs/PROJECT_VISION.md#shared-vision)

**现在可以从项目交接接着工作。** P2.1-A 候选 #3 rev 3 已按限定范围验收归档。本分支的 P2.1-B 正在开发。Windows 离线客户端先列出路径与文件元数据，确认后读取勾选的项目材料，展示阶段、下一步和原文依据。开发中的“工作树与交付”页可按任务和轮次冻结代码提交，单独核对交付包、运行和负责人决定。

**Resume work from a project handoff.** P2.1-A candidate #3 rev 3 has been accepted and archived within its tested scope. P2.1-B is in development on this branch. The offline Windows client previews paths and file metadata. Once you confirm your selection, it reads the selected records to show the current stage, the next step and the sources behind them. The worktrees and deliveries view under development lets you pin a commit for a task and round, then check packages, runs and owner decisions separately.

**[打开九步实验回放 / Offline walkthrough](examples/client/index.html)** · [产品蓝图 / Product](docs/product-form.md) · [架构与选型 / Architecture](docs/design.md) · [调研与里程碑 / Research & delivery](docs/client-study.md) · [交接 / Status](docs/CURRENT_HANDOFF.md)

## 三种记忆 · What should survive a project?

| 长期设计 / Long-term design | 下次我能做什么？ | What can I do next time? |
| --- | --- | --- |
| 工程记忆 · Decisions | 找到当初放弃某条路的理由，判断今天是否值得再试。 | Recover a constraint that ruled out a design and ask whether it still applies. |
| 实验记忆 · Experiments | 重做一次能推翻我猜想的对照，把失败记录也交给接手人。 | Repeat a test that could overturn my hypothesis and let the next engineer inspect the failed runs. |
| 个人认知记忆 · Personal learning | 私下换一道题，看看离开提示后还能否独立判断。 | Try an unfamiliar problem in private and see what I can work out without hints. |

交接只带走获准分享的理由与证据。私人练习由本人选择、保留或删除，关闭后仍能完整复核项目。详见[产品蓝图](docs/product-form.md#memories)。

The [design](docs/product-form.md#memories) keeps personal practice optional and private. Project review must work in full with it turned off.

## 先看一条消失的反证 · Start with a missing counterexample

[合成实验](examples/client/index.html)里，Genesis 的一次执行器观察符合第 17 步生效的要求。采集停止期间，另一份记录显示同条件下第 16 步就已生效。重开后客户端应保留冲突。稍后来源清单只剩通过的记录，怎么办？

In the simulated project, one run fires on time and another fires one step early. After the second record disappears, the remaining success still describes one run. It cannot resolve the earlier conflict.

| 回放 / Step | 工程决定 | Review decision |
| --- | --- | --- |
| 02–03 | ReplayDelta 换了命令匹配键。保留单侧观察，重算依赖该键的比较。 | Retain local observations and recompute comparisons affected by the key. |
| 04–05 | 重开后补查迟到反证。下一份清单写到一半时，显示当前未知，保留上一份完整快照。 | Recover late evidence on startup. Keep the last review separate from an incomplete read. |
| 06–07 | 清单回退，原件暂缺。点「回看反证」找回当时的争议。 | Track missing evidence without silently clearing disagreement. |
| 08–09 | 产物换了。预计生效步即使刚好是 17，也不能代替执行器的实际观察。 | Require evidence for the new artifact. A scheduled time cannot prove actual use. |

## 本地复跑 · Run locally

在仓库根目录用 Node.js 24 运行。无需安装依赖、开启网络或配置 Agent。脚本创建两个临时合成目录和一个 SQLite 数据库，结束时清理自己的实验副本。`--json` 可查看本次明细。网页读取[一次留存的结果](examples/client/sample.js)，没有实时连接本机。

Tested with Node.js 24.20.0. The demo uses temporary fixture directories and a local database, then cleans them up. The HTML view replays a captured run. It never watches your files.

```sh
node examples/client/demo.mts
node --test examples/client/client.test.mts examples/timing.test.cjs examples/review/scenario.test.cjs examples/workbench/report.test.cjs

# Windows 桌面客户端构建及 P1 / P2.1-A / P2.1-B 回归。仅在独立构建目录运行，保留既有冻结产物。
# Build the Windows client and run P1 / P2.1-A / P2.1-B regression suites in an isolated output directory to preserve frozen packages.
npm --prefix client install
npm --prefix client run typecheck
npm --prefix client test
npm --prefix client run package
npm --prefix client run test:packaged
npm --prefix client run test:packaged:p2
npm --prefix client run test:packaged:p2b
```

**已验收范围**　P0 提供合成回放。P1（`8eb7e6b`）交付了 Windows 单用户离线[桌面客户端](client/package.json)，在合成工程环境验证了托盘、沙箱窗口、SQLite 历史、撤权和恢复后重新授权。该版本固定使用 Electron `45.8.2` 和安全熔丝，由 `utilityProcess` 单独写入内建的 `node:sqlite`（`3.54.1`）。本地正式包已剥离测试桥。P2.1-A（`39aa927`）增加只读项目概况、依据追溯和本机确认。核对使用 Genesis、ReplayDelta 和 TraceDesk 的固定公开版本及合成对照，覆盖 A 候选 #2 和 #3 rev 2 到 rev 3 的升级。私人项目实测和跨项目协作不在本次验收范围内。未发布二进制 Release。详见[当前交接与限制](docs/CURRENT_HANDOFF.md)。

**Accepted scope**　P0 provides synthetic replay. P1 (`8eb7e6b`) delivered the offline, single-user [Windows client](client/package.json). Tests on synthetic workspaces covered the tray, sandboxed window, SQLite history, revocation and reauthorization after restore. That build uses Electron `45.8.2` with security fuses and a single `utilityProcess` writer for `node:sqlite` (`3.54.1`). The local production package excludes the test bridge. P2.1-A (`39aa927`) adds a read-only project overview, links to supporting records and local confirmations. Checks used fixed public versions of Genesis, ReplayDelta and TraceDesk, synthetic cases and upgrades from A candidates #2 and #3 rev 2 to rev 3. Private project trials and cross-project collaboration remain outside this acceptance. No binary release has been published. See [handoff and limits](docs/CURRENT_HANDOFF.md).

## 目标架构 · How a decision is reviewed

由 Windows 托盘管理工作区授权，独立工作进程核对材料，SQLite 保存复核历史（已在 P1 合成环境中落地）。人可把最小补验请求带回原来的 Codex 窗口。关闭所有 Agent 后，客户端仍能发现新反证。

In the Windows tray app (delivered for synthetic workspaces in P1), users choose which sources to share. A worker reconciles changes and SQLite retains review history. Engineers can take a focused request back to Codex. The client still notices new counterevidence when every agent is offline.

```mermaid
flowchart LR
    A["授权项目<br/>Approved sources"] --> B["变更提示与重新核对<br/>Reconciliation"]
    B --> C["受影响的工程判断<br/>Affected claims"]
    C --> D["保留、重算、补采或重验<br/>Scoped review"]
    D --> E["历史快照与反证<br/>Review history"]
    E --> F["负责人决定<br/>Owner decision"]
    F --> C
    D -.-> G["按需交给人或工具<br/>Optional handoff"]
```

| 模块 / Owner | 负责什么 | Responsibility |
| --- | --- | --- |
| [Genesis](https://github.com/bliss-fox/Genesis) | 定义工程语义、物理要求和项目放行条件。 | Defines domain behavior and owns acceptance. |
| [ReplayDelta](https://github.com/bliss-fox/ReplayDelta) | 提供输入顺序与差异探针。统一回放仍在设计。 | Investigates ordering and differences. Unified replay is planned. |
| **TraceDesk** | 跟踪变化、解释依赖、保存争议、重审历史结论。 | Tracks changes, evidence, review history and unresolved dissent. |
| 人、CI、T3、Codex、Antigravity | 按需提出方案、执行任务和独立复验。 | Optional producers and consumers of review material. |

**未来协作示例。** AI 移动了支点，又减轻了负载。方案通过了测试，凭什么说是移动支点起了作用？[怎样重做这次对照](docs/product-form.md#controlled-comparison)

**A future workflow.** An AI moves the pivot and reduces the load. The design passes. What evidence would let us credit the pivot? [Design a controlled comparison](docs/product-form.md#controlled-comparison).

## 案例与规范 · Cases and contracts

- [联合时序推演 / Timing](examples/timing.md) · [方案摘要与反例 / Proposal review](examples/workbench/index.html) · [跨工作树合入 / Worktrees](examples/integration.md)
- [取消与迟到结果 / Cancellation](examples/cancel.md) · [离线复核 / Local review](examples/review/index.html)
- [复核契约 / Contract](docs/review-contract.md) · [任务模板 / Handoff](templates/handoff.md) · [对照试验 / Comparison](templates/comparison.md)
- [与 T3 加 Skills 的价值对照 / Alternative tools](docs/value-study.md) · [历次入口研究 / Earlier entry points](docs/entry-study.md)

<a id="lab"></a>

## 换一道题 · Testing what I learned

C++20 里，一次计算已经取消，它投递的消息却仍在队列里。换成[已提交但丢了回执的请求](docs/product-form.md#transfer)，旧结果应该丢弃，还是保留给重试者？我想看看自己能否说清楚，什么时候该核对计算代次，什么时候该查请求身份。现在可以做[两道纸上推演](docs/field-notes.md)。可编译实验室仍在设计中。

A cancelled C++20 task can leave a result in a queue. Now consider [a request that committed but lost its reply](docs/product-form.md#transfer). Should we discard the old result or keep it for a retry? When should I check the run number and when should I check the request ID? Try [two reasoning exercises](docs/field-notes.md) today. An executable lab is still a design goal.

[愿景 / Vision](docs/PROJECT_VISION.md) · [长期记忆 / Memory](docs/PROJECT_MEMORY.md) · [换机 / Migration](docs/PROJECT_MEMORY.md#move) · [接手约定 / Agent guide](AGENTS.md)
