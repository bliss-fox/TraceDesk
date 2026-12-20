# TraceDesk 当前交接｜P2.1-A 候选 #3 rev 3 独立复验通过，待负责人裁决

2026-12-20 · 第 4 版（P1 已于 `35ba83a` 验收归档 · P2.1-A 候选 #3 rev 3 代码 `39aa927` · 已整合主线 `e5cabc7` 于 `729712f` · 独立复验 `ACCEPT`，停在候选交付待负责人裁决，未推送/未合入主线） · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [愿景](PROJECT_VISION.md#shared-vision) · [产品形态](product-form.md#memories) · [系统设计](design.md#memory-boundaries) · [调研与实施](client-study.md) · [复核契约 v0.2](review-contract.md) · [换机](PROJECT_MEMORY.md#move)

## P2.1-A 当前状态与停点（待负责人裁决）

- **交付目标**：在现有离线 Windows 桌面客户端中打通「添加只读项目（先预览读取范围与分级权限）→ 核对材料 → 项目概况首屏 → 展开版本化依据 → 本机按需确认 → 重新核对」的完整路径；首轮适配 Genesis、ReplayDelta 两种异构仓库组织方式，以 TraceDesk 自身作第三个对照，并为普通仓库保留手动选择现有文档与段落的入口。保留全部 P0/P1 合成示例、原复核流程、历史数据库兼容（SQLite schema v1 → v2）与回归测试；示例与真实/公开只读资料分开标识与计数。
- **候选演进（候选 #1 → #2 → #3 rev 1 → #3 rev 2 → #3 rev 3）**：
  - **候选 #1（本地提交 `e78d4b1`，独立复验退回 `REJECT`）**：新独立复验者实测复现 1 项阻断（`SS-1` 反向跨来源冲突）、2 项高危（`H-1` 撤权后 SQLite 原始字节残留、`H-2` 当前通过阶段破损签署未核对）、1 项中危（`M-1` 未授权签署误宣称核对与越界链接未阻断）及 3 项低危（`L-1` `reauthRequired` 未拦截确认、`L-2` 关正文保留未即时清旧块、`L-3` 仅根目录文件无 Git 仓库零监听）。
  - **候选 #2（本地提交 `f746bc5` / 交接 `3630eff`，原包定向三版补验退回 `FAIL`）**：全部 7 项首轮缺陷已关闭且原包完整保留于 `client/out/p2.1-a-release/` 与 `client/out/p2.1-a-test-build/`；但独立定向补验在三版自身交接实测时复现阻断自识别硬编码（把 `P2.1-A 候选 #2` 错写成 `P1 候选 #3`、顺序切换把已归档 `P1` 倒退回待裁决、误称 `P2 未启动`、丢失 `f746bc5`、长测错引至测试说明行）及 `store.ts` 仅比对指纹导致旧库升级不纠偏。
  - **候选 #3 rev 1（本地提交 `5f00b5f`，独立复验退回 `REJECT`）**：完成 TraceDesk 交接结构化泛化解析与 `p2.1a-eval-v2` 评估器版本重评升级；独立复验检出 4 项解析边界缺陷（`H-C3-1` 演进补验/退回措辞与长行、`H-C3-2` 忽略 `###` 子标题、`M-C3-1` 替代归档基线标题、`L-C3-1` 基线提交劫持 `tested_commit`）。
  - **候选 #3 rev 2（本地提交 `38c0a4e` / 交接 `e07dd03`，最终交接基线复验退回修复）**：关闭 rev 1 全部 4 项缺陷且原包完整保留于 `client/out/p2.1-a-c3-release/` 与 `client/out/p2.1-a-c3-test-build/`；但独立基线复验在真实 `e07dd03` 与合成修订反例上确认 4 项缺陷：`B-1` 历史退回条目的阶段归属扫描解释正文导致 `f746bc5`/`5f00b5f` 被误标为 `P1`、`B-2` `stage.summary` 丢失 `5f00b5f` 的 `rev 1`、`B-3` 同号修订矛盾（标题 `rev 1` vs 正文/说明行/产物标题 `rev 2` 及反向仅改正文/下一步）完全未检出且错拼 `rev 1 + 38c0a4e`、`B-4`（原 `E6`）裸短语 `负责人裁决退回` 未升级为冲突（另确认 `E4` 分节 `### 候选 #2 历史退回` 误报冲突）。
  - **候选 #3 rev 3（本地冻结代码 `39aa927`，主线整合提交 `729712f`，独立复验结论 `ACCEPT`，待负责人裁决）**：由唯一写入者一次性关闭 `B-1`、`B-2`、`B-3`、`E6` 与 `E4`（仅从候选主语前缀与所属章节归属历史阶段、摘要与缺口统一保留修订号、在 H1/版本说明行/生效正文/下一步行内/打包产物标题间做双向同号修订一致性校验且允许单侧省略修订号不误报、递增 `PROJECT_EVALUATOR_VERSION = 'p2.1a-eval-v3'` 触发旧库只增重评），在 `t3/hi-1` 正常合并经核实的最新 `main`（`e5cabc7`，仅带入 `AGENTS.md`，`client/` 树 `040733cc` 零变更，保留完整候选历史不变基不压缩），并隔离打包至全新目录 `client/out/p2.1-a-c3r3-release/` 与 `client/out/p2.1-a-c3r3-test-build/`（P1、C2 与 C3 rev 2 全部 10 份旧包零覆盖），经全新独立复验者实测后返回 **`ACCEPT`**。
