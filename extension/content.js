// Runs on github.com: sends /notifications (direct loads, bell clicks, `g n` hotkey) to the inbox.
// Visit https://github.com/notifications?native=1 to use GitHub's page for the rest of that tab's
// session (?native=0 turns the redirect back on).
(() => {
  const NATIVE_KEY = 'ghni-native';
  const params = new URLSearchParams(location.search);
  if (params.get('native') === '0') sessionStorage.removeItem(NATIVE_KEY);
  else if (params.has('native')) sessionStorage.setItem(NATIVE_KEY, '1');

  const isNative = () => sessionStorage.getItem(NATIVE_KEY) === '1';
  const isInbox = (url) => url.origin === location.origin && url.pathname.replace(/\/+$/, '') === '/notifications';
  const go = (newTab = false) => browser.runtime.sendMessage({ type: 'open-inbox', newTab });

  browser.storage.local.get({ takeover: true }).then(({ takeover }) => {
    if (!takeover) return;

    const checkHere = () => {
      if (!isNative() && isInbox(new URL(location.href))) {
        window.stop();
        go();
      }
    };
    checkHere();

    document.addEventListener(
      'click',
      (e) => {
        if (isNative() || e.button !== 0) return;
        const a = e.target.closest?.('a[href]');
        if (!a) return;
        let url;
        try {
          url = new URL(a.href, location.href);
        } catch {
          return;
        }
        if (!isInbox(url)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        go(e.ctrlKey || e.metaKey || e.shiftKey);
      },
      true,
    );

    // Turbo-driven navigations (keyboard shortcut `g n`, history).
    document.addEventListener('turbo:before-visit', (e) => {
      if (isNative()) return;
      const detail = e.detail ?? e.wrappedJSObject?.detail;
      const href = detail?.url;
      if (!href) return;
      if (isInbox(new URL(href, location.href))) {
        e.preventDefault();
        go();
      }
    });
    document.addEventListener('turbo:load', checkHere);
    window.addEventListener('popstate', checkHere);
  });
})();
