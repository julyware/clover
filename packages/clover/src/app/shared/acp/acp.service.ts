import { Injectable, signal, computed, inject, effect, untracked } from '@angular/core';
import { uuid } from '../uuid.util';
import {
  AcpHttpError,
  AcpSseService,
  AGENT_AUTH_REQUIRED_CODE,
  ConnectionState as SseConnectionState,
  type AgentAuthMethod,
} from './acp-sse.service';
import {
  SessionUpdate,
  PermissionRequest,
  SessionInfo,
  PromptCapabilities,
  ModelState,
  ContentBlock,
  ToolCall,
  ToolCallUpdate,
  ToolCallContent,
  Plan,
  ToolCallStatus,
  ToolKind,
  ConfigOption,
  UsageInfo,
} from './acp.model';
import type { AgentConfig, AgentStatusInfo } from './acp-agent.types';
import { LocalServerService } from '../local-server/local-server.service';
import { LayoutService } from '../../main/layout.service';
import { ACP_READ_ONLY } from './acp-readonly.token';
import { recordRecentOpenedSession } from './recent-sessions.util';
import { readCachedSelection, writeCachedRestoredSession } from './selected-project-cache.util';
import {
  CHAT_VIEWPORT_CACHE_VERSION,
  deleteCachedChatViewport,
  readCachedChatViewport,
  writeCachedChatViewport,
  type CachedChatViewport,
} from './chat-viewport-cache.util';

/**
 * Fallback wait for the server's "history replay complete" marker
 * (`session_loaded` / `session_resumed`, see `waitForReplayComplete`).
 * The marker is published right after `session/load` resolves, so it normally
 * arrives within milliseconds; this only bounds the case where an older backend
 * does not send it at all, so session switching can never hang.
 */
const REPLAY_COMPLETE_TIMEOUT_MS = 10_000;

/**
 * Picks the initial agent from the installed-agent list: the one remembered in
 * the persisted UI state when it is still installed, otherwise the first one.
 */
function pickInitialAgent(list: AgentConfig[], savedId: string | null): AgentConfig | null {
  const saved = savedId ? list.find(a => a.id === savedId) : undefined;
  return saved ?? list[0] ?? null;
}

/**
 * Display name for an agent: on Windows, npm / pnpm installs ship CLI
 * wrapper scripts (`.cmd` / `.bat` for cmd, `.ps1` for PowerShell), and a
 * probed shim may end up as the agent's name, e.g. `opencode.cmd`. Strip a
 * trailing shim extension so rows show `opencode` instead.
 */
export function stripShimExtension(name: string): string {
  return name.replace(/\.(cmd|bat|ps1)$/i, '');
}

export interface AcpMessage {
  id: string;
  role: 'user' | 'assistant' | 'thought' | 'tool_call' | 'tool_call_update' | 'error';
  content: string;
  timestamp: Date;
  // Non-text content blocks (images, audio, resources) attached to this message
  contentBlocks?: ContentBlock[];
  // For tool_call messages
  toolCallId?: string;
  toolTitle?: string;
  toolKind?: ToolKind;
  toolStatus?: ToolCallStatus;
  toolLocations?: Array<{ path: string; line?: number }>;
  toolRawInput?: unknown;
  toolRawOutput?: unknown;
  /**
   * ACP tool-call result blocks (`ToolCallUpdate.content`).
   *
   * Many agents — `opencode acp` among them — put the tool's textual result here
   * while leaving `rawOutput` empty or metadata-only, so anything that needs the
   * result payload (e.g. the RAG result extractor) must read this field.
   */
  toolContent?: ToolCallContent[];
}

export interface AcpPlan {
  planId: string;
  type: string;
  entries: Array<{
    content: string;
    priority: 'high' | 'medium' | 'low';
    status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  }>;
}

/** A pending "this agent needs a sign-in" request surfaced to the UI. */
export interface AgentAuthRequest {
  /** Public agent id (the key used by the agent list / settings). */
  agentId: string;
  /** Sign-in methods advertised by the agent; empty when it advertises none. */
  methods: AgentAuthMethod[];
}

export interface ProjectSessionInfo {
  sessionId: string;
  agentId: string;
  title?: string;
  updatedAt?: string;
  /** MCP server names bound to this session, persisted so they survive page reloads. */
  mcpServers?: string[];
  usage?: UsageInfo;
}

export interface ProjectInfo {
  name: string;
  path: string;
  type: 'project' | 'task';
  sessions: ProjectSessionInfo[];
  /** Task id — required when type='task' */
  id?: string;
  /** Task creation timestamp — required when type='task' */
  createdAt?: string;
}

export interface AcpSessionState {
  sessionId: string | null;
  isConnected: boolean;
  isConnecting: boolean;
  /** Whether the underlying agent process is connected (distinct from the SSE
   *  wrapper transport `isConnected`). False when the agent process crashed. */
  agentConnected: boolean;
  error: string | null;
  promptCapabilities?: PromptCapabilities;
  models?: ModelState;
  configOptions?: ConfigOption[];
  title?: string;
  cwd?: string;
  /** MCP server names bound to this session (survives page reload via persisted record). */
  mcpServers?: string[];
}

@Injectable({
  providedIn: 'root'
})
export class AcpService {
  private sseService = inject(AcpSseService);
  private localServerService = inject(LocalServerService);
  /** Holds the persisted agent preference (see CloverUiState). */
  private layoutService = inject(LayoutService);

  /**
   * Read-only viewer instance (see `ACP_READ_ONLY`): used by the collaboration
   * session detail panel to `session/load` another session in isolation. Such an
   * instance renders history only and must never persist local preferences.
   */
  private readonly readOnly = inject(ACP_READ_ONLY, { optional: true }) ?? false;

  /** Placeholder session title used until the agent provides its own (LLM) title. */
  private static readonly PLACEHOLDER_TITLE = 'New Session';

  readonly sessionState = signal<AcpSessionState>({
    sessionId: null,
    isConnected: false,
    isConnecting: false,
    agentConnected: false,
    error: null
  });

  readonly messages = signal<AcpMessage[]>([]);
  readonly compactCompletedMarkers = signal<Array<{ sessionId: string; afterMessageId: string }>>([]);
  readonly plans = signal<Map<string, AcpPlan>>(new Map());
  private readonly pendingCompactCommands = new Map<string, string>();

  /**
   * ACP session ids with a prompt currently in flight.
   *
   * A Set rather than a single boolean, because more than one session can run
   * at once: the server keeps driving a turn after the user switches away, so
   * "the open session is busy" and "some session is busy" are different
   * questions. Keyed by ACP session id so a sidebar row can ask about its own
   * session and only that row lights up.
   *
   * Read it as `processingSessions().has(sessionId)`. Every write installs a
   * new Set — the signal compares by reference, so mutating in place would not
   * notify anything.
   */
  readonly processingSessions = signal<ReadonlySet<string>>(new Set());

  /**
   * Convenience for the call sites whose subject is the session this panel has
   * open (chat input gating, stop button, RAG turn bookkeeping). Derived from
   * {@link processingSessions}; never written directly.
   */
  readonly isCurrentSessionProcessing = computed(() => {
    const sessionId = this.sessionState().sessionId;
    return !!sessionId && this.processingSessions().has(sessionId);
  });

  /**
   * ACP session id currently being loaded/resumed. Drives the per-row spinner in
   * the sidebar and is the single "one load at a time" guard.
   */
  readonly loadingSessionId = signal<string | null>(null);

  /** True while restoring the last selected project/session from the server. */
  readonly isRestoringPreviousSession = signal(false);

  /**
   * Set when the last load/resume/create was refused because the agent is not
   * signed in (server `code: 'agent_auth_required'`).
   *
   * Cleared as soon as the sign-in completes — the failed request is then
   * replayed automatically, so the user does not have to re-open the session.
   */
  readonly authRequired = signal<AgentAuthRequest | null>(null);

  /** True while an agent sign-in handshake is running (the agent may open a browser). */
  readonly authenticating = signal(false);

  /**
   * The request to replay after a successful sign-in (set by
   * {@link captureAgentAuth}). Never exposed: it is an implementation detail of
   * "sign in, then continue what you were doing".
   */
  private authRetry: (() => Promise<void>) | null = null;

  /**
   * True until the boot-time selection has been resolved. The read-only viewer
   * instance never boots a selection, so it starts resolved.
   */
  private readonly bootPending = signal<boolean>(!this.readOnly);
  /**
   * True once the persisted "which session was open" answer is known. Distinct
   * from {@link bootPending}: that one also stays true while the restored
   * session is still loading (which can take seconds), whereas this flag flips
   * as soon as the answer arrives.
   *
   * Only used to time the first paint: the panel picks its pane (welcome vs.
   * chat) from that answer, so revealing the shell before it is known shows a
   * chat shell that is swapped for the welcome screen a moment later — the
   * composer jumps ~400px (J2).
   */
  readonly selectionResolved = signal<boolean>(this.readOnly);

  /**
   * 启动时由选中项镜像预测本次会打开的会话 id（真实 id 要等 session/load 才绑定）。
   * 供聊天组件在首帧按它读取底部消息缓存，避免等选中流程走完才开始读。
   */
  readonly restoredSessionId = signal<string | null>(null);

  /**
   * 单槽聊天尾部缓存（见 chat-viewport-cache.util）：下次启动首帧直接渲染，
   * 后台回放完成后原地替换。切换会话后由新会话渲染结果覆盖写入。
   */
  readonly chatViewportCache = signal<CachedChatViewport | null>(null);

  /** 当前服务器的缓存预读 Promise；揭幕前等它完成，保证首帧已有缓存可用。 */
  private chatViewportCacheReady: Promise<void> = Promise.resolve();

  /** True while the selected agent's subprocess is starting and ACP initialize is in flight. */
  readonly isAgentStarting = computed(() => {
    const agentId = this.selectedAgent()?.id;
    return !!agentId && this.installedAgents().some(
      agent => agent.id === agentId && agent.status === 'starting',
    );
  });
  readonly loadingText = signal<string | null>(null);
  readonly loadingMessage = computed(() => {
    if (this.isAgentStarting()) return 'Warming up agent...';
    if (this.isRestoringPreviousSession()) return 'Restoring previous session...';
    return this.loadingText() || 'Loading...';
  });
  /**
   * True while the persisted selection is being resolved/restored, a session
   * load/resume is in flight, or the selected agent is starting.
   */
  readonly isLoading = computed(() =>
    this.bootPending()
    || this.loadingSessionId() !== null
    || this.isAgentStarting()
    || this.isRestoringPreviousSession(),
  );

  readonly processingStartTime = signal<number | null>(null);

  readonly activeTodosId = signal<string | null>(null);
  readonly activeTodosMessages = signal<AcpMessage[]>([]);
  readonly activeQuestionsMessages = signal<AcpMessage[]>([]);

  // Projects
  readonly projects = signal<ProjectInfo[]>([]);
  readonly projectsLoading = signal<boolean>(false);

  // Tasks
  readonly tasks = signal<ProjectInfo[]>([]);

  // Currently selected project path (synced from agent project selection)
  readonly selectedProjectPath = signal<string | null>(null);

  /** 正在拉取某个目录的会话列表：防止多个入口并发重复请求。 */
  private isLoadingSessions = false;

  // Session display state (persisted across panel show/hide)
  readonly showSessionHistory = signal<boolean>(true);

  /** True when no session has been opened/loaded yet (fresh start). */
  readonly isNewSession = signal<boolean>(true);

  // NOTE: there is a single session identifier in this app: `sessionState().sessionId`
  // is the agent-generated ACP session id. Nothing needs to be set again; you can directly use it to
  // perform session/load, session/delete, and other operations.

  // Model
  readonly currentModelId = signal<string | null>(null);

  // Usage
  readonly usage = signal<UsageInfo | null>(null);

  // Slash commands
  readonly availableCommands = signal<Array<{ name: string; description: string; input?: unknown }>>([]);

  /** Slash command waiting to be written into the chat input.
   *  Set by outside triggers (e.g. Settings → Appearance) and applied by every
   *  chat input instance until the user edits or sends the text. */
  readonly pendingSlashCommand = signal<string | null>(null);

  // Agent selection
  /**
   * Installed agents loaded from ~/.clover/acp.json via the backend, with
   * runtime status snapshots (AgentStatusInfo). Single source of truth shared
   * by the agent picker and the Settings → Agents page; kept fresh by the
   * global status push (`watchAgentStatus`) and `loadInstalledAgents`.
   */
  readonly installedAgents = signal<AgentStatusInfo[]>([]);
  readonly selectedAgent = signal<AgentConfig | null>(null);

  // Question answers tracking: toolCallId -> Set of submitted toolCallIds
  readonly submittedQuestions = signal<Set<string>>(new Set());

