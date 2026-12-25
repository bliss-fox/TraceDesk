# TraceDesk 当前状态

2026-12-25 · [首页说明](../README.md) · [项目愿景](PROJECT_VISION.md) · [系统设计](design.md) · [长期记忆](PROJECT_MEMORY.md) · [开发约定](../AGENTS.md)

## 当前版本与进展（`1.0.0-dev`）

已完成深度精简与整体功能完成度重构，TraceDesk 已从阶段性验证原型收敛为可日常使用的通用本地个人工程工作台：

- **冗余清理**：移除了历史 `examples/`、`templates/`、早期调研文档、`test-control.ts` 与打包 E2E 脚手架、`synthetic_p1` 玩具模式、`TraceDesk`/`Genesis`/`ReplayDelta` 专属硬编码正则、`delivery-verify.ts` / `worktree-domain.ts` 交付仪式，以及 `revocations.json` 僵尸留存机制。
- **核心架构升级**：
  - 渲染层迁移至安全自定义协议 `app://tracedesk/` + 原生 ES Module + 共享 `.d.ts` 类型契约 + 原生 `<dialog>` 与浅/深色主题自适应。
  - SQLite 升级至 `schema_version = 4`（含 v1–v3 平滑迁移），精简为 `workspaces`、`project_snapshots`、`project_snapshot_blobs`、`collection_checks`、`tasks`、`decisions`、`verification_runs`、`app_settings` 核心表。
  - 完整保留 `sandbox: true`、严格 CSP、`@electron/fuses`、只读 Git 词法配置防注入、符号链接/硬链接拦截与单写入者 `utilityProcess`。
- **补齐的桌面工作台能力**：
  - **多项目总览 Dashboard** + 侧边栏实时搜索（`Ctrl+K`）+ 置顶/重命名/移出项目 + 窗口尺寸与位置记忆 + 系统通知。
  - **通用 Markdown + Git Worktree 引擎**：扩展扫描目录并真实提取标题下拉列表；展示具体脏文件清单、关联工作树领先/落后状态与有界提交历史。
  - **真实逐行快照 Diff**：任意两个历史快照或「快照 vs 当前磁盘副本」红绿行号对比。
  - **工程记忆闭环**：任务全周期（含文档 `- [ ]` 一键转入）、工程决策关联文件变更自动标 `needs_revisit`、验证运行与失败反证并排保留。
  - **一键交接简报**：即时预览、复制到剪贴板、导出 `.md` 文件与在资源管理器中定位文件/目录。

## 后续可继续打磨的方向

- 结合真实多仓库日常使用反馈，持续优化大仓库下的 Diff 导航与任务/决策检索体验。
- 视跨平台需要扩展 macOS / Linux 打包脚本。

<a id="update"></a>

## 更新说明

每次重大功能或架构演进后更新本页概要；历史阶段归档与候选记录均可通过 `git log -- docs/CURRENT_HANDOFF.md` 追溯。
