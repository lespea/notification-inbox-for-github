import { browser } from 'wxt/browser';

export interface Settings {
  token: string;
  pollMinutes: number;
  /** Redirect github.com/notifications to the inbox. */
  takeover: boolean;
  /** Rows shown per repo before "show N more". */
  repoCap: number;
  openInBackground: boolean;
  markReadOnOpen: boolean;
  showRead: boolean;
}

export const DEFAULTS: Settings = {
  token: '',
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
