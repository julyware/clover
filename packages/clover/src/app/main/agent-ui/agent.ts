import { Component, ElementRef, Injector, afterNextRender, inject, input, signal, computed, effect, viewChild, output, PLATFORM_ID } from "@angular/core";
import { CommonModule, isPlatformBrowser } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { AcpService } from "../../shared/acp/acp.service";import type { ProjectInfo } from "../../shared/acp/acp.service";
import type { RecentSessionEntry } from "../../shared/acp/recent-sessions.util";
import { recordRecentOpenedSession } from "../../shared/acp/recent-sessions.util";
import { formatRelativeTime } from "../../shared/acp/relative-time.util";
import { AcpPanelComponent } from "../../shared/acp/acp-panel.component";
import { AcpChatComponent } from "../../shared/acp/acp-chat.component";
import { AcpChatInputComponent } from "../../shared/acp/acp-chat-input.component";
import { AcpAuthPromptComponent } from "../../shared/acp/acp-auth-prompt.component";
import { AcpPermissionDialogComponent } from "../../shared/acp/acp-permission-dialog.component";
import { FilePickerDialogComponent } from "../../shared/file-picker-dialog/file-picker-dialog.component";
import { TranslatePipe } from "../../shared/i18n/translate.pipe";
import { TranslationService } from "../../shared/i18n/translation.service";
import { LocalServerService } from "../../shared/local-server/local-server.service";
import type { SessionInfo } from "../../shared/acp/acp.model";
import { AstMenuComponent } from "../../shared/ast-menu/ast-menu.component";
import { RagService } from "../../shared/rag/rag.service";
import { RagMetricsService } from "../../shared/rag/rag-metrics.service";
import { LayoutService } from "../layout.service";
import { MyConfigService } from "../../my-config.service";
import { WELCOME_TABS, type WelcomeAction, type WelcomeTabId } from "../../shared/acp/welcome-presets";
import { buildThemePrompt, randomThemePromptSeed, THEME_SKILL_NAME } from "../../shared/skill-manager/built-in/theme-prompt-seeds";
import { CollabPanelComponent } from "./collab/collab-panel.component";
import { CollabService } from "./collab/collab.service";
import { ProcessingIndicatorComponent } from "./processing-indicator.component";

interface SessionWithAgent extends SessionInfo {
  agentId?: string;
}

const PROJECT_COLORS = [
  '#2196f3', '#4caf50', '#ff9800', '#9c27b0',
  '#f44336', '#00bcd4', '#ff5722', '#607d8b',
  '#e91e63', '#3f51b5', '#009688', '#795548',
];

@Component({
  selector: "div[ast-agent]",
  templateUrl: "./agent.html",
  styleUrls: ["./agent.css"],
  host: {
    'class': 'agent-container',
    '[class.agent-only]': 'agentOnly()'
  },
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    FilePickerDialogComponent,
    AcpPanelComponent,
    AcpChatComponent,
    AcpChatInputComponent,
    AcpAuthPromptComponent,
    AcpPermissionDialogComponent,
    CollabPanelComponent,
    AstMenuComponent,
    ProcessingIndicatorComponent,
    TranslatePipe,
  ],
})
export class AgentComponent {
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;
  protected acpService = inject(AcpService);
  protected layoutService = inject(LayoutService);
  private readonly configService = inject(MyConfigService);
  /** Agent-only embedding: render only the content-first panel, skip workbench actions. */
  protected readonly agentOnly = computed(() => this.configService.getAgentOnly());
  /** Whether the built-in session list is rendered in agent-only mode (default true). */
  protected readonly sessionlistView = computed(() => this.configService.getSessionlistView());
  /** Welcome screen shown in the embedded panel when no session is open. */
  protected readonly welcomeTabs = WELCOME_TABS;
  protected readonly activeWelcomeTabId = signal<WelcomeTabId>('working');
  protected readonly activeWelcomeActions = computed(() =>
    WELCOME_TABS.find(tab => tab.id === this.activeWelcomeTabId())?.actions ?? []
  );
  private lastThemeSeedLabel?: string;
  protected readonly chatInput = viewChild(AcpChatInputComponent);
  protected collabService = inject(CollabService);
  protected ragService = inject(RagService);
  protected localServerService = inject(LocalServerService);
  private readonly ragMetrics = inject(RagMetricsService);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly injector = inject(Injector);
  /** True only in the browser; used to skip rendering the ACP panel during SSR. */
  protected readonly isBrowser = computed(() => isPlatformBrowser(this.platformId));
  readonly filePicker = viewChild(FilePickerDialogComponent);
  private readonly sidebarContent = viewChild<ElementRef<HTMLElement>>('sidebarContent');

  searchQuery = signal('');
  selectedProject = computed(() => this.acpService.getSelectedProjectInfo(this.acpService.selectedProjectPath()));

  // ============================================================================
  // Remote server connector
  // ============================================================================

  /**
   * The server the app is currently bound to; empty means the server that
   * hosts this page (same origin). Tracked as a signal because the service
   * exposes the address as a plain field, not a signal.
   */
  protected readonly remoteServerUrl = signal(this.localServerService.serverUrl);
  /** Tooltip for the remote-server entry points. */
  protected readonly remoteServerTitle = computed(() => {
    this.translationRevisionSignal();
    return this.remoteServerUrl()
      ? this.translations.translate('workspace.agent.connectedToServer', { url: this.remoteServerUrl() })
      : this.translations.translate('workspace.agent.connectToServer');
  });

  /** Whether the host AppComponent's remote-server dialog is open (mirrored for the active state). */
  readonly remoteServerDialogVisible = input(false);

  /** Ask the host AppComponent to open the remote-server dialog. */
  openRemoteServerDialog(): void {
    this.remoteServerDialogOpen.emit();
  }

