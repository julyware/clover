# @julyware/clover-cli

The Clover local server and agent CLI, shipped as native binaries. Installing this package does not require a Rust toolchain: npm downloads only the binary for your platform.

[简体中文](README.zh.md)

## Install

```bash
npm i -g @julyware/clover-cli
```

| Platform | Binary package |
|---|---|
| Windows x64 | `@julyware/clover-cli-win32-x64` |
| macOS Intel / Apple Silicon | `@julyware/clover-cli-darwin-x64` / `@julyware/clover-cli-darwin-arm64` |
| Linux x64 / arm64 (glibc) | `@julyware/clover-cli-linux-x64-gnu` / `@julyware/clover-cli-linux-arm64-gnu` |

Only the binary for your platform is downloaded.

## Usage

```bash
clover                                # same as `clover serve`
clover serve                          # start the local server and web UI
clover serve -p 4321                  # use a different port
clover serve --readonly               # do not write any files
clover run "summarise this repo"      # run one task with an installed agent, then exit
clover run --agent codex "…"          # pick a specific agent
```

After `clover serve`, open `http://127.0.0.1:4200` in your browser (or the port you chose). The web UI is embedded in the binary, so no separate frontend install and no Node.js runtime is needed.

Agents are installed and managed from the web UI and stored under `~/.clover/acp.json`. `clover run` uses the agents that are already installed; it does not install or modify them.

### Commands

| Command | Description |
|---|---|
| `clover` / `clover serve` | Start the local server and web UI |
| `clover run <prompt>` | Run one task with an installed agent, then exit |

### Options

| Option | Applies to | Description |
|---|---|---|
| `--agent <id>` | `run` | Run with this agent id (it must be installed) |
| `--root <dir>` | `run` | Workspace directory (default: current directory) |
| `--json` | `run` | Print raw session events as NDJSON |
| `--approve` | `run` | Approve permission requests automatically (default: deny) |
| `-p, --port N` | `serve` | Set the server port (default 4200) |
| `--readonly` | `serve` | Serve in read-only mode (no file writes) |

## Configuration

| Variable | Purpose |
|---|---|
| `PORT` | Listen port (default 4200) |
| `CLOVER_READONLY` | When `true`, refuse to write files |
| `CLOVER_STATE_DIR` | State directory (default `~/.clover`) |

Clover keeps its data in `~/.clover` (agents, projects, tasks, skills and logs). Point `CLOVER_STATE_DIR` elsewhere for a portable install.

## Documentation

- [Clover overview](../../README.md)
- [Desktop app](../desktop/README.md)
