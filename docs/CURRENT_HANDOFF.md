# TraceDesk 当前交接｜P2.1-A 候选 #3 rev 2 独立复验通过，待负责人裁决

2026-12-20 · 第 4 版（P1 已于 `35ba83a` 验收归档 · P2.1-A 候选 #3 rev 2 代码 `38c0a4e` 独立复验 `ACCEPT`，停在候选交付待负责人裁决，未推送/未合并） · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [愿景](PROJECT_VISION.md#shared-vision) · [产品形态](product-form.md#memories) · [系统设计](design.md#memory-boundaries) · [调研与实施](client-study.md) · [复核契约 v0.2](review-contract.md) · [换机](PROJECT_MEMORY.md#move)

## P2.1-A 当前状态与停点（待负责人裁决）

- **交付目标**：在现有离线 Windows 桌面客户端中打通「添加只读项目（先预览读取范围与分级权限）→ 核对材料 → 项目概况首屏 → 展开版本化依据 → 本机按需确认 → 重新核对」的完整路径；首轮适配 Genesis、ReplayDelta 两种异构仓库组织方式，以 TraceDesk 自身作第三个对照，并为普通仓库保留手动选择现有文档与段落的入口。保留全部 P0/P1 合成示例、原复核流程、历史数据库兼容（SQLite schema v1 → v2）与回归测试；示例与真实/公开只读资料分开标识与计数。
- **候选演进（候选 #1 → #2 → #3 rev 1 → #3 rev 2）**：
  - **候选 #1（本地提交 `e78d4b1`，独立复验退回 `REJECT`）**：新独立复验者实测复现 1 项阻断（`SS-1` 反向跨来源冲突）、2 项高危（`H-1` 撤权后 SQLite 原始字节残留、`H-2` 当前通过阶段破损签署未核对）、1 项中危（`M-1` 未授权签署误宣称核对与越界链接未阻断）及 3 项低危（`L-1` `reauthRequired` 未拦截确认、`L-2` 关正文保留未即时清旧块、`L-3` 仅根目录文件无 Git 仓库零监听）。
  - **候选 #2（本地提交 `f746bc5` / 交接 `3630eff`，原包定向三版补验退回 `FAIL`）**：全部 7 项首轮缺陷已关闭且原打包产物完整保留于 `client/out/p2.1-a-release/` 与 `client/out/p2.1-a-test-build/`；但独立定向补验在对自身三版交接（`f340507` / `35ba83a` / `3630eff`）实测时复现阻断缺陷：`evaluateTraceDeskProject` 仅硬编码二分 `P1 归档` 与 `P1 候选 #3 待负责人裁决`，读取 `3630eff` 时把 `P2.1-A 候选 #2` 错写成 `P1 候选 #3`、顺序切换后将已归档 `P1` 倒退回待裁决、误称 `P2 未启动`、丢失 `f746bc5` 冻结代码，并将 30 分钟长测错引至测试说明行；同时 `store.ts` 仅比对 `batch.fingerprint` 而不核对 `evaluatorVersion`，导致旧库升级不纠偏。
  - **候选 #3 rev 1（本地提交 `5f00b5f`，独立复验退回 `REJECT`）**：完成 TraceDesk 交接结构化泛化解析、递增 `PROJECT_EVALUATOR_VERSION = 'p2.1a-eval-v2'` 与 `store.ts` 按评估器版本只增重评升级、修复空括号渲染并隔离输出到 `client/out/p2.1-a-c3-*`；新独立复验者实测确认三版对照与真实 C2→C3 升库全部通过，但经对抗探针检出 4 项解析边界缺陷：`H-C3-1`（演进列表中前序候选采用 `负责人裁决补验`/`负责人退回`/`后由候选 #3 补充修复` 或超过 100 字符时误判/假冲突）、`H-C3-2`（忽略 `###` 三级子标题导致冲突绕过与数据丢失）、`M-C3-1`（`## P1 已归档基线` 替代标题触发假冲突）与 `L-C3-1`（正文前部基线提交先匹配劫持 `tested_commit`）。
  - **候选 #3 rev 2（本地提交 `38c0a4e`，独立复验结论 `ACCEPT`，待负责人裁决）**：由唯一写入者一次性关闭上述全部 4 项缺陷并补充回归测试 `P2A-14`（完整遍历 H2/H3+ 权威子树、按演进序识别最新非替代候选及官方补验/退回措辞且不截断行长、泛化归档基线标题识别、优先采用活跃候选受测提交而不被基线引用劫持），隔离重建至 `client/out/p2.1-a-c3-release/` 与 `client/out/p2.1-a-c3-test-build/`（未覆盖 P1 归档包与候选 #2 原包），经同一独立复验者重跑全量探针与新增 rev 2 压力探针后返回 **`ACCEPT`**（另透明附 2 条非阻断低危边界说明供负责人知情裁决）。
