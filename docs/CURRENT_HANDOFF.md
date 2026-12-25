# TraceDesk 当前状态

2026-12-25 · [首页说明](../README.md) · [项目愿景](PROJECT_VISION.md) · [系统设计](design.md) · [长期记忆](PROJECT_MEMORY.md) · [开发约定](../AGENTS.md)

## 当前版本与进展（`v1.2.0`）

已完成全部 6 个阶段的深度精简、主力功能完备与长期维护闭环，TraceDesk 达到完整可用的 `v1.2.0` 桌面工程工作台版本：

- **冗余清理**：移除了历史 `examples/`、`templates/`、早期调研文档、`test-control.ts` 与打包 E2E 脚手架、`synthetic_p1` 玩具模式、`TraceDesk`/`Genesis`/`ReplayDelta` 专属硬编码正则、`delivery-verify.ts` / `worktree-domain.ts` 交付仪式，以及 `revocations.json` 僵尸留存机制。
- **核心架构与安全护栏**：
  - 渲染层基于安全自定义协议 `app://tracedesk/` + 原生 ES Module + 共享 `.d.ts` 类型契约 + 原生 `<dialog>` 与浅/深色主题自适应，零外部运行时 npm 依赖。
  - SQLite 升级至 `schema_version = 4`（含 v1–v3 平滑迁移），精简为 `workspaces`、`project_snapshots`、`project_snapshot_blobs`、`collection_checks`、`tasks`、`decisions`、`verification_runs`、`app_settings` 核心表。
  - 完整保留 `sandbox: true`、严格 CSP、`@electron/fuses`、只读 Git 词法配置防注入（含 `--no-ext-diff --no-textconv`）、符号链接/硬链接拦截与单写入者 `utilityProcess`。
- **`v1.2.0` 完整日常工作台能力**：
  - **多项目总览 + 状态快筛 + 跨项目提醒 + `Ctrl+K` 全局检索 + 全局简报**：首页支持全部/待关注/有脏变更/已置顶快筛、聚合全部项目待处理提醒流一键直达、`Ctrl+K` 跨项目全文检索，以及一键导出跨项目总览简报。
  - **桌面深度集成与备份管理**：系统通知直达目标页签、托盘右键快速切换项目、`Ctrl+0` / `Ctrl+1–5` 快捷键及设置页快捷键速查、一键打开备份目录便于换机迁移，以及受管备份清理与一致性恢复。
  - **通用 Markdown + Monorepo 路径 + 只读 Git 补丁预览**：自动扫描嵌套 `docs/**` 并支持在范围页手动添加自定义相对路径；原文依据弹窗支持行内查找与上下跳转；概览页支持脏文件与提交历史实时筛选、实时 `git diff HEAD` / 提交补丁预览与清单去重批量转任务。
  - **逐行快照 Diff + 活动时间线 + 存储精简**：任意快照或实时工作副本红绿行号对比、统一活动时间线与核对异常诊断，并支持按需精简旧快照（自动保护最近快照与待重审决策引用快照）。
  - **工程记忆与反证诚实闭环**：任务与决策均支持内联编辑与页签内筛选；验证记录支持补充编辑命令/结论/日志同时锁定原始 `verdict` 不可改写，历史失败反证支持一键「登记后续验证」自动关联通过记录。

## 后续可选演进方向

- 视跨平台使用需要扩展 macOS / Linux 打包脚本。
- 结合长期真实多仓库日常使用反馈持续微调细节体验。

<a id="update"></a>

## 更新说明

每次重大功能或架构演进后更新本页概要；历史阶段归档与候选记录均可通过 `git log -- docs/CURRENT_HANDOFF.md` 追溯。
