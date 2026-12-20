# TraceDesk 当前交接｜P1 离线打包桌面客户端（候选 #2 验收完成，待负责人裁决）

2026-12-19 · 第 4 版（P1 候选 #2） · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [愿景](PROJECT_VISION.md) · [产品形态](product-form.md) · [系统设计](design.md) · [调研与实施](client-study.md) · [复核契约 v0.2](review-contract.md) · [换机](PROJECT_MEMORY.md#move)

## 决定与当前状态

本轮完成 P1 离线 Windows 单用户托盘客户端（固定 Electron `45.8.2`、TypeScript `7.1.2`、`@electron/packager` `20.3.1`、`@electron/fuses`），并按双角色流程完成一轮**独立对抗复验 → 退回修复 19 项问题 → 候选 #2 复测与完整 30 分钟空闲长测**。

- **候选 #1（已退回）**：独立复验子代理在离线产物 `TraceDesk.exe`（SHA-256 `61437D09…`）中实测复现 4 项阻断（Git `filter.*.clean`/`process` 读扫描命令执行、`WorkerHost.restartManual()` 与崩溃退避竞态遗留孤儿写入者、损坏 `tracedesk.sqlite` 冷启动卡死且缺恢复 UI/IPC、降级时渲染器混淆“当前未知”与历史依据）、6 项高危、6 项中危、3 项低危问题，给出退回结论。
- **候选 #2（当前待负责人裁决）**：19 项问题已全部修复并重打包加注安全熔丝：
  - `client/out/TraceDesk-win32-x64/TraceDesk.exe` SHA-256：`64E386159F149EFC5778B3EC75CF16DE0C92084566A00FB25092FEB1FC3A3A16`
  - `client/out/TraceDesk-win32-x64/resources/app.asar` SHA-256：`6FBEADD30F9059852676320C14ACF8B042799EE6DBBF88A5D50B67340739F9CA`
  - 解压目录体积：`357.85 MiB`
  - 独立对抗套件复测、Electron IPC/UI 审计、打包端到端（含新增 `P1-05`）及 30 分钟无窗口长测全部通过，待负责人做 P1 验收裁决（接受进入 P2 / 补做人工托盘点按与断电演练 / 退回）。

## 依据与核对

- **仓库身份。** 基线 `HEAD`、`origin/main` 与远端 `refs/heads/main` 均为 `ee1b0b055b483b4d44412fc419bfcc64a69a3b60`；当前分支 `t3/hi-1`，改动留在本地工作区尚未提交或推送，未修改外部仓库。
- **P0 与单测回归。** 本机 Node.js `24.20.0`：`examples/` 四组 31 项全通；`npm --prefix client run typecheck` 两份 TS 配置全通；`npm --prefix client test` 7 项（`C1–C4`、`S1–S3`）全通。
- **P1 离线打包端到端检查。** `npm --prefix client run test:packaged` 实跑候选 #2 `TraceDesk.exe`，`P1-01` 至 `P1-05` 共 5 组全通：覆盖 Electron `45.8.2` / Node `24.24.0` / SQLite `3.54.1`（`delete`）在 `utilityProcess` 独立运行、渲染器沙箱与 IPC 校验、单实例锁、P0 九步与销毁窗口后感知 `r5`、显式退出零残留、外部 `SIGKILL` 强杀恢复、目录离线恢复、目录联接/硬链接/未列 `manifests/*.json` 拒绝、Git `filter.*.clean`/`process` 零执行、分支切换与迟到反证拦截、原位篡改备份重触发 `backup_required`、损坏库冷启动降级并从验证备份恢复，以及 `@electron/fuses` 禁用 `ELECTRON_RUN_AS_NODE`。
- **独立对抗复验复测（候选 #2）。** 复跑独立复验脚本（17 项 `ADV-01`–`ADV-16` 与 `electron_ipc_ui_audit.cjs`）：确认 3 进程并发抢锁、6 次强杀熔断降级 UI 标红“当前未知（降级）”、`restartManual()` 零孤儿工作进程、21/21 非法 IPC 载荷与非受信任窗口拦截、XSS 转义安全、0 条内联样式 CSP 违规、后台刷新不清空未保存表单、新快照自动跟随与过期草稿重存保留告警、`retainSanitized` 剥离 `frame_json.runs` 并 `VACUUM` 擦除残余路径、损坏 `.git/index` 报 `unknown`、合并冲突入快照且死监听错误自动清理重挂。
- **真实 Windows GUI 与高 DPI 视觉抽查。** 直接按普通用户方式启动 `TraceDesk.exe --data-dir <temp>`（不带测试桥），以 Per-Monitor DPI V2 `PrintWindow` 截取空白与含冲突/缺件/Git 分支的完整窗口（`1830x1230`），确认图标、布局、三项时间戳与“回看反证 #2 ↗”显示正常；发送 `WM_CLOSE` 关闭窗口后进程驻留托盘且主窗口句柄归零。
- **完整 30 分钟无窗口长测（候选 #2）。** 本机 Windows `10.0.26200`（Intel Core Ultra 9 285K，24 逻辑核，63.4 GiB RAM）运行 `node client/scripts/bench-p1.mjs --idle-seconds 1800 --sample-interval 60`（2 个本地 Git 工作树共 10,000 普通文件 + 100 份显式小清单，含 60s 定期对账）：
  - 冷启动 **182 ms**，首次单树核对 **315 ms / 297 ms**，双树暖核对 **409 ms**；
  - 正常通知可见 **P50 480 ms / P95 491 ms / Max 491 ms**（预算 `< 2000 ms`）；20 次连存合并为 **1 次核对**（495 ms 排空）；禁用通知后 500 ms 轮询在 **725 ms** 恢复；
  - **1815.6 秒（31 次采样）无窗口托盘空闲**：进程数恒为 **5**，私有内存起始 **153.48 MiB** / 均值 **146.87 MiB** / 峰值 **153.48 MiB** / 末值 **148.00 MiB**（预算 `< 200 MiB`，工作集末值 336.55 MiB），句柄数由 2325 稳定在 **2285** 无增长，平均 CPU **0.2%** 单核（预算 `< 1%`）；
  - 30 分钟结束后写入变更，监听在 **472 ms** 内触发更新并显式退出零残留。
