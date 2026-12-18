// Whether the inbox is drawn in github.com's own notifications page, decided the same way by both
// content scripts: the small one on every github.com page (entrypoints/content.ts), which makes
// sure a visit to /notifications loads the second, and the inbox's own (entrypoints/inpage.content).
//
// The inbox is drawn on https://github.com/notifications (any query, no sub-paths) when the
// takeover setting is on, the tab is not in native mode (`?native=1`, kept per tab), and GitHub is
// signed in there as the account the extension uses. Anywhere else GitHub's page is left as it is.
//
// Nothing here uses the browser's extension APIs (the callers pass in what they read), so the unit
// tests load this file with Node's type stripping.

/** sessionStorage key (github.com's, per tab): GitHub's own page for this tab, not the inbox. */
export const NATIVE_KEY = 'ghni-native';

/**
 * storage.local key: the login of the account the extension uses, lower-cased, or null for none.
 * Written by the background whenever the credentials change and at startup (the login is no secret:
 * GitHub shows it on every page). The content scripts read it, so that a github.com page load needs
 * no word from the background.
 *
 * storage.local is open to github.com's content-script process, so a page that took over that
 * process could write it. All a wrong value can do is have the inbox drawn, or not drawn, in
 * github.com/notifications for the person at this browser: drawing it gives that page nothing it
 * couldn't already ask the background for, and the background decides on its own whose history and
 * which token every request is for. Nothing else reads it.
 */
export const INBOX_LOGIN_KEY = 'inboxLogin';

/** The address the inbox is drawn at, without its query. */
export const INBOX_PAGE = 'https://github.com/notifications';

/**
 * Set on the content scripts' shared global by the inbox's script as it starts. The small script
 * reads it: in a document without the inbox's script, a visit to /notifications must be a full load.
 */
export const UI_SCRIPT_FLAG = '__ghniInboxScript';

/** github.com/notifications itself (any query or hash; not /notifications/… sub-paths). */
export function isInboxUrl(url: { origin: string; pathname: string }): boolean {
  return url.origin === 'https://github.com' && url.pathname.replace(/\/+$/, '') === '/notifications';
}

/** null for anything that isn't a URL string: hrefs and event details come from the page. */
export function parseUrl(href: unknown, base: string): URL | null {
  if (typeof href !== 'string') return null;
  try {
    return new URL(href, base);
  } catch {
    return null;
  }
}

/** `?native=1` puts this tab in native mode (GitHub's own page), `?native=0` takes it out again. */
export function noteNativeMode(search: string, session: Pick<Storage, 'setItem' | 'removeItem'>) {
  const params = new URLSearchParams(search);
  if (params.get('native') === '0') session.removeItem(NATIVE_KEY);
  else if (params.has('native')) session.setItem(NATIVE_KEY, '1');
}

export function isNative(session: Pick<Storage, 'getItem'>): boolean {
  return session.getItem(NATIVE_KEY) === '1';
}

/** Who GitHub's page says is signed in (every page has it in its head), lower-cased; null for nobody. */
export function pageLogin(doc: Pick<Document, 'querySelector'>): string | null {
  return doc.querySelector('meta[name="user-login"]')?.getAttribute('content')?.trim().toLowerCase() || null;
}

/** The decision itself (see the top of this file). */
export function drawsHere(d: { takeover: unknown; native: boolean; account: unknown; page: string | null }): boolean {
  return (
    d.takeover !== false &&
    !d.native &&
    typeof d.account === 'string' &&
    d.account !== '' &&
    d.page !== null &&
    d.account.toLowerCase() === d.page
  );
}

/** What the decision reads from storage.local, with the defaults for a key not stored. */
export const DEFAULTS_FOR_DECISION: Record<string, unknown> = { takeover: true, [INBOX_LOGIN_KEY]: null };
