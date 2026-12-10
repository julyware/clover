import { logger } from '../helpers/logger.js';
import { client, type ClientApp, type ClientConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type * as acp from '@agentclientprotocol/sdk';
import { AgentProcess } from './agent-process.js';
import {
  AgentAuthRequiredError,
  COPILOT_TOKEN_ENV,
  isAgentAuthRequired,
  toAgentAuthMethods,
  withCopilotToken,
  type AgentAuthMethod,
} from './agent-auth.js';
import { getSharedEventSink } from '../events/in-process-event-sink.js';
import type { EventSink } from '../events/event-sink.js';

export interface SseAcpClientConfig {
  agentCommand?: string;
  agentArgs?: string[];
  agentEnv?: Record<string, string>;
}

const INITIALIZE_TIMEOUT_MS = 30_000;

/**
 * Sign-in is interactive (the agent opens a browser / device-code flow), so it
 * gets a much larger budget than the handshake — but still bounded, otherwise a
 * dismissed login would pin the HTTP request forever.
 */
const AUTHENTICATE_TIMEOUT_MS = 5 * 60_000;

/**
 * SSE-based ACP Client that bridges the session event bus to an ACP agent process.
 *
 * Architecture (multi-session / multiplexed):
 *   Browser ←→ EventSink (in-process today) ←→ SseAcpClient ←→ stdio ←→ Agent Process
 *
 * One SseAcpClient owns ONE agent process + ONE ACP connection, and serves
 * MANY ACP sessions concurrently. Every inbound call is keyed by the ACP
 * session id and every outbound event is appended to that session's stream
 * (see `EventSink`) — no reverse lookup needed.
 */
export class SseAcpClient {
  private agentProcess: AgentProcess | null = null;
  private clientApp: ClientApp | null = null;
  private clientConnection: ClientConnection | null = null;
  /**
   * Whether the ACP `initialize` handshake finished on the current connection.
   *
   * The SDK connection exists as soon as the process is spawned, so
   * `clientConnection !== null` alone is NOT "usable": `agentCapabilities`,
   * `authMethods` and the agent's session state are only known after
   * `initialize` resolves. Requests issued in that window are answered against
   * a half-initialized agent (observed with CodeBuddy: `session/list` answered
   * "method not found", auth rejections returned without `authMethods`).
   */
  private initialized = false;
  private agentCapabilities: acp.AgentCapabilities | null = null;
  /**
   * Sign-in methods advertised by the agent's `initialize` response.
   *
   * Kept because agents reject `session/*` (and prompts) with ACP `-32000`
   * while the user is signed out; the client needs the advertised methods to
   * turn that error into a usable "sign in" entry point instead of a dead end.
   */
  private authMethods: acp.AuthMethod[] | null = null;
  /**
   * Last observed sign-in state of the agent process.
   *
   * ACP has no "am I signed in?" query, and agents keep advertising their
   * `authMethods` after a successful sign-in (CodeBuddy does), so the state is
   * observed instead of asked for: an auth rejection means signed out, while a
   * successful `authenticate` — or a session operation the agent only serves
   * with a credential — means signed in. The last observation wins, and it is
   * kept across reconnects because the agent stores the credential itself.
   *
   * `false` also covers "not observed yet", which keeps the sign-in entry point
   * visible until something proves it is no longer needed.
   */
  private signedIn = false;
  private agentInfo: unknown = null;
  private configOptionsCache: acp.SessionConfigOption[] | null = null;
  /**
   * Latest `available_commands_update` from the agent. The `session/new`
   * response carries no commands, and the corresponding notification is
   * usually published before any SSE has connected (frontend connects after
   * session creation), so it is merged into the create/load/resume responses.
   */
  private availableCommandsCache: acp.AvailableCommand[] | null = null;
  private pendingPermissions: Map<string, { resolve: (outcome: any) => void; timeout: ReturnType<typeof setTimeout>; acpSessionId?: string }> = new Map();

  /**
   * Connection generation counter.
   *
   * Every connect (and every connection loss) bumps it, which invalidates all
   * session bindings that were established on the previous connection — the
   * exact semantics the old per-connection binding table provided, without
   * keeping a session registry inside the client.
   *
   * The session manager stores the generation a session was bound at, so
   * "is this ACP session hosted on the live connection?" is answered by
   * comparing numbers instead of looking up a table.
   */
  private generation = 0;

  /** Current connection generation (see `generation`). */
  get connectionGeneration(): number {
    return this.generation;
  }

  /**
   * ACP sessions with a prompt currently in flight.
   */
  private inFlightPrompts: Set<string> = new Set();

  private connectionStateListeners: Set<(connected: boolean) => void> = new Set();
  /** Guards duplicate status broadcasts from the close/process-exit double fire. */
  private notifiedConnected = false;

  private config: SseAcpClientConfig;
  private sink: EventSink;
  private connectPromise: Promise<void> | null = null;

  constructor(
    /** Logical id used for log lines only (e.g. `agent:<id>`). */
    private readonly logId: string,
    config: SseAcpClientConfig,
    sink?: EventSink,
  ) {
    this.config = config;
    this.sink = sink || getSharedEventSink();
  }

  // ==========================================================================
  // Connection lifecycle
  // ==========================================================================

  /**
   * Connect to the agent process (spawn + initialize). Serialized so
   * concurrent callers (warmup, SSE reconnect, prompt lazy-recovery) cannot
   * spawn two agent processes for the same connection.
   */
  async connect(params: { command?: string; args?: string[]; env?: Record<string, string> }): Promise<void> {
    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }
    this.connectPromise = this.connectInternal(params);
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async connectInternal(params: { command?: string; args?: string[]; env?: Record<string, string> }): Promise<void> {
    const command = params.command || this.config.agentCommand;
    const args = params.args || this.config.agentArgs;
    const env = params.env || this.config.agentEnv;

    if (!command) {
      throw new Error('No agent command configured');
    }

    // Clean up existing connection
    this.initialized = false;
    if (this.agentProcess) {
      this.agentProcess.kill();
      this.agentProcess = null;
      this.clientConnection = null;
    }

    // 1. Spawn agent process. Copilot needs a GitHub token before it can
    // answer `initialize`; give it an ephemeral one when none is configured.
    const auth = await withCopilotToken(command, args, env);
    if (auth.injected) {
      logger.log(
        `[SSE ACP Client] Injected ephemeral GitHub token for Copilot (${COPILOT_TOKEN_ENV}) (agent: ${this.logId})`,
      );
    } else if (auth.error) {
      logger.warn(
        `[SSE ACP Client] No Copilot token injected; gh auth token failed (agent: ${this.logId}): ${auth.error}`,
      );
    }
    this.agentProcess = new AgentProcess(this.logId);
    this.agentProcess.spawn({ command, args, env: auth.env });

    // 2. Create stdio-based ACP stream
    const stream = this.agentProcess.createStream();

    // 3. Create ClientApp
    this.clientApp = this.createClientApp();

    // 4. Connect to the agent
    this.clientConnection = this.clientApp.connect(stream);

    // 5. Handle connection close
    this.clientConnection.closed.then(() => {
      logger.log(`[SSE ACP Client] Connection closed for: ${this.logId}`);
      this.clientConnection = null;
      this.handleConnectionLost();
    });

    // 6. Initialize the connection (bounded so a hanging agent cannot stall warmup)
    let initResult: {
      agentInfo?: unknown;
      agentCapabilities?: acp.AgentCapabilities;
      authMethods?: acp.AuthMethod[];
    };
    try {
      initResult = await SseAcpClient.withTimeout(
        this.clientConnection.agent.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: {
            name: 'clover-agent-sse',
            version: '1.0.0',
          },
          clientCapabilities: {
            fs: {
              readTextFile: true,
              writeTextFile: true,
            },
          },
        }),
        INITIALIZE_TIMEOUT_MS,
        'initialize',
      );
    } catch (error) {
      logger.error(`[SSE ACP Client] Initialize failed for ${this.logId}:`, (error as Error).message);
      this.clientConnection = null;
      this.agentProcess?.kill();
      this.agentProcess = null;
      throw error;
    }

    logger.log(`[SSE ACP Client] Agent initialized for: ${this.logId}`);

    // 7. Store capabilities
    this.agentInfo = initResult.agentInfo ?? null;
    this.agentCapabilities = initResult.agentCapabilities ?? null;
    this.authMethods = initResult.authMethods ?? null;

    // The ACP handshake is complete: only now is the connection usable.
    this.initialized = true;

    // 8. New connection → new generation: every session bound on the previous
    // connection becomes stale and has to be resumed before use.
    this.generation++;
    this.notifiedConnected = true;
    this.notifyConnectionState(true);

    // 9. Handle process exit
    this.agentProcess.onClose(() => {
      this.clientConnection = null;
      this.handleConnectionLost();
    });
  }

  private handleConnectionLost(): void {
    this.initialized = false;
    this.agentCapabilities = null;
    this.agentInfo = null;
    this.authMethods = null;
    // Connection died: bump the generation so all session bindings on it are
    // considered stale (they are restored via session/resume on next use).
    this.generation++;
    if (this.notifiedConnected) {
      this.notifiedConnected = false;
      // The session manager publishes the `status` event to the affected
      // sessions' channels (it owns the session records); the client only
      // reports the connection state change.
      this.notifyConnectionState(false);
    }
  }

  private static async withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`ACP ${label} timed out after ${ms}ms`)), ms);
      promise.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error) => { clearTimeout(timer); reject(error); },
      );
    });
  }

  /**
   * Whether the agent connection is live and usable right now.
   *
   * Requires the ACP `initialize` handshake to have completed: the raw
   * subprocess/pipe pair alone is not enough (see `initialized`).
   */
  isConnected(): boolean {
    return this.initialized
      && this.clientConnection !== null
      && (this.agentProcess?.isRunning() ?? false);
  }

  getAgentInfo(): unknown {
    return this.agentInfo;
  }

  getAgentCapabilities(): acp.AgentCapabilities | null {
    return this.agentCapabilities;
  }

  /**
   * Sign-in methods advertised by the agent (empty when it needs no sign-in).
   *
   * The list comes from `initialize`, so it is only available while the agent
   * process is connected — which is always the case when a request is rejected
   * with an auth error.
   */
  getAuthMethods(): AgentAuthMethod[] {
    return toAgentAuthMethods(this.authMethods);
  }

  /** Last observed sign-in state; `false` also means "not observed yet". */
  get isSignedIn(): boolean {
    return this.signedIn;
  }

  /** Record that the agent served a request a signed-out user cannot make. */
  private markSignedIn(): void {
    this.signedIn = true;
  }

  // ==========================================================================
  // Callbacks (multi-listener)
  // ==========================================================================

  /**
   * Subscribe to connection state changes (true = spawned+initialized,
   * false = connection/process lost). Returns an unsubscribe function.
   */
  onConnectionState(cb: (connected: boolean) => void): () => void {
    this.connectionStateListeners.add(cb);
    return () => this.connectionStateListeners.delete(cb);
  }

  private notifyConnectionState(connected: boolean): void {
    for (const cb of this.connectionStateListeners) {
      try {
        cb(connected);
      } catch (error) {
        logger.error(`[SSE ACP Client] connection state listener error (agent: ${this.logId}):`, error);
      }
    }
  }

  // ==========================================================================
  // Event routing (agent -> session event stream)
  // ==========================================================================

  private publishToSession(acpSessionId: string, event: { type: string; payload?: any }): void {
    void this.sink
      .append(acpSessionId, { ...event, timestamp: Date.now() })
      .catch((error) => {
        logger.error(
          `[SSE ACP Client] Failed to publish event (session: ${acpSessionId}):`,
          (error as Error).message,
        );
      });
  }

  // ==========================================================================
  // ClientApp handlers (agent pushes)
  // ==========================================================================

  /**
   * Create ClientApp with handlers
   */
  private createClientApp(): ClientApp {
    const pendingPermissions = this.pendingPermissions;

    return client({ name: 'clover-agent-sse' })
      .onNotification('session/update', (ctx) => {
        // v1 schema: `session/update` params = { sessionId, update: { sessionUpdate, ... } }
        const notification = ctx.params as acp.SessionNotification;
        const sessionId = notification?.sessionId;
        const update = notification?.update;
        // Keep the config/command caches current when the agent pushes changes
        if (update?.sessionUpdate === 'config_option_update' && update.configOptions) {
          this.configOptionsCache = update.configOptions;
        }
        if (update?.sessionUpdate === 'available_commands_update' && update.availableCommands) {
          this.availableCommandsCache = update.availableCommands;
        }
        // Route the update directly to the session's own event stream
        if (sessionId) {
          this.publishToSession(sessionId, {
            type: 'session_update',
            payload: ctx.params,
          });
        } else {
          logger.warn(`[SSE ACP Client] Dropped session/update without a session id (agent: ${this.logId})`);
        }
      })
      .onRequest('session/request_permission', async (ctx) => {
        // Forward permission request to the session's channel and wait for its response
        const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
        const params = ctx.params;
        const acpSessionId = params?.sessionId;

        if (!acpSessionId) {
          logger.warn(`[SSE ACP Client] Permission request without a session id (agent: ${this.logId}); cancelling`);
          return { outcome: { outcome: 'cancelled' as const } };
        }

        logger.log(`[SSE ACP Client] Permission requested: ${requestId} (session: ${acpSessionId})`);

        this.publishToSession(acpSessionId, {
          type: 'permission_request',
          payload: {
            requestId,
            sessionId: acpSessionId,
            options: params.options,
            toolCall: params.toolCall,
          },
        });

        // Wait for the frontend response (POST /api/acp/stream/:sid, method=permission)
        const outcome = await new Promise<acp.RequestPermissionOutcome>((resolve) => {
          const timeout = setTimeout(() => {
            logger.log(`[SSE ACP Client] Permission request timed out: ${requestId}`);
            pendingPermissions.delete(requestId);
            resolve({ outcome: 'cancelled' });
          }, 5 * 60 * 1000);

          pendingPermissions.set(requestId, { resolve, timeout, acpSessionId });
        });

        logger.log(`[SSE ACP Client] Permission response: ${requestId}`, outcome);
        return { outcome };
      })
      .onRequest('fs/read_text_file', async (ctx) => {
        logger.log(`[SSE ACP Client] Read file: ${ctx.params.path}`);
        return { content: '' };
      })
      .onRequest('fs/write_text_file', async (ctx) => {
        logger.log(`[SSE ACP Client] Write file: ${ctx.params.path}`);
        return {};
      });
  }

  // ==========================================================================
  // Error mapping
  // ==========================================================================

  /**
   * Convert an agent rejection into the error the rest of the stack expects.
   *
   * An auth rejection (`-32000` / `data.category === 'auth'`) is turned into
   * {@link AgentAuthRequiredError} carrying the advertised sign-in methods, so
   * the HTTP layer and the UI can offer a login entry point. Everything else is
   * rethrown as-is (the ACP SDK's message is already meaningful).
   */
  private mapAgentError(error: unknown): Error {
    if (isAgentAuthRequired(error)) {
      // The agent just told us the credential is gone (expired token, logout
      // from its own CLI): stop claiming the agent is signed in.
      this.signedIn = false;
      return new AgentAuthRequiredError(
        this.logId,
        this.authMethods,
        (error as Error)?.message || undefined,
      );
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  // ==========================================================================
  // Inbound operations (frontend -> agent), all keyed by ACP session id
  // ==========================================================================

  /**
   * Run the agent's ACP `authenticate` handshake.
   *
   * Connection-level (no session id): the credential belongs to the agent
   * process, so one successful sign-in unblocks every session it hosts. The
   * agent is expected to drive the interactive part itself (browser / device
   * code) and resolve once the credential is stored.
   */
  async handleAuthenticate(methodId: string): Promise<any> {
    if (!this.clientConnection) {
      throw new Error('Not connected to agent');
    }

    logger.log(`[SSE ACP Client] Authenticating (agent: ${this.logId}, method: ${methodId})`);

    try {
      const result = await SseAcpClient.withTimeout(
        this.clientConnection.agent.request('authenticate', { methodId }),
        AUTHENTICATE_TIMEOUT_MS,
        'authenticate',
      );
      logger.log(`[SSE ACP Client] Authenticated (agent: ${this.logId}, method: ${methodId})`);
      this.markSignedIn();
      return result ?? {};
    } catch (error) {
      logger.error(
        `[SSE ACP Client] Authentication failed (agent: ${this.logId}, method: ${methodId}):`,
        error,
      );
      throw this.mapAgentError(error);
    }
  }

  /**
   * Handle prompt request for a specific ACP session.
   *
   * The session manager guarantees the ACP session is hosted on this
   * connection (it resumes it when the connection was replaced), so no
   * membership table is needed here.
   */
  async handlePrompt(acpSessionId: string, content: acp.ContentBlock[]): Promise<{ stopReason: string; acpSessionId: string }> {
    if (!this.clientConnection) {
      throw new Error('Not connected to agent');
    }

    const sessionId = acpSessionId;

    logger.log(`[SSE ACP Client] Sending prompt to session: ${sessionId}`);

    this.inFlightPrompts.add(sessionId);
    try {
      const result = await this.clientConnection.agent.request('session/prompt', {
        sessionId,
        prompt: content,
      });

      logger.log(`[SSE ACP Client] Prompt completed (session: ${sessionId}): ${result.stopReason}`);

      // A prompt the agent actually ran proves the credential is in place
      // (it rejects with an auth error while signed out).
      this.markSignedIn();

      return { stopReason: result.stopReason, acpSessionId: sessionId };
    } catch (error) {
      const mapped = this.mapAgentError(error);
      logger.error(`[SSE ACP Client] Prompt failed (session: ${sessionId}):`, mapped);
      // 附带 ACP session id：调用方据此把「本轮结束」事件投递到该会话的频道
      if (mapped && typeof mapped === 'object') {
        (mapped as { acpSessionId?: string }).acpSessionId = sessionId;
      }
      throw mapped;
    } finally {
      this.inFlightPrompts.delete(sessionId);
    }
  }

  /**
   * Whether a prompt is currently running for the given ACP session.
   */
  isPrompting(acpSessionId: string): boolean {
    return this.inFlightPrompts.has(acpSessionId);
  }

  /**
   * Cancel the in-flight prompt of a specific ACP session.
   */
  async handleCancel(acpSessionId: string): Promise<void> {
    if (!this.clientConnection) {
      return;
    }

    this.cancelPendingPermissions(acpSessionId);

    try {
      await this.clientConnection.agent.notify('session/cancel', {
        sessionId: acpSessionId,
      });
      logger.log(`[SSE ACP Client] Cancel sent for session: ${acpSessionId}`);
    } catch (error) {
      logger.error(`[SSE ACP Client] Failed to cancel (session: ${acpSessionId}):`, error);
    }
  }

  /**
   * Handle permission response
   */
  handlePermissionResponse(requestId: string, outcome: acp.RequestPermissionOutcome): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      logger.warn(`[SSE ACP Client] Unknown permission response: ${requestId}`);
      return;
    }

    clearTimeout(pending.timeout);
    this.pendingPermissions.delete(requestId);
    pending.resolve(outcome);
  }

  /**
   * Create a new ACP session on this connection.
   *
   * `session/new` is issued directly instead of via the SDK's session builder:
   * the builder only wraps the response in an `ActiveSession` handle whose sole
   * purpose is to tear down the SDK's own local update queue (we route
   * `session/update` notifications ourselves), so the handle would only add
   * state to dispose of.
   */
  async handleNewSession(params: { cwd?: string; mcpServers?: acp.McpServer[] }): Promise<any> {
    if (!this.clientConnection) {
      throw new Error('Not connected to agent');
    }

    const cwd = params.cwd;
    if (!cwd || !String(cwd).trim()) {
      throw new Error('cwd is required to create an ACP session');
    }

    let sessionResponse: acp.NewSessionResponse;
    try {
      sessionResponse = await this.clientConnection.agent.request('session/new', {
        cwd,
        mcpServers: params.mcpServers ?? [],
      });
    } catch (error) {
      logger.error(`[SSE ACP Client] Failed to create session (agent: ${this.logId}):`, error);
      throw this.mapAgentError(error);
    }

    logger.log(`[SSE ACP Client] Session created: ${sessionResponse.sessionId}`);
    this.markSignedIn();

    return {
      ...sessionResponse,
      // Expose the resolved cwd so the frontend can persist accurate session records.
      cwd,
      // The agent pushes available commands as a notification that may land
      // before any SSE subscriber exists (frontend connects after creation).
      availableCommands: this.availableCommandsCache ?? [],
    };
  }

  /**
   * List sessions from agent (connection-level operation).
   */
  async handleListSessions(params: { cwd?: string; cursor?: string }): Promise<any> {
    if (!this.clientConnection) {
      throw new Error('Not connected to agent');
    }

    logger.log(`[SSE ACP Client] Listing sessions (agent: ${this.logId})`);

    try {
      const result = await this.clientConnection.agent.request('session/list', {
        cwd: params.cwd,
        cursor: params.cursor,
      });

      logger.log(`[SSE ACP Client] Sessions listed (agent: ${this.logId})`);
      return result;
    } catch (error) {
      logger.error(`[SSE ACP Client] Failed to list sessions (agent: ${this.logId}):`, error);
      throw this.mapAgentError(error);
    }
  }

  /**
   * Load a session from agent (keyed by the ACP session id itself).
   */
  async handleLoadSession(acpSessionId: string, params: { cwd: string; mcpServers?: acp.McpServer[] }): Promise<any> {
    if (!this.clientConnection) {
      throw new Error('Not connected to agent');
    }

    const cwd = params.cwd;

    logger.log(`[SSE ACP Client] Loading session: ${acpSessionId}`);

    try {
      // No binding bookkeeping needed: `session/update` notifications carry
      // their own session id and are routed straight to that session's channel.
      const result = await this.clientConnection.agent.request('session/load', {
        sessionId: acpSessionId,
        cwd,
        mcpServers: params.mcpServers || [],
      });

      logger.log(`[SSE ACP Client] Session loaded: ${acpSessionId}`);
      this.markSignedIn();

      return {
        ...this.mergeConfigOptions({ sessionId: acpSessionId, ...result }),
        availableCommands: this.availableCommandsCache ?? [],
      };
    } catch (error) {
      logger.error(`[SSE ACP Client] Failed to load session ${acpSessionId}:`, error);
      throw this.mapAgentError(error);
    }
  }

  /**
   * Resume a session from agent (keyed by the ACP session id itself).
   */
  async handleResumeSession(acpSessionId: string, params: { cwd: string; mcpServers?: acp.McpServer[] }): Promise<any> {
    if (!this.clientConnection) {
      throw new Error('Not connected to agent');
    }

    // Resume is the recovery path for a session whose context was lost
    // (agent crash / connection replaced): the agent has to support it.
    const resumeCapability = this.agentCapabilities?.sessionCapabilities?.resume;
    if (resumeCapability === undefined || resumeCapability === null) {
      throw new Error('Agent does not support session resume; load the previous session from history or start a new one');
    }

    const cwd = params.cwd;

    logger.log(`[SSE ACP Client] Resuming session: ${acpSessionId}`);

    try {
      const result = await this.clientConnection.agent.request('session/resume', {
        sessionId: acpSessionId,
        cwd,
        mcpServers: params.mcpServers || [],
      });

      logger.log(`[SSE ACP Client] Session resumed: ${acpSessionId}`);
      this.markSignedIn();

      return {
        ...this.mergeConfigOptions({ sessionId: acpSessionId, ...result }),
        availableCommands: this.availableCommandsCache ?? [],
      };
    } catch (error) {
      logger.error(`[SSE ACP Client] Failed to resume session ${acpSessionId}:`, error);
      throw this.mapAgentError(error);
    }
  }

  /**
   * Delete a session from agent.
   */
  async handleDeleteSession(acpSessionId: string): Promise<void> {
    if (!this.clientConnection) {
      throw new Error('Not connected to agent');
    }

    // Check if agent supports session deletion
    const deleteCapability = this.agentCapabilities?.sessionCapabilities?.delete;
    if (deleteCapability === undefined || deleteCapability === null) {
      throw new Error('Agent does not support session deletion');
    }

    logger.log(`[SSE ACP Client] Deleting session: ${acpSessionId}`);

    try {
      await this.clientConnection.agent.request('session/delete', {
        sessionId: acpSessionId,
      });

      logger.log(`[SSE ACP Client] Session deleted: ${acpSessionId}`);
    } catch (error) {
      logger.error(`[SSE ACP Client] Failed to delete session ${acpSessionId}:`, error);
      throw this.mapAgentError(error);
    }
  }

  /**
   * Set config option on agent for an ACP session.
   */
  async handleSetConfigOption(acpSessionId: string, params: {
    configId: string;
    type: 'id' | 'boolean';
    value: string | boolean;
  }): Promise<any> {
    if (!this.clientConnection) {
      throw new Error('Not connected to agent');
    }

    logger.log(`[SSE ACP Client] Setting config option: ${params.configId} (session: ${acpSessionId})`);

    try {
      const result = await this.clientConnection.agent.request('session/set_config_option', {
        sessionId: acpSessionId,
        configId: params.configId,
        ...(params.type === 'boolean'
          ? { type: 'boolean' as const, value: params.value as boolean }
          : { type: 'id' as const, value: params.value as string }),
      });

      logger.log(`[SSE ACP Client] Config option set: ${params.configId}`);

      // Cache the complete config state so it survives session load/resume
      if (result?.configOptions) {
        this.configOptionsCache = result.configOptions;
      }

      return result;
    } catch (error) {
      logger.error(`[SSE ACP Client] Failed to set config option (session: ${acpSessionId}, config: ${params.configId}):`, error);
      throw this.mapAgentError(error);
    }
  }

  /**
   * Merge the cached (latest) config state into a session response.
   *
   * The agent may not persist config option changes to disk, so a fresh
   * `session/load` or `session/resume` can return stale `currentValue`s.
   * Overlay the cached values (from the last `set_config_option` response)
   * on top of whatever the agent returned.
   */
  private mergeConfigOptions<T extends { configOptions?: acp.SessionConfigOption[] | null }>(response: T): T {
    if (!this.configOptionsCache?.length) {
      return response;
    }
    if (!response.configOptions?.length) {
      return { ...response, configOptions: this.configOptionsCache };
    }
    const cacheById = new Map(this.configOptionsCache.map(o => [o.id, o]));
    const configOptions = response.configOptions.map(o => cacheById.get(o.id) ?? o);
    return { ...response, configOptions };
  }

  /**
   * Cancel pending permissions, optionally scoped to one ACP session.
   *
   * Public because the session manager drops a session record (e.g. the
   * session was deleted): its outstanding permission requests would otherwise
   * stay unanswered until the 5-minute timeout.
   */
  cancelPendingPermissions(acpSessionId?: string): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      if (acpSessionId !== undefined && pending.acpSessionId !== acpSessionId) {
        continue;
      }
      clearTimeout(pending.timeout);
      pending.resolve({ outcome: 'cancelled' });
      this.pendingPermissions.delete(requestId);
    }
  }

  /**
   * Disconnect and cleanup (full teardown — the process is killed).
   */
  disconnect(): void {
    this.cancelPendingPermissions();

    this.clientConnection?.close();
    this.clientConnection = null;

    this.clientApp = null;

    if (this.agentProcess) {
      this.agentProcess.kill();
      this.agentProcess = null;
    }

    this.handleConnectionLost();
  }

  /**
   * Disconnect and wait until the spawned agent process has actually exited.
   * Uninstall needs this: on Windows the executable file stays locked until
   * the child process is gone, so deleting the install dir too early fails.
   */
  async disconnectAndWait(timeoutMs = 8000): Promise<void> {
    const proc = this.agentProcess;
    this.disconnect();
    if (proc) {
      await proc.waitForExit(timeoutMs);
    }
  }
}

export default SseAcpClient;
