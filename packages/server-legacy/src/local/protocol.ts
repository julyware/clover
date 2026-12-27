export type FileAction =
  | 'listDir'
  | 'readFile'
  | 'writeFile'
  | 'deleteFile'
  | 'createFile'
  | 'createDir'
  | 'rename'
  | 'stat'
  | 'exists'
  | 'scan'
  | 'search'
  | 'roots'
  | 'openInFileExplorer';

/** Options for the 'search' file action. */
export interface SearchOptions {
  query: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  include?: string[];
  exclude?: string[];
  maxResults?: number;
  maxFileSize?: number;
}

export interface LocalFileRequest {
  type: 'file-request';
  action: FileAction;
  path: string;
  content?: string;
  newName?: string;
  depth?: number;
  ignore?: string[];
  showHidden?: boolean;
  search?: SearchOptions;
  requestId?: string;
}

export interface LocalFileResponse {
  type: 'file-service';
  success: boolean;
  requestId?: string;
  data?: any;
  message?: string;
}

export interface PtyInitMessage {
  type: 'pty';
  cols: number;
  rows: number;
  cwd?: string;
}

export interface PtyResizeMessage {
  type: 'resize';
  cols: number;
  rows: number;
}

export interface FileServiceInitMessage {
  type: 'file-service';
}

export interface FileWatchStartMessage {
  type: 'file-watch-start';
  path: string;
  requestId?: string;
}

export interface FileWatchStopMessage {
  type: 'file-watch-stop';
  path: string;
}

export interface FileWatchEvent {
  type: 'file-watch-event';
  path: string;
  eventType: 'change' | 'rename';
  requestId?: string;
}

export type LocalMessage = PtyInitMessage | PtyResizeMessage | FileServiceInitMessage | LocalFileRequest | FileWatchStartMessage | FileWatchStopMessage;

export interface TokenResponse {
  token: string;
  expiresIn: number;
}

/** 本地服务端（本地主机）的启动配置。 */
export interface LocalServerConfig {
  port: number;
  host: string;
  allowedOrigins?: string[];
  tokenSecret?: string;
  tokenTTL?: number;
  readonly?: boolean;
}
