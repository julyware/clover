# @julyware/clover-cli

Clover 的本地服务与 Agent 命令行工具，以原生二进制分发。安装此包不需要 Rust 工具链，npm 只会下载当前平台对应的二进制。

[English](README.md)

## 安装

```bash
npm i -g @julyware/clover-cli
```

| 平台 | 二进制包 |
|---|---|
| Windows x64 | `@julyware/clover-cli-win32-x64` |
| macOS Intel / Apple Silicon | `@julyware/clover-cli-darwin-x64` / `@julyware/clover-cli-darwin-arm64` |
| Linux x64 / arm64（glibc） | `@julyware/clover-cli-linux-x64-gnu` / `@julyware/clover-cli-linux-arm64-gnu` |

npm 只会下载当前平台对应的那一个二进制包。

## 使用

```bash
clover                                # 等同于 `clover serve`
clover serve                          # 启动本地服务与 Web 界面
clover serve -p 4321                  # 指定端口
clover serve --readonly               # 不写任何文件
clover run "summarise this repo"      # 用已安装的 agent 跑一次任务后退出
clover run --agent codex "…"          # 指定 agent
```

运行 `clover serve` 后，在浏览器打开 `http://127.0.0.1:4200`（或你指定的端口）。Web 界面已内嵌在二进制中，无需另外安装前端，也不需要 Node.js 运行时。

Agent 在 Web 界面中安装和管理，配置保存在 `~/.clover/acp.json`。`clover run` 只使用已安装的 agent，不会安装或修改它们。

### 命令

| 命令 | 说明 |
|---|---|
| `clover` / `clover serve` | 启动本地服务与 Web 界面 |
| `clover run <prompt>` | 用已安装的 agent 跑一次任务后退出 |

### 选项

| 选项 | 适用 | 说明 |
|---|---|---|
| `--agent <id>` | `run` | 指定 agent id（必须已安装） |
| `--root <dir>` | `run` | workspace 根目录（默认当前目录） |
| `--json` | `run` | 以 NDJSON 输出原始会话事件 |
| `--approve` | `run` | 自动同意权限请求（默认拒绝） |
| `-p, --port N` | `serve` | 设置服务端口（默认 4200） |
| `--readonly` | `serve` | 只读模式（不写文件） |

## 配置

| 变量 | 说明 |
|---|---|
| `PORT` | 监听端口（默认 4200） |
| `CLOVER_READONLY` | 设为 `true` 时拒绝写文件 |
| `CLOVER_STATE_DIR` | 状态目录（默认 `~/.clover`） |

Clover 的数据保存在 `~/.clover`（agent、项目、任务、技能与日志）。便携安装时可用 `CLOVER_STATE_DIR` 指向其它目录。

## 文档

- [Clover 总览](../../README.zh.md)
- [桌面应用](../desktop/README.zh.md)