- **停点**：严格停在 **P2.1-A 候选 #3 rev 3 交付，待负责人裁决**（接受、补验或退回）。**未推送任何分支、未推进主线 `main`、未发布二进制 Release、未删工作树、未替负责人签署、未接入私人项目目录或私有对话**；未启动 P2.1-B/C/D 或 P2.2。

## P2.1-A 候选 #3 rev 3 隔离打包产物身份（对应代码 `39aa927` / 整合 `729712f`，旧包全部零覆盖保留）

| 产物 | 路径 | SHA-256 |
| --- | --- | --- |
| P2.1-A 候选 #3 rev 3 正式发布可执行文件（无测试桥） | `client/out/p2.1-a-c3r3-release/TraceDesk-win32-x64/TraceDesk.exe` | `C0C493BED4B9C72F55C7F4842807EEEA682DEC41B555ACCFF12E4B9DE5568745` |
| P2.1-A 候选 #3 rev 3 正式发布应用归档（21 文件，无 `test-control.js`） | `client/out/p2.1-a-c3r3-release/TraceDesk-win32-x64/resources/app.asar` | `D707116D631B94370B355428D86793CFEEE6E6DEED25CFEFA257A04C99EC6B15` |
| P2.1-A 候选 #3 rev 3 测试专用可执行文件（含命名管道桥） | `client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `07389D5219B3CB2F848CA76E894A4744FCB0EF43AD4CB87D22A3DA0A29E7082B` |
| P2.1-A 候选 #3 rev 3 测试专用应用归档（22 文件） | `client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar` | `ECA8AC0AAA5F6628F87B7DF0F96E910073B761AC70671779D4E21B5898FBE7F4` |
| P2.1-A 候选 #3 rev 2 正式发布可执行文件（原包零改动保留，对应 `38c0a4e`） | `client/out/p2.1-a-c3-release/TraceDesk-win32-x64/TraceDesk.exe` | `D0EE3D9E820C880D987150A04ED11236FC5C47FA2921A39AC2663124A064CFE1` |
| P2.1-A 候选 #3 rev 2 正式发布应用归档（原包零改动保留，对应 `38c0a4e`） | `client/out/p2.1-a-c3-release/TraceDesk-win32-x64/resources/app.asar` | `8EE7D2F02974C90ADBD9067EB4425DABAED96A17607324AD5E23C4C496B69F06` |
| P2.1-A 候选 #3 rev 2 测试专用可执行文件（原包零改动保留，对应 `38c0a4e`） | `client/out/p2.1-a-c3-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `54269EAE178425E4B177B37E3BAFBC5E79BC1073B901A64BE8F004D2E57DF654` |
| P2.1-A 候选 #3 rev 2 测试专用应用归档（原包零改动保留，对应 `38c0a4e`） | `client/out/p2.1-a-c3-test-build/TraceDesk-win32-x64/resources/app.asar` | `43B24788FBB3ED6F067B8F3AE322CC2A40A09A60BD2EC42F448ABC3EE56B1538` |
| P2.1-A 候选 #2 正式发布可执行文件（原包零改动保留，对应 `f746bc5`） | `client/out/p2.1-a-release/TraceDesk-win32-x64/TraceDesk.exe` | `7CDA0F27134998CEAE9CFBDE06EE205391A764D70F82FC1E922192793B7A429A` |
| P2.1-A 候选 #2 正式发布应用归档（原包零改动保留，对应 `f746bc5`） | `client/out/p2.1-a-release/TraceDesk-win32-x64/resources/app.asar` | `BD1F426081AF20C02BD0C92600D4ACE7367751C8AF1383DAF1ABB65180795C18` |
| P2.1-A 候选 #2 测试专用可执行文件（原包零改动保留，对应 `f746bc5`） | `client/out/p2.1-a-test-build/TraceDesk-win32-x64/TraceDesk.exe` | `05EBB36F691F060395101B1B44347AE995D8128087C697A3459D399852F8D01D` |
| P2.1-A 候选 #2 测试专用应用归档（原包零改动保留，对应 `f746bc5`） | `client/out/p2.1-a-test-build/TraceDesk-win32-x64/resources/app.asar` | `0B56BFCB0559389CABDF9408CC7DB2D4B56AD71C43ABDB87C182E8CEEC4080E3` |
| 已归档 P1 正式发布可执行文件（零改动保留，对应 `8eb7e6b`） | `client/out/release/TraceDesk-win32-x64/TraceDesk.exe` | `044FF662E15531A6A854AD02310753C0EF6051CC79132A081B31955ACF81BCA3` |
| 已归档 P1 正式发布应用归档（零改动保留，对应 `8eb7e6b`） | `client/out/release/TraceDesk-win32-x64/resources/app.asar` | `F6A09DCE5E1AA2043B2A0BFB1BE485B584EEC990E51F844007F1AEAA7625A94F` |

