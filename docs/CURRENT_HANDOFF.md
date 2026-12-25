# TraceDesk 当前状态

2026-12-25 · [首页说明](../README.md) · [项目愿景](PROJECT_VISION.md) · [系统设计](design.md) · [长期记忆](PROJECT_MEMORY.md) · [开发约定](../AGENTS.md)

## 当前版本与进展（`v1.0.0`）

已完成全部 4 个阶段的深度精简与日常工程工作台完整度建设，TraceDesk 达到可日常主力使用的 `v1.0.0` 版本：

- **冗余清理**：移除了历史 `examples/`、`templates/`、早期调研文档、`test-control.ts` 与打包 E2E 脚手架、`synthetic_p1` 玩具模式、`TraceDesk`/`Genesis`/`ReplayDelta` 专属硬编码正则、`delivery-verify.ts` / `worktree-domain.ts` 交付仪式，以及 `revocations.json` 僵尸留存机制。
- **核心架构与安全护栏**：
  - 渲染层基于安全自定义协议 `app://tracedesk/` + 原生 ES Module + 共享 `.d.ts` 类型契约 + 原生 `<dialog>` 与浅/深色主题自适应，零外部运行时 npm 依赖。
  - SQLite 升级至 `schema_version = 4`（含 v1–v3 平滑迁移），精简为 `workspaces`、`project_snapshots`、`project_snapshot_blobs`、`collection_checks`、`tasks`、`decisions`、`verification_runs`、`app_settings` 核心表。
  - 完整保留 `sandbox: true`、严格 CSP、`@electron/fuses`、只读 Git 词法配置防注入（含 `--no-ext-diff --no-textconv`）、符号链接/硬链接拦截与单写入者 `utilityProcess`。
- **`v1.0.0` 桌面工作台完整能力**：
  - **多项目总览 + 跨项目待处理提醒 + `Ctrl+K` 全局检索**：首页一屏聚合全部项目的未解反证、待重审决策、阻塞任务与采集异常并一键直达；`Ctrl+K` 全局命令面板支持跨所有项目检索工作区、任务、工程决策、验证反证与文档标题并高亮定位。
  - **通用 Markdown + 只读 Git 补丁预览**：自动扫描多目录文档与真实标题；点击概览页任意脏文件可预览实时 `git diff HEAD`（含未跟踪文件有界预览、干净文件识别与二进制保护），点击任意提交可查看提交详情、文件快跳芯片与彩色 Unified Patch 并一键复制。
  - **逐行快照 Diff 与文件导航**：任意两个历史快照或「快照 vs 当前磁盘副本」红绿行号对比，附带路径过滤、文件跳转芯片与一键复制差异。
  - **工程记忆闭环与直达差异**：任务全周期（含文档 `- [ ]` 一键转入）与页签内检索筛选；工程决策支持内联编辑、关联文件变动自动标 `needs_revisit` 且点击关联文件芯片直达最新差异；历史失败反证与后续通过并排保留。
  - **一键交接简报与桌面集成**：即时预览、复制到剪贴板、导出 `.md` 文件、资源管理器定位、窗口位置记忆、系统通知与一致性 SQLite 备份恢复。

## 后续可选演进方向

- 结合真实多仓库日常使用反馈持续打磨交互细节。
- 视跨平台需要扩展 macOS / Linux 打包脚本。

<a id="update"></a>

## 更新说明

每次重大功能或架构演进后更新本页概要；历史阶段归档与候选记录均可通过 `git log -- docs/CURRENT_HANDOFF.md` 追溯。
