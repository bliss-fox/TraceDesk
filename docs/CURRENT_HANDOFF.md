# TraceDesk 当前交接｜P2.1-B 开发中

2026-12-23 · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [长期记忆](PROJECT_MEMORY.md) · [复核契约](review-contract.md)

## 当前状态

- 当前状态：P2.1-B 开发中。本轮修复交付包定位、ReplayDelta 进度识别和预览读取范围，并补回归测试。
- 本地主线基线为 `95d83c442ab3a3fc71dc42b7c3e93f3c51a6178f`。本轮整合范围包括 `codex/p2-1-b-worktrees` 至 `b9949a03e0a3b187222835230d3daf395737501b` 的 5 个提交、下列修复与本次交接。负责人授权验证并提交到本地 `main`，阶段验收另行决定。

## 依据与核对（对应代码 `b044604a7192c0b0f987d9d73e3281c3b5795c55`）

- [交付与工作树测试](../client/test/worktrees-delivery.test.mjs)覆盖同树齐件、跨树分散、路径或摘要缺失、补齐与重复核对。清单和交接表重复记载同一产物时保留两个出处。测试包缺项时，正式包单列。工作树评估器升至 `p2.1b-wt-v2`。
- [项目适配测试](../client/test/project-adapters.test.mjs)核对报告建议、启动、冲突与未知。预览只查路径与元数据，授权后才读取勾选文档。工作流约定、Git 与交付文件按各自许可核对。项目评估器升至 `p2.1b-eval-v2`。旧快照保留原判断，新版本只追加一次重评。
- 开发者在隔离副本使用 Node.js 24.20.0、Electron 45.8.2 构建，核对 Git 文件树与上述代码提交一致。两套 TypeScript 类型检查通过。示例 31 项、客户端 39 项、Windows 打包测试 13 项全部通过，无跳过。P2A-10 实测 Genesis 三版和 ReplayDelta 两版公开副本。[打包回归](../client/test/packaged-p2.test.mjs)从 P2.1-A 候选 #2 和 #3 rev 2 的原测试包分别创建旧库，验证升级到本轮版本。
- 独立复验者在合成副本复现了邻近任务误报开工和清单漏行误报齐件。修复后重编译复跑两组反例、三树交付对照及预览读取检查，结果符合预期。独立复验限于核心逻辑。未做整包独立验收、原生文件选择、长测或私人项目验证。
- 下列路径相对于 `codex/p2-1-b-worktrees` 的工作树。两包各 73 份文件，已逐项核对实测包与本机副本的 SHA-256。实测包和 `typecheck.log`、`examples.log`、`client.log`、`packages.log` 仅保存在该工作树的忽略目录 `client/out/p2.1-b-local-fixes/verify-b044604/`。原有 `p2.1-b-c1-*` 包未改动。

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| 本机正式包可执行文件（无测试桥） | `client/out/p2.1-b-local-fixes/verify-b044604/release/TraceDesk.exe` | `C4014708B58AC97AFBF80F0ED910BA95F200FEF316AE961961437EAB03EFA9C5` |
| 本机正式包应用归档 | `client/out/p2.1-b-local-fixes/verify-b044604/release/resources/app.asar` | `36E36555387CDDF8B99752ADCCFBBD3C3910644F7BBA4B553E26EA7979BC1418` |
| 测试包可执行文件（含测试桥） | `client/out/p2.1-b-local-fixes/verify-b044604/test-build/TraceDesk.exe` | `8F98C8368E57140A56523E2D8E6FC179141EA009F2282A718826DA0A381B764D` |
| 测试包应用归档 | `client/out/p2.1-b-local-fixes/verify-b044604/test-build/resources/app.asar` | `38AA54A2890BA49582C147840BC0B9EED18E7542F31BFCF435C69895BE03A862` |

## 下一项操作与停点

1. 核对本地 `main` 与本次交接版本，等待负责人另行安排候选冻结与整包独立复验。
2. 不推送远端，不发布 Release，保留任务分支和工作树。

## 已归档历史基线（P2.1-A 候选 #3 rev 3 · `95d83c4`）

负责人已按限定范围接受 P2.1-A，代码提交 `39aa927`，主线整合 `729712f`，已验交接 `8390759`。Windows 单用户离线验收范围、五项格式边界、未验环境、产物摘要和文件身份见[归档原件](https://github.com/bliss-fox/TraceDesk/blob/95d83c442ab3a3fc71dc42b7c3e93f3c51a6178f/docs/CURRENT_HANDOFF.md)，离线可用 `git show 95d83c4:docs/CURRENT_HANDOFF.md` 查回。

## 已归档历史基线（P1 候选 #3 rev 2 · `35ba83a`）

负责人已按 Windows 本地单用户、合成工程环境接受 P1，代码提交 `8eb7e6b`。30 分钟空闲长测只适用于 P1 候选 #2（`b4cc808`）。历史原件可用 `git show 35ba83a:docs/CURRENT_HANDOFF.md` 查回。

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
