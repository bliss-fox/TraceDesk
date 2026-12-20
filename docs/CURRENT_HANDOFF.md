# TraceDesk 当前交接｜P2.1-A 候选 #2 独立复验通过，待负责人裁决

2026-12-20 · 第 4 版（P1 已于 `35ba83a` 验收归档 · P2.1-A 候选 #2 代码 `f746bc5` 独立复验 `ACCEPT`，停在候选交付待负责人裁决，未推送/未合并） · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [愿景](PROJECT_VISION.md#shared-vision) · [产品形态](product-form.md#memories) · [系统设计](design.md#memory-boundaries) · [调研与实施](client-study.md) · [复核契约 v0.2](review-contract.md) · [换机](PROJECT_MEMORY.md#move)

## P2.1-A 当前状态与停点（待负责人裁决）

- **交付目标**：在现有离线 Windows 桌面客户端中打通「添加只读项目（先预览读取范围与分级权限）→ 核对材料 → 项目概况首屏 → 展开版本化依据 → 本机按需确认 → 重新核对」的完整路径；首轮适配 Genesis、ReplayDelta 两种异构仓库组织方式，以 TraceDesk 自身作第三个对照，并为普通仓库保留手动选择现有文档与段落的入口。保留全部 P0/P1 合成示例、原复核流程、历史数据库兼容（SQLite schema v1 → v2）与回归测试；示例与真实/公开只读资料分开标识与计数。
- **候选演进（候选 #1 → 候选 #2）**：
  - **候选 #1（本地提交 `e78d4b1`，独立复验退回 `REJECT`）**：新独立复验者实测复现 1 项阻断（`SS-1`：Genesis 反向跨来源冲突——放行表已记 `M2.6=通过 / M3=开发中` 而交接仍写 `M2.6 待独立验收 / 已退回 / M3 未启动` 未检出）、2 项高危（`H-1`：撤权后 `workspaces.label`、`project_scope_json`、`identities[*].citation.excerpt` 与部分原文在 `VACUUM` 后仍残留于 SQLite 原始字节；`H-2`：后续阶段未启动时当前 `通过` 阶段自身的破损签署摘要未核对）、1 项中危（`M-1`：签署文件未在已批准清单时摘要仍硬编码“已完成声明一致性核对”，越界链接 `../../secret.md` 仅报警告未阻断晋级）及 3 项低危（`L-1` `reauthRequired` 态未拦截个人确认写入/撤销、`L-2` 关闭 `allowRetainHistory` 未即时清除旧正文块、`L-3` 仅根目录文件的普通无 Git 仓库零监听）。
  - **候选 #2（本地提交 `f746bc5`，独立复验结论 `ACCEPT`，待负责人裁决）**：由唯一写入者一次性修复上述全部 7 项问题并新增回归测试 `P2A-11`，隔离重新打包至 `client/out/p2.1-a-release/` 与 `client/out/p2.1-a-test-build/`（未覆盖已归档的 P1 包），经独立复验者逐项复测与新增 7 项绕过探针后全部关闭并返回 `ACCEPT`。
- **停点**：严格停在 **P2.1-A 候选 #2 交付，待负责人裁决**（接受、补验或退回）。**未推送远端、未合并 `main`、未发布二进制 Release、未替负责人签署、未接入私人项目目录或私有对话**；未进入多工作树归组、全局今日页、窗口委派、P2.2 正式验收、实验回放或 C++ 语义分析。

