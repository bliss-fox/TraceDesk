# TraceDesk 当前交接｜P2.1-B 开发中

2026-12-25 · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [长期记忆](PROJECT_MEMORY.md) · [复核契约](review-contract.md)

## 当前状态

- 当前状态：P2.1-B 开发与安全加固中。负责人尚未作阶段验收或发布 Release 决定。
- 本地任务分支 `fix/p2-1-b-security-hardening` 从 `5e620eacb768a25a199d72b4b6d474d60823ed75` 切出；负责人已授权在完成新包点验与 30 分钟空闲长测后快进合入 `main` 并推送远端 `origin/main`（原 `client/out/p2.1-b-local-fixes/verify-tree-0b9af0e0/` 冻结产物保留未动）。
- 代码提交（`d5daa67e37088e09eb487a5115bf34bfef51550c`）与文档交接提交分开记录，`client/` 目录 Git 树为 `50437b15340b9cef3cc7f894c1c353d425b0c96e`。下列新构建产物仅在本机忽略目录 `client/out/p2.1-b-security-hardening/` 留存。

## 依据与核对（对应代码 `d5daa67e37088e09eb487a5115bf34bfef51550c`）

- **P0 安全与可靠性加固**：重写 [scope.ts](../client/src/core/scope.ts) 纯 Node 词法状态机阻断 `[filter "x=y"]`、同行多节头、同行 `include/includeIf` 与点分 `[diff.*]` 绕过，配合 `GIT_CONFIG_COUNT` 与剥离宿主 `GIT_*` 变量及 `.git`/`commonDir` 符号链接校验；[store.ts](../client/src/core/store.ts) 备份校验新增 `sqlite_master` 白名单拦截外部 `trigger`/`view`/虚拟表，改为单次有界流式暂存校验，修复热恢复回滚句柄泄漏与冷恢复回滚，`revocations.json` 损坏改为 fail-closed 并持久化单棵兄弟工作树撤权与作废旧备份元数据，脱敏保留改为白名单结构重建，单树撤权废除全局盲替换 `deepScrub`；[worker/index.ts](../client/src/worker/index.ts) 为 5 处 `stopWorkspace` 写操作统一包 `withWorkspaceWatchPaused`（`try/finally`），防止校验报错瘫痪后台监听；[ipc.ts](../client/src/main/ipc.ts) 与 [worktree-view.ts](../client/src/renderer/worktree-view.ts) 对登记工作树显式展示完整路径、一次性消费缓存并强校验双向同仓实例归属；补齐渲染层 3 处 HTML 转义并将 [main/index.ts](../client/src/main/index.ts) `file://` 放行收窄至应用本地渲染目录。
- **P1 正确性与契约对齐**：补齐 `freezeCandidate` / `recordDeliveryRun` / `saveWorktreeConfig` 强校验与 `reauthorizeSiblingWorktree` / `pickAndReverseLookupDeliveryFile` 的 `reauth_required` 前置守卫；修复 [reconciler.ts](../client/src/core/reconciler.ts) 兄弟树完整性校验与纯根目录监听不重复重建；将 `backupStatus.verified` 等动态维度纳入 [worktree-domain.ts](../client/src/core/worktree-domain.ts) 指纹并在 `createBackup` 后刷新工作树快照；修复运行去重、跨树许可、反查标注与远端回执混合时区/`remoteName` 校验；[domain.ts](../client/src/core/domain.ts) 与 `run_variants` 改用规范键序 JSON 摘要；[project-adapters.ts](../client/src/core/project-adapters.ts) 读取 `evidenceSections` 标题修复本仓 `tested_commit` 丢失并泛化 Genesis 阶段冲突检查且不再误标 `localHead` 为 `signoff_commit`。项目评估器升为 `p2.1b-eval-v4`，工作树评估器升为 `p2.1b-wt-v5`。
- **P2 体验、测试卫生与文档同步**：渲染层仅重绘当前可见 Tab 并为 P2.1-A/B 表单增加草稿/焦点保护、补齐切页与恢复选区守卫、缓存复位与离线回执删除；排空子进程 `stdout`/`stderr` 并校验 `--test-pipe` 前缀；[packaged-p2.test.mjs](../client/test/packaged-p2.test.mjs) 将缺旧冻结包升级子项改为显式 `sub.skip(...)`；同步滞后的设计、调研、契约、记忆与 README 说明。
- 本轮在 Windows（Node.js 24.20.0、Electron 45.8.2）实测结果：双配置 `typecheck` 零错误、`build` 通过；示例测试 **31/31**、客户端单元测试 **54/54**（含新增 `C5`、`S5`、`P2A-17`、拆分后 `P2B-08` 与 `P2B-09`）、隔离打包回归 **`packaged.test.mjs` 7/7 + `packaged-p2.test.mjs` 3/3（2 项缺旧包升级子测试显式跳过）+ `packaged-p2b.test.mjs` 6/6（含 `P2BPKG-06` 监听存活实测）** 全部通过，0 失败；全仓 17 份 Markdown 相对链接/锚点 0 断链、`git diff --check` 无异常。
- **P2.1-B 实机点验与 30 分钟空闲资源长测**（针对下列 `test-build/TraceDesk-win32-x64/TraceDesk.exe`，Windows 11 / 24 核 / 63.4 GiB RAM）：（1）对本仓库只读实机点验通过，P2.1-A 与 P2.1-B 双页均一致识别 `d5daa67e37088e09eb487a5115bf34bfef51550c`、4/4 本地包 SHA-256 校验通过、识别 6 条登记项且零冲突、沙箱检查全通过；（2）10,000 文件 / 100 份清单 / 双授权 Git 工作树下托盘无窗（`windowOpen=false`）30 分钟长测（1,821 秒，31 次采样）：冷启动 `243 ms`、20 次突发保存合并为 `1` 次核对、空闲单核 CPU 均值 `0.36%`（`< 1%` 预算内）、句柄无泄漏（`2304 → 2277`，稳定 5 进程）、30 分钟后监听依然存活响应（`3,467 ms`）；**两项已知边界超预算如实保留**：私有内存均值 `197.42 MiB` / 末尾 `199.74 MiB` 但峰值 `200.93 MiB`（略超 `200 MiB` 目标 `+0.93 MiB`），双树 10,000 文件下通知 P50 `3,547 ms` / P95 `3,875 ms`（超 `2,000 ms` 目标，主因双树双读三重 Git 探查）。未做整包独立验收、人工原生交互点按或私人项目试用。

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| 本机正式包可执行文件（无测试桥） | `client/out/p2.1-b-security-hardening/release/TraceDesk-win32-x64/TraceDesk.exe` | `3C92F2043FCB1B5A6F9D52F9BCBF2836C87747A6468C68AA40B5E86DD105EA6A` |
| 本机正式包应用归档 | `client/out/p2.1-b-security-hardening/release/TraceDesk-win32-x64/resources/app.asar` | `D9A15E3BB6CE737BFD63EADC3BE6838BCB2F0AADB1CA10FCDF1B4CF20E6ED5A3` |
| 测试包可执行文件（含测试桥） | `client/out/p2.1-b-security-hardening/test-build/TraceDesk-win32-x64/TraceDesk.exe` | `98644B599A313E0D3DCEDD9DD26F750E01A36801EF5A0C94A039B791A2AFDE0A` |
| 测试包应用归档 | `client/out/p2.1-b-security-hardening/test-build/TraceDesk-win32-x64/resources/app.asar` | `07E781EA49B6720FD17C70D7CCCECBE3EF26E098E7890C3D1092C4242D3396D5` |

