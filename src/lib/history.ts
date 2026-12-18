// The notification history: one record per thread and GitHub account, in IndexedDB.
//
// IndexedDB rather than storage.local: it holds tens of thousands of records without loading them
// all for every read, several inbox tabs write through transactions instead of clobbering each
// other, and (unlike storage.local) the github.com content script cannot read it. Everything stays
// in this browser profile; nothing in this file talks to the network.
//
// Only erasable TypeScript and no runtime imports, so the unit tests load this file as it is
// (Node's type stripping), with fake-indexeddb standing in for the browser's IndexedDB.
import type { SubjectState } from './types';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** The most threads kept, over all accounts; the least recently seen go first. */
export const HISTORY_CAP = 20_000;
/** Bounds of the "keep for N days" setting. */
export const HISTORY_DAYS_MIN = 1;
export const HISTORY_DAYS_MAX = 3650;

const DB_NAME = 'history';
const DB_VERSION = 1;
/** Records, keyed by [account, id]. */
const THREADS = 'threads';
/** Odds and ends by name; today only ACCOUNT_KEY. */
const META = 'meta';
const ACCOUNT_KEY = 'account';

export interface HistoryRecord {
  /** GitHub login the notification belongs to. Rows of different accounts are never mixed. */
  account: string;
  /** Notification thread id. */
  id: string;
  /** Repository full name ("owner/name"). */
  repo: string;
  title: string;
  /** Subject type: Issue, PullRequest, Discussion, Release, … */
  type: string;
  number: number | null;
  reason: string;
  /** github.com URL of the subject (validated before it was stored, and again before it is used). */
  url: string;
  author?: string;
  state?: SubjectState;
  /** The thread's `updated_at` when it was last seen (ISO). */
  updatedAt: string;
  /** When the inbox first / last listed it (epoch ms). Retention goes by lastSeen. */
  firstSeen: number;
  lastSeen: number;
  // What the user did with it in this extension, each the time of the latest such action.
  openedAt?: number;
  readAt?: number;
  doneAt?: number;
  unsubscribedAt?: number;
  restoredAt?: number;
}

/** A thread as one inbox fetch listed it. */
export interface Sighting {
  id: string;
  repo: string;
  title: string;
  type: string;
  number: number | null;
  reason: string;
  updatedAt: string;
  unread: boolean;
  /** Best-effort github.com URL derived from the thread alone. */
  url: string;
  /** The subject's own URL, once its details were fetched. */
  canonicalUrl?: string;
  author?: string;
  state?: SubjectState;
}

/** Details that arrive after the sighting (GraphQL / REST enrichment). */
export interface InfoPatch {
  id: string;
  url?: string;
  author?: string;
  state?: SubjectState;
}

/** Something the user did: the four dispositions, and the two ways of taking one back. */
export type Stamp = 'opened' | 'read' | 'done' | 'unsubscribed' | 'restored' | 'resubscribed';

/** Where a thread stands now, for display and filtering. */
export type Disposition = 'inbox' | 'done' | 'unsubscribed' | 'read' | 'gone';

// ---------------------------------------------------------------- pure logic

/** The record for a thread just listed by the inbox, given what was stored for it (if anything). */
export function mergeSighting(
  prev: HistoryRecord | undefined,
  account: string,
  s: Sighting,
  now: number,
): HistoryRecord {
  const rec: HistoryRecord = {
    ...prev,
    account,
    id: s.id,
    repo: s.repo,
    title: s.title,
    type: s.type,
    number: s.number,
    reason: s.reason,
    // Details are fetched per (thread, updated_at) and may not be in yet: keep what is known.
    url: s.canonicalUrl ?? prev?.url ?? s.url,
    updatedAt: s.updatedAt,
    firstSeen: prev?.firstSeen ?? now,
    lastSeen: now,
  };
  if (s.author !== undefined) rec.author = s.author;
  if (s.state !== undefined) rec.state = s.state;
  // Unread again with activity newer than the action: a fresh notification, not the one that was
  // marked done (or unsubscribed from; GitHub subscribes you again when you are mentioned).
  const updated = Date.parse(s.updatedAt);
  if (s.unread && rec.doneAt !== undefined && updated > rec.doneAt) delete rec.doneAt;
  if (s.unread && rec.unsubscribedAt !== undefined && updated > rec.unsubscribedAt) delete rec.unsubscribedAt;
  return rec;
}

