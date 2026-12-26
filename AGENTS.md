# TraceDesk 开发与维护约定

TraceDesk 是一款基于 Electron + TypeScript + 内建 `node:sqlite` 的本地优先个人工程工作台。

## 技术栈与目录结构

- `client/src/shared/types.d.ts`：主进程、工作进程、预加载层与渲染层共享的纯类型契约。
- `client/src/core/`：通用 Markdown 解析、项目扫描、逐行 Diff、只读 Git/Worktree、SQLite 存储（schema v5，含统一迁移前检查与只读历史证据归档）、目录监听与交接简报生成。
- `client/src/worker/`：独立 `utilityProcess` 单写入者进程。
- `client/src/main/` & `client/src/preload/`：Electron 主进程（自定义 `app://tracedesk/` 协议、托盘、原生对话框、系统集成）与受限预加载桥。
- `client/src/renderer/`：零外部运行时依赖的原生 ES Module 桌面界面。
- `docs/`：[项目愿景](docs/PROJECT_VISION.md)、[系统架构](docs/design.md)、[长期记忆](docs/PROJECT_MEMORY.md) 与 [当前状态](docs/CURRENT_HANDOFF.md)。

## 常用验证命令

```powershell
npm --prefix client run typecheck
npm --prefix client run build
npm --prefix client test
npm --prefix client run package
npm --prefix client start
```

## 不可退让的安全与数据底线

1. **沙箱与离线隔离**：保持 `sandbox: true`、`contextIsolation: true`、`webSecurity: true`、严格 CSP、`app://tracedesk/` 自定义协议与 `@electron/fuses` 安全熔丝，禁止渲染层访问 Node 或外网。
2. **只读项目边界**：TraceDesk 绝不写入用户目标仓库；文件读取阻断路径穿越、符号链接/目录联接与硬链接；只读 Git 调用必须经过纯 Node 词法配置检查并剥离 `GIT_*` 环境变量。
3. **证据与决策诚实**：保留历史失败反证与原工程决策理由；关联文件变更触发「建议重审」但不覆盖原记录；移除项目仅清理本地 SQLite 记录，绝不触碰目标仓库磁盘。

## 提交与文档维护

- 改动功能或界面前确保 `typecheck` 与 `npm --prefix client test` 全通过。
- 变更文档时核对相对链接、锚点及 `git diff --check`。公开提交仅包含可分享代码与文档，不提交密钥、本机数据库或私人项目副本。
- 长期架构取舍记入 [长期记忆](docs/PROJECT_MEMORY.md#record)，当前阶段进展记入 [当前状态](docs/CURRENT_HANDOFF.md#update)。
