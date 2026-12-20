# TraceDesk

**独立工程复核客户端 · A local desktop client for engineering review**

关掉所有 AI 窗口，昨天支持交付的依据今天还成立吗？TraceDesk 计划在本地跟踪项目变化，把变化连回设计理由、可推翻它的反例和实际运行记录，让工程师判断该沿用、重算、补采还是重验。

Which engineering decisions still hold after a change? TraceDesk is designed to track approved project sources locally, explain how a change affects a claim, and preserve the evidence for and against it. No agent session is required.

**[打开九步实验回放 / Offline walkthrough](examples/client/index.html)** · [产品蓝图 / Product](docs/product-form.md) · [架构与选型 / Architecture](docs/design.md) · [调研与里程碑 / Research & delivery](docs/client-study.md) · [交接 / Status](docs/CURRENT_HANDOFF.md)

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

# P1 Windows 桌面客户端构建、单测与离线打包复核 / P1 desktop build, unit tests & packaged E2E
npm --prefix client install
npm --prefix client run typecheck
npm --prefix client test
npm --prefix client run test:packaged
```

**第 4 版进度（P1 已完成独立复验与 30 分钟长测，待负责人签署）**　已完成 [P1 独立桌面客户端](client/package.json)（固定 Electron 45.8.2、安全熔丝加固、Windows 托盘宿主、沙箱窗口、`utilityProcess` 单写入者与内建 `node:sqlite` 3.54.1），经独立对抗复验发现并修复 19 项问题后，在离线打包产物 `TraceDesk.exe` 上通过全部功能、安全、灾难恢复回归与 30 分钟无窗口空闲长测（私有内存 148.00 MiB、平均 CPU 0.2% 单核、通知 P95 491 ms）。真实项目适配器（P2）、C++ 语义分析（P3）与人工桌面交互/物理断电演练待续。

**Status (P1 verified with 30-min soak, awaiting owner decision)**　The [P1 Windows desktop client](client/package.json) (pinned Electron 45.8.2 with security fuses, tray host, sandboxed window, `utilityProcess` single-writer, built-in `node:sqlite` 3.54.1) passed independent adversarial re-verification after fixing 19 findings, plus a 30-minute headless tray soak (148.00 MiB private memory, 0.2% of 1 core CPU, 491 ms notify P95). Real project adapters (P2), C++ analysis (P3), and manual desktop/power-loss checks remain next.

## 一条判断的生命周期 · Lifecycle of a claim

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

## 案例与规范 · Cases and contracts

- [联合时序推演 / Timing](examples/timing.md) · [方案摘要与反例 / Proposal review](examples/workbench/index.html) · [跨工作树合入 / Worktrees](examples/integration.md)
- [取消与迟到结果 / Cancellation](examples/cancel.md) · [离线复核 / Local review](examples/review/index.html)
- [复核契约 / Contract](docs/review-contract.md) · [任务模板 / Handoff](templates/handoff.md) · [对照试验 / Comparison](templates/comparison.md)
- [与 T3 加 Skills 的价值对照 / Alternative tools](docs/value-study.md) · [历次入口研究 / Earlier entry points](docs/entry-study.md)

<a id="lab"></a>

### C++20 实验室 · C++20 lab

[纸上推演题](docs/field-notes.md)使用隔离的合成材料。个人练习记录不参与工程放行。<br>
The [reasoning exercises](docs/field-notes.md) use synthetic examples. Personal learning stays separate from engineering decisions.

[愿景 / Vision](docs/PROJECT_VISION.md) · [长期记忆 / Memory](docs/PROJECT_MEMORY.md) · [换机 / Migration](docs/PROJECT_MEMORY.md#move) · [接手约定 / Agent guide](AGENTS.md)
