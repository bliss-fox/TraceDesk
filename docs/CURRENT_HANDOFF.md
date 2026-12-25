# TraceDesk 当前交接｜P2.1-B 候选 #1 rev 2 待独立复验

2026-12-25 · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [长期记忆](PROJECT_MEMORY.md) · [复核契约](review-contract.md)

## 当前状态

- 当前状态：P2.1-B 候选 #1 rev 2 待独立复验（rev 1 `5022661` 因独立复验发现 2 项 High 与 2 项 Medium 边界回归而退回，已在 rev 2 修复并补齐回归测试）。负责人尚未作阶段验收、合入主线或发布 Release 决定。
- 本地任务分支 `perf/p2-1-b-soak-budget` 从已核实的 `main`（`0bafd11c85ddd166dec68e3942480ef7296f488c`）切出；尚未合入或推送至 `origin/main`（既有 `p2.1-b-local-fixes/`、`p2.1-b-security-hardening/` 与退回的 `p2.1-b-c1-*` 历史产物保留未动）。
- 候选 #1 rev 2 冻结代码提交为 `56b3e82ce842adc13668c907286259761a5595fb`（含安全加固 `d5daa67`、第一档清理 `0bafd11`、性能/内存优化 `5022661` 与 rev 1 退回修复 `56b3e82`），与本交接文档提交分开记录；冻结 `client/` 目录 Git 树为 `11467ce301c214a4020d4ce1e63d04315df6b109`。下列候选 #1 rev 2 隔离产物仅留存于本机忽略目录 `client/out/p2.1-b-c1r2-release/` 与 `client/out/p2.1-b-c1r2-test-build/`。

## 依据与核对（对应代码 `56b3e82ce842adc13668c907286259761a5595fb`）

- **P2.1-B 安全与可靠性加固（继承自 `d5daa67`）**：[scope.ts](../client/src/core/scope.ts) 纯 Node 词法状态机阻断 `[filter "x=y"]`、同行多节头、同行 `include/includeIf` 与点分 `[diff.*]` 绕过，配合 `GIT_CONFIG_COUNT`、剥离宿主 `GIT_*` 变量及 `.git`/`commonDir` 符号链接校验；[store.ts](../client/src/core/store.ts) 备份校验白名单拦截外部 `trigger`/`view`/虚拟表，单次流式暂存校验，修复热/冷恢复回滚，`revocations.json` 损坏 fail-closed 并持久化单树撤权与作废旧备份元数据，脱敏保留改为白名单结构重建；[worker/index.ts](../client/src/worker/index.ts) 5 处写操作统一包 `withWorkspaceWatchPaused`；[ipc.ts](../client/src/main/ipc.ts) 与 [worktree-view.ts](../client/src/renderer/worktree-view.ts) 对登记工作树显式展示完整路径、一次性消费缓存并校验双向同仓归属；[main/index.ts](../client/src/main/index.ts) 收窄 `file://` 放行至应用本地渲染目录；[shared.ts](../client/src/renderer/shared.ts) 抽离共享渲染层转义与草稿/焦点保护（`0bafd11`）。
- **P2.1-B 延迟与内存优化及 rev 1 退回修复（`5022661` → rev 2 `56b3e82`）**：[main/index.ts](../client/src/main/index.ts) 启动前调用 `app.disableHardwareAcceleration()` 消除托盘无窗态下 GPU 进程常驻内存；[scope.ts](../client/src/core/scope.ts) 与 [worktree-git.ts](../client/src/core/worktree-git.ts) 共享纯 Node `.git`/`commondir` 解析并在 rev 2 补齐中间符号链接/联接拦截、先 `realpathSync` 后解 `commondir`、区分 `ENOENT` 与目录/不可读 `commondir` 及 `objects/` 校验；`resolveCommitOidInRepo` 提高 `packed-refs` 上限至 `4 MiB` 并在超限或 `reftable` 时回退至 `git cat-file --batch-check`（修复 H-1），短哈希恢复 `git rev-parse --verify` 准确区分 `ambiguous_short_hash`（修复 H-2）；[delivery-verify.ts](../client/src/core/delivery-verify.ts) 与 [worktree-domain.ts](../client/src/core/worktree-domain.ts) 采用两轮原子双读并在 rev 2 对齐 `mainlineRef || 'main'`、`normalizeRelativePath` 与延后 `detectProjectWorkflowMode` 读取顺序（修复 M-2）。
- **开发者自验实测（Windows 11 / Node.js 24.20.0 / Electron 45.8.2，针对 rev 2 `56b3e82` 冻结包）**：严格 `tsc --noUnusedLocals --noUnusedParameters`（主进程与渲染层）及 `typecheck`/`build` 零错误；示例测试 **31/31**、客户端单元测试 **54/54**（含 [core.test.mjs](../client/test/core.test.mjs) 与 [worktrees-delivery.test.mjs](../client/test/worktrees-delivery.test.mjs) 新增的 H-1/H-2/M-1/M-2/L-1 回归测试）、隔离打包回归 **`packaged.test.mjs` 7/7 + `packaged-p2.test.mjs` 3/3（2 项缺旧 `p2.1-a-*` 冻结包升级子测试显式跳过）+ `packaged-p2b.test.mjs` 6/6** 全部通过（`31.5 s`）；对本仓库只读实机点验通过（P2.1-A 与 P2.1-B 双页一致识别 `56b3e82ce842adc13668c907286259761a5595fb`、4/4 本地 rev 2 候选包 SHA-256 校验通过、零阻塞冲突、沙箱检查全通过）；全仓 17 份 Markdown 相对链接 0 断链、`git diff --check` 无异常。
- **未验边界（待本轮独立复验与 30 分钟长测补齐）**：候选 #1 rev 2（`56b3e82`）尚未执行完整 30 分钟无窗长测与独立复验（rev 1 `5022661` 的 `32.6 s` 快速验证及旧版 `d5daa67`/`eb1d438` 的 `1,821 s` 长测均不归入 rev 2）；尚未做人工原生界面交互点按、系统休眠唤醒、物理断电或私人项目试用。

