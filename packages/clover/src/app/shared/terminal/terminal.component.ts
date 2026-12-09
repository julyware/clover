import { Component, OnInit, OnDestroy, ViewChild, ElementRef, AfterViewInit, input, effect, inject } from '@angular/core';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { AttachAddon } from '@xterm/addon-attach';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { CoreService } from '../../core.service';
import { LocalServerService } from '../local-server/local-server.service';
import { SettingsService } from '../../main/settings/settings.service';

@Component({
  selector: 'app-terminal',
  templateUrl: './terminal.component.html',
  styleUrls: ['./terminal.component.css'],
  standalone: true // Make this component standalone for easier use
})
export class TerminalComponent implements OnInit, OnDestroy, AfterViewInit {
  @ViewChild('terminal', { static: true }) terminalElement!: ElementRef;

  private coreService = inject(CoreService);
  private localServerService = inject(LocalServerService);
  /** Terminal typography is owned by Settings → Appearance. */
  private settingsService = inject(SettingsService);
  theme = input<string>('light'); // 'dark' or 'light'
  dataList = input<Array<any>>([]);
  /** 显式指定的工作目录（空态落地页用 '~' 打开主目录终端）；为空时跟随项目根目录。 */
  cwd = input<string>('');

  private terminal!: Terminal;
  private fitAddon!: FitAddon;
  private webLinksAddon!: WebLinksAddon;
  private attachAddon!: AttachAddon;
  private clipboard!: ClipboardAddon;
  private commandBuffer: string = '';
  private websocket: WebSocket | null = null;
  private pid: string | null = null;
  private isConnected: boolean = false;

  private resizeObserver?: ResizeObserver;

  previousTheme: string = 'light';
  userName: string = 'Anonymous';
  customCwd: string = "/mnt/storage/";
  containerName: string = "";
  isLocalProject: boolean = false;
  private hasConnected = false;

  constructor() {
    effect(() => {
      if (this.theme() !== this.previousTheme) {
        this.applyTheme();
        this.previousTheme = this.theme();
      }
    });
    
    effect(() => {
      const dataList = this.dataList();
      const explicitCwd = this.cwd();
      // 有项目（或显式 cwd）且终端已初始化但未连接时，连接终端
      if ((dataList.length > 0 || !!explicitCwd) && this.terminal && !this.hasConnected) {
        this.userName = this.coreService.userData?.username || "Anonymous";
        this.detectLocalProject(dataList);
        this.applyExplicitCwd();
        this.connectTerminal();
        this.hasConnected = true;
      }
    });

    // Settings → Appearance 拥有终端字体族与字号：改动后实时应用到 xterm 并重新排版。
    effect(() => {
      const fontFamily = this.settingsService.terminalFontFamily();
      const fontSize = this.settingsService.terminalFontSize();
      if (!this.terminal) return;
      this.terminal.options.fontFamily = fontFamily;
      this.terminal.options.fontSize = fontSize;
      this.refitTerminal();
    });
  }

  /** 重新计算终端行列数；字体变化或布局变化后调用。 */
  private refitTerminal(): void {
    if (!this.fitAddon || !this.terminal?.element) return;
    try {
      this.fitAddon.fit();
    } catch {
      // 终端尚未排版（例如所在标签页不可见），下一次 resize 时会自动修正。
    }
  }

  ngOnInit(): void {
    const dataList = this.dataList()
    if (dataList.length > 0) {
      this.userName = this.coreService.userData?.username || "Anonymous";
      this.detectLocalProject(dataList);
    }
  }