## 下一项操作与停点

1. 下一责任角色为项目负责人。复核已合入 `main` 的安全加固范围与 P2.1-B 30 分钟长测边界（特别是双树 10,000 文件下的 `3,875 ms` P95 延迟与 `200.93 MiB` 内存峰值），决定是否先优化三重 Git 探查后再冻结 P2.1-B 正式候选并安排独立复验。
2. 代码提交号、目录树和本机实测包分别核对。合入并推送 `main` 与开发者自测/长测通过不代表阶段验收或发布 Release。
3. 本次授权止于合入并推送 `main`。保留本地分支 `fix/p2-1-b-security-hardening` 与两套本机实测包，清理分支/工作树与发布 Release 均另需明确授权。

## 已归档历史基线（P2.1-A 候选 #3 rev 3 · `95d83c4`）

负责人已按限定范围接受 P2.1-A，代码提交 `39aa927`，主线整合 `729712f`，已验交接 `8390759`。Windows 单用户离线验收范围、五项格式边界、未验环境、产物摘要和文件身份见[归档原件](https://github.com/bliss-fox/TraceDesk/blob/95d83c442ab3a3fc71dc42b7c3e93f3c51a6178f/docs/CURRENT_HANDOFF.md)，离线可用 `git show 95d83c4:docs/CURRENT_HANDOFF.md` 查回。

## 已归档历史基线（P1 候选 #3 rev 2 · `35ba83a`）

负责人已按 Windows 本地单用户、合成工程环境接受 P1，代码提交 `8eb7e6b`。30 分钟空闲长测只适用于 P1 候选 #2（`b4cc808`）。历史原件可用 `git show 35ba83a:docs/CURRENT_HANDOFF.md` 查回。

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
