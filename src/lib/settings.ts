import { browser } from 'wxt/browser';
import { isThreadId } from './api';

/**
 * done: GitHub's archive flow. No "mark read" anywhere; the inbox is unread threads plus ones you
 *       opened from here and haven't marked done yet (tracked locally, since GitHub marks a thread
 *       read when you open it and the API can't tell read-but-not-done from done).
 * read: mark-as-read flow; the inbox is unread threads (optionally plus read ones).
 */
export type Workflow = 'done' | 'read';

/**
 * The order of the list. latest: repos and their rows by newest activity. name: repos A to Z, rows
 * newest first. updates: repos by how many notifications they have, rows by how much is new in them.
 */
export type Sort = 'latest' | 'name' | 'updates';

/** Everything in storage.local but the per-thread keys below. The credentials are not here: see session.ts. */
export interface Settings {
  workflow: Workflow;
  pollMinutes: number;
  /** Draw the inbox in github.com/notifications (where GitHub is signed in as the same account). */
  takeover: boolean;
  sort: Sort;
  /** Rows shown per repo before "show N more". */
  repoCap: number;
  openInBackground: boolean;
  /** Read workflow only. */
  markReadOnOpen: boolean;
  /** Read workflow only: also list read notifications (the API can't exclude done ones). */
  showRead: boolean;
  /** Keep a local, searchable history of every notification the inbox lists (src/lib/history.ts). */
  historyEnabled: boolean;
  /** Days a thread stays in the history after the inbox last listed it. */
  historyDays: number;
}

export const DEFAULTS: Settings = {
  workflow: 'done',
  pollMinutes: 2,
  takeover: true,
  sort: 'latest',
  repoCap: 25,
  openInBackground: false,
  markReadOnOpen: true,
  showRead: false,
  historyEnabled: true,
  historyDays: 365,
};

export async function getSettings(): Promise<Settings> {
  const stored = await browser.storage.local.get(DEFAULTS as unknown as Record<string, unknown>);
  return { ...DEFAULTS, ...(stored as Partial<Settings>) };
}

export function setSettings(patch: Partial<Settings>): Promise<void> {
  return browser.storage.local.set(patch);
}

export function inboxUrl(): string {
  return browser.runtime.getURL('/inbox.html');
}

/**
 * Settings as a full tab. (runtime.openOptionsPage() would open the small embedded copy in
 * about:addons, where Firefox shows the options page under the add-on's Preferences tab.)
 */
export function openSettingsTab() {
  return browser.tabs.create({ url: settingsUrl() });
}

export function settingsUrl(): string {
  return browser.runtime.getURL('/options.html');
}

// ---------------------------------------------------------------- opened-but-not-done (done workflow)

/** thread id -> ms timestamp when opened from the inbox. */
export type OpenedMap = Record<string, number>;

/**
 * Each opened thread has its own storage key, `opened:<thread id>` -> timestamp. Several inbox tabs
 * are routine, and with one key per thread they add and forget threads without rewriting (and
 * clobbering) a shared map, and hear of each other's changes key by key through storage.onChanged.
 */
const OPENED_PREFIX = 'opened:';
/** Older versions kept the whole map under this one key; loadOpened() converts it. */
const LEGACY_OPENED_KEY = 'opened';
/** Forget opened threads after this long even if never marked done here (e.g. done on github.com). */
export const OPENED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const openedKey = (id: string) => OPENED_PREFIX + id;
const isFresh = (at: unknown): at is number => typeof at === 'number' && at > Date.now() - OPENED_TTL_MS;

// storage.local is open to the script the extension runs in github.com pages, and the ids in these
// keys end up in API paths. So a key is only taken for a thread if its id looks like one
// (isThreadId): anything else is deleted when the keys are loaded, and ignored when it changes.

/**
 * The opened threads. Also tidies storage: expired entries are deleted, and a legacy map is split
 * into per-thread keys (never replacing a newer per-thread entry) and then removed.
 */