/** `rec` with the details in `patch`, or null if it has them all already. */
export function mergeInfo(rec: HistoryRecord, patch: InfoPatch): HistoryRecord | null {
  const next = { ...rec };
  if (patch.url !== undefined) next.url = patch.url;
  if (patch.author !== undefined) next.author = patch.author;
  if (patch.state !== undefined) next.state = patch.state;
  return next.url === rec.url && next.author === rec.author && next.state === rec.state ? null : next;
}

/** `rec` after the user did `stamp` at `now`. */
export function applyStamp(rec: HistoryRecord, stamp: Stamp, now: number): HistoryRecord {
  const next = { ...rec };
  switch (stamp) {
    case 'opened':
      next.openedAt = now;
      break;
    case 'read':
      next.readAt = now;
      break;
    case 'done':
      next.doneAt = now;
      break;
    case 'unsubscribed': // the inbox's unsubscribe also marks the thread done
      next.unsubscribedAt = now;
      next.doneAt = now;
      break;
    case 'restored':
      next.restoredAt = now;
      delete next.doneAt;
      break;
    case 'resubscribed':
      delete next.unsubscribedAt;
      break;
  }
  return next;
}

export function dispositionOf(rec: HistoryRecord, inInbox: boolean): Disposition {
  if (inInbox) return 'inbox';
  if (rec.unsubscribedAt !== undefined) return 'unsubscribed';
  if (rec.doneAt !== undefined) return 'done';
  // Left the inbox without Done: read here, or dealt with somewhere else.
  return rec.readAt !== undefined || rec.openedAt !== undefined ? 'read' : 'gone';
}

/** Most recently in the inbox first; threads last seen together, by their own latest activity. */
export function byRecent(a: HistoryRecord, b: HistoryRecord): number {
  return b.lastSeen - a.lastSeen || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

export type DispositionFilter = 'all' | 'inbox' | 'done' | 'unsubscribed' | 'other';

export interface HistoryFilter {
  /** Search text: every whitespace-separated word must be in the title, repo, #number or author. */
  text?: string;
  /** Only these repositories (none = all). */
  repos?: ReadonlySet<string>;
  disposition?: DispositionFilter;
  /** Only threads last seen at or after this time (epoch ms). */
  since?: number;
  /** Is this thread listed in the inbox right now? */
  inInbox?: (id: string) => boolean;
}

const haystacks = new WeakMap<HistoryRecord, string>();
function haystack(rec: HistoryRecord): string {
  let hay = haystacks.get(rec);
  if (hay === undefined) {
    hay = `${rec.title} ${rec.repo} ${rec.number ? `#${rec.number}` : ''} ${rec.author ?? ''}`.toLowerCase();
    haystacks.set(rec, hay);
  }
  return hay;
}

/** The records matching `filter`, in the order given. */
export function filterRecords(records: readonly HistoryRecord[], filter: HistoryFilter): HistoryRecord[] {
  const words = (filter.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const { repos, since = 0, disposition = 'all', inInbox = () => false } = filter;
  return records.filter((rec) => {
    if (rec.lastSeen < since) return false;
    if (repos?.size && !repos.has(rec.repo)) return false;
    if (disposition !== 'all') {
      const d = dispositionOf(rec, inInbox(rec.id));
      if (disposition === 'other' ? d !== 'read' && d !== 'gone' : d !== disposition) return false;
    }
    if (words.length) {
      const hay = haystack(rec);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

/** The repositories in `records`, most recently seen first. */
export function repoOptions(records: readonly HistoryRecord[]): string[] {
  const latest = new Map<string, number>();
  for (const rec of records) latest.set(rec.repo, Math.max(latest.get(rec.repo) ?? 0, rec.lastSeen));
  return [...latest].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([repo]) => repo);
}

/** A valid "keep for N days" value: a whole number within the bounds, 365 if it is not a number. */
export function clampDays(days: unknown): number {
  const n = Math.round(Number(days));
  return Number.isFinite(n) ? Math.min(HISTORY_DAYS_MAX, Math.max(HISTORY_DAYS_MIN, n)) : 365;
}

// ---------------------------------------------------------------- IndexedDB

/** The browser's IndexedDB, or undefined where there is none (or reading it throws). */
function defaultFactory(): IDBFactory | undefined {
  try {
    return globalThis.indexedDB;
  } catch {
    return undefined;
  }
}

/**
 * Open (creating if needed) the history database. Rejects where IndexedDB is missing or refuses,
 * e.g. some private-browsing setups: callers treat that as "no history" and carry on.
 */
export function openHistory(factory: IDBFactory | undefined = defaultFactory()): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!factory) {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(THREADS)) {
        const threads = db.createObjectStore(THREADS, { keyPath: ['account', 'id'] });
        threads.createIndex('account', 'account');
        threads.createIndex('lastSeen', 'lastSeen');
      }
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    req.onsuccess = () => {
      const db = req.result;
      // A newer version of the extension wants to upgrade the schema: let it.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('IndexedDB: open failed'));
    req.onblocked = () => reject(new Error('IndexedDB: open blocked'));
  });
}

/** Run `body` in one transaction; resolves to what it returned once the transaction has committed. */
function transact<T>(
  db: IDBDatabase,
  stores: string[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction) => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const fail = () => reject(tx.error ?? new Error('IndexedDB: transaction aborted'));
    tx.onerror = fail;
    tx.onabort = fail;
    let out: T;
    tx.oncomplete = () => resolve(out);
    out = body(tx);
  });
}