  // Whether we are replaying session history (session/load or session/resume).
  // During replay, user_message_chunk notifications are the only source of user
  // messages (unlike live prompts where the user message is added locally first).
  readonly isReplayingHistory = signal(false);

  /** Currently selected MCP server names from the chat input toolbar */
  readonly selectedMcpServers = signal<string[]>([]);

  /** Buffer for messages during history replay. Flushed to `messages` signal in one shot
   *  when replay completes, avoiding N re-renders (one per SSE event). */
  private replayBuffer: AcpMessage[] = [];

  /** Track last todos round during replay to determine final state */
  private lastTodosMessage: AcpMessage | null = null;
  private lastTodosAllCompleted: boolean = false;

  /**
   * Pending resolver for the server's "history replay complete" marker
   * (`session_loaded` / `session_resumed`). Registered right after the SSE
   * stream opens and before `session/load` / `session/resume` is issued, so the
   * marker cannot arrive before the waiter exists.
   */
  private replayCompleteWaiter: { sessionId: string; resolve: () => void } | null = null;
  private replayCompleteTimer: ReturnType<typeof setTimeout> | null = null;

  /** Whether `sessionState().title` is a local placeholder (first user message)
   *  still awaiting the agent's own (LLM) title. Cleared once an agent title is
   *  adopted via `applySessionTitle`. */
  private provisionalTitle = false;

  /** 用户在无会话状态下（New Task 页面，configOptions 由持久化文件恢复）
   *  选择的配置项，待 ensureChatSession 建立 ACP 会话后下发给 agent。 */
  private pendingConfigSelection: { configId: string; type: 'id' | 'boolean'; value: string | boolean } | null = null;

  /** Timer for the delayed agent-title refresh after a prompt completes. */
  private titleRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  readonly messageCount = computed(() => this.messages().length);
  readonly hasActiveSession = computed(() => this.sessionState().sessionId !== null);
  readonly isConnected = computed(() => this.sessionState().isConnected);
  readonly canDeleteSession = computed(() => {
    // SSE mode always allows session deletion
    return true;
  });

  readonly hasActiveQuestions = computed(() => this.activeQuestionsMessages().length > 0);

  constructor() {
    // 首帧直接按上次的选中项渲染（见 selected-project-cache.util）：
    // 否则面板先按「新会话」画出来，等 /api/projects/selected 返回后再翻一次。
    this.restoreCachedSelection();

    // 记录「下次启动会打开哪个会话」：任务会话只存在于任务记录里，
    // 单看 selected-project.json 推不出来，只能在真正打开过之后记下来。
    //
    // 只在状态明确时写：启动过程中 isNewSession 与 sessionId 会短暂错位
    //（预测「有会话」但还没 load 完），那一段既不算「已打开」也不算「已关闭」，
    // 落到镜像里就会把下一次启动的预测抹掉。
    effect(() => {
      const sessionId = this.sessionState().sessionId;
      const isNewSession = this.isNewSession();
      const booting = this.bootPending() || this.isRestoringPreviousSession();
      if (this.readOnly || booting) return;
      const key = this.selectionCacheKey();
      if (key === null) return;
      if (!isNewSession && sessionId) {
        writeCachedRestoredSession(key, sessionId);
      } else if (isNewSession && !sessionId) {
        writeCachedRestoredSession(key, null);
      }
    });

    void this.loadInstalledAgents();
    // Agent 状态推送：页面打开即收到后端全量快照与后续每次状态迁移，
    // 状态不再依赖 loadInstalledAgents 与后端 warmupAll 的赛跑结果
    // （后端 warmup 未完成时快照是 unknown，迁移完成后这里会自动更新）。
    this.sseService.watchAgentStatus((event) => this.handleAgentStatusEvent(event));
    // 会话「处理中」状态：全局流，首帧快照 + 后续增量（见 handleSessionActivityEvent）。
    this.sseService.watchSessionActivity((event) => this.handleSessionActivityEvent(event));
    effect(() => {
      const agent = this.selectedAgent();
      // 只读查看实例不得改写用户的 agent 偏好。
      // 只在真正选中某个 agent 时落盘：启动阶段 selectedAgent 还是 null，而 agent
      // 列表是异步加载的，此时写 null 会在「读取上一次选择」之前把偏好抹掉。
      if (!this.readOnly && agent) {
        this.layoutService.setSelectedAgentId(agent.id);
      }
      // 启动（effect 首次运行）与切换 agent 时，从服务端读取该 agentId
      // 持久化的 configOptions，恢复 mode/model 选择器。
      // 必须 untracked：reloadConfigOptions 会同步读 sessionState，
      // 否则 sessionState 变化会反过来触发本 effect，形成请求死循环
      untracked(() => {
        if (this.readOnly) return;
        void this.reloadConfigOptions();
      });
    });
    this.setupSseCallbacks();
  }

  /**
   * Handles the global agent-status push: a full snapshot on connect, an
   * incremental change per transition, and a removal when an agent is gone.
   */
  private handleAgentStatusEvent(event: { type: string; payload: any }): void {
    if (event.type === 'agents_status_snapshot') {
      this.mergeAgentStatuses((event.payload?.agents ?? []) as AgentStatusInfo[], false);
    } else if (event.type === 'agent_status_changed') {
      const agent = event.payload?.agent as AgentStatusInfo | undefined;
      if (agent) this.mergeAgentStatuses([agent]);
    } else if (event.type === 'agent_removed') {
      this.removeAgent(String(event.payload?.agentId ?? ''));
    }
  }

  /**
   * Applies the client-level "which sessions are processing" push.
   *
   * The session event stream is per ACP session, so a turn that finishes while
   * the user is looking at another session would never reach this view (see
   * `session-activity.ts` on the server). This stream carries every session's
   * transitions, which is what lets {@link processingSessions} stay truthful.
   *
   * The opening snapshot *replaces* the set: it comes straight from the agent's
   * own `isPrompting`, so any marker left behind by a crash or a lost
   * connection is dropped here.
   */
  private handleSessionActivityEvent(event: { type: string; payload: any }): void {
    if (event.type === 'sessions_processing_snapshot') {
      const ids = Array.isArray(event.payload?.sessionIds)
        ? (event.payload.sessionIds as unknown[]).filter((id): id is string => typeof id === 'string')
        : [];
      this.processingSessions.set(new Set(ids));
    } else if (event.type === 'session_processing_changed') {
      const sessionId = event.payload?.sessionId;
      if (typeof sessionId === 'string') {
        this.markSessionProcessing(sessionId, event.payload?.processing === true);
      }
    }
  }

  /**
   * Rebinds the whole ACP layer to the server that is currently configured
   * (`LocalServerService.serverUrl`).
   *
   * Called after the server address changed (switching to a remote server or
   * back to the local one). Everything that was bound to the previous server
   * has to be re-established:
   *
   *  - the session SSE stream (its base URL is captured on connect),
   *  - the global agent-status push (same, plus its own abort controller),
   *  - the project / task / agent lists, which are now served by another host.
   *
   * The stale session is dropped first: it lives on the old server and its
   * messages are meaningless here.
   */
  async rebindToServer(): Promise<void> {
    // Tear down the session bound to the old server.
    await this.disconnect();

    // The agent list is server-owned: the new server may expose a different
    // set, so the merged list must not survive the switch. Cleared before the
    // status stream re-subscribes, so its first snapshot lands on an empty
    // list instead of being wiped afterwards.
    const previousAgentId = this.selectedAgent()?.id;
    this.installedAgents.set([]);

    // The agent-status stream is a long-lived connection to the old server;
    // unwatch it and re-subscribe so it re-opens against the new address.
    this.sseService.unwatchAgentStatus();
    this.sseService.watchAgentStatus((event) => this.handleAgentStatusEvent(event));

    // Same for the session-activity push: the other server has its own sessions,
    // so the old markers are meaningless. Drop them and let the new snapshot
    // rebuild the set.
    this.processingSessions.set(new Set());
    this.sseService.unwatchSessionActivity();
    this.sseService.watchSessionActivity((event) => this.handleSessionActivityEvent(event));

    await this.loadInstalledAgents();

    // Fall back to another agent when the previous selection is not
    // installed on the new server. The selection itself is kept otherwise,
    // so the stored preference (localStorage) survives the switch.
    if (previousAgentId && !this.installedAgents().some(a => a.id === previousAgentId)) {
      this.selectedAgent.set(pickInitialAgent(this.installedAgents(), this.layoutService.selectedAgentId()));
    }

    await Promise.all([
      this.listProjects(),
      this.listTasks(),
    ]);
  }

  /**
   * Loads the installed-agent list from the backend (~/.clover/acp.json).
   */
  async loadInstalledAgents(): Promise<void> {
    try {
      const agents = await this.sseService.listInstalledAgents();
      // 增量合并而非整体覆盖：HTTP 响应可能晚于状态推送到达（状态流先给了
      // 更新的快照），整体 set 会把新状态冲回旧值。
      this.mergeAgentStatuses(agents as AgentStatusInfo[], false);
      if (!this.selectedAgent()) {
        this.selectedAgent.set(pickInitialAgent(this.installedAgents(), this.layoutService.selectedAgentId()));
      }
    } catch {
      // Backend unreachable: keep whatever we already have (possibly empty).
    }
  }

  /**
   * 将后端推送的 AgentStatusInfo 增量合并进 installedAgents（按 id 匹配）。
   * 内容未变化的 agent 不替换，避免无谓的 signal 写入与下游重算。
   */
  private mergeAgentStatuses(incoming: AgentStatusInfo[], acceptSameTimestamp = true): void {
    if (!incoming.length) return;
    const byId = new Map(this.installedAgents().map(a => [a.id, a]));
    let changed = false;
    for (const info of incoming) {
      const existing = byId.get(info.id);
      if (!existing) {
        byId.set(info.id, info);
        changed = true;
        continue;
      }
      if (info.lastChecked < existing.lastChecked
        || (!acceptSameTimestamp && info.lastChecked === existing.lastChecked)) {
        continue;
      }
      if (JSON.stringify(existing) !== JSON.stringify(info)) {
        byId.set(info.id, info);
        changed = true;
      }
    }
    if (changed) {
      this.installedAgents.set([...byId.values()]);
    }
  }

  /**
   * 从共享列表中移除已卸载的 agent（后端 agent_removed 推送）。
   * 若当前选中的正是被移除的 agent，回退到剩余列表的初始选择。
   */
  private removeAgent(agentId: string): void {
    if (!agentId) return;
    if (!this.installedAgents().some(a => a.id === agentId)) return;
    this.installedAgents.update(list => list.filter(a => a.id !== agentId));
    if (this.selectedAgent()?.id === agentId) {
      this.selectedAgent.set(pickInitialAgent(this.installedAgents(), this.layoutService.selectedAgentId()));
    }
  }

  /** Looks up an installed agent's config by id. */
  findInstalledAgent(agentId: string | undefined): AgentConfig | undefined {
    if (!agentId) return undefined;
    return this.installedAgents().find(a => a.id === agentId);
  }

  public getSelectedProjectInfo(selectedProjectPath: string | null): ProjectInfo | null {
    if (!selectedProjectPath) return null;
    const projects = this.projects();
    const tasks = this.tasks();
    return projects.find(p => p.path === selectedProjectPath)
      || tasks.find(t => t.path === selectedProjectPath)
      || null;
  }

  public findSessionInfo(sessionId: string, project: ProjectInfo | null): { cwd?: string; agentId?: string } {
    if (project) {
      const session = project.sessions?.find(s => s.sessionId === sessionId);
      if (session) {
        return { cwd: project.path, agentId: session.agentId };
      }
    }

    for (const project of this.projects()) {
      const session = project.sessions?.find(s => s.sessionId === sessionId);
      if (session) {
        return { cwd: project.path, agentId: session.agentId };
      }
    }

    return {};
  }

  /** 在 projects/tasks 持久化记录中查找指定 session 的信息。 */
  private findSessionRecord(sessionId: string): ProjectSessionInfo | null {
    for (const record of [...this.projects(), ...this.tasks()]) {
      const found = record.sessions?.find(s => s.sessionId === sessionId);
      if (found) return found;
    }
    return null;
  }

  private persistSessionUsage(sessionId: string, usage: UsageInfo): void {
    if (this.readOnly) return;

    const updateUsage = (record: ProjectInfo): ProjectInfo => ({
      ...record,
      sessions: (record.sessions ?? []).map(session =>
        session.sessionId === sessionId ? { ...session, usage } : session
      ),
    });
    this.projects.update(records => records.map(updateUsage));
    this.tasks.update(records => records.map(updateUsage));

    const owner = [...this.projects(), ...this.tasks()]
      .find(record => record.sessions?.some(session => session.sessionId === sessionId));
    const session = owner?.sessions.find(item => item.sessionId === sessionId);
    if (!owner || !session) {
      console.warn(`[ACP] Cannot persist usage: no project or task record for session ${sessionId}`);
      return;
    }

    void this.saveSessionToProject(owner.path, { ...session, usage });
  }

