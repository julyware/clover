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
clover -p 4321                        # 指定端口
clover --readonly                     # 不写任何文件
clover serve --readonly -p 4321       # 选项写在 `serve` 之后同样有效
clover run "summarise this repo"      # 用已安装的 agent 跑一次任务后退出
clover run --agent codex "…"          # 指定 agent
clover registry                       # 列出注册中心可安装的 agent（id / name / version / type 对齐列）
clover install codex-acp              # 安装（`i` 是 `install` 的别名）
clover install --disk "/opt/my-agent" # 从磁盘添加已有的可执行文件
clover uninstall codex-acp            # 卸载
clover agents                         # 列出已安装的 agent
```

因为不带参数就是 `clover serve`，serve 的选项写在 `serve` 前后都有效。run 的选项只在 `run` 之后有效，`clover --root …` 属于用法错误。

运行 `clover serve` 后，在浏览器打开 `http://127.0.0.1:23817`（或你指定的端口）。Web 界面已内嵌在二进制中，无需另外安装前端，也不需要 Node.js 运行时。

Agent 既可以在 Web 界面中安装管理，也可以用命令行，配置都保存在 `~/.clover/acp.json`。`clover run` 只使用已安装的 agent，不会安装或修改它们。

### 命令

| 命令 | 说明 |
|---|---|
| `clover` / `clover serve` | 启动本地服务与 Web 界面 |
| `clover run <prompt>` | 用已安装的 agent 跑一次任务后退出 |
| `clover registry` | 从 [ACP 注册中心](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) 列出可安装 agent，按 `id` / `name` / `version` / `type` 对齐列输出 |
| `clover install <id>` / `clover i <id>` | 安装注册中心的 agent（与「设置 → Agents → Install」流程一致） |
| `clover install --disk <path> [id]` | 从磁盘添加已有的可执行文件（与「设置 → Agents → 从磁盘添加」流程一致） |
| `clover uninstall <id>` | 卸载已安装的 agent 及其托管产物 |
| `clover agents` | 列出已安装 agent，包含从磁盘添加的 agent |

`type` 列是实际生效的分发方式（`npx` / `uvx` / `binary`），按安装器同样的 `npx > uvx > binary` 优先级取值；`-` 表示没有可安装的 distribution。`clover registry --json` 中对应字段为 `distributionType`。

`clover registry` 会联网读取最新的注册中心清单；`clover install <id>` 也用同一份清单取得该 agent 的 `distribution`。`clover install --disk`、`uninstall`、`agents`、`run` 完全离线可用。安装/卸载直接写 `~/.clover/acp.json`，不需要启动服务；`CLOVER_READONLY` 不拦截用户显式发起的 install/uninstall。

`clover install --disk <path>` 用于添加本机已有的可执行文件，不访问注册中心，对应 Web 界面的「从磁盘添加 agent」对话框。安装器先校验可执行文件存在，再向 `~/.clover/acp.json` 写入 `source: "disk"` 条目。`[id]` 可省略，默认由文件名派生（去扩展名、转小写、非字母数字转 `-`），冲突时追加 `-2` / `-3`；显式指定 id 时若已存在需要用 `--force` 覆盖。`--name` 默认取文件名，`--description` 默认 `Agent added from disk`，`--args` 接收一个引号风格的参数串（解析规则与对话框一致，`--args '--acp "--flag a"'` 得到 `["--acp", "--flag a"]`），`--env KEY=VALUE` 可重复。建议使用绝对路径：命令会原样保存，之后按服务进程的工作目录解析。

`clover uninstall` 只删除配置条目，以及二进制安装的托管目录 `~/.clover/agents/<id>`。从磁盘添加的可执行文件、npm/uv 缓存以及该目录之外的任何文件都不会被删除。

已经运行的 `clover serve` 只在启动时读取一次 agent 列表，命令行安装/卸载后需要重启服务才能看到变化。

### 选项

| 选项 | 命令 | 说明 |
|---|---|---|
| `--agent <id>` | `clover run` | 指定 agent id（必须已安装） |
| `--root <dir>` | `clover run` | workspace 根目录（默认当前目录） |
| `--json` | `clover run` | 以 NDJSON 输出原始会话事件 |
| `--approve` | `clover run` | 自动同意权限请求（默认拒绝） |
| `--json` | `clover registry` | 以 JSON 数组输出清单，代替对齐列 |
| `-d, --disk <path>` | `clover install` | 从磁盘添加已有的可执行文件（不查询注册中心） |
| `--name <name>` | `clover install --disk` | 显示名（默认取文件名） |
| `--args "<args>"` | `clover install --disk` | 引号风格的参数串，按空白切分 |
| `--env KEY=VALUE` | `clover install --disk` | 环境变量（可重复） |
| `--description <text>` | `clover install --disk` | 描述（默认 `Agent added from disk`） |
| `--force` | `clover install` | 已安装时仍重装 / 覆盖 |
| `--long` | `clover agents` | 按对齐列额外显示 name / version / source / command |
| `--json` | `clover agents` | 以 JSON 数组输出已安装 agent |
| `-p, --port N` | `clover` / `clover serve` | 设置服务端口（默认 23817，或读 `PORT`） |
| `--readonly` | `clover` / `clover serve` | 只读模式（不写文件） |
| `--static-dir <dir>` | `clover` / `clover serve` | 从指定目录提供构建好的前端资源（默认 `./dist/clover/browser`，否则用内嵌 UI） |

## 配置

| 变量 | 说明 |
|---|---|
| `PORT` | 监听端口（默认 23817） |
| `CLOVER_READONLY` | 设为 `true` 时 `clover serve` 拒绝写文件（不影响 `install` / `uninstall`） |
| `CLOVER_STATE_DIR` | 状态目录（默认 `~/.clover`） |
| `CLOVER_REGISTRY_URL` | 覆盖注册中心清单地址（默认使用 ACP 公共注册中心） |

Clover 的数据保存在 `~/.clover`（agent、项目、任务、技能与日志）。便携安装时可用 `CLOVER_STATE_DIR` 指向其它目录。

## 文档

- [Clover 总览](../../README.zh.md)
- [桌面应用](../desktop/README.zh.md)