  /**
   * The app is now bound to a different server. The project / task / agent
   * lists were reloaded by `rebindToServer()`, so the local view state only
   * has to be reset: the selected project and session belonged to the old
   * server, and the new server keeps its own selection.
   */
  async onRemoteServerConnected(url: string): Promise<void> {
    this.remoteServerUrl.set(url);

    // The selected project/session live on the previous server.
    this.contentFirstOpenSessionId.set(null);
    // Drop the previous server's in-flight load marker: the new server starts clean.
    this.acpService.loadingSessionId.set(null);
    this.panelError.set(null);
    // 新服务器有自己的选中项：先用它本地镜像的那一份渲染首帧，
    // 免得又从「新会话」翻一次（hydrateSelection 随后用响应覆盖）。
    this.acpService.restoreCachedSelection();
    this.acpService.beginBoot();
    this.selectionPending.set(true);

    // Restore whatever the newly connected server had selected.
    await this.hydrateSelection();
  }

  // ============================================================================
  // Content-first agent panel
  // ============================================================================

  /** Session whose content is shown as an overlay in the content-first panel. */
  private readonly contentFirstOpenSessionId = signal<string | null>(null);

  /** Sessions of the selected project, newest first. Empty when no project is selected. */
  protected readonly contentFirstSessions = computed<SessionWithAgent[]>(() => {
    const project = this.selectedProject();
    if (!project) return [];
    return (project.sessions || [])
      .map(s => ({
        sessionId: s.sessionId,
        cwd: project.path,
        title: s.title,
        updatedAt: s.updatedAt,
        agentId: s.agentId,
      }))
      .sort((a, b) => {
        const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
        const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
        return tb - ta;
      });
  });

  /** True while a session's chat content should cover the session list. */
  protected readonly contentFirstSessionOpen = computed(() =>
    !!this.contentFirstOpenSessionId() && !this.acpService.isNewSession());

  /** Item backing the overlay header (title/agent), may be missing for a freshly created session. */
  protected readonly contentFirstActiveSession = computed(() => {
    const sessionId = this.contentFirstOpenSessionId();
    if (!sessionId) return null;
    return this.contentFirstSessions().find(s => s.sessionId === sessionId) ?? null;
  });

  /** Project paths whose sessions were already auto-fetched in content-first mode. */
  private readonly contentFirstLoadedProjects = new Set<string>();

  /** Session right-click context menu: open flag, cursor anchor, and the targeted session. */
  sessionMenuOpen = false;
  sessionMenuInitiator: DOMRect | undefined;
  private contextSession: SessionWithAgent | null = null;

  /** Project ⋯ dropdown menu: open flag, anchor, and the targeted project. */
  projectMenuOpen = false;
  projectMenuInitiator: DOMRect | undefined;
  contextProject: ProjectInfo | null = null;
  /** Load/resume failure message shown inside the panel. */
  panelError = signal<string | null>(null);

  /** Re-emitted upward so app.component can toggle the AST content (editor) panel. */
  editorToggle = output<void>();
  /** Re-emitted upward so app.component can toggle the overview panel (content-first only). */
  overviewToggle = output<void>();

  /** content-first：请求关闭右侧 Agent（聊天）面板 */
  close = output<void>();
  /** Re-emitted upward when panel/layout state is changed directly through services (e.g. createNewTask). */
  layoutChanged = output<void>();
  /** Emitted when the remote-server dialog should open (owned by AppComponent). */
  remoteServerDialogOpen = output<void>();
  /** Re-emitted upward when user clicks "应用到项目UI" in A2UI theme preview. */
  themeApply = output<Record<string, any>>();
  /** Content-first toolbar entries: open the managers owned by AppComponent. */
  skillsManagerToggle = output<void>();
  mcpManagerToggle = output<void>();
  ragManagerToggle = output<void>();

  /** In agent-only mode the host AppComponent has no workbench overlays to open. */
  protected emitOverviewToggle(): void {
    if (!this.agentOnly()) this.overviewToggle.emit();
  }
  protected emitSkillsManagerToggle(): void {
    this.skillsManagerToggle.emit();
  }
  protected emitMcpManagerToggle(): void {
    this.mcpManagerToggle.emit();
  }
  protected emitRagManagerToggle(): void {
    this.ragManagerToggle.emit();
  }

  /** Knowledge-base tooltip, mirroring the AppComponent sidebar button. */
  protected readonly ragButtonTitle = computed(() => {
    this.translationRevisionSignal();
    const summary = this.ragMetrics.summary();
    if (summary.completedCount === 0) return this.translations.translate('workspace.agent.knowledgeBase');
    const hitRate = summary.hitRate === null ? '—' : `${Math.round(summary.hitRate * 100)}%`;
    return this.translations.translate('workspace.agent.knowledgeBaseSummary', {
      hitRate,
      count: summary.completedCount,
    });
  });

  protected projects = computed(() => {
    return this.acpService.projects()
      .filter(p => p.type === 'project')
      .map((p, i) => ({
        ...p,
        color: PROJECT_COLORS[i % PROJECT_COLORS.length],
      }));
  });

  /** Tasks filtered by the sidebar search query (matches task title / id / path). */
  protected filteredTasks = computed(() => {
    const query = this.searchQuery().toLowerCase();
    if (!query) return this.acpService.tasks();
    return this.acpService.tasks().filter(task =>
      (task.sessions[0]?.title || '').toLowerCase().includes(query) ||
      (task.id || '').toLowerCase().includes(query) ||
      task.path.toLowerCase().includes(query)
    );
  });

  /** A project's persisted sessions, with search applied. */
  protected sessionsOf(project: ProjectInfo): SessionWithAgent[] {
    const query = this.searchQuery().toLowerCase();

    let sessions: SessionWithAgent[] = (project.sessions || []).map(s => ({
      sessionId: s.sessionId,
      cwd: project.path,
      title: s.title,
      updatedAt: s.updatedAt,
      agentId: s.agentId,
    }));

    if (query) {
      sessions = sessions.filter(s =>
        (s.title || '').toLowerCase().includes(query) ||
        s.sessionId.toLowerCase().includes(query)
      );
    }

    // 最新更新的排在最前
    sessions.sort((a, b) => {
      const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      return tb - ta;
    });

    return sessions;
  }

  protected activeSessionId = computed(() => this.acpService.sessionState().sessionId);

