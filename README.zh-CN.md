[English](README.md) | [简体中文](README.zh-CN.md)

# Codex Taskboard

Codex Taskboard 是一个非官方、本地优先的 Codex 任务看板，由签名的 Tauri Companion、仅回环访问的 Node 服务、SQLite、公开 Codex Plugin 和薄 MCP 适配器组成。

它不会修改 Codex、注入 renderer、启动第二个 Codex profile，也不会复制 Codex Cookies、登录数据或私有数据库。Codex 运行状态观察是可选能力；即使 Adapter 不可用，任务、评论、附件和人工状态仍可完整使用。

> Codex Taskboard 是 Codex 的非官方 Companion，与 OpenAI 无隶属或背书关系。

## Beta 范围

`2.0.0-beta.1` 首先面向 macOS、本地单用户：

- 约 `720 × 760`、可缩放的悬浮面板，菜单栏入口、`⌥⌘B`，以及 Plugin 的 `board_open` 工具；
- 多项目与七个人工状态：待规划、待处理、进行中、受阻、待审、完成、取消；
- 任务详情、评论、附件、标签、关系、执行记录和 Agent 动态；
- 人工 Task 状态与 Codex Runtime 状态严格分离；
- 仅监听 loopback，每次启动生成 256-bit Bearer，运行时描述文件仅当前用户可读；
- 自带标准 Codex Plugin、领域级 MCP 工具，首版不启用 Hooks。

执行成功不会自动把任务设为完成。只有用户显式验收才能进入 `done`。

Cloud 同步、Jira、Workflow 画布、面板内 AI Chat，以及 Windows/Linux 正式包不在本次 Beta 范围。

## 安装

首个签名 Beta 和 Homebrew Tap 发布后，一行安装：

```bash
brew install --cask openx123/tap/codex-taskboard && taskboard setup
```

`taskboard setup` 会幂等安装 Git marketplace 与 Plugin 集成、启动 Companion、运行 `taskboard doctor`，并明确提示何时需要重启 Codex Desktop。

如果已经使用 Dashi，请在 setup 之前导入；Codex Taskboard 使用独立数据目录，目标已存在时会拒绝覆盖：

```bash
taskboard import-dashi --dry-run
taskboard import-dashi
taskboard setup
```

导入会创建并校验 SQLite 快照，只复制普通附件文件，并保持原 Dashi 数据不变。详见 [导入旧 Dashi 数据](docs/dashi-import.md)。

源码开发：

```bash
npm ci
npm run build
npm run app:dev
```

需要 Node.js 22.5+、Rust 1.88+、Xcode Command Line Tools；构建 universal App 还需两个 Apple Rust target。

## 架构

```text
Codex Desktop / CLI
        │ Plugin Skill + MCP stdio
        ▼
taskboard-mcp ── Bearer + loopback /v1 ── TaskboardCore
                                                ├── taskboard.sqlite
Tauri 悬浮窗 ── Bearer + loopback /v1 ─────────┤
                                                ├── runtime.sqlite
                                                └── 可选 codex app-server stdio
```

UI、CLI 和 MCP 共用 `/v1` 领域接口。SSE 只发送 `{ revision, scope }` 失效提示；首次连接和每次重连都会重新拉取 snapshot，SSE 不是唯一事实来源。

首个公开 Beta 默认关闭 App Server 自动观察，并把该 source 明确显示为 `unavailable`：跨进程状态源未通过硬可靠性门。Agent 动态使用 Skill/MCP 对明确 Task 上报的 claim、进度与终态。该降级只影响 Runtime 徽标，不影响任务 CRUD 和人工状态。仓库内 Adapter 仅保留为 fail-closed 合约测试，待后续兼容版本启用。

当前公开 Codex Plugin 格式可以打包 Skill、MCP、资源和生命周期 Hook，但没有 Desktop 原生侧栏/窗口贡献点。因此 Beta 使用正常的 Companion 悬浮窗，不模拟 Codex 左上角按钮。

## 本地数据与安全

签名 App 将业务数据与本机 Runtime 状态保存在 macOS 的 Codex Taskboard Application Support 目录。服务只绑定 loopback。CLI/MCP 使用 owner-only descriptor token；WebView 通过限定窗口和 origin 的 Tauri IPC 获取每次 Companion 启动独立的 token。Bearer 不进入 URL、浏览器存储或普通日志。

本 Beta 不上传任务内容、Prompt、绝对路径、Thread 映射、Token 或诊断信息。详见 [PRIVACY.md](PRIVACY.md)。

## CLI

```bash
taskboard setup
taskboard doctor
taskboard open
taskboard ctl project list
taskboard ctl project create --id my-project --name "My project" --idempotency-key project-my-project
taskboard ctl issue list --project my-project
taskboard ctl issue create --project my-project --title "实现下一阶段" --idempotency-key task-next-slice
taskboard ctl comment add TASK-1 --body "已完成本地验证" --idempotency-key comment-task-1-verified
taskboard ctl issue relation add TASK-1 --type blocks --issue TASK-2 --if-version 3
taskboard ctl attachment upload --task TASK-1 --file ./notes.md --idempotency-key attachment-task-1-notes
```

底层 `taskctl` 仍可供脚本使用。标准项目、任务、评论、关系和附件命令必须读取仅属主可读的 schema v2 runtime descriptor，调用带 Bearer 的 `/v1` 路由，并直接输出 API JSON DTO。创建型请求未指定时会自动生成幂等键；脚本重试同一逻辑操作时应复用稳定的 `--idempotency-key`。更新会发送显式提供或即时读取的乐观 `version`。

Cloud 命令在 Beta 中固定以 `CLOUD_NOT_AVAILABLE_IN_BETA` 拒绝；保留的上游 Cloudflare 源码无法从 Beta Companion 进入。本机路径映射、Thread/开发上下文选项和显式旧端点覆盖还没有等价 `/v1` CLI 契约。详见 [Plugin 安装与 CLI 兼容说明](docs/plugin-installation.md#taskctl-v1-and-legacy-compatibility)。

## 开发与验证

```bash
npm run typecheck
npm run build
npm test
npm run plugin:validate
cargo check --manifest-path src-tauri/Cargo.toml
```

构建本地 universal App：

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run app:build
```

公开 Release 由 GitHub Actions 构建，执行 Developer ID 签名、公证、staple 和 fork 独立更新链校验。签名门禁与 Homebrew 安装、卸载重装及数据保留验证未通过前，不会把构建结果宣称为正式发布；真实 N/N-1 升级仍是 Stable 发布门。

## 上游与许可

Codex Taskboard 基于 [Dashi Taskboard](https://github.com/chuspeeism/dashi-taskboard)。上游归属与 Apache-2.0 条款保留在 [LICENSE](LICENSE) 和 [NOTICE](NOTICE) 中；本 fork 按上游 tag 有选择地集成更新。

OpenAI、Codex 和 ChatGPT 是其权利人的商标。本项目使用独立名称、图标、bundle identifier、数据目录和更新通道。
