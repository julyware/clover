# Clover

基于 ACP 协议的 AI 开发方案，同时提供浏览器 Web 应用、命令行客户端与桌面应用三种形态，共用同一个本地服务。

[English](README.md)

## 界面截图

| | |
|:---:|:---:|
| <img src="docs/screenshots/welcome.png" alt="Clover welcome screen with one-click starters" width="100%"><br><sub>欢迎页与一键起点</sub> | <img src="docs/screenshots/external-agents.png" alt="Agent and model picker for external agents" width="100%"><br><sub>多 Agent 与模型选择：OpenCode、Claude Code、Codex CLI、Gemini CLI、Qwen Code、Augment Code</sub> |
| <img src="docs/screenshots/AI-driven-theme-generate.png" alt="AI-driven theme generation with live preview" width="100%"><br><sub>AI 驱动主题生成与实时预览</sub> | <img src="docs/screenshots/agent-first-main.png" alt="ACP chat with visible tool calls" width="100%"><br><sub>ACP 对话与可见的工具调用</sub> |
| <img src="docs/screenshots/content-first-sessions.png" alt="Editor, file tree and project sessions side by side" width="100%"><br><sub>编辑器、文件树与项目会话并排</sub> | <img src="docs/screenshots/multi-agent-collaboration.png" alt="Multi-agent collaboration with pipeline, parallel and voluntary-claim orchestration" width="100%"><br><sub>多 Agent 协作 —— 流水线 / 并行 / 自愿认领编排</sub> |

## 功能特性

- **自带 Agent**：支持 OpenCode、Claude Code、Codex CLI、Gemini CLI、Qwen Code、Augment Code，以及任何兼容 ACP 的 Agent。
- **以 Agent 为中心的对话**，工具调用可见；编辑器、文件树与项目会话并排展示。
- **多 Agent 协作**：流水线 / 并行 / 自愿认领编排。
- **AI 驱动主题生成**，实时预览。
- 可在浏览器中使用、在终端里运行，也可作为桌面应用使用；三者共用同一个本地服务，代码留在自己的机器上。

## 安装

### 命令行（CLI）

```bash
npm i -g @julyware/clover-cli
```

安装时会自动获取当前平台对应的原生二进制。支持平台：Windows x64、macOS（Intel 与 Apple Silicon）、Linux x64 与 arm64（glibc）。

### 桌面应用

安装包发布在项目的 GitHub Releases 页面，按平台下载后直接运行：

| 平台 | 安装包 |
|---|---|
| Windows x64 | `.msi` / NSIS `-setup.exe` |
| macOS（Intel / Apple Silicon） | `.dmg` |
| Linux x64 | `.AppImage` / `.deb` / `.rpm` |

> 目前安装包未签名：macOS 可能被 Gatekeeper 拦截，Windows 可能弹出 SmartScreen 警告。自动更新尚未启用，新版本需从 Releases 手动下载安装。

## 快速开始

```bash
clover serve                          # 启动本地服务与 Web 界面
clover serve --readonly -p 4321       # 只读模式 + 指定端口
clover run "summarise this repo"      # 用已安装的 agent 跑一次任务后退出
clover run --agent codex "…"          # 指定 agent
clover registry                       # 列出可安装 agent（id / name / version / type）
clover install codex-acp              # 安装（`i` 是 `install` 的别名）
clover install --disk "/opt/my-agent" # 从磁盘添加已有的可执行文件
clover uninstall codex-acp            # 卸载
clover agents                         # 列出已安装的 agent
```

不带参数直接运行 `clover` 等同于 `clover serve`，把 serve 的选项直接写在顶层也等价：`clover --readonly -p 4321` 启动的是同一个服务。run 的选项只在 `clover run` 下有效。服务启动后在浏览器打开 `http://127.0.0.1:23817`。Agent 可以在 Web 界面或命令行中安装和管理；`clover run` 只使用已安装的 agent。

### 命令行选项

| 选项 | 命令 | 说明 |
|------|------|------|
| `--agent <id>` | `clover run` | 指定 agent id（必须已安装） |
| `--root <dir>` | `clover run` | workspace 根目录（默认当前目录） |
| `--json` | `clover run` | 以 NDJSON 输出原始会话事件 |
| `--approve` | `clover run` | 自动同意权限请求（默认拒绝） |
| `--json` | `clover registry` | 以 JSON 数组输出注册中心清单 |
| `-d, --disk <path>` | `clover install` | 从磁盘添加已有的可执行文件（不查询注册中心） |
| `--name <name>` | `clover install --disk` | 显示名（默认取文件名） |
| `--args "<args>"` | `clover install --disk` | 引号风格的参数串，按空白切分 |
| `--env KEY=VALUE` | `clover install --disk` | 环境变量（可重复） |
| `--description <text>` | `clover install --disk` | 描述（默认 `Agent added from disk`） |
| `--force` | `clover install` | 已安装时仍重装 / 覆盖 |
| `--long` | `clover agents` | 额外显示 name / version / source / command |
| `--json` | `clover agents` | 以 JSON 数组输出已安装 agent |
| `-p, --port N` | `clover` / `clover serve` | 设置服务端口（默认 23817，或读 `PORT`） |
| `--readonly` | `clover` / `clover serve` | 只读模式（不写文件） |
| `--static-dir <dir>` | `clover` / `clover serve` | 从指定目录提供构建好的前端资源 |

## 文档

- [命令行（`@julyware/clover-cli`）](packages/server-rust/README.md)
- [桌面应用](packages/desktop/README.md)
- [可嵌入 UI（`@julyware/clover-ui`）](packages/clover/README.md)

## 许可证

MIT