## 依据与核对（严格区分开发自测、独立复验、正式包可见路径、测试包自动化与未验项）

- **仓库身份与主线整合**：开发分支 `t3/hi-1` 自 P1 归档基线 `35ba83a` 起保留完整候选历史：`e78d4b1`（候选 #1）→ `f746bc5`（候选 #2 代码）→ `3630eff`（候选 #2 交接）→ `5f00b5f`（候选 #3 rev 1）→ `38c0a4e`（候选 #3 rev 2）→ `e07dd03`（候选 #3 rev 2 交接）→ **`39aa927`（候选 #3 rev 3 冻结代码）** → **`729712f`（正常合并最新 `main` `e5cabc7`，仅带入 `AGENTS.md` +19 行，`client/` 树 `040733cc282dec93687aea98828436f27ff467a2` 零变更）** → 本次最终交接提交。最新 `main`/`origin/main`（`e5cabc7`）已是当前分支祖先，负责人批准后可在干净主线执行 `--ff-only` 快进；当前未推送、未合入 `main`。
- **开发自测（整合后状态 `729712f`，对应 `p2.1-a-c3r3-*`）**：
  - `examples/` P0 回归：**31/31 PASS**；
  - `npm --prefix client run typecheck`（双 TS 配置）：**PASS**；
  - `npm --prefix client test`（`core.test.mjs`、`storage.test.mjs`、`project-adapters.test.mjs`，含 `P2A-01`–`P2A-16`）：**24/24 PASS**；
  - `client/test/packaged-p2.test.mjs`（`TRACEDESK_P2_*` → `p2.1-a-c3r3-*`，含 `P2PKG-01`–`P2PKG-03` 及真实 C2→C3r3 与 C3r2→C3r3 升库实测）：**3/3 PASS**；
  - `client/test/packaged.test.mjs`（`TRACEDESK_*` → `p2.1-a-c3r3-*`）：**7/7 PASS**。