/** Read each id's record and write back what `change` makes of it (null/undefined: leave it). */
function update(
  db: IDBDatabase,
  account: string,
  ids: string[],
  change: (prev: HistoryRecord | undefined, id: string) => HistoryRecord | null | undefined,
): Promise<void> {
  if (!ids.length) return Promise.resolve();
  return transact(db, [THREADS], 'readwrite', (tx) => {
    const store = tx.objectStore(THREADS);
    for (const id of ids) {
      const get = store.get([account, id]) as IDBRequest<HistoryRecord | undefined>;
      get.onsuccess = () => {
        const next = change(get.result, id);
        if (next) store.put(next);
      };
    }
  });
}

/** Upsert everything one inbox fetch listed, in one transaction. */
export function recordSeen(db: IDBDatabase, account: string, sightings: Sighting[], now: number): Promise<void> {
  const byId = new Map(sightings.map((s) => [s.id, s]));
  return update(db, account, [...byId.keys()], (prev, id) =>
    mergeSighting(prev, account, byId.get(id) as Sighting, now),
  );
}

/** Fill in details for threads already recorded. Unknown threads are skipped. */
export function recordInfo(db: IDBDatabase, account: string, patches: InfoPatch[]): Promise<void> {
  const byId = new Map(patches.map((p) => [p.id, p]));
  return update(db, account, [...byId.keys()], (prev, id) => prev && mergeInfo(prev, byId.get(id) as InfoPatch));
}

/** Note what the user did with threads already recorded. Unknown threads are skipped. */
export function recordStamp(db: IDBDatabase, account: string, ids: string[], stamp: Stamp, now: number): Promise<void> {
  return update(db, account, [...new Set(ids)], (prev) => prev && applyStamp(prev, stamp, now));
}

/** Every record of one account (unsorted). */
export function loadHistory(db: IDBDatabase, account: string): Promise<HistoryRecord[]> {
  return new Promise((resolve, reject) => {
    const req = db.transaction([THREADS], 'readonly').objectStore(THREADS).index('account').getAll(account);
    req.onsuccess = () => resolve(req.result as HistoryRecord[]);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB: read failed'));
  });
}

