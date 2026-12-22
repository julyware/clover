import { HttpClient } from '@angular/common/http';
import { AfterViewInit, Component, ElementRef, Injector, OnDestroy, OnInit, WritableSignal, afterNextRender, inject, runInInjectionContext, signal, viewChild, ViewChild, computed } from '@angular/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Integer, Sequence, Utf8String } from 'asn1js';
import { ConfigService, CoreService } from './core.service';
import { AstTabComponent } from './shared/ast-tab/ast-tab.component';
import { AstTabGroupComponent } from './shared/ast-tab/ast-tab-group/ast-tab-group.component';
import { ContentComponent } from './main/content/content.component';
import { AstMenuComponent } from './shared/ast-menu/ast-menu.component';
import { AstSubmenuComponent } from './shared/ast-menu/ast-submenu.component';
import { SettingsComponent } from './main/settings/settings.component';
import { UserCenterComponent } from './main/user-center/user-center.component';
import { file, dir } from 'opfs-tools';
import { ThemeService } from './theme.service';
import { ThemeLibraryService } from './theme-library.service';
import { customFileIcons, customFileIconPaths } from './shared/ast-tree/ast-tree.component';
import { computeFileIcons } from './shared/ast-tree/ast-tree.component';
import { addDynamicFileIconSymbol } from '../svg-sprite.const';
import { LocalServerService } from './shared/local-server/local-server.service';
import { NotificationComponent } from './shared/notification/notification.component';
import { TitlebarComponent } from './shared/titlebar/titlebar.component';
import { TerminalComponent } from './shared/terminal/terminal.component'; // Import the terminal component
import { AcpService } from './shared/acp/acp.service';
import { BUILT_IN_SKILLS } from './shared/skill-manager/built-in-skills';
import { buildThemePrompt, randomThemePromptSeed, THEME_SKILL_NAME } from './shared/skill-manager/built-in/theme-prompt-seeds';
import { NotificationService } from './shared/notification/notification.service';
import { McpManagerComponent } from './shared/mcp-manager/mcp-manager.component';
import { SkillManagerComponent } from './shared/skill-manager/skill-manager.component';
import { RagManagerComponent } from './shared/rag/rag-manager.component';
import { RagService } from './shared/rag/rag.service';
import { RagMetricsService } from './shared/rag/rag-metrics.service';
import { AstDraggableComponent } from './shared/ast-draggable/ast-draggable.component';
import { AstModalComponent } from './shared/ast-modal/ast-modal.component';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { AgentComponent } from './main/agent-ui/agent';
import { KeepAliveDirective } from './shared/keep-alive.directive';
import { DockMode, LayoutService } from './main/layout.service';
import { OverviewComponent } from './main/overview/overview.component';
import { APP_BUILD_CHANNEL, APP_BUILD_COMMIT, APP_VERSION } from '../app-version';
import { TranslatePipe } from './shared/i18n/translate.pipe';
import { openExternalUrl } from './shared/utils/external-link.util';
import { TranslationService } from './shared/i18n/translation.service';
import { CLOVER_URLS } from './shared/clover-urls';
import { describePlatform, selectInstallerAsset, type ReleaseAsset } from './shared/about-info';
import { copyText } from './shared/clipboard.util';
import { ContextMenuComponent } from './shared/context-menu/context-menu.component';
import { ContextMenuService } from './shared/context-menu/context-menu.service';

/** Dock 布局项标识，与模板中 #dockIcon 的 @case 分支一一对应 */
type DockItemId = DockMode;

/**
 * 每种布局特有的参数集，切换布局时 applyDockMode 据此还原现场。
 * expanded 是该布局自己的展开态：
 * - agent-first：中间内容面板是否展开（入口在 Agent 面板右上角）
 * - content-first：Agent 面板是否展开（入口在 Content 组件右上角）
 */
interface DockLayoutParams {
  left: number;
  previousLeftPct: number;
  expanded: boolean;
  /**
   * 该布局下 div[ast-agent] 的宽度(px)，每个布局各持一份、互不覆盖。
   * 两种布局的分栏语义相反，宽度算法也不同（见 refreshAgentPanelWidth）：
   * - agent-first：Agent 面板在左，占 leftPct 比例；
   * - content-first：Agent 面板在右，占 1 - leftPct 比例。
   * 这是运行时派生状态（窗口尺寸 × leftPct × 布局），不写入快照，每次都会重算。
   * 
   * 不参与JSON序列化和反序列化
   */
  agentPanelWidthPx: WritableSignal<number>; 
}

interface DockItem {
  id: DockItemId;
  title: string;
  activate: () => void;
  params: DockLayoutParams;
}

@Component({
    selector: 'app-root',
    templateUrl: './app.component.html',
    styleUrls: ['./app.component.css'],
    standalone: true,
    imports: [UserCenterComponent, SettingsComponent, AstMenuComponent, AstSubmenuComponent, AstTabGroupComponent,
      AstTabComponent, ContentComponent, OverviewComponent, NotificationComponent, TerminalComponent, DatePipe, NgTemplateOutlet,
        AgentComponent, KeepAliveDirective, McpManagerComponent, SkillManagerComponent, RagManagerComponent, AstModalComponent,
        TranslatePipe, ContextMenuComponent, TitlebarComponent], // Add TerminalComponent to imports
})
export class AppComponent extends AstDraggableComponent implements OnInit, AfterViewInit, OnDestroy {
  protected coreService = inject(CoreService);
  /** 桌面外壳下接管全局右键菜单（屏蔽原生菜单 + 提供自定义菜单项）。 */
  private readonly contextMenu = inject(ContextMenuService);
  protected themeService = inject(ThemeService);
  private themeLibrary = inject(ThemeLibraryService);
  protected notificationService = inject(NotificationService);
  protected acpService = inject(AcpService);
  protected ragService = inject(RagService);
  protected ragMetrics = inject(RagMetricsService);

  /** Sidebar tooltip: a one-line retrieval health summary (empty until first search). */
  protected ragButtonTitle = computed(() => {
    this.translations.locale();
    const summary = this.ragMetrics.summary();
    if (summary.completedCount === 0) return this.translations.translate('app.menu.knowledgeBase');
    const hitRate = summary.hitRate === null ? '—' : `${Math.round(summary.hitRate * 100)}%`;
    return this.translations.translate('app.rag.knowledgeBaseSummary', {
      hitRate,
      count: summary.completedCount,
    });
  });
  protected layoutService = inject(LayoutService);
  contentComp = viewChild(ContentComponent);
  agentComp = viewChild(AgentComponent);
  upBtnlist = viewChild<ElementRef<HTMLElement>>('upBtnlist');
  http = inject(HttpClient);
  injector = inject(Injector);
  private readonly localServer = inject(LocalServerService);
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;

  private hostEl = inject(ElementRef<HTMLElement>);
  private resizeObserver?: ResizeObserver;
  private desktopAuthRefreshTimer?: number;
  private authRefreshOnFocus?: () => void;

  /** 当前 dock 布局的参数集（dockItems 是静态表，这里只随 dockMode 变化） */
  private readonly activeDockItem = computed(
    () => this.dockItems.find(i => i.id === this.layoutService.dockMode()));

  /** 当前布局下 div[ast-agent] 的宽度(px)：从该布局自己的参数集投影出来，不另存状态 */
  protected readonly agentPanelWidthPx = computed(
    () => this.activeDockItem()?.params.agentPanelWidthPx() ?? 0);

  /** 按当前 dock 布局重算 Agent 面板宽度，并写回该布局自己的参数集 */
  private refreshAgentPanelWidth(): void {
    const baseWidth = this.hostEl.nativeElement.clientWidth;
    const raw = getComputedStyle(this.hostEl.nativeElement)
      .getPropertyValue('--left-side-area-width').trim();
    const leftArea = parseFloat(raw) || this.leftSideAreaWidth;

    let width: number;
    if (!this.astContentPanelOpen()) {
      // 内容面板收起时 Agent 面板占满整宽，与 dock 布局无关
      width = baseWidth - leftArea;
    } else {
      // 15 = 分隔条与边框的预留，与模板中 middle panel 的 100% - 15px 同源
      const usable = baseWidth - leftArea - 15;
      // 两种布局下面板的左右顺序相反，leftPct 的语义也随之相反：
      // agent-first 下 Agent 在左，宽度就是 leftPct 那份；
      // content-first 下 Agent 在右，占的是内容区剩下的 1 - leftPct
      width = this.layoutService.dockMode() === 'agent-first'
        ? this.leftPct * usable
        : (1 - this.leftPct) * usable;
    }

    // 各布局独立记账：切换布局时不会用另一种布局算出的宽度覆盖掉这一份
    this.activeDockItem()?.params.agentPanelWidthPx.set(width);
  }
  