- **独立复验（全新独立复验者，未参与修复，只读实跑 `729712f` 与冻结 `p2.1-a-c3r3-*`，零重编）**：结论 **`ACCEPT`**（独立探针 **49/49 PASS** + 5 条探索压力边界透明披露，仓库全量 5 套测试 **65/65 PASS + `typecheck` PASS**）。
  - **14 份二进制/ASAR 身份与正式发布包可见路径**：前后 14 份 SHA-256 精确一致（P1、C2 与 C3 rev 2 全部 10 份旧包零覆盖）；`p2.1-a-c3r3-release app.asar` 21 文件（20/20 `dist/*` 逐字节一致，无 `dist/main/test-control.js`）；Electron 熔丝 V1 全开（`RunAsNode=false`、`EnableCookieEncryption=true`、`EnableNodeOptionsEnvironmentVariable=false`、`EnableNodeCliInspectArguments=false`、`OnlyLoadAppFromAsar=true`）；`--test-pipe`、`ELECTRON_RUN_AS_NODE=1`、`NODE_OPTIONS` 均被拦截；真实 Windows 桌面启动正式版 `TraceDesk.exe`（`probe_2b_prod_gui_lifecycle.ps1`）——可见窗口打开（`TraceDesk · 独立工程复核客户端 (P2.1-A)`）→ `WM_CLOSE` 销毁窗口并驻留托盘 → 第二实例单实例锁重唤窗口 → 优雅退出 0 残留进程，SQLite `integrity_check = ok`、`journal_mode = delete`、`schema_version = 2`、`project_evaluator_version = p2.1a-eval-v3`。
  - **真实 `e07dd03` 与同号修订正反冲突/非冲突对照（15/15 PASS）**：`e07dd03` 提取副本与精确 Git 分离头检出及 DOM 均准确识别 `P2.1-A 候选 #3 rev 2`（`38c0a4e`）、`P1` 已归档（`35ba83a`，代码 `8eb7e6b`），历史退回在 `stage.summary` 与 `gaps` 中一致归属为 `P2.1-A 候选 #1 (e78d4b1)`、`P2.1-A 候选 #2 (f746bc5)`、`P2.1-A 候选 #3 rev 1 (5f00b5f)`（零 `P1` 误标，保留 `rev 1`），`b4cc808` 仅属 P1 #2 长测（L45）；正向仅改 H1 `rev 2→1` 及反向 8 类正文/说明行/下一步/产物标题修订变体全部阻断（无 `rev 1 + 38c0a4e` 错拼，返回 `ambiguous` 与人工核对提示）；4 类非冲突对照（原文、H1 省略 rev、L67 省略 rev、历史提及旧 rev）均无误报。
  - **四版顺序对照与真实旧库升级（3/3 PASS）**：`f340507 → 35ba83a → 3630eff → e07dd03` 独立导入、顺序切换、刷新与冷重启全通过；真实冻结 **C2（`p2.1-a-test-build`）→ C3 rev 3**（`3630eff`）与真实冻结 **C3 rev 2（`p2.1-a-c3-test-build`）→ C3 rev 3**（`e07dd03`，含活跃/撤权/备份恢复 `reauthRequired` 三类工作区）均保留旧快照原文与旧判断、仅追加 1 条 `p2.1a-eval-v3` 纠偏快照（同 `fingerprint`）、连续刷新与冷重启不重复、撤权与待重授权工作区保持拦截不重评。
  - **对抗探针与既有全量回归（20/20 PASS + 65/65 PASS）**：关闭 `E6`（裸短语 `负责人裁决退回`/`负责人决定退回`/`负责人退回`）与 `E4`（分节 `### 候选 #2 历史退回` 置于 `### 候选 #3` 之上）、保留全部 7 项首轮修复及 TraceDesk 撤权 `VACUUM` 原始 SQLite 字节零残留；直接复跑仓库 5 套测试全部通过。
