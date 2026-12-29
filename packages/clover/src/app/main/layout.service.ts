import { Injectable, afterNextRender, computed, effect, inject, signal } from '@angular/core';
import { MyConfigService } from '../my-config.service';

/**
 * Dock 布局模式，只有两种：
 * - agent-first：Agent 在左，Content 在右；Content 面板的展开/收起入口在 Agent 面板右上角
 * - content-first：Content 在左，Agent 在右；Agent 面板的展开/收起入口在 Content 组件右上角
 * 两种模式的展开态互不影响，各自记录在自己的参数集里。
 */
export type DockMode = 'agent-first' | 'content-first';

/** content-first 左栏视图：文件树 / 搜索 / 插件 */
export type ContentSidebarView = 'explorer' | 'search' | 'plugins';

/** localStorage key holding the whole UI-state document. */
const UI_STATE_KEY = 'clover_ui_state';

/** Schema version of the document; a mismatch drops the stored value. */
const UI_STATE_VERSION = 1;

export const DEFAULT_SELECTED_MODEL = 'deepseek-v4-flash';
export const DEFAULT_NOTIFICATION_DURATION = 5;

/** View/layout part of the document: pure presentation state. */
export interface CloverViewState {
  dockMode: DockMode;
  contentSidebarView: ContentSidebarView;
  sidebarCollapsed: boolean;
  tasksSectionCollapsed: boolean;
  projectsSectionCollapsed: boolean;
  agentPanelOpen: boolean;
  astContentPanelOpen: boolean;
  overviewOpen: boolean;
  workspaceOpen: boolean;
}

/**
 * The single persisted UI state: everything the user changes while operating
 * the app and expects to find again after a reload.
 *
 * Kept deliberately small and flat. Theme values are NOT part of it — the
 * inline script in index.html reads them synchronously before Angular boots.
 */
export interface CloverUiState {
  version: number;
  /** Selected agent id; null while the selection is still unknown. */
  selectedAgentId: string | null;
  /** Project paths whose session list is collapsed in the sidebar. */
  collapsedProjects: string[];
  selectedModel: string;
  notificationDuration: number;
  view: CloverViewState;
}

const DEFAULT_VIEW_STATE: CloverViewState = {
  dockMode: 'agent-first',
  contentSidebarView: 'explorer',
  sidebarCollapsed: false,
  tasksSectionCollapsed: false,
  projectsSectionCollapsed: false,
  agentPanelOpen: true,
  astContentPanelOpen: false,
  overviewOpen: false,
  workspaceOpen: false,
};

const DEFAULT_UI_STATE: CloverUiState = {
  version: UI_STATE_VERSION,
  selectedAgentId: null,
  collapsedProjects: [],
  selectedModel: DEFAULT_SELECTED_MODEL,
  notificationDuration: DEFAULT_NOTIFICATION_DURATION,
  view: DEFAULT_VIEW_STATE,
};

/** Accepts a boolean, otherwise falls back (stored data may be hand-edited). */
function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Keeps the non-empty strings of an array, de-duplicated. */
function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0));
  return [...unique];
}

/** Accepts a non-negative finite number, otherwise falls back. */
function readDuration(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/** Rebuilds the view part of the document, field by field. */
function normalizeViewState(raw: unknown): CloverViewState {
  const view = (raw ?? {}) as Record<string, unknown>;
  const sidebarView = view['contentSidebarView'];
  return {
    dockMode: view['dockMode'] === 'content-first' ? 'content-first' : DEFAULT_VIEW_STATE.dockMode,
    contentSidebarView: sidebarView === 'search' || sidebarView === 'plugins'
      ? sidebarView
      : DEFAULT_VIEW_STATE.contentSidebarView,
    sidebarCollapsed: readBoolean(view['sidebarCollapsed'], DEFAULT_VIEW_STATE.sidebarCollapsed),
    tasksSectionCollapsed: readBoolean(view['tasksSectionCollapsed'], DEFAULT_VIEW_STATE.tasksSectionCollapsed),
    projectsSectionCollapsed: readBoolean(view['projectsSectionCollapsed'], DEFAULT_VIEW_STATE.projectsSectionCollapsed),
    agentPanelOpen: readBoolean(view['agentPanelOpen'], DEFAULT_VIEW_STATE.agentPanelOpen),
    astContentPanelOpen: readBoolean(view['astContentPanelOpen'], DEFAULT_VIEW_STATE.astContentPanelOpen),
    overviewOpen: readBoolean(view['overviewOpen'], DEFAULT_VIEW_STATE.overviewOpen),
    workspaceOpen: readBoolean(view['workspaceOpen'], DEFAULT_VIEW_STATE.workspaceOpen),
  };
}

/** Rebuilds a well-formed document from anything that was stored. */
function normalizeUiState(raw: unknown): CloverUiState {
  const state = (raw ?? {}) as Record<string, unknown>;
  const selectedAgentId = state['selectedAgentId'];
  const selectedModel = state['selectedModel'];
  return {
    version: UI_STATE_VERSION,
    selectedAgentId: typeof selectedAgentId === 'string' && selectedAgentId ? selectedAgentId : null,
    collapsedProjects: readStringList(state['collapsedProjects']),
    selectedModel: typeof selectedModel === 'string' && selectedModel ? selectedModel : DEFAULT_SELECTED_MODEL,
    notificationDuration: readDuration(state['notificationDuration'], DEFAULT_NOTIFICATION_DURATION),
    view: normalizeViewState(state['view']),
  };
}

/** Writes the document; quota or serialization failures are ignored. */
function persistUiState(state: CloverUiState): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify(state));
  } catch {
    // ignore quota/serialization failures
  }
}

