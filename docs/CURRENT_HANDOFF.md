# TraceDesk 当前交接｜P1 最终收尾（候选 #3 独立复验通过，待负责人裁决）

2026-12-20 · 第 4 版（P1 候选 #3 rev 2 · 已合入远端 `main` 愿景与三种记忆设计 `af76835`） · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [愿景](PROJECT_VISION.md#shared-vision) · [产品形态](product-form.md#memories) · [系统设计](design.md#memory-boundaries) · [调研与实施](client-study.md) · [复核契约 v0.2](review-contract.md) · [换机](PROJECT_MEMORY.md#move)

## 愿景与长期定位（合入自 `origin/main` `af76835`）

长期定位为本地优先的个人工程工作台，继续以独立工程复核客户端为产品主体。工程记忆留住设计理由，实验记忆留住可推翻猜想的反证，个人认知记忆供本人自愿检验迁移（关闭后不影响工程复核）。重新发现旧方案、跨项目受控对照和个人练习属于设计推演，当前仅完成 P0 原型与 P1 离线桌面包，未启动 P2。详见 [PROJECT_VISION.md](PROJECT_VISION.md#shared-vision)、[product-form.md](product-form.md#memories)、[design.md](design.md#memory-boundaries) 与 [PROJECT_MEMORY.md](PROJECT_MEMORY.md#creative-freedom)。

## P1 演进与当前状态（候选 #1 → #2 → #3）

- **候选 #1（已退回，2026-12-19）**：独立复验子代理实测复现 4 项阻断（Git `filter.*.clean`/`process` 读扫描命令执行、`WorkerHost.restartManual()` 竞态遗留孤儿写入者、损坏 SQLite 冷启动卡死且缺恢复 UI/IPC、降级时渲染器混淆“当前未知”与历史依据）及 15 项高中低缺陷。
- **候选 #2（本地提交 `b4cc808`，已退回，2026-12-20）**：修复上述 19 项问题并完成 30 分钟无窗口长测（详见下方“历史性能结果”）。注：因宿主 IDE 曾缓存打开 `client/out/TraceDesk-win32-x64/resources/app.asar` 导致早期覆盖打包报 `EBUSY`，原目录下仅留存 `app.asar`（SHA-256 `6FBEADD30F9059852676320C14ACF8B042799EE6DBBF88A5D50B67340739F9CA`），候选 #2 完整源码与测试保留在本地提交 `b4cc808`。新独立复验者对候选 #2 实测确认阻断缺陷：恢复撤权前备份会覆盖主库并复活已撤权工作区、自动重挂 `fs.watch` 与文件读取，非撤权工作区恢复亦自动开启目录监听；同时检出交接表 `client/test/storage.test.mjs` 哈希漏字与 `test-control.js` 仍打入正式包。
- **候选 #3（代码提交 `8eb7e6b`，独立复验结论 `ACCEPT`，待负责人裁决，2026-12-20）**：
  - 独立于 SQLite 的持久化撤权台账 `userData/revocations.json`（仅存规范化路径 SHA-256，不含明文路径；保留原始 `revokedAt` 不可变），撤权时同步失效旧备份验证门禁；
  - 任何备份恢复（热恢复、冷恢复、外部选择恢复）执行 `enforcePostRestoreAuthorizationPolicy`：已撤权工作区永久保持撤权并按策略擦除 + `VACUUM`；未曾撤权工作区保留历史复核、反证与决定供离线只读查阅，强制置为 `reauth_required = 1, paused = 1`、递增 `authGeneration`，零监听、零扫描、拒绝 `getEvidenceFile` / 普通取消暂停 / `commitDecision`（返回 `reauth_required`），须经由原生文件夹选择对话框显式 `reauthorizeWorkspace` 方可恢复活目录访问；
  - 正式发布构建（`npm --prefix client run package` → `client/out/release/TraceDesk-win32-x64/`，体积 `357.86 MiB`）彻底剥离 `dist/main/test-control.js` 并启用 `@electron/fuses`；端到端测试桥独立打包到 `client/out/test-build/TraceDesk-win32-x64/`；
  - 合并最新 `origin/main`（`af76835`），保留全部 P0/P1 成果与验收历史，未推送远端。

## 候选 #3 打包产物身份（rev 2，对应代码提交 `8eb7e6b`）

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| 正式发布可执行文件（无测试桥） | `client/out/release/TraceDesk-win32-x64/TraceDesk.exe` | `044FF662E15531A6A854AD02310753C0EF6051CC79132A081B31955ACF81BCA3` |
| 正式发布应用归档（17 文件，无 `test-control.js`） | `client/out/release/TraceDesk-win32-x64/resources/app.asar` | `F6A09DCE5E1AA2043B2A0BFB1BE485B584EEC990E51F844007F1AEAA7625A94F` |
| 测试专用可执行文件（含命名管道桥） | `client/out/test-build/TraceDesk-win32-x64/TraceDesk.exe` | `720966389DA7B13C7C8011597A9C0423CE02E2313C9C979185E93E06B9D3EB24` |
| 测试专用应用归档 | `client/out/test-build/TraceDesk-win32-x64/resources/app.asar` | `D4C54B27AB1E653EECDB59A8EE3674B06F14003A7AAD3BB84434C14222B411ED` |

## 依据与核对（严格区分开发自测、独立复验、历史性能与未验项）

- **仓库身份。** 开发分支 `t3/hi-1`（基于 `ee1b0b0` 提交候选 #2 `b4cc808` → 候选 #3 修复 `eccff07` → 合并远端 `origin/main` `af76835` 于 `ccab24f` → 候选 #3 rev 2 定向修复 `8eb7e6b` → 本次交接文档更新），未推送远端。
- **开发自测（候选 #3 rev 2，`8eb7e6b`）**：`examples/` 31/31 通过；`npm --prefix client run typecheck` 通过；`npm --prefix client test` 8/8 通过（含 `S3` 非撤权恢复断权与 `S4` 撤权/旧备份恢复 + 同路径重授权后重复热恢复对照）；`npm --prefix client run test:packaged` 7/7 通过（含 `P1-06` 打包撤权/旧备份对照与 `P1-07` 正式发布包剥离 `test-control.js` 与安全熔丝检查）。
- **独立复验（新独立复验者，只读实跑候选 #3 rev 2，`8eb7e6b`）**：结论 **`ACCEPT`**（此前在候选 #3 rev 1 检出 1 项高危重复热恢复推进 `revokedAt` 误撤权问题与 1 项低危错误码顺序问题，均在 `8eb7e6b` 验证修复）。
  - 二进制 SHA-256、ASAR 逐字节核对与 Electron 安全熔丝（`RunAsNode=false`、`EnableCookieEncryption=true`、`EnableNodeOptionsEnvironmentVariable=false`、`EnableNodeCliInspectArguments=false`、`OnlyLoadAppFromAsar=true`）：**PASS**；
  - 独立对抗脚本 `adversarial-c3.mjs`（13/13 **PASS**）与 `probe-extra.mjs`（3/3 **PASS**）：覆盖完全清除与脱敏保留撤权后恢复旧备份、删/损 `revocations.json` 热恢复、损坏 SQLite 冷恢复、非撤权工作区恢复断权只读与显式 `reauthorizeWorkspace` 恢复、同路径撤权后新授权 `ws-2` 在恢复演练及新备份 `B3` 恢复中完整保留决定与历史快照、`revocations.json` 零明文路径；
  - 正式发布包验证 `verify-prod-release.mjs` 与真实桌面 GUI `verify-prod-gui.ps1`：**PASS**（`--test-pipe` 被忽略、`ELECTRON_RUN_AS_NODE=1` 与 `NODE_OPTIONS` 均被拦截；普通启动可见窗口 → `WM_CLOSE` 销毁窗口驻留托盘 → 第二实例单实例锁重唤窗口 → 优雅退出 0 残留进程，SQLite `integrity_check = ok`）；
  - 合并文档检查 `verify-docs.mjs`：**PASS**（68 份跟踪文件 0 冲突标记，117/117 相对链接与锚点有效，`af76835` 愿景与三种记忆文档完好）；
  - 独立重跑仓库全套测试（未重编打包产物）：`examples/` 31/31、TS 类型检查、`core/storage` 8/8、`packaged` 7/7 全部 **PASS**。
- **历史性能结果（仅对应候选 #2 `b4cc808`，候选 #3 未重跑 30 分钟长测）**：本机 Windows `10.0.26200`（Core Ultra 9 285K，双 Git 工作树 10,000 普通文件 + 100 份显式小清单）在候选 #2 实测 1815.6 秒（31 次采样）无窗口托盘空闲：冷启动 182 ms、双树暖核对 409 ms、通知 P95 491 ms（预算 `< 2000 ms`）、20 次连存合并为 1 次核对、禁用通知 500 ms 轮询 725 ms 恢复、私有内存 145.21–153.48 MiB（末值 148.00 MiB，预算 `< 200 MiB`，句柄恒定 2285）、平均 CPU 0.2% 单核（预算 `< 1%`）、30 分钟后监听 472 ms 触发。
- **当前未验项与已知低危限制（供负责人决定接受或补验）**：
  - 未在候选 #3 rev 2 上重跑 30 分钟空闲长测（代码变动限于恢复/撤权路径与测试桥剥离，未改动稳态监听循环，仍明确归属为候选 #2 历史结果）；
  - 未人工在 Windows 任务栏实际右键点击托盘菜单、原生文件夹选择/备份恢复弹窗，或测试系统休眠唤醒；
  - 未做物理断电与网络盘/同步目录测试；
  - 已知低危限制：极端深层自定义 `--data-dir`（使 `.sqlite.part` 超过 Windows 260 字符 `MAX_PATH`）可导致 `VACUUM INTO` 打开失败（标准 `%APPDATA%\tracedesk-client` 路径不受影响）；本地同时删除 `revocations.json` 并损坏 `tracedesk.sqlite` 属于无外部权威的本机用户态存储边界；
  - 未接入真实 Genesis / ReplayDelta 项目，未启动 P2。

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

1. **停在负责人裁决之前**：请负责人基于本页与最终验收报告决定对 P1 候选 #3（代码 `8eb7e6b` + 本次交接提交）**接受**、**补验**或**退回**，并明确是否授权推送分支 / 合并至 `main` / 启动 P2。
2. 未经明确授权，不推送远端、不接入真实项目材料、不启动 P2。

<a id="本轮文件身份"></a>

## 候选 #3 文件身份（精确校验，对应代码提交 `8eb7e6b`）

下表全部条目已同时核对 `git hash-object -- <相对路径>` 与 `git ls-tree 8eb7e6b -- <相对路径>`（均为完整 40 位 Git blob 对象；构建与打包产物 `client/dist/`、`client/out/`、`node_modules/` 由 `.gitignore` 排除，不入库）。P0 阶段 36 份历史文件身份可通过 `git show ee1b0b0:docs/CURRENT_HANDOFF.md` 或 `git show af76835:docs/CURRENT_HANDOFF.md` 回查。

| 材料 | Git blob |
| --- | --- |
| [忽略规则](../.gitignore) | `5ee4ad09aaf67501358b424b938c9ef7d92f035f` |
| [双语蓝图](../README.md) | `be2fd17d631bdade5e2289916e598676955fccbe` |
| [项目愿景](PROJECT_VISION.md) | `bc96bf445b8600044ba991df74a19bb202aaf13f` |
| [产品蓝图](product-form.md) | `97f5fb19c9efc27249bd1470f5a897f677289fd3` |
| [系统设计](design.md) | `d27bff597e78c1c2fc19c38d5428a794f09146f1` |
| [长期记忆](PROJECT_MEMORY.md) | `5cdcf2d8cc17bbd0ab6acd9e6d65f64ffdbb1f76` |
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
