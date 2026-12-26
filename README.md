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
| **多项目总览与待处理提醒** | 一屏汇总全部已接入项目、分支/HEAD、脏文件数、活跃任务、待重审决策与未解反证；聚合跨项目待处理提醒流，提供状态快筛（待关注/有脏变更/已置顶）、`Ctrl+K` 跨项目全局检索直达与一键导出跨项目总览简报。 | Dashboard across all local repos with status filter pills, a cross-project attention feed, `Ctrl+K` global search command palette, and global multi-repo digest export. |
| **通用 Markdown + Git 工作树与补丁预览** | 自动扫描根目录、嵌套 `docs/**`、`adr/`、`plans/`、`design/` 并支持手动添加任意安全相对路径；支持脏文件与提交历史实时筛选、只读 `git diff` / 提交补丁预览、原文依据行内查找及清单去重批量转任务。 | Auto-discovers Markdown docs including nested `docs/**` plus custom relative paths, filters & inspects live dirty-file diffs & commit patches read-only (`--no-ext-diff --no-textconv`), searches evidence lines, and batch-imports checklists. |
| **逐行快照 Diff、活动时间线与存储维护** | 支持任意两份历史快照或「快照 vs 当前磁盘副本」逐行红绿差异对比（路径筛选、文件快跳芯片与一键复制），整合活动时间线与核对诊断，并支持安全精简旧快照（保护待重审引用）。 | Line-by-line unified diffs between snapshots or live disk, unified activity timeline & check-error diagnostics, and safe snapshot pruning that protects revisit-linked snapshots. |
| **工程记忆与失败反证** | 记录任务全周期、可内联编辑且保留原基线的工程决策（关联文件变更自动标「建议重审」、精准定位触发快照差异、重新确认须具可读证据并留存理由）与验证运行；历史失败反证与旧版只读归档分列展示，原始 `verdict` 不可改写，删除通过记录时同事务自动解除失效关联。 | Tracks tasks, baseline-preserving editable decisions (auto-flagged `needs_revisit`, direct triggering-snapshot review diff, readable-evidence reconfirmation with saved reasons), and verification runs alongside a separate read-only legacy archive with transactional follow-up link cleanup. |
| **一键交接简报与桌面深度集成** | 支持单项目交接简报（含关联 Worktrees）与跨项目全局简报预览/复制/导出 `.md`；支持通知直达目标页签、系统托盘快速切换、快捷键速查（`Ctrl+0` / `Ctrl+1–5`）、备份目录打开与受管备份清理/恢复。 | Generates single-repo (with linked worktrees) and cross-repo Markdown handoff briefs plus deep-linked notifications, tray quick-switch, shortcut reference, backup folder open, and verified SQLite backup management. |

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

- `npm --prefix client test`：构建并运行全部 5 组核心与渲染护栏单测（安全边界、通用解析与 Diff、SQLite 迁移/归档/记忆/备份、Git Worktrees、渲染异步隔离护栏）。
- `npm --prefix client run package`：生成带应用图标与 `@electron/fuses` 安全熔丝的 `client/out/TraceDesk-win32-x64` 目录及便携 `.zip`（可配合 `npm --prefix client run smoke:packaged` 校验压缩包清单并执行隔离桌面端冒烟测试）。

## 架构与安全底线 · Architecture & Safety

- **单写入者架构**：Electron 主进程承载托盘与沙箱窗口，独立 `utilityProcess` 独占写入本地 SQLite（`node:sqlite`，schema v5，含升级前一致性备份与只读历史归档）。
- **离线沙箱渲染**：渲染层通过自定义 `app://tracedesk/` 协议加载原生 ES Module，启用 `sandbox: true`、`contextIsolation: true`、`webSecurity: true` 与严格 CSP，阻断所有外网请求。
- **只读目标仓库**：绝不写入目标项目目录；纯 Node 校验符号链接/目录联接/硬链接与 Git 配置词法安全，阻断恶意 `filter`/`include` 注入。详见 [系统设计](docs/design.md)。