- **停点**：严格停在 **P2.1-A 候选 #3 rev 2 交付，待负责人裁决**（接受、补验或退回）。**未推送远端、未合入 `main`、未发布二进制 Release、未替负责人签署、未接入私人项目目录或私有对话**；未进入 P2.1-B/C/D、多工作树归组、全局今日页、窗口委派、P2.2 正式验收、实验回放或 C++ 语义分析。

## P2.1-A 候选 #3 rev 2 隔离打包产物身份（对应代码 `38c0a4e`，旧包全部零覆盖保留）

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| P2.1-A 候选 #3 rev 2 正式发布可执行文件（无测试桥） | `client/out/p2.1-a-c3-release/TraceDesk-win32-x64/TraceDesk.exe` | `D0EE3D9E820C880D987150A04ED11236FC5C47FA2921A39AC2663124A064CFE1` |
| P2.1-A 候选 #3 rev 2 正式发布应用归档（21 文件，无 `test-control.js`） | `client/out/p2.1-a-c3-release/TraceDesk-win32-x64/resources/app.asar` | `8EE7D2F02974C90ADBD9067EB4425DABAED96A17607324AD5E23C4C496B69F06` |
| P2.1-A 候选 #3 rev 2 测试专用可执行文件（含命名管道桥） | `client/out/p2.1-a-c3-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `54269EAE178425E4B177B37E3BAFBC5E79BC1073B901A64BE8F004D2E57DF654` |
| P2.1-A 候选 #3 rev 2 测试专用应用归档（22 文件） | `client/out/p2.1-a-c3-test-build/TraceDesk-win32-x64/resources/app.asar` | `43B24788FBB3ED6F067B8F3AE322CC2A40A09A60BD2EC42F448ABC3EE56B1538` |
| P2.1-A 候选 #2 正式发布可执行文件（原包零改动保留，对应 `f746bc5`） | `client/out/p2.1-a-release/TraceDesk-win32-x64/TraceDesk.exe` | `7CDA0F27134998CEAE9CFBDE06EE205391A764D70F82FC1E922192793B7A429A` |
| P2.1-A 候选 #2 正式发布应用归档（原包零改动保留，对应 `f746bc5`） | `client/out/p2.1-a-release/TraceDesk-win32-x64/resources/app.asar` | `BD1F426081AF20C02BD0C92600D4ACE7367751C8AF1383DAF1ABB65180795C18` |
| P2.1-A 候选 #2 测试专用可执行文件（原包零改动保留，对应 `f746bc5`） | `client/out/p2.1-a-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `05EBB36F691F060395101B1B44347AE995D8128087C697A3459D399852F8D01D` |
| P2.1-A 候选 #2 测试专用应用归档（原包零改动保留，对应 `f746bc5`） | `client/out/p2.1-a-test-build/TraceDesk-win32-x64/resources/app.asar` | `0B56BFCB0559389CABDF9408CC7DB2D4B56AD71C43ABDB87C182E8CEEC4080E3` |
| 已归档 P1 正式发布可执行文件（零改动保留，对应 `8eb7e6b`） | `client/out/release/TraceDesk-win32-x64/TraceDesk.exe` | `044FF662E15531A6A854AD02310753C0EF6051CC79132A081B31955ACF81BCA3` |
| 已归档 P1 正式发布应用归档（零改动保留，对应 `8eb7e6b`） | `client/out/release/TraceDesk-win32-x64/resources/app.asar` | `F6A09DCE5E1AA2043B2A0BFB1BE485B584EEC990E51F844007F1AEAA7625A94F` |

## 依据与核对（严格区分开发自测、独立复验、正式包可见路径、测试包自动化与未验项）

