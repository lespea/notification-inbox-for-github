// What else the inbox asks of the extension's background, besides its GitHub requests
// (api-relay.ts) and its history (history-relay.ts), and what the background tells the inbox.
//
// The inbox may be drawn in github.com's own page by a content script, which has none of the
// browser APIs below that only extension pages have: opening a tab and checking a permission are
// the background's to do. Those messages can come from a web page's process, so what they ask is
// checked here: a tab opens on github.com (as githubUrl() accepts it) or on the extension's
// settings page, and nothing else.
//
// Nothing here touches the browser, so the unit tests load this file with Node's type stripping
// (hence the `.ts` imports and no TS-only syntax).
import { githubUrl } from './urls.ts';

/** Inbox → background: open a tab. */
export const OPEN_TAB_MESSAGE = 'open-tab';
/** Inbox → background: whether the extension may reach api.github.com (answers true or false). */
export const API_ACCESS_MESSAGE = 'api-access';
/**
 * Background → inbox: the badge poll found that the unread list changed, so a hidden inbox, which
 * doesn't poll, loads.
 */
export const UNREAD_CHANGED_MESSAGE = 'unread-changed';
/** Background → inbox: the toolbar button brought this inbox to the front; it loads. */
export const INBOX_FOCUSED_MESSAGE = 'inbox-focused';
/** Background → a github.com notifications tab: is the inbox drawn here? (Answers true if so.) */
export const INBOX_HERE_MESSAGE = 'inbox-here';
/** An extension page → background: bring an inbox to the front, or open one (the toolbar button's way). */
export const SHOW_INBOX_MESSAGE = 'show-inbox';
/**
 * Background → an inbox drawn in github.com: the stored credentials changed. (The extension's own
 * pages hear it from storage.session, which content scripts can't read.)
 */
export const CREDENTIALS_CHANGED_MESSAGE = 'credentials-changed';

/** Open `url`, a github.com page (in the background when `active` is false), or the settings page. */
// biome-ignore format: one variant per line reads better than a packed union
export type OpenTabMessage =
  | { type: typeof OPEN_TAB_MESSAGE; url: string; active: boolean }
  | { type: typeof OPEN_TAB_MESSAGE; page: 'settings' };

/** What the background opens for an OpenTabMessage. */
export type TabToOpen = { url: string; active: boolean } | { page: 'settings' };

/** Thrown for a message refused here. */
export class TabRefused extends Error {}

/**
 * The tab an open-tab message asks for, from checked fields only; throws TabRefused otherwise. The
 * URL is the normalised one githubUrl() returns, which is what is opened.
 */
export function checkOpenTab(raw: unknown): TabToOpen {
  const m = raw as Record<string, unknown> | null;
  if (typeof m !== 'object' || m === null || m.type !== OPEN_TAB_MESSAGE) {
    throw new TabRefused('Refused by the extension: not a request to open a tab');
  }
  if (m.page === 'settings') return { page: 'settings' };
  const url = githubUrl(m.url);
  if (!url) throw new TabRefused('Refused by the extension: only github.com pages are opened');
  if (typeof m.active !== 'boolean') throw new TabRefused('Refused by the extension: active is not true or false');
  return { url, active: m.active };
}
