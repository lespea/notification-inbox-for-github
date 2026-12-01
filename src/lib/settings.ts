import { browser } from 'wxt/browser';

/**
 * done: GitHub's archive flow. No "mark read" anywhere; the inbox is unread threads plus ones you
 *       opened from here and haven't marked done yet (tracked locally, since GitHub marks a thread
 *       read when you open it and the API can't tell read-but-not-done from done).
 * read: mark-as-read flow; the inbox is unread threads (optionally plus read ones).
 */
export type Workflow = 'done' | 'read';

export interface Settings {
  token: string;
  workflow: Workflow;
  pollMinutes: number;
  /** Redirect github.com/notifications to the inbox. */
  takeover: boolean;
  /** Rows shown per repo before "show N more". */
  repoCap: number;
  openInBackground: boolean;
  /** Read workflow only. */
  markReadOnOpen: boolean;
  /** Read workflow only: also list read notifications (the API can't exclude done ones). */
  showRead: boolean;
}

export const DEFAULTS: Settings = {
  token: '',
  workflow: 'done',
  pollMinutes: 2,
  takeover: true,
  repoCap: 25,
  openInBackground: false,
  markReadOnOpen: true,
  showRead: false,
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
  return browser.tabs.create({ url: browser.runtime.getURL('/options.html') });
}

// ---------------------------------------------------------------- opened-but-not-done (done workflow)

/** thread id -> ms timestamp when opened from the inbox. */
export type OpenedMap = Record<string, number>;

const OPENED_KEY = 'opened';
/** Forget opened threads after this long even if never marked done here (e.g. done on github.com). */
export const OPENED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function getOpened(): Promise<OpenedMap> {
  const { [OPENED_KEY]: v } = await browser.storage.local.get(OPENED_KEY);
  const map = (v ?? {}) as OpenedMap;
  const cutoff = Date.now() - OPENED_TTL_MS;
  return Object.fromEntries(Object.entries(map).filter(([, t]) => t > cutoff));
}

export function setOpened(map: OpenedMap): Promise<void> {
  return browser.storage.local.set({ [OPENED_KEY]: map });
}