  /**
   * True until the persisted project / session selection has been resolved.
   *
   * At boot the selection is unknown (`selectedProjectPath`, `sessionId` and
   * `projects()` are all empty), so every highlight below would fall through to
   * `new-task` and then jump to the real item once the query returns. Keeping
   * the highlight dark while unknown avoids that "wrong → right" transition.
   */
  private readonly selectionPending = signal<boolean>(true);
  private readonly restoringSidebarSessionId = signal<string | null>(null);

  /**
   * Single source of truth for the sidebar highlight: exactly one of
   * New Task / Task / Project / Session can be active at a time.
   *
   * Priority:
   *  1. The selected task's own session — the task row stands in for it.
   *  2. A session actually rendered under a project (first project wins).
   *  3. The selected task.
   *  4. The selected project.
   *  5. New Task — default when nothing else is selected.
   *
   * A session id that is not listed in the sidebar (e.g. the internal session
   * created to prefetch config options, which acp.service records before it
   * knows the session is internal) never wins, so the highlight falls back
   * instead of going dark.
   *
   * Returns `null` while the persisted selection is still being restored, so
   * nothing is highlighted until the real item is known.
   */
  private readonly activeItemKey = computed<string | null>(() => {
    const sessionId = this.activeSessionId();
    const pending = this.selectionPending();
    // 首屏加载期间真实会话 id 还没绑定（session/load 尚未返回）：
    // 用启动镜像预测的会话 id（任务会话也能覆盖到）先把对应的行点亮，
    // 真实 id 到位后一致就无缝衔接；预测过期、与真实 id 冲突时则保持暗色。
    const expectedSessionId = pending
      ? (this.restoringSidebarSessionId() ?? this.acpService.restoredSessionId())
      : null;
    if (pending) {
      if (!sessionId && !expectedSessionId) return null;
      if (sessionId && expectedSessionId && sessionId !== expectedSessionId) return null;
    }
    const highlightSessionId = sessionId ?? expectedSessionId;

    const selected = this.selectedProject();

    if (selected?.type === 'task' && highlightSessionId &&
        selected.sessions?.some(s => s.sessionId === highlightSessionId)) {
      return `task:${selected.path}`;
    }

    if (highlightSessionId) {
      for (const project of this.projects()) {
        if (this.sessionsOf(project).some(s => s.sessionId === highlightSessionId)) {
          return `session:${project.name}:${highlightSessionId}`;
        }
      }
    }

    // 列表还没拉到 / 预测的会话行暂时不存在：保持暗色，别错亮成 New Task。
    if (pending && highlightSessionId) return null;

    if (selected?.type === 'task') return `task:${selected.path}`;
    if (selected?.type === 'project') return `project:${selected.name}`;

    return 'new-task';
  });

  protected isNewTaskActive(): boolean {
    return this.activeItemKey() === 'new-task';
  }

  protected isTaskActive(task: ProjectInfo): boolean {
    return this.activeItemKey() === `task:${task.path}`;
  }

  protected isProjectActive(project: ProjectInfo): boolean {
    return this.activeItemKey() === `project:${project.name}`;
  }

  protected isSessionActive(project: ProjectInfo, session: SessionWithAgent): boolean {
    return this.activeItemKey() === `session:${project.name}:${session.sessionId}`;
  }

  /**
   * Whether the agent is currently running a turn for this session.
   *
   * Looks the row's own id up in `processingSessions`, so several sessions can
   * be spinning at once (a background one keeps running after the user
   * switches away) and each row only reflects its own state.
   */
  protected isSessionProcessing(sessionId?: string | null): boolean {
    return !!sessionId && this.acpService.processingSessions().has(sessionId);
  }

  /**
   * Whether a sidebar row should show the loading spinner.
   *
   * A row spins while its own load/resume is in flight (loadingSessionId), and
   * also for the whole boot window when it is the session being restored: the
   * row is already highlighted from the predicted id (see activeItemKey) while
   * the session list and the real loadSession are still on their way. Without
   * this the highlight used to paint first and the spinner only appeared once
   * the background load started. It stays on until that load really finishes.
   */
  protected isSessionLoading(sessionId?: string | null): boolean {
    if (!sessionId) return false;
    const loadingId = this.acpService.loadingSessionId();
    if (loadingId === sessionId) return true;
    // Another session is already loading (the user clicked another row before
    // the restore finished): do not keep the predicted row spinning.
    if (loadingId) return false;
    if (!this.selectionPending() && !this.acpService.isRestoringPreviousSession()) return false;
    // Once the real id is bound, the background load owns the spinner above.
    if (this.acpService.sessionState().sessionId === sessionId) return false;
    const predictedId = this.restoringSidebarSessionId() ?? this.acpService.restoredSessionId();
    return predictedId === sessionId;
  }

