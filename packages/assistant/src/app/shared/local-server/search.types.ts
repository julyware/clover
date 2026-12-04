/**
 * Workspace search protocol shared by the local file server and the UI.
 *
 * Column / range offsets are UTF-16 code units so they line up with both
 * JavaScript strings and CodeMirror document positions.
 */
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

/** A highlighted range inside {@link SearchMatchLine.text} (0-based). */
export interface SearchRange {
  start: number;
  length: number;
}

/** One matching line inside a file. */
export interface SearchMatchLine {
  /** 1-based line number. */
  line: number;
  /** 1-based UTF-16 column of the first match on this line. */
  column: number;
  /** UTF-16 length of the first match. */
  length: number;
  /** The full source line. */
  text: string;
  /** Every match on the line, so the UI can highlight all of them. */
  ranges: SearchRange[];
}

/** A file containing at least one match. */
export interface SearchResultFile {
  /** Absolute path reported by the local server. Empty for browser-only projects. */
  path: string;
  /** Path relative to the searched root, using "/" separators. */
  relativePath: string;
  matches: SearchMatchLine[];
  /** Browser-only projects open the file through the tree node id. */
  nodeId?: string;
}

export interface SearchResultPayload {
  files: SearchResultFile[];
  truncated: boolean;
  scannedFiles: number;
  /** Total number of match ranges across all files. */
  matchCount: number;
}

/** What the sidebar asks the content panel to open. */
export interface SearchOpenTarget {
  path?: string;
  nodeId?: string;
  line: number;
  column: number;
  length: number;
}