### 候选 #1 历史退回（rev 1 `5022661`）

- P2.1-B 候选 #1 rev 1（代码提交 `5022661d5a94b6ffb78a2593d299c23ce27f056e`，交接 `cccf8ae`）经独立只读复验退回，指出 2 项 High（`packed-refs > 128 KiB` / `reftable` 误报 `not_found`、短哈希冲突漏报 `ambiguous_short_hash`）与 2 项 Medium（中间联接/先解析 `commondir`/吞掉目录错误、`snapshotConsistencyToken` 路径与空 `mainlineRef` 不一致及 `detectProjectWorkflowMode` 早读）；上述问题均已在 rev 2（`56b3e82`）修复并新增单元测试覆盖。

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| 本机正式包可执行文件（无测试桥） | `client/out/p2.1-b-c1r2-release/TraceDesk-win32-x64/TraceDesk.exe` | `845D064A21D85B6759A1F2D032B670B9C84AE33AC9261F5BC7A6AA3DE9D9CEBE` |
| 本机正式包应用归档 | `client/out/p2.1-b-c1r2-release/TraceDesk-win32-x64/resources/app.asar` | `FB37D964BE0B99172035855424186D4627D0F834720F5B7D710C2C867A48F360` |
| 测试包可执行文件（含测试桥） | `client/out/p2.1-b-c1r2-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `B81FCECC1E5739EB6A12357A26EC088DFAC3E492451B9B76821CBA9D1A77CA00` |
| 测试包应用归档 | `client/out/p2.1-b-c1r2-test-build/TraceDesk-win32-x64/resources/app.asar` | `774AAD4842D6B81A001916D5C138E5A0D58B41EF200F2654E6A414A92118E3FA` |

## 下一项操作与停点

1. 下一责任角色为独立复验者。针对冻结候选 #1 rev 2 代码 `56b3e82ce842adc13668c907286259761a5595fb` 与 `client/out/p2.1-b-c1r2-{release,test-build}/` 复核四项退回修复并给出复验结论；通过后立即在同一 rev 2 测试包上执行完整 30 分钟无窗长测，并按负责人已授范围合入推送 `origin/main`。
2. 代码提交号、目录树和本机实测包分别核对。开发者自测通过不代表独立复验、阶段验收或发布 Release。
3. 清理旧分支/工作树/旧产物与发布二进制 Release 均不在本次授权范围内，仍须另行确认。

## 已归档历史基线（P2.1-A 候选 #3 rev 3 · `95d83c4`）

负责人已按限定范围接受 P2.1-A，代码提交 `39aa927`，主线整合 `729712f`，已验交接 `8390759`。Windows 单用户离线验收范围、五项格式边界、未验环境、产物摘要和文件身份见[归档原件](https://github.com/bliss-fox/TraceDesk/blob/95d83c442ab3a3fc71dc42b7c3e93f3c51a6178f/docs/CURRENT_HANDOFF.md)，离线可用 `git show 95d83c4:docs/CURRENT_HANDOFF.md` 查回。

## 已归档历史基线（P1 候选 #3 rev 2 · `35ba83a`）

负责人已按 Windows 本地单用户、合成工程环境接受 P1，代码提交 `8eb7e6b`。30 分钟空闲长测只适用于 P1 候选 #2（`b4cc808`）。历史原件可用 `git show 35ba83a:docs/CURRENT_HANDOFF.md` 查回。

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
