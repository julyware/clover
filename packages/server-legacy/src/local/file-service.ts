import { logger } from '../helpers/logger.js';
import {
  readdir,
  readFile,
  writeFile,
  rm,
  stat,
  mkdir,
  rename,
  access
} from 'node:fs/promises';
import { join, basename, resolve, dirname, relative, sep } from 'node:path';
import { statSync, watch, type FSWatcher } from 'node:fs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import type { LocalFileRequest, LocalFileResponse, SearchOptions } from './protocol.js';

const execAsync = promisify(exec);

const DEFAULT_MAX_SEARCH_RESULTS = 2000;
const DEFAULT_MAX_SEARCH_FILE_SIZE = 2 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8192;

/** Directories that are never searched by default (hidden dirs are skipped too). */
const SEARCH_IGNORED_DIRS = new Set([
  'node_modules', 'dist', 'build', 'target', 'out', 'coverage', 'logs', 'log',
  'tmp', 'temp', 'cache', 'bin', 'obj', 'vendor', 'third_party',
  'jspm_packages', 'bower_components', '__pycache__', 'venv',
]);

const BINARY_EXTENSIONS = new Set([
  'exe', 'dll', 'bin', 'dat', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp',
  'ico', 'pdf', 'zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz', 'iso', 'mp3',
  'mp4', 'mov', 'avi', 'mkv', 'wav', 'flac', 'woff', 'woff2', 'ttf', 'otf',
  'eot', 'keystore', 'p12', 'jks', 'jar', 'class', 'so', 'dylib', 'wasm',
  'sqlite', 'db',
]);

interface SearchLine {
  line: number;
  column: number;
  length: number;
  text: string;
  ranges: Array<{ start: number; length: number }>;
}

interface SearchFile {
  path: string;
  relativePath: string;
  matches: SearchLine[];
}

interface SearchWalkState {
  files: SearchFile[];
  matchCount: number;
  scannedFiles: number;
  truncated: boolean;
}

/** How long a single drive probe may take before the drive is considered absent. */
const DRIVE_PROBE_TIMEOUT_MS = 1000;

export interface ScanNode {
  name: string;
  kind: 'directory' | 'file';
  absolutePath: string;
  /** Platform of the machine running this service, e.g. "win32" or "linux". */
  platform?: NodeJS.Platform;
  /** Separator used by `absolutePath` on that platform ("\\" on Windows). */
  separator?: '\\' | '/';
  children?: ScanNode[];
}

/** A mountable filesystem root, e.g. "C:\\" on Windows or "/" on POSIX. */
export interface RootEntry {
  /** Display label, e.g. "C:" or "/". */
  name: string;
  /** Absolute path used to scan the root. */
  path: string;
}

export interface RootsResult {
  platform: NodeJS.Platform;
  separator: '\\' | '/';
  roots: RootEntry[];
}

export class FileService {
  private readonly: boolean;
  private watchers = new Map<string, FSWatcher>();

  constructor(readonly: boolean = false) {
    this.readonly = readonly;
  }

  async handle(request: LocalFileRequest): Promise<LocalFileResponse> {
    try {
      const result = await this.execute(request);
      return { type: 'file-service', success: true, requestId: request.requestId, data: result };
    } catch (err: any) {
      return { type: 'file-service', success: false, requestId: request.requestId, message: err.message };
    }
  }

