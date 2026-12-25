# TraceDesk 当前状态

2026-12-25 · [首页说明](../README.md) · [项目愿景](PROJECT_VISION.md) · [系统设计](design.md) · [长期记忆](PROJECT_MEMORY.md) · [开发约定](../AGENTS.md)

## 当前版本与进展（`v1.1.0`）

已完成全部 5 个阶段的深度精简、主力功能完备与日常工作流提效，TraceDesk 达到成熟可用的 `v1.1.0` 桌面工作台版本：

- **冗余清理**：移除了历史 `examples/`、`templates/`、早期调研文档、`test-control.ts` 与打包 E2E 脚手架、`synthetic_p1` 玩具模式、`TraceDesk`/`Genesis`/`ReplayDelta` 专属硬编码正则、`delivery-verify.ts` / `worktree-domain.ts` 交付仪式，以及 `revocations.json` 僵尸留存机制。
- **核心架构与安全护栏**：
  - 渲染层基于安全自定义协议 `app://tracedesk/` + 原生 ES Module + 共享 `.d.ts` 类型契约 + 原生 `<dialog>` 与浅/深色主题自适应，零外部运行时 npm 依赖。
  - SQLite 升级至 `schema_version = 4`（含 v1–v3 平滑迁移），精简为 `workspaces`、`project_snapshots`、`project_snapshot_blobs`、`collection_checks`、`tasks`、`decisions`、`verification_runs`、`app_settings` 核心表。
  - 完整保留 `sandbox: true`、严格 CSP、`@electron/fuses`、只读 Git 词法配置防注入（含 `--no-ext-diff --no-textconv`）、符号链接/硬链接拦截与单写入者 `utilityProcess`。
- **`v1.1.0` 完整日常工作台能力**：
  - **多项目总览 + 跨项目提醒 + `Ctrl+K` 全局检索 + 全局简报**：首页一屏聚合全部项目的未解反证、待重审决策、阻塞任务与采集异常并一键直达；`Ctrl+K` 跨项目检索所有实体与文档标题；一键导出跨项目总览 Markdown 简报。
  - **桌面深度集成**：点击系统通知直达对应项目的决策重审或差异页签；系统托盘右键菜单提供动态「快速切换项目」子菜单；支持 `Ctrl+0` 返回总览、`Ctrl+1–5` 切换项目标签页、窗口位置记忆与一致性 SQLite 备份恢复。
  - **通用 Markdown + 只读 Git 补丁预览与加速**：自动扫描多目录文档与真实标题；概览页支持脏文件与提交历史实时筛选、点击预览实时 `git diff HEAD` 或单提交彩色 Unified Patch；Markdown `- [ ]` 复选框自动去重标记「已转任务」并支持一键批量转入。
  - **逐行快照 Diff + 统一活动时间线与核对诊断**：任意两份历史快照或「快照 vs 当前磁盘副本」红绿行号对比（路径筛选、文件快跳与复制），并整合按时间倒序的快照、工程决策、验证反证与 `collection_checks` 读取异常诊断流。
  - **工程记忆闭环**：任务全周期与页签内筛选；工程决策支持内联编辑、关联文件变动自动标 `needs_revisit` 且点击路径直达差异；历史失败反证永久保留，支持一键「登记后续验证」自动带入原命令/决策并关联通过记录而不覆写原反证。

## 后续可选演进方向

- 视跨平台使用需要扩展 macOS / Linux 打包脚本。
- 结合长期真实多仓库日常使用反馈持续微调细节体验。

<a id="update"></a>

## 更新说明

每次重大功能或架构演进后更新本页概要；历史阶段归档与候选记录均可通过 `git log -- docs/CURRENT_HANDOFF.md` 追溯。