  title = 'clover';
  readonly version = APP_VERSION;
  /** 是否存在原生窗口装饰（原生标题栏）。默认 true，避免加载时闪烁。 */
  protected readonly hasNativeTitleBar = signal<boolean>(true);
  /** 是否运行在 Tauri 桌面壳内（启动时用与标题栏相同的探测方式解析一次）。 */
  private readonly isDesktopShell = signal<boolean>(false);
  cloverAppTabId: any;
  textArr: Array<String> = []

  lastSelectedDisplayViewId: number = 1;
  currentDisplayViewId: number = 1;
  previousViewId: number = 1;
  astContentPanelOpen = computed(() => this.layoutService.astContentPanelOpen());
  agentPanelOpen = this.layoutService.agentPanelOpen;
  overviewOpen = this.layoutService.overviewOpen;
  /**
   * 只有 content-first 的 overview 会弹出（浮窗形式，盖在应用之上，不影响 agent/content 面板）；
   * agent-first 的 overview 走 content 组件内的 Overview|Workspace 分段控件，由 content 组件自己渲染。
   */
  protected readonly agentOverlayOverviewOpen = computed(() =>
    this.layoutService.dockMode() === 'content-first' && this.layoutService.overviewOpen());
  /**
   * 左栏侧边栏开关的状态：两种布局下紧邻左栏的面板不同 ——
   * agent-first 是 Agent 面板内的会话侧边栏，content-first 是 Content 面板内的文件树侧栏。
   */
  protected readonly leftSidebarCollapsed = computed(() =>
    this.layoutService.dockMode() === 'agent-first'
      ? this.layoutService.sidebarCollapsed()
      : this.contentComp()?.sideOpen() === false);
  dockMode = this.layoutService.dockMode;
  /** Whether the Skills Manager dialog is open. */
  showSkillsManager = signal<boolean>(false);
  /** Whether the MCP Manager dialog is open. */
  showMcpManager = signal<boolean>(false);
  /** Whether the RAG knowledge base dialog is open. */
  showRagManager = signal<boolean>(false);
  /** Whether the About dialog is open. */
  showAbout = signal<boolean>(false);
  /** Commit this bundle was built from, shown as "Build #<commit>". */
  protected readonly buildCommit = APP_BUILD_COMMIT;
  /** Release channel baked in at build time ("release", "nightly", ...). */
  protected readonly buildChannel = APP_BUILD_CHANNEL;
  /** User agent of the current runtime; empty during SSR. */
  private readonly userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  /** OS + architecture of the machine the UI runs on, e.g. "Windows x86_64". */
  protected readonly platformLabel = describePlatform(this.userAgent);
  /** Tauri version reported by the desktop shell; empty in a plain browser. */
  private readonly tauriVersion = signal<string>('');
  /** Runtime line of the About dialog: "Tauri 2.13.0" on desktop, "Web" in a browser. */
  protected readonly runtimeLabel = computed(() => {
    const tauri = this.tauriVersion();
    if (tauri) return `Tauri ${tauri}`;
    return this.isDesktopShell() ? 'Tauri' : 'Web';
  });
  /** Desktop state directory, mirroring `clover_server::paths::clover_dir()`. */
  protected readonly configPathLabel = '~/.clover';
  /** Year for the About copyright line. */
  protected readonly copyrightYear = new Date().getFullYear();
  /** True briefly after the version info was copied, so the footer can confirm it. */
  protected readonly aboutInfoCopied = signal<boolean>(false);
  private aboutCopyTimer?: number;

  /** GitHub 仓库：About 与检查更新共用同一个数据源，避免版本号写死。 */
  private static readonly RELEASES_LATEST_URL =
    'https://api.github.com/repos/julyware/clover/releases/latest';
  private static readonly RELEASES_PAGE_URL =
    'https://github.com/julyware/clover/releases/latest';
  /** 反馈入口：GitHub 新建 issue 页面。 */
  private static readonly FEEDBACK_URL =
    'https://github.com/julyware/clover/issues/new';
  /** Home menu link: signed-in users go to /profile, guests to /official-site. */
  protected readonly homeUrl = computed(() =>
    this.coreService.isAuthenticated() ? CLOVER_URLS.profile : CLOVER_URLS.officialSite,
  );

  /** 检查更新状态：idle / checking / upToDate / available / error。 */
  updateCheckState = signal<'idle' | 'checking' | 'upToDate' | 'available' | 'error'>('idle');
  /** 最新版本号（已从 tag_name 中剥离前缀），仅在 available 时有值。 */
  latestVersion = signal<string>('');
  /** 当前平台对应的安装包资源；未匹配到时为空，下载时回退到 Releases 页面。 */
  latestInstaller = signal<ReleaseAsset | null>(null);

  /**
   * dock 布局项，模板按钮直接按 dockMode 渲染图标并触发 toggleDockMode()。
   * 每个布局持有独立的分栏几何与展开态，互不干扰。
   */
  protected readonly dockItems: DockItem[] = [
    {
      id: 'agent-first', title: 'Agent First, Content Right', activate: () => this.applyDockMode('agent-first'),
      params: { left: this.getDefaultLeftPct(), previousLeftPct: this.getDefaultLeftPct(), expanded: false, agentPanelWidthPx: signal(0) },
    },
    {
      id: 'content-first', title: 'Content First, Agent Right', activate: () => this.applyDockMode('content-first'),
      params: { left: this.getDefaultLeftPct(), previousLeftPct: this.getDefaultLeftPct(), expanded: false, agentPanelWidthPx: signal(0) },
    },
  ];
  terminalPanelShow = false;
  themeIconPath = signal<string | null>(null);
  private readonly THEME_ICON_KEY = 'vscode-theme-icon';
  private readonly FILE_ICONS_KEY = 'vscode-file-icons';
  private readonly ACP_DOCK_LAYOUTS_KEY = 'clover_acp_dock_layouts';
  /** Last theme style seed picked for the Generate Theme prompt (variety). */
  private lastThemeSeedLabel?: string;

  keepTerminalInstance = {
    value: false,
    topPct: 0.75,
  }

  /**
   * This property indicates the type of detail panel to show in the indicator panel. It can be one of the following values:
   */
  indicatorDetailType: number | 'none' = 'none'; // 1 - notification, 2 - saving, 3 - progress, 'none' - close the detail panel

  blurSwitch = true;
  isOpen = false;
  menuInitiator: DOMRect | undefined;

  isMenuOpen = false;
  menuAnchor: DOMRect | undefined;

  @ViewChild('fileSubmenu') fileSubmenuRef!: AstSubmenuComponent;
  @ViewChild('viewSubmenu') viewSubmenuRef!: AstSubmenuComponent;

  dataList: Array<any> = [];

  openedList: Array<any> = [
    {
      id: 'editor',
      title: 'Editor',
      isClosable: false,
    }
  ];

  /**
   * 终端Tab管理专用列表
   */
  terminalOpenedList: Array<any> = [];

