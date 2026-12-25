# TraceDesk

**当 AI 能够替我完成越来越多的工作时，我怎样才能确保自己也在变得越来越强大？**<br>
*As AI takes on more of my work, how can I tell whether I’m growing as an engineer?*

TraceDesk 是一款本地优先、零外部运行时依赖的个人工程工作台（Electron + TypeScript + `node:sqlite`）。关掉对话、换掉模型后，依然能一目了然地掌握多个本地 Git 项目的状态与变更，解释当初为什么这样设计，在关联代码或文档变动时收到决策重审提醒，并排保留历史失败反证与后续验证，并一键导出结构化交接简报。

TraceDesk is a local-first, zero-runtime-dependency personal engineering workbench built with Electron, TypeScript, and Node's built-in `node:sqlite`. Even after closing chat sessions or switching AI models, you can track local Git repositories and Markdown docs, inspect line-by-line snapshot diffs, revisit engineering decisions when linked files change, keep failed counterexamples alongside passing runs, and export clean Markdown handoff briefs.

> **最终，我希望自己能够创造出那些让别人也成为创造者的工具。**<br>
> **Ultimately, I want to make tools that help other people become creators too.**<br>
> [共同愿景 / Shared vision](docs/PROJECT_VISION.md#shared-vision)

[愿景 / Vision](docs/PROJECT_VISION.md) · [系统设计 / Architecture](docs/design.md) · [长期记忆 / Memory](docs/PROJECT_MEMORY.md) · [当前状态 / Status](docs/CURRENT_HANDOFF.md) · [开发约定 / Guide](AGENTS.md)

## 核心能力 · Key Capabilities

| 模块 / Feature | 说明 | What it does |
| --- | --- | --- |
| **多项目总览与待处理提醒** | 一屏汇总全部已接入项目、分支/HEAD、脏文件数、活跃任务、待重审决策与未解反证；聚合跨项目待处理提醒流，支持 `Ctrl+K` 跨项目全局检索直达、置顶、重命名与安全移出。 | Dashboard across all local repos with a cross-project attention feed, `Ctrl+K` global search command palette, pin, rename, and safe removal (never touches repo files). |
| **通用 Markdown + Git 工作树与补丁预览** | 自动扫描根目录、`docs/`、`adr/`、`plans/`、`design/` 下的文档并提取真实标题下拉列表；支持点击脏文件预览实时 `git diff`（含未跟踪预览与二进制识别）、点击任意提交查看改动补丁，以及关联 Worktrees 领先/落后状态。 | Auto-discovers Markdown docs with real heading dropdowns, inspects live dirty-file diffs and commit patches read-only (`--no-ext-diff --no-textconv`), and tracks linked worktrees. |
| **逐行快照 Diff 与文件导航** | 基于本地 SQLite 版本化快照正文，支持任意两个历史快照或「快照 vs 当前磁盘副本」的逐行红绿差异对比，附带路径筛选、文件快跳芯片与一键复制差异。 | Line-by-line unified diffs between any two snapshots or against the live working tree, with path filtering, file jump chips, and one-click diff copy. |
| **工程记忆与失败反证** | 记录任务全周期、工程决策（支持内联编辑与理由/放弃方案/约束完整留存）与验证运行；关联文件修改自动高亮「建议重审」且支持一键直达文件差异；历史失败反证永久保留，支持页签内检索与状态筛选。 | Tracks tasks, editable engineering decisions (auto-flagged `needs_revisit` with direct jump to changed-file diffs), and verification runs preserving failed counterexamples with instant in-tab filtering. |
| **一键交接简报与桌面集成** | 自动汇总仓库状态、变更、任务、决策与反证，一键复制到剪贴板或导出 `.md`；支持资源管理器定位、窗口位置记忆、系统通知与 SQLite 一致性备份恢复。 | Generates copy/export-ready Markdown handoff briefs plus Explorer reveal, persisted window bounds, desktop notifications, and verified SQLite backup/restore. |

## 本地运行与打包 · Quick Start

环境要求：Node.js 24+ 与 Git（仅本地只读元数据，可选）。

Requirements: Node.js 24+ and Git (optional, read-only local metadata only).

```powershell
npm --prefix client install
npm --prefix client run typecheck
npm --prefix client test
npm --prefix client start
npm --prefix client run package
```

- `npm --prefix client test`：构建并运行全部 4 组核心单测（安全边界、通用解析与 Diff、SQLite 迁移/记忆/备份、Git Worktrees）。
- `npm --prefix client run package`：生成带应用图标与 `@electron/fuses` 安全熔丝的 `client/out/TraceDesk-win32-x64` 目录及便携 `.zip`。

## 架构与安全底线 · Architecture & Safety

- **单写入者架构**：Electron 主进程承载托盘与沙箱窗口，独立 `utilityProcess` 独占写入本地 SQLite（`node:sqlite`，schema v4）。
- **离线沙箱渲染**：渲染层通过自定义 `app://tracedesk/` 协议加载原生 ES Module，启用 `sandbox: true`、`contextIsolation: true`、`webSecurity: true` 与严格 CSP，阻断所有外网请求。
- **只读目标仓库**：绝不写入目标项目目录；纯 Node 校验符号链接/目录联接/硬链接与 Git 配置词法安全，阻断恶意 `filter`/`include` 注入。详见 [系统设计](docs/design.md)。
