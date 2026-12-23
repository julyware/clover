import { AfterViewInit, Component, OnChanges, OnDestroy, OnInit, SimpleChanges, computed, effect, inject, input, output, resource, signal, viewChild } from '@angular/core';
import { CoreService } from '../../core.service';
import { AstApiComponent } from '../../shared/ast-api/ast-api.component';
import { AstTabComponent } from '../../shared/ast-tab/ast-tab.component';

import { FormsModule } from '@angular/forms';
import { AstTabGroupComponent } from '../../shared/ast-tab/ast-tab-group/ast-tab-group.component';

import { file, write } from 'opfs-tools';
import {
  AstTreeComponent, assignDeepLevel, pickParentObject, expandAncestorsIfActive, 
  findActiveNode, findNodeById, reset, ResetType, getNodeAbsolutePath, generateDirectoryPath, computeFileIcons } from '../../shared/ast-tree/ast-tree.component';
import { AddProjectComponent } from '../add-project/add-project.component';
import { AstDraggableComponent } from '../../shared/ast-draggable/ast-draggable.component';
import { AstTreeNode, EditorReveal, NoN_SELECTION } from '../../shared/model';
import { ExplorerComponent } from '../../shared/explorer/explorer.component';
import { MyConfigService } from '../../my-config.service';
import { AutoSaver } from '../../auto-saver';
import { CdkDragDrop, moveItemInArray } from '@angular/cdk/drag-drop';
import { NoteBookComponent } from '../../shared/notebook/notebook.component';
import { NodeDef } from '@julyware/common';
import { NotificationService } from '../../shared/notification/notification.service';
import { AstModalComponent } from '../../shared/ast-modal/ast-modal.component';
import { normalizeApiSpec } from "api-render-ui"
import { LocalServerService } from '../../shared/local-server/local-server.service';
import { FilePickerDialogComponent } from '../../shared/file-picker-dialog/file-picker-dialog.component';
import { SettingsService } from '../settings/settings.service';
import { AcpService, type ProjectInfo } from '../../shared/acp/acp.service';
import { LayoutService } from '../layout.service';
import { OverviewComponent } from '../overview/overview.component';
import { TranslatePipe } from '../../shared/i18n/translate.pipe';
import { TranslationService } from '../../shared/i18n/translation.service';
import { KeepAliveDirective } from '../../shared/keep-alive.directive';
import { WorkspaceSearchComponent } from './search/workspace-search.component';
import type { SearchOpenTarget } from '../../shared/local-server/search.types';

interface WebSocketRequest {
  action: string;
  objectKey: string;
  requestId?: string;
}

interface WebSocketResponse {
  type: string;
  success: boolean;
  requestId?: string;
  objectKey?: string;
  fileName?: string;
  contentType?: string;
  size?: number;
  data?: string; // Base64 encoded data
  message?: string;
}

@Component({
  selector: 'div[ast-content]',
  templateUrl: './content.component.html',
  styleUrls: ['./content.component.css'],
  standalone: true,
  imports: [FormsModule, ExplorerComponent, AstTabGroupComponent, AstTabComponent, AstApiComponent, AstTreeComponent, AddProjectComponent, AstModalComponent,
    NoteBookComponent, FilePickerDialogComponent, OverviewComponent, TranslatePipe,
    WorkspaceSearchComponent, KeepAliveDirective
  ]
})
export class ContentComponent extends AstDraggableComponent implements OnInit, OnChanges, AfterViewInit, OnDestroy {
  readonly hasNativeTitleBar = input(true);
  readonly addProjectComponent = viewChild(AddProjectComponent);
  readonly filePicker = viewChild(FilePickerDialogComponent);
  public myConfigService = inject(MyConfigService)
  public coreService = inject(CoreService);
  public notificationService = inject(NotificationService);
  private localServerService = inject(LocalServerService);
  private settingsService = inject(SettingsService);
  private acpService = inject(AcpService);
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;
  /** dock 模式/面板状态由 LayoutService 统一持有，content 只需读并向上抛 toggle 意图 */
  protected readonly layoutService = inject(LayoutService);

  readonly isWorkspaceView = computed(() =>
    this.layoutService.dockMode() === 'agent-first' && this.layoutService.workspaceOpen());

  /**
   * tab 栏 “+” 按钮弹出的菜单项：打开/激活 agent 模式面板 tab（写入 agentModeOpenedList）。
   * 仅 agent-first 的 ast-tab-group 使用。
   */
  readonly addTabMenuItems = computed(() => {
    this.translationRevisionSignal();
    return [
      { label: this.translations.translate('workspace.content.overview'), id: 'overview', action: () => this.openAgentPanelTab('overview', 'workspace.content.overview') },
      { label: this.translations.translate('workspace.content.workspace'), id: 'workspace', action: () => this.openAgentPanelTab('workspace', 'workspace.content.workspace') },
    ];
  });

  /** 右上角 toggle：请求父组件打开/关闭 Agent 面板（仅 content-first 渲染） */
  readonly agentPanelToggle = output<void>();

  /**
   * tab 头部右上角按钮组。有 tab 时 Agent 面板 toggle 经此进入 ast-tab-group，
   * 与左侧的 tabHeaderSegment 槽位分居 tab header 两端；无 tab 时改由 .ast-actions-bar 承载。
   * 双向绑定：ast-tab-group 在 tab 溢出时会自行往同一组里插入/移除 'down' 按钮，
   * 双向绑定才能让这些变更回流到本字段，refreshRightMoreBtns 重建时才能保留它。
   */
  /** 本组件注入的 Agent 面板 toggle 按钮 id（历史 id 一并过滤，避免回流累积） */
  private static readonly AGENT_TOGGLE_BTN_IDS = new Set(['panel-right', 'rail-panel-open', 'rail-panel-close']);

  /**
   * ast-tab-group 通过 rightMoreButtonsChange 回传它当前的右上角按钮组
   * （含它自己在 tab 溢出时插入的 "show all opened"）。只做记录，不在此处改写。
   */
  private readonly groupBtns = signal<Array<{ label: string; id: string; action?: Function }>>([]);

  /**
   * 实际渲染的右上角按钮组 = tab-group 自己的按钮 + 本组件的 Agent 面板 toggle。
   * 纯派生：每次都先剔除所有自身 id 的旧实例再按需补一个，因此天然幂等，
   * 不会因 dock 模式 / Agent 面板显隐反复切换而累积出重复的 toggle。
   * 不用 [(rightMoreButtons)] 双向绑定写普通字段：model() 的写回会覆盖本组件的赋值，
   * 双向来回会让数组不断增长。
   */
  readonly rightMoreBtns = computed(() => {
    this.translationRevisionSignal();
    const merged = this.groupBtns().filter(b => !ContentComponent.AGENT_TOGGLE_BTN_IDS.has(b.id));
    if (this.layoutService.dockMode() === 'content-first') {
      const agentOpen = this.layoutService.agentPanelOpen();
      merged.push({
        label: this.translations.translate(
          agentOpen ? 'workspace.content.hideAgent' : 'workspace.content.showAgent',
        ),
        id: agentOpen ? 'rail-panel-close' : 'rail-panel-open',
        action: () => this.agentPanelToggle.emit(),
      });
    }
    return merged;
  });

  /** 接收 ast-tab-group 回传的按钮组（供上面的 computed 合并去重） */
  onGroupBtns(btns: Array<{ label: string; id: string; action?: Function }>): void {
    this.groupBtns.set(btns ?? []);
  }

  constructor() {
    super();
    // 在构造器注入上下文中创建联动 effect，确保其一定存在且能响应 selectedProjectPath 变化
    this.setupProjectSyncEffect();
    this.setupServerChangeEffect();
    this.setupLandingChatEffect();
  }

  /**
   * OPFS 恢复是否仍在进行中。
   *
   * ngOnInit 里从 OPFS 恢复目录树是异步的（await restoreHandles）。若在恢复完成前
   * 清空内容区，恢复随后会把旧树写回 dataList，表现为「清空后项目又回来了」。
   */
  private restoringFromOpfs = false;

  /**
   * OPFS 首次恢复完成的信号。dock 切换等外部同步操作必须等待它，
   * 否则同步加载的项目树可能被稍后完成的 OPFS 恢复结果（空树或旧项目）覆盖。
   */
  private restoreDoneResolve: () => void = () => {};
  private readonly restoreDone = new Promise<void>(resolve => { this.restoreDoneResolve = resolve; });

  /**
   * 恢复期间收到的清理请求：恢复结束后需要重放一次。
   *
   * 场景：内容面板被 *appKeepAlive 懒创建，用户在组件刚创建的瞬间切换 dock 模式，
   * 此时 afterNextRender 触发的清理会早于 OPFS 恢复完成 —— 必须把清理挂起，
   * 等恢复结束后再执行一次，否则已删除项目的目录树会被恢复回来。
   */
  private pendingClearAfterRestore = false;

  /**
   * Re-open the file watches when the app is pointed at another server.
   *
   * The file-watch socket belongs to one server; after a switch it is closed
   * and the watches must be re-established against the new address.
   */
  private setupServerChangeEffect(): void {
    effect(() => {
      // Depend on the epoch so this runs once per server switch.
      this.localServerService.serverEpoch();
      void this.rewatchAfterServerChange();
    });
  }

  // 当前已加载的 agent 选中项目路径（普通字段，不进 effect 依赖，避免 dataList 触发重跑）
  private currentProjectPath: string | null = null;
  // 正在加载的项目路径：合并同一目录的并发加载（如内容视图刚创建时 init 与切模式补做同步同时触发）
  private loadingProjectPath: string | null = null;
  // 项目加载令牌，用于极速切换时以最新选中为准
  private projectLoadToken = 0;

  // 本地项目检测
  isLocalProject = signal(false);

  // lock state for the entire content, which can be set based on user permissions or other factors; when true, all nodes are effectively read-only and UI will reflect this state
  isLocked: boolean = false;

  // 记录正在保存的文件路径，用于忽略保存触发的fileWatch事件
  private savingFilePath: string = '';

  /***aside */
  serverList: Array<any> = [];
  dataList= signal<Array<AstTreeNode>>([]);
  /***aside */

  // 加载 agent 选中项目期间为 true，用于抑制过渡阶段的空态显示
  readonly agentProjectLoading = signal(false);

  // 添加位置选择器相关的属性
  showLocationSelector = signal<boolean>(false);
  pendingNodes: Array<AstTreeNode> = [];
  locationSelectionTree = signal<Array<AstTreeNode>>([]);
  selectedParentNodeId: string | null = null;

  nodeDef: NodeDef | null = null;
  /** emitted when the user clicks an indicator (1 - notification, 2 - saving, 3 - progress) */
  readonly indicatorDetail = output<number>();
  dataListChangeOutput = output<Array<AstTreeNode>>();
  disconnectTerminal = output<void>();

  /** 文件树侧栏是否展开；content-first 下由左栏开关控制 */
  readonly sideOpen = signal(true);
  /** Bumped when the search view opens so the input can take focus. */
  readonly searchFocusToken = signal(0);
  private revealNonce = 0;

  // 添加自动刷新控制变量
  get autoRefreshEnabled() { return this.settingsService.autoRefreshEnabled; }
  refreshIntervalMs = 10; // 后续如果有必要，从2秒改为10秒，减少性能影响

  /** 按项目根目录分组保存已打开的 tabs；一个 contentRootPath 对应一个 openedDataList */
  openedList = signal<Array<{ contentRootPath: string; openedDataList: any[] }>>([]);

  private static readonly OPENED_LIST_PREFIX = 'openedList_';
  /** 无目录树（doc 驱动）时只在内存中保存，不写入 OPFS */
  private static readonly DOC_OPENED_LIST_KEY = '__doc__';

  /** 指定项目在 openedList 中的 key；省略时取当前内容树根目录 */
  private openedListKey(rootPath?: string | null): string {
    const path = rootPath === undefined ? this.getContentRootPath() : rootPath;
    return path ?? ContentComponent.DOC_OPENED_LIST_KEY;
  }

