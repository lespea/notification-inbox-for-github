// Runs on every github.com page, and stays small: it only sees to it that the inbox's own script
// (inpage.content) gets to run where the inbox is drawn. That script is only loaded with a document
// that starts on github.com/notifications, but GitHub moves between its pages without loading a
// new document (Turbo, its own history entries). So where the inbox would be drawn (lib/inpage.ts
// decides) and this document has no inbox script:
//   - a click on a link to /notifications, and GitHub's own visit to it (the bell, `g n`), become a
//     full load of that address;
//   - arriving there anyway (Back / Forward through GitHub's in-page history) reloads the page.
// Everything else, GitHub does as usual. `?native=1` gives a tab GitHub's own page for the rest of
// its session (`?native=0` undoes it).
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import {
  DEFAULTS_FOR_DECISION,
  drawsHere,
  INBOX_LOGIN_KEY,
  isInboxUrl,
  isNative,
  noteNativeMode,
  pageLogin,
  parseUrl,
  UI_SCRIPT_FLAG,
} from '../lib/inpage';

/** sessionStorage key: the last reload this script did (address and time), so it can't repeat. */
const RELOADED_KEY = 'ghni-reloaded';
/** A reload into the inbox that is followed by another one this soon didn't work: no more. */
const RELOAD_GUARD_MS = 10_000;

export default defineContentScript({
  matches: ['https://github.com/*'],
  runAt: 'document_start',
  main() {
    noteNativeMode(location.search, sessionStorage);

    // Read once, then kept up to date: a page load must not wait on the extension for this.
    const stored: Record<string, unknown> = { ...DEFAULTS_FOR_DECISION };
    const known = browser.storage.local.get(DEFAULTS_FOR_DECISION).then((v) => Object.assign(stored, v));
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      for (const key of Object.keys(DEFAULTS_FOR_DECISION)) if (key in changes) stored[key] = changes[key].newValue;
    });

    /** The inbox's script is in this document: it handles /notifications from here on. */
    const uiScript = () => (globalThis as Record<string, unknown>)[UI_SCRIPT_FLAG] === true;
    /** `url` is where the inbox would be drawn, and this document can't draw it. */
    const needsLoad = (url: URL | null): url is URL =>
      url !== null &&
      isInboxUrl(url) &&
      !uiScript() &&
      drawsHere({
        takeover: stored.takeover,
        native: isNative(sessionStorage),
        account: stored[INBOX_LOGIN_KEY],
        page: pageLogin(document),
      });

    document.addEventListener(
      'click',
      (e) => {
        // A modifier or middle click opens a new tab, which is a full load already.
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
        if (!a || (a.target && a.target !== '_self')) return;
        const url = parseUrl(a.href, location.href);
        if (!needsLoad(url)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        location.assign(url.href);
      },
      true,
    );

    // GitHub's own visits (the `g n` shortcut, its links). The event comes from page script; in
    // Firefox its detail may need unwrapping. The detail is whatever the page put there: reading
    // it may throw, and it may not hold a URL at all.
    document.addEventListener('turbo:before-visit', (e) => {
      const ev = e as CustomEvent<{ url?: unknown }> & { wrappedJSObject?: { detail?: { url?: unknown } } };
      let url: URL | null;
      try {
        url = parseUrl(ev.detail?.url ?? ev.wrappedJSObject?.detail?.url, location.href);
      } catch {
        return;
      }
      if (!needsLoad(url)) return;
      e.preventDefault();
      location.assign(url.href);
    });

    // Already there, in a document that started elsewhere. A reload brings the inbox's script (its
    // match pattern covers every address isInboxUrl() accepts), which sets UI_SCRIPT_FLAG first
    // thing, so the reloaded document doesn't come back here. Should it anyway (the script failed
    // to load), the guard below allows one reload per address in ten seconds: never a loop.
    const arrived = async () => {
      await known;
      if (!needsLoad(new URL(location.href))) return;
      const last = sessionStorage.getItem(RELOADED_KEY)?.split(' ');
      if (last?.[0] === location.href && Date.now() - Number(last[1]) < RELOAD_GUARD_MS) return;
      sessionStorage.setItem(RELOADED_KEY, `${location.href} ${Date.now()}`);
      location.reload();
    };
    document.addEventListener('turbo:load', arrived);
    window.addEventListener('popstate', arrived);
  },
});