- **仓库身份**：开发分支 `t3/hi-1` 提交链自 P1 归档基线 `35ba83a` 起：`e78d4b1`（候选 #1）→ `f746bc5`（候选 #2 代码）→ `3630eff`（候选 #2 交接）→ `5f00b5f`（候选 #3 rev 1 代码）→ `38c0a4e`（候选 #3 rev 2 冻结代码）→ 本次交接提交；未推送、未合入 `main`。注：本轮复验期间，本地/远端 `main` 另由外部提交推进至 `e5cabc7`（仅修改根目录 `AGENTS.md`，不影响 `client/` 与既有交接历史），合并前须按流程先在任务分支整合最新主线并复验受影响范围。
- **开发自测（候选 #3 rev 2，`38c0a4e`）**：
  - `examples/` P0 回归：**31/31 PASS**；
  - `npm --prefix client run typecheck`（双 TS 配置）：**PASS**；
  - `npm --prefix client test`（`core.test.mjs`、`storage.test.mjs`、`project-adapters.test.mjs`，含 `P2A-01`–`P2A-14`）：**22/22 PASS**；
  - `client/test/packaged-p2.test.mjs`（`TRACEDESK_P2_*` 指向 `p2.1-a-c3-*`，含 `P2PKG-01`–`P2PKG-03` 及真实 C2→C3 升库实测）：**3/3 PASS**；
  - `client/test/packaged.test.mjs`（`TRACEDESK_*` 指向 `p2.1-a-c3-*`）：**7/7 PASS**。
- **独立复验（未参与修复的新独立复验者，只读实跑候选 #3 rev 2 `38c0a4e`，未重编产物）**：结论 **`ACCEPT`**。
  - **10 份二进制/ASAR 身份与正式发布包可见路径**：前后 10 份 SHA-256 精确一致（P1 与 C2 原包零覆盖）；`p2.1-a-c3-release app.asar` 21 文件（20/20 `dist/*` 逐字节一致，无 `dist/main/test-control.js`）；Electron 熔丝 V1 全开（`RunAsNode=false`、`EnableCookieEncryption=true`、`EnableNodeOptionsEnvironmentVariable=false`、`EnableNodeCliInspectArguments=false`、`OnlyLoadAppFromAsar=true`）；`--test-pipe`、`ELECTRON_RUN_AS_NODE=1`、`NODE_OPTIONS` 均被拦截；真实 Windows 桌面启动正式版 `TraceDesk.exe`（`probe_a_prod_gui.ps1`）——可见窗口打开（`TraceDesk · 独立工程复核客户端 (P2.1-A)`）→ `WM_CLOSE` 销毁窗口并驻留托盘 → 第二实例单实例锁重唤窗口 → 优雅退出 0 残留进程，SQLite `integrity_check = ok`、`journal_mode = delete`、`schema_version = 2`。
  - **三版 TraceDesk 交接打包实测（独立导入 + 精确 Git 分离头检出 + 顺序切换 + 刷新 + 冷重启）**：`f340507`（`P1-candidate-3-awaiting-owner`，`8eb7e6b`，`needsReview=true`）→ `35ba83a`（`P1-archived-limited-scope`，`needsReview=false`，`P2=not_started`）→ `3630eff`（`P2.1-A-candidate-2-awaiting-owner`，`f746bc5`，`P1=limited_scope (35ba83a)`，`e78d4b1` 历史退回，无 `P2 未启动`，L40 `b4cc808` 长测边界精确引用，`inspectRenderer` DOM 核对一致）；冷重启保持 3 份快照无重复。
  - **真实打包旧库升级（原候选 #2 `p2.1-a-test-build` → 候选 #3 rev 2 `p2.1-a-c3-test-build`）**：保持 `3630eff` 文件、Git HEAD 与授权完全不变，活跃工作区自动保留快照 #1（`p2.1a-eval-v1` 原文与旧判）并追加纠偏快照 #2（`p2.1a-eval-v2`，同 `fingerprint`，`P2.1-A 候选 #2`，`f746bc5`），`diffProjectSnapshots` 报告评估器升级，连续第 2/3 次刷新不新增快照；已撤权与备份恢复后 `reauthRequired` 工作区均保持拦截与未重评。
  - **独立对抗探针与既有全量回归（未重编）**：`probe_d_adversarial.mjs` **31/31 PASS**（含全部 7 项首轮修复及 TraceDesk 撤权 `VACUUM` 原始 SQLite 字节零残留检查）、`probe_d2_deep_bypasses.mjs` **6/6 PASS**、`probe_d3_rev2_bypasses.mjs` **7/9 PASS**（余 2 条低危边界见下方透明披露）；直接运行仓库全部 5 套测试 `examples/` 31/31、`typecheck`、`core/storage/project-adapters` 22/22、`packaged-p2` 3/3、`packaged` 7/7 全部 **PASS**。
  - **隔离公开只读副本（零写入目标仓库）**：Genesis `2cbd2aa` / `89fff27` / `0ed6954` 与 ReplayDelta `27c730e` / `d50fee6` 在 `P2A-10` 下持续全通过。