  /** 指定项目 openedList 的 OPFS 文件路径；无有效 rootPath 时返回 null（跳过持久化） */
  private openedListFilePath(rootPath?: string | null): string | null {
    const path = rootPath === undefined ? this.getContentRootPath() : rootPath;
    if (!path) return null;
    return `/dir/${ContentComponent.OPENED_LIST_PREFIX}${encodeURIComponent(path)}`;
  }

  /** 读取指定项目（默认当前项目）已打开的 tabs */
  getOpenedDataList(rootPath?: string | null): any[] {
    const key = this.openedListKey(rootPath);
    return this.openedList().find(entry => entry.contentRootPath === key)?.openedDataList ?? [];
  }

  /** 新增或更新指定项目（默认当前项目）已打开的 tabs */
  setOpenedDataList(list: any[], rootPath?: string | null): void {
    const key = this.openedListKey(rootPath);
    const exists = this.openedList().some(entry => entry.contentRootPath === key);
    this.openedList.update(entries =>
      exists
        ? entries.map(entry => entry.contentRootPath === key ? { ...entry, openedDataList: list } : entry)
        : [...entries, { contentRootPath: key, openedDataList: list }]
    );
  }

  /** 删除指定项目（默认当前项目）的 OPFS openedList 文件 */
  async deleteOpenedListFile(rootPath?: string | null): Promise<void> {
    const path = this.openedListFilePath(rootPath);
    if (path) await file(path).remove();
  }

  /** 将指定项目（默认当前项目）的 tabs 写入 OPFS */
  async persistOpenedDataList(rootPath?: string | null): Promise<void> {
    const path = this.openedListFilePath(rootPath);
    if (!path) return;
    // Search reveals are one-shot UI state, not part of the persisted tab list.
    const tabs = this.getOpenedDataList(rootPath).map(tab => {
      if (!tab?.reveal) return tab;
      const rest = { ...tab };
      delete rest.reveal;
      return rest;
    });
    await write(path, JSON.stringify(tabs));
  }

  /** New Tab 占位页的 tab id / nodeType，与其它面板 tab 一样按 `${nodeType}-panel` 命名 */
  private static readonly NEW_TAB_NODE_TYPE = 'newTab';
  private static readonly NEW_TAB_PANEL_ID = 'newTab-panel';

  /**
   * agent 模式（agent-first）tab 栏里的面板 tab：只存放通过 tab 栏 “+” 菜单打开的
   * Overview / Workspace 面板。与文件/API 的 openedList 分开存放，渲染时合并成一条 tab 栏。
   * 面板是会话内的视图入口，不写入 OPFS 持久化。
   */
  agentModeOpenedList = signal<Array<any>>([]);

  /**
   * New Tab 占位页：一条 tab 都没有时由 agentModeTabs 注入，用来展示可打开的面板入口。
   * 它不是真实 tab，不进入 agentModeOpenedList。
   */
  private readonly newTabPlaceholder = {
    id: ContentComponent.NEW_TAB_PANEL_ID,
    nodeType: ContentComponent.NEW_TAB_NODE_TYPE,
    label: 'workspace.content.newTab',
    isActive: true,
    saved: true,
    closable: false, // 占位页不可关闭：关掉后 tab 栏与内容区都会空置
  };

  /**
   * agent-first tab 栏的数据源：面板 tab 在前，文件/API tab 在后。
   * 只要有任意 tab（面板或文件/API），占位页就消失；全部关闭后才重新出现。
   */
  readonly agentModeTabs = computed(() => {
    const panels = this.agentModeOpenedList();
    const opened = this.getOpenedDataList();
    return panels.length === 0 && opened.length === 0
      ? [this.newTabPlaceholder]
      : [...panels, ...opened];
  });

  /** 当前模式实际渲染的 tab 顺序（agent-first 含面板，content-first 只有文件/API） */
  private visibleTabs(): Array<any> {
    return this.layoutService.dockMode() === 'agent-first' ? this.agentModeTabs() : this.getOpenedDataList();
  }

  welcomeTip = signal<string>('');
  welcomeIconPath = signal<string>('');

  addMarkFile = false;
  newFileName: string = '';

  // 内容视图分段控件已随 Overview 面板移出而移除，content 组件恒为 workspace。

  private savers: AutoSaver[] = [];
  
  // 添加WebSocket连接管理
  private wsConnection: WebSocket | null = null;
  private pendingRequests = new Map<string, (response: WebSocketResponse) => void>();
  
  // 添加自动刷新定时器
  private refreshIntervalId: any = null;



  userResource = resource({
    // Define a reactive comput`tion.
    // The params value recomputes whenever any read signals change.
    params: () => (this.dataList().length === 0),
    // Define an async loader that retrieves data.
    // The resource calls this function every time the `params` value changes.
    loader: ({ params, previous }) => {
      if(previous.status === 'idle') {
        //When reload page, set the resolved result to undefined, so that the UI will not show the previous data before the new loading is completed.  in a more realistic example, the loader would likely use the params value to fetch different data, and we would want it to run on every params change.  but for this demo, we only want to run it once on initial load, so we check if the previous status is 'idle' before deciding to return the params or undefined.
        // only load on initial call, not on subsequent param changes, since our loader doesn't actually need the params value to do anything.  in a more realistic example, the loader would likely use the params value to fetch different data, and we would want it to run on every params change.
        return Promise.resolve(undefined)
      }
      return Promise.resolve(params)
    },
  });
  // Create a computed signal based on the result of the resource's loader function.
showButtonPlaceholder = computed(() => {
    if (this.agentProjectLoading()) {
      // 加载 agent 选中项目过渡期不显示空态
      return false;
    }
    if (this.userResource.hasValue() && this.userResource.status() === 'resolved') {
      // `hasValue` 充当 2 层用途：
      // - 从类型层面剥离 `false`
      // - 保护读取抛错的 `value`（resource 处于 error 状态时）
      return this.userResource.value();
    }
    // 兜底：resource 值为 `false` 或处于 error 状态
    return false;
  });

  /**
   * content-first 且内容区没有任何已打开项目时进入空态欢迎页：
   * 拖拽覆盖层、文件树左栏与右列都不渲染，只显示欢迎页。
   */
  readonly isContentLanding = computed(() =>
    this.layoutService.dockMode() === 'content-first' && this.showButtonPlaceholder(),
  );

  /** 空态落地页的“打开终端”意图：由父组件在用户主目录（~）启动终端。 */
  readonly openTerminal = output<void>();

  /** 空态落地页的“打开聊天框”意图：由父组件从侧边展开 Agent 面板。 */
  readonly openChat = output<void>();

  /**
   * 空态欢迎页的 Recent 列表：最近加入项目列表的文件夹，最新的排在最前。
   * 只取项目（不含 task）。
   */
  readonly recentProjects = computed(() => {
    return this.acpService
      .projects()
      .filter(project => project.type === 'project')
      .slice()
      .reverse()
      .slice(0, 50);
  });

  /** Recent 是否已经全部展开（点击 More… 后）。 */
  readonly showAllRecent = signal(false);

  /** 当前展示的 Recent 条目：默认 5 条，展开后展示全部。 */
  readonly visibleRecentProjects = computed(() => {
    const projects = this.recentProjects();
    return this.showAllRecent() ? projects : projects.slice(0, 5);
  });

  readonly hasMoreRecent = computed(() => this.recentProjects().length > 5);

  /** 点击 Recent 项：把它设为当前项目，并在内容区打开该文件夹。 */
  async openRecentProject(project: ProjectInfo): Promise<void> {
    await this.acpService.saveSelectedProject(project.path);
    await this.loadAgentProject(project.path);
    if (!project.sessions?.length) {
      await this.acpService.loadSessionsForProject(project.path);
    }
  }

  /** 本次空态是否已经强制收起过侧边聊天框，保证用户手动打开后不会被再次关掉。 */
  private landingChatClosed = false;

  /**
   * 空态落地页默认收起侧边聊天框。
   *
   * Agent 面板的开关由父组件持有，这里通过 agentPanelToggle 请求收起；
   * 每次进入空态只执行一次，之后用户点 “Open Chat” 打开的面板会保持打开。
   */
  private setupLandingChatEffect(): void {
    effect(() => {
      if (!this.isContentLanding()) {
        this.landingChatClosed = false;
        return;
      }
      if (this.landingChatClosed) return;
      this.landingChatClosed = true;
      // Recent 列表依赖项目列表：进入空态时刷新一次，避免 Agent 面板未打开时数据缺失
      void this.acpService.listAll();
      if (this.layoutService.agentPanelOpen()) {
        this.agentPanelToggle.emit();
      }
    });
  }

  openTerminalInContent(): void {
    this.openTerminal.emit();
  }

  openChatInContent(): void {
    this.openChat.emit();
  }

  async ngOnInit() {
    // 恢复期间收到的清理请求要挂起到恢复结束后重放，否则恢复会把旧树写回来
    this.restoringFromOpfs = true;
    try {
      await this.restoreContentFromDoc();
    } finally {
      this.restoringFromOpfs = false;
      if (this.pendingClearAfterRestore) {
        this.pendingClearAfterRestore = false;
        this.clearContentForDeletedProject();
      }
      this.restoreDoneResolve();
    }
  }

  /** 从 OPFS 恢复文档内容（目录树 / 已打开文件 / doc 定义）。 */
  private async restoreContentFromDoc(): Promise<void> {
    const doc = this.myConfigService.getDoc();
    if (doc == null || doc === undefined) {
      setTimeout(() => {
        this.dataList.set([]);
        void this.loadInitialAgentProject();
      }, 0); // simulate async loading delay
      return;
    }
    let docObj: any = doc;
    if (typeof doc === 'string') {
      docObj = JSON.parse(doc);
    } else if (typeof doc === 'object') {
      docObj = doc;
    } else if (typeof doc === 'function') {
      const result = doc();
      docObj = this.isPromiseLike(result) ? (await result) : result;
    }

    if ('openapi' in docObj && 'paths' in docObj) { //OpenApiV3Document
      const ospecFileName = this.coreService.removeExtension(this.myConfigService.getFileName() || 'Default') + '.ospec'
      let data: AstTreeNode = this.createNewFile(docObj, ospecFileName);
      assignDeepLevel([data]);
      this.dataList.set([data]);
    } else if ('dataList' in docObj || 'openedList' in docObj) { //DocModel
      // Restore folderHandles from IndexedDB for both dataList and openedList and set them only once
      const dataListWithHandles = await this.restoreHandles(docObj.dataList || []);
      const openedEntries = docObj.openedList || [];
      const openedListWithHandles = await Promise.all(openedEntries.map(async (entry: any) => ({
        contentRootPath: entry.contentRootPath,
        openedDataList: await this.restoreHandles(entry.openedDataList || []),
      })));
      this.dataList.set(dataListWithHandles);
      this.openedList.set(openedListWithHandles);
      this.dataListChangeOutput.emit(this.dataList());
    } else if ('profile' in docObj) { //NodeDef
      if(docObj.profile) {
        const profileObj = JSON.parse(docObj.profile);
        if(docObj.isLocked) {// 可选：标记模型为只读
          profileObj.isLocked = true;
        }
        profileObj.isExpanded = true; // 默认展开根节点以显示内容
        this.dataList.set([profileObj]);
      }
      this.isLocked = docObj.isLocked;
      docObj.profile = undefined; // remove profile from nodeDef since it's now stored in dataList
      this.nodeDef = docObj;

      this.dataListChangeOutput.emit(this.dataList());
    }
    if (Object.keys(docObj).length === 0) {
      this.dataList.set([]);
    }

    // doc 未恢复出树时，尝试加载 agent 选中项目；doc 驱动模式不联动
    if (this.dataList().length === 0) {
      void this.loadInitialAgentProject();
    }

    // 检测是否为本地项目
    this.checkIsLocalProject();

    this.generateWelcomeContent();

    // 启动自动刷新功能
    // this.startAutoRefresh();
    
    // 启动自动保存
    // this.startAutoSave();
  }

  // 确保组件销毁时清理定时器
  ngOnDestroy(): void {
    // 停止自动刷新
    // this.stopAutoRefresh();
    
    // 一次性停止所有自动保存
    // this.savers.forEach(saver => saver.stop());
    this.savers = [];
    
    // 关闭WebSocket连接
    if (this.wsConnection) {
      this.wsConnection.close();
      this.wsConnection = null;
    }

    // 断开本地Agent连接
    this.localServerService.disconnect();
  }