  /** 按当前 agentId 把最新 configOptions 持久化到服务端
   *  （~/.clover/agent-config.json），页面刷新后无需真实会话即可恢复选择器。
   *  写入失败静默，不影响会话流程。 */
  private persistConfigOptions(options?: ConfigOption[]): void {
    if (this.readOnly) return;
    const agentId = this.selectedAgent()?.id;
    if (!agentId || !options?.length) return;
    this.sseService.saveAgentConfig(agentId, options).catch(() => {});
  }

  /** 从服务端读取当前 agentId 持久化的 configOptions 并回填 sessionState。
   *  agent-config.json 仅对 New Task 生效（constructor effect 启动时、
   *  切换 agent 时、createNewTask 调用）；已加载/恢复的历史会话只认
   *  session/load、session/resume 返回的 configOptions。
   *  - 非 New Task 状态 → 不读取（含 await 期间进入历史会话的情况）
   *  - 拉取期间已有真实会话写入配置、或 agent 已再次切换 → 丢弃结果
   *  - 该 agent 无缓存 → 清空，避免残留上一个 agent 的配置 */
  async reloadConfigOptions(): Promise<void> {
    if (!this.isNewSession()) return;
    const agentId = this.selectedAgent()?.id;
    if (!agentId) return;
    const before = this.sessionState().configOptions;
    try {
      const options = await this.sseService.getAgentConfig(agentId);
      if (!this.isNewSession()) return;
      if (this.selectedAgent()?.id !== agentId) return;
      if (this.sessionState().configOptions !== before) return;
      const next = options?.length ? options : undefined;
      // 内容未变化时不写入，避免无意义的 signal 更新
      if (JSON.stringify(next ?? null) === JSON.stringify(before ?? null)) return;
      this.sessionState.update(s => ({
        ...s,
        configOptions: next,
      }));
    } catch {
      // 读取失败保持现状
    }
  }

  private setupSseCallbacks(): void {
    this.sseService.onSessionUpdate((update) => {
      this.handleSessionUpdate(update);
    });
    // Server-published "history replay complete" marker. Because the SSE channel
    // is ordered, this resolves only after every replay `session_update` has been
    // handled — the load/resume HTTP response cannot provide that guarantee.
    this.sseService.onSessionLoaded((payload) => {
      this.handleReplayComplete(payload);
    });
    // Resume failed (server could not replay the requested gap): the only
    // recovery is a full history reload. See `handleReplayGap`.
    this.sseService.onReplayGap((payload) => {
      this.handleReplayGap(payload);
    });
    this.sseService.onPermissionRequest((request) => {
      this.handlePermissionRequest(request);
    });

    this.sseService.onPromptComplete((stopReason, acpSessionId) => {
      const targetSessionId = acpSessionId ?? this.sessionState().sessionId;
      // 事件按 ACP session 路由，与当前视图无关：先用事件自己的 id 熄灭处理中
      // 状态，这样「切走之后才跑完」的后台会话也能正确清掉，而不只是当前会话。
      this.markSessionProcessing(targetSessionId, false);
      if (targetSessionId) {
        this.completePendingCompactCommand(targetSessionId, stopReason);
      }

      // 会话级的善后只对当前视图做：旧会话的 prompt_complete 仍可能迟到，
      // 不能让它清掉当前会话的计时、todos 与标题刷新。
      if (targetSessionId && targetSessionId !== this.sessionState().sessionId) {
        return;
      }
      this.processingStartTime.set(null);
      if (stopReason === 'end_turn') {
        this.activeTodosId.set(null);
      }
      // Agents (e.g. OpenCode) generate the session title asynchronously after
      // the turn finishes — re-check once the local title is still a placeholder.
      if (this.provisionalTitle) {
        this.scheduleTitleRefresh();
      }
    });

    this.sseService.onConnected(() => {
      this.sessionState.update(s => ({
        ...s,
        isConnected: true,
        isConnecting: false,
      }));
    });

    this.sseService.onStatus((payload) => {
      // Surface agent prompt capabilities so UI can gate image/audio/embeddedContext
      const promptCapabilities = (payload?.capabilities as { promptCapabilities?: PromptCapabilities } | null)?.promptCapabilities;
      this.sessionState.update(s => ({
        ...s,
        agentConnected: payload?.connected === true,
        promptCapabilities: promptCapabilities ?? s.promptCapabilities,
      }));
    });

    this.sseService.onError((message, source, acpSessionId, details) => {
      if (source === 'server') {
        // 同 prompt_complete：先按事件自带的 session id 清处理中状态（后台会话
        // 失败也要熄灭），再决定是否影响当前视图。
        this.markSessionProcessing(acpSessionId ?? this.sessionState().sessionId, false);
        if (acpSessionId && acpSessionId !== this.sessionState().sessionId) {
          return;
        }
        // 后端发布的服务端错误（如 prompt 失败）：sessionState 保持不变，
        // 只结束处理状态并把错误作为消息插入对话流展示。
        this.processingStartTime.set(null);
        this.appendErrorMessage(message);
        // 提示词被 agent 以「未登录」拒绝（登录态在会话中途失效）：把登录入口
        // 顶到会话头部。没有可重放的动作，重新发送即可。
        if (details?.code === AGENT_AUTH_REQUIRED_CODE) {
          const fromServer = details.agentId?.startsWith('agent:')
            ? details.agentId.slice('agent:'.length)
            : details.agentId;
          this.authRequired.set({
            agentId: this.selectedAgent()?.id || fromServer || '',
            methods: details.authMethods ?? [],
          });
          this.authRetry = null;
        }
        return;
      }
      // 连接级错误（事件流断开）：维持既有行为，标记会话断开。
      this.sessionState.update(s => ({
        ...s,
        isConnected: false,
        isConnecting: false,
        agentConnected: false,
        error: message,
      }));
    });

    this.sseService.onDisconnected(() => {
      this.sessionState.update(s => ({
        ...s,
        isConnected: false,
        isConnecting: false,
      }));
    });

    // 单消费者：会话被另一个标签页占用/接管。本页停止驱动会话，
    // 且 SSE 服务不会再自动重连（否则两个 tab 会互相抢）。
    this.sseService.onSuperseded((reason) => {
      // 本页不再驱动这个会话，但后台可能还有别的会话在跑：只摘掉当前这一个，
      // 其余标记交给全局状态流校正（这里 sessionState 还没清空，取得到 id）。
      this.markSessionProcessing(this.sessionState().sessionId, false);
      this.processingStartTime.set(null);
      this.sessionState.update(s => ({
        ...s,
        isConnected: false,
        isConnecting: false,
        error:
          reason === 'conflict'
            ? 'This session is already open in another tab. Close that tab or reload this one to take over.'
            : 'This session was taken over by another tab. This view is now read-only until you reload it.',
      }));
    });

    // Sync connection state from SSE service
    const syncState = () => {
      // 会话已被其他标签页占用/接管：错误信息由 onSuperseded 维护，
      // 不能被这里的连接状态同步覆盖掉。
      if (this.sseService.superseded()) return;

      const sseState = this.sseService.connectionState();
      const isConnected = sseState === 'connected';
      const isConnecting = sseState === 'connecting';
      const error = this.sseService.error();
      const current = this.sessionState();
      // 仅在实际变化时更新，避免每 100ms 无条件触发变更检测
      if (
        current.isConnected !== isConnected ||
        current.isConnecting !== isConnecting ||
        current.error !== error
      ) {
        this.sessionState.update(s => ({
          ...s,
          isConnected,
          isConnecting,
          error,
        }));
      }
    };

    // Watch for state changes
    setInterval(syncState, 10000);
  }

  // ============================================================================
  // Connection management
  // ============================================================================

  /**
   * Creates a fresh ACP session via a single HTTP call (agent resolved by
   * `agentId`, server returns the real ACP session id), records it in
   * sessionState, and only then opens the SSE stream (`sessionId` is known by
   * then). Notifications the agent pushes in the creation window — notably
   * `available_commands_update` — have no SSE subscriber yet, so the HTTP
   * response carries them and they are applied here.
   *
   * Also persists the new task/session records (previously handled by the SSE
   * `session_created` event, which no longer exists) before opening the stream.
   */
  async createSession(cwd?: string, mcpServers?: any[]): Promise<string> {
    const agent = this.selectedAgent();
    if (!agent?.id) {
      throw new Error('No agent selected');
    }

    // Pre-bind the MCP server selection so the persisted task/session record
    // below carries the servers that are actually being used.
    if (mcpServers?.length) {
      this.sessionState.update(s => ({ ...s, mcpServers: mcpServers as string[] }));
    }

    // A new request supersedes any pending sign-in prompt for another action.
    this.clearAgentAuth();

    // Create the ACP session first (cwd is resolved and defaulted server-side)
    let acpResult: any;
    try {
      acpResult = await this.sseService.createAcpSession(agent.id, cwd, mcpServers);
    } catch (error) {
      // A signed-out agent refuses `session/new` too: keep the request so the
      // sign-in flow can retry it, instead of losing the user's message.
      this.captureAgentAuth(error, agent.id, () => this.createSession(cwd, mcpServers).then(() => undefined));
      throw error;
    }
    const acpSessionId = acpResult?.sessionId;
    if (!acpSessionId) {
      throw new Error('Agent returned no session id');
    }

    this.sessionState.update(s => ({
      ...s,
      sessionId: acpSessionId,
      cwd: acpResult?.cwd ?? s.cwd,
      // 仅使用 session/create 返回的 configOptions
      configOptions: acpResult?.configOptions ?? s.configOptions,
    }));
    // Slash commands pushed before any SSE subscriber exists
    if (Array.isArray(acpResult?.availableCommands) && acpResult.availableCommands.length > 0) {
      this.availableCommands.set(acpResult.availableCommands);
    }
    this.persistConfigOptions(acpResult?.configOptions);

    // Remember the freshly created session so the welcome screen's "Recent"
    // list can surface it as soon as the user returns to New Task.
    if (!this.readOnly) recordRecentOpenedSession(acpSessionId);

    // Create task/session records while the isNewSession flag is still intact
    await this.persistNewSessionRecords(acpSessionId);
    // Reset isNewSession after task/session creation logic has read it
    this.isNewSession.set(false);

    // Open the event stream after the ACP session exists. Brand-new session:
    // there is no history to resume from, so never send a cursor.
    await this.sseService.connect(acpSessionId, agent.id, { resume: false, takeover: true });

    return acpSessionId;
  }

  /**
   * Persists a brand-new session's task (no project selected) or project
   * session record, and marks it as the selected session.
   *
   * Previously ran inside the SSE `session_created` callback; the event no
   * longer exists (creation results now arrive in the HTTP response), so this
   * runs directly after `session/create` returns.
   */
  private async persistNewSessionRecords(acpSessionId: string): Promise<void> {
    // Create task (task creation = isNewSession && no selected project)
    if (this.isNewSession() && !this.selectedProjectPath()) {
      const title = this.sessionState().title || 'New Task';
      const agentId = this.selectedAgent()?.id || 'opencode';
      const cwd = this.sessionState().cwd || '';
      const mcpServers = this.sessionState().mcpServers;
      if (cwd) {
        const taskId = cwd.replace(/\\/g, '/').split('/').pop() || '';
        const newTask: ProjectInfo = {
          name: title,
          path: cwd,
          type: 'task',
          sessions: [{ sessionId: acpSessionId, agentId, title, ...(mcpServers?.length ? { mcpServers } : {}) }],
          id: taskId,
        }
        this.tasks.update(list => [
          newTask,
          ...list.filter(t => t.id !== taskId),
        ]);

        if (taskId) {
          try {
            const result = await this.sseService.addProject(newTask);
            // createdAt 由服务端生成，回填本地状态，保证前后端一致
            const createdAt = result?.task?.createdAt;
            if (createdAt) {
              this.tasks.update(list => list.map(t =>
                t.id === taskId ? { ...t, createdAt } : t
              ));
            }
            await this.saveSelectedProject(cwd);
            await this.saveSelectedSessionId(acpSessionId);
          } catch (err) {
            console.error('[ACP] Failed to create task:', err);
          }
        }
      }
    }

    // Create session record (moved from acp-chat-input sendMessage)
    if (this.isNewSession()) {
      const cwd = this.sessionState().cwd || '';
      const agentId = this.selectedAgent()?.id || 'opencode';
      const mcpServers = this.sessionState().mcpServers;

      const project = this.projects().find(p => p.path === cwd);
      if (project) {
        const record: ProjectSessionInfo = {
          sessionId: acpSessionId,
          agentId,
          title: this.sessionState().title || 'New session',
          ...(mcpServers?.length ? { mcpServers } : {}),
        };
        // updatedAt 由服务端生成，回传后用于本地状态，避免前端自取时间
        const result = await this.saveSessionToProject(cwd, record);
        const saved = result?.session ? { ...record, ...result.session } : record;
        // 本地同步 upsert，新会话立即出现在侧边栏，无需等待 listProjects 刷新
        this.projects.update(list => list.map(p =>
          p.path === cwd
            ? { ...p, sessions: [...(p.sessions || []).filter(s => s.sessionId !== acpSessionId), saved] }
            : p
        ));
        await this.saveSelectedSessionId(acpSessionId);
      }
    }
  }

