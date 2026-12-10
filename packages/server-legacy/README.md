# @julyware/clover-server (legacy)

The original TypeScript local server for Clover. It is **frozen**: it receives no new features and will be removed after one release cycle. It remains on npm only so existing consumers can roll back.

[简体中文](README.zh.md)

New users should use [`@julyware/clover-cli`](../server-rust/README.md) instead.

## Install

```bash
npm i @julyware/clover-server
```

## Basic usage

```ts
import { createServer, setupServerMiddleware } from '@julyware/clover-server';
```

ACP type definitions are also available from `@julyware/clover-server/acp`.

## CLI

The package exposes `clover run` and `clover serve`; the bundled example app wires them into its own entry file.

```bash
clover                                # same as `clover serve`
clover --readonly -p 9000             # serve options also work without the subcommand
clover serve --readonly -p 9000       # ...or after it; --static-dir <dir> picks the assets
clover run "summarise this repo"      # run one task with an installed agent, then exit
clover run --agent codex "…"          # pick a specific agent
```

| Option | Command | Description |
|---|---|---|
| `--agent <id>` | `clover run` | Run with this agent id (it must be installed) |
| `--root <dir>` | `clover run` | Workspace directory (default: current directory) |
| `--json` | `clover run` | Print raw session events as NDJSON |
| `--approve` | `clover run` | Approve permission requests automatically (default: deny) |
| `-p, --port N` | `clover` / `clover serve` | Set the server port |
| `--readonly` | `clover` / `clover serve` | Serve in read-only mode (no file writes) |
| `--static-dir <dir>` | `clover` / `clover serve` | Serve built web assets from this directory, overriding the `staticDir` the host passed to `createServer` |

Serve options are accepted both before and after the subcommand; run options are only valid after `clover run`. `--static-dir` is forwarded as `CLOVER_STATIC_DIR`.

## Documentation

- [Clover overview](../../README.md)