  /** Switch the content-first sidebar to the workspace search view. */
  openSearchView(): void {
    // The empty landing page has no sidebar to swap into, so the search entry
    // starts the folder picker instead of opening an invisible search panel.
    if (this.isContentLanding()) {
      this.openFolderInContent('readwrite');
      return;
    }
    this.layoutService.setContentSidebarView('search');
    this.sideOpen.set(true);
    this.searchFocusToken.update(value => value + 1);
  }

  /** Explorer entry: show the file tree and make sure the sidebar is open. */
  openExplorerView(): void {
    this.showExplorerView();
    this.sideOpen.set(true);
  }

  closeSearchView(): void {
    this.showExplorerView();
  }

  private showExplorerView(): void {
    this.layoutService.setContentSidebarView('explorer');
  }

  /** Open a search hit and reveal its line in the editor. */
  async openSearchResult(target: SearchOpenTarget): Promise<void> {
    const reveal: EditorReveal = {
      line: target.line,
      column: target.column,
      length: target.length,
      nonce: ++this.revealNonce,
    };

    if (target.nodeId) {
      const node = findNodeById(this.dataList(), target.nodeId)
        ?? findNodeById(this.getOpenedDataList(), target.nodeId);
      if (node) {
        node.reveal = reveal;
        this.setOpenedDataList([...this.getOpenedDataList()]);
        await this.openTab(node);
        return;
      }
    }

    if (!target.path) return;

    const path = target.path;
    const existingTab = this.getOpenedDataList().find(tab => {
      if (tab.nodeType !== 'file') return false;
      const tabPath = tab.absolutePath || getNodeAbsolutePath(this.dataList(), tab);
      return tabPath === path;
    });
    if (existingTab) {
      existingTab.reveal = reveal;
      this.setOpenedDataList([...this.getOpenedDataList()]);
      await this.openTab(existingTab);
      return;
    }

    const treeNode = this.findFileNodeByPath(this.dataList(), path);
    if (treeNode) {
      treeNode.reveal = reveal;
      this.setOpenedDataList([...this.getOpenedDataList()]);
      await this.openTab(treeNode);
      return;
    }

    const fileName = path.split(/[/\\]/).pop() || path;
    const tab: AstTreeNode = {
      id: this.uuid(),
      label: fileName,
      absolutePath: path,
      isLocal: true,
      nodeType: 'file',
      content: '',
      children: [],
      reveal,
    };
    await this.openTab(tab);
  }

  private findFileNodeByPath(nodes: AstTreeNode[], path: string): AstTreeNode | undefined {
    for (const node of nodes) {
      if (node.nodeType === 'file') {
        const nodePath = node.absolutePath || getNodeAbsolutePath(this.dataList(), node);
        if (nodePath === path) return node;
      }
      if (node.children?.length) {
        const found = this.findFileNodeByPath(node.children, path);
        if (found) return found;
      }
    }
    return undefined;
  }

  shrinkExplorer() {
    this.sideOpen.update(v => !v);
  }

  // 检测是否为本地项目（根节点 isLocal = true）
  private checkIsLocalProject() {
    const list = this.dataList();
    const isLocal = list.length > 0 && list[0].isLocal === true;
    this.isLocalProject.set(isLocal);

    if (isLocal) {
      this.initLocalServerConnection();
    }
  }

  // Initialize local server connection
  private async initLocalServerConnection() {
    try {
      const found = await this.localServerService.probeAndConnect();
      if (found) {
        this.startWatchProjectRoot();
        this.startWatchOpenedFiles();
      } else {
        console.warn('[Content] Local server not available');
        this.notificationService.showNotification(
          this.translations.translate('workspace.content.notifications.localFileAccessUnavailable'),
          'warning',
        );
      }
    } catch (err) {
      console.error('[Content] Failed to connect to local server:', err);
    }
  }

  /**
   * Re-establish the file-watch connections after the target server changed.
   *
   * The watch socket is bound to one server: when the app is pointed at
   * another one, the old socket is closed and the watches have to be opened
   * again against the new address.
   */
  private async rewatchAfterServerChange(): Promise<void> {
    if (!this.isLocalProject()) return;
    await this.initLocalServerConnection();
  }

  private startWatchOpenedFiles() {
    const openedTabs = this.getOpenedDataList();
    for (const tab of openedTabs) {
      if (tab.nodeType === 'file') {
        const filePath = tab.absolutePath || getNodeAbsolutePath(this.dataList(), tab);
        this.localServerService.startFileWatch(filePath, (eventType) => {
          this.onExternalFileChange(tab, eventType);
        });
      }
    }
  }

  private startWatchProjectRoot() {
    const list = this.dataList();
    if (list.length === 0 || !list[0].rootPath) return;

    const rootPath = list[0].rootPath;
    this.localServerService.startFileWatch(rootPath, (eventType) => {
      if (eventType === 'rename') {
        this.onProjectRootChanged(rootPath, eventType);
      }
    });
  }

  private async onProjectRootChanged(rootPath: string, eventType: string): Promise<void> {
    if (eventType === 'rename') {
      try {
        const data = await this.localServerService.scanDir(rootPath, 1, [
          'node_modules', '.git', 'dist', 'build', '__pycache__',
          '.angular', '.vscode', '.idea', '.vs', 'target', 'out',
          'coverage', 'logs', 'log', 'tmp', 'temp', 'cache',
          'bin', 'obj', 'vendor', 'third_party', 'jspm_packages'
        ]);
        
        const list = this.dataList();
        if (list.length > 0 && list[0].rootPath === rootPath) {
          const existingChildren = list[0].children || [];
          const newChildren = (data.children || []).map((item: any) => {
            const existing = existingChildren.find((c: any) => c.label === item.name);
            if (existing) {
              return existing;
            }
            return {
              id: this.uuid(),
              label: item.name,
              rootPath: rootPath,
              nodeType: item.kind === 'directory' ? 'folder' : 'file',
              children: [],
              parentItem: pickParentObject(list[0]),
            };
          });

          const removedChildren = existingChildren.filter((c: any) => 
            !newChildren.find((n: any) => n.label === c.label)
          );

          if (removedChildren.length > 0 || newChildren.length !== existingChildren.length) {
            list[0].children = newChildren;
            assignDeepLevel(list[0].children, (list[0].deepLevel || 0) + 1);
            this.dataList.update(value => [...value]);
            this.storeApi();
            this.notificationService.showNotification(
              this.translations.translate('workspace.content.notifications.projectFilesUpdated'),
              'info',
            );
          }
        }
      } catch (err) {
        console.error('[Content] Failed to refresh project root:', err);
      }
    }
  }

  // 初始化WebSocket连接
  private initWebSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.wsConnection && this.wsConnection.readyState === WebSocket.OPEN) {
        resolve();
        return;
      }

      // 创建WebSocket连接
      const base = this.localServerService.getBaseUrl();
      const url = new URL(base);
      const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${url.host}/api/storage/ws`;
      this.wsConnection = new WebSocket(wsUrl);

      this.wsConnection.onopen = () => {
        console.log('Connected to storage WebSocket');
        resolve();
      };

      this.wsConnection.onclose = (event) => {
        console.log('Disconnected from storage WebSocket:', event);
        // 清空所有待处理的请求
        this.pendingRequests.clear();
      };

      this.wsConnection.onerror = (error) => {
        console.error('WebSocket error:', error);
        reject(error);
      };

      this.wsConnection.onmessage = (event) => {
        try {
          const response: WebSocketResponse = JSON.parse(event.data);
          if (response.requestId && this.pendingRequests.has(response.requestId)) {
            const callback = this.pendingRequests.get(response.requestId)!;
            callback(response);
            this.pendingRequests.delete(response.requestId);
          }
        } catch (e) {
          console.error('Error parsing WebSocket response:', e);
        }
      };
    });
  }

  // 通过WebSocket发送下载请求
  private async downloadFileViaWebSocket(objectKey: string): Promise<WebSocketResponse> {
    // 确保WebSocket已连接
    if (!this.wsConnection || this.wsConnection.readyState !== WebSocket.OPEN) {
      await this.initWebSocket();
    }

    return new Promise((resolve, reject) => {
      // 生成唯一请求ID
      const requestId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      
      // 创建请求对象
      const request: WebSocketRequest = {
        action: 'download',
        objectKey,
        requestId
      };

      // 存储回调函数
      this.pendingRequests.set(requestId, (response: WebSocketResponse) => {
        if (response.success) {
          resolve(response);
        } else {
          reject(response);
        }
      });

      // 发送请求
      this.wsConnection!.send(JSON.stringify(request));
    });
  }

  // 启动自动刷新
  private startAutoRefresh() {
    if (!this.autoRefreshEnabled()) {
      return; // 如果禁用则不启动
    }
    
    if (this.refreshIntervalId) {
      clearInterval(this.refreshIntervalId);
    }
    
    this.refreshIntervalId = setInterval(async () => {
      if (this.autoRefreshEnabled()) {
        // 只刷新 openedList 中的文件，因为这些是当前打开的文件
        const updatedOpenedList = await this.updateFileContent(this.getOpenedDataList());
        this.setOpenedDataList(updatedOpenedList);
      }
    }, this.refreshIntervalMs); // 使用可配置的时间间隔
  }

  // 停止自动刷新
  private stopAutoRefresh() {
    if (this.refreshIntervalId) {
      clearInterval(this.refreshIntervalId);
      this.refreshIntervalId = null;
    }
  }

  // 更新节点列表中文件节点的内容
  private async updateFileContent(nodes: any[]): Promise<any[]> {
    const updateNodes = async (node: any): Promise<any> => {
      const result: any = { ...node };
      
      // 如果是文件节点且有 folderHandle，则更新内容
      if (result.nodeType === 'file' && result.folderHandle && result.folderHandle.kind === 'file') {
        // await this.addProjectComponent()?.setTextContextToNode(result.folderHandle.name, result.folderHandle, result);
      }
      
      // 递归处理子节点
      if (result.children) {
        result.children = await Promise.all(result.children.map(updateNodes));
      }
      
      return result;
    };
    
    return await Promise.all(nodes.map(updateNodes));
  }

  // Restore folderHandles from IndexedDB
  private async restoreHandles(nodes: any[]): Promise<any[]> {
    const restoreHandles = async (node: any): Promise<any> => {
      const result: any = { ...node };
      
      // Restore folderHandle if there's a key reference
      if (node.folderHandleKey) {
        try {
          const handle: any = await this.coreService.idbGet(node.folderHandleKey);
          if (handle) {
            result.folderHandle = handle;
          }
          // Remove the temporary key reference
          // delete result.folderHandleKey;
        } catch (error) {
          console.warn(`Could not restore handle for key: ${node.folderHandleKey}`, error);
        }
      }
      
      // Process children recursively
      if (result.children) {
        result.children = await Promise.all(result.children.map(restoreHandles));
      }
      
      return result;
    };
    
    return await Promise.all(nodes.map(restoreHandles));
  }

  ngOnChanges(changes: SimpleChanges): void {
  }

  private async generateWelcomeContent(): Promise<void> {
    const systemPrompt = `You are a welcome assistant for Clover, a web-based editor.