  /**
   * Ensures an active ACP session id exists before chatting.
   *
   * When `sessionState().sessionId` is already set, the ACP session exists
   * (freshly created, or loaded/resumed from history) — it must NOT be
   * re-created: `session/new` would throw away the loaded context. The backend
   * lazily recovers a crashed agent via resume, keyed by the same session id.
   *
   * Only when no session id is known (fresh New Task) is a session created.
   */
  async ensureChatSession(cwd?: string, mcpServers?: any[]): Promise<void> {
    if (this.sessionState().sessionId) {
      // 已有会话：mcpServers 无法事后重绑，仅记录进 state 供保存记录时使用
      if (mcpServers?.length) {
        this.sessionState.update(s => ({ ...s, mcpServers: mcpServers as string[] }));
      }
      await this.applyPendingConfigSelection();
      return;
    }
    await this.createSession(cwd, mcpServers);
    await this.applyPendingConfigSelection();
  }

  /**
   * Submits a full turn (text + content blocks) from outside the chat input box.
   *
   * Used by panels that drive the agent on the user's behalf — currently the RAG
   * knowledge base, which asks the agent to invoke `index_document` / `search` /
   * `list_documents` / `delete_document` on the configured RAG MCP server. The
   * frontend deliberately has no MCP client of its own; the agent is the executor.
   *
   * Unlike `AcpChatInputComponent.sendMessage`, the blocks are built by the caller
   * rather than read from the chat input's local `attachments` signal, so this can
   * be called while the chat input is unmounted (e.g. from a manager modal).
   */
  async submitPrompt(text: string, blocks: ContentBlock[] = []): Promise<void> {
    const content: ContentBlock[] = [];
    if (text) {
      content.push({ type: 'text', text });
    }
    content.push(...blocks);

    this.pendingSlashCommand.set(null);
    this.addUserMessage(text, blocks.length > 0 ? blocks : undefined);

    await this.ensureChatSession(
      this.selectedProjectPath() || undefined,
      this.effectiveMcpServers(),
    );
    await this.sendPrompt(content);
  }

  /**
   * MCP server names to hand to the next `session/new`.
   *
   * Empty array means "no MCP servers" — the caller omits the payload entirely so
   * the agent keeps its own defaults rather than being handed an explicit empty list.
   */
  private effectiveMcpServers(): string[] | undefined {
    const names = Array.from(new Set(this.selectedMcpServers()));
    return names.length > 0 ? names : undefined;
  }

  /** Adds MCP server names to the session-level selection (idempotent). */
  attachMcpServers(names: string[]): void {
    this.selectedMcpServers.update(current => {
      const next = new Set(current);
      for (const name of names) {
        if (name) next.add(name);
      }
      return Array.from(next);
    });
  }

  /**
   * Adds or removes one session in {@link processingSessions}.
   *
   * No-op when the state already matches, so late/duplicate events do not churn
   * the signal (and cannot wipe another session's marker).
   */
  private markSessionProcessing(sessionId: string | null | undefined, processing: boolean): void {
    if (!sessionId) return;
    const current = this.processingSessions();
    if (current.has(sessionId) === processing) return;
    const next = new Set(current);
    if (processing) next.add(sessionId);
    else next.delete(sessionId);
    this.processingSessions.set(next);
  }

  async sendPrompt(content: ContentBlock[]): Promise<void> {
    const sessionId = this.sessionState().sessionId;
    if (!sessionId) {
      throw new Error('No active session');
    }

    this.processingStartTime.set(Date.now());
    this.markSessionProcessing(sessionId, true);

    // 会话标题占位：使用固定文案；agent 下发正式标题
    // （session_info_update 或 session/list）后由 applySessionTitle 覆盖
    if (!this.sessionState().title) {
      this.provisionalTitle = true;
      this.sessionState.update(s => ({ ...s, title: AcpService.PLACEHOLDER_TITLE }));
    }

    await this.sseService.sendPrompt(sessionId, content);
  }

  markCompactCommandPending(messageId: string): void {
    const sessionId = this.sessionState().sessionId;
    if (!sessionId) {
      throw new Error('Cannot track compact command without an active session');
    }
    this.pendingCompactCommands.set(sessionId, messageId);
  }

  clearCompactCommandPending(messageId: string): void {
    for (const [sessionId, pendingMessageId] of this.pendingCompactCommands) {
      if (pendingMessageId === messageId) {
        this.pendingCompactCommands.delete(sessionId);
      }
    }
  }

  private completePendingCompactCommand(sessionId: string, stopReason: string): void {
    const messageId = this.pendingCompactCommands.get(sessionId);
    if (!messageId) return;
    this.pendingCompactCommands.delete(sessionId);
    if (stopReason !== 'end_turn') return;

    this.compactCompletedMarkers.update(markers => [...markers, { sessionId, afterMessageId: messageId }]);

    const isCurrentSession = sessionId === this.sessionState().sessionId;
    const previousUsage = isCurrentSession ? this.usage() : this.findSessionRecord(sessionId)?.usage;
    const resetUsage: UsageInfo = { ...(previousUsage ?? {}), used: 0 };
    if (isCurrentSession) {
      this.usage.set(resetUsage);
    }
    this.persistSessionUsage(sessionId, resetUsage);
  }

  // ============================================================================
  // Session title synchronization
  // ============================================================================

  /**
   * Sets a fixed placeholder title for a brand-new session. The placeholder is
   * provisional: it is replaced once the agent provides its own (LLM-generated)
   * title via `session_info_update` or `session/list`.
   */
  setProvisionalTitle(): void {
    this.provisionalTitle = true;
    this.sessionState.update(s => ({ ...s, title: AcpService.PLACEHOLDER_TITLE }));
  }

  /**
   * Adopts an agent/LLM-provided title for a session. Agent titles always win
   * over local placeholders. Updates: the header (when the session is active),
   * every local project/task record containing the session, and the persisted
   * `projects.json`/`tasks.json` (backend save-session upserts).
   */
  async applySessionTitle(sessionId: string, title: string): Promise<void> {
    const next = title.trim();
    if (!sessionId || !next) return;

    if (this.sessionState().sessionId === sessionId) {
      this.provisionalTitle = false;
      if (this.sessionState().title !== next) {
        this.sessionState.update(s => ({ ...s, title: next }));
      }
    }

    // 补偿性更新：在 owner 查找之前无条件立即同步本地 project/task 记录中
    // 该 session 的标题，UI 无需等待后端刷新即可反映新标题
    //（替代原 sessions 列表的即时更新）
    // updatedAt 不在此处生成：先只更新标题，服务端返回后再用服务端时间补齐排序字段。
    const updateTitle = (list: ProjectInfo[], updatedAt?: string): ProjectInfo[] =>
      list.map(item => {
        if (!item.sessions?.some(s => s.sessionId === sessionId)) return item;
        return {
          ...item,
          name: item.type === 'task' ? next : item.name,
          sessions: item.sessions.map(s =>
            s.sessionId === sessionId
              ? { ...s, title: next, ...(updatedAt ? { updatedAt } : {}) }
              : s
          ),
        };
      });
    this.projects.update(list => updateTitle(list));
    this.tasks.update(list => updateTitle(list));

    // Locate the owning project/task record: match by session id first,
    // fall back to the current cwd.
    const hasSession = (r: ProjectInfo) => r.sessions?.some(s => s.sessionId === sessionId);
    const cwd = this.sessionState().cwd || this.selectedProjectPath() || '';
    const owner =
      this.projects().find(hasSession) ??
      this.tasks().find(hasSession) ??
      this.projects().find(p => p.path === cwd) ??
      this.tasks().find(t => t.path === cwd) ??
      null;
    if (!owner) return;

    const agentId =
      owner.sessions?.find(s => s.sessionId === sessionId)?.agentId ||
      this.selectedAgent()?.id || 'opencode';
    const existingMcpServers =
      owner.sessions?.find(s => s.sessionId === sessionId)?.mcpServers;

    // updatedAt 由服务端生成，回传后用于本地状态，避免前端自取时间
    const result = await this.saveSessionToProject(owner.path, {
      sessionId,
      agentId,
      title: next,
      ...(existingMcpServers?.length ? { mcpServers: existingMcpServers } : {}),
    });
    const updatedAt = result?.session?.updatedAt;
    if (updatedAt) {
      this.projects.update(list => updateTitle(list, updatedAt));
      this.tasks.update(list => updateTitle(list, updatedAt));
    }
  }

  /** Delays the agent-title fetch — agents generate titles asynchronously
   *  after the turn completes, so a short delay avoids racing the write. */
  private scheduleTitleRefresh(delayMs = 1500): void {
    if (this.titleRefreshTimer) clearTimeout(this.titleRefreshTimer);
    this.titleRefreshTimer = setTimeout(() => {
      this.titleRefreshTimer = null;
      void this.refreshAgentTitle();
    }, delayMs);
  }

  /** Pulls the agent's session list and adopts its title for the current
   *  session when it differs from the local placeholder. Keeps the placeholder
   *  (and retries on the next prompt_complete) if the agent has none yet. */
  private async refreshAgentTitle(): Promise<void> {
    if (!this.provisionalTitle) return;
    const acpSessionId = this.sessionState().sessionId;
    if (!acpSessionId) return;

    const cwd = this.sessionState().cwd || this.selectedProjectPath() || undefined;
    try {
      const agentId = this.selectedAgent()?.id || 'opencode';
      const result = await this.sseService.listSessions(agentId, cwd);
      const list: SessionInfo[] = result?.sessions ?? [];
      const found = list.find(s => s.sessionId === acpSessionId);
      if (found?.title?.trim()) {
        await this.applySessionTitle(acpSessionId, found.title);
      }
    } catch (error) {
      console.warn('[ACP] Failed to refresh agent session title:', error);
    }
  }

  /**
   * Adds a user message to the messages list immediately for instant visual feedback.
   * Called by the chat input component before the async session creation / prompt send.
   */
  addUserMessage(content: string, contentBlocks?: ContentBlock[]): string {
    const id = uuid();
    this.messages.update(msgs => [...msgs, {
      id,
      role: 'user',
      content,
      contentBlocks,
      timestamp: new Date()
    }]);
    return id;
  }

  async cancel(): Promise<void> {
    const sessionId = this.sessionState().sessionId;
    if (sessionId) {
      await this.sseService.cancel(sessionId);
    }
    // 只清这一个会话：别的会话仍在跑，不应被一起熄灭。
    this.markSessionProcessing(sessionId, false);
  }

  async disconnect(): Promise<void> {
    if (this.titleRefreshTimer) {
      clearTimeout(this.titleRefreshTimer);
      this.titleRefreshTimer = null;
    }
    // Drop any in-flight replay-complete waiter: the session is going away, so a
    // late marker must not resolve a stale wait.
    this.clearReplayCompleteWaiter();
    this.provisionalTitle = false;
    this.sseService.disconnect();
    this.sessionState.set({
      sessionId: null,
      isConnected: false,
      isConnecting: false,
      agentConnected: false,
      error: null
    });
    this.messages.set([]);
    this.replayBuffer = [];
    this.plans.set(new Map());
    this.usage.set(null);
    this.availableCommands.set([]);
    this.activeTodosId.set(null);
    // Unanswered questions belong to the session that just went away; keeping
    // them would leave hasActiveQuestions() true and the chat textarea disabled.
    this.activeQuestionsMessages.set([]);
    this.activeTodosMessages.set([]);
    // 「处理中」标记不在这里清：断开的是**当前视图**，不是那些 prompt 本身。
    // 点 New Task / 切 agent 之后后台会话仍在跑，侧边栏那一行必须继续转；
    // 各会话的真实状态由全局快照与增量事件校正。
    // 新视图也不会被残留标记卡住：isCurrentSessionProcessing 以 sessionState()
    // 的 sessionId 为准（上面刚置空），而新会话拿到的是全新 id。
    this.processingStartTime.set(null);
  }

