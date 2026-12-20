# TraceDesk 当前交接｜P1 已验收归档（候选 #3 rev 2，待启动 P2 独立规划）

2026-12-20 · 第 4 版（P1 候选 #3 rev 2 已由负责人接受归档 · 已合入 `main` 并推送 GitHub） · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [愿景](PROJECT_VISION.md#shared-vision) · [产品形态](product-form.md#memories) · [系统设计](design.md#memory-boundaries) · [调研与实施](client-study.md) · [复核契约 v0.2](review-contract.md) · [换机](PROJECT_MEMORY.md#move)

## 负责人裁决与 P1 归档结论（2026-12-20）

- **裁决**：负责人**接受** P1 候选 #3 rev 2（代码提交 `8eb7e6b`，独立复验结论 `ACCEPT`），完成 P1 阶段归档，授权合入 `main` 并推送 GitHub。
- **验收范围**：严格限定为 **Windows 本地单用户、合成工程环境下的独立桌面客户端**。
- **打包与发布策略**：本地保留已剥离测试桥的正式打包产物（`client/out/release/TraceDesk-win32-x64/`，不入库），**暂不发布二进制 Release**。
- **保留的已知限制（不外推，候选 #2 性能数据不归入候选 #3）**：
  1. **候选 #3 未重跑 30 分钟长测**：候选 #2（`b4cc808`）的 30 分钟空闲性能与内存数据仅作为候选 #2 历史参考，**不归入候选 #3**；
  2. **原生桌面交互未人工点按**：未在任务栏手动右键操作托盘菜单，未手动走过原生文件夹选择与备份恢复系统弹窗；
  3. **系统休眠唤醒未测**；
  4. **物理断电未测**；
  5. **超长路径限制**：极端深层自定义 `--data-dir` 导致临时 `.sqlite.part` 超过 Windows 260 字符 `MAX_PATH` 时 `VACUUM INTO` 会打开失败（标准 `%APPDATA%\tracedesk-client` 路径不受影响）；
  6. **本地灾难恢复边界**：本机用户态同时删除 `revocations.json` 且损坏/销毁 `tracedesk.sqlite` 时，本机无外部权威可恢复历史撤权记录；
  7. **未接入真实项目与网络盘**：未接入 Genesis / ReplayDelta 真实项目，未测试网络共享/同步目录。
- **停点**：P1 阶段归档完成后即停止。**P2 将先开展独立的产品规划与真实工程需求分析，暂不启动功能开发。**

## 愿景与长期定位（保留自 `origin/main` `af76835`）