Generate a short welcome tip and a matching SVG icon path.
The tip should be 2-10 words, friendly, and related to editing, creativity, or productivity.
The icon should be a simple 24x24 SVG path representing the tip theme.
Always use the welcome_greeting tool.`;

    try {
      const response = await fetch(`${this.localServerService.getBaseUrl()}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Generate a welcome greeting for the Clover editor',
          model: 'deepseek-v4-flash',
          history: [],
          system: systemPrompt,
          autoCreate: true,
          tools: [{
            name: 'welcome_greeting',
            description: 'Generate a welcome tip and matching SVG icon path',
            parameters: {
              $schema: 'https://json-schema.org/draft/2020-12/schema',
              type: 'object',
              properties: {
                tipText: { type: 'string', description: 'Short welcome tip (max 40 chars)' },
                svgPath: { type: 'string', description: 'SVG <path> d attribute for 24x24 icon' },
              },
              required: ['tipText', 'svgPath'],
              additionalProperties: false,
            },
          }],
        }),
        credentials: 'include',
      });

      const reader = response.body?.getReader();
      if (!reader) return;

      const decoder = new TextDecoder();
      let done = false;
      const toolCallsByIndex: Record<string, any> = {};

      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        const chunk = decoder.decode(value, { stream: true });
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(6).trim();
          if (!data || data === '[DONE]') {
            if (data === '[DONE]') done = true;
            continue;
          }
          try {
            const parsed = JSON.parse(data);
            const entries = parsed.toolCalls || parsed.tool_calls || [];
            for (const tc of entries) {
              if (!tc) continue;
              const idx = tc.index !== undefined ? String(tc.index) : undefined;
              if (!idx) continue;
              const existing = toolCallsByIndex[idx] || { index: tc.index };
              if (tc.id) existing.id = tc.id;
              if (tc.name) existing.name = tc.name;
              const fn = tc.function;
              if (fn) {
                if (fn.name) existing.name = fn.name;
                if (fn.arguments !== undefined) {
                  existing.arguments = (existing.arguments ?? '') + (typeof fn.arguments === 'string' ? fn.arguments : '');
                }
              }
              if (tc.arguments !== undefined) {
                existing.arguments = (existing.arguments ?? '') + (typeof tc.arguments === 'string' ? tc.arguments : '');
              }
              toolCallsByIndex[idx] = existing;
            }
          } catch { /* ignore */ }
        }
      }

      for (const tc of Object.values(toolCallsByIndex) as any[]) {
        if (tc.name === 'welcome_greeting' && tc.arguments) {
          try {
            const args = JSON.parse(tc.arguments);
            if (args.svgPath) this.welcomeIconPath.set(args.svgPath);
            if (args.tipText) this.welcomeTip.set(args.tipText);
          } catch { /* ignore */ }
        }
      }
    } catch (err) {
      console.warn('generateWelcomeContent failed', err);
    }
  }

  private startAutoSave() {
    const dataSaver = new AutoSaver(
      '/dir/file.txt',
      () => JSON.stringify(this.dataList()),
      5000
    );
    dataSaver.start();
    this.savers.push(dataSaver);

    const openListSaver = new AutoSaver(
      () => this.openedListFilePath(),
      () => JSON.stringify(this.getOpenedDataList()),
      5000
    );
    openListSaver.start();
    this.savers.push(openListSaver);
  }

  isPromiseLike(obj: any): boolean {
    return (
      obj !== null &&
      obj !== undefined &&
      typeof obj.then === 'function' &&
      typeof obj.catch === 'function' // 可选，用于区分标准 Promise
    );
  }

  newNodeAction(currentSelect: any, action: string) {
    if (this.isLocked) {
      // ignore attempts to modify when in read-only mode
      console.warn('read-only mode: action', action, 'blocked');
      return;
    }
    let newNode;
    if (currentSelect) {
      delete currentSelect.isNewData;//子节点的父节点不维护是否新添加节点这个状态
      currentSelect.isExpanded = true
      const parentItemCopy = pickParentObject(currentSelect);

      if (action == 'NewApi') {
        newNode = this.createNewApi();
      } else if (action == 'NewFile') {
        newNode = this.createNewFile();
      } else if (action == 'NewFolder') {
        newNode = this.createNewFolder();
      }
      if(newNode) {
        newNode['deepLevel'] = currentSelect.deepLevel + 1;
        newNode['rename'] = true;
        newNode['parentItem'] = parentItemCopy;
        //当newNode的节点类型是folder节点时，把此节点插入到currentSelect.children的首位
        //当newNode的节点类型不是folder节点时，把此节点插入到currentSelect.children的从首到尾遍历的第一个不是folder节点的节点的前面，如果currentSelect.children的所有节点都是folder节点，则把newNode插入到currentSelect.children的末尾
        if (newNode.nodeType === 'folder') {
          currentSelect.children.splice(0, 0, newNode);
        } else {
          let inserted = false;
          for (let i = 0; i < currentSelect.children.length; i++) {
            if (currentSelect.children[i].nodeType !== 'folder') {
              currentSelect.children.splice(i, 0, newNode);
              inserted = true;
              break;
            }
          }
          if (!inserted) {
            currentSelect.children.push(newNode);
          }
        }
      }
    } else {
      if(action == 'NewFolder') {
        newNode = this.createNewFolder();
        newNode['rename'] = true;
        const newDatas = [
          newNode,
          ...this.dataList(),
        ]
        this.dataList.set(newDatas);
      }
    }

    //set node active
    const activeNode = findActiveNode(this.dataList(), 'exclude-folder');
    if(newNode && action == 'NewFolder') {
      reset(this.dataList(), ResetType.onlyResetFolder)
      newNode['isActive'] = true;
      if (activeNode) {
        activeNode['hideActiveStatus'] = true;
      }
    } else {
      reset(this.dataList())
      if(newNode) {
        newNode['isActive'] = true;
      }
    }
  }

  private assignDeepParent(evt: AstTreeNode[], parentItem: AstTreeNode | null = null) {
    for (let index = 0; index < evt.length; index++) {
      const dataItem = evt[index];
      if (dataItem) {
        if (parentItem) {
          dataItem.parentItem = pickParentObject(parentItem);
        }

        const parentItemCopy = pickParentObject(dataItem);
        delete dataItem.isNewData; //子节点的父节点不维护是否新添加节点这个状态

        dataItem.children = dataItem.children || [];
        dataItem.children.forEach((child: any) => {
          child['parentItem'] = parentItemCopy;
        });

        this.assignDeepParent(dataItem.children, null);
      }
    }
  }

  importBtn(evt: any) {
    this.openAddDlg();
  }
  LocationBtn(evt: any) {

  }
  ExpandBtn(evt: any) {
    const expandAll = (nodes: Array<{ isExpanded?: boolean; children?: any[] }>) => {
      for (const node of nodes) {
        node.isExpanded = true;
        if (Array.isArray(node.children)) expandAll(node.children);
      }
    };
    const datas = this.dataList();
    expandAll(datas);
    this.dataList.update(value => [...datas]);
  }
  CollapseBtn(evt: any) {
    const datas = this.dataList();
    datas.forEach(ele => ele.isExpanded = false);
    this.dataList.update(value => [...datas])
  }

  forkBtn(evt: any) {
    const dataList = this.dataList();
    if (dataList.length >= 0) {
      // 先构建 shareData
      const shareData: NodeDef = this.buildNodeDef(dataList[0]);
      if (shareData && shareData.profile) {
        // 先发送 /user/save
        this.coreService.forking.set(true);
        this.coreService.postData('/user/save', shareData).subscribe({
          next: (saveResponse: any) => {
            if (saveResponse.id !== undefined) {
              // 保存成功后，发送 /user/fork
              fetch(`${this.localServerService.getBaseUrl()}/user/fork/${this.nodeDef?.name}?sourceUserName=${this.nodeDef?.username}&destUserName=${this.coreService.userData?.username}`, {
                method: 'POST'
              })
                .then(response => response.json())
                .then(forkData => {
                  // Fork 成功
                  this.notificationService.showNotification(
                    this.translations.translate('workspace.content.notifications.forkSuccessful'),
                    'success',
                  );
                  window.open(`/editor/${saveResponse.id}`, '_blank', 'noopener,noreferrer');
                  this.coreService.forking.set(false);
                })
                .catch(error => {
                  this.notificationService.showNotification(
                    this.translations.translate('workspace.content.notifications.forkFailed'),
                    'error',
                  );
                  this.coreService.forking.set(false);
                });
            } else {
              this.notificationService.showNotification(
                this.translations.translate('workspace.content.notifications.saveFailed'),
                'error',
              );
              this.coreService.forking.set(false);
            }
          },
          error: (err) => {
            this.coreService.forking.set(false);
            // 处理保存错误
            if (err.error && err.error.errorCode === 'DUPLICATE_ENTRY') {
              this.existingId = err.error.existingId;
              this.duplicateModalVisible.set(true);
            } else {
              this.notificationService.showNotification(
                this.translations.translate('workspace.content.notifications.saveError'),
                'error',
              );
            }
          }
        });
      }
    }
  }

  deleteProject() {
    if (!this.nodeDef || !this.nodeDef.id) {
      this.notificationService.showNotification(
        this.translations.translate('workspace.content.notifications.noProjectToDelete'),
        'error',
      );
      return;
    }

    if (confirm(this.translations.translate('workspace.content.confirmDeleteProject'))) {
      this.coreService.deleteData(`/user/nodedef/${this.nodeDef.id}`).subscribe({
        next: () => {
          this.notificationService.showNotification(
            this.translations.translate('workspace.content.notifications.projectDeleted'),
            'success',
          );

          // Delete the corresponding container after successful deletion of nodedef
          const containerName = `con-${this.coreService.userData?.username}-${this.nodeDef?.name}`;
          fetch(`${this.localServerService.getBaseUrl()}/api/cmn/delete`, {
            method: 'POST',
            headers: {
              'x-api-key': 'secret123',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              containerNames: [containerName]
            })
          })
          .then(response => {
            if (!response.ok) {
              console.error('Failed to delete container:', response.status, response.statusText);
              return;
            }
            console.log('Container deleted successfully:', containerName);
          })
          .catch(error => {
            console.error('Error deleting container:', error);
          });

          // 可以在这里添加删除成功后的逻辑，比如跳转到其他页面或刷新列表
          window.location.href = '/home'; // 跳转到首页或其他合适的位置
        },
        error: (err) => {
          this.notificationService.showNotification(
            this.translations.translate('workspace.content.notifications.projectDeleteFailed'),
            'error',
          );
          console.error('Delete project error:', err);
        }
      });
    }
  }

  async openFolderInContent(mode: 'read' | 'readwrite' = 'read') {
    // agent-first 下项目统一在 Agent 面板选择，内容区不再弹出文件选择器
    if (this.layoutService.dockMode() === 'agent-first') return;
    // Open the FilePickerDialog for folder selection
    const picker = this.filePicker();
    if (picker) {
      picker.openFolderPicker();
    }
  }

  async openFileInContent() {
    // agent-first 下文件入口同样收敛到 Agent 的项目选择
    if (this.layoutService.dockMode() === 'agent-first') return;
    // Open the FilePickerDialog for file selection, starting at the current project root
    const picker = this.filePicker();
    if (picker) {
      picker.openFilePicker(this.getContentRootPath() || '');
    }
  }

  /** 内容区当前是否已有目录树/文档。 */
  hasLoadedTree(): boolean {
    return this.dataList().length > 0;
  }

  /** 是否存在未保存（saved === false）的 tab。 */
  hasUnsavedTabs(): boolean {
    return this.getOpenedDataList().some(tab => tab?.['saved'] === false);
  }

  /**
   * 覆盖/关闭当前内容前，仅在有未保存修改时询问用户。
   * 没有未保存内容时直接放行，不打断常规操作。
   */
  private confirmDiscardUnsavedChanges(): boolean {
    if (!this.hasUnsavedTabs()) return true;
    return confirm(this.translations.translate('workspace.content.confirmUnsavedChanges'));
  }

  /**
   * File → New File。
   *
   * 已有文件夹根时直接在根目录建一个文件节点并打开 tab（本地项目同时落盘），
   * 避免旧实现那种只存在于 tab 栏、无法保存的 untitled 节点。
   * 没有可用的文件夹根时退回 untitled tab。
   */
  async newFileInContent(): Promise<void> {
    const list = this.dataList();
    const root = list[0];
    if (this.isLocked || !root || root.nodeType !== 'folder') {
      await this.openTab({
        id: 'untitled-' + Date.now(),
        type: 'untitled',
        label: this.translations.translate('workspace.content.untitledFile'),
      });
      await this.storeOpenedList();
      return;
    }

    const label = this.uniqueChildName(
      root,
      this.translations.translate('workspace.content.untitledFile'),
      this.isLocalProject() ? '.txt' : '',
    );
    const newNode: AstTreeNode = {
      id: this.uuid(),
      label,
      rootPath: root.rootPath,
      separator: root.separator,
      isLocal: root.isLocal,
      nodeType: 'file',
      content: '',
      children: [],
      saved: true,
    };
    newNode.parentItem = pickParentObject(root);
    newNode.deepLevel = (root.deepLevel || 0) + 1;

    // 与上下文菜单的 New File 保持一致：文件排在文件夹之后、其它文件之前
    root.isExpanded = true;
    root.children = root.children || [];
    let insertAt = -1;
    for (let i = 0; i < root.children.length; i++) {
      if (root.children[i].nodeType !== 'folder') {
        insertAt = i;
        break;
      }
    }
    if (insertAt < 0) {
      root.children.push(newNode);
    } else {
      root.children.splice(insertAt, 0, newNode);
    }

    reset(this.dataList());
    newNode['isActive'] = true;
    this.dataList.update(value => [...value]);

    if (this.isLocalProject()) {
      const filePath = getNodeAbsolutePath(this.dataList(), newNode);
      try {
        await this.localServerService.createFile(filePath);
      } catch (err: any) {
        // 落盘失败时回滚节点，避免树里出现磁盘上不存在的文件
        root.children = root.children.filter(child => child.id !== newNode.id);
        this.dataList.update(value => [...value]);
        console.error('[Content] Failed to create file in project root:', err);
        this.notificationService.showNotification(
          this.translations.translate('workspace.content.notifications.createFailed', { detail: err?.message ?? '' }),
          'error',
        );
        return;
      }
    }

    await this.openTab(newNode);
    this.storeApi();
    this.storeOpenedList();
    this.dataListChangeOutput.emit(this.dataList());
  }

  /**
   * 打开一个本地文件：
   * - 没有项目树时沿用 openFileViaNodeApi（以单文件作为根）
   * - 已在树中的文件：直接激活对应的树节点 tab
   * - 不在树中的文件（含项目外）：作为带 absolutePath 的游离 tab 打开，不覆盖 dataList
   */
  private async openFileInProjectOrTab(path: string): Promise<void> {
    const list = this.dataList();
    if (list.length === 0) {
      await this.openFileViaNodeApi(path);
      return;
    }

    const existing = this.findLocalFileNode(list, path);
    if (existing) {
      await this.openTab(existing);
      return;
    }

    // 不在树中的文件（包括项目外的文件）：不改变现有项目树，
    // 只作为带 absolutePath 的游离 tab 打开，读/写/监听都以该路径为准。
    const node: AstTreeNode = {
      id: this.uuid(),
      label: path.split(/[/\\]/).pop() || path,
      absolutePath: path,
      isLocal: true,
      nodeType: 'file',
      content: '',
      children: [],
      saved: true,
    };
    await this.openTab(node);
    await this.storeOpenedList();
  }

  /** 在树中按绝对路径查找本地文件节点。 */
  private findLocalFileNode(nodes: Array<AstTreeNode>, path: string): AstTreeNode | null {
    const target = this.normalizeLocalPath(path);
    for (const node of nodes) {
      if (node.nodeType === 'file') {
        const nodePath = node.absolutePath || getNodeAbsolutePath(this.dataList(), node);
        if (nodePath && this.normalizeLocalPath(nodePath) === target) {
          return node;
        }
      }
      if (node.children?.length) {
        const found = this.findLocalFileNode(node.children, path);
        if (found) return found;
      }
    }
    return null;
  }

  private normalizeLocalPath(path: string): string {
    return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  /** 在父节点 children 中生成不重名的默认文件名。 */
  private uniqueChildName(parent: AstTreeNode, base: string, extension = ''): string {
    const existing = new Set((parent.children || []).map(child => (child.label || '').toLowerCase()));
    const build = (index: number) => `${base}${index <= 1 ? '' : '-' + index}${extension}`;
    let index = 1;
    while (existing.has(build(index).toLowerCase())) {
      index++;
    }
    return build(index);
  }

  // Callback from FilePickerDialog when a folder or file is selected
  async onFilePickerSelected(result: { path: string; kind: 'folder' | 'file' }) {
    if (result.kind === 'folder') {
      const path = result.path;
      // 用户已经选定文件夹、即将替换当前项目：此时才在有未保存修改时确认
      const replacesCurrentProject = this.hasLoadedTree() && path !== this.getContentRootPath();
      if (replacesCurrentProject && !this.confirmDiscardUnsavedChanges()) {
        return;
      }
      // 替换已有项目前先断开旧项目的终端与文件监听，避免旧 cwd / 旧 watch 残留
      if (replacesCurrentProject) {
        this.disconnectTerminal.emit();
        this.localServerService.disconnect();
      }
      // 1) 先把文件夹加入 Agent 的项目列表（写入服务端 projects.json）。
      //    只写选中态是不够的 —— saveSelectedProject 仅记录「当前选中哪个路径」，
      //    不会往列表里加条目，不入列表的话切到 agent-first 就看不到这个文件夹。
      //    入列表失败（已存在 / 服务端不可用）不阻断后面的加载：文件夹仍应在内容区可用。
      await this.addFolderToProjectList(path);

      // 2) 写选中态，让 Agent 面板与内容区指向同一个目录（统一入口）。
      await this.acpService.saveSelectedProject(path);

      // 3) 内容区自己显式加载，不能指望联动 effect：
      //    setupProjectSyncEffect 只在 agent-first 模式下生效，而文件选择器只在
      //    content-first 模式下可用（agent-first 下 openFolderInContent 直接 return），
      //    这里等 effect 不会执行，dataList 会停在旧目录上。
      await this.loadAgentProject(path);

      // 4) 项目还没有会话时，拉取该目录的会话列表（与 Agent 面板 selectProject 一致）。
      //    不能依赖 agent.ts 里那个 content-first 懒加载 effect：它是 Agent 面板的
      //    view effect，而 content-first 下 Agent 面板可能被收起（agentPanelOpen
      //    跟随各布局自己的展开态），收起后 effect 不执行，会话就拉不到。
      const project = this.acpService.projects().find(p => p.path === path);
      if (project && !project.sessions?.length) {
        await this.acpService.loadSessionsForProject(path);
      }
    } else {
      await this.openFileInProjectOrTab(result.path);
    }
  }

  /**
   * 把选中的文件夹加入 Agent 的项目列表。
   *
   * 与 Agent 面板的 onFolderSelected 走同一条链路（acpService.addProject → 服务端
   * /api/projects/add → 写入 projects.json），这样两侧看到的是同一份项目列表。
   *
   * 服务端按项目名判重，重复添加同一个文件夹会返回 409；此时列表里本来就有它，
   * 视为成功即可。其它失败（服务端不可达等）只提示，不影响内容区加载。
   */
  private async addFolderToProjectList(path: string): Promise<void> {
    const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
    const name = parts[parts.length - 1] || '';
    if (!name) return;

    // 已经在列表里就不必再请求服务端
    if (this.acpService.projects().some(p => p.path === path)) return;

    try {
      await this.acpService.addProject(name, path);
    } catch (error: any) {
      const message = error?.message || this.translations.translate('workspace.content.notifications.unknownError');
      // 「已存在」不是错误：列表里本来就有这个文件夹
      if (message.includes('already exists')) return;
      console.warn('[Content] Failed to add folder to project list:', message);
      this.notificationService.showNotification(
        this.translations.translate('workspace.content.notifications.folderOpenedNotAdded', { detail: message }),
        'warning',
      );
    }
  }

  /**
   * 内容树当前使用的根目录（仅「以文件夹为根」的树才有意义）。
   * 供 dock 切换 content-first → agent-first 时回写给 Agent 的 selectedProjectPath。
   */
  getContentRootPath(): string | null {
    const root = this.dataList()[0];
    if (!root || root.nodeType !== 'folder' || !root.rootPath) return null;
    return root.rootPath;
  }

  /**
   * dock 切换 agent-first → content-first 时调用：以 Agent 已选项目为目录重建内容树。
   * path 为空时保留内容区现状，不清空用户已有内容。
   */
  async syncContentToProject(path: string | null): Promise<void> {
    if (!path) return;
    // 首次创建时 ngOnInit 的 OPFS 恢复可能仍在进行：等它结束后再按 Agent 选中项加载，
    // 避免恢复结果在同步之后覆盖 dataList，导致内容区根目录与 Agent 选中项目不一致。
    await this.restoreDone;
    if (path === this.getContentRootPath()) return;
    await this.loadAgentProject(path);
  }

  // Open folder via Node.js API (SSR scan endpoint)
  async openFolderViaNodeApi(path: string, silent: boolean = false): Promise<boolean> {
    try {
      const data = await this.localServerService.scanDir(path, 1, [
        'node_modules', '.git', 'dist', 'build', '__pycache__',
        '.angular', '.vscode', '.idea', '.vs', 'target', 'out',
        'coverage', 'logs', 'log', 'tmp', 'temp', 'cache',
        'bin', 'obj', 'vendor', 'third_party', 'jspm_packages'
      ]);
      const rootNode: AstTreeNode = {
        id: this.uuid(),
        label: data.name,
        rootPath: data.absolutePath,
        separator: data.separator,
        isLocal: true,
        nodeType: 'folder',
        children: (data.children || []).map((e: any) => ({
          id: this.uuid(),
          label: e.name,
          rootPath: data.absolutePath,
          nodeType: e.kind === 'directory' ? 'folder' : 'file',
          children: e.kind === 'directory' ? [] : undefined,
        })),
        isExpanded: true,
      };
      assignDeepLevel([rootNode]);
      this.assignDeepParent([rootNode]);
      this.dataList.set([rootNode]);
      this.dataListChangeOutput.emit(this.dataList());
      this.checkIsLocalProject();
      this.showExplorerView();
      try { await this.storeApi(); } catch (e) { console.warn('storeApi failed', e); }
      return true;
    } catch (err) {
      if (silent) {
        console.warn('[Content] Failed to open folder via Node API:', err);
      } else {
        console.error('[Content] Failed to open folder via Node API:', err);
        this.notificationService.showNotification(
          this.translations.translate('workspace.content.notifications.openFolderFailed'),
          'error',
        );
      }
      return false;
    }
  }

  // 加载 agent 选中的项目到 dataList（实时联动与初始加载共用；只依赖 selectedProjectPath）
  private async loadAgentProject(path: string): Promise<void> {
    // 以内容树实际的根目录判断是否需要重扫（currentProjectPath 只是上次 agent 驱动的记录，
    // 内容区也可能在 content-first 下自行换过目录），已指向同一目录时重扫会白清已打开的文件 tab
    if (!path || path === this.getContentRootPath() || path === this.loadingProjectPath) return;
    this.loadingProjectPath = path;
    const token = ++this.projectLoadToken;
    this.currentProjectPath = path;
    // 不清空 openedList：切换项目后按新的 contentRootPath 读取该项目自己的 tabs
    this.agentProjectLoading.set(true);
    try {
      const ok = await this.openFolderViaNodeApi(path, true);
      if (!ok) {
        // 扫描失败时复位，避免该路径被守卫拦截导致后续切换无法重载
        this.currentProjectPath = null;
      }
      if (this.currentProjectPath !== path) {
        // 极速切换时以最新选中为准，自愈重新加载
        void this.loadAgentProject(this.currentProjectPath!);
      }
    } finally {
      if (this.loadingProjectPath === path) {
        this.loadingProjectPath = null;
      }
      this.agentProjectLoading.set(false);
    }
  }

  private async loadInitialAgentProject(): Promise<void> {
    this.agentProjectLoading.set(true);
    try {
      const saved = this.acpService.selectedProjectPath()
        ?? (await this.acpService.getSelectedProject()).selectedProject;
      if (saved) await this.loadAgentProject(saved);
    } catch (err) {
      console.warn('[Content] Failed to load selected project:', err);
    } finally {
      this.agentProjectLoading.set(false);
    }
  }
  // 编辑器打开状态下，agent 切换选中项目时实时联动
  private setupProjectSyncEffect(): void {
    effect(() => {
      // 仅在 agent-first 模式下联动，避免 doc 驱动模式被覆盖
      if(this.layoutService.dockMode() === 'agent-first') {
        const path = this.acpService.selectedProjectPath();
        if (path) {
          void this.loadAgentProject(path);
        } else {
          this.clearAgentProject();
        }
      }
    });
  }

  // 清除由 agent 选中项目加载的编辑器内容
  private clearAgentProject(): void {
    if (this.dataList().length === 0) return;
    const rootPath = this.getContentRootPath();
    this.currentProjectPath = null;
    this.setOpenedDataList([], rootPath);
    this.dataList.set([]);
    // 同步清除 OPFS 中残留的 dataList / openedList，避免下次启动恢复出已删除项目的数据
    void this.clearOpfsEditorData(rootPath);
  }

  /**
   * 显式清空内容区（供外部在确定时机调用）。
   *
   * 与内部 effect 的区别：effect 依赖视图参与变更检测，内容面板被 `*appKeepAlive`
   * detach 后不会执行；这里由 AppComponent 在 dock 模式切换后直接调用，与视图是否
   * attach 无关。
   *
   * 同时清除 OPFS 里的持久化残留 —— 否则下次启动会从 /dir/file.txt 恢复出已删除
   * 项目的目录树，表现为「删了又活过来」。
   */
  clearContentForDeletedProject(): void {
    // 恢复尚未完成时不能直接清：恢复会把旧树写回 dataList。
    // 挂起这次清理，等恢复结束后重放。
    if (this.restoringFromOpfs) {
      this.pendingClearAfterRestore = true;
      return;
    }
    const rootPath = this.getContentRootPath();
    this.currentProjectPath = null;
    this.setOpenedDataList([], rootPath);
    this.dataList.set([]);
    this.showExplorerView();
    void this.clearOpfsEditorData(rootPath);
  }

  // 删除 OPFS 中持久化的 dataList 与 openedList
  private async clearOpfsEditorData(rootPath?: string | null): Promise<void> {
    if (this.isLocked) return;
    try {
      await file('/dir/file.txt').remove();
      await this.deleteOpenedListFile(rootPath);
    } catch (err) {
      console.warn('[Content] Failed to clear OPFS editor data:', err);
    }
  }

  // Hook: lazy-load children for local project folder nodes
  onFolderBeforeToggle = async (node: AstTreeNode) => {
    if (!this.isLocalProject() || node.children?.length > 0) return;

    const fullPath = getNodeAbsolutePath(this.dataList(), node);
    try {
      const items = await this.localServerService.listDir(fullPath);
      node.children = items.map((item: any) => ({
        id: this.uuid(),
        label: item.name,
        rootPath: node.rootPath,
        nodeType: item.kind === 'directory' ? 'folder' : 'file',
        children: [],
        parentItem: pickParentObject(node),
      }));
      assignDeepLevel(node.children, (node.deepLevel || 0) + 1);
      computeFileIcons(node.children);
    } catch (err) {
      console.warn('[Content] Failed to list directory:', fullPath, err);
      node.children = [];
    }
  };

  // Open file via Node.js API (SSR readFile endpoint)
  async openFileViaNodeApi(path: string) {
    try {
      const content = await this.localServerService.readFile(path);
      const fileName = path.split(/[/\\]/).pop() || path;
      const fileNode: AstTreeNode = {
        id: this.uuid(),
        label: fileName,
        rootPath: path,
        absolutePath: path,
        isLocal: true,
        nodeType: 'file',
        content: content,
        children: [],
      };
      assignDeepLevel([fileNode]);
      this.dataList.set([fileNode]);
      this.dataListChangeOutput.emit(this.dataList());
      this.checkIsLocalProject();
      try { await this.storeApi(); } catch (e) { console.warn('storeApi failed', e); }
    } catch (err) {
      console.error('[Content] Failed to open file via Node API:', err);
      this.notificationService.showNotification(
        this.translations.translate('workspace.content.notifications.openFileFailed'),
        'error',
      );
    }
  }

  // 显示上传进度详情
  showUploadProgressDetails(): void {
    this.coreService.showNotification(this.coreService.progressDetails(), 'info');
  }

  async listClick(evt: any) {
    if (evt['nodeType'] != 'bookmark' && evt['nodeType'] != 'api'&& evt['nodeType'] != 'file') {
      return;
    }

    const item = evt;

    // determine and emit file type for display
    let type = '';
    if (item.nodeType === 'file') {
      const idx = item.label.lastIndexOf('.');
      type = idx >= 0 ? item.label.substring(idx + 1) : '';
    } else {
      type = item.nodeType || '';
    }

    if (item.nodeType == 'file' && item.label.endsWith('.ospec')) {
      // parse spec file and display APIs in tree view under the spec file node
      const normalSpec = await normalizeApiSpec(item.content)
      const apiData = this.coreService.parseOpenApiSpec(normalSpec);
      // set parentItem for each api node to enable breadcrumb navigation in API details view
      item.children = apiData;
      item.isExpanded = true;
      item.isParsed = true;
      item.servers = apiData.length > 0 ? (apiData[0]['folderInfo'] != null ? apiData[0]['folderInfo']['servers'] : []) : []
      assignDeepLevel([item], item.deepLevel);
    }

    if (item.folderHandle && Object.keys(item.folderHandle).length > 0 && item.folderHandle.kind === 'file') {
      try {
        await this.coreService.verifyPermission(item.folderHandle, false);
      } catch (error) {
        this.notificationService.showNotification(
          this.translations.translate('workspace.content.notifications.noReadPermission'),
          'error',
        );
        return;
      }
    }
    this.openTab(item);
  }

  public async openTab(targetTab: any) {
    let oldTab = false;
    const openeds = this.getOpenedDataList()
    this.deactivateAllTabs();

    const findNode = findNodeById(this.getOpenedDataList(), targetTab.id, false);
    const originNode = findNodeById(this.dataList(), targetTab.id);
    if (findNode) {
      findNode['isActive'] = true;
      oldTab = true;
    }
    if(originNode) {
      originNode!['isActive'] = true;
    }

    if (!oldTab) {
      targetTab["isActive"] = true;

      await this.refreshNodeContent(targetTab);
      openeds.push(targetTab);
      this.setOpenedDataList([...openeds]);

      if (this.isLocalProject() && targetTab.nodeType === 'file') {
        const filePath = targetTab.absolutePath || getNodeAbsolutePath(this.dataList(), targetTab);
        this.localServerService.startFileWatch(filePath, (eventType) => {
          this.onExternalFileChange(targetTab, eventType);
        });
      }
    }
  }

  /**
   * Refreshes the content of a node in the UI
   * @param targetTab 
   */
  private async refreshNodeContent(targetTab: any) {
    const handle = targetTab.folderHandle;

    // 本地项目：通过 Local Server 读取文件
    if (this.isLocalProject() && targetTab.nodeType === 'file') {
      try {
        const filePath = targetTab.absolutePath || getNodeAbsolutePath(this.dataList(), targetTab);
        const content = await this.localServerService.readFile(filePath);
        targetTab.content = content;
        return;
      } catch (err: any) {
        console.warn('[Content] Failed to read file via local server:', err.message);
        targetTab.content = '';
        return;
      }
    }

    // File System Access API（Chromium）
    if (targetTab.nodeType === 'file' && handle && handle.kind === 'file') {
      await this.addProjectComponent()?.setTextContextToNode(handle.name, handle, targetTab);

    } else if (targetTab.nodeType === 'file' && (!handle || Object.keys(handle).length === 0)) {
      const filePathUrl = generateDirectoryPath(this.dataList(), targetTab);
      const objectKey = `${this.nodeDef?.username || 'Anonymous'}/${filePathUrl}`;

      try {
        const response = await this.downloadFileViaWebSocket(objectKey);

        if (!this.coreService.isBinaryName(targetTab.label)) {
          const binaryData = atob(response.data!);
          const bytes = new Uint8Array(binaryData.length);
          for (let i = 0; i < binaryData.length; i++) {
            bytes[i] = binaryData.charCodeAt(i);
          }
          const blob = new Blob([bytes], { type: response.contentType });
          const textContent = await blob.text();
          targetTab.content = textContent;
        } else {
          targetTab.content = this.translations.translate('workspace.content.binaryFileNotLoaded');
        }
      } catch (error: any) {
        if (error.success === false && error.message == 'File not found') {
          targetTab.isDeleted = true;
          console.warn('file not found on server for path ', filePathUrl);
        } else {
          console.warn('failed to fetch file content from server via WebSocket for path ', filePathUrl, error);
        }
      }
    }
  }


  async apiSelected(evt: Array<AstTreeNode>) {
    this.pendingNodes = evt;
    this.locationSelectionTree.set(this.createLocationTreeData(this.dataList()));
    this.selectedParentNodeId = null;
    this.showLocationSelector.set(true);
  }

  // 确认位置选择
  async confirmLocation() {
    if (!this.selectedParentNodeId) {
      this.notificationService.showNotification(
        this.translations.translate('workspace.content.notifications.selectFolderLocation'),
        'error',
      );
      return;
    }

    const selectedParentNode = findNodeById(this.dataList(), this.selectedParentNodeId);
    if (!selectedParentNode) {
      this.notificationService.showNotification(
        this.translations.translate('workspace.content.notifications.locationUnavailable'),
        'error',
      );
      return;
    }

    const childStartLevel = (selectedParentNode.deepLevel ?? 0) + 1;
    assignDeepLevel(this.pendingNodes, childStartLevel);
    this.assignDeepParent(this.pendingNodes, selectedParentNode);

    // 将pendingNodes添加到selectedParentNode的children
    selectedParentNode.children = selectedParentNode.children || [];
    selectedParentNode.children.push(...this.pendingNodes);
    selectedParentNode.isExpanded = true; // 展开父节点

    this.storeApi();
    this.showExplorerView();
    this.sideOpen.set(true);

    // 重置状态
    this.showLocationSelector.set(false);
    this.resetSelection(this.locationSelectionTree());
    this.locationSelectionTree.set([]);
    this.pendingNodes = [];
    this.selectedParentNodeId = null;
  }

  // 取消位置选择
  cancelLocation() {
    this.showLocationSelector.set(false);
    this.resetSelection(this.locationSelectionTree());
    this.locationSelectionTree.set([]);
    this.pendingNodes = [];
    this.selectedParentNodeId = null;
  }

  // 处理位置选择器中的节点点击
  onLocationNodeClick(node: AstTreeNode) {
    // 只允许选择文件夹节点
    if (node.nodeType === 'folder') {
      // 重置之前的选择
      this.resetSelection(this.locationSelectionTree());
      // 设置新选择
      node.isSelected = true;
      this.selectedParentNodeId = node.id;
    } else {
      this.notificationService.showNotification(
        this.translations.translate('workspace.content.notifications.selectFolder'),
        'warning',
      );
    }
  }

  // 重置选择状态
  private resetSelection(nodes: AstTreeNode[]) {
    for (const node of nodes) {
      node.isSelected = false;
      if (node.children) {
        this.resetSelection(node.children);
      }
    }
  }

  private createLocationTreeData(nodes: Array<AstTreeNode>): Array<AstTreeNode> {
    const cloneNode = (node: AstTreeNode): AstTreeNode => {
      const cloned: AstTreeNode = {
        id: node.id,
        label: node.label,
        nodeType: node.nodeType,
        isExpanded: node.isExpanded,
        children: [],
      } as AstTreeNode;
      if (node.children && node.children.length > 0) {
        cloned.children = node.children.map(cloneNode);
      }
      return cloned;
    };
    return nodes.map(cloneNode);
  }

  async storeApi() {
    if (this.isLocked) {
      return; // don't persist in read-only mode since the data may be shared across multiple users and we don't want one user's edits to overwrite another's; we can consider implementing a separate "Save As" flow for read-only/shared trees if there's demand for it
    }
    
    // Extract and store folderHandles in IndexedDB, replacing them with identifiers in the serialized data
    const extractHandles = async (node: any): Promise<any> => {
      const result: any = { ...node };
      // Search reveals are transient UI state and must not be persisted.
      if (result.reveal) delete result.reveal;
      
      // Store folderHandle if it exists
      if (node.folderHandle) {
        // Generate a unique key for the handle
        const handleKey = `handle_${node.id}`;
        await this.coreService.idbPut(handleKey, node.folderHandle);
        // Replace the handle with its key reference
        node.folderHandleKey = handleKey;

        result.folderHandleKey = handleKey;
        delete result.folderHandle;
      }
      
      // Process children recursively
      if (result.children) {
        result.children = await Promise.all(result.children.map(extractHandles));
      }
      
      return result;
    };

    const processedDataList = await Promise.all(this.dataList().map(extractHandles));

    // write to OPFS
    await write('/dir/file.txt', JSON.stringify(processedDataList));
  }

  async storeOpenedList(rootPath?: string | null) {
    if(this.isLocked) {
      return; // don't persist opened list in read-only mode since it may be shared across multiple users and we don't want one user's tab actions to affect others
    }
    await this.persistOpenedDataList(rootPath);
  }

  saveApi(evt: any) {
    const data: any = {
      id: this.uuid(),
      label: "New Collection",
      children: [evt],
      isExpanded: true
    }
    this.dataList().push(data)

    this.storeApi()
  }

  async saveText(evt: any) {
    if (this.isLocked) {
      console.warn('read-only mode: cannot save text');
      return;
    }

    // 本地项目：通过 Local Server 保存文件
    if (this.isLocalProject() && evt.nodeType === 'file') {
      try {
        const filePath = evt.absolutePath || getNodeAbsolutePath(this.dataList(), evt);
        this.savingFilePath = filePath;
        await this.localServerService.writeFile(filePath, evt.content || '');
        this.notificationService.showNotification(
          this.translations.translate('workspace.content.notifications.fileSavedLocally'),
          'success',
        );
      } catch (err: any) {
        console.error('[Content] Failed to save file via local server:', err);
        this.notificationService.showNotification(
          this.translations.translate('workspace.content.notifications.fileSaveFailed', { detail: err.message }),
          'error',
        );
      } finally {
        this.savingFilePath = '';
      }
      this.storeApi();
      this.storeOpenedList();
      return;
    }

    // File System Access API（Chromium）
    if (evt.folderHandle && evt.folderHandle.kind === 'file' && evt.mode === 'readwrite') {
      try {
        const writable = await evt.folderHandle.createWritable();
        await writable.write(evt.content || '');
        await writable.close();
      } catch (err) {
        console.error('failed to write file', err);
      }
    } else {
      await this.saveFileToServer(evt);
    }

    this.storeApi();
  }

  onContentChanged(tab: any) {
    tab['saved'] = false;
  }

  // 通过WebSocket保存文件到服务器
  private async saveFileToServer(evt: any) {
    // 确保WebSocket已连接
    if (!this.wsConnection || this.wsConnection.readyState !== WebSocket.OPEN) {
      await this.initWebSocket();
    }

    return new Promise((resolve, reject) => {
      // 生成唯一请求ID
      const requestId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      
      // 计算文件路径
      const filePathUrl = generateDirectoryPath(this.dataList(), evt);
      const objectKey = `${this.nodeDef?.username || 'Anonymous'}/${filePathUrl}`;

      // 创建请求对象
      const request = {
        action: 'editFile',
        objectKey,
        content: evt.content || '',
        requestId
      };

      // 存储回调函数
      this.pendingRequests.set(requestId, (response: WebSocketResponse) => {
        if (response.success) {
          console.log('File saved to server successfully:', response);
          this.notificationService.showNotification(
            this.translations.translate('workspace.content.notifications.fileSavedToServer'),
            'success',
          );
          resolve(response);
        } else {
          console.error('Failed to save file to server:', response.message);
          this.notificationService.showNotification(
            this.translations.translate('workspace.content.notifications.fileSaveToServerFailed', {
              detail: response.message || this.translations.translate('workspace.content.notifications.unknownError'),
            }),
            'error',
          );
          reject(new Error(response.message || this.translations.translate('workspace.content.notifications.saveFailed')));
        }
      });

      // 发送请求
      this.wsConnection!.send(JSON.stringify(request));
    });
  }

  onViewOut(evt: any) {
    this.dataList().push(...evt);
    this.storeApi()
    this.showExplorerView();
  }

  openAddDlg() {
    const addProjectComponent = this.addProjectComponent();
    if (addProjectComponent) {
      addProjectComponent.openAddDlg();
    }
  }

  public afterClickTab(val: any) {
  }

  public afterCloseTab(val: any) {
  }

  currentItem: AstTreeNode | null = null;
  shareOnMenuVisible = false;
  duplicateModalVisible = signal(false);
  existingId = '';
  menuItemAction(evt: any) {
    // guard against modifications when in read-only mode
    const modifyingActions = ['Rename','Delete','Duplicate','NewApi','NewFile','NewFolder'];
    if (this.isLocked && modifyingActions.includes(evt.action)) {
      // ignore edits in read-only state
      return;
    }
    
    if (evt.action == 'Delete') {
      const deletedNode = evt.target.item;

      // 本地项目：通过 Local Server 删除文件/文件夹
      if (this.isLocalProject() && deletedNode) {
        const filePath = evt.deletedPath || getNodeAbsolutePath(this.dataList(), deletedNode);
        this.localServerService.deleteFile(filePath).then(() => {
          this.notificationService.showNotification(
            this.translations.translate('workspace.content.notifications.deleted', { name: deletedNode.label }),
            'success',
          );
        }).catch(err => {
          console.error('[Content] Failed to delete file/folder:', err);
          this.notificationService.showNotification(
            this.translations.translate('workspace.content.notifications.deleteFailed', { detail: err.message }),
            'error',
          );
        });

        // 停止被删除节点及其后代的文件监听
        this.stopFileWatchForNodeAndDescendants(deletedNode);
      }

      // 删除节点及其后代在IndexedDB中的handle
      this.deleteHandlesForNodeAndDescendants(deletedNode).then(() => {
        console.log('Handles deleted for node and descendants');
      }).catch(error => {
        console.error('Error deleting handles for node and descendants:', error);
      });
      
      // 检查是否删除的是根目录
      if (deletedNode && !deletedNode.parentItem) {
        // 删除的是根目录，断开终端连接
        this.disconnectTerminal.emit();
        // 通知父组件dataList已变更
        this.dataListChangeOutput.emit(this.dataList());
      }
    }
    
    if(evt == 'Rename') {
      this.storeApi()
    }
    if (evt.action == 'Delete' || evt.action == 'Duplicate') {
      this.storeApi()
    }
    if (evt.action == 'NewFile:confirm' || evt.action == 'NewFolder:confirm') {
      if (this.isLocalProject() && evt.target) {
        const filePath = getNodeAbsolutePath(this.dataList(), evt.target);
        const op = evt.action === 'NewFile:confirm'
          ? this.localServerService.createFile(filePath)
          : this.localServerService.createDir(filePath);
        op.then(() => {
          this.notificationService.showNotification(
            this.translations.translate('workspace.content.notifications.created', { name: evt.target.label }),
            'success',
          );
        }).catch(err => {
          console.error('[Content] Failed to create file/folder:', err);
          this.notificationService.showNotification(
            this.translations.translate('workspace.content.notifications.createFailed', { detail: err.message }),
            'error',
          );
        });
      }
      this.storeApi()
    }
    if (evt.action == 'NewApi' || evt.action == 'NewFile' || evt.action == 'NewFolder') {
      if (evt.target != NoN_SELECTION) {
        this.newNodeAction(evt.target, evt.action)
      } else {
        this.newNodeAction(null, 'NewFolder')
      }
    }
    if (evt.action == 'Share') {
      this.currentItem = evt.target;
      this.shareOnMenuVisible = true;
    }
  }

  ngAfterViewInit(): void {
  }

  addApi(node: string) {
    this.openAddDlg();
  }

  addMarked(node: string) {
    this.addMarkFile = true;
  }

  dragDrop(event: CdkDragDrop<string[]>) {
    // 面板 tab 固定排在文件/API tab 之前，只允许在文件/API 区间内重排：
    // 先把合并后的下标换算成 openedList 内的下标
    const panelCount = this.layoutService.dockMode() === 'agent-first' ? this.agentModeOpenedList().length : 0;
    const openedCount = this.getOpenedDataList().length;
    const previousIndex = event.previousIndex - panelCount;
    if (previousIndex < 0 || previousIndex >= openedCount) {
      return;
    }
    const targetIndex = Math.max(0, Math.min(event.currentIndex - panelCount, openedCount - 1));
    if (targetIndex === previousIndex) {
      return;
    }
    const openedTabs = this.getOpenedDataList();
    moveItemInArray(openedTabs, previousIndex, targetIndex);
    this.setOpenedDataList([...openedTabs]);
    this.storeOpenedList()
  }

  onCloseTab(evt: any) {
    const opened = this.getOpenedDataList()
    const panels = this.agentModeOpenedList()

    if(evt.closeAction && evt.closeAction == 'close-all') {
      this.setOpenedDataList([]);
      this.agentModeOpenedList.set([]);
      this.storeOpenedList()
      return;
    }

    if(evt.closeAction && evt.closeAction == 'close-others') {
      this.setOpenedDataList(opened.filter(tab => tab.id == evt.id));
      this.agentModeOpenedList.set(panels.filter(tab => tab.id == evt.id));
      this.storeOpenedList()
      return;
    }

    // 按当前实际渲染顺序定位（agent-first: 面板 + 文件/API；content-first: 只有文件/API），
    // 关闭后要激活的“相邻 tab”也按这个顺序取
    const merged = this.visibleTabs();
    const currentIndex = merged.findIndex(tab => tab.id == evt.id);
    const remaining = merged.filter(tab => tab.id != evt.id);

    const closeOne = (tab: any) => {
      tab["isActive"] = false;//先把要关闭的tab设为非激活状态，因为这个对象在关闭后还会被项目的树形列表使用到
      if (this.isLocalProject() && tab.nodeType === 'file') {
        const filePath = tab.absolutePath || getNodeAbsolutePath(this.dataList(), tab);
        this.localServerService.stopFileWatch(filePath);
      }
    };

    const openedIndex = opened.findIndex(tab => tab.id == evt.id);
    const panelIndex = panels.findIndex(tab => tab.id == evt.id);
    if (openedIndex >= 0) {
      closeOne(opened[openedIndex]);
      opened.splice(openedIndex, 1);
    } else if (panelIndex >= 0) {
      closeOne(panels[panelIndex]);
      panels.splice(panelIndex, 1);
    }

    if(evt.isActivated) { //关闭的tab是激活状态，则需要激活其他tab
      let nextTab: any;
      if (evt.isFirst) {
        nextTab = remaining[0];
      } else if (evt.isLast) {
        nextTab = remaining[remaining.length - 1];
      } else {
        nextTab = remaining[currentIndex];//close的不是第一个也不是最后一个，则激活后一个， 即中间的某一个
      }
      if (nextTab) {
        nextTab["isActive"] = true;
      }
    }

    this.setOpenedDataList([...opened]);
    this.agentModeOpenedList.set([...panels]);
    this.storeOpenedList()
  }

  private async onExternalFileChange(tab: any, eventType: string): Promise<void> {
    // 忽略保存触发的事件
    const filePath = tab.absolutePath || getNodeAbsolutePath(this.dataList(), tab);
    if (this.savingFilePath === filePath) {
      return;
    }

    try {
      const newContent = await this.localServerService.readFile(filePath);
      
      if (tab.content !== newContent) {
        tab.content = newContent;
        
        const openeds = this.getOpenedDataList();
        const index = openeds.findIndex((t: any) => t.id === tab.id);
        if (index !== -1) {
          openeds[index] = { ...openeds[index], content: newContent };
          this.setOpenedDataList([...this.getOpenedDataList()]);
        }
        
        this.notificationService.showNotification(
          this.translations.translate('workspace.content.notifications.externalFileUpdated'),
          'info',
        );
        this.storeOpenedList();
      }
    } catch (err) {
      console.error('[Content] Failed to read updated file:', err);
    }
  }

  onClickTab(evt: any) {
    reset(this.dataList())
    const datas = this.getOpenedDataList()
    for (let index = 0; index < datas.length; index++) {
      if (datas[index].id == evt.id) {
        datas[index]["isActive"] = true
      } else {
        datas[index]["isActive"] = false
      }
    }
    // agent 模式面板 tab 与文件/API tab 共用一条 tab 栏，激活态互斥
    this.agentModeOpenedList().forEach(tab => tab['isActive'] = tab['id'] === evt.id);
    this.storeOpenedList()

    const filterNode = findNodeById(this.dataList(), evt.id)
    if (filterNode) {
      filterNode["isActive"] = true
      // 调用函数
      expandAncestorsIfActive(filterNode, this.dataList());
    }
  }

  onAddNewTab(evt: any) {
    this.deactivateAllTabs();
    const openedList = [...this.getOpenedDataList()]
    const newNode: any = this.createNewFile("", this.translations.translate('workspace.content.untitledFile'))
    newNode['saved'] = false
    newNode.isActive = true;
    openedList.push(newNode)
    this.setOpenedDataList([...openedList]);
    this.storeOpenedList()
  }

  /**
   * 打开（已打开则激活）一个 agent 模式面板 tab。
   * 面板项只写入 agentModeOpenedList，与文件/API tab 在 tab 栏合并渲染。
   */
  openAgentPanelTab(nodeType: 'overview' | 'workspace', label: string): void {
    this.deactivateAllTabs();

    const panels = this.agentModeOpenedList();
    const existing = panels.find(tab => tab['nodeType'] === nodeType);
    if (existing) {
      this.agentModeOpenedList.set(panels.map(tab => ({ ...tab, isActive: tab === existing })));
      return;
    }

    this.agentModeOpenedList.set([...panels, {
      id: `${nodeType}-panel`,
      nodeType,
      label,
      isActive: true,
      saved: true, // 面板没有未保存状态，始终显示关闭按钮
    }]);
  }

  /** 点击 Overview 卡片：关闭 overview 面板 tab，回到 Workspace 面板 tab */
  onOverviewPanelClosed(): void {
    this.agentModeOpenedList.set(this.agentModeOpenedList().filter(tab => tab['nodeType'] !== 'overview'));
    this.openAgentPanelTab('workspace', 'workspace.content.workspace');
  }

  /** 清除所有 tab 的激活态（文件/API tab + agent 模式面板 tab） */
  private deactivateAllTabs(): void {
    reset(this.getOpenedDataList());
    this.agentModeOpenedList().forEach(tab => tab['isActive'] = false);
  }

  /**
   * content-first 的 tab 栏只渲染 openedList（面板 tab 只属于 agent-first）。
   * 从 agent-first 切过来时，原本激活的可能是 Overview/Workspace 面板 tab，
   * openedList 中没有激活项，内容区会空白 —— 此时激活第一个文件/API tab。
   * 由 AppComponent.toggleDockMode() 在切到 content-first 后调用。
   */
  activateFirstTabIfNoneActive(): void {
    const opened = this.getOpenedDataList();
    if (opened.length === 0 || opened.some(tab => tab['isActive'])) {
      return;
    }
    this.deactivateAllTabs();
    opened[0]['isActive'] = true;
    this.setOpenedDataList([...opened]);
    this.storeOpenedList();
  }

  private createNewFolder(): AstTreeNode {
    return {
      id: this.uuid(),
      isActive: false,
      isExpanded: false,
      label: "",
      deepLevel: 0,
      nodeType: 'folder',
      rename: true,
      children: []
    };
  }

  private createNewFile(fileContent?: any, defaultName?: string): AstTreeNode {
    if(typeof fileContent === 'object') {
      fileContent = JSON.stringify(fileContent)
    }

    const apiInfo: AstTreeNode = {
      id: this.uuid(),
      label: "",
      nodeType: 'file',
      content: fileContent,
      children: [],
      auth: {}
    }
    if(defaultName) {
      apiInfo.label = defaultName
    }

    return apiInfo;
  }

  private createNewApi(): AstTreeNode {
    const apiInfo: AstTreeNode = {
      id: this.uuid(),
      serviceName: "",
      method: "get",
      symbol: "GET",
      path: "",
      url: "",
      label: "",
      server: "",
      symbolColor: "green",
      nodeType: 'api',
      rawApiInfo: {},
      customQueryparameters: [
        {
          name: '',
          value: ''
        }
      ],
      customHeaderparameters: [
        {
          name: '',
          value: ''
        }
      ],
      requestBody: "",
      response: {},
      children: [],
      auth: {}
    }

    return apiInfo;
  }

  confirmShare(): void {
    if (!this.currentItem) {
      this.shareOnMenuVisible = false;
      return;
    }

    let me = this;
    const shareData: NodeDef = this.buildNodeDef(this.currentItem);
    if (shareData && shareData.profile) {
      this.coreService.saving.set(true);
      this.coreService.postData('/user/save', shareData).subscribe({
        next: config => {
          this.coreService.saving.set(false);
          // 处理上传功能 - 所有上传都使用ZIP压缩方式
          me.coreService.handleZipUpload(me.currentItem!);
        },
        error: err => {
          this.coreService.saving.set(false);
          if (err.error && err.error.errorCode === 'DUPLICATE_ENTRY') {
            this.existingId = err.error.existingId;
            this.duplicateModalVisible.set(true);
          } else {
            this.notificationService.showNotification(
              this.translations.translate('workspace.content.notifications.saveError'),
              'error',
            );
          }
        }
      });
    }
    this.shareOnMenuVisible = false;
  }

  confirmDuplicate(): void {
    window.open(`/editor/${this.existingId}`, '_blank', 'noopener,noreferrer');
    this.duplicateModalVisible.set(false);
  }

  cancelDuplicate(): void {
    this.duplicateModalVisible.set(false);
  }

  private buildNodeDef(currentItem: AstTreeNode): NodeDef {
    const shareData: NodeDef = {};
    shareData.name = currentItem.label || "Untitled API";
    shareData.username = this.coreService.userData?.username || "Anonymous";

    const copyOfTarget = JSON.parse(JSON.stringify(currentItem));
    delete copyOfTarget.isLocked
    // recursively remove the children of any file nodes in the tree that end with '.ospec', since we only want to share the original file content for those files, not the parsed tree
    const traverse = (node: any) => {
      if (node.nodeType === 'file' && node.label.endsWith('.ospec')) {
        node.children = [];
        node.isParsed = false;
      } else if (node.nodeType === 'folder') {
        node.children?.forEach((child: any) => traverse(child));
      }
      if (node.nodeType === 'file') {
        delete node.content; // remove file content from shared data to avoid bloating the payload, since the content can be fetched separately by the recipient using the object storage
      }
      delete node.isLocal;
    };
    traverse(copyOfTarget);
    shareData.profile = JSON.stringify(copyOfTarget) || "";
    return shareData;
  }

  newFileKeyUp(evt: any, newFileName: string) {
    if (evt.keyCode == 13) {
      evt.preventDefault();
      const markedTextInfo: any = {
        id: this.uuid(),
        symbol: "Mark",
        label: newFileName,
        type: 'marked',
        value: "111222333",
        symbolColor: "green",
        isActive: true,
      }
      const datas = this.getOpenedDataList()
      datas.forEach(ele => ele.isActive = false);
      datas.push(markedTextInfo)
      this.addMarkFile = false;
    }
  }

  private uuid(): string {
    let s: Array<any> = [];
    const hexDigits = "0123456789abcdef";
    for (let i = 0; i < 28; i++) {
      const start = Math.floor(Math.random() * 0x10);
      s[i] = hexDigits.substring(start, start + 1);
    }
    s[14] = "4"; // bits 12-15 of the time_hi_and_version field to 0010
    const start1 = (s[19] & 0x3) | 0x8;
    s[19] = hexDigits.substring(start1, start1 + 1); // bits 6-7 of the clock_seq_hi_and_reserved to 01
    s[8] = s[13] = s[18] = s[23] = "-";
    s[0] = "a";

    var uuid = s.join("");
    return uuid;
  }

  private isBinaryName(name: string): boolean {
    return /\.(exe|dll|bin|dat|jpg|jpeg|png|gif|zip|7z|rar|tar|gz|iso)$/i.test(name);
  }

  // Folder/file tree building is delegated to AddProjectComponent.
  // See AddProjectComponent.buildTreeFromDirectory for the implementation.

  // snapshot persistence helpers have been removed.
  // Storing a JSON snapshot of FileSystem handles is forbidden; we now
  // simply serialize the tree (including `content`) via `/dir/file.txt`
  // and read handles on the fly when the user re‑selects a folder.


  // Previously we offered the ability to restore a folder snapshot on
  // startup by deserializing the JSON stored under `/dir/folder-snapshot.json`.
  // That mechanism has been removed: we no longer persist handles, and the
  // snapshot file itself is forbidden. All folder data now comes from
  // explicit user actions (e.g. selecting a folder via the picker), and
  // `dataList` is saved only via `storeApi()`.

  getRandomInt(min: number, max: number) {
    min = Math.ceil(min); // 确保最小值是整数  
    max = Math.floor(max); // 确保最大值是整数  
    return Math.floor(Math.random() * (max - min + 1)) + min; // 生成[min, max]之间的随机整数  
  }

  // 切换自动刷新状态
  toggleAutoRefresh() {
    const newState = !this.settingsService.autoRefreshEnabled();
    this.settingsService.setAutoRefreshEnabled(newState);
    
    if (newState) {
      this.startAutoRefresh();
    } else {
      this.stopAutoRefresh();
    }
  }

  /**
   * File → Close Folder：关闭 dataList，并清掉所有与之关联的运行时状态。
   * 只有存在未保存的 tab 时确认；返回 false 表示用户取消了关闭。
   */
  async closeFolder(): Promise<boolean> {
    if (this.dataList().length === 0 && this.getOpenedDataList().length === 0) {
      return true;
    }
    if (!this.confirmDiscardUnsavedChanges()) {
      return false;
    }
    // 关闭文件监听与本地服务连接，并断开挂在旧项目上的终端
    this.localServerService.disconnect();
    this.disconnectTerminal.emit();
    this.nodeDef = null;
    this.isLocalProject.set(false);
    const rootPath = this.getContentRootPath();
    this.currentProjectPath = null;
    this.setOpenedDataList([], rootPath);
    this.dataList.set([]);
    await this.storeApi();
    await this.deleteOpenedListFile(rootPath);
    this.dataListChangeOutput.emit(this.dataList());
    // 与 Agent 侧对齐：内容区已关闭项目，切回 agent-first 时不应再自动加载它
    try {
      await this.acpService.saveSelectedProject(null);
    } catch (err) {
      console.warn('[Content] Failed to clear selected project:', err);
    }
    return true;
  }

  // 删除节点及其所有后代节点在IndexedDB中的handle
  private async deleteHandlesForNodeAndDescendants(node: any) {
    // 如果节点有folderHandleKey，删除它
    if (node.folderHandleKey) {
      try {
        await this.coreService.idbDelete(node.folderHandleKey);
      } catch (error) {
        console.warn(`Could not delete handle for key: ${node.folderHandleKey}`, error);
      }
    }
    
    // 递归删除子节点的handles
    if (node.children) {
      for (const child of node.children) {
        await this.deleteHandlesForNodeAndDescendants(child);
      }
    }
  }

  // 停止节点及其所有后代节点的文件监听
  private stopFileWatchForNodeAndDescendants(node: any) {
    if (node.nodeType === 'file') {
      const filePath = getNodeAbsolutePath(this.dataList(), node);
      this.localServerService.stopFileWatch(filePath);
    }
    if (node.children) {
      for (const child of node.children) {
        this.stopFileWatchForNodeAndDescendants(child);
      }
    }
  }


  leftOffset = input(0) // leftOffset is used to calculate the left percentage for resizing the side panel

  override whenMouseMove(evt: any) {
    if (this.active) {
      evt.preventDefault();
      if (this._dragDirection === 'vertical') {
        super.whenMouseMove(evt);
      } else {
        this.leftPct = (evt.clientX - this.leftSideAreaWidth - this.leftOffset()) / (window.innerWidth - this.leftSideAreaWidth);
      }
    }
  }
}
