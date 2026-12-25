# TraceDesk 当前交接｜P2.1-B 候选 #1 rev 2 待负责人裁决

2026-12-25 · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [长期记忆](PROJECT_MEMORY.md) · [复核契约](review-contract.md)

## 当前状态

- 当前状态：P2.1-B 候选 #1 rev 2 待负责人裁决。独立只读复验（`ACCEPT_WITH_RESERVATIONS`）与完整 30 分钟托盘无窗长测（5/5 预算达标）均已完成；负责人尚未作阶段验收或发布 Release 决定。
- 本地任务分支 `perf/p2-1-b-soak-budget` 从已核实的 `main`（`0bafd11c85ddd166dec68e3942480ef7296f488c`）切出；负责人已授权在完成独立复验与 30 分钟长测后快进合入 `main` 并推送至 `origin/main`（既有 `p2.1-b-local-fixes/`、`p2.1-b-security-hardening/` 与先前 `p2.1-b-c1-*` 历史产物保留未动）。
- 候选 #1 rev 2 冻结代码提交为 `56b3e82ce842adc13668c907286259761a5595fb`（含安全加固 `d5daa67`、第一档清理 `0bafd11`、性能/内存优化 `5022661` 与 rev 2 修复 `56b3e82`），与本交接文档提交分开记录；冻结 `client/` 目录 Git 树为 `11467ce301c214a4020d4ce1e63d04315df6b109`。下列候选 #1 rev 2 隔离产物仅留存于本机忽略目录 `client/out/p2.1-b-c1r2-release/` 与 `client/out/p2.1-b-c1r2-test-build/`。

## 依据与核对（对应代码 `56b3e82ce842adc13668c907286259761a5595fb`）

- **P2.1-B 安全与可靠性加固（继承自 `d5daa67`）**：[scope.ts](../client/src/core/scope.ts) 纯 Node 词法状态机阻断 `[filter "x=y"]`、同行多节头、同行 `include/includeIf` 与点分 `[diff.*]` 绕过，配合 `GIT_CONFIG_COUNT`、剥离宿主 `GIT_*` 变量及 `.git`/`commonDir` 符号链接校验；[store.ts](../client/src/core/store.ts) 备份校验白名单拦截外部 `trigger`/`view`/虚拟表，单次流式暂存校验，修复热/冷恢复回滚，`revocations.json` 损坏 fail-closed 并持久化单树撤权与作废旧备份元数据，脱敏保留改为白名单结构重建；[worker/index.ts](../client/src/worker/index.ts) 5 处写操作统一包 `withWorkspaceWatchPaused`；[ipc.ts](../client/src/main/ipc.ts) 与 [worktree-view.ts](../client/src/renderer/worktree-view.ts) 对登记工作树显式展示完整路径、一次性消费缓存并校验双向同仓归属；[main/index.ts](../client/src/main/index.ts) 收窄 `file://` 放行至应用本地渲染目录；[shared.ts](../client/src/renderer/shared.ts) 抽离共享渲染层转义与草稿/焦点保护（`0bafd11`）。
- **P2.1-B 延迟与内存优化及 rev 1 退回修复（`5022661` → rev 2 `56b3e82`）**：[main/index.ts](../client/src/main/index.ts) 启动前调用 `app.disableHardwareAcceleration()` 消除托盘无窗态下 GPU 进程常驻内存；[scope.ts](../client/src/core/scope.ts) 与 [worktree-git.ts](../client/src/core/worktree-git.ts) 共享纯 Node `.git`/`commondir` 解析并在 rev 2 补齐中间符号链接/联接拦截、先 `realpathSync` 后解 `commondir`、区分 `ENOENT` 与目录/不可读 `commondir` 及 `objects/` 校验；`resolveCommitOidInRepo` 提高 `packed-refs` 上限至 `4 MiB` 并在超限或 `reftable` 时回退至 `git cat-file --batch-check`（修复 H-1），短哈希恢复 `git rev-parse --verify` 准确区分 `ambiguous_short_hash`（修复 H-2）；[delivery-verify.ts](../client/src/core/delivery-verify.ts) 与 [worktree-domain.ts](../client/src/core/worktree-domain.ts) 采用两轮原子双读并在 rev 2 对齐 `mainlineRef || 'main'`、`normalizeRelativePath` 与延后 `detectProjectWorkflowMode` 读取顺序（修复 M-2）。
- **独立只读复验（Windows 11 / Node.js 24.20.0 / Electron 45.8.2，针对冻结代码 `56b3e82` 与下列 `p2.1-b-c1r2-*` 隔离包）**：独立只读复验者（`tokless-reviewer`）在零修改仓库前提下逐项核对，给出 **`ACCEPT_WITH_RESERVATIONS`** 结论（零 Blocker / High / Medium 缺陷，唯一保留项为补齐本轮 30 分钟长测）：（1）4/4 本地 rev 2 产物 SHA-256 与下表完全一致，`release/resources/app.asar` 彻底剥离 `test-control.js`，新鲜编译源码与 ASAR 字节逐一等价（正式包 `25/25`、测试包 `26/26`），两份 `TraceDesk.exe` 全部 5 项安全熔丝生效；（2）全部 4 项 rev 1 退回缺陷在隔离对抗仓库独立复测验证修复（含 `>128 KiB` 与 `>4 MiB` `packed-refs`、带注释标签、`reftable`、commit+commit 冲突与 commit+blob 消歧、多类中间 NTFS 联接与非法 `commondir`、空 `mainlineRef` 与 `docs//m.json`）；（3）双配置严格 `tsc --noUnusedLocals --noUnusedParameters` 零错误、示例测试 **31/31**、客户端单元测试 **54/54**（`37.2 s`）、隔离打包回归 **`packaged.test.mjs` 7/7 + `packaged-p2.test.mjs` 3/3（2 项缺旧 `p2.1-a-*` 冻结包升级子测试显式跳过）+ `packaged-p2b.test.mjs` 6/6** 全部通过；全仓 17 份 Markdown 相对链接 0 断链、`git diff --check` 无异常。
- **P2.1-B 候选 #1 rev 2 实机点验与 30 分钟正式无窗长测（针对下方 `p2.1-b-c1r2-test-build`，Windows 11 / 24 核 / 63.4 GiB RAM）**：（1）对本仓库只读实机点验通过（P2.1-A 与 P2.1-B 双页一致识别 `56b3e82ce842adc13668c907286259761a5595fb`、4/4 本地 rev 2 候选包 SHA-256 校验通过、零阻塞冲突、沙箱检查全通过）；（2）10,000 文件 / 100 份清单 / 双授权 Git 工作树下托盘无窗（`windowOpen=false`）完整 30 分钟长测（`1,823.4 s`、`31` 次采样），**全部 5/5 试验预算通过**：冷启动 `222 ms`、热项目核对 `1,121 ms`、热工作树核对 `953 ms`、通知 **P50 `1,393 ms` / P95 `1,452 ms`**（`< 2,000 ms` 预算内，较 `eb1d438` 的 `3,875 ms` 提速 `2.7×`）、20 次突发保存合并为 `1` 次核对（`1,409 ms`）、关通知 500 ms 定时恢复 `1,539 ms`；私有内存起始 `148.64 MiB` → 末尾 **`147.85 MiB`**（均值 `144.85 MiB`、峰值 **`148.64 MiB`** `< 200 MiB`，较 `eb1d438` 峰值 `200.93 MiB` 下降 `52.29 MiB`，30 分钟零泄漏）、空闲单核 CPU **`0.12%`**（`< 1%`）、句柄无泄漏（`2142 → 2112`，稳定 5 进程）、30 分钟后监听响应 **`1,415 ms`**（`< 2,000 ms`）。
- **未验边界**：历史 `P2PKG-03B` / `P2PKG-03C` 升级子项因本机缺少归档 `p2.1-a-*` 旧包而显式跳过；尚未做人工原生界面交互点按、系统休眠唤醒、物理断电、非 Windows 平台或真实私人项目试用。