  constructor(injector: Injector,) {
    super();
    let me = this;
    afterNextRender(() => {
      void this.translations.initialize().catch(error => {
        console.error('Failed to initialize translations:', error);
      });
    });
    // 首次渲染完成后再显示应用外壳：index.html 用 .clover-booting 遮住服务端首屏，
    // 避免刷新时先闪出默认布局（agent-first）再切到保存的布局（如 content-first）。
    //
    // 还要等「上次打开的会话」决议完成再揭幕：ACP 面板在决议前只能先按“加载中”
    // 渲染聊天面板，决议若是“没有会话”再翻成欢迎页，输入区会上下跳 399px。
    // 这段时间页面本来就是隐藏的，晚 ~150ms 揭幕即可把这次翻转吃掉；
    // 上限 800ms，后端慢的时候不能一直白屏。
    afterNextRender(() => {
      if (typeof document === 'undefined') return;
      const root = document.documentElement;
      let revealed = false;
      const reveal = () => {
        if (revealed) return;
        revealed = true;
        root.classList.remove('clover-booting');
      };
      const cap = setTimeout(reveal, 800);

      const waitForSelection = () => {
        if (revealed) return;
        if (!this.acpService.selectionResolved()) {
          requestAnimationFrame(waitForSelection);
          return;
        }
        // 多等一帧：信号落地后 Angular 还要跑一次变更检测才把面板换好。
        requestAnimationFrame(() => {
          clearTimeout(cap);
          reveal();
        });
      };
      requestAnimationFrame(waitForSelection);
    });
    afterNextRender(() => {
      if (chrome && chrome.tabs) {
        chrome.tabs.getCurrent((val: any) => {
          console.log("current tab id is:" + val.id);
          this.cloverAppTabId = val.id;
          chrome.storage.local.get(ConfigService.cloverAppTabIdList, (result: any) => {
            const cloverAppTabIdList = result[ConfigService.cloverAppTabIdList];
            if (!cloverAppTabIdList) {
              chrome.storage.local.set({ [ConfigService.cloverAppTabIdList]: [val.id] }, function () {
                // let us know it worked
                console.log("V3 Test: initialized test click counter to 0");
              });
            } else {
              if (cloverAppTabIdList.length >= 0 && !cloverAppTabIdList.includes(val.id)) {
                cloverAppTabIdList.push(val.id);
                chrome.storage.local.set({ [ConfigService.cloverAppTabIdList]: cloverAppTabIdList }, function () {
                  // let us know it worked
                  console.log("V3 Test: initialized test click counter to 0");
                });
              }
            }
          });
        });
      }
      window.onbeforeunload = function () {
        if (me.coreService.privacyErrorSettingWindow) {
          me.coreService.privacyErrorSettingWindow.close();
        }
      }
      // me.fileVist()
    });
  }

  ngOnInit(): void {
    let judeType = this.coreService instanceof CoreService;
    console.log("--++++++----")

    // 桌面外壳（Tauri）下屏蔽 WebView 原生右键菜单，改用项目自己的全局菜单。
    // 浏览器里服务内部会跳过，保留网页版原生的「复制链接 / 检查元素」等能力。
    if (typeof window !== 'undefined') {
      this.contextMenu.install();
    }

    this.authRefreshOnFocus = () => {
      if (document.visibilityState === 'visible') {
        void this.refreshAuthState();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', this.authRefreshOnFocus);
      document.addEventListener('visibilitychange', this.authRefreshOnFocus);
      if (this.isDesktopShell()) {
        this.desktopAuthRefreshTimer = window.setInterval(() => {
          void this.refreshAuthState();
        }, 5 * 60 * 1000);
      }
    }
    void this.refreshAuthState();

    // in extension scene
    if (typeof chrome !== 'undefined' && chrome.storage) {
      function updateWindowRect() {
        // 兼容写法：优先使用 screenX/Y， fallback 到 screenLeft/Top
        const x = window.screenX || window.screenLeft;
        const y = window.screenY || window.screenTop;

        const width = window.outerWidth;
        const height = window.outerHeight;

        chrome.storage.local.set({ windowRect: { x: x, y: y, width: width, height: height } }, function () {
          // let us know it worked
          console.log("V3 Test: updated windowRect to storage: ", x, y, width, height);
        });
      }

      // 初始加载时获取一次
      updateWindowRect();

      // 监听窗口移动事件 (注意：并非所有浏览器都高频触发此事件，且拖动过程中可能不连续更新)
      // window.addEventListener('move', updateWindowRect); //move事件不生效， 注释掉
    }

    if (typeof document !== 'undefined') {
      // 初始化主题
      if (this.themeService.getCurrentTheme() === 'dark') {
        document.body.classList.add('vscode-dark-theme');
      } else {
        document.body.classList.remove('vscode-dark-theme');
      }
      // 从 localStorage 恢复主题图标
      const saved = this.loadThemeIcon();
      if (saved) {
        this.themeIconPath.set(saved);
      }
      // 从 localStorage 恢复文件图标
      this.loadSavedFileIcons();
      // 从 dock 布局快照恢复各 dockItem 参数集（无快照时保持默认值）。
      // 放到首帧渲染之后：LayoutService 也在 afterNextRender 里读 clover_ui_state，
      // 这里必须晚于它，否则刚刚恢复的模式会被随后的状态水合覆盖回默认值。
      afterNextRender(() => this.restoreDockLayouts(), { injector: this.injector });
    }

    // 判断是否存在原生窗口装饰（原生标题栏），决定是否显示自定义标题栏
    // 仅在浏览器环境下执行；Tauri 无边框窗口（decorations: false）时 isDecorated() 返回 false
    if (typeof window !== 'undefined') {
      // 探测与标题栏共用一次：纯浏览器下没有 Tauri 运行时，这个标记保持 false
      this.isDesktopShell.set(
        Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__),
      );
      void (async () => {
        try {
          const decorated = await getCurrentWindow().isDecorated();
          this.hasNativeTitleBar.set(decorated);
          // 无原生标题栏时标记 body，标题栏组件通过 :host-context 显示
          document.body.classList.toggle('tauri-frameless', !decorated);
        } catch {
          // Tauri API 不可用（普通浏览器运行）或调用失败，默认认为有原生标题栏
          this.hasNativeTitleBar.set(true);
          document.body.classList.remove('tauri-frameless');
        }
      })();
    }
  }


  async fileVist() {
    if(navigator == undefined || navigator.storage === undefined || await navigator.storage.getDirectory === undefined) {
      console.log("OPFS is not supported in this browser.");
      return;
    }
    const opfsRoot = await navigator.storage.getDirectory();
    // 创建层级结构的文件和文件夹
    const fileHandle = await opfsRoot.getFileHandle("my first file", {
      create: true,
    });
    const directoryHandle = await opfsRoot.getDirectoryHandle("my first folder", {
      create: true,
    });
    const nestedFileHandle = await directoryHandle.getFileHandle(
      "my first nested file",
      { create: true },
    );
    const nestedDirectoryHandle = await directoryHandle.getDirectoryHandle(
      "my first nested folder",
      { create: true },
    );

    // 通过文件名和文件夹名访问已有的文件和文件夹
    const existingFileHandle = await opfsRoot.getFileHandle("my first file");
    const existingDirectoryHandle = await opfsRoot.getDirectoryHandle("my first folder");


    directoryHandle.removeEntry("my first nested file");

    console.log("-----------")
  }

  ngAfterViewInit(): void {
    if (typeof window !== 'undefined' && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.refreshAgentPanelWidth());
      this.resizeObserver.observe(this.hostEl.nativeElement);
      this.refreshAgentPanelWidth();
    }

    const rt = this.addTexts()
    var sequence = new Sequence({name: "block1"});

    var str1 = new Utf8String();
    str1.setValue("5");

    var str2 = new Utf8String();
    str1.setValue("a");

    sequence.valueBlock.value.push(str1);
    sequence.valueBlock.value.push(str2);

    var sequence_buffer = sequence.toBER(false); // Encode current sequence to BER (in ArrayBuffer)
    var current_size = sequence_buffer.byteLength;
    var sequence_veiw = new Uint8Array(sequence_buffer);

    var integer_data = new ArrayBuffer(8);
    var integer_view = new Uint8Array(integer_data);
    integer_view[0] = 0x01;
    integer_view[1] = 0x01;
    integer_view[2] = 0x01;
    integer_view[3] = 0x01;
    integer_view[4] = 0x01;
    integer_view[5] = 0x01;
    integer_view[6] = 0x01;
    integer_view[7] = 0x01;

    let stry = new Utf8String()
    stry.setValue("136");

    let num = new Integer({value: 75889});
    let vi = new Uint8Array(num.toBER());