  constructor() {
    // Hand the host a controller once the agent component exists, so it can open
    // persisted sessions without a global window event:
    //   Clover(..., (api) => api.loadSession({ sessionId, cwd?, agentId? }))
    const onReady = this.configService.getOnReady();
    if (onReady) {
      onReady({
        loadSession: (options) => this.loadExternalSession(options),
        newConversation: () => this.newConversation(),
      });
    }

    effect(() => {
      const sessionId = this.restoringSidebarSessionId();
      if (!sessionId || this.activeSessionId() !== sessionId) return;
      this.scrollRestoredSidebarItemIntoView(sessionId);
    });

    // Content-first: a session selected from the list (or created by sending a
    // message) opens the chat overlay automatically. Back-to-list clears the
    // session and flips isNewSession back to true, so this won't reopen it.
    effect(() => {
      if (this.layoutService.dockMode() !== 'content-first') return;
      if (this.acpService.isNewSession()) {
        this.contentFirstOpenSessionId.set(null);
        return;
      }
      const sessionId = this.acpService.sessionState().sessionId;
      if (sessionId) {
        this.contentFirstOpenSessionId.set(sessionId);
      }
    });

    // Content-first: lazily fetch the selected project's sessions once, so the
    // panel is not empty when the project was picked from the chat input menu.
    effect(() => {
      if (this.layoutService.dockMode() !== 'content-first') return;
      const project = this.selectedProject();
      if (!project || project.type !== 'project') return;
      if ((project.sessions?.length ?? 0) > 0) return;
      if (this.contentFirstLoadedProjects.has(project.path)) return;
      this.contentFirstLoadedProjects.add(project.path);
      void this.loadSessionsForProject(project.path);
    });

    // 初始的 isNewSession / selectedProjectPath 已由 AcpService 从本地镜像还原
    // （见 selected-project-cache.util），这里不再强制切回 New Task。
    // 外部宿主接管 session list（agentOnly 且隐藏内置列表）时，不查询项目/任务
    // 列表，也不恢复上次选中项；首帧直接进入新会话欢迎页。
    if (this.agentOnly() && !this.sessionlistView()) {
      this.acpService.selectionResolved.set(true);
      this.acpService.isRestoringPreviousSession.set(false);
      this.selectionPending.set(false);
      this.acpService.finishBoot();
      this.acpService.isNewSession.set(true);
    } else if (typeof window !== 'undefined') {
      this.acpService.listAll().then(() => {
        this.hydrateSelection();
      }).catch(err => {
        console.error('[Agent] Failed to list projects and tasks:', err);
        this.panelError.set(err?.message || 'Failed to list projects and tasks');
        // 列表拉不到时也必须收尾：首屏揭幕在等 selectionResolved，面板在等
        // finishBoot（isLoading 依赖它），漏掉就会永远停在「加载中」，
        // 连上面这条错误都看不到。收尾动作与 hydrateSelection 的 finally 保持一致。
        this.acpService.selectionResolved.set(true);
        this.acpService.isRestoringPreviousSession.set(false);
        this.selectionPending.set(false);
        this.acpService.finishBoot();
        // 什么都没还原出来：回到新会话形态，别让镜像预测的「有会话」挂住面板。
        this.acpService.isNewSession.set(true);
      });
    }
  }

  /**
   * Restores the project / session selection persisted on the current server.
   *
   * Called on startup and after switching servers: each server keeps its own
   * selected project, so the selection has to be re-read from whichever one
   * is now in use rather than carried over.
   */
  private async hydrateSelection(): Promise<void> {
    this.acpService.isRestoringPreviousSession.set(true);
    try {
      const p = await this.acpService.getSelectedProject();
      // 本地 IndexedDB 的聊天尾部缓存与上面的选中项请求并行读取；揭幕前等它回来，
      // 这样首帧揭幕时已经有缓存的会话尾部可用，不会先闪一次加载态。
      await this.acpService.whenChatViewportCacheReady();
      // 持久化选择已尘埃落定，面板该显示欢迎页还是聊天面板此刻就定了：
      // 有会话 → 聊天面板（稳定，不会再翻）；无会话 → 紧跟其后的 finishBoot()
      // 会让欢迎页顶上来。提前放行首屏揭幕（AppComponent 的 .clover-booting），
      // 恢复会话再慢也不会白屏等待。
      this.acpService.selectionResolved.set(true);
      // 服务端是权威：项目无条件覆盖镜像里的值（清空时也要真的清掉）。
      this.acpService.selectedProjectPath.set(p.selectedProject ?? null);
      // 有会话时立刻落定「非新会话」；没有会话时先保留镜像的预测，
      // 由 finally 在确认没还原出任何会话之后再翻回新会话 ——
      // 任务会话的 id 不在文件里，这里直接判 null 会先翻一次再翻回来。
      if (p.selectedSessionId) this.acpService.isNewSession.set(false);

      if (!p.selectedSessionId) {
        this.acpService.isRestoringPreviousSession.set(false);
        // Nothing to restore: end the boot loading state right away instead of
        // waiting for the (still pending) project/task listing.
        this.acpService.finishBoot();
      }

      const cur = this.acpService.getSelectedProjectInfo(p.selectedProject);
      if (!cur) return;

      if (cur.type === 'project') {
        if (p.selectedSessionId && this.layoutService.dockMode() === 'agent-first') {
          this.layoutService.setProjectsSectionCollapsed(false);
          this.layoutService.expandProject(cur.path);
        }
        await this.loadSessionsForProject(cur.path);
        if (p.selectedSessionId) {
          this.restoringSidebarSessionId.set(p.selectedSessionId);
          await this.loadSession(p.selectedSessionId);
        }
      } else if (cur.type === 'task') {
        if (this.layoutService.dockMode() === 'agent-first') {
          this.layoutService.setTasksSectionCollapsed(false);
        }
        if (cur.sessions?.length > 0) {
          // task: 页面刷新时加载 session 消息
          const sessionId = cur.sessions[0]?.sessionId;
          if (sessionId) {
            this.restoringSidebarSessionId.set(sessionId);
            await this.loadTaskSession(cur.id!, sessionId);
          }
        }
      }
    } finally {
      // 走到这里，「上次打开的会话」要么已经拿到、要么已经失败判空 —— 无论哪种，
      // 面板该显示欢迎页还是聊天面板都已确定，可以让首屏揭幕（AppComponent 的
      // .clover-booting 在等这个信号）。放在 finally 是为了让请求失败的路径也能揭幕，
      // 不至于靠 800ms 兜底。
      this.acpService.selectionResolved.set(true);
      // 走完还原流程仍然没有会话：镜像预测的「有会话」作废，回到新会话形态。
      // （成功还原时会话 id 已经在 sessionState 里，这里不会改动。）
      if (!this.acpService.sessionState().sessionId) {
        this.acpService.isNewSession.set(true);
      }
      // Whatever happened above, the selection is no longer unknown: let the
      // sidebar highlight resolve (even if it resolves to New Task). A session
      // load that is still in flight keeps `isLoading` true on its own.
      this.acpService.isRestoringPreviousSession.set(false);
      this.selectionPending.set(false);
      this.restoringSidebarSessionId.set(null);
      this.acpService.finishBoot();
      this.scrollActiveSidebarItemIntoView();
    }
  }

  private scrollActiveSidebarItemIntoView(): void {
    if (!isPlatformBrowser(this.platformId) || this.layoutService.dockMode() !== 'agent-first') return;

    requestAnimationFrame(() => {
      const activeItem = this.sidebarContent()?.nativeElement
        .querySelector<HTMLElement>('.task-item.active, .session-item.active');
      activeItem?.scrollIntoView({ block: 'nearest' });
    });
  }

