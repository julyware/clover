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
clover -p 4321                        # use a different port
clover --readonly                     # do not write any files
clover serve --readonly -p 4321       # the same options work after `serve` too
clover run "summarise this repo"      # run one task with an installed agent, then exit
clover run --agent codex "…"          # pick a specific agent
clover registry                       # list installable agents (id, name, version, type)
clover install codex-acp              # install one (`i` is an alias for `install`)
clover install --disk "/opt/my-agent" # add an existing executable from disk
clover uninstall codex-acp            # uninstall one
clover agents                         # list installed agents
```

Serve options are accepted both with and without the `serve` subcommand, since bare `clover` is `clover serve`. Run options are only valid after `run`; `clover --root …` is a usage error.

After `clover serve`, open `http://127.0.0.1:23817` in your browser (or the port you chose). The web UI is embedded in the binary, so no separate frontend install and no Node.js runtime is needed.

Agents are installed and managed from the web UI or the CLI, and stored under `~/.clover/acp.json`. `clover run` uses the agents that are already installed; it does not install or modify them.

### Commands

| Command | Description |
|---|---|
| `clover` / `clover serve` | Start the local server and web UI |
| `clover run <prompt>` | Run one task with an installed agent, then exit |
| `clover registry` | List agents available in the [ACP registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json) as aligned `id` / `name` / `version` / `type` columns |
| `clover install <id>` / `clover i <id>` | Install a registry agent (same flow as Settings → Agents → Install) |
| `clover install --disk <path> [id]` | Add an existing executable from disk (same flow as Settings → Agents → Add from disk) |
| `clover uninstall <id>` | Remove an installed agent and its managed artifacts |
| `clover agents` | List installed agents, including agents added from disk |

The `type` column is the effective distribution kind (`npx`, `uvx` or `binary`), resolved with the same `npx > uvx > binary` precedence the installer uses; `-` means the entry has no installable distribution. In `clover registry --json` it appears as `distributionType`.

`clover registry` reads the latest registry catalog over the network; `clover install <id>` uses the same catalog to recover the agent's `distribution` block. `clover install --disk`, `uninstall`, `agents` and `run` work fully offline. Installing/uninstalling writes `~/.clover/acp.json` directly — no running server is required, and `CLOVER_READONLY` does not block explicitly requested install/uninstall commands.

`clover install --disk <path>` adds an executable you already have, without contacting the registry — the CLI counterpart of the web UI's "Add agent from disk" dialog. The installer verifies the executable resolves, then writes a `source: "disk"` entry to `~/.clover/acp.json`. The id is optional and derived from the file name (extension stripped, lower-cased, non-alphanumerics become `-`), gaining a `-2` / `-3` suffix when taken; passing `[id]` sets it explicitly and `--force` replaces an existing entry. `--name` defaults to the file name, `--description` to `Agent added from disk`, `--args` takes one quoted string parsed like the dialog's arguments field (`--args '--acp "--flag a"'` becomes `["--acp", "--flag a"]`), and `--env KEY=VALUE` is repeatable. Prefer an absolute path: the command is stored verbatim and resolved relative to the server's working directory later.

`clover uninstall` only removes the config entry and, for binary installs, the managed `~/.clover/agents/<id>` directory. Executables added from disk, npm/uv caches and other files outside that directory are left untouched.

A `clover serve` process that is already running loaded its agent list at startup, so restart it to pick up agents installed or removed from the CLI.

### Options

| Option | Command | Description |
|---|---|---|
| `--agent <id>` | `clover run` | Run with this agent id (it must be installed) |
| `--root <dir>` | `clover run` | Workspace directory (default: current directory) |
| `--json` | `clover run` | Print raw session events as NDJSON |
| `--approve` | `clover run` | Approve permission requests automatically (default: deny) |
| `--json` | `clover registry` | Print the catalog as a JSON array instead of columns |
| `-d, --disk <path>` | `clover install` | Add an existing executable from disk (no registry lookup) |
| `--name <name>` | `clover install --disk` | Display name (default: the executable's file name) |
| `--args "<args>"` | `clover install --disk` | Quoted argument string, split on whitespace |
| `--env KEY=VALUE` | `clover install --disk` | Environment variable (repeatable) |
| `--description <text>` | `clover install --disk` | Description (default: `Agent added from disk`) |
| `--force` | `clover install` | Reinstall / replace even when the id is already installed |
| `--long` | `clover agents` | Show name, version, source and command in aligned columns |
| `--json` | `clover agents` | Print installed agents as a JSON array |
| `-p, --port N` | `clover` / `clover serve` | Set the server port (default 23817, or `PORT`) |
| `--readonly` | `clover` / `clover serve` | Serve in read-only mode (no file writes) |
| `--static-dir <dir>` | `clover` / `clover serve` | Serve built web assets from this directory (default: `./dist/clover/browser`, else the embedded UI) |

## Configuration

| Variable | Purpose |
|---|---|
| `PORT` | Listen port (default 23817) |
| `CLOVER_READONLY` | When `true`, `clover serve` refuses to write files (does not affect `install` / `uninstall`) |
| `CLOVER_STATE_DIR` | State directory (default `~/.clover`) |
| `CLOVER_REGISTRY_URL` | Registry catalog URL override (default: the public ACP registry) |

Clover keeps its data in `~/.clover` (agents, projects, tasks, skills and logs). Point `CLOVER_STATE_DIR` elsewhere for a portable install.

## Documentation

- [Clover overview](../../README.md)
- [Desktop app](../desktop/README.md)