  private async execute(request: LocalFileRequest): Promise<any> {
    const { action, path: filePath, content, newName } = request;

    if (this.readonly && ['writeFile', 'deleteFile', 'createFile', 'createDir', 'rename'].includes(action)) {
      throw new Error('Server is running in read-only mode');
    }

    switch (action) {
      case 'listDir':
        return this.listDir(filePath);
      case 'readFile':
        return this.readFile(filePath);
      case 'writeFile':
        return this.writeFile(filePath, content || '');
      case 'deleteFile':
        return this.deleteFile(filePath);
      case 'createFile':
        return this.createFile(filePath);
      case 'createDir':
        return this.createDir(filePath);
      case 'rename':
        if (!newName) throw new Error('newName is required for rename');
        return this.rename(filePath, newName);
      case 'stat':
        return this.stat(filePath);
      case 'exists':
        return this.exists(filePath);
      case 'scan':
        return this.scan(filePath, (request as any).depth ?? 1, (request as any).ignore ?? [], (request as any).showHidden ?? false);
      case 'search':
        return this.search(filePath, request.search ?? { query: '' });
      case 'roots':
        return this.roots();
      case 'openInFileExplorer':
        return this.openInFileExplorer(filePath);
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  /**
   * Full-text search under a directory.
   *
   * Shared by the HTTP route and the WebSocket file-service protocol.
   */
  async search(dirPath: string, options: SearchOptions): Promise<{
    files: SearchFile[];
    truncated: boolean;
    scannedFiles: number;
    matchCount: number;
  }> {
    const query = options.query ?? '';
    if (!query.trim()) {
      return { files: [], truncated: false, scannedFiles: 0, matchCount: 0 };
    }

    const resolved = resolve(dirPath);
    const stats = await stat(resolved);
    if (!stats.isDirectory()) {
      throw new Error("ENOTDIR: not a directory, search '" + resolved + "'");
    }

    const regex = buildSearchRegex(options);
    const include = compileGlobs(options.include ?? []);
    const exclude = compileGlobs(options.exclude ?? []);
    const maxResults = Math.max(1, options.maxResults ?? DEFAULT_MAX_SEARCH_RESULTS);
    const maxFileSize = options.maxFileSize ?? DEFAULT_MAX_SEARCH_FILE_SIZE;
    const state: SearchWalkState = {
      files: [],
      matchCount: 0,
      scannedFiles: 0,
      truncated: false,
    };

    await this.walkForSearch(resolved, resolved, regex, include, exclude, maxResults, maxFileSize, state);

    state.files.sort((a, b) => a.relativePath.toLowerCase().localeCompare(b.relativePath.toLowerCase()));
    return {
      files: state.files,
      truncated: state.truncated,
      scannedFiles: state.scannedFiles,
      matchCount: state.matchCount,
    };
  }

  private async walkForSearch(
    root: string,
    dir: string,
    regex: RegExp,
    include: RegExp[],
    exclude: RegExp[],
    maxResults: number,
    maxFileSize: number,
    state: SearchWalkState,
  ): Promise<void> {
    if (state.truncated) return;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (state.truncated) return;

      const name = entry.name;
      if (name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;

      const fullPath = join(dir, name);

      if (entry.isDirectory()) {
        if (!SEARCH_IGNORED_DIRS.has(name)) {
          await this.walkForSearch(root, fullPath, regex, include, exclude, maxResults, maxFileSize, state);
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const relativePath = relative(root, fullPath).split(sep).join('/');
      if (include.length > 0 && !include.some((pattern) => pattern.test(relativePath))) {
        continue;
      }
      if (exclude.some((pattern) => pattern.test(relativePath))) {
        continue;
      }
      if (isBinaryFileName(name)) continue;

      try {
        const fileStat = await stat(fullPath);
        if (!fileStat.isFile() || fileStat.size > maxFileSize) continue;

        const buffer = await readFile(fullPath);
        if (isProbablyBinary(buffer)) continue;

        state.scannedFiles += 1;
        const remaining = maxResults - state.matchCount;
        if (remaining <= 0) {
          state.truncated = true;
          return;
        }

        const result = collectLineMatches(buffer.toString('utf8'), regex, remaining);
        if (result.matches.length > 0) {
          state.matchCount += result.count;
          state.files.push({
            path: fullPath,
            relativePath,
            matches: result.matches,
          });
        }

        if (result.truncated || state.matchCount >= maxResults) {
          state.truncated = true;
        }
      } catch {
        // Unreadable file or a file removed mid-walk: skip it.
      }
    }
  }

  async scan(dirPath: string, depth: number = 1, ignore: string[] = [], showHidden: boolean = false): Promise<ScanNode> {
    const resolved = resolve(dirPath);
    const ignoreSet = new Set(ignore);
    const root = await this.scanRecursive(resolved, depth, 0, ignoreSet, showHidden);
    // Report the server's own platform so clients never have to guess whether
    // paths use "\" or "/" (the browser may run on a different OS).
    root.platform = process.platform;
    root.separator = sep === '\\' ? '\\' : '/';
    // A filesystem root has no basename, so label it with the drive ("C:") on
    // Windows and "/" elsewhere, letting the tree show an identifiable root.
    if (!root.name) {
      const drive = /^[A-Za-z]:/.exec(resolved);
      root.name = drive ? drive[0] : (process.platform === 'win32' ? resolved : '/');
    }
    return root;
  }

  /**
   * List the filesystem roots this machine can browse. Windows may expose
   * several partitions, so the picker needs all of them instead of assuming a
   * single root.
   */
  async roots(): Promise<RootsResult> {
    const roots: RootEntry[] = [];
    if (process.platform === 'win32') {
      // Probe every letter concurrently, and bound each probe: a mapped network
      // drive that is offline can block for seconds and must not delay the list.
      const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));
      const probes = await Promise.all(
        letters.map(async (letter): Promise<RootEntry | null> => {
          const drive = `${letter}:\\`;
          const available = await Promise.race([
            access(drive).then(() => true).catch(() => false),
            new Promise<boolean>(resolve => setTimeout(() => resolve(false), DRIVE_PROBE_TIMEOUT_MS)),
          ]);
          return available ? { name: `${letter}:`, path: drive } : null;
        }),
      );
      roots.push(...probes.filter((root): root is RootEntry => root !== null));
    } else {
      roots.push({ name: '/', path: '/' });
    }
    return { platform: process.platform, separator: sep === '\\' ? '\\' : '/', roots };
  }

  private async scanRecursive(dirPath: string, maxDepth: number, currentDepth: number, ignoreSet: Set<string>, showHidden: boolean): Promise<ScanNode> {
    const resolved = resolve(dirPath);
    const s = await stat(resolved).catch(() => null);
    const name = basename(resolved);
    const isDir = s?.isDirectory();

    const node: ScanNode = {
      name,
      kind: isDir ? 'directory' : 'file',
      absolutePath: resolved,
    };

    if (!isDir || currentDepth >= maxDepth) {
      return node;
    }

    let entries;
    try {
      entries = await readdir(resolved, { withFileTypes: true });
    } catch {
      return node;
    }

    const children: ScanNode[] = [];
    for (const entry of entries) {
      if (ignoreSet.has(entry.name)) continue;
      if (!showHidden && entry.name.startsWith('.') && entry.name !== '.') continue;

      try {
        const child = await this.scanRecursive(join(resolved, entry.name), maxDepth, currentDepth + 1, ignoreSet, showHidden);
        children.push(child);
      } catch {
        // skip inaccessible entries
      }
    }

    node.children = children.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return node;
  }

  private async listDir(dirPath: string): Promise<any> {
    const resolved = resolve(dirPath);
    const entries = await readdir(resolved, { withFileTypes: true });
    const items = [];

    for (const entry of entries) {
      try {
        const fullPath = join(resolved, entry.name);
        const s = statSync(fullPath, { throwIfNoEntry: false });
        items.push({
          name: entry.name,
          kind: entry.isDirectory() ? 'directory' : 'file',
          size: s?.size || 0,
          mtime: s?.mtime?.toISOString() || null
        });
      } catch {
        items.push({
          name: entry.name,
          kind: entry.isDirectory() ? 'directory' : 'file',
          size: 0,
          mtime: null
        });
      }
    }

    return items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  private async readFile(filePath: string): Promise<any> {
    const resolved = resolve(filePath);
    const content = await readFile(resolved, 'utf-8');
    const s = await stat(resolved);
    return {
      content,
      size: s.size,
      contentType: 'text/plain'
    };
  }

  private async writeFile(filePath: string, content: string): Promise<any> {
    const resolved = resolve(filePath);
    await writeFile(resolved, content, 'utf-8');
    const s = await stat(resolved);
    return { size: s.size };
  }

  private async deleteFile(filePath: string): Promise<any> {
    const resolved = resolve(filePath);
    await rm(resolved, { recursive: true, force: true });
    return { deleted: true };
  }

  private async createFile(filePath: string): Promise<any> {
    const resolved = resolve(filePath);
    await writeFile(resolved, '', 'utf-8');
    return { created: true };
  }

  private async createDir(dirPath: string): Promise<any> {
    const resolved = resolve(dirPath);
    await mkdir(resolved, { recursive: true });
    return { created: true };
  }

  private async rename(oldPath: string, newName: string): Promise<any> {
    const resolvedOld = resolve(oldPath);
    const dir = join(resolvedOld, '..');
    const resolvedNew = resolve(dir, newName);
    await rename(resolvedOld, resolvedNew);
    return { renamed: true, newPath: resolvedNew };
  }

  private async stat(filePath: string): Promise<any> {
    const resolved = resolve(filePath);
    const s = await stat(resolved);
    return {
      name: basename(resolved),
      kind: s.isDirectory() ? 'directory' : 'file',
      size: s.size,
      mtime: s.mtime.toISOString()
    };
  }

  private async exists(filePath: string): Promise<any> {
    try {
      const resolved = resolve(filePath);
      await access(resolved);
      return { exists: true };
    } catch {
      return { exists: false };
    }
  }

  private async openInFileExplorer(filePath: string): Promise<any> {
    const resolved = resolve(filePath);
    const s = await stat(resolved).catch(() => null);
    if (!s) {
      throw new Error(`Path does not exist: ${resolved}`);
    }

    let command: string;
    const platform = process.platform;

    if (platform === 'win32') {
      if (s.isDirectory()) {
        command = `explorer.exe "${resolved}"`;
      } else {
        command = `explorer.exe /select,"${resolved}"`;
      }
    } else if (platform === 'darwin') {
      if (s.isDirectory()) {
        command = `open "${resolved}"`;
      } else {
        command = `open -R "${resolved}"`;
      }
    } else {
      if (s.isDirectory()) {
        command = `xdg-open "${resolved}"`;
      } else {
        command = `xdg-open "${dirname(resolved)}"`;
      }
    }

    await execAsync(command);
    return { opened: true, path: resolved };
  }

  startWatching(filePath: string, callback: (eventType: string) => void): void {
    if (this.watchers.has(filePath)) return;

    const resolved = resolve(filePath);

    let changeTimer: ReturnType<typeof setTimeout> | null = null;

    const doWatch = () => {
      try {
        const watcher = watch(resolved, { persistent: false }, (eventType: string) => {
          if (eventType === 'rename') {
            callback(eventType);
            this.stopWatching(filePath);
            setTimeout(() => doWatch(), 200);
          } else {
            if (changeTimer) clearTimeout(changeTimer);
            changeTimer = setTimeout(() => callback(eventType), 50);
          }
        });
        this.watchers.set(filePath, watcher);
        logger.log(`[FileService] Started watching: ${resolved}`);
      } catch (err) {
        logger.error(`[FileService] Failed to watch file: ${resolved}`, err);
      }
    };

    doWatch();
  }

  stopWatching(filePath: string): void {
    const watcher = this.watchers.get(filePath);
    if (watcher) {
      watcher.close();
      this.watchers.delete(filePath);
    }
  }

  stopAllWatching(): void {
    this.watchers.forEach(w => w.close());
    this.watchers.clear();
  }
}

// ----------------------------------------------------------------------
// Workspace search helpers
// ----------------------------------------------------------------------

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

function buildSearchRegex(options: SearchOptions): RegExp {
  const source = options.regex ? options.query : escapeRegExp(options.query);
  const pattern = options.wholeWord ? '\\b(?:' + source + ')\\b' : source;
  try {
    return new RegExp(pattern, (options.caseSensitive ? '' : 'i') + 'g');
  } catch (error) {
    throw new Error('Invalid regular expression: ' + (error instanceof Error ? error.message : String(error)));
  }
}

function compileGlobs(patterns: string[]): RegExp[] {
  return patterns
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => {
      const normalized = pattern.replace(/\\/g, '/');
      const body = globBody(normalized);
      const source = normalized.includes('/') ? '^' + body + '$' : '(^|/)' + body + '$';
      try {
        return new RegExp(source, process.platform === 'win32' ? 'i' : '');
      } catch (error) {
        throw new Error(
          'Invalid glob pattern "' + pattern + '": ' +
          (error instanceof Error ? error.message : String(error)),
        );
      }
    });
}

function globBody(glob: string): string {
  let out = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*') {
      if (glob[index + 1] === '*') {
        if (glob[index + 2] === '/') {
          out += '(?:.*/)?';
          index += 2;
        } else {
          out += '.*';
          index += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if (char === '[') {
      let classBody = '[';
      index += 1;
      if (glob[index] === '!' || glob[index] === '^') {
        classBody += '^';
        index += 1;
      }
      if (glob[index] === ']') {
        classBody += '\\]';
        index += 1;
      }
      while (index < glob.length && glob[index] !== ']') {
        classBody += glob[index] === '\\' ? '\\\\' : glob[index];
        index += 1;
      }
      classBody += ']';
      out += classBody;
    } else if (char === '\\') {
      index += 1;
      if (index < glob.length) {
        out += escapeRegExp(glob[index]);
      }
    } else {
      out += escapeRegExp(char);
    }
  }
  return out;
}

function collectLineMatches(text: string, regex: RegExp, remaining: number): {
  matches: SearchLine[];
  count: number;
  truncated: boolean;
} {
  const matches: SearchLine[] = [];
  const lines = text.split('\n');
  let count = 0;
  let truncated = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].endsWith('\r') ? lines[index].slice(0, -1) : lines[index];
    const ranges: Array<{ start: number; length: number }> = [];

    regex.lastIndex = 0;
    for (const found of line.matchAll(regex)) {
      if (count >= remaining) {
        truncated = true;
        break;
      }
      ranges.push({ start: found.index ?? 0, length: found[0].length });
      count += 1;
    }

    if (ranges.length > 0) {
      matches.push({
        line: index + 1,
        column: ranges[0].start + 1,
        length: ranges[0].length,
        text: line,
        ranges,
      });
    }

    if (truncated) break;
  }

  return { matches, count, truncated };
}

function isProbablyBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, BINARY_SNIFF_BYTES);
  for (let index = 0; index < end; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

function isBinaryFileName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