  private scrollRestoredSidebarItemIntoView(sessionId: string): void {
    if (!isPlatformBrowser(this.platformId) || this.layoutService.dockMode() !== 'agent-first') return;

    requestAnimationFrame(() => {
      const sidebar = this.sidebarContent()?.nativeElement;
      const items = sidebar?.querySelectorAll<HTMLElement>(
        '.task-item[data-session-id], .session-item[data-session-id]'
      );
      const item = Array.from(items ?? []).find(row => row.dataset['sessionId'] === sessionId);
      item?.scrollIntoView({ block: 'nearest' });
    });
  }

  getInitial(name: string): string {
    return (name || '?')[0].toUpperCase();
  }

  /** Accent color of a project, reusing the sidebar palette. */
  getProjectColor(project: ProjectInfo): string {
    // 按 path 找 index，不能按 name：不同目录下可能有同名项目，按 name 会撞色。
    const index = this.projects().findIndex(p => p.path === project.path);
    return index >= 0 ? PROJECT_COLORS[index % PROJECT_COLORS.length] : 'transparent';
  }

  /** Switches the welcome screen's category tab. */
  protected selectWelcomeTab(id: WelcomeTabId): void {
    this.activeWelcomeTabId.set(id);
  }

  /** Prefills the chat input with a welcome quick-action prompt. */
  protected applyWelcomeAction(action: WelcomeAction): void {
    if (action.themeGenerator) {
      const seed = randomThemePromptSeed(this.lastThemeSeedLabel);
      this.lastThemeSeedLabel = seed.label;
      this.chatInput()?.prefillPrompt(`/${THEME_SKILL_NAME} ${buildThemePrompt(seed)}`);
      return;
    }
    if (action.promptKey) {
      this.chatInput()?.prefillPrompt(this.translations.translate(action.promptKey));
    }
  }

  /** Resets the embedded panel to a fresh conversation (host `newConversation`). */
  async newConversation(): Promise<void> {
    this.panelError.set(null);
    await this.closeContentFirstSession();
  }

  /** Loads a session requested by the host through the Clover(..., onReady) controller. */
  async loadExternalSession(detail: { sessionId: string; cwd?: string; agentId?: string }): Promise<void> {
    if (this.acpService.loadingSessionId()) return;
    this.leaveCollab();
    // The host can click a session before the boot-time agent list request has
    // finished; loadSessionInternal switches agents and needs the installed
    // list (otherwise it throws "Agent <id> not found").
    await this.acpService.loadInstalledAgents();
    const fallback = this.acpService.findSessionInfo(detail.sessionId, this.selectedProject());
    const cwd = detail.cwd || fallback.cwd;
    const agentId = detail.agentId || fallback.agentId;
    this.panelError.set(null);
    this.acpService.isNewSession.set(false);
    this.contentFirstOpenSessionId.set(detail.sessionId);
    try {
      await this.acpService.loadSession(detail.sessionId, cwd, agentId);
      this.acpService.selectedProjectPath.set(cwd || null);
      await this.acpService.saveSelectedSessionId(detail.sessionId);
      recordRecentOpenedSession(detail.sessionId);
    } catch (error: any) {
      console.error('[Agent] Failed to load session from host:', error);
      if (this.acpService.authRequired()) return;
      this.panelError.set(error?.message || this.translations.translate('workspace.agent.failedToLoadSession'));
    }
  }

  /** Content-first: open a session's chat content over the session list. */
  async openContentFirstSession(sessionId: string): Promise<void> {
    if (this.acpService.loadingSessionId()) return;
    // Show the overlay immediately; the chat component renders its loading state.
    this.contentFirstOpenSessionId.set(sessionId);
    await this.loadSession(sessionId);
  }

  /**
   * Content-first: close the session content overlay and return to the list.
   * The session selection is cleared (keeping the project), so the next message
   * starts a fresh session as described by the panel behaviour.
   *
   * Allowed while the turn is still running: closing the overlay only detaches
   * this view, the prompt keeps going on the server and the list row keeps its
   * processing indicator, so the user can come back later and pick the turn up
   * through the normal replay path.
   */
  async closeContentFirstSession(): Promise<void> {
    this.contentFirstOpenSessionId.set(null);
    await this.acpService.saveSelectedSessionId(null);
    await this.acpService.disconnect();
    this.acpService.isNewSession.set(true);
    // disconnect() resets sessionState; restore the persisted config selectors.
    void this.acpService.reloadConfigOptions();
  }

  switchToTasksView(): void {
    this.acpService.saveSelectedProject(null);
    this.acpService.saveSelectedSessionId(null);
  }

  selectProject(path: string): void {
    const projectInfo = this.acpService.projects().find(p => p.path === path);
    if (!projectInfo) return;

    if (this.isProjectCollapsed(projectInfo.path)) {
      this.expandProject(projectInfo.path);
    } else {
      this.toggleProjectCollapse(projectInfo.path);
    }

    this.acpService.saveSelectedProject(projectInfo.path);
    if (!projectInfo.sessions?.length) {
      this.loadSessionsForProject(projectInfo.path);
    }
  }

  toggleProjectCollapse(path: string): void {
    this.applyProjectCollapseChange(path, () => this.layoutService.toggleProjectCollapsed(path));
  }

  expandProject(path: string): void {
    this.applyProjectCollapseChange(path, () => this.layoutService.expandProject(path));
  }

