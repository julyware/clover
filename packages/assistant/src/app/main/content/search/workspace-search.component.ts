import {
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { getNodeAbsolutePath } from '../../../shared/ast-tree/ast-tree.component';
import type { AstTreeNode } from '../../../shared/model';
import { LocalServerService } from '../../../shared/local-server/local-server.service';
import type {
  SearchMatchLine,
  SearchOpenTarget,
  SearchOptions,
  SearchResultFile,
  SearchResultPayload,
} from '../../../shared/local-server/search.types';
import type { TranslationParams } from '../../../shared/i18n/translation.service';
import { TranslationService } from '../../../shared/i18n/translation.service';
import { TranslatePipe } from '../../../shared/i18n/translate.pipe';

type SearchState = 'idle' | 'loading' | 'ready' | 'error';

const EMPTY_RESULT: SearchResultPayload = {
  files: [],
  truncated: false,
  scannedFiles: 0,
  matchCount: 0,
};

const DEFAULT_MAX_RESULTS = 2000;
const DEFAULT_MAX_FILE_SIZE = 2 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8192;

const IGNORED_DIRS = new Set([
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

@Component({
  selector: 'app-workspace-search',
  templateUrl: './workspace-search.component.html',
  styleUrls: ['./workspace-search.component.css'],
  standalone: true,
  imports: [FormsModule, TranslatePipe],
})
export class WorkspaceSearchComponent implements OnDestroy {
  private readonly localServer = inject(LocalServerService);
  private readonly translations = inject(TranslationService);
  protected readonly translationRevisionSignal = this.translations.revision;
  private readonly inputRef = viewChild<ElementRef<HTMLInputElement>>('searchInput');

  readonly dataList = input<AstTreeNode[]>([]);
  readonly isLocal = input(false);
  readonly openedFiles = input<AstTreeNode[]>([]);
  readonly focusToken = input(0);
  readonly openResult = output<SearchOpenTarget>();
  readonly close = output<void>();

  readonly query = signal('');
  readonly caseSensitive = signal(false);
  readonly wholeWord = signal(false);
  readonly useRegex = signal(false);
  readonly showFilters = signal(false);
  readonly includeText = signal('');
  readonly excludeText = signal('');

  readonly state = signal<SearchState>('idle');
  readonly results = signal<SearchResultPayload>(EMPTY_RESULT);
  readonly errorMessage = signal('');

  readonly root = computed(() => this.dataList().find(node => node.nodeType === 'folder') ?? null);
  readonly matchCount = computed(() => {
    const result = this.results();
    if (result.matchCount) return result.matchCount;
    return result.files.reduce(
      (total, file) => total + file.matches.reduce((sum, line) => sum + line.ranges.length, 0),
      0,
    );
  });

  private searchGeneration = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      this.focusToken();
      if (typeof window === 'undefined') return;
      setTimeout(() => this.inputRef()?.nativeElement.focus(), 0);
    });
  }

  ngOnDestroy(): void {
    this.clearDebounce();
    this.searchGeneration += 1;
  }

  summary(): string {
    const state = this.state();
    if (state === 'loading') {
      return this.t('workspace.content.searchView.searching');
    }
    if (state === 'error') {
      return '';
    }
    if (!this.query().trim() || state !== 'ready') {
      return '';
    }

    const result = this.results();
    if (result.files.length === 0) {
      return this.t('workspace.content.searchView.noResults');
    }
    return this.t('workspace.content.searchView.resultsSummary', {
      matches: this.matchCount(),
      files: result.files.length,
    });
  }

  truncatedMessage(): string {
    return this.t('workspace.content.searchView.truncated', { count: this.matchCount() });
  }

  onQueryInput(value: string): void {
    this.query.set(value);
    this.scheduleSearch();
  }

  onIncludeInput(value: string): void {
    this.includeText.set(value);
    this.scheduleSearch();
  }

  onExcludeInput(value: string): void {
    this.excludeText.set(value);
    this.scheduleSearch();
  }

  toggleCaseSensitive(): void {
    this.caseSensitive.update(value => !value);
    void this.runSearch();
  }

  toggleWholeWord(): void {
    this.wholeWord.update(value => !value);
    void this.runSearch();
  }

  toggleRegex(): void {
    this.useRegex.update(value => !value);
    void this.runSearch();
  }

  toggleFilters(): void {
    this.showFilters.update(value => !value);
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      void this.runSearch();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (this.query()) {
        this.clearSearch();
      } else {
        this.requestClose();
      }
    }
  }

  clearSearch(): void {
    this.query.set('');
    this.results.set(EMPTY_RESULT);
    this.state.set('idle');
    this.errorMessage.set('');
    this.inputEl()?.focus();
  }

  requestClose(): void {
    this.close.emit();
  }

  fileMatchCount(file: SearchResultFile): number {
    return file.matches.reduce((total, line) => total + line.ranges.length, 0);
  }

  openFile(file: SearchResultFile): void {
    const first = file.matches[0];
    if (first) {
      this.openMatch(file, first);
    }
  }

  openMatch(file: SearchResultFile, match: SearchMatchLine): void {
    this.openResult.emit({
      path: file.path || undefined,
      nodeId: file.nodeId,
      line: match.line,
      column: match.column,
      length: match.length,
    });
  }

  highlightSegments(match: SearchMatchLine): Array<{ text: string; match: boolean }> {
    const segments: Array<{ text: string; match: boolean }> = [];
    const text = match.text;
    const ranges = [...match.ranges].sort((left, right) => left.start - right.start);
    let cursor = 0;

    for (const range of ranges) {
      const start = Math.max(cursor, Math.min(range.start, text.length));
      const end = Math.max(start, Math.min(start + range.length, text.length));
      if (start > cursor) {
        segments.push({ text: text.slice(cursor, start), match: false });
      }
      if (end > start) {
        segments.push({ text: text.slice(start, end), match: true });
      }
      cursor = Math.max(cursor, end);
    }

    if (cursor < text.length) {
      segments.push({ text: text.slice(cursor), match: false });
    }
    return segments;
  }

  private scheduleSearch(): void {
    this.clearDebounce();
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runSearch();
    }, 300);
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private async runSearch(): Promise<void> {
    this.clearDebounce();

    const query = this.query().trim();
    if (!query) {
      this.results.set(EMPTY_RESULT);
      this.state.set('idle');
      this.errorMessage.set('');
      return;
    }

    const invalidRegex = this.validateRegex();
    if (invalidRegex) {
      this.results.set(EMPTY_RESULT);
      this.state.set('error');
      this.errorMessage.set(invalidRegex);
      return;
    }

    const root = this.root();
    if (!root) {
      this.results.set(EMPTY_RESULT);
      this.state.set('idle');
      return;
    }

    const generation = ++this.searchGeneration;
    const options = this.buildOptions();
    this.state.set('loading');
    this.errorMessage.set('');

    try {
      const payload = this.isLocal() && root.rootPath
        ? await this.localServer.searchFiles(root.rootPath, options)
        : await this.searchInTree(root, options, generation);

      if (generation !== this.searchGeneration) return;
      this.results.set(this.mergeUnsaved(payload, options));
      this.state.set('ready');
    } catch (error) {
      if (generation !== this.searchGeneration) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.results.set(EMPTY_RESULT);
      this.state.set('error');
      this.errorMessage.set(
        /invalid regular expression/i.test(detail)
          ? this.t('workspace.content.searchView.invalidRegex')
          : this.t('workspace.content.searchView.failed', { detail }),
      );
    }
  }

  private buildOptions(): SearchOptions {
    return {
      query: this.query().trim(),
      caseSensitive: this.caseSensitive(),
      wholeWord: this.wholeWord(),
      regex: this.useRegex(),
      include: splitPatterns(this.includeText()),
      exclude: splitPatterns(this.excludeText()),
      maxResults: DEFAULT_MAX_RESULTS,
      maxFileSize: DEFAULT_MAX_FILE_SIZE,
    };
  }

  private validateRegex(): string | null {
    if (!this.useRegex()) return null;
    try {
      buildSearchRegex({
        query: this.query().trim(),
        caseSensitive: this.caseSensitive(),
        wholeWord: this.wholeWord(),
        regex: true,
      });
      return null;
    } catch {
      return this.t('workspace.content.searchView.invalidRegex');
    }
  }

  private async searchInTree(
    root: AstTreeNode,
    options: SearchOptions,
    generation: number,
  ): Promise<SearchResultPayload> {
    const regex = buildSearchRegex(options);
    const include = compileGlobs(options.include ?? []);
    const exclude = compileGlobs(options.exclude ?? []);
    const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
    const maxFileSize = options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
    const files: SearchResultFile[] = [];
    let matchCount = 0;
    let scannedFiles = 0;
    let truncated = false;

    const walk = async (node: AstTreeNode, relativeDir: string): Promise<void> => {
      if (generation !== this.searchGeneration || truncated) return;

      for (const child of node.children ?? []) {
        if (generation !== this.searchGeneration || truncated) return;

        const name = child.label;
        if (name.startsWith('.')) continue;
        const relativePath = relativeDir ? relativeDir + '/' + name : name;

        if (child.nodeType === 'folder') {
          if (!IGNORED_DIRS.has(name)) {
            await walk(child, relativePath);
          }
          continue;
        }
        if (child.nodeType !== 'file') continue;
        if (include.length > 0 && !include.some(pattern => pattern.test(relativePath))) continue;
        if (exclude.some(pattern => pattern.test(relativePath))) continue;
        if (isBinaryName(name)) continue;

        const handle = child.folderHandle;
        if (!handle || handle.kind !== 'file') continue;

        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          if (file.size > maxFileSize) continue;
          const text = await file.text();
          if (looksBinaryText(text)) continue;

          scannedFiles += 1;
          const remaining = maxResults - matchCount;
          if (remaining <= 0) {
            truncated = true;
            return;
          }

          const result = collectLineMatches(text, regex, remaining);
          if (result.matches.length > 0) {
            matchCount += result.count;
            files.push({
              path: '',
              nodeId: child.id,
              relativePath,
              matches: result.matches,
            });
          }

          if (result.truncated || matchCount >= maxResults) {
            truncated = true;
          }
        } catch {
          // Unreadable file: skip it and keep searching.
        }
      }
    };

    await walk(root, '');
    files.sort((left, right) => left.relativePath.toLowerCase().localeCompare(right.relativePath.toLowerCase()));

    return { files, truncated, scannedFiles, matchCount };
  }

  private mergeUnsaved(payload: SearchResultPayload, options: SearchOptions): SearchResultPayload {
    const unsaved = this.openedFiles().filter(
      tab => tab.nodeType === 'file' && tab.saved === false && typeof tab.content === 'string',
    );
    if (unsaved.length === 0) return payload;

    const regex = buildSearchRegex(options);
    const include = compileGlobs(options.include ?? []);
    const exclude = compileGlobs(options.exclude ?? []);
    const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
    const dataList = this.dataList();
    const keys = new Set<string>();

    for (const tab of unsaved) {
      const path = tab.absolutePath || getNodeAbsolutePath(dataList, tab);
      keys.add(path || tab.id);
    }

    const files = payload.files.filter(
      file => !keys.has(file.path) && !keys.has(file.nodeId ?? ''),
    );
    let matchCount = files.reduce(
      (total, file) => total + file.matches.reduce((sum, line) => sum + line.ranges.length, 0),
      0,
    );
    let scannedFiles = payload.scannedFiles;
    let truncated = payload.truncated;

    for (const tab of unsaved) {
      const path = tab.absolutePath || getNodeAbsolutePath(dataList, tab);
      const relativePath = path ? path.split(/[\\/]/).pop() || tab.label : tab.label;
      if (include.length > 0 && !include.some(pattern => pattern.test(relativePath))) continue;
      if (exclude.some(pattern => pattern.test(relativePath))) continue;

      scannedFiles += 1;
      const remaining = maxResults - matchCount;
      if (remaining <= 0) {
        truncated = true;
        break;
      }

      const result = collectLineMatches(tab.content ?? '', regex, remaining);
      if (result.matches.length > 0) {
        files.push({
          path,
          nodeId: path ? undefined : tab.id,
          relativePath,
          matches: result.matches,
        });
        matchCount += result.count;
      }
      if (result.truncated || matchCount >= maxResults) {
        truncated = true;
      }
    }

    files.sort((left, right) => left.relativePath.toLowerCase().localeCompare(right.relativePath.toLowerCase()));
    return { files, truncated, scannedFiles, matchCount };
  }

  private inputEl(): HTMLInputElement | undefined {
    return this.inputRef()?.nativeElement;
  }

  private t(key: string, params?: TranslationParams): string {
    this.translationRevisionSignal();
    return this.translations.translate(key, params);
  }
}

