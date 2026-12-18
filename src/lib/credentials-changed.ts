// How the extension's contexts hear that the stored credentials changed. A module of its own so
// that the inbox, which only listens, doesn't take in the credentials database (session.ts).
import { browser } from 'wxt/browser';

/**
 * The storage.session key that tells the other contexts the credentials have changed. It holds no
 * credential, only a value that differs every time. storage.session is kept in memory, and unlike
 * storage.local it is not open to content scripts.
 */
const CHANGED = 'credentialsChanged';

/** Tell every context (this one included) that the stored credentials have just changed. */
export function announceCredentialsChanged(): Promise<void> {
  return browser.storage.session.set({ [CHANGED]: `${Date.now()}-${Math.random()}` });
}

/**
 * Call `fn` whenever the stored credentials change, whichever context changed them (this one
 * included): signed in or out, a token saved or removed, a sign-in renewed or lapsed. Returns the
 * function that stops it.
 */
export function onCredentialsChanged(fn: () => void): () => void {
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area === 'session' && CHANGED in changes) fn();
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}