    // 将已保存的文件图标应用到当前树数据
    if (Object.keys(customFileIcons).length > 0) {
      runInInjectionContext(this.injector, () => {
        afterNextRender(() => {
          const content = this.contentComp();
          if (content) {
            const data = content.dataList();
            if (data && data.length > 0) {
              computeFileIcons(data);
              content.dataList.set([...data]);
            }
          }
        });
      });
    }
  }

  ngOnDestroy(): void {
    this.clearAboutCopyTimer();
    if (this.desktopAuthRefreshTimer !== undefined) {
      window.clearInterval(this.desktopAuthRefreshTimer);
      this.desktopAuthRefreshTimer = undefined;
    }
    if (typeof window !== 'undefined' && this.authRefreshOnFocus) {
      window.removeEventListener('focus', this.authRefreshOnFocus);
      document.removeEventListener('visibilitychange', this.authRefreshOnFocus);
      this.authRefreshOnFocus = undefined;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = undefined;
    }
  }

  private saveThemeIcon(): void {
    if (typeof window !== 'undefined') {
      const path = this.themeIconPath();
      if (path) {
        localStorage.setItem(this.THEME_ICON_KEY, path);
      } else {
        localStorage.removeItem(this.THEME_ICON_KEY);
      }
    }
  }

  private loadThemeIcon(): string | null {
    if (typeof window !== 'undefined') {
      return localStorage.getItem(this.THEME_ICON_KEY);
    }
    return null;
  }

  private saveFileIcons(): void {
    if (typeof window !== 'undefined') {
      if (Object.keys(customFileIconPaths).length > 0) {
        localStorage.setItem(this.FILE_ICONS_KEY, JSON.stringify(customFileIconPaths));
      }
    }
  }

  private loadSavedFileIcons(): void {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(this.FILE_ICONS_KEY);
      if (!saved) return;
      try {
        const paths = JSON.parse(saved);
        if (typeof paths !== 'object' || paths === null) return;
        for (const [ext, svgPath] of Object.entries(paths)) {
          if (typeof svgPath !== 'string' || !svgPath) continue;
          const symbolId = addDynamicFileIconSymbol(ext, svgPath);
          customFileIcons[ext] = symbolId;
          customFileIconPaths[ext] = svgPath;
        }
      } catch { /* ignore */ }
    }
  }

  // 恢复默认主题
  toggleTheme() {
    this.themeService.clearThemeVariables();
    this.themeService.setTheme('default');
    document.body.classList.remove('vscode-dark-theme');
    this.themeIconPath.set(null);
    this.saveThemeIcon();
    // 清除自定义文件图标
    for (const key of Object.keys(customFileIcons)) {
      delete customFileIcons[key];
    }
    for (const key of Object.keys(customFileIconPaths)) {
      delete customFileIconPaths[key];
    }
    if (typeof window !== 'undefined') {
      localStorage.removeItem(this.FILE_ICONS_KEY);
    }
  }

  onA2uiThemeApply(data: Record<string, any>) {
    try {
      this.applyToUI(data);
    } catch (err: any) {
      console.error('应用A2UI主题失败', err);
    }
  }

  private applyToUI(parsed: any) {
    const result = this.parseUnifiedThemeContent(parsed);

    if (!result) {
      throw new Error('未能从响应中解析出主题变量');
    }

    const { cssVars: rawVars, googleFonts } = result;
    const cssVars = this.themeService.mapThemeKeysToCss(rawVars);

    if (!cssVars || Object.keys(cssVars).length === 0) {
      throw new Error('未能从响应中解析出主题变量');
    }

    this.themeService.setTheme('custom');
    this.themeService.setThemeVariables(cssVars);

    // Keep the theme library's active highlight in sync when a generated
    // theme is applied from chat and it happens to be a saved library entry.
    if (typeof parsed?.title === 'string' && parsed.title.trim()) {
      this.themeLibrary.setActiveByTitle(parsed.title.trim());
    }

    // Load Google Fonts if needed
    if (googleFonts.length > 0) {
      this.themeService.loadGoogleFonts(googleFonts);
    }

    if (Object.keys(customFileIcons).length > 0) {
      const content = this.contentComp();
      if (content) {
        const data = content.dataList();
        computeFileIcons(data);
        content.dataList.set([...data]);
      }
    }
    return cssVars;
  }

  private parseUnifiedThemeContent(parsed: any): { cssVars: Record<string, string>; googleFonts: string[] } | null {
    // Process file icons
    const icons = parsed.fileIcons;
    if (Array.isArray(icons)) {
      for (const entry of icons) {
        if (!entry.extension || !entry.svgPath) continue;
        const ext = String(entry.extension).toLowerCase().replace(/^\./, '');
        const symbolId = addDynamicFileIconSymbol(ext, entry.svgPath);
        customFileIcons[ext] = symbolId;
        customFileIconPaths[ext] = entry.svgPath;
      }
      if (Object.keys(customFileIcons).length > 0) {
        this.saveFileIcons();
      }
    }

    // Process theme icon
    if (parsed.themeIcon && typeof parsed.themeIcon === 'string') {
      this.themeIconPath.set(parsed.themeIcon);
      this.saveThemeIcon();
    }

    // Process colors / typography / radius / shadow / motion / gradients
    const cssVars = this.themeService.parseThemeCssVars(parsed);
    if (Object.keys(cssVars).length === 0) return null;

    // Process googleFonts
    const googleFonts: string[] = [];
    if (Array.isArray(parsed.googleFonts)) {
      for (const name of parsed.googleFonts) {
        if (typeof name === 'string' && name.trim()) {
          googleFonts.push(name.trim());
        }
      }
    }

    return { cssVars, googleFonts };
  }

  onCloseTab(evt: any) {
    let currentIndex = 0;
    let currentActived = evt.isActivated;
    for (let index = 0; index < this.openedList.length; index++) {
      if (this.openedList[index].id == evt.id) {
        currentIndex = index;
        this.openedList[currentIndex]["isActive"] = false;
        this.openedList.splice(index, 1);
        break;
      }
    }
    if(currentActived) { //关闭的tab是激活状态，则需要激活其他tab
      if (evt.isFirst) {
        if (this.openedList.length >= 1) {
          this.openedList[0]["isActive"] = true;
          this.activeMainPanel(this.openedList[0]);
        }
      } else if (evt.isLast) {
        if (this.openedList.length >= 1) {
          this.openedList[this.openedList.length - 1]["isActive"] = true;
          this.activeMainPanel(this.openedList[this.openedList.length - 1]);
        }
      } else {
        this.openedList[currentIndex]["isActive"] = true;//close的不是第一个也不是最后一个，则激活后一个， 即中间的某一个
        this.activeMainPanel(this.openedList[currentIndex]);
      }
    }
  }

  onClickTab(evt: any) {
    for (let index = 0; index < this.openedList.length; index++) {
      if (this.openedList[index].id == evt.id) {
        this.openedList[index]["isActive"] = true
      } else {
        this.openedList[index]["isActive"] = false
      }
    }

    this.activeMainPanel(evt);
  }

  /**
   * 激活主面板对应的侧边栏tab
   * @param evt 
   */
  private activeMainPanel(evt: any) {
    const id = evt.id;
    switch (id) {
      case 'editor':
        this.currentDisplayViewId = 1;
        this.lastSelectedDisplayViewId = this.currentDisplayViewId;
        break;
      case 'settings':
        this.currentDisplayViewId = 5;
        this.lastSelectedDisplayViewId = this.currentDisplayViewId;
        break;
      case 'profile':
        this.currentDisplayViewId = 6;
        this.lastSelectedDisplayViewId = this.currentDisplayViewId;
        break;
    }
  }

  onExplorerClickTab(evt: any) {

  }

  async addTexts() {
    // this.textArr.push("abcdd")
    // this.textArr.push("abcddf")
    // this.textArr.push("abcdde")
    await 1;
  }

  toggleDisplayViewId(currentDisplayViewId: number) {
    if (currentDisplayViewId == this.lastSelectedDisplayViewId) {
    } else {
      if(currentDisplayViewId != 4) {
        if (currentDisplayViewId === 5 || currentDisplayViewId === 6) {
          this.previousViewId = this.currentDisplayViewId;
        }
        this.currentDisplayViewId = currentDisplayViewId;
        this.lastSelectedDisplayViewId = currentDisplayViewId;
      }

      switch (currentDisplayViewId) {
        case 1:
          break;
        case 2:
          break;
        case 3:
          break;
        case 4:
          const contentComp = this.contentComp();
          if(contentComp) {
            contentComp.openTab({
              id: 'api-community',
              type: 'api-community',
              label: 'Community'
            });
            contentComp.storeOpenedList();
          }
          break;
        case 5:
          const settingBar: any = {
            id: 'settings',
            title: 'Settings'
          };
          this.openTab(settingBar);
          break;
        case 6:
          const profileBar: any = {
            id: 'profile',
            title: 'Profile'
          };
          this.openTab(profileBar);
          break;
      }
    }
    if(currentDisplayViewId == 5 || currentDisplayViewId == 6) {
      this.closeMenu();
    }
  }

  onGoBack(viewId: number) {
    this.currentDisplayViewId = viewId;
    this.lastSelectedDisplayViewId = viewId;
  }

  /** Settings → Appearance → custom theme: return to the assistant and load the
   *  Theme-generator skill into the chat input, prefilled with a complete,
   *  randomly seeded style prompt the user can send as-is or edit. */
  onGenerateCustomTheme() {
    const skill = BUILT_IN_SKILLS.find(s => s.name === THEME_SKILL_NAME);
    if (skill) {
      if (!this.agentPanelOpen()) {
        this.layoutService.setAgentPanelOpen(true);
        this.onAgentLayoutChanged();
      }
      const seed = randomThemePromptSeed(this.lastThemeSeedLabel);
      this.lastThemeSeedLabel = seed.label;
      this.acpService.pendingSlashCommand.set(`/${THEME_SKILL_NAME} ${buildThemePrompt(seed)}`);
    }
    this.onGoBack(this.previousViewId);
    // Return the sidebar to a fresh task (same as clicking "New Task"), so the
    // injected slash command starts a new session instead of the previous one.
    Promise.resolve(this.agentComp()?.createNewTask()).then(() => {
      // createNewTask() is async and clears messages, which can swap the chat
      // input instance; re-apply the command so the final instance ends up
      // filled *and* focused. Skipped once the user edited or sent the text.
      const cmd = this.acpService.pendingSlashCommand();
      if (!cmd) return;
      // Already typing somewhere → don't yank focus/caret back.
      if (document.activeElement instanceof HTMLTextAreaElement) return;
      this.acpService.pendingSlashCommand.set(null);
      this.acpService.pendingSlashCommand.set(cmd);
    });
  }

  /**
   * Agent 面板右上角 editorToggle：只切换中间内容面板的展开/收起，不改变 dock 图标。
   * 展开态写入 agent-first 自己的参数集。
   */
  toggleAstContentPanel() {
    const next = !this.layoutService.astContentPanelOpen();
    this.layoutService.setAstContentPanelOpen(next);
    // 必须重算 agent 面板宽度：ResizeObserver 只监听 host 宽度，开关中间面板不会触发它。
    // 内容面板关闭时 agent 面板占满整宽，若不重算，重新展开的中间面板会被顶出可视区（看起来"没展开"）
    this.refreshAgentPanelWidth();
    this.onAgentLayoutChanged();
  }

  /**
   * Content 组件右上角 toggle：只切换 Agent 面板的展开/收起，不改变 dock 图标。
   * 展开态写入 content-first 自己的参数集。
   */
  toggleAgentPanel() {
    const next = !this.layoutService.agentPanelOpen();
    this.layoutService.setAgentPanelOpen(next);
    // Content-first 下 overview 的入口在 Agent 面板右上角，Agent 收起则 overview 必须不可达
    if (!next) {
      this.layoutService.setOverviewOpen(false);
    }
    // 同 toggleAstContentPanel：host 宽度不变，ResizeObserver 不会因开关面板而触发
    this.refreshAgentPanelWidth();
    this.onAgentLayoutChanged();
  }

  /**
   * 左栏侧边栏开关：折叠/展开紧邻左栏的面板。
   * agent-first 折叠 Agent 面板内的会话侧边栏；content-first 折叠 Content 面板内的文件树侧栏。
   */
  toggleLeftSidebar(): void {
    if (this.layoutService.dockMode() === 'agent-first') {
      this.layoutService.toggleSidebar();
      return;
    }
    this.contentComp()?.shrinkExplorer();
  }

  /** Activity-bar Explorer entry: show the file tree in the content sidebar. */
  openContentExplorer(): void {
    this.contentComp()?.openExplorerView();
  }

  /** Activity-bar and menu Search entry: show the search view. */
  openContentSearch(): void {
    this.contentComp()?.openSearchView();
  }

  /** Agent 面板右上角 overview 图标：翻转 overview 面板 */
  onOverviewToggle(): void {
    this.layoutService.toggleOverview();
    this.saveDockLayouts();
  }

  closeOverview(): void {
    this.layoutService.setOverviewOpen(false);
    this.saveDockLayouts();
  }

  /** dock 按钮单击：在 agent-first 与 content-first 之间切换 */
  toggleDockMode(): void {
    const current = this.layoutService.dockMode();
    // 切换前先把当前布局的实时几何与展开态存回它自己的参数集
    this.captureExpandedState();
    this.syncDockLayoutParams();
    const next: DockMode = current === 'agent-first' ? 'content-first' : 'agent-first';
    // 切换前把两侧的项目真源对齐，避免切换后 Agent 与内容区指向不同目录。
    // 必须放在 applyDockMode 之前：反向切换时内容面板会被收起，detach 后
    // contentComp() 就取不到了；正向切换的同步则由内部 afterNextRender 延后执行。
    this.syncProjectsOnDockModeChange(current, next);
    // overviewOpen 是全局开关：agent-first 由 content 分段控件消费，content-first 由 agent 面板浮层消费，
    // 切模式时状态可沿用，无需强制关闭
    this.applyDockMode(next);

    // content-first 的 tab 栏只渲染 openedList：从 agent-first 切过来时，原先激活的可能是
    // Overview/Workspace 面板 tab，openedList 里没有激活项会导致内容区空白，兜底激活第一个 tab。
    // 内容面板由 *appKeepAlive 懒创建，等这一轮渲染完成、viewChild 解析后再取实例。
    if (next === 'content-first') {
      afterNextRender(() => {
        if (this.layoutService.dockMode() !== 'content-first') return;
        this.contentComp()?.activateFirstTabIfNoneActive();
      }, { injector: this.injector });
    }
  }

  /**
   * dock 模式切换时对齐两侧的项目与内容区。
   *
   * 两个方向的真源不同，处理时机也不同：
   *
   * - agent-first → content-first：内容区跟随 Agent。复用 ContentComponent 联动
   *   effect 的同一套判断（有选中项则加载该项目，无则清空），但改为显式执行一次，
   *   不再依赖内容区内部的 effect —— agent-first 下内容面板默认收起，那个 effect
   *   是 view effect，视图被 `*appKeepAlive` detach 后不会执行，选中项变了内容区也
   *   不会跟着变。内容面板由 `*appKeepAlive` 懒创建，切到 content-first 时才展开，
   *   所以要等这一轮渲染完成、viewChild 解析后才能拿到实例，用 afterNextRender 等。
   *
   * - content-first → agent-first：Agent 跟随内容区（把内容树的根目录回写为
   *   selectedProjectPath）。这里内容区是「源」，不能反向清内容；且必须在
   *   applyDockMode 之前同步读取 —— 切到 agent-first 时内容面板可能被收起，
   *   detach 之后 contentComp() 就取不到了。
   */
  private syncProjectsOnDockModeChange(current: DockMode, next: DockMode): void {
    // agent-first → content-first：内容区跟随 Agent。Agent 是「源」，内容区是「从」。
    if (current === 'agent-first' && next === 'content-first') {
      afterNextRender(() => {
        if (this.layoutService.dockMode() !== 'content-first') return;
        const contentComp = this.contentComp();
        if (!contentComp) return;
        // 在回调里读，而不是在切换前读：删除可能就发生在这次切换的前后，
        // 回调里读到的才是执行时刻的事实（删除最后一个项目后即为 null）。
        const path = this.acpService.selectedProjectPath();
        if (path) {
          void contentComp
            .syncContentToProject(path)
            .catch(err => console.warn('[Layout] Failed to sync content to agent project:', err));
        } else {
          // 无选中项：清空内容区（含 OPFS 残留），避免下次启动恢复出已删除项目的树
          contentComp.clearContentForDeletedProject();
        }
      }, { injector: this.injector });
      return;
    }

    // content-first → agent-first：Agent 跟随内容区。内容区是「源」，不能反向清内容。
    // 内容区没有文件夹根目录（doc 驱动 / 仅打开单文件 / 空态）时保持 Agent 现状
    const contentComp = this.contentComp();
    if (!contentComp) return;
    const rootPath = contentComp.getContentRootPath();
    if (rootPath && rootPath !== this.acpService.selectedProjectPath()) {
      void this.acpService
        .saveSelectedProject(rootPath)
        .catch(err => console.warn('[Layout] Failed to sync agent project to content root:', err));
    }
  }

  /** 把当前展开态写回当前布局的参数集（agent-first 记内容面板，content-first 记 Agent 面板） */
  private captureExpandedState(): void {
    const item = this.dockItems.find(i => i.id === this.layoutService.dockMode());
    if (!item) return;
    item.params.expanded = this.layoutService.dockMode() === 'agent-first'
      ? this.layoutService.astContentPanelOpen()
      : this.layoutService.agentPanelOpen();
  }

  /** 统一切换入口：切到指定 dock 模式，并从其参数集还原分栏几何与展开态 */
  private applyDockMode(id: DockMode): void {
    const p = this.dockItems.find(i => i.id === id)?.params;
    if (!p) return;
    this.layoutService.setDockMode(id);
    if (id === 'agent-first') {
      // agent-first 下 Agent 面板常驻（可收放的只有内容面板），必须丢弃从 content-first
      // 带过来的 agentPanelOpen=false，否则切过去时 Agent 面板整体不显示（宽度算出来也是 0）
      this.layoutService.setAgentPanelOpen(true);
      this.layoutService.setAstContentPanelOpen(p.expanded);
    } else {
      this.layoutService.setAgentPanelOpen(p.expanded);
      // content-first 下内容面板常开：它的收放入口在 Agent 面板里，而那里只剩 overview 图标，
      // 若沿用 agent-first 的收起态会导致内容面板及其 toggle 一起消失、无法再打开
      this.layoutService.setAstContentPanelOpen(true);
      if (!p.expanded) {
        this.layoutService.setOverviewOpen(false);
      }
    }
    this.previousLeftPct = p.previousLeftPct;
    this.leftPct = p.left;
    this.onAgentLayoutChanged();
    this.refreshAgentPanelWidth();
  }

  /** 子组件直接通过 service 改变面板状态后（如 createNewTask），把实时状态同步进 dock 快照并持久化 */
  protected onAgentLayoutChanged(): void {
    this.captureExpandedState();
    this.syncDockLayoutParams();
    this.saveDockLayouts();
  }

  // Method to open a new terminal tab
  toggleTerminal(): void {
    if(!this.keepTerminalInstance.value) {
      this.keepTerminalInstance.value = true;
    }
    if(this.terminalPanelShow) {
      this.terminalPanelShow = false;
      this.topPct = 1;
    } else {
      this.showTerminalPanel();
      // 新增：首次打开时自动添加一个终端tab
      if(this.terminalOpenedList.length === 0) {
        this.addTerminalTab();
      }
    }
  }

  /**
   * 空态落地页的“打开终端”：在用户主目录（~）打开终端面板。
   *
   * 此时内容区还没有任何项目，终端无法从项目根目录推导 cwd，因此显式传入
   * `~`，由本地服务端的 PTY 展开为主目录；已经存在主目录终端时只聚焦它。
   */
  openTerminalAtHome(): void {
    const HOME_DIR = '~';
    this.keepTerminalInstance.value = true;
    this.showTerminalPanel();
    const existing = this.terminalOpenedList.find(tab => tab.cwd === HOME_DIR);
    if (existing) {
      this.terminalOpenedList.forEach(tab => tab.isActive = tab === existing);
      return;
    }
    this.addTerminalTab(HOME_DIR);
  }

  /**
   * 空态落地页的“打开聊天框”：从侧边展开 Agent 面板。
   *
   * 面板已展开时保持原状，按钮不做开/关状态切换。
   */
  openAgentChat(): void {
    if (this.layoutService.agentPanelOpen()) return;
    this.toggleAgentPanel();
  }

  /** 展开终端面板并恢复上次的高度；不负责创建 tab。 */
  private showTerminalPanel(): void {
    this.terminalPanelShow = true;
    this.topPct = this.keepTerminalInstance.value ? this.keepTerminalInstance.topPct : 0.75;
  }

  /** 新建一个终端 tab；cwd 为空时跟随当前项目根目录。 */
  private addTerminalTab(cwd?: string): void {
    this.terminalOpenedList.forEach(tab => tab.isActive = false);
    this.terminalOpenedList.push({
      id: 'terminal-' + Date.now() + '-' + Math.floor(Math.random() * 10000),
      title: 'Terminal',
      isClosable: true,
      isActive: true,
      symbol: '>',
      saved: true,
      cwd,
    });
  }

  showUploadProgressDetails(): void {
    this.coreService.showNotification(this.coreService.progressDetails(), 'info');
  }

  private openTab(targetTab: any) {
    let oldTab = false;
    for (const item of this.openedList) {
      delete item["isActive"];
      if (item.id == targetTab.id) {
        item["isActive"] = true;
        oldTab = true;
      }
    }
    if (!oldTab) {
      targetTab["isActive"] = true;
      this.openedList.push(targetTab);
    }
  }

  closeMenu() {
    this.blurSwitch = true;
    this.isOpen = false;
  }

  toggleMenu(evt: MouseEvent) {
    if (this.isMenuOpen) {
      this.isMenuOpen = false;
    } else {
      this.menuAnchor = (evt.currentTarget as HTMLElement).getBoundingClientRect();
      this.isMenuOpen = true;
      void this.refreshAuthState();
    }
  }

  async onMenuAction(action: string) {
    this.isMenuOpen = false;
    this.fileSubmenuRef?.resetState();
    this.viewSubmenuRef?.resetState();
    switch (action) {
      case 'new-file':
        await this.contentComp()?.newFileInContent();
        break;
      case 'open-file':
        await this.contentComp()?.openFileInContent();
        break;
      case 'open-folder':
        await this.contentComp()?.openFolderInContent('readwrite');
        break;
      case 'close-folder': {
        const closed = await this.contentComp()?.closeFolder();
        if (closed !== false && this.acpService.sessionState().isConnected) {
          this.acpService.disconnect();
        }
        break;
      }
      // 'import-api' is intentionally not handled: its menu item is commented out.
      case 'search':
        this.openContentSearch();
        break;
      case 'terminal':
        this.toggleTerminal();
        break;
      case 'settings':
        this.toggleDisplayViewId(5);
        break;
      case 'profile':
        this.toggleDisplayViewId(6);
        break;
      case 'sign-in':
        void this.beginSignIn();
        break;
      case 'sign-out':
        this.handleSignOut();
        break;
      case 'help':
        void openExternalUrl(CLOVER_URLS.help);
        break;
      case 'share-feedback':
        this.openFeedbackPage();
        break;
      case 'about':
        this.openAbout();
        break;
    }
  }

  closeAppMenu() {
    this.isMenuOpen = false;
  }

  onMenuMouseEnter() {
    this.blurSwitch = false;
  }

  onMenuMouseLeave() {
    this.blurSwitch = true;
  }

  clickMoreBtn(evt: any) {
    if (!this.isOpen) {
      this.isOpen = !this.isOpen;
      this.menuInitiator = evt.target.getBoundingClientRect();
    }
  }

  blurMoreBtn(evt: any) {
    let me = this;
    if (me.blurSwitch) {
      me.isOpen = false;
    }
  }

  mouseentermenu(evt: any) {
    this.blurSwitch = false;
  }

  mouseleavemenu(evt: any) {
    this.blurSwitch = true;
  }

  async handleSignOut() {
    this.closeMenu();
    sessionStorage.removeItem('redirect_after_login');
    try {
      // Web 与 Desktop Shell 统一走本地 server 的 BFF logout（清除落盘 token）。
      await fetch(`${this.localServer.getBaseUrl()}/api/auth/logout`, {
        method: 'POST',
        credentials: 'include',
      });
      this.coreService.userData = undefined;
      this.coreService.isAuthenticated.set(false);
    } catch (error) {
      console.error('Logout failed:', error);
      this.coreService.userData = undefined;
      this.coreService.isAuthenticated.set(false);
    }
  }

  // 添加上传任务的方法（供外部调用）
  addUploadTask(fileName: string): string {
    return this.coreService.addUploadTask(fileName);
  }

  // 更新上传任务进度的方法（供外部调用）
  updateUploadProgress(taskId: string, progress: number): void {
    this.coreService.updateUploadProgress(taskId, progress);
  }

  // 标记上传任务为失败
  failUploadTask(taskId: string): void {
    this.coreService.failUploadTask(taskId);
  }

  // 移除上传任务
  removeUploadTask(taskId: string): void {
    this.coreService.removeUploadTask(taskId);
  }

  async cleanUp() {
    await file('/dir/file.txt').remove();
    // 按项目存储的 openedList 文件
    try {
      const children = await dir('/dir').children();
      for (const child of children) {
        if (child.kind === 'file' && child.name.startsWith('openedList_')) {
          await file(`/dir/${child.name}`).remove();
        }
      }
    } catch (err) {
      console.warn('[cleanUp] Failed to clear openedList files:', err);
    }
  }

  onHandleDataListChange(dataList: Array<any>): void {
    this.dataList = dataList;
    if (dataList.length > 0) {
      const docObj = dataList[0];
      setTimeout(() => {
      }, 0);
    }
  }

  /**
   * 关闭终端Tab
   */
  onCloseTerminalTab(evt: any) {
    let currentIndex = 0;
    let currentActived = evt.isActivated;
    for (let index = 0; index < this.terminalOpenedList.length; index++) {
      if (this.terminalOpenedList[index].id == evt.id) {
        currentIndex = index;
        this.terminalOpenedList[currentIndex]["isActive"] = false;
        this.terminalOpenedList.splice(index, 1);
        break;
      }
    }
    if(this.terminalOpenedList.length == 0) {
      this.terminalPanelShow = false;
      this.topPct = 1;
      this.keepTerminalInstance.value = false;
      this.keepTerminalInstance.topPct = 0.75;
    }
    if (currentActived) {
      if (evt.isFirst) {
        if (this.terminalOpenedList.length >= 1) {
          this.terminalOpenedList[0]["isActive"] = true;
        }
      } else if (evt.isLast) {
        if (this.terminalOpenedList.length >= 1) {
          this.terminalOpenedList[this.terminalOpenedList.length - 1]["isActive"] = true;
        }
      } else {
        this.terminalOpenedList[currentIndex]["isActive"] = true;
      }
    }
  }

  /**
   * 激活终端Tab
   */
  onClickTerminalTab(evt: any) {
    for (let index = 0; index < this.terminalOpenedList.length; index++) {
      if (this.terminalOpenedList[index].id == evt.id) {
        this.terminalOpenedList[index]["isActive"] = true;
      } else {
        this.terminalOpenedList[index]["isActive"] = false;
      }
    }
  }

  /**
   * 新建终端Tab
   */
  onAddNewTerminalTab(evt?: any) {
    this.addTerminalTab();
  }

  /**
   * 断开所有终端连接
   */
  disconnectAllTerminals(): void {
    // 关闭终端面板
    this.terminalPanelShow = false;
    this.topPct = 1;
    this.keepTerminalInstance.value = false;
    this.keepTerminalInstance.topPct = 0.75;
    // 清空终端列表
    this.terminalOpenedList = [];
    // 清空dataList，防止重新打开终端时连接到原项目
    this.dataList = [];
  }

  protected override getDefaultLeftPct(): number {
    // getDefaultLeftPct() 在基类构造函数（super()）期间即被调用，
    // 此时实例字段尚未初始化，因此只能返回常量；快照恢复会在 ngOnInit 里覆盖 leftPct。
    return 0.75;
  }

  private previousLeftPct: number = this.getDefaultLeftPct();

  override dragEnd(evt: any) {
    super.dragEnd(evt);
    this.saveDockLayouts();
  }

  /** 拖动 EW 分隔条时，把实时分栏几何同步到当前 dockItem 的参数集 */
  private syncDockLayoutParams(): void {
    const item = this.dockItems.find(i => i.id === this.layoutService.dockMode());
    if (!item) return;
    item.params.left = this.leftPct;
    item.params.previousLeftPct = this.previousLeftPct;
  }

  /**
   * 将各 dock 模式的几何与展开态持久化到单一快照 key。
   *
   * 当前激活的模式不在这里保存：它属于 UI 状态（clover_ui_state 的 view.dockMode），
   * 换 key 只留一处真源，避免两份数据在恢复时互相打架。
   */
  private saveDockLayouts(): void {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(this.ACP_DOCK_LAYOUTS_KEY, JSON.stringify({
      // 只存纯数据：agentPanelWidthPx 是派生值（signal），换窗口尺寸必定重算，不入快照
      modes: this.dockItems.map(({ id, params }) => ({
        id,
        params: { left: params.left, previousLeftPct: params.previousLeftPct, expanded: params.expanded },
      })),
    }));
  }

  /**
   * 从快照恢复每个 dock 模式的参数集，并用当前激活模式对应项还原全局面板状态。
   *
   * 激活模式以 UI 状态（clover_ui_state 的 view.dockMode）为唯一真源，快照只负责几何与展开态。
   */
  private restoreDockLayouts(): void {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(this.ACP_DOCK_LAYOUTS_KEY);
    if (!raw) return;
    try {
      const data = JSON.parse(raw);
      const list: any[] = data?.modes ?? [];

      for (const item of this.dockItems) {
        const stored = list.find((s: any) => s?.id === item.id);
        if (!stored?.params) continue;
        const p = stored.params;
        if (typeof p.left === 'number') {
          item.params.left = p.left;
        }
        if (Number.isFinite(p.previousLeftPct)) {
          item.params.previousLeftPct = p.previousLeftPct;
        }
        if (typeof p.expanded === 'boolean') {
          item.params.expanded = p.expanded;
        }
      }

      const active = this.dockItems.find(i => i.id === this.layoutService.dockMode()) ?? this.dockItems[0];
      this.applyDockMode(active.id);
    } catch {
      // 快照损坏则忽略，保持默认布局与初始参数集
    }
  }

  override whenMouseMove(evt: any) {
    if (this.active) {
      evt.preventDefault();
      if (this._dragDirection === 'vertical') {
        // terminal panel position calculation
        super.whenMouseMove(evt);
        this.keepTerminalInstance.topPct = this.topPct;
      } else {
        // agent panel position calculation
        this.leftPct = this.getHorizontalPct(evt);
        this.syncDockLayoutParams();
        this.refreshAgentPanelWidth();
      }
    }
  }

  private getHorizontalPct(evt: MouseEvent): number {
    const baseWidth = this.hostEl.nativeElement.clientWidth;
    const usable = baseWidth - this.leftSideAreaWidth - 15;
    if (this.dockMode() === 'agent-first') {
      // Agent 在左，分隔条就压在 Agent 面板右边缘，leftPct 直接是它的占比（与 refreshAgentPanelWidth 同向）
      return (evt.clientX - this.leftSideAreaWidth) / usable;
    }
    return 1 - (baseWidth - evt.clientX - 4) / usable;
  }

  /**
   * indicatorDetailType: 
   * 1 - notification
   * 2 - saving
   * 3 - progress
   * none - close the detail panel
   * 
   * @param indicatorDetailType
   */
  toggleIndicatorDetailPanel(indicatorDetailType: number | 'none') {
    this.indicatorDetailType = indicatorDetailType;
  }

  toggleSkillsManager(): void {
    this.showSkillsManager.update(v => !v);
  }

  closeSkillsManager(): void {
    this.showSkillsManager.set(false);
  }

  toggleMcpManager(): void {
    this.showMcpManager.update(v => !v);
  }

  closeMcpManager(): void {
    this.showMcpManager.set(false);
  }

  toggleRagManager(): void {
    this.showRagManager.update(v => !v);
  }

  closeRagManager(): void {
    this.showRagManager.set(false);
  }

  /** 打开 About 对话框，每次打开都重置上一次的检查结果。 */
  openAbout(): void {
    this.updateCheckState.set('idle');
    this.latestVersion.set('');
    void this.resolveTauriVersion();
    this.showAbout.set(true);
  }

  closeAbout(): void {
    this.showAbout.set(false);
    this.aboutInfoCopied.set(false);
    this.clearAboutCopyTimer();
  }

  /** Read the Tauri runtime version lazily: only the desktop shell can report it. */
  private async resolveTauriVersion(): Promise<void> {
    if (!this.isDesktopShell() || this.tauriVersion()) return;
    try {
      const { getTauriVersion } = await import('@tauri-apps/api/app');
      this.tauriVersion.set(await getTauriVersion());
    } catch (error) {
      console.error('Failed to read the Tauri version:', error);
    }
  }

  /** Copy the build/platform block so it can be pasted into a bug report. */
  protected copyAboutInfo(): void {
    const lines = [
      `Clover ${this.version}`,
      `Build #${this.buildCommit || 'unknown'} (${this.buildChannel})`,
      `Platform: ${this.platformLabel}`,
      `Runtime: ${this.runtimeLabel()}`,
      `Configuration: ${this.configPathLabel}`,
    ];

    void copyText(lines.join('\n')).then(copied => {
      if (!copied) return;
      this.aboutInfoCopied.set(true);
      this.clearAboutCopyTimer();
      this.aboutCopyTimer = window.setTimeout(() => {
        this.aboutInfoCopied.set(false);
        this.aboutCopyTimer = undefined;
      }, 1600);
    });
  }

  private clearAboutCopyTimer(): void {
    if (this.aboutCopyTimer === undefined) return;
    window.clearTimeout(this.aboutCopyTimer);
    this.aboutCopyTimer = undefined;
  }

  /** Open the documentation site outside the app. */
  protected openDocumentation(): void {
    void openExternalUrl(CLOVER_URLS.help);
  }

  /**
   * Open the home page outside the app.
   *
   * The desktop webview ignores `target="_blank"`, so the default anchor
   * navigation does nothing there. Route through openExternalUrl in both
   * shells: the opener plugin hands off to the system browser on desktop,
   * window.open opens a tab in a plain browser.
   */
  protected onOpenHome(event: MouseEvent): void {
    event.preventDefault();
    this.isMenuOpen = false;
    void openExternalUrl(this.homeUrl());
  }

  /** Open the GitHub new-issue page so users can share feedback. */
  openFeedbackPage(): void {
    void openExternalUrl(AppComponent.FEEDBACK_URL);
  }

  /** 在浏览器中打开 GitHub Releases 页面以下载新版本。 */
  openReleasesPage(): void {
    void openExternalUrl(AppComponent.RELEASES_PAGE_URL);
  }

  /** 打开当前平台对应的安装包下载；未匹配到资源时退回 Releases 页面。 */
  openDownload(): void {
    const asset = this.latestInstaller();
    void openExternalUrl(asset ? asset.browser_download_url : AppComponent.RELEASES_PAGE_URL);
  }

  private async refreshAuthState(): Promise<void> {
    if (typeof window === 'undefined') return;

    try {
      const user = await this.fetchWebProfile();
      this.coreService.userData = user ?? undefined;
      this.coreService.isAuthenticated.set(!!user);
    } catch (error) {
      this.coreService.userData = undefined;
      this.coreService.isAuthenticated.set(false);
      console.error('Failed to refresh authentication state:', error);
    }
  }

  private async fetchWebProfile(): Promise<CoreService['userData']> {
    // 有本地 server 就走它的 /api/auth/profile（服务端代理，不受 SameSite 限制）；
    // 纯静态部署则落到同源 Pages 反代。两种情况下都是相对同源请求。
    const response = await fetch(`${this.localServer.getBaseUrl()}/api/auth/profile`, {
      credentials: 'include',
      cache: 'no-store',
    });
    if (!response.ok) return undefined;
    return response.json();
  }

  /** 统一的 Sign in 入口：Web 与 Desktop Shell 都把请求交给本地 server（如已连接）。 */
  private async beginSignIn(): Promise<void> {
    this.closeMenu();
    const platform = this.isDesktopShell() ? 'Desktop Shell' : 'Web';
    // Web 与 Desktop Shell 统一走本地 server 的 auth BFF：
    // - Web 下 getBaseUrl() 是同源（ng serve 时即 localhost:4200）；
    // - 桌面壳下 getBaseUrl() 是 Tauri 本地 server（server_info 报的地址）。
    // 两者都由各自的 server 挂载 /api/auth/login/* 与 profile 代理。
    // 仅当 BFF 不可用（纯静态部署）才降级为直接打开官网 URL。
    const base = this.localServer.getBaseUrl();
    // 优先走本地 server 的 auth BFF：Web 下 getBaseUrl() 是同源（ng serve 时
    // 即 localhost:4200，auth 路由挂在其 middleware 上），无需在 Settings
    // 里显式配置 serverUrl。仅当 BFF 不可用（纯静态部署）才降级为直接打开
    // 官网 URL，登录后由 profile 探测刷新状态。
    try {
      const response = await fetch(`${base}/api/auth/login/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform, version: this.version }),
      });
      if (response.ok) {
        const data = await response.json() as { state: string; url: string };
        await openExternalUrl(data.url);
        void this.pollLoginStatus(data.state);
        return;
      }
    } catch (error) {
      console.error('Local server login start failed; falling back to direct URL:', error);
    }

    // 纯静态部署（无本地 server）：直接打开官网，登录后由 profile 探测刷新状态。
    const state = crypto.randomUUID();
    const url = new URL(CLOVER_URLS.signIn);
    url.searchParams.set('platform', platform);
    url.searchParams.set('state', state);
    url.searchParams.set('version', this.version);
    await openExternalUrl(url.href);
  }

  private async pollLoginStatus(state: string): Promise<void> {
    const base = this.localServer.getBaseUrl();
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise(resolve => window.setTimeout(resolve, 2000));
      try {
        const response = await fetch(`${base}/api/auth/login/status?state=${encodeURIComponent(state)}`);
        // 404 = 交易已被消费或不存在（BFF 在 approved 后会删除 pending），
        // 继续轮询没有任何意义，直接停止。
        if (response.status === 404) return;
        if (!response.ok) continue;
        const data = await response.json() as { status: string; user?: CoreService['userData'] };
        if (data.status === 'approved' && data.user) {
          this.coreService.userData = data.user;
          this.coreService.isAuthenticated.set(true);
          this.coreService.showNotification('Signed in to Clover', 'success');
          return;
        }
        if (data.status === 'denied' || data.status === 'expired') {
          this.coreService.showNotification('Desktop sign-in failed', 'warning');
          return;
        }
      } catch {
        // 网络抖动时继续轮询
      }
    }
  }

  /**
   * 检查新版本：请求 GitHub Releases latest，与当前 APP_VERSION 比较。
   * 版本号写死在官网是历史问题，这里统一以 Releases API 为准。
   */
  async checkForUpdate(): Promise<void> {
    if (this.updateCheckState() === 'checking') return;
    this.updateCheckState.set('checking');
    this.latestVersion.set('');
    this.latestInstaller.set(null);
    try {
      const response = await fetch(AppComponent.RELEASES_LATEST_URL, {
        headers: { Accept: 'application/vnd.github+json' }
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { tag_name?: string; assets?: ReleaseAsset[] };
      const latest = this.extractVersion(data.tag_name ?? '');
      if (!latest) throw new Error('invalid tag_name');

      this.latestVersion.set(latest);
      this.latestInstaller.set(selectInstallerAsset(data.assets ?? [], this.userAgent) ?? null);
      this.updateCheckState.set(
        this.isNewerVersion(latest, this.version) ? 'available' : 'upToDate'
      );
    } catch (error) {
      console.error('checkForUpdate failed:', error);
      this.updateCheckState.set('error');
    }
  }

  /** 从 tag（如 clover-desktop-v3.0.0）中提取 x.y.z 版本号。 */
  private extractVersion(tag: string): string {
    return tag.match(/\d+\.\d+\.\d+/)?.[0] ?? '';
  }

  /** 逐段比较版本号：latest 严格大于 current 时才返回 true。 */
  private isNewerVersion(latest: string, current: string): boolean {
    const a = latest.split('.').map(Number);
    const b = this.extractVersion(current).split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      const av = a[i] ?? 0;
      const bv = b[i] ?? 0;
      if (av > bv) return true;
      if (av < bv) return false;
    }
    return false;
  }
}