### 候选 #1 历史退回（rev 1 `5022661`）

- P2.1-B 候选 #1 rev 1（代码提交 `5022661d5a94b6ffb78a2593d299c23ce27f056e`，交接 `cccf8ae`）经独立只读复验退回，指出 2 项 High（`packed-refs > 128 KiB` / `reftable` 误报 `not_found`、短哈希冲突漏报 `ambiguous_short_hash`）与 2 项 Medium（中间联接/先解析 `commondir`/吞掉目录错误、`snapshotConsistencyToken` 路径与空 `mainlineRef` 不一致及 `detectProjectWorkflowMode` 早读）；上述问题均已在 rev 2（`56b3e82`）修复、补齐单元测试并经独立复验确认关闭。

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| 本机正式包可执行文件（无测试桥） | `client/out/p2.1-b-c1r2-release/TraceDesk-win32-x64/TraceDesk.exe` | `845D064A21D85B6759A1F2D032B670B9C84AE33AC9261F5BC7A6AA3DE9D9CEBE` |
| 本机正式包应用归档 | `client/out/p2.1-b-c1r2-release/TraceDesk-win32-x64/resources/app.asar` | `FB37D964BE0B99172035855424186D4627D0F834720F5B7D710C2C867A48F360` |
| 测试包可执行文件（含测试桥） | `client/out/p2.1-b-c1r2-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `B81FCECC1E5739EB6A12357A26EC088DFAC3E492451B9B76821CBA9D1A77CA00` |
| 测试包应用归档 | `client/out/p2.1-b-c1r2-test-build/TraceDesk-win32-x64/resources/app.asar` | `774AAD4842D6B81A001916D5C138E5A0D58B41EF200F2654E6A414A92118E3FA` |

## 下一项操作与停点

1. 下一责任角色为项目负责人。按已合入 `main` 的冻结候选 #1 rev 2 代码 `56b3e82ce842adc13668c907286259761a5595fb`、本机隔离正式包 `client/out/p2.1-b-c1r2-release/`、独立复验结论与 30 分钟长测回执，视需要做人工原生界面点验并作出 P2.1-B 阶段接受、限定接受或退回裁决。
2. 代码提交号、目录树、独立复验与 30 分钟长测通过以及合入推送 `main` 均不代表阶段验收或发布 Release。
3. 清理本地分支/工作树/旧构建产物与发布二进制 Release 均不在本次授权范围内，仍须负责人另行明确授权。

## 已归档历史基线（P2.1-A 候选 #3 rev 3 · `95d83c4`）

负责人已按限定范围接受 P2.1-A，代码提交 `39aa927`，主线整合 `729712f`，已验交接 `8390759`。Windows 单用户离线验收范围、五项格式边界、未验环境、产物摘要和文件身份见[归档原件](https://github.com/bliss-fox/TraceDesk/blob/95d83c442ab3a3fc71dc42b7c3e93f3c51a6178f/docs/CURRENT_HANDOFF.md)，离线可用 `git show 95d83c4:docs/CURRENT_HANDOFF.md` 查回。

## 已归档历史基线（P1 候选 #3 rev 2 · `35ba83a`）

负责人已按 Windows 本地单用户、合成工程环境接受 P1，代码提交 `8eb7e6b`。30 分钟空闲长测只适用于 P1 候选 #2（`b4cc808`）。历史原件可用 `git show 35ba83a:docs/CURRENT_HANDOFF.md` 查回。

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
