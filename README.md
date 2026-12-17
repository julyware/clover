# Clover

One ACP-based AI development solution with three front ends — a browser web app, a command-line client and a desktop app — all backed by the same local server.

[简体中文](README.zh.md)

## Screenshots

| | |
|:---:|:---:|
| <img src="docs/screenshots/welcome.png" alt="Clover welcome screen with one-click starters" width="100%"><br><sub>Welcome screen with one-click starters</sub> | <img src="docs/screenshots/external-agents.png" alt="Agent and model picker for external agents" width="100%"><br><sub>Bring your own agent — OpenCode, Claude Code, Codex CLI, Gemini CLI, Qwen Code, Augment Code</sub> |
| <img src="docs/screenshots/AI-driven-theme-generate.png" alt="AI-driven theme generation with live preview" width="100%"><br><sub>AI-driven theme generation with live preview</sub> | <img src="docs/screenshots/agent-first-main.png" alt="ACP chat with visible tool calls" width="100%"><br><sub>ACP chat with visible tool calls</sub> |
| <img src="docs/screenshots/content-first-sessions.png" alt="Editor, file tree and project sessions side by side" width="100%"><br><sub>Editor, file tree and project sessions side by side</sub> | <img src="docs/screenshots/multi-agent-collaboration.png" alt="Multi-agent collaboration with pipeline, parallel and voluntary-claim orchestration" width="100%"><br><sub>Multi-agent collaboration — pipeline, parallel and voluntary-claim orchestration</sub> |

## Features

- **Bring your own agent** — OpenCode, Claude Code, Codex CLI, Gemini CLI, Qwen Code, Augment Code, and any other ACP-compatible agent.
- **Agent-first chat** with visible tool calls, plus an editor, file tree and project sessions side by side.
- **Multi-agent collaboration** with pipeline, parallel and voluntary-claim orchestration.
- **AI-driven themes** generated and previewed live.
- Runs in the browser, from the terminal or as a desktop app, all backed by the same local server that keeps your code on your machine.

## Install

### Command-line (CLI)

```bash
npm i -g @julyware/clover-cli
```

The matching native binary for your platform is installed automatically. Supported platforms: Windows x64, macOS (Intel and Apple Silicon), Linux x64 and arm64 (glibc).

### Desktop app

Installers are published on the project's GitHub Releases page. Download the package for your platform and run it:

| Platform | Installer |
|---|---|
| Windows x64 | `.msi` / NSIS `-setup.exe` |
| macOS (Intel / Apple Silicon) | `.dmg` |
| Linux x64 | `.AppImage` / `.deb` / `.rpm` |

> Installers are currently unsigned: macOS Gatekeeper may block the app and Windows SmartScreen may warn. Auto-update is not enabled yet, so install new versions manually from Releases.

## Quick start

```bash
clover serve                          # start the local server and web UI
clover serve --readonly -p 4321       # read-only mode on another port
clover run "summarise this repo"      # run one task with an installed agent, then exit
clover run --agent codex "…"          # pick a specific agent
clover registry                       # list installable agents (id / name / version / type)
clover install codex-acp              # install one (`i` is an alias for `install`)
clover install --disk "/opt/my-agent" # add an existing executable from disk
clover uninstall codex-acp            # uninstall one
clover agents                         # list installed agents
```

Running `clover` with no arguments is the same as `clover serve`, and so is giving it serve options directly: `clover --readonly -p 4321` starts the same server. Run options are scoped to the `run` subcommand. Once the server is up, open `http://127.0.0.1:23817` in your browser. Agents are installed and managed from the web UI or the CLI; `clover run` uses the agents that are already installed.

### CLI options

| Option | Command | Description |
|--------|---------|-------------|
| `--agent <id>` | `clover run` | Run with this agent id (it must be installed) |
| `--root <dir>` | `clover run` | Workspace directory (default: current directory) |
| `--json` | `clover run` | Print raw session events as NDJSON |
| `--approve` | `clover run` | Approve permission requests automatically (default: deny) |
| `--json` | `clover registry` | Print the registry catalog as a JSON array |
| `-d, --disk <path>` | `clover install` | Add an existing executable from disk (no registry lookup) |
| `--name <name>` | `clover install --disk` | Display name (default: file name) |
| `--args "<args>"` | `clover install --disk` | Quoted argument string, shell-style |
| `--env KEY=VALUE` | `clover install --disk` | Environment variable (repeatable) |
| `--description <text>` | `clover install --disk` | Description (default: `Agent added from disk`) |
| `--force` | `clover install` | Reinstall / replace an already installed agent |
| `--long` | `clover agents` | Show name, version, source and command |
| `--json` | `clover agents` | Print installed agents as a JSON array |
| `-p, --port N` | `clover` / `clover serve` | Set the server port (default 23817, or `PORT`) |
| `--readonly` | `clover` / `clover serve` | Serve in read-only mode (no file writes) |
| `--static-dir <dir>` | `clover` / `clover serve` | Serve built web assets from this directory |

## Documentation

- [CLI (`@julyware/clover-cli`)](packages/server-rust/README.md)
- [Desktop app](packages/desktop/README.md)
- [Embeddable UI (`@julyware/clover-ui`)](packages/clover/README.md)

## License

MIT
