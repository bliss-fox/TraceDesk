# TraceDesk 当前交接｜P2.1-B 候选 #1 待独立复验

2026-12-25 · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [长期记忆](PROJECT_MEMORY.md) · [复核契约](review-contract.md)

## 当前状态

- 当前状态：P2.1-B 候选 #1 待独立复验。负责人尚未作阶段验收、合入主线或发布 Release 决定。
- 本地任务分支 `perf/p2-1-b-soak-budget` 从已核实的 `main`（`0bafd11c85ddd166dec68e3942480ef7296f488c`）切出；尚未合入或推送至 `origin/main`（原 `client/out/p2.1-b-local-fixes/` 与 `client/out/p2.1-b-security-hardening/` 历史产物保留未动）。
- 候选 #1 冻结代码提交为 `5022661d5a94b6ffb78a2593d299c23ce27f056e`（含基线安全加固 `d5daa67`、第一档冗余清理 `0bafd11` 与本轮性能/内存优化 `5022661`），与本交接文档提交分开记录；冻结 `client/` 目录 Git 树为 `dcfdb6a4f2c70e80c7f054edbfe5ac9bda9097b5`。下列候选 #1 隔离产物仅留存于本机忽略目录 `client/out/p2.1-b-c1-release/` 与 `client/out/p2.1-b-c1-test-build/`。

## 依据与核对（对应代码 `5022661d5a94b6ffb78a2593d299c23ce27f056e`）

