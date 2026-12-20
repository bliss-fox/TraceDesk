# TraceDesk 当前交接｜P1 最终收尾（候选 #3 打包完成，待独立复验与负责人裁决）

2026-12-20 · 第 4 版（P1 候选 #3 · 已合入远端 `main` 愿景与三种记忆设计 `af76835`） · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [愿景](PROJECT_VISION.md#shared-vision) · [产品形态](product-form.md#memories) · [系统设计](design.md#memory-boundaries) · [调研与实施](client-study.md) · [复核契约 v0.2](review-contract.md) · [换机](PROJECT_MEMORY.md#move)

## 愿景与长期定位（合入自 `origin/main` `af76835`）

长期定位为本地优先的个人工程工作台，继续以独立工程复核客户端为产品主体。工程记忆留住设计理由，实验记忆留住可推翻猜想的反证，个人认知记忆供本人自愿检验迁移（关闭后不影响工程复核）。重新发现旧方案、跨项目受控对照和个人练习属于设计推演，当前仅完成 P0 原型与 P1 离线桌面包，未启动 P2。详见 [PROJECT_VISION.md](PROJECT_VISION.md#shared-vision)、[product-form.md](product-form.md#memories)、[design.md](design.md#memory-boundaries) 与 [PROJECT_MEMORY.md](PROJECT_MEMORY.md#creative-freedom)。

## P1 演进与当前状态（候选 #1 → #2 → #3）

- **候选 #1（已退回，2026-12-19）**：独立复验子代理实测复现 4 项阻断（Git `filter.*.clean`/`process` 读扫描命令执行、`WorkerHost.restartManual()` 竞态遗留孤儿写入者、损坏 SQLite 冷启动卡死且缺恢复 UI/IPC、降级时渲染器混淆“当前未知”与历史依据）及 15 项高中低缺陷。
- **候选 #2（本地提交 `b4cc808`，已保留原产物，已退回，2026-12-20）**：修复全部 19 项问题并完成 30 分钟无窗口长测（私有内存 148.00 MiB、平均 CPU 0.2% 单核、通知 P95 491 ms）；保留于 `client/out/TraceDesk-win32-x64/`（`TraceDesk.exe` SHA-256 `64E38615…`，`app.asar` SHA-256 `6FBEADD3…`）。新独立复验者对候选 #2 实测确认一项阻断缺陷：恢复撤权前备份会覆盖主库并复活已撤权工作区、自动重挂 `fs.watch` 与文件读取，非撤权工作区恢复亦自动开启目录监听；同时检出交接表 `client/test/storage.test.mjs` 哈希漏字与 `test-control.js` 仍打入正式包。
- **候选 #3（当前待独立复验与负责人裁决，2026-12-20）**：
  - 引入独立于 SQLite 的持久化撤权台账 `userData/revocations.json`（仅存规范化路径 SHA-256，不存明文路径），撤权时同步失效旧备份验证门禁；
  - 任何备份恢复（热恢复、冷恢复、外部选择恢复）均执行 `enforcePostRestoreAuthorizationPolicy`：已撤权工作区永久保持撤权并按策略擦除 + `VACUUM`；未曾撤权工作区保留历史复核、反证与决定供离线只读查阅，但强制置为 `reauth_required = 1, paused = 1`、递增 `authGeneration`，零监听、零扫描、拒绝 `getEvidenceFile` 与普通取消暂停，必须经由原生文件夹选择对话框显式 `reauthorizeWorkspace` 方可恢复活目录访问；
  - 正式发布构建（`npm --prefix client run package` → `client/out/release/TraceDesk-win32-x64/`）彻底剥离 `dist/main/test-control.js` 并启用 `@electron/fuses`；端到端测试桥独立打包到 `client/out/test-build/TraceDesk-win32-x64/`；
  - 合并最新 `origin/main`（`af76835`），保留全部 P0/P1 开发与验收历史。

## 依据与核对（待补充候选 #3 独立复验记录）

- **开发自测（候选 #3）**：`examples/` 31/31 通过；`npm --prefix client run typecheck` 通过；`npm --prefix client test` 8/8 通过（含新增 `S4` 撤权/旧备份恢复异常对照）；`npm --prefix client run test:packaged` 7/7 通过（含 `P1-06` 打包撤权/旧备份对照与 `P1-07` 正式发布产物剥离 `test-control.js` 及安全熔丝检查）。
- **历史性能结果（仅代表候选 #2 `b4cc808` 实测，不直接冒充候选 #3 长测）**：候选 #2 在本机 Windows `10.0.26200`（Core Ultra 9 285K，双 Git 工作树 10,000 普通文件 + 100 显式小清单）完成 1815.6 秒（31 次采样）无窗口长测：冷启动 182 ms、双树暖核对 409 ms、通知 P95 491 ms、私有内存 145.21–153.48 MiB（末值 148.00 MiB，句柄 2285 稳定）、平均 CPU 0.2% 单核、30 分钟后监听 472 ms 触发。

## 下一项操作与停点

1. 由新独立复验者复验候选 #3 正式发布包（`client/out/release/TraceDesk-win32-x64/`）与测试包（`client/out/test-build/TraceDesk-win32-x64/`），实测确认旧备份恢复绝不复活已撤权工作区、不自动重授目录访问权限、正式包彻底剥离测试桥、反证追溯与真实托盘关闭驻留正常。
2. 写入独立复验结论与精确文件身份表，停在负责人裁决（接受 / 补验 / 退回）之前；不推送远端、不接入真实项目、不启动 P2。

<a id="本轮文件身份"></a>

## 历史 P0 快照参考（`ee1b0b0`）

P0 阶段的 36 份原始文件身份保留在基线 `ee1b0b0`（及 `af76835` 交接快照）的 Git 历史中，可用 `git show ee1b0b0:docs/CURRENT_HANDOFF.md` 或 `git show af76835:docs/CURRENT_HANDOFF.md` 随时核对。候选 #3 的精确文件身份表将在独立复验完成后按 `git hash-object -- <路径>` 全量校验并固定写入本节。

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