## P2.1-A 候选 #2 隔离打包产物身份（对应代码 `f746bc5`，未覆盖已归档 P1 包）

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| P2.1-A 正式发布可执行文件（无测试桥） | `client/out/p2.1-a-release/TraceDesk-win32-x64/TraceDesk.exe` | `7CDA0F27134998CEAE9CFBDE06EE205391A764D70F82FC1E922192793B7A429A` |
| P2.1-A 正式发布应用归档（21 文件，无 `test-control.js`） | `client/out/p2.1-a-release/TraceDesk-win32-x64/resources/app.asar` | `BD1F426081AF20C02BD0C92600D4ACE7367751C8AF1383DAF1ABB65180795C18` |
| P2.1-A 测试专用可执行文件（含命名管道桥） | `client/out/p2.1-a-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `05EBB36F691F060395101B1B44347AE995D8128087C697A3459D399852F8D01D` |
| P2.1-A 测试专用应用归档（22 文件） | `client/out/p2.1-a-test-build/TraceDesk-win32-x64/resources/app.asar` | `0B56BFCB0559389CABDF9408CC7DB2D4B56AD71C43ABDB87C182E8CEEC4080E3` |
| 已归档 P1 正式发布可执行文件（零改动保留） | `client/out/release/TraceDesk-win32-x64/TraceDesk.exe` | `044FF662E15531A6A854AD02310753C0EF6051CC79132A081B31955ACF81BCA3` |
| 已归档 P1 正式发布应用归档（零改动保留） | `client/out/release/TraceDesk-win32-x64/resources/app.asar` | `F6A09DCE5E1AA2043B2A0BFB1BE485B584EEC990E51F844007F1AEAA7625A94F` |

## 依据与核对（严格区分开发自测、独立复验、正式包可见路径、测试包自动化与未验项）

- **仓库身份**：基于远端 `origin/main`（`35ba83a`，P1 归档基线），在开发分支 `t3/hi-1` 本地提交 P2.1-A 候选 #1 `e78d4b1` → 候选 #2 修复 `f746bc5` → 本次交接提交；未推送、未合入 `main`。
- **开发自测（候选 #2 `f746bc5`）**：
  - `npm --prefix client run typecheck`（双 TS 配置）：**PASS**；
  - `examples/` P0 回归：**31/31 PASS**；
  - `npm --prefix client test`（`core.test.mjs`、`storage.test.mjs`、`project-adapters.test.mjs`，含 `P2A-01`–`P2A-11`）：**19/19 PASS**；
  - `npm --prefix client run test:packaged:p2`（`packaged-p2.test.mjs`）：**2/2 PASS**；
  - `client/test/packaged.test.mjs` 指向 P2.1-A 候选 #2 产物回归：**7/7 PASS**。
- **独立复验（新独立复验者，只读实跑候选 #2 `f746bc5`，未重编产物）**：结论 **`ACCEPT`**。
  - **正式发布包可见路径与安全熔丝**：6 份二进制/归档 SHA-256 精确一致；`p2.1-a-release app.asar` 21 文件（20/20 `dist/*` 逐字节一致，无 `dist/main/test-control.js`）；Electron 熔丝全开（`RunAsNode=false`、`EnableCookieEncryption=true`、`EnableNodeOptionsEnvironmentVariable=false`、`EnableNodeCliInspectArguments=false`、`OnlyLoadAppFromAsar=true`）；`--test-pipe`、`ELECTRON_RUN_AS_NODE=1`、`NODE_OPTIONS` 均被拦截；真实 Windows 桌面启动正式版 `TraceDesk.exe`（`verify-prod-gui.ps1`）——可见窗口正常打开（标题 `TraceDesk · 独立工程复核客户端 (P2.1-A)`）→ `WM_CLOSE` 销毁窗口并驻留托盘 → 第二实例单实例锁重唤窗口 → 优雅退出 0 残留进程，SQLite `integrity_check = ok`、`journal_mode = delete`。
  - **隔离公开只读副本实测（零写入目标仓库，目录树与 `git status` 前后零字节变化）**：
    - Genesis 隔离公开只读克隆：`2cbd2aaa4d52cf685e8bbad57738e5f504d3eb54`（M2.6 待独立验收、M3 未启动、责任 Codex 独立验收者）→ `89fff2737fff169c8b4dbd5e3be4855c938daabe`（M2.6 通过、M3 已进入、签署声明核对通过）→ `0ed6954266e61194751e01b2fb74bb1680dcacb0`（维持 M3 四项待验、责任负责人和创作者本人、四类版本身份 `0ed6954` / `89fff27` / `2cbd2aa` / `ae13384` 分离、不推 M3.1 / A01–A10、保留 D12/D14 例外）；
    - ReplayDelta 隔离公开只读克隆：`27c730ed8e6d4b4b005d0aec7a3263eca9cb4c77`（四组探针复现、统一引擎设计中、0 生效任务、不猜责任人、下一项仅可选建议含三组对照、4 份仓库对照样本标 `sample_only` 非本机亲跑、分离 `9a917c8` / `d50fee6` / `27c730e`、`experiments` 树 `b8bb0c7bd52ce7178407a791972c55c4c3d77548` 仅获准 Git 后标一致，关闭 Git 时标未核验）与 `d50fee62fae2b3d66abc500325ab84f41ddbfd96`（缺少 `CURRENT_HANDOFF.md` 报材料缺失）；
    - TraceDesk 自身隔离克隆：`f340507`（`awaiting_owner` 待负责人裁决）与 `35ba83a`（`limited_scope` P1 限定接受归档，P2 未启动，30 分钟长测仅属候选 #2 `b4cc808`）。
  - **测试包自动化覆盖与独立对抗探针**：`verify-phase3-core-adversarial.mjs` **39/39 PASS**、`verify-phase3-deep-probes.mjs` **9/9 PASS**、`verify-c2-extra-bypasses.mjs` **7/7 PASS**、`verify-phase3-packaged-adversarial.mjs` **3/3 PASS**（覆盖全部 7 项候选 #1 缺陷关闭、直接 IPC 攻击 `E1–E10`、撤权后 SQLite 原始字节零泄漏、热恢复与损坏库冷恢复断权、同路径重授权后重复恢复、无 Git 普通仓库手动映射、根目录文件非锁根 `watchFile`、单项目失联与恢复）；独立重跑仓库全套测试 `examples/` 31/31、`typecheck`、`core/storage/project-adapters` 19/19、`packaged` 7/7、`packaged-p2` 2/2 全部 **PASS**。
- **历史性能结果（仅属 P1 候选 #2 `b4cc808`，不归入 P1 候选 #3 或 P2.1-A）**：P1 候选 #2 曾在本机完成 30 分钟空闲长测（私有内存 145–153 MiB，平均 CPU 0.2%），P2.1-A 未执行长测。
- **当前未验项与已知限制（不外推）**：
  1. 未人工在交互桌面手动点按 Windows 原生文件夹选择弹窗、托盘右键菜单与视觉排版核查（渲染器沙箱与 DOM 文本已由 `inspectRenderer` 核查，IPC 弹窗/令牌流已由 `dist/main/ipc.js` 单元测试覆盖）；
  2. 真实 Chromium 渲染器内 JS 模糊测试限于 `inspectRenderer` 内置校验，完整 IPC 攻击面 `E1–E10` 在编译后的 `dist/main/ipc.js` 直接执行；
  3. Windows 下对活动子目录（如 `docs/`）挂载 `fs.watch` 时会阻止直接重命名其父根目录（`EPERM`，须先暂停/停监听；仅根目录文件走 `watchFile` 不锁根）；
  4. 未在 P2.1-A 候选 #2 上执行 30 分钟长测、系统休眠唤醒、物理断电、网络盘/UNC 共享及超长路径测试。

```powershell
node --test examples/client/client.test.mts examples/timing.test.cjs examples/review/scenario.test.cjs examples/workbench/report.test.cjs
npm --prefix client run typecheck
npm --prefix client test
npm --prefix client run test:packaged:p2
git diff --check
git status -sb --untracked-files=all
```

## 已归档历史基线（P1 候选 #3 rev 2 · `35ba83a`）

2026-12-20 负责人已接受 P1 候选 #3 rev 2（代码 `8eb7e6b`，独立复验 `ACCEPT`），验收范围限定为 Windows 本地单用户、合成工程环境下的独立桌面客户端，并已合入 `main` 推送 GitHub（`35ba83a`）。本地保留 P1 正式打包产物于 `client/out/release/TraceDesk-win32-x64/`，暂不发布二进制 Release。历次 P1 退回与修复记录完整保留于 Git 历史（`git show 35ba83a:docs/CURRENT_HANDOFF.md`）与 [长期记忆](PROJECT_MEMORY.md)。

## 下一项操作与停点

1. **停在负责人裁决之前**：请负责人审阅本交接页与 P2.1-A 候选 #2 验收报告，决定对 P2.1-A 候选 #2（代码 `f746bc5` + 本次交接提交）**接受**、**补验**或**退回**。
2. 未经明确授权，不推送远端、不合入 `main`、不发布二进制 Release、不接入私人项目目录或开启 P2.2 及后续阶段。

<a id="本轮文件身份"></a>

## P2.1-A 候选 #2 文件身份（精确校验，对应代码提交 `f746bc5`）

下表全部 41 份条目已核对完整 40 位 Git blob 对象（`client/` 全部 34 份文件与独立复验通过的代码提交 `f746bc5` 逐字节一致；`docs/PROJECT_MEMORY.md` 对应本次交接提交；构建与打包产物 `client/dist/`、`client/out/`、`node_modules/` 由 `.gitignore` 排除，不入库）。

| 材料 | Git blob |
| --- | --- |
| [忽略规则](../.gitignore) | `5ee4ad09aaf67501358b424b938c9ef7d92f035f` |
| [双语蓝图](../README.md) | `0a229cd48a56b7a2e615055e9e962d4114f9a930` |
| [项目愿景](PROJECT_VISION.md) | `bc96bf445b8600044ba991df74a19bb202aaf13f` |
| [产品蓝图](product-form.md) | `320556b0cb97047baa5e89888e89c13304815ea8` |
| [系统设计](design.md) | `25488b9de325c3341d3fbbb80071d4edd6dc6d0a` |
| [调研与实施](client-study.md) | `1b9b0e6286b5cefd28b0bac534085f5634980036` |
| [长期记忆](PROJECT_MEMORY.md) | `96d20b94ebd910008858e5bec0f9438671b35fd7` |
| [依赖锁文件](../client/package-lock.json) | `adb917eb9759b9a0d6178a8ba442fd14527835d1` |
| [客户端清单](../client/package.json) | `8627be6a9261ed06791ef87ddc6e94908065ee61` |
| [P1 基准与 30 分钟长测脚本](../client/scripts/bench-p1.mjs) | `8dfeebe0c275b099b03cef749b166307be6be8d6` |
| [构建脚本](../client/scripts/build.mjs) | `7ff5aa48ccfa26827ebf3822c4925d43bd89eb02` |
| [离线打包与正式发布剥离脚本](../client/scripts/package.mjs) | `a5bcd465e961b45506997b1ba8b428bf0cb43b33` |
| [P1 确定性复核与差异](../client/src/core/domain.ts) | `f82aaba2e2fbf7b1dfabb76facd10e39a4f10c8d` |
| [P1 隔离合成样例](../client/src/core/fixture.ts) | `d57bc32a2070c353eb8c29746ae45e8a555c9876` |
| [P2.1-A 结构化 Markdown 解析器](../client/src/core/markdown.ts) | `74273ff6b819f39790eff6ca45c27e944d0c0616` |
| [P2.1-A 项目识别适配器与快照差异](../client/src/core/project-adapters.ts) | `83ac8493dd98edf38b366e21f941326a215cf2f3` |
| [P2.1-A 只读范围预览与双读核对](../client/src/core/project-scope.ts) | `2003ace9db76d57f214f4b8ca200ba5fb430145a` |
| [监听、非锁根文件轮询与定时对账](../client/src/core/reconciler.ts) | `6a4642ec29df1567bbf96527b2d87774df2cd167` |
| [只读边界与加固 Git 核验](../client/src/core/scope.ts) | `35a771b7307c20b4ce89315ca55607c53c88c662` |
| [SQLite v2 持久化、版本化依据、撤权台账与恢复](../client/src/core/store.ts) | `b645d8c08819c05d4497f8511a285ca1f1b47162` |
| [共享领域与 P2.1-A 协议类型](../client/src/core/types.ts) | `63883a620c162f7bee3786f7ec2df4c660354ee6` |
| [Electron 托盘主进程](../client/src/main/index.ts) | `5ed963c83b9fbe927814635507ae0e4707d2a037` |
| [受限 IPC 与一次性目录预览令牌](../client/src/main/ipc.ts) | `62c7de5a87f6b535fb210892680adff38c51838b` |
| [测试专用命名管道桥（正式包已剥离）](../client/src/main/test-control.ts) | `5a8be5b6cc7bcfe78fe4f2cb2de1cfd76e8bfd15` |
| [托盘图标生成](../client/src/main/tray-icon.ts) | `2ae609cd0c5b21dbd03adda3b681476092101258` |
| [工作进程串行监督与降级恢复](../client/src/main/worker-host.ts) | `bdf880380a57537194df4c963ad12e68f14ff76d` |
| [沙箱预加载脚本](../client/src/preload/index.ts) | `2e5c043a5d396a086ab080ac60be26107bf5e93a` |
| [桌面样式 CSS](../client/src/renderer/app.css) | `81e6e2c6d76cb2b5246ecba3badcc6a26a2aefa0` |
| [桌面主交互逻辑](../client/src/renderer/app.ts) | `7b3372ad9b7653c29f3b08bcbf727432a7414e7e` |
| [桌面视图 HTML](../client/src/renderer/index.html) | `4c3669b15ff1d245fe6199b7ebb48aee49bb0d69` |
| [P2.1-A 项目概况、依据抽屉与手动映射视图](../client/src/renderer/project-view.ts) | `eaf99b25afad5963c276e19f93cf4cdb7096096e` |
| [独立单写入者工作进程](../client/src/worker/index.ts) | `4293dc3a7151e8914b6762bf2174357bed433792` |
| [工作进程 RPC 协议](../client/src/worker/protocol.ts) | `40da4f3b4ebb90d752212b79793da5be84b7ee36` |
| [P1 核心与安全单测](../client/test/core.test.mjs) | `f6af58930229ab773497d261999a333698470e05` |
| [P2.1-A 期望规范与最小合成对照样本](../client/test/p2-expectations.mjs) | `59268ca6f9dc9b57ce910ad01a744074586e8381` |
| [P2.1-A 离线打包端到端与正式包剥离测试](../client/test/packaged-p2.test.mjs) | `fc04fba4b6ac6a27cda130bacd6743b2e3845d7f` |
| [P1 离线打包端到端回归测试](../client/test/packaged.test.mjs) | `82000c4aeb4b60827d105f614fbc890aee06adfd` |
| [P2.1-A 适配、安全、撤权与公开副本对照单测](../client/test/project-adapters.test.mjs) | `8885e0ba9586d37db081d2c652a71bb90b01d371` |
| [P1 持久化、撤权与恢复对照单测](../client/test/storage.test.mjs) | `4e65830d8fd6be3e2cad65ed72aad273c92de7ff` |
| [主/工作进程 TS 配置](../client/tsconfig.json) | `05868e189bf9d4204e8108be3ca0af59edd81b67` |
| [渲染器 TS 配置](../client/tsconfig.renderer.json) | `069c632ed41df16965743318ad61836a45af4d0b` |

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