- **P2.1-B 安全与可靠性加固（继承自 `d5daa67`）**：[scope.ts](../client/src/core/scope.ts) 纯 Node 词法状态机阻断 `[filter "x=y"]`、同行多节头、同行 `include/includeIf` 与点分 `[diff.*]` 绕过，配合 `GIT_CONFIG_COUNT`、剥离宿主 `GIT_*` 变量及 `.git`/`commonDir` 符号链接校验；[store.ts](../client/src/core/store.ts) 备份校验白名单拦截外部 `trigger`/`view`/虚拟表，单次流式暂存校验，修复热/冷恢复回滚，`revocations.json` 损坏 fail-closed 并持久化单树撤权与作废旧备份元数据，脱敏保留改为白名单结构重建；[worker/index.ts](../client/src/worker/index.ts) 5 处写操作统一包 `withWorkspaceWatchPaused`；[ipc.ts](../client/src/main/ipc.ts) 与 [worktree-view.ts](../client/src/renderer/worktree-view.ts) 对登记工作树显式展示完整路径、一次性消费缓存并校验双向同仓归属；[main/index.ts](../client/src/main/index.ts) 收窄 `file://` 放行至应用本地渲染目录；[shared.ts](../client/src/renderer/shared.ts) 抽离共享渲染层转义与草稿/焦点保护（`0bafd11`）。
- **P2.1-B 延迟与无窗内存预算优化（`5022661`）**：[main/index.ts](../client/src/main/index.ts) 启动前调用 `app.disableHardwareAcceleration()` 消除纯文本工作台在托盘无窗态下 `64–93 MiB` 的 GPU 进程常驻内存；[scope.ts](../client/src/core/scope.ts) 与 [worktree-git.ts](../client/src/core/worktree-git.ts) 共享纯 Node `.git`/`commondir` 路径与符号链接解析（先检配置安全再调用 Git）、直接读取 porcelain v2 `# branch.upstream` 与本地松散/打包引用、纯 Node 检测 `shallow` 仓库并将 `compareCommitsInRepo` 与子路径树查询收敛为单次 `git cat-file --batch-check`（同时由对称差计数直接推导祖先包含关系，去除冗余 `merge-base --is-ancestor`）；[delivery-verify.ts](../client/src/core/delivery-verify.ts) 与 [worktree-domain.ts](../client/src/core/worktree-domain.ts) 将跨工作树三重扫描收敛为两轮原子双读（直接核对已读评估令牌与复读令牌）并加入单次评估内局部缓存，单次核对 `git.exe` 派生次数从 `45` 次降至 `7` 次。
- **开发者自验实测（Windows 11 / Node.js 24.20.0 / Electron 45.8.2，针对 `5022661` 冻结包）**：严格 `tsc --noUnusedLocals --noUnusedParameters`（主进程与渲染层）及 `typecheck`/`build` 零错误；示例测试 **31/31**、客户端单元测试 **54/54**（总耗时从 `126.7 s` 降至 `43.7 s`）、隔离打包回归 **`packaged.test.mjs` 7/7 + `packaged-p2.test.mjs` 3/3（2 项缺旧 `p2.1-a-*` 冻结包升级子测试显式跳过）+ `packaged-p2b.test.mjs` 6/6** 全部通过（总耗时从 `89.3 s` 降至 `32.6 s`）；对本仓库只读实机点验通过（P2.1-A 与 P2.1-B 双页一致识别 `5022661d5a94b6ffb78a2593d299c23ce27f056e`、4/4 本地候选包 SHA-256 校验通过、零阻塞冲突、沙箱检查全通过）；全仓 17 份 Markdown 相对链接 0 断链、`git diff --check` 无异常。
- **P2.1-B 候选 #1 资源与延迟快速验证（32.6 s，非 30 分钟长测）**：使用下方 `p2.1-b-c1-test-build` 在 10,000 文件 / 100 份清单 / 双授权 Git 工作树下实测（250 ms 防抖）：冷启动 `190 ms`、热项目核对 `742 ms`、热工作树核对 `563 ms`、通知 **P50 `995 ms` / P95 `1,016 ms`**（`< 2,000 ms` 预算内，较 `eb1d438` 的 `3,875 ms` 提速 `3.8×`）、20 次突发保存合并为 `1` 次核对（`1,127 ms`）、关通知 500 ms 定时恢复 `1,206 ms`；托盘无窗（`windowOpen=false`）采样 `32.6 s`：私有内存峰值 **`145.75 MiB`** / 末值 **`134.81 MiB`**（`< 200 MiB` 预算内，较 `eb1d438` 峰值 `200.93 MiB` 下降 `55.18 MiB`）、空闲单核 CPU `0.19%`（`< 1%`）、句柄稳定（`2151 → 2148`）、空闲后通知响应 `1,011 ms`。**未验边界**：候选 #1（`5022661`）尚未补跑完整 30 分钟长测（此前 `1,821 s` 长测数据仅属于旧版 `d5daa67`/`eb1d438`，不归入候选 #1）；尚未做独立复验、人工原生界面交互点按、系统休眠唤醒、物理断电或私人项目试用。

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| 本机正式包可执行文件（无测试桥） | `client/out/p2.1-b-c1-release/TraceDesk-win32-x64/TraceDesk.exe` | `D5D3D39DBA83853244AFEC52ECC66CC63644AAD3783F74F629931F19739D2796` |
| 本机正式包应用归档 | `client/out/p2.1-b-c1-release/TraceDesk-win32-x64/resources/app.asar` | `2AFA2E2A6475402A5DB027972794AE9269CDE76A6CED513EB0C45E2461B1B301` |
| 测试包可执行文件（含测试桥） | `client/out/p2.1-b-c1-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `3B757471F50E20D9D309C0EBDB7253804646ADCB2158352996592E4B8959CF51` |
| 测试包应用归档 | `client/out/p2.1-b-c1-test-build/TraceDesk-win32-x64/resources/app.asar` | `9409327CC430BBD0A69EB017EFC8017AA37415D1F351A4949D022426B9436FBA` |

## 下一项操作与停点

1. 下一责任角色为独立复验者与项目负责人。按冻结候选 #1 代码 `5022661d5a94b6ffb78a2593d299c23ce27f056e` 及 `client/out/p2.1-b-c1-{release,test-build}/` 决定是否补跑完整 30 分钟无窗长测，并开展独立复验与真实本机界面点验。
2. 代码提交号、目录树和本机实测包分别核对。开发者自测与 32.6 s 快速基准通过不代表独立复验、阶段验收、合入主线或发布 Release。
3. 本次工作止于在任务分支 `perf/p2-1-b-soak-budget` 冻结候选 #1 产物与交接记录。合入并推送 `main`、清理旧分支/工作树/产物与发布 Release 均另需负责人明确授权。

## 已归档历史基线（P2.1-A 候选 #3 rev 3 · `95d83c4`）

负责人已按限定范围接受 P2.1-A，代码提交 `39aa927`，主线整合 `729712f`，已验交接 `8390759`。Windows 单用户离线验收范围、五项格式边界、未验环境、产物摘要和文件身份见[归档原件](https://github.com/bliss-fox/TraceDesk/blob/95d83c442ab3a3fc71dc42b7c3e93f3c51a6178f/docs/CURRENT_HANDOFF.md)，离线可用 `git show 95d83c4:docs/CURRENT_HANDOFF.md` 查回。

## 已归档历史基线（P1 候选 #3 rev 2 · `35ba83a`）

负责人已按 Windows 本地单用户、合成工程环境接受 P1，代码提交 `8eb7e6b`。30 分钟空闲长测只适用于 P1 候选 #2（`b4cc808`）。历史原件可用 `git show 35ba83a:docs/CURRENT_HANDOFF.md` 查回。

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
