# TraceDesk 长期记忆｜哪些工程取舍必须守住

[愿景](PROJECT_VISION.md) · [系统设计](design.md) · [当前状态](CURRENT_HANDOFF.md) · [开发约定](../AGENTS.md) · [迁移说明](#move) · [维护原则](#record)

本页保留已经过实测验证、会持续约束后续设计的架构取舍与安全反例。早期阶段（P0 / P1 / P2.1-A / P2.1-B）的完整历史文档与产物记录可通过 Git 历史追溯。

## 1. 核心产品判断：分开“发生了什么”、“影响了什么”与“为什么这样定”

1. **原件留在项目，判断留在工作台**：代码仓库保存真实源码与 Markdown 文档；TraceDesk 在本地 SQLite 保存版本化快照、任务、工程决策和验证反证。
2. **关联文件变化只标重审，不覆写原决定**：当一条工程决策绑定的文档或代码文件发生变化时，自动将其状态置为 `needs_revisit` 并列出变更路径，但原理由、放弃的替代方案与前提约束必须完整保留，由工程师审查后再确认或替代。
3. **后续通过不能抹掉历史反证**：同条件先失败后通过时，两条验证记录并排留存；可以标记后续通过作为关联参考，但绝不隐藏或覆盖原失败反证。

## 2. 必须长期坚守的 Windows 与只读安全反例

以下边界均在实测中复现过真实失效案例，任何重构都必须保留对应防护与单元测试（见 `client/test/core-security.test.mjs`、`client/test/store-memory.test.mjs`、`client/test/git-worktrees.test.mjs`）：

1. **只读 `git status` 可被恶意仓库配置触发命令执行**：仅禁 `core.hooksPath` 不够，必须用纯 Node 词法状态机全文件扫描 `config`/`config.worktree`（处理同行多节头 `[core] [include]`、点分子节 `[diff.evil]` 及含 `=` 的非法子节名 `[filter "x=y"]`），fail-closed 拒绝 `include`/`includeIf`，用 `-c` 和 `GIT_CONFIG_COUNT` 双重中和白名单驱动，并剥离宿主 `GIT_*` 变量。
2. **Windows `core.autocrlf` 误脏**：隔离全局/系统 Git 配置后，若仓库未显式设置 `autocrlf`，需透传宿主单一枚举值（`true`/`false`/`input`），避免干净检出被误判为脏。
3. **Windows 目录句柄锁死（`EPERM`）**：不要直接对项目根目录挂载 `fs.watch`，否则外部重命名/移动目录会报 `EPERM`。只监听安全子目录，根目录级文档改用非锁定的 `fs.watchFile`。
4. **文件系统边界须同时拦截符号链接/目录联接与硬链接**：`lstatSync().isSymbolicLink()` 挡不住 NTFS 硬链接，读取文件前必须同时校验 `st.nlink <= 1` 与逐段非符号链接。
5. **外部 SQLite 备份必须白名单校验 `sqlite_master`**：仅核对 SHA-256 与 `PRAGMA integrity_check` 拦不住外部备份夹带恶意 `TRIGGER`/`VIEW` 或虚拟表，恢复前必须单次流式暂存校验并确保失败回滚时先关闭数据库句柄。
6. **Worker 写操作停监听必须配 `try/finally`**：任何写路径临时停止监听后，必须在 `finally` 恢复存活工作区监听，避免单次校验报错导致后台监听永久失效。
7. **无 GPU 需求时关闭硬件加速**：纯 HTML/CSS 桌面界面在启动前调用 `app.disableHardwareAcceleration()` 可节省约 65–95 MiB 托盘空闲内存。

## 3. 2026-12-25 架构精简取舍

在 P1 / P2.1-A / P2.1-B 演进后，代码库积累了大量隔离测试桥、打包反复测脚手架、`synthetic_p1` 玩具模式以及项目专属硬编码正则，而真正面向日常使用的桌面功能（多项目首页、搜索、删除/重命名、逐行 Diff、提交历史、通用章节下拉映射、决策重审闭环、交接简报导出）反而偏薄。

因此确立长期方向：**保留全部安全与单写入者底层护栏，彻底移除项目专属解析与过度测试仪式，将研发重心聚焦于通用、高完成度的本地个人工程工作台**。

<a id="move"></a>

## 换机与数据迁移

- **代码与文档**：直接通过 Git 克隆仓库即可恢复。
- **本机工作台数据**：在「设置与备份」中创建一致性 SQLite 备份（`.sqlite` + `.manifest.json`），拷贝至新机器并通过「从外部文件恢复」导入即可恢复快照、任务、工程决策与反证记录。

<a id="record"></a>

## 维护原则

只有会影响下一次架构取舍或安全边界的经验才写入本页；日常阶段进度记入 [当前状态](CURRENT_HANDOFF.md)。
