// Local services (file system, PTY terminal, auth)
export { TokenManager } from './local/auth.js';
export { FileService } from './local/file-service.js';
export type { ScanNode } from './local/file-service.js';
export { PtyManager } from './local/pty-manager.js';
export type { PtyInstance, IPty } from './local/pty-manager.js';
export { validatePath, isPathInside } from './local/security.js';
export type {
  FileAction,
  LocalFileRequest,
  LocalFileResponse,
  PtyInitMessage,
  PtyResizeMessage,
  FileWatchStartMessage,
  FileWatchStopMessage,
  FileWatchEvent,
  LocalMessage,
  TokenResponse,
  LocalServerConfig,
} from './local/protocol.js';

// API routes
export { setupLocalRoutes } from './api/routes.js';
export { setupAuthRoutes } from './api/auth-routes.js';
export type { AuthServices } from './api/auth-routes.js';
export type { LocalServices } from './api/routes.js';

// ACP routes (SSE + Redis)
export { setupAcpRoutes } from './api/acp-routes.js';
export type { AcpRouteOptions } from './api/acp-routes.js';

// A2A handler
export { setupA2ARoute } from './api/a2a.js';
export type { A2AOptions } from './api/a2a.js';

// A2A collaboration (multi-agent orchestrator + per-agent bridges)
export { setupA2aCollabRoutes } from './api/a2a-collab/routes.js';
export type { A2aCollabRouteOptions } from './api/a2a-collab/routes.js';
export { CollabSpaceStore } from './api/a2a-collab/spaces.js';
export type { CollabSpace, CreateSpaceOptions } from './api/a2a-collab/spaces.js';
export { BridgeRunner, BridgeTimeoutError } from './api/a2a-collab/bridge-runner.js';
export type { CollabMetadata, RunTaskInput } from './api/a2a-collab/bridge-runner.js';

// Middleware
export { createCORSMiddleware, createRequireAuth } from './api/middleware.js';
export type { CORSMiddlewareOptions } from './api/middleware.js';

// Skills
export { SkillRegistry, isValidSkillName, validateSkillFiles } from './skills/index.js';
export type { SkillRegistryOptions } from './skills/index.js';
export {
  collectSkillSources,
  directoryExists,
  discoverSkills,
  deriveSkillId,
  isNestedSkillFile,
  isRootSkillFile,
  parseFrontMatter,
  scanSkillSource,
} from './skills/index.js';
export type {
  DiscoverOptions,
  DiscoveredSkill,
  ScanResult,
  SkillDiscovery,
  SkillSource,
  SourceReport,
} from './skills/index.js';
export {
  CONFIG_FILE_NAMES,
  collectConfigSkillEntries,
  parseOpencodeConfig,
  stripJsonComments,
  stripTrailingCommas,
} from './skills/index.js';
export type {
  ConfigScanOptions,
  ConfigScanResult,
  ConfigSkillEntry,
} from './skills/index.js';
export { resolveUserPath } from './skills/index.js';
export type { Skill, SkillsStore } from './skills/index.js';
export { createSkillRoutes } from './api/skill-routes.js';

// WebSocket
export { setupWebSocket } from './ws/index.js';
export type { WebSocketServices, WebSocketOptions } from './ws/index.js';

// Event bus (session event stream, in-process)
export { InProcessEventSink, getSharedEventSink } from './events/in-process-event-sink.js';
export type { InProcessEventSinkOptions } from './events/in-process-event-sink.js';
export type { EventSink, SessionEvent, AttachOptions } from './events/event-sink.js';

// Helpers
export { loadSslConfig, isJson } from './helpers/index.js';
export { TIME_ZONE, toIsoTimestamp, toPathTimestamp } from './helpers/time.js';
export {
  logger,
  formatLogTimestamp,
  configureFileLogging,
  logDirectory,
  currentLogFile,
  flushLogs,
  closeLogs,
  setLoggerConsoleTarget,
  getLoggerConsoleTarget,
} from './helpers/logger.js';
export type { Logger, LogArgs, LogLevel, LoggerConsoleTarget } from './helpers/logger.js';
export { RollingFileLogger, defaultLogDir } from './helpers/log-file.js';
export type { FileLoggingOptions } from './helpers/log-file.js';
export type { SslConfig } from './helpers/index.js';

// Server
export { createServer, setupServerMiddleware } from './server.js';
export type { ServerConfig, ServerInstance, ServerMiddlewareOptions } from './server.js';

// CLI
export { processCliArgs, runCliCommand, buildHelpText, isCliCommand, CLI_COMMANDS } from './cli.js';
export type {
  CliOptions,
  CliResult,
  CliCommandName,
  CliCommandResult,
  ParsedCommand,
} from './cli.js';
export { RUN_HELP, parseRunArgs, runCommand, pickPermissionOutcome } from './cli/commands/run.js';
export type { RunCommandOptions } from './cli/commands/run.js';
export { SERVE_HELP, parseServeArgs, applyServeOptions } from './cli/commands/serve.js';
export type { ServeCommandOptions } from './cli/commands/serve.js';

// ACP SSE + Redis
export { SseManager, StreamConflictError } from './acp/sse-manager.js';
export type { SseConnection, SseConnectionOptions, SseAttachResult, ServerEvent } from './acp/sse-manager.js';
export { AcpSessionManager } from './acp/session-manager.js';
export type { AcpSession, SessionMessage, AcpSessionEvent, SessionOperationOptions } from './acp/session-manager.js';
export { SseAcpClient } from './acp/sse-client.js';
export type { SseAcpClientConfig } from './acp/sse-client.js';
export { AgentRegistry } from './acp/agent-registry.js';
export type { AgentStatusInfo, AgentRuntimeStatus } from './acp/acp-agent.types.js';
