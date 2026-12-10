# @julyware/clover-server（旧版）

Clover 最初的 TypeScript 本地服务。目前已**冻结**：不再新增功能，并将在一个发布周期后移除。保留在 npm 上仅供已有使用者回退。

[English](README.md)

新用户请改用 [`@julyware/clover-cli`](../server-rust/README.zh.md)。

## 安装

```bash
npm i @julyware/clover-server
```

## 基本用法

```ts
import { createServer, setupServerMiddleware } from '@julyware/clover-server';
```

ACP 类型定义也可从 `@julyware/clover-server/acp` 引入。

## 命令行

此包提供 `clover run` 与 `clover serve`；示例应用在自己的入口文件里接入这两条命令。

```bash
clover                                # 等同于 `clover serve`
clover --readonly -p 9000             # serve 的选项也可以不写子命令
clover serve --readonly -p 9000       # ……也可以写在 serve 之后；--static-dir <dir> 指定静态资源
clover run "summarise this repo"      # 用已安装的 agent 跑一次任务后退出
clover run --agent codex "…"          # 指定 agent
```

| 选项 | 命令 | 说明 |
|---|---|---|
| `--agent <id>` | `clover run` | 指定 agent id（必须已安装） |
| `--root <dir>` | `clover run` | workspace 根目录（默认当前目录） |
| `--json` | `clover run` | 以 NDJSON 输出原始会话事件 |
| `--approve` | `clover run` | 自动同意权限请求（默认拒绝） |
| `-p, --port N` | `clover` / `clover serve` | 设置服务端口 |
| `--readonly` | `clover` / `clover serve` | 只读模式（不写文件） |
| `--static-dir <dir>` | `clover` / `clover serve` | 从该目录提供构建好的前端资源，覆盖宿主传给 `createServer` 的 `staticDir` |

serve 选项写在子命令前后都有效；run 选项只在 `clover run` 之后有效。`--static-dir` 通过 `CLOVER_STATIC_DIR` 传给服务端。

## 文档

- [Clover 总览](../../README.zh.md)
