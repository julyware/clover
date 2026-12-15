/**
 * Local mirror of the server's `~/.clover/selected-project.json`.
 *
 * The file holds `{ selectedProject, selectedSessionId }` and can only be read
 * after an HTTP round trip, so the agent panel used to paint itself as a fresh
 * session and then flip to the restored one a moment later — the composer's
 * project row appeared and immediately disappeared. This cache lets the first
 * frame already have the final shape. The server stays authoritative: every
 * successful read/write of the endpoint refreshes the mirror.
 *
 * `restoredSessionId` is the session the next boot will actually open. It
 * equals `selectedSessionId` for projects, but a task keeps its session in the
 * task record (`selectedSessionId` stays null), so it is recorded separately
 * whenever a session is really opened.
 */

/** localStorage key holding the mirror (one server at a time). */
const SELECTED_PROJECT_STORAGE_KEY = 'clover_selected_project';

/** Schema version of the mirror; a mismatch discards the stored value. */
const SELECTED_PROJECT_CACHE_VERSION = 1;

/** What the mirror remembers about the selection of one server. */
export interface CachedSelection {
  /** Project or task path the server has selected. */
  selectedProject: string | null;
  /** Session id stored next to it in `selected-project.json`. */
  selectedSessionId: string | null;
  /** Session the next boot is expected to open (task sessions included). */
  restoredSessionId: string | null;
}

interface StoredSelection extends CachedSelection {
  version: number;
  /** Server the entry belongs to (`LocalServerService.serverUrl`, '' = local). */
  serverKey: string;
}

/** Keeps non-empty strings, normalising everything else to null. */
function readText(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/**
 * Reads the mirror for one server. Returns null when it is absent, unreadable,
 * corrupt, or belongs to another server (each server keeps its own selection).
 */
export function readCachedSelection(serverKey: string): CachedSelection | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const stored = parsed as Partial<StoredSelection>;
    if (stored.version !== SELECTED_PROJECT_CACHE_VERSION) return null;
    if (stored.serverKey !== serverKey) return null;
    return {
      selectedProject: readText(stored.selectedProject),
      selectedSessionId: readText(stored.selectedSessionId),
      restoredSessionId: readText(stored.restoredSessionId),
    };
  } catch {
    return null;
  }
}

function writeStoredSelection(serverKey: string, selection: CachedSelection): void {
  if (typeof localStorage === 'undefined') return;
  const stored: StoredSelection = { version: SELECTED_PROJECT_CACHE_VERSION, serverKey, ...selection };
  try {
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // ignore quota/serialization failures — the panel just starts from the
    // default shape again
  }
}

/**
 * Mirrors the pair the server just read from / wrote to
 * `selected-project.json` (the endpoint replaces the file as a whole, so a
 * missing session id really means "no session").
 *
 * A remembered restore target survives only while the same project stays
 * selected: picking another project invalidates it.
 */
export function writeCachedSelection(
  serverKey: string,
  selection: { selectedProject: string | null; selectedSessionId: string | null },
): void {
  const previous = readCachedSelection(serverKey);
  const restoredSessionId = selection.selectedSessionId
    ?? (previous?.selectedProject === selection.selectedProject ? previous.restoredSessionId : null);
  writeStoredSelection(serverKey, { ...selection, restoredSessionId });
}

/**
 * Records (or clears) the session the next boot is expected to open.
 *
 * Written from the live session state, because some restores — task sessions —
 * cannot be predicted from the file alone. Does nothing when there is no
 * mirror entry yet (an entry always exists once the selection endpoint answered
 * once, and that answer is what the boot prediction is based on).
 */
export function writeCachedRestoredSession(serverKey: string, restoredSessionId: string | null): void {
  const previous = readCachedSelection(serverKey);
  if (!previous) return;
  if (previous.restoredSessionId === restoredSessionId) return;
  writeStoredSelection(serverKey, { ...previous, restoredSessionId });
}