  /**
   * Marks the persisted selection as unknown again (boot, or after rebinding to
   * another server). Keeps `isLoading` true until {@link finishBoot} runs, so the
   * panel shows a loading state instead of a welcome screen that is about to be
   * replaced by the restored session.
   */
  beginBoot(): void {
    this.bootPending.set(true);
    this.selectionResolved.set(false);
  }

  /**
   * Marks the persisted selection as resolved. Idempotent; a session load that is
   * still in flight keeps `isLoading` true through `loadingSessionId`.
   */
  finishBoot(): void {
    this.bootPending.set(false);
  }

  // ============================================================================
  // Session history
  // ============================================================================

  /**
   * 加载某个工作目录下的会话列表（跨所有已安装 agent 聚合）。
   *
   * 带重入守卫：多个入口（Agent 面板点项目、content-first 的懒加载 effect、
   * 内容区选文件夹）可能同时请求同一目录，避免重复拉取。
   */
  async loadSessionsForProject(cwd: string): Promise<void> {
    if (this.isLoadingSessions) return;
    this.isLoadingSessions = true;
    try {
      await this.listSessionsFromAllAgents(cwd);
    } finally {
      this.isLoadingSessions = false;
    }
  }

  async listSessionsFromAllAgents(cwd?: string): Promise<void> {
    try {
      const targetCwd = cwd || undefined;
      if (!targetCwd) {
        return;
      }

      // 聚合一次调用：服务端逐个 agent create/connect/list/清理
      let agents = this.installedAgents();
      if (agents.length === 0) {
        await this.loadInstalledAgents();
        agents = this.installedAgents();
      }
      if (agents.length === 0) return;
      const result = await this.sseService.listAllSessions(targetCwd, agents);
      const allSessions: SessionInfo[] = result?.sessions ?? [];

      if (cwd) {
        const existingProject = this.projects().find(p => p.path === cwd);
        const existingRecords = new Map(
          (existingProject?.sessions || []).map(s => [`${s.sessionId}:${s.agentId}`, s])
        );

        for (const session of allSessions) {
          const agentId = (session as any).agentId;
          const key = `${session.sessionId}:${agentId}`;
          const record = existingRecords.get(key);

          if (record) {
            // 已有记录：agent 返回的标题发生变化（如首轮后 LLM 生成）时回写
            const agentTitle = session.title?.trim();
            if (agentTitle && agentTitle !== record.title) {
              try {
                await this.applySessionTitle(session.sessionId, agentTitle);
                record.title = agentTitle;
              } catch (error) {
                console.warn('[ACP] Failed to refresh session title:', session.sessionId, error);
              }
            }
            continue;
          }

          try {
            // updatedAt 透传 agent 上报的最后活跃时间（属于外部事实，
            // 前端不自取时间）；agent 未提供时由服务端生成。
            await this.sseService.saveSessionToProject(cwd, {
              sessionId: session.sessionId,
              agentId,
              title: session.title || `Session ${session.sessionId.substring(0, 8)}`,
              ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
            });
            existingRecords.set(key, { sessionId: session.sessionId, agentId, title: session.title });
          } catch (error) {
            console.error('[ACP] Failed to persist session:', session.sessionId, error);
          }
        }

        // 持久化完成后刷新，使新记录的会话进入 projects() 列表
        await this.listProjects();
      }
    } catch (error) {
      console.warn('[ACP] Failed to list sessions from all agents:', (error as Error).message || error);
    }
  }

  // ============================================================================
  // 项目管理
  // ============================================================================

  async listProjects(): Promise<void> {
    this.projectsLoading.set(true);
    try {
      const result = await this.sseService.listProjects();
      this.projects.set(result?.projects ?? []);
    } catch (error) {
      console.error('[ACP] Failed to list projects:', error);
    } finally {
      this.projectsLoading.set(false);
    }
  }

  async listTasks(): Promise<void> {
    try {
      const result = await this.sseService.listTasks();
      this.tasks.set(result?.tasks ?? []);
    } catch (error) {
      console.error('[ACP] Failed to list tasks:', error);
    }
  }

  async listAll(): Promise<void> {
    await Promise.all([this.listProjects(), this.listTasks()]);
  }

  async addProject(name: string, path: string): Promise<void> {
    try {
      await this.sseService.addProject({ name, path, type: 'project' });
    } catch (error) {
      console.error('[ACP] Failed to add project:', error);
      throw error;
    }
    await this.listProjects();
  }

  async deleteProject(path: string): Promise<void> {
    const project = this.projects().find(p => p.path === path);
    try {
      await this.sseService.deleteProject(path, project?.type || 'project');
    } catch (error) {
      console.error('[ACP] Failed to delete project:', error);
      throw error;
    }
    await this.listProjects();
  }

  /**
   * 持久化会话记录到项目/任务。
   *
   * 返回后端响应，其中 `session.updatedAt` 为服务端盖章的时间戳，
   * 调用方可用它回写本地状态，保证前后端一致。
   */
  async saveSessionToProject(projectPath: string, session: ProjectSessionInfo): Promise<any> {
    // 只读查看实例不得写入项目/任务记录
    if (this.readOnly) return undefined;
    try {
      return await this.sseService.saveSessionToProject(projectPath, session);
    } catch (error) {
      console.error('[ACP] Failed to save session to project:', error);
      return undefined;
    }
  }

  async deleteSessionFromProject(projectPath: string, sessionId: string): Promise<void> {
    try {
      await this.sseService.deleteSessionFromProject(projectPath, sessionId);
      // 删除成功后清掉单槽缓存里属于这个会话的那份，别让已删会话的尾部再被恢复。
      this.deleteChatViewportCacheForSession(sessionId);
      await this.listProjects();
    } catch (error) {
      console.error('[ACP] Failed to delete session from project:', error);
    }
  }

  /**
   * Seeds the selection signals from the local mirror of
   * `selected-project.json`, so the composer and the panel paint their final
   * shape on the very first frame instead of flipping once the endpoint
   * answers. Also used after switching servers, which has its own selection.
   *
   * The server stays authoritative: {@link hydrateSelection} overwrites these
   * values as soon as the answer arrives.
   */
  restoreCachedSelection(): void {
    // 切服务器后旧基线作废，等 hydrateSelection 的 getSelectedProject() 重建。
    this.persistedSelection = null;
    if (this.readOnly) return;
    const key = this.selectionCacheKey();
    if (key === null) return;
    const cached = readCachedSelection(key);
    this.selectedProjectPath.set(cached?.selectedProject ?? null);
    this.isNewSession.set(!cached?.restoredSessionId);
    this.restoredSessionId.set(cached?.restoredSessionId ?? null);
    // 聊天尾部缓存与选中项同一个 serverKey：先清掉旧服务器的，再异步读取当前这一槽。
    this.chatViewportCache.set(null);
    this.chatViewportCacheReady = this.preloadChatViewportCache();
  }

  /** 等当前服务器的聊天尾部缓存预读完成（本地 IndexedDB，通常几毫秒）。 */
  whenChatViewportCacheReady(): Promise<void> {
    return this.chatViewportCacheReady;
  }

  private preloadChatViewportCache(): Promise<void> {
    const key = this.selectionCacheKey();
    if (key === null) {
      this.chatViewportCache.set(null);
      return Promise.resolve();
    }
    return readCachedChatViewport(key)
      .then(record => {
        // 预读期间又切了服务器：迟到的旧结果直接丢弃。
        if (this.selectionCacheKey() !== key) return;
        this.chatViewportCache.set(record);
      })
      .catch(() => {
        // 缓存读不出来就当没有缓存，首屏仍走正常加载态。
      });
  }

  /** 覆盖写入当前会话的聊天尾部缓存（单槽，只保留最近渲染的这一份）。 */
  saveChatViewportCache(entry: {
    sessionId: string;
    startIndex: number;
    totalGroups: number;
    groups: CachedChatViewport['groups'];
    viewportHeight: number;
  }): void {
    if (this.readOnly) return;
    const key = this.selectionCacheKey();
    if (key === null) return;
    const record: CachedChatViewport = {
      version: CHAT_VIEWPORT_CACHE_VERSION,
      serverKey: key,
      savedAt: Date.now(),
      ...entry,
    };
    this.chatViewportCache.set(record);
    void writeCachedChatViewport(record);
  }

  /** 会话删除成功后清理槽位；只有缓存正属于被删会话时才清。 */
  deleteChatViewportCacheForSession(sessionId: string): void {
    if (this.readOnly) return;
    const key = this.selectionCacheKey();
    if (key === null) return;
    const cached = this.chatViewportCache();
    if (cached && cached.serverKey === key && cached.sessionId === sessionId) {
      this.chatViewportCache.set(null);
    }
    void deleteCachedChatViewport(key, sessionId);
  }

  /**
   * Mirror key of the current server: the configured address, empty for the
   * built-in local server. Deliberately not {@link LocalServerService.getBaseUrl} —
   * the desktop shell reports that origin asynchronously, so it is not stable
   * enough to key a store that is read before the first frame.
   */
  private selectionCacheKey(): string | null {
    if (typeof window === 'undefined') return null;
    return this.localServerService.serverUrl;
  }

  /**
   * 启动时从服务端读到的选中项。刷新流程先读这份基线，后续保存据此判断
   * project / sessionId 是否真的变了，没变就不回写 selected-project.json。
   */
  private persistedSelection: { selectedProject: string | null; selectedSessionId: string | null } | null = null;

  async getSelectedProject(): Promise<{ selectedProject: string | null; selectedSessionId: string | null }> {
    const selection = await this.sseService.getSelectedProject();
    this.persistedSelection = selection;
    return selection;
  }

  async saveSelectedProject(selectedProject: string | null): Promise<void> {
    this.selectedProjectPath.set(selectedProject);
    // 端点整体覆盖文件，不传 sessionId 即表示清空。
    await this.persistSelectionIfChanged(selectedProject, null);
  }

  async saveSelectedSessionId(sessionId: string | null): Promise<void> {
    await this.persistSelectionIfChanged(this.selectedProjectPath(), sessionId);
  }

  /** 与启动读取（或上一次成功写入）的基线比对，值未变化时跳过请求。 */
  private async persistSelectionIfChanged(
    selectedProject: string | null,
    selectedSessionId: string | null,
  ): Promise<void> {
    const known = this.persistedSelection;
    if (known && known.selectedProject === selectedProject && known.selectedSessionId === selectedSessionId) return;
    await this.sseService.saveSelectedProject(selectedProject, selectedSessionId);
    this.persistedSelection = { selectedProject, selectedSessionId };
  }

  // ============================================================================
  // 任务管理
  // ============================================================================

  async deleteTask(id: string): Promise<void> {
    const task = this.tasks().find(t => t.id === id);
    if (!task) return;
    try {
      // 先删除任务下的所有会话（连同 agent 侧的 ACP 会话），再删除任务记录。
      // 单个会话删除失败不阻断任务删除，保证任务始终能从列表移除。
      for (const session of task.sessions ?? []) {
        if (!session.sessionId) continue;
        try {
          await this.deleteSession(session.sessionId, session.agentId);
        } catch (error) {
          console.error('[ACP] Failed to delete task session:', session.sessionId, error);
        }
      }
      await this.sseService.deleteProject(task.path, 'task', id);
      await this.listTasks();
      // 任务记录删除后，连同其工作目录文件夹一并删除（默认工作目录位于 ~/.clover/<时间戳>）
      await this.deleteTaskWorkspace(task.path);
    } catch (error) {
      console.error('[ACP] Failed to delete task:', error);
      throw error;
    }
  }

  /**
   * 递归删除任务对应的工作目录文件夹。
   * 删除失败只记录日志，不影响任务删除结果。
   */
  private async deleteTaskWorkspace(workspacePath?: string): Promise<void> {
    const target = workspacePath?.trim();
    if (!target || this.isUnsafeWorkspacePath(target)) return;
    try {
      await this.localServerService.deleteFile(target);
    } catch (error) {
      console.error('[ACP] Failed to delete task workspace:', target, error);
    }
  }

  /**
   * 判断路径是否属于不可删除的危险目录（空路径或文件系统根目录），
   * 避免误删整盘。
   */
  private isUnsafeWorkspacePath(target: string): boolean {
    // 去掉尾部斜杠后：'/' 会归一化为空串，'C:' / 'C:/' 作为盘符根
    const normalized = target.replace(/\\/g, '/').replace(/\/+$/, '');
    return !normalized || /^[a-zA-Z]:$/.test(normalized);
  }

  async switchAgent(agentId: string, cwd?: string): Promise<void> {
    const agent = this.findInstalledAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }

    // 已是当前 agent（且会话存在）→ 无需切换；selectedAgent 只在
    // switchAgent 内变化，因此它与「当前会话所属 agent」始终一致。
    if (this.selectedAgent()?.id === agentId) {
      return;
    }

    if (this.sessionState().sessionId) {
      this.disconnect();
    }