长期定位为本地优先的个人工程工作台，继续以独立工程复核客户端为产品主体。工程记忆留住设计理由，实验记忆留住可推翻猜想的反证，个人认知记忆供本人自愿检验迁移（关闭后不影响工程复核）。重新发现旧方案、跨项目受控对照和个人练习属于设计推演。当前 P0 原型与 P1 离线桌面客户端均已验收归档，P2 暂不启动功能开发。详见 [PROJECT_VISION.md](PROJECT_VISION.md#shared-vision)、[product-form.md](product-form.md#memories)、[design.md](design.md#memory-boundaries) 与 [PROJECT_MEMORY.md](PROJECT_MEMORY.md#creative-freedom)。

## P1 演进与全周期证据（候选 #1 → #2 → #3 rev 1 → #3 rev 2）

- **候选 #1（已退回，2026-12-19）**：独立复验子代理实测复现 4 项阻断（Git `filter.*.clean`/`process` 读扫描命令执行、`WorkerHost.restartManual()` 竞态遗留孤儿写入者、损坏 SQLite 冷启动卡死且缺恢复 UI/IPC、降级时渲染器混淆“当前未知”与历史依据）及 15 项高中低缺陷。
- **候选 #2（本地提交 `b4cc808`，已退回，2026-12-20）**：修复上述 19 项问题并完成候选 #2 的 30 分钟无窗口长测（详见下方“历史性能结果”，该数据仅属候选 #2）。注：因宿主 IDE 曾缓存打开 `client/out/TraceDesk-win32-x64/resources/app.asar` 导致早期覆盖打包报 `EBUSY`，原目录下仅留存旧 `app.asar`（SHA-256 `6FBEADD30F9059852676320C14ACF8B042799EE6DBBF88A5D50B67340739F9CA`），候选 #2 完整源码与测试保留在提交 `b4cc808`。新独立复验者对候选 #2 实测确认阻断缺陷（STOP-SHIP）：恢复撤权前备份会覆盖主库并复活已撤权工作区、自动重挂 `fs.watch` 与活文件读取，非撤权工作区恢复亦自动开启目录监听；同时检出交接表 `client/test/storage.test.mjs` 哈希漏字与 `test-control.js` 仍打入正式包。
- **候选 #3 rev 1（修复 `eccff07` + 合并 `origin/main` `af76835` 于 `ccab24f`，已退回，2026-12-20）**：引入 SQLite 之外的持久化撤权台账 `userData/revocations.json`、断权恢复策略 `enforcePostRestoreAuthorizationPolicy`（`reauth_required = 1, paused = 1`）、显式 `reauthorizeWorkspace` 及正式包剥离 `test-control.js`。新独立复验者检出 1 项高危（对同路径撤权 `ws-1` 后新授权 `ws-2`，连续两次热恢复旧备份会用 `ws.updatedAt` 推进 `ws-1.revokedAt` 导致误撤权并删除 `ws-2` 的决定）与 1 项低危（单备份恢复下 `commitDecision` 先报 `backup_required` 而非 `reauth_required`）。
- **候选 #3 rev 2（代码提交 `8eb7e6b`，独立复验 `ACCEPT`，负责人接受归档，2026-12-20）**：
  - 锁定 `revocations.json` 中 `revokedAt` 严格不可变（只保留更早的撤权时间），并前置 `reauth_required` 校验，补齐正常与异常对照单测及打包端到端验证；
  - 独立于 SQLite 的持久化撤权台账仅存规范化根路径 SHA-256（不含明文路径），撤权时同步失效旧备份验证门禁；
  - 任何备份恢复（热恢复、冷恢复、外部选择恢复）后，已撤权工作区永久保持撤权并按策略擦除 + `VACUUM`；未曾撤权工作区保留历史复核、反证与决定供离线只读查阅，同时零监听、零扫描、拒绝 `getEvidenceFile` / 普通取消暂停 / `commitDecision`，须经原生文件夹选择对话框显式 `reauthorizeWorkspace` 方可恢复活目录访问；
  - 正式发布构建（`npm --prefix client run package` → `client/out/release/TraceDesk-win32-x64/`，体积 `357.86 MiB`）彻底剥离 `dist/main/test-control.js` 并启用 `@electron/fuses`；端到端测试桥独立打包到 `client/out/test-build/TraceDesk-win32-x64/`；
  - 合并 `origin/main`（`af76835`），保留全部历史决策、愿景与验收证据。

## 候选 #3 打包产物身份（rev 2，对应代码提交 `8eb7e6b`，本地保留、暂不发布 Release）

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| 正式发布可执行文件（无测试桥） | `client/out/release/TraceDesk-win32-x64/TraceDesk.exe` | `044FF662E15531A6A854AD02310753C0EF6051CC79132A081B31955ACF81BCA3` |
| 正式发布应用归档（17 文件，无 `test-control.js`） | `client/out/release/TraceDesk-win32-x64/resources/app.asar` | `F6A09DCE5E1AA2043B2A0BFB1BE485B584EEC990E51F844007F1AEAA7625A94F` |
| 测试专用可执行文件（含命名管道桥） | `client/out/test-build/TraceDesk-win32-x64/TraceDesk.exe` | `720966389DA7B13C7C8011597A9C0423CE02E2313C9C979185E93E06B9D3EB24` |
| 测试专用应用归档 | `client/out/test-build/TraceDesk-win32-x64/resources/app.asar` | `D4C54B27AB1E653EECDB59A8EE3674B06F14003A7AAD3BB84434C14222B411ED` |

## 依据与核对（严格区分开发自测、独立复验、历史性能与已知限制）

- **仓库身份。** 开发分支 `t3/hi-1` 提交链：`ee1b0b0` → 候选 #2 `b4cc808` → 候选 #3 修复 `eccff07` → 合并 `origin/main` `af76835` 于 `ccab24f` → 候选 #3 rev 2 定向修复 `8eb7e6b` → 候选 #3 复验记录 `f340507` → 本次负责人接受归档提交，经授权合入 `main` 并推送 GitHub。
- **开发自测（候选 #3 rev 2，`8eb7e6b`）**：`examples/` 31/31 通过；`npm --prefix client run typecheck` 通过；`npm --prefix client test` 8/8 通过（含 `S3` 非撤权恢复断权与 `S4` 撤权/旧备份恢复 + 同路径重授权后重复热恢复对照）；`npm --prefix client run test:packaged` 7/7 通过（含 `P1-06` 打包撤权/旧备份对照与 `P1-07` 正式发布包剥离 `test-control.js` 与安全熔丝检查）。
- **独立复验（新独立复验者，未参与开发，只读实跑候选 #3 rev 2，`8eb7e6b`）**：结论 **`ACCEPT`**。
  - 二进制 SHA-256、ASAR 逐字节核对与 Electron 安全熔丝（`RunAsNode=false`、`EnableCookieEncryption=true`、`EnableNodeOptionsEnvironmentVariable=false`、`EnableNodeCliInspectArguments=false`、`OnlyLoadAppFromAsar=true`）：**PASS**；
  - 独立对抗脚本 `adversarial-c3.mjs`（13/13 **PASS**）与 `probe-extra.mjs`（3/3 **PASS**）：覆盖完全清除与脱敏保留撤权后恢复旧备份、删/损 `revocations.json` 热恢复、损坏 SQLite 冷恢复、非撤权工作区恢复断权只读与显式 `reauthorizeWorkspace` 恢复、同路径撤权后新授权 `ws-2` 在重复恢复演练及新备份 `B3` 恢复中完整保留决定与历史快照、`revocations.json` 零明文路径；
  - 正式发布包验证 `verify-prod-release.mjs` 与真实桌面 GUI `verify-prod-gui.ps1`：**PASS**（`--test-pipe` 被忽略、`ELECTRON_RUN_AS_NODE=1` 与 `NODE_OPTIONS` 均被拦截；普通启动可见窗口 → `WM_CLOSE` 销毁窗口驻留托盘 → 第二实例单实例锁重唤窗口 → 优雅退出 0 残留进程，SQLite `integrity_check = ok`）；
  - 合并文档检查 `verify-docs.mjs`：**PASS**（68 份跟踪文件 0 冲突标记，相对链接与锚点全部有效，`af76835` 愿景与三种记忆文档完好）；
  - 独立重跑仓库全套测试（未重编打包产物）：`examples/` 31/31、TS 类型检查、`core/storage` 8/8、`packaged` 7/7 全部 **PASS**。
- **历史性能结果（仅属候选 #2 `b4cc808`，明确不归入候选 #3）**：本机 Windows `10.0.26200`（Core Ultra 9 285K，双 Git 工作树 10,000 普通文件 + 100 份显式小清单）在候选 #2 实测 1815.6 秒（31 次采样）无窗口托盘空闲：冷启动 182 ms、双树暖核对 409 ms、通知 P95 491 ms（预算 `< 2000 ms`）、20 次连存合并为 1 次核对、禁用通知 500 ms 轮询 725 ms 恢复、私有内存 145.21–153.48 MiB（末值 148.00 MiB，预算 `< 200 MiB`，句柄恒定 2285）、平均 CPU 0.2% 单核（预算 `< 1%`）、30 分钟后监听 472 ms 触发。

```powershell
node --test examples/client/client.test.mts examples/timing.test.cjs examples/review/scenario.test.cjs examples/workbench/report.test.cjs
npm --prefix client run typecheck
npm --prefix client test
npm --prefix client run package
npm --prefix client run test:packaged
git diff --check
git status -sb --untracked-files=all
```

## 下一项操作与停点

1. **P1 阶段已归档停止**：负责人接受决定与全周期证据已入库并合入 `main` 推送 GitHub，本地保留正式打包产物，暂不发布二进制 Release。
2. **P2 前置停点（暂不启动功能开发）**：P2 将先开展独立的产品规划与真实工程需求分析（明确真实项目只读范围、材料格式契约、签署权边界与价值对照指标），在规划经负责人确认前不接入真实项目、不编写 P2 功能代码。

<a id="本轮文件身份"></a>

## P1 归档文件身份（精确校验）

下表全部条目已核对 40 位 Git blob 对象（`client/` 全部文件与已验收代码提交 `8eb7e6b` 逐字节一致；文档条目对应本次归档提交；构建与打包产物 `client/dist/`、`client/out/`、`node_modules/` 由 `.gitignore` 排除，不入库）。P0 阶段 36 份历史文件身份可通过 `git show ee1b0b0:docs/CURRENT_HANDOFF.md` 或 `git show af76835:docs/CURRENT_HANDOFF.md` 回查。

| 材料 | Git blob |
| --- | --- |
| [忽略规则](../.gitignore) | `5ee4ad09aaf67501358b424b938c9ef7d92f035f` |
| [双语蓝图](../README.md) | `0a229cd48a56b7a2e615055e9e962d4114f9a930` |
| [项目愿景](PROJECT_VISION.md) | `bc96bf445b8600044ba991df74a19bb202aaf13f` |
| [产品蓝图](product-form.md) | `320556b0cb97047baa5e89888e89c13304815ea8` |
| [系统设计](design.md) | `25488b9de325c3341d3fbbb80071d4edd6dc6d0a` |
| [调研与实施](client-study.md) | `1b9b0e6286b5cefd28b0bac534085f5634980036` |
| [长期记忆](PROJECT_MEMORY.md) | `8aeac1b4ca619cf6cd6de38b2c056db10f7040c8` |
| [客户端清单](../client/package.json) | `0b3befdfec4d1895e5458bc6871021c15dc61f17` |
| [依赖锁文件](../client/package-lock.json) | `adb917eb9759b9a0d6178a8ba442fd14527835d1` |
| [主/工作进程 TS 配置](../client/tsconfig.json) | `05868e189bf9d4204e8108be3ca0af59edd81b67` |
| [渲染器 TS 配置](../client/tsconfig.renderer.json) | `069c632ed41df16965743318ad61836a45af4d0b` |
| [构建脚本](../client/scripts/build.mjs) | `359a1e63f2d7e620c90eb7d27b45e609a43ff849` |
| [离线打包与正式发布剥离脚本](../client/scripts/package.mjs) | `abc64a4fa123fd5cc6402b82e6c55de641f2a3c1` |
| [P1 基准与 30 分钟长测脚本](../client/scripts/bench-p1.mjs) | `8dfeebe0c275b099b03cef749b166307be6be8d6` |
| [核心类型](../client/src/core/types.ts) | `66c4d3d34e05024876251b827dee9531b230ae19` |
| [确定性复核与差异](../client/src/core/domain.ts) | `f82aaba2e2fbf7b1dfabb76facd10e39a4f10c8d` |
| [只读边界与加固 Git 工作树](../client/src/core/scope.ts) | `b42e371bd0bb424d5bf01f4b46837fb9e3a02196` |
| [隔离合成样例](../client/src/core/fixture.ts) | `d57bc32a2070c353eb8c29746ae45e8a555c9876` |
| [SQLite 持久化、撤权台账与断权恢复](../client/src/core/store.ts) | `42c0d4c3a57780baedca2e84f783fbaac81d96c0` |
| [监听、防抖与定时对账](../client/src/core/reconciler.ts) | `6b013b62ccc8902204f4161922402013117a0252` |
| [工作进程 RPC 协议](../client/src/worker/protocol.ts) | `8fc916501a78fdb6a270f1797040470301f41bc3` |
| [独立单写入者工作进程](../client/src/worker/index.ts) | `7b438a40603026c367c92d91886e11a3f41d344d` |
| [托盘图标生成](../client/src/main/tray-icon.ts) | `2ae609cd0c5b21dbd03adda3b681476092101258` |
| [工作进程串行监督与降级恢复](../client/src/main/worker-host.ts) | `bdf880380a57537194df4c963ad12e68f14ff76d` |
| [受限 IPC 注册与重授权/备份恢复](../client/src/main/ipc.ts) | `e8c5a9a540e6053f2ba0a9d00b56ba45a30643f6` |
| [测试专用命名管道桥（正式包已剥离）](../client/src/main/test-control.ts) | `e8876fad2fa5b02a95a0727fb00eb419fc3e5f10` |
| [Electron 托盘主进程](../client/src/main/index.ts) | `fc35c1f084c8e2baaaaed22ceade39b0a5ab902f` |
| [沙箱预加载脚本](../client/src/preload/index.ts) | `e37a1d8db61f4244072475446cf0ed489b98363d` |
| [桌面视图 HTML](../client/src/renderer/index.html) | `5c03f139cffc9dbb64983e3569d7593ec6732b0a` |
| [桌面样式 CSS](../client/src/renderer/app.css) | `b65bc148f64e6b44d82f8740025209e9c563df3b` |
| [桌面交互逻辑](../client/src/renderer/app.ts) | `9ef7384649244b2413a5bd95d373b5bddc69ac5a` |
| [核心与安全单测](../client/test/core.test.mjs) | `f6af58930229ab773497d261999a333698470e05` |
| [持久化、撤权与恢复对照单测](../client/test/storage.test.mjs) | `4e65830d8fd6be3e2cad65ed72aad273c92de7ff` |
| [离线打包端到端与正式包剥离测试](../client/test/packaged.test.mjs) | `0f7e8de04db56e64610952fc66845c54544e7b35` |

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
