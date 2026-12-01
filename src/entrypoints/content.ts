// Runs on github.com: sends /notifications (direct loads, bell clicks, `g n` hotkey) to the inbox.
// Visit https://github.com/notifications?native=1 to use GitHub's page for the rest of that tab's
// session (?native=0 turns the redirect back on).
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';

const NATIVE_KEY = 'ghni-native';

export default defineContentScript({
  matches: ['https://github.com/*'],
  runAt: 'document_start',
  async main() {
    const params = new URLSearchParams(location.search);
    if (params.get('native') === '0') sessionStorage.removeItem(NATIVE_KEY);
    else if (params.has('native')) sessionStorage.setItem(NATIVE_KEY, '1');

    const isNative = () => sessionStorage.getItem(NATIVE_KEY) === '1';
    const isInbox = (url: URL) =>
      url.origin === location.origin && url.pathname.replace(/\/+$/, '') === '/notifications';
    /** null for anything that isn't a URL string: hrefs and event details come from the page. */
    const parseUrl = (href: unknown): URL | null => {
      if (typeof href !== 'string') return null;
      try {
        return new URL(href, location.href);
      } catch {
        return null;
      }
    };
    // replace: the inbox takes over the tab's current history entry (see checkHere).
    const go = (opts: { newTab?: boolean; replace?: boolean } = {}) =>
      browser.runtime.sendMessage({ type: 'open-inbox', ...opts });

    const { takeover } = await browser.storage.local.get({ takeover: true });
    if (!takeover) return;

    // The tab is already on /notifications (direct load, or Turbo / history got there). Replace
    // that history entry: left in place, Back from the inbox would land on it and redirect again.
    // Not for the handlers below, where the current page is one the user should be able to go back to.
    const checkHere = () => {
      if (!isNative() && isInbox(new URL(location.href))) {
        window.stop();
        go({ replace: true });
      }
    };
    checkHere();

    document.addEventListener(
      'click',
      (e) => {
        if (isNative() || e.button !== 0) return;
        const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
        if (!a) return;
        const url = parseUrl(a.href);
        if (!url || !isInbox(url)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        // A new tab only for a real user click. Page script can dispatch clicks with any modifier
        // keys set, and must not be able to open tabs that way: those redirect this tab instead.
        go({ newTab: e.isTrusted && (e.ctrlKey || e.metaKey || e.shiftKey) });
      },
      true,
    );

    // Turbo-driven navigations (keyboard shortcut `g n`, history).
    document.addEventListener('turbo:before-visit', (e) => {
      if (isNative()) return;
      // The event comes from page script; in Firefox its detail may need unwrapping. The detail is
      // whatever the page put there: reading it may throw, and it may not hold a URL at all.
      const ev = e as CustomEvent<{ url?: unknown }> & { wrappedJSObject?: { detail?: { url?: unknown } } };
      let url: URL | null;
      try {
        url = parseUrl(ev.detail?.url ?? ev.wrappedJSObject?.detail?.url);
      } catch {
        return;
      }
      if (url && isInbox(url)) {
        e.preventDefault();
        go();
      }
    });
    document.addEventListener('turbo:load', checkHere);
    window.addEventListener('popstate', checkHere);
  },
});
