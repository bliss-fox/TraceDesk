# TraceDesk 当前交接｜独立客户端与持续复核

2026-12-19 · 第 4 版 · [接手约定](../AGENTS.md) · [产品蓝图](../README.md) · [愿景](PROJECT_VISION.md) · [产品形态](product-form.md) · [系统设计](design.md) · [调研与实施](client-study.md) · [复核契约 v0.2](review-contract.md) · [换机](PROJECT_MEMORY.md#move)

## 决定与当前状态

负责人明确独立客户端方向，要求脱离 Agent 持续感知变化、理解工程语义并重审历史判断。保留提案审阅与独立追查两个时刻。第 3 版 Skill 首发方案已归档。建议 Windows 用户级托盘、Electron 主进程、TypeScript 工作进程与 SQLite 单写入者。技术选型待打包实测。原工具可继续负责开发和复验。

**P0 可复跑。** [九步回放](../examples/client/index.html)留存一次合成实验。程序在临时目录真实读取、监听、对账和持久化，重开后保留争议，完成后清理临时副本。网页只播放结果。没有安装托盘程序或系统服务。真实工作树、专业适配器、权限系统、C++ 索引、实际放行和性能测试尚未实现。演练使用明确给定的事件定义与一条人工关系。没有读取私人项目、调用模型做判断或代签。

## 依据与核对

- **仓库身份。** 进入本轮时 `main`、`origin/main`、远端 `main` 均为 `9819587f68f3774cc50cfee156c790fe58953026`。此前未提交工作存在，旧交接 25 份对象全部匹配。本轮延续当前工作区，未修改外部仓库。
- **公开材料。** Genesis 从先前核对的 `c198164` 变为 `89fff27`。产品与测试 `ae13384`，受测提交 `2cbd2aa`，项目记录 M2.6 独立通过、进入 M3，四项待现场核验。ReplayDelta `ca8d5f6` 仍有四组探针，统一引擎在设计中。[原件、范围和官方技术资料](client-study.md)均为公开资料复核，未运行其项目测试。第 3 版文档引用仅对应原版本。
- **本地实验。** Codex 以 Node.js 24.20.0、SQLite 3.53.4 运行下方命令。原取消 9 项、时序 6 项、双入口 5 项、客户端 11 项。另一位 Agent 独立复跑 D1–D8 并用内存变体发现异输入违规、分次出现的争议和旧规则缺件问题。写入者修复并增加 D9–D11。未完成独立产品验收。
- **回放检查。** Codex 使用 Ego 打开离线回放，查看桌面与 390 像素窄屏，切换 9 步，核验从第 06 步回看 r5 的链接。原[提案摘要](../examples/workbench/index.html)和[取消复核页](../examples/review/index.html)继续作为独立推演，不代表正式托盘界面。
- **未验边界。** 停机无留痕的中间变化无法由端点恢复。实验关闭并重开监视器和数据库连接，未测断电、系统服务、实际撤权、任意工程解析和长期占用。没有真实团队净收益数据。

```powershell
node examples/client/demo.mts
node --test examples/client/client.test.mts examples/timing.test.cjs examples/review/scenario.test.cjs examples/workbench/report.test.cjs
git diff --check
git status -sb --untracked-files=all
```

## 下一项操作与停点

按[实施计划](client-study.md)先做 P1 的打包运行时验证。固定 Electron 版本，在离线安装产物中验证隔离进程、SQLite 事务与重开。选定合成工作区，销毁窗口后加入反证，重开从待复核页追到原件。另测强杀工作进程、撤权、换分支、清单回退和待保存决定遭遇新证据。未能区分当前未知与历史依据、读到越权材料或错误沿用时，停止扩大接入并修复。真实材料、写入、执行与外发分别按当轮授权。跨项目效益按[试验表](../templates/comparison.md)独立对照。

## 本轮文件身份

下表为当前工作区内容，不能从上述基线单独恢复。用 `git hash-object -- <相对路径>` 复核。文件变化时先核差异和原结论的适用范围。

| 材料 | Git blob |
| --- | --- |
| [双语蓝图](../README.md) | `b458e77841ce1ddb9a36d3d4fb8150e47c1690c4` |
| [愿景](PROJECT_VISION.md) | `a8c977905f4542f24084455a9641c5472c5c97a8` |
| [价值研究](value-study.md) | `ed6c710b58d942622d76d09b7ab9390d0eee2c32` |
| [系统设计](design.md) | `adeb043ac047dd7416a5073d56acb13d66d3d9bc` |
| [复核契约](review-contract.md) | `67129411cfc656b85066566de219ad30b68b794f` |
| [长期记忆](PROJECT_MEMORY.md) | `50470448eb965ecac1b45c43a9aee31667a0c0e9` |
| [任务模板](../templates/handoff.md) | `5c75b5950ebc0ef15811814c1f93cbdbe02b6ea5` |
| [试验记录表](../templates/comparison.md) | `9509ee838e9c91bc65f973b5e887360bd324dcc6` |
| [时序推演](../examples/timing.md) | `9375298d016df22479e8eb61023511a29d390042` |
| [时序检查](../examples/timing.test.cjs) | `027600e139d3de89b3cc8999fa16b68788f235c0` |
| [合入推演](../examples/integration.md) | `783b849d7300b978b810d2a1850674c1c8bb9660` |
| [取消案例](../examples/cancel.md) | `ab7fe6db658430711483214dd9513f37dda1307e` |
| [离线页面](../examples/review/index.html) | `dce40d570ff262cc42ad963cef1d6e3e19ed41a1` |
| [取消示例判断](../examples/review/scenario.js) | `a85eaabb4066eba7517c78a29a2c911eb01c8b49` |
| [页面逻辑](../examples/review/screen.js) | `a089db50d6fe30e4f2a1179ec98d099d3b8f70a4` |
| [样式](../examples/review/review.css) | `fdc75538f9d53da018570bf161a59f33035983e4` |
| [取消示例检查](../examples/review/scenario.test.cjs) | `b86d0541859d29dc41428be2ca5f2ae5fecb9ec9` |
| [形态研究](product-form.md) | `86f0823ef2219762decded0062130bfca1f37fcb` |
| [双入口样例](../examples/workbench/index.html) | `e8872f013df7c06853066d30273218be317331c1` |
| [时序数据与检查逻辑](../examples/workbench/timing.js) | `34f7b9f39ae437bde401f1a13258124811ff8690` |
| [摘要与影响路径](../examples/workbench/report.js) | `35343655e2b52beb6e6f2fa213773b1867fd7c82` |
| [命令行预览](../examples/workbench/brief.cjs) | `a4987db2b91c7c7e6fe0f9b35a1595b6986d39eb` |
| [交付与复核视图](../examples/workbench/desk.js) | `1899b94bb62f6c9a8662e61ce7bdcb3eb074dd29` |
| [双入口样式](../examples/workbench/desk.css) | `a74acead98d08fd3253c9cad783c46060ec6d8ae` |
| [双入口检查](../examples/workbench/report.test.cjs) | `04406513fb17a37dd021d698f3e3e4ca74df8e35` |
| [独立客户端调研与实施](client-study.md) | `f7a57c59256108f1ac1b9240a1ba7aa6757d960a` |
| [第 3 版入口存档](entry-study.md) | `0655ceeaeb9a161d59a3d952e624baab70476366` |
| [无代理演练](../examples/client/demo.mts) | `8589f6a4c99efa67871363c5a7effdb4429fcaf4` |
| [隔离样例](../examples/client/fixture.mts) | `e2ef108b90a66d670e4d166ffbd498c92cec9fde` |
| [监听、对账与存储](../examples/client/monitor.mts) | `67b072b65913b0f2ba528f11437571bc010add40` |
| [单侧时序及争议判断](../examples/client/domain.mts) | `a0532dfc56ca234f128d0c7951798d3d6bc2d92f` |
| [客户端实验](../examples/client/client.test.mts) | `ea0d67c370ece0a6a2460378b6658d62c3db0cd5` |
| [九步回放](../examples/client/index.html) | `8b1767fadafb2a6c604020c81c2c2237629c55a2` |
| [一次实验记录](../examples/client/sample.js) | `ecf84301e1b83cf9483ed1b5e82560f91cfed35e` |
| [回放逻辑](../examples/client/screen.js) | `5360f7490ca80f404e2f47c521713bfbcb69ed72` |
| [回放样式](../examples/client/client.css) | `86a978e763a6a3f031c6cfa2047e6fe5d0b60222` |

<a id="update"></a>

## 如何更新本页

阶段变化、独立复验退回或通过、换机或移交未完工作时，替换上方快照并保留本节。旧记录通过 `git log -- docs/CURRENT_HANDOFF.md` 回查。写明日期、协议版本、实际产物或文档身份、执行者与方法、可公开的证据位置、缺项、当前决定、下一项操作及停点。区分人工阅读、合成推演和实际运行。私人任务留在获准的位置。

**给新 Agent 的接手指令**

> 请接手 TraceDesk。先读根目录 AGENTS.md，按顺序核对 Git、愿景、长期记忆、系统设计、模板、案例与当前交接。说明已有材料、合成示例和待实现能力的边界，指出下一项可独立复核的成果和停点。保护原始证据，只执行本轮授权工作，交接前维护相应记录。
