import { Injectable, inject, signal } from '@angular/core';
import type { SearchOptions, SearchResultPayload } from './search.types';
import { MY_CONFIG } from '../../tokens';
import type { MyConfig } from '../../my-config.service';

const PROBE_TIMEOUT_MS = 1500;

/**
 * Probe budget for a server the user typed in (ms).
 *
 * A local server answers instantly, but a remote one is several network hops
 * away and may need a cold DNS lookup plus a TLS handshake — the 1.5s default
 * is not enough for those.
 */
export const REMOTE_PROBE_TIMEOUT_MS = 8000;

/** localStorage key holding the local server address. */
const SERVER_URL_KEY = 'assistant_serverUrl';

/** localStorage key holding the recently used server addresses. */
const SERVER_HISTORY_KEY = 'assistant_serverUrlHistory';

export interface LocalFileRequest {
  type: 'file-request';
  action: string;
  path: string;
  content?: string;
  newName?: string;
  requestId?: string;
}

export interface LocalFileResponse {
  type: 'file-service';
  success: boolean;
  requestId?: string;
  data?: any;
  message?: string;
}

@Injectable({ providedIn: 'root' })
export class LocalServerService {
  /** The configured server address (Settings → Server URL). Persisted. */
  public serverUrl = '';
  /**
   * API origin reported by the desktop shell (`server_info` command).
   * Empty in the browser / SSR build, where `window.location.origin` applies.
   */
  private hostBaseUrl = '';
  private cachedToken: string | null = null;
  private tokenExpiry: number = 0;
  /** Base URL the cached token was issued for; another base needs its own token. */
  private tokenBaseUrl = '';

  private fileWatchWs: WebSocket | null = null;
  private fileWatchCallbacks = new Map<string, (eventType: string) => void>();

  /**
   * Increments every time the target server changes.
   *
   * Consumers that hold a connection to the server (the content panel's
   * file-watch socket, the agent-status SSE stream) watch this to
   * re-establish their connection against the new server — the old socket
   * points at the previous address and is useless afterwards.
   */
  readonly serverEpoch = signal(0);

  /**
   * Recently connected server addresses, most recent first.
   *
   * Persisted so the remote-server dialog can offer the addresses the user
   * already worked with instead of making them type them again.
   */
  readonly serverUrlHistory = signal<string[]>([]);

  /** Server URL supplied by the embedder via `Clover(..., serverUrl)`; wins over localStorage. */
  private readonly configuredServerUrl = (inject(MY_CONFIG, { optional: true }) as MyConfig | null)?.serverUrl?.trim() || '';