function splitPatterns(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map(pattern => pattern.trim())
    .filter(pattern => pattern.length > 0);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
}

function buildSearchRegex(options: SearchOptions): RegExp {
  const source = options.regex ? options.query : escapeRegExp(options.query);
  const pattern = options.wholeWord ? '\\b(?:' + source + ')\\b' : source;
  try {
    return new RegExp(pattern, (options.caseSensitive ? '' : 'i') + 'g');
  } catch (error) {
    throw new Error(
      'Invalid regular expression: ' + (error instanceof Error ? error.message : String(error)),
    );
  }
}

function compileGlobs(patterns: string[]): RegExp[] {
  const caseInsensitive = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
  return patterns
    .map(pattern => pattern.trim())
    .filter(pattern => pattern.length > 0)
    .map(pattern => {
      const normalized = pattern.replace(/\\/g, '/');
      const body = globBody(normalized);
      const source = normalized.includes('/') ? '^' + body + '$' : '(^|/)' + body + '$';
      try {
        return new RegExp(source, caseInsensitive ? 'i' : '');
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
  matches: SearchMatchLine[];
  count: number;
  truncated: boolean;
} {
  const matches: SearchMatchLine[] = [];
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

function looksBinaryText(text: string): boolean {
  return text.slice(0, BINARY_SNIFF_BYTES).includes('\u0000');
}

function isBinaryName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
