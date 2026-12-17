/**
 * Single-slot IndexedDB cache for the chat tail that fits the bottom of the
 * virtual scroll viewport (`toCacheMsgGroup`).
 *
 * On the next boot the cached slice renders on the first frame while the real
 * session is fetched and replayed in the background; once the live transcript
 * is rendered, the same slot is overwritten with the new tail. Only one record
 * exists per browser (per server, keyed inside the record): switching sessions
 * overwrites the previous session's entry, so an old session's tail is never
 * shown for another one and is not kept around either.
 *
 * IndexedDB instead of localStorage: chat messages can be large (base64 image
 * / audio blocks, big tool outputs), while localStorage is synchronous and
 * capped at ~5 MiB per origin (a single long message can throw
 * `QuotaExceededError`). Structured clone also preserves `Date` timestamps
 * (`AcpMessage.timestamp`) without JSON revival.
 */

import type { MessageGroup } from './acp-chat.component';

/** Schema version; a mismatch discards the stored record. */
export const CHAT_VIEWPORT_CACHE_VERSION = 1;

const DB_NAME = 'clover_acp_cache';
const DB_VERSION = 1;
const STORE_NAME = 'chat_viewport';
const RECORD_KEY = 'current';

/** Everything persisted for one chat tail. */
export interface CachedChatViewport {
  version: number;
  /** Server the entry belongs to (`LocalServerService.serverUrl`, '' = local). */
  serverKey: string;
  sessionId: string;
  /** Index of `groups[0]` inside the full `groupedMessages` array. */
  startIndex: number;
  /** Length of the full `groupedMessages` array when this slice was saved. */
  totalGroups: number;
  /** The cached tail (contiguous suffix of `groupedMessages`). */
  groups: MessageGroup[];
  savedAt: number;
  /** Viewport height the slice was sized for. */
  viewportHeight: number;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        db?.close();
        return;
      }
      settled = true;
      resolve(db);
    };
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function isValidRecord(value: unknown): value is CachedChatViewport {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<CachedChatViewport>;
  return record.version === CHAT_VIEWPORT_CACHE_VERSION
    && typeof record.serverKey === 'string'
    && typeof record.sessionId === 'string' && record.sessionId.length > 0
    && typeof record.startIndex === 'number' && Number.isFinite(record.startIndex) && record.startIndex >= 0
    && typeof record.totalGroups === 'number' && Number.isFinite(record.totalGroups) && record.totalGroups >= 0
    && typeof record.savedAt === 'number' && Number.isFinite(record.savedAt)
    && typeof record.viewportHeight === 'number' && Number.isFinite(record.viewportHeight)
    && Array.isArray(record.groups)
    && record.groups.every(group => group && typeof group === 'object'
      && typeof (group as MessageGroup).type === 'string'
      && Array.isArray((group as MessageGroup).messages));
}

/**
 * Reads the single cached tail for one server. Returns null when absent,
 * unreadable, corrupt, or belonging to another server (each server keeps its
 * own conversation selection; a switched server must not see the old tail).
 */
export async function readCachedChatViewport(serverKey: string): Promise<CachedChatViewport | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    const stored = await new Promise<unknown>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      let result: unknown = null;
      request.onsuccess = () => { result = request.result; };
      request.onerror = () => { result = null; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
    if (!isValidRecord(stored)) return null;
    if (stored.serverKey !== serverKey) return null;
    return stored;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** Overwrites the single cached tail. Quota or open failures are ignored. */
export async function writeCachedChatViewport(record: CachedChatViewport): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record, RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // ignore quota / serialization failures — the next boot simply starts
    // from the normal loading state again
  } finally {
    db.close();
  }
}

/**
 * Deletes the cached tail only when it belongs to `sessionId` on `serverKey`
 * (deleting some other session must not wipe the currently cached one).
 */
export async function deleteCachedChatViewport(serverKey: string, sessionId: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(RECORD_KEY);
      request.onsuccess = () => {
        const stored = request.result as Partial<CachedChatViewport> | undefined;
        if (stored && stored.serverKey === serverKey && stored.sessionId === sessionId) {
          store.delete(RECORD_KEY);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // ignore
  } finally {
    db.close();
  }
}

/** Clears the whole slot (sign-out). */
export async function clearCachedChatViewport(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // ignore
  } finally {
    db.close();
  }
}