  ngAfterViewInit(): void {
    const dataList = this.dataList();
    this.initializeTerminal();
    
    // 设置ResizeObserver，确保终端能够自适应滚动
    this.resizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) {
        this.refitTerminal();
      }
    });

    const terminal = this.terminalElement.nativeElement;
    if (terminal) {
      this.resizeObserver.observe(terminal);
    }
    
    if (dataList.length === 0 && !this.cwd()) {
      // 既没有打开的项目、也没有显式工作目录，显示提示信息
      this.terminal.writeln('\x1b[33m[Info] No project opened. Please open a folder or file to use the terminal.\x1b[0m');
      return;
    }

    this.detectLocalProject(dataList);
    this.applyExplicitCwd();
    this.connectTerminal();
    this.hasConnected = true;
  }

  private detectLocalProject(dataList: Array<any>) {
    if (dataList.length === 0) return;
    const docObj = dataList[0];
    this.userName = this.coreService.userData?.username || "Anonymous";
    this.isLocalProject = docObj.isLocal === true;

    if (this.isLocalProject) {
      // Use rootPath for local project CWD
      this.customCwd = docObj.rootPath || docObj.label;
    } else {
      this.customCwd = "/mnt/storage/" + docObj.label;
    }
    this.containerName = 'con-' + this.userName + '-' + docObj.label;
  }

  /**
   * 显式 cwd 优先于项目推导：一律走本地 PTY。
   * 空态落地页没有任何项目，主目录终端只能由调用方显式给出（'~'）。
   */
  private applyExplicitCwd(): void {
    const cwd = this.cwd();
    if (!cwd) return;
    this.isLocalProject = true;
    this.customCwd = cwd;
  }

  private connectTerminal() {
    this.isConnected = true;
    if (this.isLocalProject) {
      this.connectLocalPty();
    } else {
      this.connectWebSocket();
    }
  }

  ngOnDestroy(): void {
    this.disconnect();
  }

  disconnect(): void {
    // 组件销毁时，断开 ResizeObserver 的连接
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = undefined; // 清空引用
    }
    
    // Clean up terminal instance
    if (this.terminal) {
      this.terminal.dispose();
    }
    // Close WebSocket connection
    if (this.websocket) {
      this.websocket.close();
      this.websocket = null;
    }
    this.isConnected = false;
  }

  private initializeTerminal(): void {
    // Create terminal instance with options
    this.terminal = new Terminal({
      fontSize: this.settingsService.terminalFontSize(),
      fontFamily: this.settingsService.terminalFontFamily(),
      cursorBlink: true,
      windowsPty: {
        backend: 'conpty',
        buildNumber: 22621
      },
      // rows: 30,
      // cols: 80,
      theme: this.getTheme(),
      allowTransparency: true,
      // Disable the alternative scroll event handler which creates the xterm-helpers div
      altClickMovesCursor: true
    });

    // Load addons
    this.fitAddon = new FitAddon();
    this.webLinksAddon = new WebLinksAddon();
    this.clipboard = new ClipboardAddon();
    
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.loadAddon(this.webLinksAddon);
    this.terminal.loadAddon(this.clipboard);
    // Open the terminal in the DOM
    this.terminal.open(this.terminalElement.nativeElement);

    // Handle terminal resize events
    this.terminal.onResize((size) => {
      if (this.isLocalProject) {
        // 本地Agent：通过WS发送resize消息
        if (this.websocket && this.websocket.readyState === WebSocket.OPEN) {
          this.websocket.send(JSON.stringify({
            type: 'resize',
            cols: size.cols,
            rows: size.rows
          }));
        }
      } else {
        // 远程服务器：使用HTTP API
        if (!this.pid) return;
        const cols = size.cols;
        const rows = size.rows;
        const pixelWidth = Math.round(this.terminal!.dimensions?.css?.canvas?.width ?? 0);
        const pixelHeight = Math.round(this.terminal!.dimensions?.css?.canvas?.height ?? 0);
        const url = '/terminals/' + this.pid + '/size?cols=' + cols + '&rows=' + rows + '&pixelWidth=' + pixelWidth + '&pixelHeight=' + pixelHeight + '&name=' + this.containerName;
        fetch(url, { method: 'POST' });
      }
    });
  }

  private async connectWebSocket(): Promise<void> {
    try {
      const pixelWidth = Math.round(this.terminal!.dimensions?.css?.canvas?.width ?? 0);
      const pixelHeight = Math.round(this.terminal!.dimensions?.css?.canvas?.height ?? 0);
      const base = this.localServerService.getBaseUrl();
      const res = await fetch(`${base}/terminals?cols=${this.terminal!.cols}&rows=${this.terminal!.rows}&name=${this.containerName}&pixelWidth=${pixelWidth}&pixelHeight=${pixelHeight}&cwd=${encodeURIComponent(this.customCwd)}`, { method: 'POST' });
      const processId = await res.text();
      this.pid = processId;

      const url = new URL(base);
      const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${url.host}/terminals/${this.pid}` + '?name=' + this.containerName;

      this.websocket = new WebSocket(wsUrl);

      this.websocket.onopen = (event) => {
        this.isConnected = true;
        console.log('WebSocket connected');
        this.attachAddon = new AttachAddon(this.websocket!);
        this.terminal.loadAddon(this.attachAddon);
      };
    } catch (err) {
      console.error('[Terminal] Failed to connect to remote terminal:', err);
      this.terminal.writeln('\r\n\x1b[33m[Warning] Remote terminal not available in development mode.\x1b[0m');
    }
  }

  // Connect to local PTY via SSR WebSocket
  private async connectLocalPty(): Promise<void> {
    try {
      const wsUrl = await this.localServerService.getTerminalWsUrl();

      this.websocket = new WebSocket(wsUrl);

      this.websocket.onopen = () => {
        console.log('[Terminal] WebSocket opened');
        this.websocket!.send(JSON.stringify({
          type: 'pty',
          cols: this.terminal.cols,
          rows: this.terminal.rows,
          cwd: this.customCwd
        }));

        this.attachAddon = new AttachAddon(this.websocket!);
        this.terminal.loadAddon(this.attachAddon);
        this.isConnected = true;
        console.log('[Terminal] Connected to local server PTY');
      };

      this.websocket.onerror = (err) => {
        console.error('[Terminal] Local server PTY error:', err);
      };

      this.websocket.onclose = () => {
        this.isConnected = false;
      };
    } catch (err) {
      console.error('[Terminal] Failed to connect to local server PTY:', err);
      this.terminal.writeln('\r\n\x1b[31m[Error] Failed to connect to the local server. Check Server URL in Settings.\x1b[0m');
    }
  }

  private applyTheme(): void {
    if (this.terminal) {
      this.terminal.options.theme = this.getTheme();
    }
  }

  private getTheme(): any {
    // 获取根元素
    const root = document.documentElement;
    const computedStyle = getComputedStyle(root);
    // 获取 CSS 变量值
    const background = computedStyle.getPropertyValue('--vscode-background')?.trim() || '#0000';
    const foreground = computedStyle.getPropertyValue('--vscode-foreground')?.trim() || '#616161';
    const cursor = computedStyle.getPropertyValue('--vscode-foreground')?.trim() || '#616161';
    const selectionBackground = computedStyle.getPropertyValue('--vscode-accent-color')?.trim() || '#cce0ff';

    const getVar = (name: string, fallback: string) =>
      computedStyle.getPropertyValue(`--${name}`)?.trim() || fallback;

    return {
      background: background,
      foreground: foreground,
      cursor: cursor,
      selectionBackground: selectionBackground,
      // ANSI 颜色 - 引用 CSS 变量以适配主题
      black: getVar('terminal-ansi-black', '#000000'),
      red: getVar('terminal-ansi-red', '#cd3131'),
      green: getVar('terminal-ansi-green', '#00bc00'),
      yellow: getVar('terminal-ansi-yellow', '#949800'),
      blue: getVar('terminal-ansi-blue', '#0451a5'),
      magenta: getVar('terminal-ansi-magenta', '#bc05bc'),
      cyan: getVar('terminal-ansi-cyan', '#0598bc'),
      white: getVar('terminal-ansi-white', '#555555'),
      brightBlack: getVar('terminal-ansi-bright-black', '#666666'),
      brightRed: getVar('terminal-ansi-bright-red', '#cd3131'),
      brightGreen: getVar('terminal-ansi-bright-green', '#14ce14'),
      brightYellow: getVar('terminal-ansi-bright-yellow', '#b5ba00'),
      brightBlue: getVar('terminal-ansi-bright-blue', '#0451a5'),
      brightMagenta: getVar('terminal-ansi-bright-magenta', '#bc05bc'),
      brightCyan: getVar('terminal-ansi-bright-cyan', '#0598bc'),
      brightWhite: getVar('terminal-ansi-bright-white', '#a5a5a5'),
    }
  }
}