  /**
   * Runs a project fold/unfold mutation while keeping the toggled project row
   * visually anchored in the sidebar.
   *
   * All sessions of every project live inline in the single `.sidebar-content`
   * scroller. Folding a project with many sessions shrinks `scrollHeight`, so
   * the browser clamps `scrollTop` and the row would jump down; unfolding then
   * let scroll anchoring pull `scrollTop` back. With `overflow-anchor: none`
   * on the scroller, this restores `scrollTop` from the row's content offset
   * after render so the row stays put in both directions. When folding leaves
   * too little content for the old offset, a matching bottom padding keeps the
   * scroller tall enough to hold `scrollTop` without clamping.
   */
  private applyProjectCollapseChange(path: string, mutate: () => void): void {
    const scroller = this.sidebarContent()?.nativeElement ?? null;
    const row = scroller ? this.findProjectRow(scroller, path) : null;
    const topBefore = row && scroller
      ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      : null;

    mutate();

    if (!row || !scroller || topBefore === null) return;
    // Wait for the `@if` block to add/remove the session list and lay out.
    afterNextRender(() => {
      // Row offset in the scroller's content (impervious to scrollTop changes).
      const rowOffset = row.getBoundingClientRect().top
        - scroller.getBoundingClientRect().top
        + scroller.scrollTop;
      const wanted = Math.max(0, rowOffset - topBefore);

      // Drop any previous spacer first so the natural max scroll is measured cleanly.
      scroller.style.paddingBottom = '';
      const naturalMax = scroller.scrollHeight - scroller.clientHeight;
      // Collapsing can leave less content below than the viewport needs to keep
      // the row at its old offset; pad the bottom just enough to keep `wanted`
      // reachable instead of letting the browser clamp scrollTop and move the row.
      if (wanted > naturalMax) {
        scroller.style.paddingBottom = `${wanted - naturalMax}px`;
      }
      scroller.scrollTop = wanted;
    }, { injector: this.injector });
  }

  /** Finds a project row by exact path (avoids CSS selector escaping for Windows paths). */
  private findProjectRow(scroller: HTMLElement, path: string): HTMLElement | null {
    const rows = scroller.querySelectorAll<HTMLElement>('.project-item[data-project-path]');
    return Array.from(rows).find(row => row.dataset['projectPath'] === path) ?? null;
  }

  isProjectCollapsed(path: string): boolean {
    return this.layoutService.isProjectCollapsed(path);
  }

  private async loadSessionsForProject(cwd: string): Promise<void> {
    // 转发到 AcpService：重入守卫放在服务层，内容区选文件夹等其它入口共用同一把锁，
    // 避免两处并发拉取同一目录的会话。
    await this.acpService.loadSessionsForProject(cwd);
  }

  async loadSession(sessionId: string): Promise<void> {
    if (this.acpService.loadingSessionId()) return;
    this.leaveCollab();
    const { cwd, agentId } = this.acpService.findSessionInfo(sessionId, this.selectedProject());
    this.panelError.set(null);
    this.acpService.isNewSession.set(false);

    try {
      await this.acpService.loadSession(sessionId, cwd, agentId);
      this.acpService.selectedProjectPath.set(cwd || null);
      await this.acpService.saveSelectedSessionId(sessionId);
      recordRecentOpenedSession(sessionId);
    } catch (error: any) {
      console.error('[Agent] Failed to load session:', error);
      // A sign-in prompt is showing instead: the raw 428 text would outlive it.
      if (this.acpService.authRequired()) return;
      this.panelError.set(error?.message || this.translations.translate('workspace.agent.failedToLoadSession'));
    }
  }

  async resumeSession(sessionId: string): Promise<void> {
    if (this.acpService.loadingSessionId()) return;
    this.leaveCollab();
    const { cwd, agentId } = this.acpService.findSessionInfo(sessionId, this.selectedProject());
    this.panelError.set(null);
    this.acpService.isNewSession.set(false);

    try {
      await this.acpService.resumeSession(sessionId, cwd, agentId, undefined);
      this.acpService.selectedProjectPath.set(cwd || null);
      await this.acpService.saveSelectedSessionId(sessionId);
      recordRecentOpenedSession(sessionId);
    } catch (error: any) {
      console.error('[Agent] Failed to resume session:', error);
      // A sign-in prompt is showing instead: the raw 428 text would outlive it.
      if (this.acpService.authRequired()) return;
      this.panelError.set(error?.message || this.translations.translate('workspace.agent.failedToResumeSession'));
    }
  }

  async deleteSession(event: MouseEvent, sessionId: string, agentId?: string): Promise<void> {
    event.stopPropagation();
    if (!confirm(this.translations.translate('workspace.agent.confirmDeleteSession'))) return;

    const owner = this.acpService.projects()
      .find(p => p.sessions?.some(s => s.sessionId === sessionId));
    const wasActive = this.activeSessionId() === sessionId;
    const index = owner ? this.sessionsOf(owner).findIndex(s => s.sessionId === sessionId) : -1;

    for (const project of this.acpService.projects()) {
      const record = project.sessions?.find(s => s.sessionId === sessionId);
      if (record) {
        // 服务端没有该会话的内存记录时（后端重启 / 会话只出现在 agent 列表里），
        // 需要 agentId 才能解析 agent 完成删除。记录先被移除，所以必须提前取。
        agentId = agentId || record.agentId;
        await this.acpService.deleteSessionFromProject(project.path, sessionId);
        break;
      }
    }
    await this.acpService.deleteSession(sessionId, agentId);

    // 只有删除的是当前激活会话时才自动跳转
    if (!wasActive) return;
    if (!owner) {
      await this.resetToNewTask();
      return;
    }

    // 按 path 回找 owner，不能按 name：不同目录下可能有同名项目，按 name 会找到
    // 另一个项目，导致跳转到错误的项目下。
    const refreshed = this.acpService.projects().find(p => p.path === owner.path);
    const next = refreshed ? this.pickNeighbor(this.sessionsOf(refreshed), index) : null;
    if (next) {
      await this.loadSession(next.sessionId);
    } else if (refreshed) {
      // 该项目已无会话：停留在项目上，仅清空右侧面板
      await this.resetSessionPanelKeepingSelection(refreshed.path);
    } else {
      await this.resetToNewTask();
    }
  }

  /** Opens the custom context menu on a session row (suppresses the browser's native menu). */
  showSessionContextMenu(evt: MouseEvent, session: SessionWithAgent): void {
    evt.preventDefault();
    evt.stopPropagation();
    // 同一时间只显示一个自定义菜单
    this.projectMenuOpen = false;
    this.contextSession = session;
    this.sessionMenuInitiator = this.cursorDomRect(evt);
    this.sessionMenuOpen = true;
  }

