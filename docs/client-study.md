# 独立客户端调研与落地路线

2026-12-25（原调研 2026-12-19；P1 / P2.1-A 已限定验收归档，P2.1-B 开发中） · [产品蓝图](product-form.md) · [系统设计](design.md) · [实验回放](../examples/client/index.html) · [试验记录表](../templates/comparison.md)

**建议先交付能在用户退出 Agent 后独立工作的 Windows 托盘客户端。** 首个里程碑先验收一条最短路径。项目发布材料，客户端离线核对并发现变化，负责人从旧决定找到新反证，确认该恢复、重算还是重验。尚未证明常驻成本值得在任意项目推广。

## 一、从两个项目重新取样

### Genesis 的签署变化比一次 Git 差异更能说明问题

本轮复核公开 Git 文档。没有读取私人回执、演练 M3 本人操作或作出新的放行决定。

| 公开材料 | 可核实的情况 | 客户端应该怎样记录 |
| --- | --- | --- |
| [旧交接 c198164](https://github.com/bliss-fox/Genesis/blob/c198164c9a1ac49f388669d4a2a0f68f91886d0e/docs/CURRENT_HANDOFF.md) | M2.6 当时处于开发自验之后，产品和测试指向 `f903548`。 | 保留当时结论和引用。后续通过不倒填旧快照。 |
| [独立签署记录](https://github.com/bliss-fox/Genesis/blob/89fff2737fff169c8b4dbd5e3be4855c938daabe/docs/reviews/M2.6.md) | 修复后的产品和测试对应 `ae13384`，受测提交 `2cbd2aa`。项目记录了定向复验、沿用范围及实际加载产物。 | 旧交接与新签署之间有产品变化。另列修复项、复验范围和未受影响的旧依据，不能用最后一条文档提交代表全程。 |
| [新交接 89fff27](https://github.com/bliss-fox/Genesis/blob/89fff2737fff169c8b4dbd5e3be4855c938daabe/docs/CURRENT_HANDOFF.md)和[阶段放行表](https://github.com/bliss-fox/Genesis/blob/89fff2737fff169c8b4dbd5e3be4855c938daabe/docs/ARCHITECTURE.md#genesis-release) | 项目已签署 M2.6 的创作与保护。M3 的四项现场要求仍待验证。最后一次交接只更新阶段与签署材料。 | 更新阶段状态。引用原受测对象，新增文档不计新运行。M3 单列。只持有公开摘要时，本机不能声称复算了私人原件。 |

**首个真实适配场景**建议读项目批准的阶段表、签署记录和公开交接，允许项目选择单独的机器可读导出。为每个阶段展示「谁在什么范围签署」「签署针对哪个产物」「这个工作区今天能复核什么」。一份草案与权威记录冲突时两者都留，权威优先级由项目确认。M3 的本人操作和独立复算分别留项，禁止代做创作者步骤。不能仅从 Markdown 中搜到“通过”就改变放行状态。

### ReplayDelta 的第一条输入比最后一帧更有用

[当前公开交接 ca8d5f6](https://github.com/bliss-fox/ReplayDelta/blob/ca8d5f6bd324b22e748387eb1413e0cad1f8555b/docs/CURRENT_HANDOFF.md)仍以四组探针为基础，统一回放引擎待开发。[交叉实验输出](https://github.com/bliss-fox/ReplayDelta/blob/ca8d5f6bd324b22e748387eb1413e0cad1f8555b/experiments/cross-check/result.txt)使用相同输入文件。读取策略改变后，首条买单不同，首次成交对手不同，最终订单簿却同为空。

首个适配器先保存读取策略、实耗序列、首个不可比位置、第一处输出差异和结束标记。对照实验的变量若是读序，差异本身就是结果。若试图比较实现版本，读序本应固定，此时暂停归因。缺输入的末尾不能臆测成成功结束。先读现有报告，不等待统一引擎。

[执行器时序](../examples/timing.md)用到两者的设计思路，全部数据为合成。没有声称 Genesis 已对接 ReplayDelta。两项目资料说明了要区分的数据类型，无法单独证明独立客户端的成本收益。

## 二、技术决策与重审条件

| 问题 | 本轮选择及依据 | 代价和备选 |
| --- | --- | --- |
| 进程生命周期 | [Electron Tray](https://www.electronjs.org/docs/latest/api/tray) 加 [utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)。在一个用户身份内复用 TS 逻辑和已有页面，窗口销毁时继续采集。 | 需要测启动、内存、更新体积和运行时兼容。[Tauri 2 进程模型](https://v2.tauri.app/concept/process-model/)把系统能力放到 Rust 核心。若 Electron 持续超预算，用相同输入测 Tauri，不先养两套判定。若确需注销期间工作，再论证系统服务的身份与权限。 |
| 桌面隔离 | 按 [Electron 安全建议](https://www.electronjs.org/docs/latest/tutorial/security)隔离界面和系统接口，限定 IPC 来源、参数与权限。 | 工作进程分离可隔开崩溃与慢任务。相同系统身份仍可读到大量文件，需继续限制实际句柄与可用操作。 |
| 监听 | [Node fs.watch](https://nodejs.org/docs/latest-v24.x/api/fs.html#fswatchfilename-options-listener) 提供变化提示。[Windows 通知接口](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-readdirectorychangesw)在缓冲丢失时要求重新枚举。定时、重开和决定前核对负责恢复。 | 轮询会增加 I/O。实测漏报与扫描耗时后再决定是否需要专用平台采集器。网络盘与不稳定同步目录暂不承诺实时性。 |
| Git | 读取 [porcelain v2](https://git-scm.com/docs/git-status) 的机器输出及工作区内容，并按 [worktree](https://git-scm.com/docs/git-worktree) 分离各自 HEAD 与索引。 | Git 忽略的材料另列清单。Git 不可用时仅显示文件级事实。扫描不能自行执行项目 hooks、过滤器或脚本。 |
| 语义分析 | 优先读 [CMake File API](https://cmake.org/cmake/help/latest/manual/cmake-file-api.7.html) 已存在的目标描述和 [Clang 编译数据库](https://clang.llvm.org/docs/JSONCompilationDatabase.html)。用 [Tree-sitter](https://tree-sitter.github.io/tree-sitter/) 做增量语法定位。 | 语法树无法确定所有绑定。[clangd 的编译命令说明](https://clangd.llvm.org/design/compile-commands)表明头文件可能借用编译参数。涉及宏、生成代码或配置差异时降低置信，按需引入受控 Clang 索引。 |
| 持久化 | [SQLite 事务](https://www.sqlite.org/lang_transaction.html)适合单写入者。先用关系表保存版本、路径和争议。依赖反查用索引与有界遍历。 | 先把写入路径收窄。出现读写瓶颈后再测 [WAL](https://www.sqlite.org/wal.html)，含检查点、版本与恢复。首版没有图数据库和向量数据库依赖。 |
| 核心与分发 | [Node 24 的 TS 支持](https://nodejs.org/docs/latest-v24.x/api/typescript.html)让本机能直接跑可擦除类型的原型。原型使用 [node:sqlite](https://nodejs.org/docs/latest-v24.x/api/sqlite.html) 同步 API。 | 托盘发布前将 TS 类型检查并编译。数据库隔离在适配层。Node 可运行不代表特定 Electron 内置运行时具备同样能力，须在打包产物中验证版本、模块、事务和恢复。失败时先更换兼容驱动。 |

## 三、本轮跑通的范围

```sh
node examples/client/demo.mts
node examples/client/demo.mts --json
node --test examples/client/client.test.mts
```

本机 Node.js 24.20.0，SQLite 3.53.4。使用真实临时文件、操作系统目录通知和 SQLite，输入是自建的两个样例目录，单来源、单批次、单回路。演练退出后销毁临时副本。零模型调用、无 Git 扫描、没有安装 Electron。

| 证据位置 | 实测方法与观察 |
| --- | --- |
| [采集](../examples/client/monitor.mts)与[场景](../examples/client/demo.mts) | 只读三个指定文件。第一次换键收到文件通知，禁用通知后靠定时核对发现修复。监视对象与数据库连接关闭期间补入 r5，重开后恢复旧快照并发现冲突。 |
| [判断逻辑](../examples/client/domain.mts) | 按实际样例字节摘要、事件类型、物理时钟、输入、规则和命令核对。不同输入的提前生效保留单侧违规，不能并入同条件冲突。单侧检查独立于比较键。 |
| [回归实验](../examples/client/client.test.mts) | D1–D8 覆盖重复、等长同时间改写、比较键、标识异文、半写、截断、端点相同与独立进程复跑。D9–D11 来自额外复核，覆盖异输入违规、从未同屏的争议和旧规则退场。 |
| [九步记录](../examples/client/sample.js) | 9 个展示步骤，8 份复核快照。半写步骤只记录检查失败。切换回放不会产生新观察。若通知不可用，复跑时第二步也可能显示定时触发。 |

**不能外推的部分。** 实验的 `artifact.bin` 是模拟产物，`loaded` 和事件类型来自手写回执。程序没有测量真实进程加载、真实闭环或签署身份。测试用同进程重建监视器并重开数据库，未模拟断电。仅对小样本双读，无法保证跨文件原子性。交换两个目录的授权、竞态防护、损坏库恢复、全量 Git 与 C++ 关系提取均未验证。程序按固定规则检查比较键，未实现通用差异引擎。仅用于隔离样例。

## 四、工程交付顺序

| 阶段 | 可体验的交付 | 验收条件和停点 |
| --- | --- | --- |
| P0 · 已归档 | [脱离 Agent 的合成实验](../examples/client/index.html) | 三个指定文件足以区分缺件、回退、冲突和原件替换。真实数据接入前停止。 |
| P1 · 已验收归档（候选 #3 rev 2） | Windows 本地单用户离线桌面客户端（[client/](../client/package.json)）：托盘驻留、只读范围、暂停与持久化撤权、待复核列表、快照差异、备份校验与断权恢复。 | 已在 Windows 本地单用户、合成工程环境验收归档。已知限制（候选 #3 未重跑长测、原生交互、休眠唤醒、物理断电、长路径与灾难恢复边界）及历次退回修复证据见[当前交接](CURRENT_HANDOFF.md)。 |
| P2.1-A · 已限定接受归档（候选 #3 rev 3，`39aa927`） | 只读项目适配器：Genesis 阶段与签署引用、ReplayDelta 输入次序与报告判断、TraceDesk 交接分层识别、原文依据追溯与本机确认。 | 已用固定公开版本和合成对照完成只读识别验收。私人项目实测与非标准格式边界见[当前交接](CURRENT_HANDOFF.md)。 |
| P2.1-B · 开发与安全加固中 | 多工作树对照、任务/轮次冻结代码候选、正式包与测试包交付核对、SHA-256 文件反查与离线远端回执。 | 尚未完成阶段验收；须优先完成只读 Git、外部备份校验、单树撤权台账与工作树授权边界加固后再冻结候选并安排独立复验。 |
| P2 后续 · 跨项目联动（规划） | 首条人工确认的跨项目影响路径与跨仓库变更对照。 | 落地时继续分清签署版本、受测版本与本机可复核性，首条输入不同时暂停归因，缺材料不补造。 |
| P3 · 语义辅助 | 对一个 C++ 目标展示符号、构建配置、依据和反例。对未映射、纯展示、观测、行为四类改动给出不同动作。 | 双配置编译、宏、重命名和未解析符号保留未知。换人能从每条命中关系回到原始依据。对照手工维护成本后再扩展。 |
| P4 · 团队试用 | 同一份判断用于提案、持续跟踪与人工决定，按需导出给 T3 或 CI。 | 使用未见任务比较准确性和总工时。先找出有效环节，再评估插件、MCP 和多机同步。 |

**P1 拟定测试预算与实测归属说明。** 固定一台 Windows 机器记录 CPU、磁盘和冷暖缓存。两个本地工作树共 1 万个普通文件、100 份小清单。记录冷启动和一次完整核对时间、空闲 30 分钟平均 CPU 与私有内存、批量保存后的积压。以空闲平均 CPU 低于一个核心的 1%、托盘无窗口时进程组合计私有内存低于 200 MiB、正常通知到关键清单可见的 P95 小于 2 秒为试验目标，主动屏蔽通知后在下一轮关键清单扫描结束前恢复。若超预算，先排除重复扫描、整库读取和残留窗口，再比较桌面外壳。候选 #2（`b4cc808`）完成了上述 30 分钟空闲长测且在预算内；最终接受的候选 #3 rev 2（`8eb7e6b`）未重跑 30 分钟长测，候选 #2 性能数据不归入候选 #3（见[当前交接](CURRENT_HANDOFF.md)）。

**价值对照。** A 允许 T3、项目脚本、Skill、计划任务和交互报告。B 使用相同来源与规则，增加持续核对和历史争议记录。C 在 B 上加入跨项目客户端。每组都做关闭原对话后的换人实验。分别记录漏检、误作废、反证消失、正确提出最小补验的时间与维护成本。关键反证丢失、错误放行或越权优先修复。B 若追平 C，保留精简托盘与报告。A 若追平 B，复用既有采集端。详见[记录表](../templates/comparison.md)。