export async function loadOpened(): Promise<OpenedMap> {
  const all = await browser.storage.local.get(null);
  const map: OpenedMap = {};
  const remove = new Set<string>();
  for (const [key, at] of Object.entries(all)) {
    if (!key.startsWith(OPENED_PREFIX)) continue;
    const id = key.slice(OPENED_PREFIX.length);
    if (isThreadId(id) && isFresh(at)) map[id] = at;
    else remove.add(key);
  }
  if (LEGACY_OPENED_KEY in all) {
    const legacy: unknown = all[LEGACY_OPENED_KEY];
    const migrated: Record<string, number> = {};
    for (const [id, at] of Object.entries(legacy && typeof legacy === 'object' ? legacy : {})) {
      if (!isThreadId(id) || !isFresh(at) || at <= (map[id] ?? 0)) continue;
      map[id] = at;
      migrated[openedKey(id)] = at;
      remove.delete(openedKey(id));
    }
    if (Object.keys(migrated).length) await browser.storage.local.set(migrated);
    remove.add(LEGACY_OPENED_KEY);
  }
  if (remove.size) await browser.storage.local.remove([...remove]);
  return map;
}

/** Remember a thread as opened. Writes only its own key. */
export function addOpened(id: string, at: number): Promise<void> {
  return browser.storage.local.set({ [openedKey(id)]: at });
}

/** Forget opened threads. Removes only their own keys. */
export function removeOpened(ids: string[]): Promise<void> {
  return browser.storage.local.remove(ids.map(openedKey));
}

/** An opened thread changed in storage: `at` is its new timestamp, or undefined if it was forgotten. */
export interface OpenedChange {
  id: string;
  at?: number;
}

/** The opened-thread changes in a storage.onChanged event (empty if it has none). */
export function openedChanges(changes: Record<string, { newValue?: unknown }>): OpenedChange[] {
  return threadChanges(changes, OPENED_PREFIX);
}

function threadChanges(changes: Record<string, { newValue?: unknown }>, prefix: string): OpenedChange[] {
  return Object.entries(changes)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, { newValue }]) => ({
      id: key.slice(prefix.length),
      at: typeof newValue === 'number' ? newValue : undefined,
    }))
    .filter(({ id }) => isThreadId(id));
}

// ---------------------------------------------------------------- restored (both workflows)

/**
 * Threads put back into the inbox (Undo after Done / Unsubscribe, or "Restore to inbox" in the
 * history), listed read or not until they are marked done: `restored:<thread id>` -> ms timestamp,
 * one key per thread like the opened ones. Kept apart from those because the read workflow lists
 * restored threads but not opened ones. Same expiry as opened threads.
 */
const RESTORED_PREFIX = 'restored:';

/** The restored threads; expired entries are deleted from storage. */
export async function loadRestored(): Promise<OpenedMap> {
  const all = await browser.storage.local.get(null);
  const map: OpenedMap = {};
  const expired: string[] = [];
  for (const [key, at] of Object.entries(all)) {
    if (!key.startsWith(RESTORED_PREFIX)) continue;
    const id = key.slice(RESTORED_PREFIX.length);
    if (isThreadId(id) && isFresh(at)) map[id] = at;
    else expired.push(key);
  }
  if (expired.length) await browser.storage.local.remove(expired);
  return map;
}

export function addRestored(ids: string[], at: number): Promise<void> {
  return browser.storage.local.set(Object.fromEntries(ids.map((id) => [RESTORED_PREFIX + id, at])));
}

export function removeRestored(ids: string[]): Promise<void> {
  return browser.storage.local.remove(ids.map((id) => RESTORED_PREFIX + id));
}

/** The restored-thread changes in a storage.onChanged event, like openedChanges(). */
export function restoredChanges(changes: Record<string, { newValue?: unknown }>): OpenedChange[] {
  return threadChanges(changes, RESTORED_PREFIX);
}
