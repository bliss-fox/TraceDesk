# TraceDesk 当前交接｜P2.1-B 开发中

2026-12-24 · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [长期记忆](PROJECT_MEMORY.md) · [复核契约](review-contract.md)

## 当前状态

- 当前状态：P2.1-B 开发中。本轮修复负责人裁决刷新、任务与交付归属、阶段建议误作裁决三项问题。负责人尚未作阶段验收决定。
- 本地修复分支 `codex/p2-1-b-decision-scope` 基于 `main` 的 `e67b8c426acf0c23dfe5d89b26f9e91225946b08`。开工核对时本地、远端主线均为这个提交。上轮代码 `b044604` 和原有实测包见[上轮交接](https://github.com/bliss-fox/TraceDesk/blob/e67b8c426acf0c23dfe5d89b26f9e91225946b08/docs/CURRENT_HANDOFF.md)。
- 负责人授权验证并提交到本地 `main`。本次交接与长期记忆在代码提交后另行提交。隔离副本、下列代码提交与交接版本的 `client/` 目录 Git 树均为 `d7b366f18794131f09358005c85efd4de14bcabf`。

## 依据与核对（对应代码 `1da73a94306d875d754bf9467648ef7a710a3b7b`）

- [工作树回归](../client/test/worktrees-delivery.test.mjs)先复现清单退回仍显示接受、当前任务借用其他任务候选和建议误作限定接受。工作树评估器升至 `p2.1b-wt-v3`，项目评估器仍为 `p2.1b-eval-v2`。保留旧快照，清单裁决、适用范围或修订变化后追加重评。
- 按任务和轮次选取候选或唯一匹配清单。候选缺项时不借用其他来源填补。运行全局去重，实际加载证据按本次来源的复用许可核对。同一运行在两份清单中许可不同时，交换清单顺序不改变本轮核对结论。
- [打包回归](../client/test/packaged-p2b.test.mjs)核对窗口文字、刷新、历史和冷启动。工作树页只在当前候选或清单有明确裁决时显示该决定。另用上轮真实测试包建立合成旧库，复现建议被显示为 `accepted_limited`。新包重开后为 `undecided`，旧记录仍可查，重复刷新和第二次重启均未新增重复记录。
- 开发者在 Windows 隔离副本使用 Node.js 24.20.0 和 Electron 45.8.2 运行。两套类型检查通过。示例 31 项、客户端 43 项、打包测试 14 项通过，零跳过。包含公开固定版本和 P2.1-A 两套旧库升级。整包独立验收、原生交互、长测和私人项目未验。
- 两包各 73 份文件，已逐项核对实测包与本机副本的 SHA-256。包与 `typecheck.log`、`examples.log`、`client.log`、`packages.log`、`upgrade.log` 仅在本机修复工作树的忽略目录 `client/out/p2.1-b-local-fixes/verify-tree-21d8820/` 保留。

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| 本机正式包可执行文件（无测试桥） | `client/out/p2.1-b-local-fixes/verify-tree-21d8820/release/TraceDesk.exe` | `B0C2A3B6ED3F45D4A112623103AA8456DF166FA22FE38DF0E8439254FA1969A5` |
| 本机正式包应用归档 | `client/out/p2.1-b-local-fixes/verify-tree-21d8820/release/resources/app.asar` | `7E4E639F63477F124F4EB1D3CB565D82B74D0104C6CBF69202A8411CCA38F02C` |
| 测试包可执行文件（含测试桥） | `client/out/p2.1-b-local-fixes/verify-tree-21d8820/test-build/TraceDesk.exe` | `C4CDBA524C44FD04815E3C2BE65FE4FDCF460E98712D7B155E1975ECD7ED3565` |
| 测试包应用归档 | `client/out/p2.1-b-local-fixes/verify-tree-21d8820/test-build/resources/app.asar` | `A8DC3D798610E2C02337212D93F8FBD1A69B183A73B422C7899210EAA041E13D` |

## 下一项操作与停点

1. 复核本地主线版本与下列待办，等待负责人安排阶段验收。
2. 另行跟进正式依据切换后的反查、停写关联、交接自识别和普通界面的冻结候选入口。本轮未处理这四项。
3. 补查跨树许可提醒计数。合成复验中，先把一条本树运行存入 SQLite，再从清单转交同一运行并标明跨树且未获复用许可。加载核对已排除这条证据，但全局缺许可计数仍为 0。两份清单之间的转交用例已覆盖，数据库与清单组合的提醒漏计仍待修复。
4. 不推送远端或发布，保留任务分支和工作树。


## 已归档历史基线（P2.1-A 候选 #3 rev 3 · `95d83c4`）

负责人已按限定范围接受 P2.1-A，代码提交 `39aa927`，主线整合 `729712f`，已验交接 `8390759`。Windows 单用户离线验收范围、五项格式边界、未验环境、产物摘要和文件身份见[归档原件](https://github.com/bliss-fox/TraceDesk/blob/95d83c442ab3a3fc71dc42b7c3e93f3c51a6178f/docs/CURRENT_HANDOFF.md)，离线可用 `git show 95d83c4:docs/CURRENT_HANDOFF.md` 查回。

## 已归档历史基线（P1 候选 #3 rev 2 · `35ba83a`）

负责人已按 Windows 本地单用户、合成工程环境接受 P1，代码提交 `8eb7e6b`。30 分钟空闲长测只适用于 P1 候选 #2（`b4cc808`）。历史原件可用 `git show 35ba83a:docs/CURRENT_HANDOFF.md` 查回。

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