- **历史性能结果（仅属 P1 候选 #2 `b4cc808`，不归入 P1 候选 #3 或 P2.1-A 候选 #2 / #3）**：P1 候选 #2 曾在本机完成 30 分钟空闲长测（私有内存 145–153 MiB，平均 CPU 0.2%），P2.1-A 未执行长测。
- **当前未验项与透明披露的已知低危边界（不外推）**：
  1. 未在 P2.1-A 候选 #3 rev 2 上执行 30 分钟长测、系统休眠唤醒、物理断电、网络盘/UNC 共享及超长路径测试；
  2. 未人工在任务栏手动点按 Windows 原生文件夹选择弹窗、托盘右键菜单与人工视觉排版核查（窗口生命周期与渲染器沙箱/DOM 已自动化验证）；
  3. 独立复验新增压力探针发现 2 条非阻断边界（均不导致静默放行、不导致 C3 错显为 C2、无安全/升级回归）：`E6`（低-中危：若标题遗留 `待负责人裁决` 而正文活跃候选仅写无「已」字的裸短语 `负责人裁决退回`，会停留在 `awaiting_owner` 且 `needsReview=true` 而未升级为阻断冲突；写 `已退回`/`独立复验退回`/`结论 REJECT` 会正常触发阻断冲突）；`E4`（低危：若采用分节 `### 候选 #2 历史退回` 置于 `### 候选 #3 待负责人裁决` 之上的非常规结构，会以 fail-closed 方式报 `ambiguous` 阻断冲突提示人工核对，不会静默错显为候选 #2；常规演进列表顺序/倒序均正常识别）；
  4. 本交接文档提交后，另须由独立复验者使用冻结的 `p2.1-a-c3-test-build` 对本最终交接版本再实测一次，以独立核实候选 #3 rev 2 不会将本交接错显为候选 #2（实测结果附于验收报告，若交接在复验后再有实质改动须重核）。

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

1. **停在负责人裁决之前**：请项目负责人审阅本交接页与 P2.1-A 候选 #3 rev 2 验收报告，决定对 P2.1-A 候选 #3 rev 2（冻结代码 `38c0a4e` + 本次交接提交）**接受**、**补验**或**退回**。
2. 未经明确授权，不合入 `main`、不推送远端、不发布二进制 Release、不接入私人项目目录或开启 P2.1-B/C/D 与 P2.2。

<a id="本轮文件身份"></a>

## P2.1-A 候选 #3 rev 2 文件身份（精确校验，对应冻结代码 `38c0a4e`）

下表全部 41 份条目已核对完整 40 位 Git blob 对象（`client/` 全部 34 份文件与独立复验通过的冻结代码提交 `38c0a4e` 逐字节一致；`docs/PROJECT_MEMORY.md` 对应本次交接提交；构建与打包产物 `client/dist/`、`client/out/`、`node_modules/` 由 `.gitignore` 排除，不入库）。