- **历史性能结果（仅属 P1 候选 #2 `b4cc808`，不归入 P1 候选 #3 或 P2.1-A 各候选）**：P1 候选 #2 曾在本机完成 30 分钟空闲长测（私有内存 145–153 MiB，平均 CPU 0.2%），P2.1-A 未执行长测。
- **当前未验项与透明披露的已知边界（不外推）**：
  1. 未对 P2.1-A 候选 #3 rev 1（已退回的临时产物）建立独立冻结二进制升库测试（已通过真实冻结 C2 `p2.1a-eval-v1` 与真实冻结 C3 rev 2 `p2.1a-eval-v2` 覆盖两条升库路径；rev 1 与 rev 2 共享同一评估器版本号 `p2.1a-eval-v2`，未声称另行实跑 rev 1 旧二进制）；
  2. 未在 P2.1-A 候选 #3 rev 3 上执行 30 分钟长测、系统休眠唤醒、物理断电、网络盘/UNC 共享、超长路径及私人项目实测；未人工点击原生 Windows 托盘菜单与文件夹选择系统弹窗；
  3. 独立复验探索探针记录的 5 条低危非阻断边界（均不导致静默放行，不影响任何真实 TraceDesk 交接）：`EXP-E6-4`（旧标题 `待负责人裁决` 搭配正文裸短语 `负责人裁决补验` 停留在 `awaiting_owner` 待核而非升格冲突）、`EXP-BYPASS-06`（标题与正文同时省略修订号时未交叉比对 L3 说明行与产物标题的 rev）、`EXP-BYPASS-07`（仅改动尾部 `## 文件身份` 标题修订号不触发阻断）、`EXP-BYPASS-12`（在活动 H2 下自创含其他阶段名的非常规 `###` 标题时无前缀子项会继承该子标题阶段）、`EXP-BYPASS-05B`（同候选两个活跃 `###` 修订小节并存时按演进最大序归档较低修订）；
  4. 本最终交接提交后，须由独立复验者使用冻结的 `p2.1-a-c3r3-test-build` 再实测一次本提交（核对当前对象、历史归属与同号修订），回执附于本轮验收报告。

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

1. **停在负责人裁决之前**：请项目负责人审阅本交接页与 P2.1-A 候选 #3 rev 3 验收报告，决定对 P2.1-A 候选 #3 rev 3（冻结代码 `39aa927` + 主线整合 `729712f` + 本次最终交接提交）**接受**、**补验**或**退回**，并另行明确是否授权快进合入 `main` 及推送远端。
2. 未经明确授权，不合入 `main`、不推送任何分支、不发布二进制 Release、不删工作树、不接入私人项目目录或启动 P2.1-B/C/D 与 P2.2。

<a id="本轮文件身份"></a>

## P2.1-A 候选 #3 rev 3 文件身份（精确校验，对应冻结代码 `39aa927` / 整合 `729712f`）

下表全部 42 份条目已核对完整 40 位 Git blob 对象（`client/` 全部 34 份文件与冻结代码 `39aa927` 及整合提交 `729712f` 逐字节一致，目录树 `040733cc282dec93687aea98828436f27ff467a2`；`AGENTS.md` 对应合并自 `main` `e5cabc7`；`docs/PROJECT_MEMORY.md` 对应本次最终交接提交；本文件本身不登记自引用哈希以免循环改动；构建与打包产物 `client/dist/`、`client/out/`、`node_modules/` 由 `.gitignore` 排除，不入库）。

