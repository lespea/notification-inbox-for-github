// Where the inbox is drawn. The same UI (inbox/App.svelte and everything under it) has two hosts:
// the extension's own page, inbox.html, which it has to itself (inbox/page-host.ts), and
// github.com's notifications page, where a content script draws it in a shadow root under GitHub's
// header (inpage.content/in-page.ts).
// Everything the UI would otherwise take from the document it assumes it owns comes from here, so
// that it runs unchanged in either: the element it is drawn in, whether it can be seen, the tab's
// title, the keyboard, leaving the page, the History view's place in the tab's history, and the
// background's word that the credentials changed.
//
// What the UI needs from the browser that a content script has too (runtime messages,
// storage.local) it uses directly; what only extension pages have (opening tabs, permissions) it
// asks the background for (inbox-api.ts).

export interface InboxHost {
  /**
   * The element the app is mounted in. The rows are looked up in it (not in `document`, which in a
   * shadow root doesn't see them), and the custom properties the app sets are set on it.
   */
  readonly root: HTMLElement;
  /** Whether the inbox can be seen now: its tab is in front (and, in a page, it is drawn). */
  visible(): boolean;
  /** Call `fn` whenever visible() may have changed. Returns the function that stops it. */
  onVisibilityChange(fn: () => void): () => void;
  /** Show `title` where the tab's title is the inbox's to set; a host that doesn't own it ignores it. */
  setTitle(title: string): void;
  /**
   * Call `fn` for every key pressed while the inbox has the page (wherever the focus is: the
   * shortcuts work with nothing focused). Read the element typed in with keyTarget(), not
   * `e.target`: from outside a shadow root that is the root's host. Returns the function that stops it.
   */
  onKeydown(fn: (e: KeyboardEvent) => void): () => void;
  /** Scroll the top of the inbox into view (the extension's page: the page's top). */
  scrollToTop(): void;
  /** Ask before the page is left (closed, reloaded) while `busy()` is true. Returns the function that stops it. */
  guardLeaving(busy: () => boolean): () => void;
  /** The History view's entry in the tab's history. */
  readonly historyEntry: HistoryEntry;
  /**
   * Call `fn` whenever the stored credentials change, from any of the extension's contexts: signed
   * in or out, a token saved or removed, a sign-in renewed or lapsed. Returns the function that stops it.
   */
  onCredentialsChanged(fn: () => void): () => void;
}

/**
 * The History view has its own entry in the tab's history, so the browser's Back button leaves it
 * like any other page, Forward returns to it, and a reload stays on it.
 */
export interface HistoryEntry {
  /** Whether the address is the History view's. */
  current(): boolean;
  /** Add the entry and go to it. */
  enter(): void;
  /** Leave it: back out of the entry enter() added, or (opened on it) drop it from the address. */
  leave(): void;
  /** Call `fn` when Back / Forward moved between entries. Returns the function that stops it. */
  onChange(fn: () => void): () => void;
}

let current: InboxHost | null = null;

/** Set by the entry point before the app is mounted. */
export function setHost(h: InboxHost) {
  current = h;
}

/** Where the inbox is drawn (see InboxHost). */
export function host(): InboxHost {
  if (!current) throw new Error('The inbox has no host: setHost() comes before the app is mounted');
  return current;
}

/**
 * The element a key was typed in. Inside a shadow root `e.target`, as seen from the window, is the
 * root's host; the path the event took starts at the element itself (open shadow roots only).
 */
export function keyTarget(e: Event): EventTarget | null {
  return e.composedPath()[0] ?? e.target;
}

/** `target.addEventListener(type, fn)`, returning the function that removes it. */
export function listen<E extends Event>(target: EventTarget, type: string, fn: (e: E) => void): () => void {
  const l = fn as EventListener;
  target.addEventListener(type, l);
  return () => target.removeEventListener(type, l);
}

/**
 * A HistoryEntry kept in the address's hash (`#history`), for a page whose history is its own.
 * `OWN_ENTRY` marks the entry enter() pushed, so leave() knows whether Back goes to the inbox.
 */
export function hashEntry(win: Window = window, hash = '#history'): HistoryEntry {
  const OWN_ENTRY = 'ghniHistoryView';
  return {
    current: () => win.location.hash === hash,
    enter: () => win.history.pushState({ [OWN_ENTRY]: true }, '', hash),
    leave: () => {
      if ((win.history.state as Record<string, unknown> | null)?.[OWN_ENTRY]) win.history.back();
      else win.history.replaceState(null, '', win.location.pathname + win.location.search);
    },
    onChange: (fn) => listen(win, 'popstate', fn),
  };
}