| 材料 | Git blob |
| --- | --- |
| [忽略规则](../.gitignore) | `5ee4ad09aaf67501358b424b938c9ef7d92f035f` |
| [双语蓝图](../README.md) | `0a229cd48a56b7a2e615055e9e962d4114f9a930` |
| [项目愿景](PROJECT_VISION.md) | `bc96bf445b8600044ba991df74a19bb202aaf13f` |
| [产品蓝图](product-form.md) | `320556b0cb97047baa5e89888e89c13304815ea8` |
| [系统设计](design.md) | `25488b9de325c3341d3fbbb80071d4edd6dc6d0a` |
| [调研与实施](client-study.md) | `1b9b0e6286b5cefd28b0bac534085f5634980036` |
| [长期记忆](PROJECT_MEMORY.md) | `94bc8c9fb72cd08fea7385a507d9af2f7a9a5ee6` |
| [依赖锁文件](../client/package-lock.json) | `adb917eb9759b9a0d6178a8ba442fd14527835d1` |
| [客户端清单](../client/package.json) | `1dffd4781c4c87da740e497133e3dbe65065ae01` |
| [P1 基准与 30 分钟长测脚本](../client/scripts/bench-p1.mjs) | `8dfeebe0c275b099b03cef749b166307be6be8d6` |
| [构建脚本](../client/scripts/build.mjs) | `7ff5aa48ccfa26827ebf3822c4925d43bd89eb02` |
| [离线打包与正式发布剥离脚本](../client/scripts/package.mjs) | `a5bcd465e961b45506997b1ba8b428bf0cb43b33` |
| [P1 确定性复核与差异](../client/src/core/domain.ts) | `f82aaba2e2fbf7b1dfabb76facd10e39a4f10c8d` |
| [P1 隔离合成样例](../client/src/core/fixture.ts) | `d57bc32a2070c353eb8c29746ae45e8a555c9876` |
| [P2.1-A 结构化 Markdown 解析器](../client/src/core/markdown.ts) | `74273ff6b819f39790eff6ca45c27e944d0c0616` |
| [P2.1-A 项目识别适配器与快照差异](../client/src/core/project-adapters.ts) | `5703420b6585015d921cea5f3f32615c7807a270` |
| [P2.1-A 只读范围预览与双读核对](../client/src/core/project-scope.ts) | `2003ace9db76d57f214f4b8ca200ba5fb430145a` |
| [监听、非锁根文件轮询与定时对账](../client/src/core/reconciler.ts) | `6a4642ec29df1567bbf96527b2d87774df2cd167` |
| [只读边界与加固 Git 核验](../client/src/core/scope.ts) | `35a771b7307c20b4ce89315ca55607c53c88c662` |
| [SQLite v2 持久化、版本化依据、撤权台账与恢复](../client/src/core/store.ts) | `d17a038054b18b00c47b4250ae79f4b2fe13c56b` |
| [共享领域与 P2.1-A 协议类型](../client/src/core/types.ts) | `ada617b35b1437640da52ecb147ec9656e85bb35` |
| [Electron 托盘主进程](../client/src/main/index.ts) | `5ed963c83b9fbe927814635507ae0e4707d2a037` |
| [受限 IPC 与一次性目录预览令牌](../client/src/main/ipc.ts) | `62c7de5a87f6b535fb210892680adff38c51838b` |
| [测试专用命名管道桥（正式包已剥离）](../client/src/main/test-control.ts) | `5a8be5b6cc7bcfe78fe4f2cb2de1cfd76e8bfd15` |
| [托盘图标生成](../client/src/main/tray-icon.ts) | `2ae609cd0c5b21dbd03adda3b681476092101258` |
| [工作进程串行监督与降级恢复](../client/src/main/worker-host.ts) | `bdf880380a57537194df4c963ad12e68f14ff76d` |
| [沙箱预加载脚本](../client/src/preload/index.ts) | `2e5c043a5d396a086ab080ac60be26107bf5e93a` |
| [桌面样式 CSS](../client/src/renderer/app.css) | `81e6e2c6d76cb2b5246ecba3badcc6a26a2aefa0` |
| [桌面主交互逻辑](../client/src/renderer/app.ts) | `7b3372ad9b7653c29f3b08bcbf727432a7414e7e` |
| [桌面视图 HTML](../client/src/renderer/index.html) | `4c3669b15ff1d245fe6199b7ebb48aee49bb0d69` |
| [P2.1-A 项目概况、依据抽屉与手动映射视图](../client/src/renderer/project-view.ts) | `506cde5f1e97ac1d451ce1d08ec93c0ad81bf492` |
| [独立单写入者工作进程](../client/src/worker/index.ts) | `4293dc3a7151e8914b6762bf2174357bed433792` |
| [工作进程 RPC 协议](../client/src/worker/protocol.ts) | `40da4f3b4ebb90d752212b79793da5be84b7ee36` |
| [P1 核心与安全单测](../client/test/core.test.mjs) | `f6af58930229ab773497d261999a333698470e05` |
| [P2.1-A 期望规范与最小合成对照样本](../client/test/p2-expectations.mjs) | `10644a3e30499c00dc32c8a58d639f0f28d9de82` |
| [P2.1-A 离线打包端到端与正式包剥离测试](../client/test/packaged-p2.test.mjs) | `4ad4cdbff92534a4678f4aff1ccb7dcc68a8106e` |
| [P1 离线打包端到端回归测试](../client/test/packaged.test.mjs) | `82000c4aeb4b60827d105f614fbc890aee06adfd` |
| [P2.1-A 适配、安全、撤权与公开副本对照单测](../client/test/project-adapters.test.mjs) | `b8e522b43842e728b11a34ae69bba0a0f95c096a` |
| [P1 持久化、撤权与恢复对照单测](../client/test/storage.test.mjs) | `4e65830d8fd6be3e2cad65ed72aad273c92de7ff` |
| [主/工作进程 TS 配置](../client/tsconfig.json) | `05868e189bf9d4204e8108be3ca0af59edd81b67` |
| [渲染器 TS 配置](../client/tsconfig.renderer.json) | `069c632ed41df16965743318ad61836a45af4d0b` |

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