  /** Menu item click: always close first, then dispatch to the existing session actions. */
  onSessionMenuAction(action: 'load' | 'resume' | 'delete', evt: MouseEvent): void {
    this.sessionMenuOpen = false;
    const session = this.contextSession;
    this.contextSession = null;
    if (!session || this.acpService.loadingSessionId()) return;

    if (action === 'load') {
      void this.loadSession(session.sessionId);
    } else if (action === 'resume') {
      void this.resumeSession(session.sessionId);
    } else {
      void this.deleteSession(evt, session.sessionId, session.agentId);
    }
  }

  /** ⋯ button click: open the custom dropdown anchored at the button (re-click closes it). */
  showProjectMenu(evt: MouseEvent, project: ProjectInfo): void {
    evt.stopPropagation();
    if (this.projectMenuOpen && this.contextProject?.name === project.name) {
      this.projectMenuOpen = false;
      this.contextProject = null;
      return;
    }
    const anchor = ((evt.currentTarget as HTMLElement | null) || evt.target) as HTMLElement;
    this.openProjectMenu(project, anchor.getBoundingClientRect());
  }

  /** ⋯ button right-click: open the same menu as a context menu at the cursor. */
  showProjectContextMenu(evt: MouseEvent, project: ProjectInfo): void {
    evt.preventDefault();
    evt.stopPropagation();
    this.openProjectMenu(project, this.cursorDomRect(evt));
  }

  private openProjectMenu(project: ProjectInfo, initiator: DOMRect): void {
    // 同一时间只显示一个自定义菜单
    this.sessionMenuOpen = false;
    this.contextProject = project;
    this.projectMenuInitiator = initiator;
    this.projectMenuOpen = true;
  }

  /** Menu item click: always close first, then dispatch to the existing project actions. */
  onProjectMenuAction(action: 'toggle-collapse' | 'delete' | 'collab', evt: MouseEvent): void {
    this.projectMenuOpen = false;
    const project = this.contextProject;
    this.contextProject = null;
    if (!project) return;

    if (action === 'toggle-collapse') {
      this.toggleProjectCollapse(project.path);
    } else if (action === 'collab') {
      void this.openCollab(project);
    } else {
      void this.deleteProject(evt, project);
    }
  }

  /** Opens the multi-agent collaboration panel for the project. */
  async openCollab(project: ProjectInfo): Promise<void> {
    try {
      await this.collabService.open(project);
    } catch (error) {
      console.error('[Agent] Failed to open collaboration panel:', error);
    }
  }

  /** Closes the collaboration panel and releases its space/sessions. */
  closeCollab(): void {
    this.collabService.close();
  }

  /** Leaving the collaboration view for a regular session/task flow. */
  private leaveCollab(): void {
    if (this.collabService.panelOpen()) {
      this.collabService.close();
    }
  }

  /** Pseudo DOMRect anchored at the cursor, for ast-menu positioning/viewport flipping. */
  private cursorDomRect(evt: MouseEvent): DOMRect {
    return {
      x: evt.clientX,
      y: evt.clientY,
      left: evt.clientX,
      top: evt.clientY,
      bottom: evt.clientY,
      right: evt.clientX,
      width: 0,
      height: 0,
      toJSON: () => { },
    };
  }

  async createNewTask(keepSelectedPath = false): Promise<void> {
    // disconnect() 会重置 sessionState，先取当前会话的工作目录
    const selectedPath = keepSelectedPath
      ? (this.acpService.sessionState().cwd || this.acpService.selectedProjectPath())
      : null;
    this.leaveCollab();
    this.panelError.set(null);
    // content-first 下内容面板常开（收放入口在 content 组件右上角），新建任务不应去关它；
    // 只有 agent-first 才顺带收起内容面板，状态写入 agent-first 自己的参数集
    if (this.layoutService.dockMode() === 'agent-first') {
      this.layoutService.toggleAstContentPanel(false);
    }
    // 通知父组件把关闭后的布局状态同步进 dock 快照
    this.layoutChanged.emit();
    await this.acpService.saveSelectedSessionId(null);
    if (keepSelectedPath && selectedPath) {
      // new chat：保留当前会话的目录，不清空 selectedProjectPath（避免内容区先清后载）
      await this.acpService.disconnect();
      this.acpService.isNewSession.set(true);
      if (selectedPath !== this.acpService.selectedProjectPath()) {
        await this.acpService.saveSelectedProject(selectedPath);
      }
    } else {
      // 先清空 selectedProject，再设 isNewSession，
      // 防止 effect 在 selectedProject 仍指向 Task 时触发 loadTaskSession
      await this.acpService.saveSelectedProject(null);
      await this.acpService.disconnect();
      this.acpService.isNewSession.set(true);
    }
    // disconnect 重置了 sessionState（含 configOptions），重新拉取
    // 当前 agent 持久化的配置，恢复 mode/model 选择器
    void this.acpService.reloadConfigOptions();
  }

  async deleteTask(event: MouseEvent, taskId: string): Promise<void> {
    event.stopPropagation();
    if (!confirm(this.translations.translate('workspace.agent.confirmDeleteTask'))) return;

    const selected = this.selectedProject();
    const wasActive = selected?.type === 'task' && selected.id === taskId;
    const index = this.filteredTasks().findIndex(t => t.id === taskId);

    await this.acpService.deleteTask(taskId);

    // 只有删除的是当前激活任务时才自动跳转，删除背景项保持当前视图不变
    if (!wasActive) return;

    const next = this.pickNeighbor(this.filteredTasks(), index);
    if (!next) {
      // 列表已空：回到 New Task
      await this.resetToNewTask();
      return;
    }

    const nextSessionId = next.sessions?.[0]?.sessionId;
    if (next.id && nextSessionId) {
      await this.loadTaskSession(next.id, nextSessionId);
    } else {
      // 兜底：任务没有可加载的会话时，选中该任务并清空右侧面板
      await this.resetSessionPanelKeepingSelection(next.path);
    }
  }