  constructor() {
    // Read serverUrl from localStorage (UI Settings) - only in browser
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(SERVER_URL_KEY);
      if (stored) {
        this.serverUrl = stored;
      }
      this.serverUrlHistory.set(this.readHistory());
    }
    if (this.configuredServerUrl) {
      this.serverUrl = this.configuredServerUrl;
    }
  }

  /** Reads the persisted address history, ignoring malformed entries. */
  private readHistory(): string[] {
    if (typeof localStorage === 'undefined') return [];
    try {
      const raw = localStorage.getItem(SERVER_HISTORY_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((v): v is string => typeof v === 'string' && !!v.trim());
    } catch {
      // Corrupt entry: start over rather than break the dialog.
      return [];
    }
  }

  /** Writes the address history back to localStorage. */
  private writeHistory(list: string[]): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(SERVER_HISTORY_KEY, JSON.stringify(list));
    } catch {
      // Storage full or unavailable: the history is a convenience, not critical.
    }
  }

  /**
   * Records an address the user connected to.
   *
   * The most recent address moves to the front, so reconnecting to a known
   * server just promotes it instead of listing it twice.
   */
  addToHistory(url: string): void {
    const trimmed = url.trim();
    if (!trimmed) return;
    const next = [trimmed, ...this.serverUrlHistory().filter(u => u !== trimmed)];
    this.serverUrlHistory.set(next);
    this.writeHistory(next);
  }

  /** Removes a single address from the history. */
  removeFromHistory(url: string): void {
    const next = this.serverUrlHistory().filter(u => u !== url);
    this.serverUrlHistory.set(next);
    this.writeHistory(next);
  }

  /** Get base URL for API requests (same-origin, the Tauri host server, or serverUrl) */
  public getBaseUrl(): string {
    return this.serverUrl || this.hostBaseUrl || window.location.origin;
  }

  /**
   * Resolve the API origin when running inside the desktop shell.
   *
   * The Tauri webview loads the bundled assets from `tauri://localhost`, so
   * relative `/api` calls would hit the asset protocol. The Rust server binds
   * a local port at startup and reports it through the `server_info` command.
   * A user-configured remote `serverUrl` still wins over this value.
   */
  async initFromHost(): Promise<void> {
    if (typeof window === 'undefined' || !(window as any).__TAURI_INTERNALS__) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const info = await invoke<{ baseUrl: string; port: number }>('server_info');
      const trimmed = info?.baseUrl?.trim();
      if (trimmed) this.hostBaseUrl = trimmed;
    } catch (error) {
      console.error('Failed to resolve the host server address:', error);
    }
  }

  /** Update serverUrl at runtime and persist it (Settings → Server URL) */
  setServerUrl(url: string) {
    const trimmed = url.trim();
    const changed = trimmed !== this.serverUrl;
    this.serverUrl = trimmed;
    if (typeof localStorage !== 'undefined') {
      if (trimmed) {
        localStorage.setItem(SERVER_URL_KEY, trimmed);
      } else {
        localStorage.removeItem(SERVER_URL_KEY);
      }
    }
    // Signal the switch so server-bound connections can be re-established.
    if (changed) {
      this.serverEpoch.update(n => n + 1);
    }
  }

  async getToken(): Promise<string> {
    const base = this.getBaseUrl();
    // A token is only valid for the server that issued it: drop the cached
    // one when the base URL changed.
    if (this.cachedToken && this.tokenBaseUrl !== base) {
      this.cachedToken = null;
      this.tokenExpiry = 0;
    }
    if (this.cachedToken && Date.now() < this.tokenExpiry) {
      return this.cachedToken;
    }

    const res = await fetch(`${base}/api/local/auth/token`);
    if (!res.ok) throw new Error(`Token request failed: ${res.status}`);
    const data = await res.json();
    this.cachedToken = data.token;
    this.tokenBaseUrl = base;
    this.tokenExpiry = Date.now() + (data.expiresIn * 1000) - 5000;
    return this.cachedToken!;
  }

  /**
   * Probe a server's health endpoint.
   *
   * @param url       Address to probe; defaults to the currently configured one.
   * @param timeoutMs Probe budget. A remote server needs a longer one than the
   *                  local default (cold DNS + TLS handshake).
   */
  async checkServerAvailable(url?: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<boolean> {
    const target = url || this.getBaseUrl();
    try {
      const res = await fetch(`${target}/api/local/health`, { signal: AbortSignal.timeout(timeoutMs) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Probe and connect to the server (same-origin or serverUrl) */
  async probeAndConnect(): Promise<boolean> {
    return this.checkServerAvailable();
  }

  /** Get WebSocket terminal URL */
  async getTerminalWsUrl(): Promise<string> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const url = new URL(base);
    const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${url.host}/ws/terminal?token=${token}`;
  }

  // --- File operations (HTTP) ---

  async scanDir(path: string, depth: number = 1, ignore: string[] = [], showHidden: boolean = false): Promise<any> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path, depth, ignore, showHidden })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
    return data.data;
  }

  /**
   * List the filesystem roots the server can browse. Windows may expose several
   * drives, so the picker renders all of them as parallel roots.
   */
  async listRoots(): Promise<{ platform: string; separator: string; roots: Array<{ name: string; path: string }> }> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({})
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
    return data.data;
  }

  async listDir(path: string): Promise<any[]> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/listDir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
    return data.data;
  }

  /**
   * Full-text search under a directory.
   *
   * The server walks the tree once, skips ignored / binary / oversized files,
   * and returns matches grouped by file.
   */
  async searchFiles(path: string, search: SearchOptions): Promise<SearchResultPayload> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path, search })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
    return data.data as SearchResultPayload;
  }

  async readFile(path: string): Promise<string> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/readFile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
    return data.data.content;
  }

  async writeFile(path: string, content: string): Promise<void> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/writeFile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path, content })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
  }

  async deleteFile(path: string): Promise<void> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/deleteFile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
  }

  async createFile(path: string): Promise<void> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/createFile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
  }

  async createDir(path: string): Promise<void> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/createDir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
  }

  async rename(oldPath: string, newName: string): Promise<void> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path: oldPath, newName })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
  }

  async stat(path: string): Promise<any> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/stat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
    return data.data;
  }

  async exists(path: string): Promise<boolean> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/exists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
    return data.data.exists;
  }

  async openInFileExplorer(path: string): Promise<void> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const res = await fetch(`${base}/api/local/openInFileExplorer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ path })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message);
  }

  async getFileWatchWsUrl(): Promise<string> {
    const token = await this.getToken();
    const base = this.getBaseUrl();
    const url = new URL(base);
    const protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${url.host}/ws/file-watch?token=${token}`;
  }

  private async connectFileWatch(): Promise<void> {
    if (this.fileWatchWs?.readyState === WebSocket.OPEN) return;

    const wsUrl = await this.getFileWatchWsUrl();
    this.fileWatchWs = new WebSocket(wsUrl);

    this.fileWatchWs.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'file-watch-event') {
        const callback = this.fileWatchCallbacks.get(msg.path);
        callback?.(msg.eventType);
      }
    };

    this.fileWatchWs.onclose = () => {
      this.fileWatchWs = null;
    };

    this.fileWatchWs.onerror = () => {
      this.fileWatchWs = null;
    };

    await new Promise<void>((resolve, reject) => {
      if (!this.fileWatchWs) { reject(new Error('WebSocket not created')); return; }
      this.fileWatchWs.onopen = () => resolve();
      this.fileWatchWs.onerror = () => reject(new Error('WebSocket connection failed'));
    });
  }

  async startFileWatch(path: string, callback: (eventType: string) => void): Promise<void> {
    try {
      await this.connectFileWatch();
      this.fileWatchCallbacks.set(path, callback);
      this.fileWatchWs?.send(JSON.stringify({
        type: 'file-watch-start',
        path
      }));
    } catch (err) {
      console.error('Failed to start file watch:', err);
    }
  }

  async stopFileWatch(path: string): Promise<void> {
    this.fileWatchCallbacks.delete(path);
    if (this.fileWatchWs?.readyState === WebSocket.OPEN) {
      this.fileWatchWs.send(JSON.stringify({
        type: 'file-watch-stop',
        path
      }));
    }
  }

  disconnect() {
    this.cachedToken = null;
    this.tokenExpiry = 0;
    this.tokenBaseUrl = '';
    this.fileWatchWs?.close();
    this.fileWatchWs = null;
    this.fileWatchCallbacks.clear();
  }
}