/**
 * Reads the stored document, falling back to the defaults when it is missing,
 * unreadable, corrupt or written by an incompatible schema version.
 *
 * Browser only: it is invoked after the first render (see the constructor of
 * {@link LayoutService}), never during SSR.
 */
function loadUiState(): CloverUiState {
  if (typeof localStorage === 'undefined') return DEFAULT_UI_STATE;
  try {
    const raw = localStorage.getItem(UI_STATE_KEY);
    if (!raw) return DEFAULT_UI_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_UI_STATE;
    if ((parsed as { version?: unknown }).version !== UI_STATE_VERSION) return DEFAULT_UI_STATE;
    return normalizeUiState(parsed);
  } catch {
    return DEFAULT_UI_STATE;
  }
}

/**
 * Single source of truth for the app's view state and small user preferences
 * (dock mode, panel expansion, sidebar sections, selected agent/model).
 *
 * The whole document lives in one signal and is written to localStorage by a
 * single effect, so every persisted value shares one key and one write path.
 * All state accessors are read-only computeds; the setters below are the only
 * way to change them.
 */
@Injectable({ providedIn: 'root' })
export class LayoutService {
  private readonly configService = inject(MyConfigService);

  /** Agent-only embedding: lock content-first layout and never touch persisted UI state. */
  readonly agentOnly = computed(() => this.configService.getAgentOnly());

  /** The persisted UI-state document. See {@link CloverUiState}. */
  private readonly uiState = signal<CloverUiState>(DEFAULT_UI_STATE);

  /** False until the stored document has been read; blocks writes before that. */
  private hydrated = false;

  private readonly view = computed(() => this.uiState().view);

  /** Current dock layout mode. */
  readonly dockMode = computed(() => this.agentOnly() ? 'content-first' : this.view().dockMode);

  /** 中间面板（编辑器）是否展开 */
  readonly astContentPanelOpen = computed(() => this.agentOnly() ? false : this.view().astContentPanelOpen);

  /** Agent 面板是否展开 */
  readonly agentPanelOpen = computed(() => this.agentOnly() ? true : this.view().agentPanelOpen);

  /** Overview 面板是否展开。仅 content-first 模式下可达（入口图标在 Agent 面板右上角） */
  readonly overviewOpen = computed(() => this.agentOnly() ? false : this.view().overviewOpen);

  /** Workspace 面板是否展开。仅 agent-first 模式下可达（入口图标在 Agent 面板右上角） */
  readonly workspaceOpen = computed(() => this.agentOnly() ? false : this.view().workspaceOpen);

  /** content-first 左栏当前视图，App 活动栏与 Content 面板共用 */
  readonly contentSidebarView = computed(() => this.view().contentSidebarView);

  /** 左侧会话侧边栏是否收起 */
  readonly sidebarCollapsed = computed(() => this.view().sidebarCollapsed);

  /** Tasks 区域是否折叠 */
  readonly tasksSectionCollapsed = computed(() => this.view().tasksSectionCollapsed);

  /** Projects 区域是否折叠 */
  readonly projectsSectionCollapsed = computed(() => this.view().projectsSectionCollapsed);

  /** Id of the agent the user last picked; drives the initial selection. */
  readonly selectedAgentId = computed(() => this.uiState().selectedAgentId);