    this.selectedAgent.set(agent);
  }

  async loadSession(sessionId: string, cwd?: string, agentId?: string, mcpServers?: string[]): Promise<void> {
    // Own the whole load window (agent switch + state reset + history replay) so
    // the sidebar spinner and the "one load at a time" guard cover all of it,
    // and a failure in any phase cannot leave the panel spinning forever.
    this.clearAgentAuth();
    this.loadingSessionId.set(sessionId);
    try {
      await this.loadSessionInternal(sessionId, cwd, agentId, mcpServers);
    } catch (error) {
      // Signed-out agent: remember this exact request so a successful sign-in
      // can replay it (and open the session the user actually wanted).
      this.captureAgentAuth(error, agentId, () => this.loadSession(sessionId, cwd, agentId, mcpServers));
      throw error;
    } finally {
      this.loadingText.set(null);
      this.loadingSessionId.set(null);
    }
  }

  /** @see loadSession */
  private async loadSessionInternal(sessionId: string, cwd?: string, agentId?: string, mcpServers?: string[]): Promise<void> {
    // Phase 1: Switch agent if needed
    if (agentId && agentId !== this.selectedAgent()?.id) {
      this.loadingText.set('Switching agent...');
      await this.switchAgent(agentId, cwd);
    }

    // Phase 2: Reset state
    this.loadingText.set('Preparing session...');
    this.messages.set([]);
    this.replayBuffer = [];
    this.plans.set(new Map());
    this.activeTodosId.set(null);
    this.activeTodosMessages.set([]);
    this.activeQuestionsMessages.set([]);
    this.isNewSession.set(false);
    this.provisionalTitle = false;
    // 切换会话不再清除「处理中」状态：标记是按 session 存的，旧会话在后台
    // 继续跑时必须保持点亮（侧边栏那一行仍然要转）。目标会话的真实状态由
    // Phase 4 的 result.prompting 校正；这里只重置当前视图的计时。
    this.processingStartTime.set(null);
    // 会话标题：从项目/任务记录取回；记录存在但无标题时清空，避免残留上一个会话的标题
    const loaded = this.findSessionRecord(sessionId);
    this.usage.set(loaded?.usage ?? null);
    if (loaded) {
      this.sessionState.update(s => ({ ...s, title: loaded.title }));
    }
    // MCP servers bound to this session: prefer the persisted value (survives page reloads),
    // fall back to the caller-supplied argument.
    const persistedMcpServers = loaded?.mcpServers;
    const resolvedAgentId = this.selectedAgent()?.id || 'opencode';

    // Phase 3+4: 绑定目标会话并加载历史。sessionState().sessionId 即 ACP session id。
    // isReplayingHistory 必须在 connect 之前置位：SSE 建立期间服务端可能已
    // 触发恢复分支（ensureAgentSession → resume）并开始回放，这些事件同样
    // 要进 replayBuffer，而不是被当作实时消息处理（回放外的 user chunk 会被忽略）。
    this.loadingText.set('Connecting to server...');
    this.sessionState.update(s => ({ ...s, sessionId, isConnecting: true, isConnected: false }));
    this.isReplayingHistory.set(true);
    try {
      // connect 现在等到 SSE onopen 才 resolve（后端订阅已就绪），随后才发
      // session/load —— load 期间 agent 回放的历史通知不会丢失。
      // `agentId` 供服务端在记录缺失时（后端重启）兜底建立会话记录。
      // load/resume 会通过 agent 完整回放历史，不能同时带续传游标，
      // 否则补发的增量会和历史重复。
      await this.sseService.connect(sessionId, resolvedAgentId, { resume: false, takeover: false });

      // 注册「回放结束」等待器：必须在发起 load 之前完成注册（同一微任务内），
      // 否则服务端标记可能先于等待器到达而被丢弃。
      const replayComplete = this.waitForReplayComplete(sessionId);

      // Phase 4: Load session history
      this.loadingText.set('Loading session history...');
      const result = await this.sseService.loadSession(
        sessionId, resolvedAgentId, cwd || undefined, persistedMcpServers ?? mcpServers,
      );

      // 该会话在服务端可能仍有一轮 prompt 在跑（例如切走又切回）：
      // 恢复处理中状态，等待它真正的 prompt_complete。
      // 服务端的 prompting 是权威值，同时也用它清掉可能残留的标记。
      this.markSessionProcessing(sessionId, !!result?.prompting);
      if (result?.prompting) {
        this.processingStartTime.set(Date.now());
      }
      this.sessionState.update(s => ({
        ...s,
        isConnected: true,
        isConnecting: false,
        cwd: cwd ?? s.cwd,
        // 仅使用 session/load 返回的 configOptions：不沿用上一个会话的值，
        // 也不写入 agent-config.json（持久化文件只服务 New Task）
        configOptions: result?.configOptions,
        // 将本次加载所用的 mcpServers 写入 sessionState，供后续保存记录时使用
        mcpServers: persistedMcpServers ?? mcpServers,
      }));

      // 等 SSE 的「回放结束」标记，而不是等上面的 HTTP 响应：两者是不同的连接，
      // 响应到达不代表历史通知已全部送达。SSE 单通道有序，标记到达即代表此前
      // 所有 session_update 都已处理完，此时结束回放态才不会丢消息。
      await replayComplete;
    } finally {
      this.finishHistoryReplay();
    }
  }

  async resumeSession(sessionId: string, cwd?: string, agentId?: string, replayFrom?: { type: string }, mcpServers?: string[]): Promise<void> {
    // Same ownership rule as loadSession: cover every phase, always clear.
    this.clearAgentAuth();
    this.loadingSessionId.set(sessionId);
    try {
      await this.resumeSessionInternal(sessionId, cwd, agentId, mcpServers);
    } catch (error) {
      // Same replay rule as loadSession (see there).
      this.captureAgentAuth(
        error,
        agentId,
        () => this.resumeSession(sessionId, cwd, agentId, replayFrom, mcpServers),
      );
      throw error;
    } finally {
      this.loadingText.set(null);
      this.loadingSessionId.set(null);
    }
  }

  /** @see resumeSession */
  private async resumeSessionInternal(sessionId: string, cwd?: string, agentId?: string, mcpServers?: string[]): Promise<void> {
    // Phase 1: Switch agent if needed
    if (agentId && agentId !== this.selectedAgent()?.id) {
      this.loadingText.set('Switching agent...');
      await this.switchAgent(agentId, cwd);
    }

    // Phase 2: Reset state
    this.loadingText.set('Preparing session...');
    this.messages.set([]);
    this.plans.set(new Map());
    this.activeTodosId.set(null);
    this.activeTodosMessages.set([]);
    this.activeQuestionsMessages.set([]);
    this.isNewSession.set(false);
    this.provisionalTitle = false;
    // 切换会话不再清除「处理中」状态（同 loadSession）：标记按 session 存，
    // 旧会话在后台继续跑时仍要保持点亮。
    this.processingStartTime.set(null);
    // 会话标题：从项目/任务记录取回；记录存在但无标题时清空，避免残留上一个会话的标题
    const resumed = this.findSessionRecord(sessionId);
    this.usage.set(resumed?.usage ?? null);
    if (resumed) {
      this.sessionState.update(s => ({ ...s, title: resumed.title }));
    }
    // MCP servers bound to this session: prefer the persisted value (survives page reloads),
    // fall back to the caller-supplied argument.
    const persistedMcpServers = resumed?.mcpServers;
    const resolvedAgentId = this.selectedAgent()?.id || 'opencode';

    // Phase 3+4: 绑定目标会话并恢复（同 loadSession：replay 标志先于 connect，
    // connect 等到 onopen 后才发请求，回放通知才不丢失）。
    this.loadingText.set('Connecting to server...');
    this.sessionState.update(s => ({ ...s, sessionId, isConnecting: true, isConnected: false }));
    this.isReplayingHistory.set(true);
    try {
      // load/resume 会通过 agent 完整回放历史，不能同时带续传游标，
      // 否则补发的增量会和历史重复。
      await this.sseService.connect(sessionId, resolvedAgentId, { resume: false, takeover: false });

      // 注册「回放结束」等待器（必须在发起 resume 之前，理由同 loadSession）。
      const replayComplete = this.waitForReplayComplete(sessionId);

      // Phase 4: Resume session
      this.loadingText.set('Loading session history...');
      const result = await this.sseService.resumeSession(
        sessionId, resolvedAgentId, cwd || undefined, persistedMcpServers ?? mcpServers,
      );

      // 该会话在服务端可能仍有一轮 prompt 在跑：恢复处理中状态（同 loadSession，
      // result.prompting 为权威值）。
      this.markSessionProcessing(sessionId, !!result?.prompting);
      if (result?.prompting) {
        this.processingStartTime.set(Date.now());
      }
      this.sessionState.update(s => ({
        ...s,
        isConnected: true,
        isConnecting: false,
        cwd: cwd ?? s.cwd,
        // 仅使用 session/resume 返回的 configOptions（不沿用上一个会话的值）
        configOptions: result?.configOptions,
        // 将本次恢复所用的 mcpServers 写入 sessionState，供后续保存记录时使用
        mcpServers: persistedMcpServers ?? mcpServers,
      }));

      // 同 loadSession：以 SSE 的「回放结束」标记为准，而非 HTTP 响应。
      await replayComplete;
    } finally {
      this.finishHistoryReplay();
    }
  }

  // ============================================================================
  // Agent sign-in (ACP `authenticate`)
  // ============================================================================

  /**
   * Record that the agent refused `error` until the user signs in.
   *
   * Only auth rejections are captured — the server reports them as
   * `code: 'agent_auth_required'` together with the methods the agent
   * advertised during `initialize`. Every other failure propagates untouched.
   *
   * @param retry the request to replay once the sign-in succeeds.
   */
  private captureAgentAuth(
    error: unknown,
    agentId: string | undefined,
    retry: () => Promise<void>,
  ): boolean {
    if (!(error instanceof AcpHttpError) || error.code !== AGENT_AUTH_REQUIRED_CODE) {
      return false;
    }

    // The server echoes its own label (`agent:<id>`); the caller's public id wins
    // because the UI resolves names through the agent list.
    const fromServer = error.agentId?.startsWith('agent:')
      ? error.agentId.slice('agent:'.length)
      : error.agentId;
    this.authRequired.set({
      agentId: agentId || this.selectedAgent()?.id || fromServer || '',
      methods: error.authMethods,
    });
    this.authRetry = retry;
    return true;
  }

  /** Drop a pending sign-in prompt (a newer request supersedes it). */
  private clearAgentAuth(): void {
    if (this.authRequired()) {
      this.authRequired.set(null);
    }
    this.authRetry = null;
  }

  /**
   * Complete the pending agent sign-in, then replay the request that failed.
   *
   * Blocks until the agent finishes the handshake (it may open a browser), hence
   * the `authenticating` busy state. If the handshake fails, the prompt stays
   * available so the user can try another method.
   */
  async authenticateAgent(methodId: string): Promise<void> {
    const request = this.authRequired();
    if (!request) {
      throw new Error('No agent sign-in is pending');
    }
    if (!methodId) {
      throw new Error('A sign-in method is required');
    }

    await this.signInAgent(request.agentId, methodId);
    this.authRequired.set(null);

    // Replay what the sign-in unblocked (open the session, retry the new one, …).
    const retry = this.authRetry;
    this.authRetry = null;
    if (retry) {
      await retry();
    }
  }

  /**
   * Sign an agent in directly (Settings → Agents entry point).
   *
   * Same handshake as {@link authenticateAgent}, but without a failed request to
   * replay: the caller only needs the agent to become usable. Failures leave the
   * agent untouched, so the entry point can simply be retried.
   */
  async signInAgent(agentId: string, methodId: string): Promise<void> {
    if (!agentId) {
      throw new Error('agentId is required');
    }
    if (!methodId) {
      throw new Error('A sign-in method is required');
    }

    this.authenticating.set(true);
    try {
      await this.sseService.authenticateAgent(agentId, methodId);
    } finally {
      this.authenticating.set(false);
    }
  }

  /** Dismiss the sign-in prompt without signing in (the failed request is dropped). */
  dismissAgentAuth(): void {
    this.clearAgentAuth();
  }

  /**
   * 删除 ACP 会话。
   *
   * agentId 用于服务端没有该会话的内存记录时（后端重启、或会话只从 agent
   * 列表里拉到过）解析 agent。调用方若已经/即将删除持久化记录，必须在调用
   * 前把 agentId 取出来显式传入，否则这里查不到记录。
   */
  async deleteSession(sessionId: string, agentId?: string): Promise<void> {
    const resolvedAgentId = agentId || this.findSessionRecord(sessionId)?.agentId;
    await this.sseService.deleteAcpSession(sessionId, resolvedAgentId);
    // 删除成功后清掉单槽缓存里属于该会话的那份。
    this.deleteChatViewportCacheForSession(sessionId);
    // 删掉的会话不会再有 prompt_complete，标记留着就永远转下去。
    this.markSessionProcessing(sessionId, false);
  }

  // ============================================================================
  // Model management
  // ============================================================================

  async setModel(modelId: string): Promise<void> {
    const sessionId = this.sessionState().sessionId;
    if (!sessionId) {
      throw new Error('No active session');
    }
    // TODO: Implement setModel via SSE/HTTP when backend supports it
    console.warn('[ACP] setModel not yet implemented for SSE mode');
  }

  async setConfigOption(configId: string, type: 'id' | 'boolean', value: string | boolean): Promise<void> {
    const sessionId = this.sessionState().sessionId;
    if (!sessionId) {
      // 无会话（New Task 页面，configOptions 由持久化文件恢复）：
      // 本地乐观更新 + 持久化，并记为待下发，ensureChatSession 建立会话后再发给 agent
      this.pendingConfigSelection = { configId, type, value };
      this.sessionState.update(s => ({
        ...s,
        configOptions: s.configOptions?.map(o =>
          o.id === configId ? { ...o, currentValue: value } : o
        ),
      }));
      this.persistConfigOptions(this.sessionState().configOptions);
      return;
    }
    const result = await this.sseService.setConfigOption(sessionId, configId, type, value);
    if (result?.configOptions) {
      this.sessionState.update(s => ({
        ...s,
        configOptions: result.configOptions,
      }));
    }
  }

  /** 把无会话期间记录的配置选择下发给刚建立的 ACP 会话
   *  （New Task 页面先选 mode/model、后发消息的场景）。无待下发项时为 no-op。 */
  private async applyPendingConfigSelection(): Promise<void> {
    const pending = this.pendingConfigSelection;
    const sessionId = this.sessionState().sessionId;
    if (!pending || !sessionId) return;
    this.pendingConfigSelection = null;
    try {
      const result = await this.sseService.setConfigOption(sessionId, pending.configId, pending.type, pending.value);
      if (result?.configOptions) {
        this.sessionState.update(s => ({ ...s, configOptions: result.configOptions }));
        this.persistConfigOptions(result.configOptions);
      }
    } catch {
      // 下发失败静默：选择仍保留在本地 state 与持久化文件中
    }
  }

  // ============================================================================
  // Ping/Pong
  // ============================================================================

  async ping(): Promise<void> {
    const sessionId = this.sessionState().sessionId;
    if (!sessionId) {
      throw new Error('No active session');
    }
    await this.sseService.ping(sessionId);
  }

  // ============================================================================
  // Private handlers
  // ============================================================================

  /** 服务端错误（SSE `error` 事件）以消息气泡形式插入对话流。
   *  回放期间写入 replayBuffer，避免 flushReplayBuffer 的
   *  `messages.set(replayBuffer)` 把错误冲掉。 */
  private appendErrorMessage(message: string): void {
    const errorMsg: AcpMessage = {
      id: uuid(),
      role: 'error',
      content: message,
      timestamp: new Date()
    };
    if (this.isReplayingHistory()) {
      this.replayBuffer.push(errorMsg);
      return;
    }
    this.messages.update(msgs => [...msgs, errorMsg]);
  }

  private handleSessionUpdate(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.appendAssistantChunk(update.content);
        break;

      case 'agent_thought_chunk':
        this.appendThoughtChunk(update.content);
        break;

      case 'user_message_chunk':
        if (this.isReplayingHistory()) {
          this.appendReplayedUserChunk(update.content, update.messageId);
        }
        // Live prompt: user message chunks are echoed back, we already added the user message
        break;

      case 'tool_call':
      case 'tool_call_update':
        this.handleToolCallNew(update);
        break;

      case 'plan_update':
        this.handlePlanUpdate(update);
        break;

      case 'current_mode_update': {
        // Deprecated: convert to configOptions update for backward compatibility
        const nextModeOptions = this.sessionState().configOptions?.map(o =>
          o.category === 'mode' ? { ...o, currentValue: update.currentModeId } : o
        );
        this.sessionState.update(s => ({
          ...s,
          configOptions: nextModeOptions,
        }));
        break;
      }

      case 'session_info_update':
        if (update.title) {
          const targetSessionId = (update as { sessionId?: string }).sessionId ?? this.sessionState().sessionId;
          if (targetSessionId) {
            void this.applySessionTitle(targetSessionId, update.title);
          }
        }
        break;

      case 'usage_update': {
        const usage: UsageInfo = {
          used: update.used,
          size: update.size,
          cost: update.cost,
        };
        this.usage.set(usage);
        const sessionId = this.sessionState().sessionId;
        if (sessionId) this.persistSessionUsage(sessionId, usage);
        break;
      }

      case 'available_commands_update':
        this.availableCommands.set(update.availableCommands);
        break;

      case 'config_option_update':
        this.sessionState.update(s => ({
          ...s,
          configOptions: update.configOptions,
        }));
        break;
    }
  }

  private static extractTodosFromMessage(msg: AcpMessage): Array<{ content: string; status: string; priority: string }> | null {
    const rawOutput = msg.toolRawOutput as any;
    const fromOutput = rawOutput?.metadata?.todos;
    if (Array.isArray(fromOutput) && fromOutput.length > 0) return fromOutput;
    const rawInput = msg.toolRawInput as any;
    const fromInput = rawInput?.todos;
    if (Array.isArray(fromInput) && fromInput.length > 0) return fromInput;
    return null;
  }

  private handleToolCallNew(update: any): void {
    const isTodo = this.isTodosPayload(update);
    const isQuestion = this.isQuestionsPayload(update);
    
    if (isTodo) {
      this.handleTodosMessage(update);
      return;
    }
    
    if (this.isQuestionAnswer(update)) {
      this.handleQuestionAnswer(update);
      return;
    }
    
    if (isQuestion) {
      this.handleQuestionsMessage(update);
      return;
    }
    
    if (this.isReplayingHistory()) {
      this.handleReplayMode(update);
      return;
    }
    
    const toolCallId = update.toolCallId;
    
    if (update.sessionUpdate === 'tool_call_update' && toolCallId) {
      if (this.mergeToolCallUpdate(update, toolCallId)) return;
    }
    
    const toolCallMsg = this.createToolCallMessage(update);
    this.messages.update(msgs => [...msgs, toolCallMsg]);
  }

  /** 合并 update 字段到现有消息（保留原始 toolKind、toolRawOutput 等） */
  private mergeUpdateToExisting(existing: AcpMessage, update: any, toolCallId?: string): AcpMessage {
    return {
      ...existing,
      ...(toolCallId ? { id: toolCallId, toolCallId } : {}),
      toolTitle: update.title ?? existing.toolTitle,
      toolKind: update.kind ?? existing.toolKind,
      toolStatus: update.status ?? existing.toolStatus,
      toolLocations: update.locations ?? existing.toolLocations,
      toolRawInput: update.rawInput ?? existing.toolRawInput,
      toolRawOutput: update.rawOutput ?? existing.toolRawOutput,
      toolContent: update.content ?? existing.toolContent,
    };
  }

  /** 合并 tool_call_update 到现有 tool_call 消息 */
  private mergeToolCallUpdate(update: any, toolCallId: string): boolean {
    const existingIdx = this.messages().findIndex(m => m.toolCallId === toolCallId);
    if (existingIdx === -1) return false;
    
    const updated = this.mergeUpdateToExisting(this.messages()[existingIdx], update);
    this.messages.update(msgs => {
      const newMsgs = [...msgs];
      newMsgs[existingIdx] = updated;
      return newMsgs;
    });
    return true;
  }

  private handleReplayMode(update: any): void {
    const toolCallId = update.toolCallId;
    if (toolCallId) {
      const existingIdx = this.replayBuffer.findIndex(
        m => m.toolCallId === toolCallId || m.id === toolCallId
      );
      if (existingIdx !== -1) {
        this.replayBuffer[existingIdx] = this.mergeUpdateToExisting(
          this.replayBuffer[existingIdx], update, toolCallId
        );
        return;
      }
    }
    
    const toolCallMsg = this.createToolCallMessage(update);
    this.replayBuffer.push(toolCallMsg);
  }

  private isTodosPayload(update: any): boolean {
    const rawInput = update.rawInput;
    if (rawInput && Array.isArray(rawInput.todos) && rawInput.todos.length > 0) return true;
    const rawOutput = update.rawOutput;
    if (rawOutput?.metadata && Array.isArray(rawOutput.metadata.todos) && rawOutput.metadata.todos.length > 0) return true;
    return false;
  }

  private isQuestionsPayload(update: any): boolean {
    const rawInput = update.rawInput;
    return rawInput && Array.isArray(rawInput.questions) && rawInput.questions.length > 0;
  }

  private createToolCallMessage(update: any): AcpMessage {
    const toolCallId = update.toolCallId;
    const isUpdate = update.sessionUpdate === 'tool_call_update';
    return {
      id: isUpdate ? `${toolCallId}-update-${uuid().slice(0, 8)}` : (toolCallId || uuid()),
      role: update.sessionUpdate,
      content: '',
      timestamp: new Date(),
      toolCallId,
      toolTitle: update.title,
      toolKind: update.kind,
      toolStatus: update.status || 'pending',
      toolLocations: update.locations,
      toolRawInput: update.rawInput,
      toolRawOutput: update.rawOutput,
      toolContent: update.content ?? undefined
    };
  }

  private handleTodosMessage(update: any): void {
    const message = this.createToolCallMessage(update);
    
    // 回放模式下：不加入replayBuffer，不立即更新activeTodosMessages
    if (this.isReplayingHistory()) {
      // 只在tool_call类型时记录信息
      if (update.sessionUpdate === 'tool_call') {
        this.lastTodosMessage = message;
        this.lastTodosAllCompleted = false;
      }
      // 在tool_call_update时检查是否全部完成
      if (update.sessionUpdate === 'tool_call_update') {
        const todos = AcpService.extractTodosFromMessage(message);
        this.lastTodosAllCompleted = todos ? todos.every(t => t.status === 'completed') : false;
      }
      return;
    }
    
    // 非回放模式：原有逻辑
    if (update.sessionUpdate === 'tool_call') {
      this.activeTodosMessages.set([message]);
      this.activeTodosId.set(message.toolCallId ?? null);
    } else {
      // tool_call_update：更新现有消息
      this.activeTodosMessages.update(messages => {
        const existingIndex = messages.findIndex(m => m.toolCallId === message.toolCallId);
        if (existingIndex !== -1) {
          return messages.map((m, i) => 
            i === existingIndex ? { ...m, ...message } : m
          );
        } else {
          return [...messages, message];
        }
      });
    }
    
    // 检查是否所有todos都已完成
    const todos = AcpService.extractTodosFromMessage(message);
    if (todos && todos.every(t => t.status === 'completed')) {
      this.activeTodosMessages.set([]);
      this.activeTodosId.set(null);
    }
  }

  private handleQuestionsMessage(update: any): void {
    const message = this.createToolCallMessage(update);
    
    // 回放模式下：不加入replayBuffer
    if (this.isReplayingHistory()) {
      const toolCallId = message.toolCallId;
      
      // 检查是否已有答案（通过submittedQuestions判断）
      if (toolCallId && this.submittedQuestions().has(toolCallId)) {
        // 已有答案，不保存到activeQuestionsMessages
        return;
      }
      
      // 未有答案，保存到activeQuestionsMessages
      this.activeQuestionsMessages.update(messages => {
        const existingIndex = messages.findIndex(m => m.toolCallId === message.toolCallId);
        if (existingIndex !== -1) {
          return messages.map((m, i) => 
            i === existingIndex ? { ...m, ...message } : m
          );
        } else {
          return [...messages, message];
        }
      });
      return;
    }
    
    // 非回放模式：原有逻辑
    this.activeQuestionsMessages.update(messages => {
      const existingIndex = messages.findIndex(m => m.toolCallId === message.toolCallId);
      if (existingIndex !== -1) {
        return messages.map((m, i) => 
          i === existingIndex ? { ...m, ...message } : m
        );
      } else {
        return [...messages, message];
      }
    });
  }

  private isQuestionAnswer(update: any): boolean {
    if (update.sessionUpdate !== 'tool_call_update') return false;
    if (update.status !== 'completed' && update.status !== 'failed') return false;
    
    const toolCallId = update.toolCallId;
    if (!toolCallId) return false;
    
    return this.activeQuestionsMessages().some(m => m.toolCallId === toolCallId);
  }

  private handleQuestionAnswer(update: any): void {
    const toolCallId = update.toolCallId;
    const answerMsg = this.createToolCallMessage(update);
    
    // 无论回放还是非回放模式，答案消息都加入replayBuffer
    // 这样答案会出现在messages中
    this.replayBuffer.push(answerMsg);
    
    // 从activeQuestionsMessages中移除对应的question
    this.activeQuestionsMessages.update(messages => 
      messages.filter(m => m.toolCallId !== toolCallId)
    );
    
    // 标记为已提交
    this.submittedQuestions.update(s => {
      const next = new Set(s);
      next.add(toolCallId);
      return next;
    });
  }

  private handlePlanUpdate(update: any): void {
    const planData = update.plan;
    if (!planData?.planId) return;

    this.plans.update(current => {
      const next = new Map(current);
      const existing = next.get(planData.planId);
      next.set(planData.planId, {
        planId: planData.planId,
        type: planData.type || existing?.type || 'items',
        entries: planData.entries || []
      });
      return next;
    });
  }

  private handlePermissionRequest(request: PermissionRequest): void {
    // 只读查看实例不参与权限应答：协作空间自身的 SSE 订阅（CollabService）
    // 已负责派发同一会话的权限请求，这里再派发会导致同一请求重复进入对话框。
    if (this.readOnly) return;
    const sessionId = this.sessionState().sessionId;
    const event = new CustomEvent('acp-permission-request', {
      detail: {
        requestId: request.requestId,
        params: request,
        resolve: async (outcome: any) => {
          if (sessionId) {
            await this.sseService.sendPermissionResponse(sessionId, request.requestId, outcome);
          }
        }
      }
    });
    window.dispatchEvent(event);
  }

  /** Flush all buffered replay messages into the `messages` signal in one shot. */
  private flushReplayBuffer(): void {
    if (this.replayBuffer.length > 0) {
      this.messages.set(this.replayBuffer);
      this.replayBuffer = [];
    }
  }

  /**
   * Waits for the server's "history replay complete" marker for `sessionId`.
   *
   * <p>Must be called right after the SSE stream is open and BEFORE issuing
   * `session/load` / `session/resume`: the marker is published on the same SSE
   * channel after every replay `session_update`, so it can only be trusted if the
   * waiter already exists when it arrives.
   *
   * <p>Falls back to a timeout so a backend that does not publish the marker
   * (older version) cannot hang session switching.
   */
  private waitForReplayComplete(sessionId: string, timeoutMs = REPLAY_COMPLETE_TIMEOUT_MS): Promise<void> {
    return new Promise<void>((resolve) => {
      const settle = () => {
        this.clearReplayCompleteWaiter();
        resolve();
      };
      this.clearReplayCompleteWaiter();
      this.replayCompleteWaiter = { sessionId, resolve: settle };
      this.replayCompleteTimer = setTimeout(() => {
        console.warn(`[ACP] replay-complete marker timed out for session ${sessionId}; ending replay by fallback`);
        settle();
      }, timeoutMs);
    });
  }

  /** Resolves the pending replay-complete waiter when its session's marker arrives. */
  private handleReplayComplete(payload: any): void {
    const waiter = this.replayCompleteWaiter;
    if (!waiter) return;
    const markerSessionId = payload?.sessionId as string | undefined;
    // Ignore markers for other sessions (a stale/late marker must not end the
    // current session's replay).
    if (markerSessionId && markerSessionId !== waiter.sessionId) return;
    waiter.resolve();
  }

  private clearReplayCompleteWaiter(): void {
    if (this.replayCompleteTimer) {
      clearTimeout(this.replayCompleteTimer);
      this.replayCompleteTimer = null;
    }
    this.replayCompleteWaiter = null;
  }

  /**
   * Handles a failed resume: the server could not replay the requested gap
   * (ring overwritten, or the stream was recreated so the cursor is ahead).
   *
   * Recovery = drop the cursor and run a full `session/load`. The cursor must be
   * cleared first, otherwise the reconnect performed by `loadSession` would send
   * the same unusable cursor and the server would report the gap again.
   */
  private handleReplayGap(payload: any): void {
    // A load/resume is already in flight — its history replay covers the gap,
    // and re-entering would fight over `replayBuffer`.
    if (this.isReplayingHistory() || this.isLoading()) return;

    const sessionId = this.sessionState().sessionId;
    if (!sessionId) return;

    console.warn(
      `[ACP] Event replay gap (session ${sessionId}, after ${payload?.requestedAfter}); reloading history`,
    );
    this.sseService.clearCursor();

    void this.loadSession(
      sessionId,
      this.sessionState().cwd || undefined,
      this.selectedAgent()?.id,
      this.sessionState().mcpServers,
    ).catch((error) => {
      console.error('[ACP] History reload after replay gap failed:', error);
    });
  }

  /**
   * Ends history-replay mode: restores the todos state and flushes the replay
   * buffer in one shot. Idempotent — safe to call from a `finally` even when the
   * marker already resolved the wait.
   */
  private finishHistoryReplay(): void {
    this.clearReplayCompleteWaiter();
    this.isReplayingHistory.set(false);

    // 回放结束后，根据最后一轮todos的状态决定是否清空activeTodosMessages
    if (this.lastTodosMessage && !this.lastTodosAllCompleted) {
      this.activeTodosMessages.set([this.lastTodosMessage]);
      this.activeTodosId.set(this.lastTodosMessage.toolCallId ?? null);
    }

    // 清理临时变量
    this.lastTodosMessage = null;
    this.lastTodosAllCompleted = false;

    this.flushReplayBuffer();
  }

  private appendAssistantChunk(content: ContentBlock): void {
    if (content?.type === 'text') {
      if (content.text) {
        this.appendAssistantMessage(content.text);
      }
    } else {
      this.appendAssistantBlock(content);
    }
  }

  private appendThoughtChunk(content: ContentBlock): void {
    if (content?.type === 'text') {
      if (content.text) {
        this.appendThoughtMessage(content.text);
      }
    } else {
      this.appendThoughtBlock(content);
    }
  }

  private appendReplayedUserChunk(content: ContentBlock, messageId?: string): void {
    if (content?.type === 'text') {
      if (content.text) {
        this.appendReplayedUserMessage(content.text, messageId);
      }
    } else {
      this.appendReplayedUserBlock(content, messageId);
    }
  }

  private appendAssistantBlock(content: ContentBlock): void {
    if (this.isReplayingHistory()) {
      const last = this.replayBuffer[this.replayBuffer.length - 1];
      if (last && last.role === 'assistant') {
        last.contentBlocks = [...(last.contentBlocks ?? []), content];
      } else {
        this.replayBuffer.push({
          id: uuid(),
          role: 'assistant',
          content: '',
          contentBlocks: [content],
          timestamp: new Date()
        });
      }
      return;
    }
    this.messages.update(msgs => {
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        lastMsg.contentBlocks = [...(lastMsg.contentBlocks ?? []), content];
        return [...msgs];
      }
      return [...msgs, {
        id: uuid(),
        role: 'assistant',
        content: '',
        contentBlocks: [content],
        timestamp: new Date()
      }];
    });
  }

  private appendThoughtBlock(content: ContentBlock): void {
    if (this.isReplayingHistory()) {
      const last = this.replayBuffer[this.replayBuffer.length - 1];
      if (last && last.role === 'thought') {
        last.contentBlocks = [...(last.contentBlocks ?? []), content];
      } else {
        this.replayBuffer.push({
          id: uuid(),
          role: 'thought',
          content: '',
          contentBlocks: [content],
          timestamp: new Date()
        });
      }
      return;
    }
    this.messages.update(msgs => {
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg && lastMsg.role === 'thought') {
        lastMsg.contentBlocks = [...(lastMsg.contentBlocks ?? []), content];
        return [...msgs];
      }
      return [...msgs, {
        id: uuid(),
        role: 'thought',
        content: '',
        contentBlocks: [content],
        timestamp: new Date()
      }];
    });
  }

  private appendReplayedUserBlock(content: ContentBlock, messageId?: string): void {
    if (this.isReplayingHistory()) {
      const last = this.replayBuffer[this.replayBuffer.length - 1];
      if (last && last.role === 'user' && messageId && last.id === messageId) {
        last.contentBlocks = [...(last.contentBlocks ?? []), content];
      } else {
        this.replayBuffer.push({
          id: messageId || uuid(),
          role: 'user',
          content: '',
          contentBlocks: [content],
          timestamp: new Date()
        });
      }
      return;
    }
    this.messages.update(msgs => {
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg && lastMsg.role === 'user' && messageId && lastMsg.id === messageId) {
        lastMsg.contentBlocks = [...(lastMsg.contentBlocks ?? []), content];
        return [...msgs];
      }
      return [...msgs, {
        id: messageId || uuid(),
        role: 'user',
        content: '',
        contentBlocks: [content],
        timestamp: new Date()
      }];
    });
  }

  private appendAssistantMessage(text: string): void {
    if (this.isReplayingHistory()) {
      const last = this.replayBuffer[this.replayBuffer.length - 1];
      if (last && last.role === 'assistant') {
        last.content += text;
      } else {
        this.replayBuffer.push({
          id: uuid(),
          role: 'assistant',
          content: text,
          timestamp: new Date()
        });
      }
      return;
    }
    this.messages.update(msgs => {
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        lastMsg.content += text;
        return [...msgs];
      }
      return [...msgs, {
        id: uuid(),
        role: 'assistant',
        content: text,
        timestamp: new Date()
      }];
    });
  }

  private appendThoughtMessage(text: string): void {
    if (this.isReplayingHistory()) {
      const last = this.replayBuffer[this.replayBuffer.length - 1];
      if (last && last.role === 'thought') {
        last.content += text;
      } else {
        this.replayBuffer.push({
          id: uuid(),
          role: 'thought',
          content: text,
          timestamp: new Date()
        });
      }
      return;
    }
    this.messages.update(msgs => {
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg && lastMsg.role === 'thought') {
        lastMsg.content += text;
        return [...msgs];
      }
      return [...msgs, {
        id: uuid(),
        role: 'thought',
        content: text,
        timestamp: new Date()
      }];
    });
  }

  private appendReplayedUserMessage(text: string, messageId?: string): void {
    if (this.isReplayingHistory()) {
      const last = this.replayBuffer[this.replayBuffer.length - 1];
      if (last && last.role === 'user' && messageId && last.id === messageId) {
        last.content += text;
      } else {
        this.replayBuffer.push({
          id: messageId || uuid(),
          role: 'user',
          content: text,
          timestamp: new Date()
        });
      }
      return;
    }
    this.messages.update(msgs => {
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg && lastMsg.role === 'user' && messageId && lastMsg.id === messageId) {
        lastMsg.content += text;
        return [...msgs];
      }
      return [...msgs, {
        id: messageId || uuid(),
        role: 'user',
        content: text,
        timestamp: new Date()
      }];
    });
  }

  // ============================================================================
  // Question answers
  // ============================================================================

  isQuestionToolCall(message: AcpMessage): boolean {
    if (message.role !== 'tool_call') return false;
    const rawInput = message.toolRawInput as any;
    return rawInput && Array.isArray(rawInput.questions) && rawInput.questions.length > 0;
  }

  async submitQuestionAnswers(toolCallId: string, answers: string[]): Promise<void> {
    if (this.submittedQuestions().has(toolCallId)) return;

    // Format answers as simple text (one per line)
    const answerText = answers.map((a, i) => `Question ${i + 1}: ${a}`).join('\n');

    // Mark as submitted
    this.submittedQuestions.update(s => {
      const next = new Set(s);
      next.add(toolCallId);
      return next;
    });

    // Send answers via session/prompt
    const sessionId = this.sessionState().sessionId;
    if (sessionId) {
      const content = [{ type: 'text', text: answerText }];
      await this.sseService.sendPrompt(sessionId, content);
    }
  }

  async ignoreQuestions(toolCallId: string): Promise<void> {
    if (this.submittedQuestions().has(toolCallId)) return;

    // Mark as submitted (ignored)
    this.submittedQuestions.update(s => {
      const next = new Set(s);
      next.add(toolCallId);
      return next;
    });

    // Send skip signal
    const sessionId = this.sessionState().sessionId;
    if (sessionId) {
      const content = [{ type: 'text', text: '[Questions ignored by user]' }];
      await this.sseService.sendPrompt(sessionId, content);
    }
  }

  // ============================================================================
  // Utility methods
  // ============================================================================

  clearError(): void {
    this.sessionState.update(s => ({ ...s, error: null }));
  }

  setError(message: string): void {
    this.sessionState.update(s => ({ ...s, error: message }));
  }

  clearMessages(): void {
    this.messages.set([]);
    this.replayBuffer = [];
    this.plans.set(new Map());
    this.usage.set(null);
    this.activeTodosId.set(null);
    this.submittedQuestions.set(new Set());
  }
}
