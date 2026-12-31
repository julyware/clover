# @julyware/clover-server

## 3.6.12

### Patch Changes

- eddbfd6: Change project/sessions query strategy

## 3.6.11

### Patch Changes

- 5057249: Support externel session load/new

## 3.6.10

### Patch Changes

- 17b1763: Support agent-only mode UI

## 3.6.9

### Patch Changes

- 2b12892: Use new sidebar icon and support hiden files or folders on file picker

## 3.6.8

### Patch Changes

- 2149d91: Reuse agent child process

## 3.6.7

### Patch Changes

- 762bcd2: Reuse child agent process

## 3.6.6

### Patch Changes

- 0b7c4c9: Refine agent panel and content panel

## 3.6.5

### Patch Changes

- dea93c8: Change the UI icon style and refine message flow UI

## 3.6.4

### Patch Changes

- fa208bd: Refine title area and check update strategy

## 3.6.3

### Patch Changes

- 93636b3: Refine the Login/Logout function

## 3.6.2

### Patch Changes

- 7cd6151: Refine the clover UI session-loading

## 3.6.1

### Patch Changes

- 497b1c6: support agents management bu cli

## 3.6.0

### Minor Changes

- c72ca7e: update clover cli

## 3.5.0

### Minor Changes

- 9011249: support acp authenticate

## 3.4.0

### Minor Changes

- 4c01b1b: fix some bugs

## 3.3.0

### Minor Changes

- a78696c: fix some bugs

## 3.2.0

### Minor Changes

- 8dce747: fix some bugs

## 3.1.0

### Minor Changes

- 0d3881f: fix some bugs

## 3.0.0

### Major Changes

- 55e3806: warm agents and restore sessions faster

## 2.0.0

### Major Changes

- stabilize chat auto-scroll with bottom pinning and show the main window only after the webview paints

## 1.1.0

No changes in this release.

## 1.0.0

### Major Changes

- 66fb46d: Port TS API to Rust API

## 0.1.5

### Patch Changes

- 57c52a3: Rename the local-host layer from `agent` to `local` and align its identifiers.
  
  The `src/agent/` directory never held AI agents — it holds the local host's
  capabilities (file system access, PTY terminal, token auth, path validation).
  The real AI agents live in `src/acp/`. The old name was a leftover from when
  this package was named `@luxio/agent`, and it collided with the ACP agent
  vocabulary used throughout the UI.
  
  **Breaking — public exports of `@julyware/clover-server` were renamed:**
  
  | Before | After |
  | --- | --- |
  | `setupAgentMiddleware()` | `setupServerMiddleware()` |
  | `AgentMiddlewareOptions` | `ServerMiddlewareOptions` |
  | `setupAgentRoutes()` | `setupLocalRoutes()` |
  | `AgentServices` | `LocalServices` |
  | `AgentMessage` | `LocalMessage` |
  | `AgentConfig` | `LocalServerConfig` |
  
  `AgentConfig` was additionally renamed to `LocalServerConfig` because the local
  layer already exported an unrelated `AgentConfig` (port/host/tokenSecret), and
  the ACP layer exports a different `AgentConfig` (id/name/command) under the
  same name from the same entry point.
  
  Update call sites accordingly:
  
  ```ts
  import { createServer, setupServerMiddleware } from '@julyware/clover-server';
  ```
  
  ACP agent names (`AgentRegistry`, `AgentStatusInfo`, `AgentRuntimeStatus`,
  `AgentConfig` under `@julyware/clover-server/acp`) are unchanged.

## 0.1.3

### Patch Changes

- Release v0.1.3: accumulated changes since 0.1.2.
  
  - ACP agents: install/uninstall from the registry, persisted `~/.clover/acp.json`, status pushed over a global SSE stream, and typed request/response interfaces for all agent endpoints.
  - Multi-agent collaboration: session-primary collaboration space with four modes, role presets, and per-agent mode/model settings.
  - Assistant UI: content-first dock layout, unified chat input, tool-call rendering (shell/edit/search), and virtual-scroll chat history.
  - Knowledge base: RAG MCP server with manager dialog and result cards, plus KaTeX math rendering and the A2UI JSON renderer.
  - Skills and MCP management: local skills store, HTTP catalogs, aggregated official MCP registry.
  - Themes: theme library with SVG previews, built-in presets, and IndexedDB persistence.
  - Fixes: agent status column alignment, ACP agent warmup deferred until first request, and a CJS build warning in the pty module.

## 0.1.2

### Patch Changes

- Release v0.1.2.

## 0.1.1

### Patch Changes

- Log all IPv4 addresses alongside localhost on server startup. Add Changesets release tooling and a publish-branch guard to prevent accidental publishes off `main`.