- **未验边界（需负责人知晓并决定是否列为例外）。**
  - 尚未人工在 Windows 任务栏实际右键点击托盘菜单、点击原生文件夹选择/恢复备份弹窗，或测系统休眠唤醒；
  - 未做物理断电与网络盘/同步目录测试；
  - 候选 #2 的复测由本轮开发写入者使用独立复验者编写的未改脚本执行，尚未再开第二位全新独立复验者复跑候选 #2；
  - 测试桥 `test-control.js` 仍随 P1 测试包打入 `app.asar`（仅在同时显式传入 `--test-pipe` 与 `--data-dir` 时连接本地命名管道，无监听端口，且已接入统一载荷校验；正式对外发布前可增加 `--production` 剔除）；
  - 真实 Genesis / ReplayDelta 项目适配（P2）、C++ 语义索引（P3）与跨项目价值对照试验（P4）尚未开始。

```powershell
node --test examples/client/client.test.mts examples/timing.test.cjs examples/review/scenario.test.cjs examples/workbench/report.test.cjs
npm --prefix client run typecheck
npm --prefix client test
npm --prefix client run test:packaged
node client/scripts/bench-p1.mjs --idle-seconds 1800 --sample-interval 60
git diff --check
git status -sb --untracked-files=all
```

## 下一项操作与停点

1. **负责人对 P1 候选 #2 作出裁决**：可人工启动 `client\out\TraceDesk-win32-x64\TraceDesk.exe` 抽检托盘菜单、文件夹弹窗、P0 合成工作区、备份与恢复后决定接受、补验或退回，并确认是否提交本轮改动。
2. **接受后进入 P2**：按[实施计划](client-study.md)新增 Genesis 公开阶段/签署引用适配器与 ReplayDelta 输入次序报告适配器，先只读配对公开提交，不补造缺件或代签。
3. **停点**：凡在人工试跑或 P2 接入中出现混淆“当前未知”与历史依据、越权读取、Git 外部命令执行或单写入者泄漏，立即停下修复，不扩大接入。

## 本轮新增与修改文件身份

下表为当前工作区相对基线 `ee1b0b0` 的改动与新增文件，用 `git hash-object -- <相对路径>` 复核（构建与打包输出 `client/dist/`、`client/out/` 及 `node_modules/` 由 `.gitignore` 排除，不入库）。

