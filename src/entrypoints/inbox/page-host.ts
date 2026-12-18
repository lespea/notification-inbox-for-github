// The inbox as the extension's own page (inbox.html): the document is the inbox's, so everything
// InboxHost asks for is the document's and the window's.
import { onCredentialsChanged } from '../../lib/credentials-changed';
import { hashEntry, type InboxHost, listen } from '../../lib/host';

export function pageHost(): InboxHost {
  return {
    root: document.body,
    visible: () => document.visibilityState !== 'hidden',
    onVisibilityChange: (fn) => listen(document, 'visibilitychange', fn),
    setTitle: (title) => {
      document.title = title;
    },
    onKeydown: (fn) => listen(window, 'keydown', fn),
    scrollToTop: () => window.scrollTo({ top: 0 }),
    // Closing or reloading drops whatever is still to be sent (it lives in this page).
    guardLeaving: (busy) =>
      listen<BeforeUnloadEvent>(window, 'beforeunload', (e) => {
        if (busy()) e.preventDefault();
      }),
    historyEntry: hashEntry(),
    // Extension pages hear it straight from storage.session, which content scripts can't read (an
    // inbox drawn in github.com is told by the background instead).
    onCredentialsChanged,
  };
}