| 材料 | Git blob |
| --- | --- |
| [忽略规则](../.gitignore) | `5ee4ad09aaf67501358b424b938c9ef7d92f035f` |
| [跨 Agent 接手与维护约定（整合自 `main` `e5cabc7`）](../AGENTS.md) | `90dbe5922681d567c3edb4cd22a81cc9a1cb5f2a` |
| [双语蓝图](../README.md) | `0a229cd48a56b7a2e615055e9e962d4114f9a930` |
| [项目愿景](PROJECT_VISION.md) | `bc96bf445b8600044ba991df74a19bb202aaf13f` |
| [产品蓝图](product-form.md) | `320556b0cb97047baa5e89888e89c13304815ea8` |
| [系统设计](design.md) | `25488b9de325c3341d3fbbb80071d4edd6dc6d0a` |
| [调研与实施](client-study.md) | `1b9b0e6286b5cefd28b0bac534085f5634980036` |
| [长期记忆](PROJECT_MEMORY.md) | `6905b074c407e05e5ff25622d81123d2ceee4822` |
| [依赖锁文件](../client/package-lock.json) | `adb917eb9759b9a0d6178a8ba442fd14527835d1` |
| [客户端清单](../client/package.json) | `cd2e88f4e55807c3ef37b74625b8b12468a218fe` |
| [P1 基准与 30 分钟长测脚本](../client/scripts/bench-p1.mjs) | `8dfeebe0c275b099b03cef749b166307be6be8d6` |
| [构建脚本](../client/scripts/build.mjs) | `7ff5aa48ccfa26827ebf3822c4925d43bd89eb02` |
| [离线打包与正式发布剥离脚本](../client/scripts/package.mjs) | `a5bcd465e961b45506997b1ba8b428bf0cb43b33` |
| [P1 确定性复核与差异](../client/src/core/domain.ts) | `f82aaba2e2fbf7b1dfabb76facd10e39a4f10c8d` |
| [P1 隔离合成样例](../client/src/core/fixture.ts) | `d57bc32a2070c353eb8c29746ae45e8a555c9876` |
| [P2.1-A 结构化 Markdown 解析器](../client/src/core/markdown.ts) | `74273ff6b819f39790eff6ca45c27e944d0c0616` |
| [P2.1-A 项目识别适配器与快照差异](../client/src/core/project-adapters.ts) | `e596615c80738102ac9e9639c4a3791fd977bb33` |
| [P2.1-A 只读范围预览与双读核对](../client/src/core/project-scope.ts) | `2003ace9db76d57f214f4b8ca200ba5fb430145a` |
| [监听、非锁根文件轮询与定时对账](../client/src/core/reconciler.ts) | `6a4642ec29df1567bbf96527b2d87774df2cd167` |
| [只读边界与加固 Git 核验](../client/src/core/scope.ts) | `35a771b7307c20b4ce89315ca55607c53c88c662` |
| [SQLite v2 持久化、版本化依据、撤权台账与恢复](../client/src/core/store.ts) | `d17a038054b18b00c47b4250ae79f4b2fe13c56b` |
| [共享领域与 P2.1-A 协议类型](../client/src/core/types.ts) | `6156ecb8c83426c12a5569107f432495e844b695` |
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
| [P2.1-A 期望规范与最小合成对照样本](../client/test/p2-expectations.mjs) | `112f79bf1dc8502467e7c32484312d8d327b622f` |
| [P2.1-A 离线打包端到端与正式包剥离测试](../client/test/packaged-p2.test.mjs) | `9cba089fbbb3ddc9d0f3f7db8a28355f8f3818be` |
| [P1 离线打包端到端回归测试](../client/test/packaged.test.mjs) | `82000c4aeb4b60827d105f614fbc890aee06adfd` |
| [P2.1-A 适配、安全、撤权与公开副本对照单测](../client/test/project-adapters.test.mjs) | `fdd18c60d719bc46a642446289a3b27dd6c0c58d` |
| [P1 持久化、撤权与恢复对照单测](../client/test/storage.test.mjs) | `4e65830d8fd6be3e2cad65ed72aad273c92de7ff` |
| [主/工作进程 TS 配置](../client/tsconfig.json) | `05868e189bf9d4204e8108be3ca0af59edd81b67` |
| [渲染器 TS 配置](../client/tsconfig.renderer.json) | `069c632ed41df16965743318ad61836a45af4d0b` |

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