export interface HistoryStats {
  /** Threads stored, over all accounts. */
  count: number;
  /** When the least recently seen one was last seen (epoch ms), or null if there are none. */
  oldest: number | null;
}

export function historyStats(db: IDBDatabase): Promise<HistoryStats> {
  return transact(db, [THREADS], 'readonly', (tx) => {
    const stats: HistoryStats = { count: 0, oldest: null };
    const store = tx.objectStore(THREADS);
    const count = store.count();
    count.onsuccess = () => {
      stats.count = count.result;
    };
    const first = store.index('lastSeen').openKeyCursor();
    first.onsuccess = () => {
      if (first.result) stats.oldest = first.result.key as number;
    };
    return stats;
  });
}

/**
 * Retention: delete threads last seen more than `maxAgeMs` ago, then the least recently seen ones
 * beyond `cap`. Resolves to how many were deleted.
 */
export function pruneHistory(
  db: IDBDatabase,
  { maxAgeMs, cap = HISTORY_CAP }: { maxAgeMs: number; cap?: number },
  now: number,
): Promise<number> {
  const removed = { n: 0 };
  return transact(db, [THREADS], 'readwrite', (tx) => {
    const store = tx.objectStore(THREADS);
    const byLastSeen = store.index('lastSeen');
    /** Delete along the index, oldest first, until it ends or `limit` records are gone. */
    const sweep = (range: IDBKeyRange | null, limit: number, then?: () => void) => {
      let left = limit;
      const cursor = byLastSeen.openCursor(range);
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c || left <= 0) {
          then?.();
          return;
        }
        c.delete();
        removed.n++;
        left--;
        c.continue();
      };
    };
    sweep(IDBKeyRange.upperBound(now - maxAgeMs, true), Number.POSITIVE_INFINITY, () => {
      const count = store.count();
      count.onsuccess = () => {
        if (count.result > cap) sweep(null, count.result - cap);
      };
    });
  }).then(() => removed.n);
}

/**
 * Retention on its own, for the background's daily alarm: HistoryService prunes as the inbox
 * records, but with no inbox open (or signed out, when the inbox fetches nothing) only this keeps
 * "kept for N days" true. Opens the database for this alone and closes it again, so a wake-up for
 * the alarm leaves no connection behind. With the history off it does nothing and opens nothing (turning it off deleted it all).
 * Resolves to how many were deleted; rejects where the database can't be opened.
 */
export async function pruneStoredHistory(
  settings: { historyEnabled: boolean; historyDays: unknown },
  now: number,
  factory?: IDBFactory,
): Promise<number> {
  if (!settings.historyEnabled) return 0;
  const db = await openHistory(factory);
  try {
    return await pruneHistory(db, { maxAgeMs: clampDays(settings.historyDays) * DAY_MS }, now);
  } finally {
    db.close();
  }
}

/** Delete everything: all accounts' threads and the remembered account. */
export function clearHistory(db: IDBDatabase): Promise<void> {
  return transact(db, [THREADS, META], 'readwrite', (tx) => {
    tx.objectStore(THREADS).clear();
    tx.objectStore(META).clear();
  });
}

interface AccountEntry {
  /** SHA-256 of the token the login was looked up with (never the token itself). */
  tokenHash: string;
  login: string;
}

/** The login remembered for the token with this hash, if that is the token it was looked up with. */
export function cachedLogin(db: IDBDatabase, tokenHash: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const req = db.transaction([META], 'readonly').objectStore(META).get(ACCOUNT_KEY) as IDBRequest<
      AccountEntry | undefined
    >;
    req.onsuccess = () => resolve(req.result?.tokenHash === tokenHash ? req.result.login : null);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB: read failed'));
  });
}

export function rememberLogin(db: IDBDatabase, tokenHash: string, login: string): Promise<void> {
  return transact(db, [META], 'readwrite', (tx) => {
    tx.objectStore(META).put({ tokenHash, login } satisfies AccountEntry, ACCOUNT_KEY);
  });
}

/** Hex SHA-256 of `text`, or null where WebCrypto is missing. */
export async function sha256(text: string): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}