| 材料 | Git blob |
| --- | --- |
| [忽略规则](../.gitignore) | `5ee4ad09aaf67501358b424b938c9ef7d92f035f` |
| [双语蓝图](../README.md) | `6d925484935d1b18b89cdc26381657c6ee90a4c8` |
| [长期记忆](PROJECT_MEMORY.md) | `c4f11c188164a1a104deb2bf86f290d75af474b8` |
| [客户端清单](../client/package.json) | `4e2746d8e0b6ab24fc4a2892630955c5a2a07887` |
| [依赖锁文件](../client/package-lock.json) | `adb917eb9759b9a0d6178a8ba442fd14527835d1` |
| [主/工作进程 TS 配置](../client/tsconfig.json) | `05868e189bf9d4204e8108be3ca0af59edd81b67` |
| [渲染器 TS 配置](../client/tsconfig.renderer.json) | `069c632ed41df16965743318ad61836a45af4d0b` |
| [构建脚本](../client/scripts/build.mjs) | `359a1e63f2d7e620c90eb7d27b45e609a43ff849` |
| [离线打包与熔丝脚本](../client/scripts/package.mjs) | `371bed5322f26d1b2851f7269ae583bc3359bb12` |
| [P1 基准与 30 分钟长测脚本](../client/scripts/bench-p1.mjs) | `eb93157f55ab00899af86517c8b5d4543975579f` |
| [核心类型](../client/src/core/types.ts) | `d9770810abe636e1f7dc92f728244b6f11b7b8bf` |
| [确定性复核与差异](../client/src/core/domain.ts) | `f3e121d652fab1e35e8e14b3aec57f77eedb8e82` |
| [只读边界与加固 Git 工作树](../client/src/core/scope.ts) | `b42e371bd0bb424d5bf01f4b46837fb9e3a02196` |
| [隔离合成样例](../client/src/core/fixture.ts) | `d57bc32a2070c353eb8c29746ae45e8a555c9876` |
| [SQLite 持久化、冷恢复与备份门禁](../client/src/core/store.ts) | `b131134c88b09b4a3bbd2dd7e1e6344352605044` |
| [监听、防抖与定时对账](../client/src/core/reconciler.ts) | `6c0e69ac5b10487bf29b3f74ad29cbe903565c7b` |
| [工作进程 RPC 协议](../client/src/worker/protocol.ts) | `b85fa0dda6b4df4489ca7a9e4858f2fca44f79b0` |
| [独立单写入者工作进程](../client/src/worker/index.ts) | `35e90370d64a63d86df3cb10fd300b6db3ea9882` |
| [托盘图标生成](../client/src/main/tray-icon.ts) | `2ae609cd0c5b21dbd03adda3b681476092101258` |
| [工作进程串行监督与降级恢复](../client/src/main/worker-host.ts) | `bdf880380a57537194df4c963ad12e68f14ff76d` |
| [受限 IPC 注册与备份恢复校验](../client/src/main/ipc.ts) | `69ffed3b5638e0e53d6c8c1df3aa7ebf5cb32ec3` |
| [离线打包命名管道测试桥](../client/src/main/test-control.ts) | `0107e17a76a24222277f72cf8c57891563cc4b99` |
| [Electron 托盘主进程](../client/src/main/index.ts) | `bfded84273ab11d703412ce81011fe3525de627b` |
| [沙箱预加载脚本](../client/src/preload/index.ts) | `053313e321399267e687347954079cac63d04e74` |
| [桌面视图 HTML](../client/src/renderer/index.html) | `d7a693b4e38bc31c31c2ee4b798afcf78f51a93a` |
| [桌面样式 CSS](../client/src/renderer/app.css) | `b65bc148f64e6b44d82f8740025209e9c563df3b` |
| [桌面交互逻辑](../client/src/renderer/app.ts) | `09737a3f68ccd2d6afd00552f71c72aed824352d` |
| [核心与安全单测](../client/test/core.test.mjs) | `f6af58930229ab773497d261999a333698470e05` |
| [持久化、撤权与门禁单测](../client/test/storage.test.mjs) | `5dde34887a5205a4a8c7c74162a431df6fc6135` |
| [离线打包端到端与安全回归测试](../client/test/packaged.test.mjs) | `c7f1c18f49762a61404da6850f9af95d147f45d1` |

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
