# TraceDesk 系统架构设计

[项目愿景](PROJECT_VISION.md) · [首页说明](../README.md) · [长期记忆](PROJECT_MEMORY.md) · [当前状态](CURRENT_HANDOFF.md) · [开发约定](../AGENTS.md)

TraceDesk 是一款面向本地代码仓库的个人工程工作台，零外部运行时 npm 依赖，由 Electron 45、TypeScript 与 Node 24 内建 `node:sqlite` 构成。

## 1. 进程边界与安全基线

```mermaid
flowchart TB
    M["Electron 主进程<br/>托盘 / 窗口记忆 / 通知 / 原生对话框 / app:// 协议"] <-->|严格校验 IPC| R["沙箱渲染进程<br/>原生 ES Module (HTML/CSS/TS)"]
    M -->|单通道 RPC| W["utilityProcess 独立工作进程<br/>单写入者"]
    subgraph W["单写入者核心"]
        S["目录监听 & 定时核对"] --> P["只读文档扫描 + Git 探查"]
        P --> A["通用 Markdown 分析 / 逐行 Diff"]
        A --> D[("本地 SQLite (v5)")]
        D --> H["决策重审触发 & 交接简报"]
    end
```

- **渲染隔离**：通过自定义特权协议 `app://tracedesk/` 加载 `dist/renderer/` 内的原生 ES Module，保持 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true` 与严格 CSP（`connect-src 'none'`），阻断所有外网与 `file://` 请求；主进程启动前调用 `app.disableHardwareAcceleration()` 控制托盘常驻内存。
- **单写入者工作进程**：全部文件采集、Git 探查与 SQLite 读写集中在独立 `utilityProcess`，配合单实例锁避免并发写库；崩溃时自动退避重启，数据库初始化异常时进入降级态以便从备份恢复。
- **只读目标仓库防护**：
  - `scope.ts` 校验所有相对路径，拒绝 `..` 穿越、绝对路径、符号链接、NTFS 目录联接、硬链接（`nlink > 1`）与超限文件。
  - Git 调用前使用纯 Node 词法状态机预扫仓库 `config` / `config.worktree`，拦截 `[include]`/`[includeIf]` 与非法子节名，以 `-c` 与 `GIT_CONFIG_COUNT` 双重中和 `filter.*`/`diff.*`/`merge.*`/`pager.*`，并剥离宿主 `GIT_*` 环境变量。
- **打包加固**：`npm --prefix client run package` 生成带应用图标的 `TraceDesk-win32-x64` 与便携 `.zip`，通过 `@electron/fuses` 关闭 `RunAsNode`、`NODE_OPTIONS` 与 CLI 调试参数，强制 `OnlyLoadAppFromAsar`。

## 2. 通用项目与 Git 工作树引擎

- **文档自动发现与标题提取**（`project-scope.ts`、`markdown.ts`）：自动扫描根目录、`docs/` 及其一级安全子目录、`adr/`、`plans/`、`design/`、`.github/` 下的 Markdown 文件，并允许在范围页手动添加仓库内任意合法相对路径；提取真实 `H1–H3` 标题列表供下拉映射，并解析 `- [ ]` / `- [x]` 复选框任务。
- **原子双读与半写防护**：读取前后双检指纹与 Git 状态，拒绝含 NUL 字节或未闭合代码块的半写文件，保留上一份完整快照。
- **逐行快照 Diff**（`text-diff.ts`、`project-analyzer.ts`）：基于 `project_snapshot_blobs` 实现纯 TypeScript 有界 LCS 统一逐行差异算法，支持任意两个历史快照对比或「最新快照 vs 当前磁盘工作副本」实时对比；在两条对比路径中严格传递范围与读取状态，仅在授权范围内确认缺失时计为删除，将移出范围、不可读（如超限/二进制）与历史状态不明分列标注，绝不探测已排除路径。
- **只读 Git 与 Worktrees**（`scope.ts`、`worktree-git.ts`）：单次 `git status --porcelain=v2 -z --branch --untracked-files=all` 提取分支、HEAD、上游同步与具体脏文件清单；结合纯 Node `packed-refs` 与 `commonDir` 探查全部 linked worktrees、相对主线领先/落后提交数、未检出分支与有界提交历史；通过 `--no-ext-diff --no-textconv` 安全读取单提交 Unified Patch 与工作副本实时文件差异（未跟踪文件经 `readBoundedFileInScope` 有界预览并识别二进制 NUL 字节，干净已跟踪文件显式标为无改动）。
- **跨项目全局检索、提醒聚合与简报导出**（`store.ts`、`handoff-export.ts`、`inspect-modals.ts`）：按多词 AND 语义跨全部项目检索工作区、工程决策、验证反证、历史归档证据、任务，以及最新快照文档的**路径、标题、章节名与摘要**（`Ctrl+K` 一键直达对应项目页签或原文行号；全文正文索引单独立项并受历史留存权限与移出清理约束）；在总览首页聚合跨项目待处理提醒流，并支持一键生成单项目（含关联 Worktrees 与独立历史归档段落）与跨项目全局 Markdown 简报；系统通知与托盘右键菜单均支持直达目标项目与对应页签。

## 3. SQLite Schema v5、统一迁移前检查与工程记忆闭环

核心数据表（`migration.ts` 与 `store.ts` 为正常启动、应用内恢复和启动失败冷恢复提供统一迁移前检查、升级前一致性备份校验与暂存副本转换，对 v1–v3、v4、v5 分别路由并在写入前拒绝更高未知版本）：

| 表名 | 职责 |
| --- | --- |
| `workspaces` | 已接入项目、置顶、暂停、独立轮询策略、跟踪范围与章节映射。移除项目级联删除本地记录并 `VACUUM`，绝不触碰目标仓库。 |
| `project_snapshots` / `project_snapshot_blobs` | 历史分析快照与版本化原文正文（支持摘要核验后的历史依据回看与逐行 Diff）。 |
| `collection_checks` | 核对历史与可读性状态。 |
| `tasks` | 项目任务全周期（`open` / `in_progress` / `blocked` / `done` / `archived`），支持绑定分支/提交或从文档 `- [ ]` 一键转入。 |
| `decisions` / `decision_acknowledgements` | 工程决策（理由、放弃方案、约束、关联文件路径、基线摘要与基线快照映射、触发重审快照与确认理由审计）。普通编辑保留既有关联文件基线；仅在明确重新确认且关联证据全部可读时更新基线并解除重审；常规快照精简自动保护有效基线与待重审对比两端快照。 |
| `verification_runs` / `run_link_repairs` | 验证运行与失败反证（`pass` / `fail` / `partial`）。后续关联统一要求同一工作区内不同且真实存在的 `pass` 记录，删除通过记录时同事务解除入向关联，存量悬空引用记入修复审计而不改写原结论。 |
| `legacy_candidates_archive` / `legacy_runs_archive` | 从 v1–v3 迁移或受控补录保留的只读历史候选与运行档案（完整保留 `fail`/`blocked`/`unverified`/`pass`、修订、来源、批次、加载摘要与冲突，与本轮未解反证分列展示，随移出项目级联清理）。 |
| `app_settings` / `meta` | 窗口位置/尺寸记忆、主题与轮询偏好、备份与迁移前副本元数据。 |

备份采用 `VACUUM INTO` 生成事务一致快照并在清单中记录源库**实际** `schemaVersion`，恢复前流式校验 SHA-256、`PRAGMA integrity_check` 与 `sqlite_master` 白名单（含归档与审计表，禁止 `trigger`/`view`/虚拟表与未知表），失败时自动回滚。