  /**
   * 删除后选取相邻项：优先取删除位置上的下一项，没有则回退到上一项。
   * `indexBeforeRemoval` 是被删项在「删除前可见列表」中的下标。
   */
  private pickNeighbor<T>(remaining: T[], indexBeforeRemoval: number): T | null {
    if (!remaining.length) return null;
    const index = Math.min(Math.max(indexBeforeRemoval, 0), remaining.length - 1);
    return remaining[index] ?? null;
  }

  /** 删除后没有可跳转项时，回到 New Task 初始状态（不改动布局）。 */
  private async resetToNewTask(): Promise<void> {
    this.leaveCollab();
    this.panelError.set(null);
    await this.acpService.saveSelectedSessionId(null);
    await this.acpService.saveSelectedProject(null);
    await this.acpService.disconnect();
    this.acpService.isNewSession.set(true);
    void this.acpService.reloadConfigOptions();
  }

  /** 清空当前会话并重置右侧面板，但保留指定项目/任务为选中项。 */
  private async resetSessionPanelKeepingSelection(path: string): Promise<void> {
    this.panelError.set(null);
    await this.acpService.saveSelectedSessionId(null);
    await this.acpService.disconnect();
    await this.acpService.saveSelectedProject(path);
    this.acpService.isNewSession.set(true);
    void this.acpService.reloadConfigOptions();
  }

  async loadTaskSession(taskId: string, sessionId: string): Promise<void> {
    const task = this.acpService.tasks().find(t => t.id === taskId);
    if (!task) return;
    if (this.acpService.loadingSessionId()) return;
    this.leaveCollab();
    this.panelError.set(null);
    this.acpService.saveSelectedProject(task.path || null);

    // 已在此任务会话上（真实 ACP 会话 id 匹配）且连接中，直接打开面板
    if (this.acpService.sessionState().sessionId === sessionId && this.acpService.sessionState().isConnected) {
      return;
    }

    this.acpService.isNewSession.set(false);
    // 用任务记录的标题填充会话标题（任务会话通常不在 sessions 列表，无法回填）
    if (task.name) {
      this.acpService.sessionState.update(s => ({ ...s, title: task.name }));
    }

    const agentId = task.sessions?.find(s => s.sessionId === sessionId)?.agentId;
    try {
      await this.acpService.loadSession(sessionId, task.path, agentId);
      recordRecentOpenedSession(sessionId);
    } catch (error: any) {
      console.error('[Agent] Failed to load task session:', error);
      // A sign-in prompt is showing instead: the raw 428 text would outlive it.
      if (this.acpService.authRequired()) return;
      this.panelError.set(error?.message || this.translations.translate('workspace.agent.failedToLoadSession'));
    }
  }

  /**
   * Opens an entry picked from the welcome screen's "Recent" list.
   *
   * Task entries go through `loadTaskSession` (it selects the task and
   * backfills the session title), project sessions through `loadSession`.
   */
  async openRecentSession(entry: RecentSessionEntry): Promise<void> {
    if (this.acpService.loadingSessionId()) return;
    if (entry.kind === 'task' && entry.taskId) {
      await this.loadTaskSession(entry.taskId, entry.sessionId);
    } else {
      await this.loadSession(entry.sessionId);
    }
  }

  getAgentName(agentId?: string): string {
    const agent = this.acpService.findInstalledAgent(agentId);
    return agent?.name || 'Unknown';
  }

  getAgentIcon(agentId?: string): string {
    const icons: Record<string, string> = {
      opencode: 'OC',
      claude: 'CL',
      codex: 'CX',
      gemini: 'GM',
      qwen: 'QW',
      augment: 'AU',
    };
    const normalizedId = agentId?.trim();
    if (!normalizedId) return '??';
    const icon = icons[normalizedId.toLowerCase()];
    if (icon) return icon;

    const agentName = this.getAgentName(normalizedId);
    const label = agentName === 'Unknown' ? normalizedId : agentName;
    const words = label
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[\s._/-]+/)
      .filter(Boolean);

    if (words.length === 0) return '??';
    return (words.length > 1
      ? `${words[0][0]}${words[1][0]}`
      : words[0].slice(0, 2)
    ).toUpperCase();
  }

  getRelativeTime(dateStr?: string): string {
    this.translationRevisionSignal();
    return formatRelativeTime(
      dateStr,
      this.translations.locale(),
      this.translations.translate('workspace.overview.relativeTime.justNow'),
    );
  }

  onSearchInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.searchQuery.set(value);
  }

  // ============================================================================
  // Project management
  // ============================================================================

  openFolderPicker(): void {
    const picker = this.filePicker();
    if (picker) {
      picker.openFolderPicker();
    }
  }

  async onFolderSelected(result: { path: string; kind: 'folder' | 'file' }): Promise<void> {
    if (result.kind !== 'folder') return;

    const path = result.path;
    const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
    const name = parts[parts.length - 1] || '';

    if (!name) return;

    try {
      await this.acpService.addProject(name, path);
    } catch (error: any) {
      console.error('[Agent] Failed to add project:', error?.message || error);
      alert(this.translations.translate('workspace.agent.failedToAddProject', {
        detail: error?.message || this.translations.translate('workspace.agent.unknownError'),
      }));
    }
  }

  async deleteProject(event: MouseEvent, project: ProjectInfo): Promise<void> {
    event.stopPropagation();
    if (!confirm(this.translations.translate('workspace.agent.confirmDeleteProject', { name: project.name }))) return;

    const selected = this.selectedProject();
    const wasActive = selected?.type === 'project' && selected.path === project.path;
    const index = this.projects().findIndex(p => p.path === project.path);

    // deleteProject 内部会刷新 projects 列表
    await this.acpService.deleteProject(project.path);

    // 只有删除的是当前选中项目时才自动跳转
    if (!wasActive) {
      if(this.projects().length == 0) {
        await this.acpService.saveSelectedSessionId(null);
        await this.acpService.saveSelectedProject(null);
      }
      return
    }

    const next = this.pickNeighbor(this.projects(), index);
    // 先回到 New Task 清空旧项目残留，再选中下一个项目
    await this.resetToNewTask();
    if (next) {
      this.selectProject(next.path);
    }
  }
}