  /** Project paths whose session list is collapsed in the sidebar. */
  readonly collapsedProjects = computed<ReadonlySet<string>>(() => new Set(this.uiState().collapsedProjects));

  /** Model picked in Settings; read by the settings UI. */
  readonly selectedModel = computed(() => this.uiState().selectedModel);

  /** How long notifications stay on screen, in seconds. */
  readonly notificationDuration = computed(() => this.uiState().notificationDuration);

  constructor() {
    // Restore after the first render: the document feeds structural template
    // branches, so reading it before hydration would desync the SSR markup.
    afterNextRender(() => {
      if (this.agentOnly()) return;
      this.uiState.set(loadUiState());
      this.hydrated = true;
    });

    effect(() => {
      const state = this.uiState();
      // Never write the defaults over the stored document before it is read,
      // and never overwrite the desktop layout while embedded in agent-only mode.
      if (!this.hydrated || this.agentOnly()) return;
      persistUiState(state);
    });
  }

  private patchState(patch: Partial<CloverUiState>): void {
    if (this.agentOnly()) return;
    this.uiState.update(state => ({ ...state, ...patch }));
  }

  private patchView(patch: Partial<CloverViewState>): void {
    if (this.agentOnly()) return;
    this.uiState.update(state => ({ ...state, view: { ...state.view, ...patch } }));
  }

  setDockMode(mode: DockMode): void {
    this.patchView({ dockMode: mode });
  }

  setAstContentPanelOpen(open: boolean): void {
    this.patchView({ astContentPanelOpen: open });
  }

  toggleAstContentPanel(value?: boolean): void {
    // Toggle the AST content panel. If a value is provided, set it to that value; otherwise, toggle the current state.
    this.setAstContentPanelOpen(value !== undefined ? value : !this.astContentPanelOpen());
  }

  setAgentPanelOpen(open: boolean): void {
    this.patchView({ agentPanelOpen: open });
  }

  toggleAgentPanel(): void {
    this.setAgentPanelOpen(!this.agentPanelOpen());
  }

  setOverviewOpen(open: boolean): void {
    this.patchView({ overviewOpen: open });
  }

  toggleOverview(): void {
    this.setOverviewOpen(!this.overviewOpen());
  }

  setWorkspaceOpen(open: boolean): void {
    this.patchView({ workspaceOpen: open });
  }

  toggleWorkspace(): void {
    this.setWorkspaceOpen(!this.workspaceOpen());
  }

  setContentSidebarView(view: ContentSidebarView): void {
    this.patchView({ contentSidebarView: view });
  }

  setSidebarCollapsed(collapsed: boolean): void {
    this.patchView({ sidebarCollapsed: collapsed });
  }

  toggleSidebar(): void {
    this.setSidebarCollapsed(!this.sidebarCollapsed());
  }

  setTasksSectionCollapsed(collapsed: boolean): void {
    this.patchView({ tasksSectionCollapsed: collapsed });
  }

  toggleTasksSection(): void {
    this.setTasksSectionCollapsed(!this.tasksSectionCollapsed());
  }

  setProjectsSectionCollapsed(collapsed: boolean): void {
    this.patchView({ projectsSectionCollapsed: collapsed });
  }

  toggleProjectsSection(): void {
    this.setProjectsSectionCollapsed(!this.projectsSectionCollapsed());
  }

  /** Remembers the agent pick; a null id clears it (no agent selected yet). */
  setSelectedAgentId(id: string | null): void {
    this.patchState({ selectedAgentId: id || null });
  }

  /** Replaces the collapsed-project set, stored sorted so writes stay stable. */
  setCollapsedProjects(paths: Iterable<string>): void {
    this.patchState({ collapsedProjects: [...new Set(paths)].sort() });
  }

  toggleProjectCollapsed(path: string): void {
    if (this.isProjectCollapsed(path)) {
      this.expandProject(path);
      return;
    }
    this.setCollapsedProjects([...this.collapsedProjects(), path]);
  }

  expandProject(path: string): void {
    const collapsed = this.collapsedProjects();
    if (!collapsed.has(path)) return;
    const next = new Set(collapsed);
    next.delete(path);
    this.setCollapsedProjects(next);
  }

  isProjectCollapsed(path: string): boolean {
    return this.collapsedProjects().has(path);
  }

  setSelectedModel(model: string): void {
    this.patchState({ selectedModel: model });
  }

  setNotificationDuration(seconds: number): void {
    this.patchState({ notificationDuration: readDuration(seconds, DEFAULT_NOTIFICATION_DURATION) });
  }
}