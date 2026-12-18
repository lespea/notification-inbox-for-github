// The inbox drawn in github.com/notifications itself: the InboxHost for App.svelte there, and the
// work of keeping GitHub's page and the inbox apart.
//
// GitHub's list is hidden at once (before anything is awaited: on the real site it was otherwise
// drawn first), and shown again if the inbox isn't drawn after all (lib/inpage.ts decides). The
// inbox goes in a shadow root placed right before GitHub's <main>, as its sibling, so GitHub's
// header stays above it and its stylesheet and ours keep apart. <main> stays hidden and is emptied:
// GitHub's script fires the elements in it that carry keyboard shortcuts (`e` is Done) whether or
// not they can be seen.
//
// The app is mounted once and lives as long as the document. GitHub changes pages without loading
// a new document (Turbo), so the element is taken out when the address leaves /notifications (the
// inbox is then not visible, and doesn't poll), and put back, with everything in it as it was,
// when it returns. When the page replaces its body under it (a Turbo render), the same element
// goes back before the new <main> in the same turn, before anything is drawn.
import { mount } from 'svelte';
import { browser } from 'wxt/browser';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import { createShadowRootUi, type ShadowRootContentScriptUi } from 'wxt/utils/content-script-ui/shadow-root';
import { type HistoryEntry, hashEntry, type InboxHost, listen, setHost } from '../../lib/host';
import { CREDENTIALS_CHANGED_MESSAGE, INBOX_HERE_MESSAGE } from '../../lib/inbox-relay';
import {
  DEFAULTS_FOR_DECISION,
  drawsHere,
  INBOX_LOGIN_KEY,
  isInboxUrl,
  isNative,
  pageLogin,
  parseUrl,
  UI_SCRIPT_FLAG,
} from '../../lib/inpage';
import App from '../inbox/App.svelte';

/** The element the shadow root hangs on. */
const HOST_TAG = 'ghni-inbox';
/** On <html> while GitHub's list is hidden. */
const HIDDEN = 'ghni-inpage';
/** GitHub's chord prefix (`g n`, `g d`, `g p`…): it and the key after it are GitHub's. */
const CHORD_MS = 1500;
/** A visit to /notifications that hasn't arrived by then never will (cancelled, failed). */
const ARRIVAL_MS = 10_000;

/** An element keys are typed into. */
const isField = (t: EventTarget | undefined) =>
  t instanceof HTMLElement && (t.matches('input, textarea, select') || t.isContentEditable);

type State = 'deciding' | 'declined' | 'drawn' | 'given-back';

export class InPage implements InboxHost {
  root!: HTMLElement;
  readonly historyEntry: HistoryEntry = hashEntry(window);

  readonly #ctx: ContentScriptContext;
  #state: State = 'deciding';
  #ui: ShadowRootContentScriptUi<ReturnType<typeof mount>> | undefined;
  /** The element is in the page, on /notifications. */
  #attached = false;
  #stored: Record<string, unknown> = { ...DEFAULTS_FOR_DECISION };
  #title = '';
  readonly #keyFns = new Set<(e: KeyboardEvent) => void>();
  readonly #visibilityFns = new Set<() => void>();
  /** When `g` was pressed, for GitHub's chords. */
  #gAt = Number.NEGATIVE_INFINITY;
  /** GitHub is on its way to /notifications in this document... */
  #arriving = false;
  /** ...and is drawing it. The address may still be the previous page's at that point. */
  #rendering = false;
  #arrivalTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #style = document.createElement('style');

  constructor(ctx: ContentScriptContext) {
    this.#ctx = ctx;
    this.#style.textContent = `html.${HIDDEN} main { display: none !important; }`;
  }

  /** At document_start: what must be in place before the page's own script runs, then the decision. */
  start() {
    // This document handles /notifications itself from now on (see entrypoints/content.ts).
    (globalThis as Record<string, unknown>)[UI_SCRIPT_FLAG] = true;
    if (this.#here() && !isNative(sessionStorage)) this.#hideList();
    // Ahead of every listener of the page's: capturing, on the window, registered before its script runs.
    window.addEventListener('keydown', (e) => this.#onKey(e), true);
    this.#followNavigation();
    browser.runtime.onMessage.addListener((msg, sender) => {
      // The background asks whether an inbox is here, to bring it to the front (the toolbar button).
      if (!sender.tab && (msg as { type?: unknown } | null)?.type === INBOX_HERE_MESSAGE && this.#attached) {
        return Promise.resolve(true);
      }
    });
    this.#decide().catch((e) => {
      console.warn('inbox: could not be drawn here', e);
      this.#state = 'declined';
      this.#showList();
    });
  }

  // ---------------------------------------------------------------- InboxHost

  visible() {
    return this.#attached && document.visibilityState !== 'hidden';
  }

  onVisibilityChange(fn: () => void) {
    this.#visibilityFns.add(fn);
    const off = listen(document, 'visibilitychange', fn);
    return () => {
      this.#visibilityFns.delete(fn);
      off();
    };
  }

  /** GitHub's own <title> says "Notifications"; the inbox's adds the count, while it is shown. */
  setTitle(title: string) {
    this.#title = title;
    if (this.#attached) document.title = title;
  }

  onKeydown(fn: (e: KeyboardEvent) => void) {
    this.#keyFns.add(fn);
    return () => this.#keyFns.delete(fn);
  }

  scrollToTop() {
    this.#ui?.shadowHost.scrollIntoView({ block: 'start' });
  }

  /** Requests still being sent live in this script: a real unload (close, reload, another site) asks first. */
  guardLeaving(busy: () => boolean) {
    return listen<BeforeUnloadEvent>(window, 'beforeunload', (e) => {
      if (busy()) e.preventDefault();
    });
  }

  /** The extension's pages hear it from storage.session; here the background says so (a tab message). */
  onCredentialsChanged(fn: () => void) {
    const l = (msg: unknown, sender: { tab?: unknown }) => {
      if (!sender.tab && (msg as { type?: unknown } | null)?.type === CREDENTIALS_CHANGED_MESSAGE) fn();
    };
    browser.runtime.onMessage.addListener(l);
    return () => browser.runtime.onMessage.removeListener(l);
  }

  // ---------------------------------------------------------------- deciding

  #decision() {
    return drawsHere({
      takeover: this.#stored.takeover,
      native: isNative(sessionStorage),
      account: this.#stored[INBOX_LOGIN_KEY],
      page: pageLogin(document),
    });
  }

  async #decide() {
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let changed = false;
      for (const key of Object.keys(DEFAULTS_FOR_DECISION)) {
        if (!(key in changes)) continue;
        this.#stored[key] = changes[key].newValue;
        changed = true;
      }
      if (changed && this.#state === 'drawn' && !this.#decision()) this.#giveBack();
    });
    const [stored] = await Promise.all([browser.storage.local.get(DEFAULTS_FOR_DECISION), headParsed()]);
    Object.assign(this.#stored, stored);
    // Declined, the list is shown again in #sync; and decided again on a later arrival in this document.
    this.#state = this.#decision() ? 'drawn' : 'declined';
    new MutationObserver(() => this.#sync()).observe(document, { childList: true, subtree: true });
    this.#sync();
  }

  /**
   * Signed out, another account, or takeover turned off while the inbox is drawn: GitHub's page
   * again. Its list was emptied, so here that is a reload; elsewhere in the document the inbox is
   * just not put back, and the next visit to /notifications is a full load again (content.ts).
   */
  #giveBack() {
    this.#state = 'given-back';
    (globalThis as Record<string, unknown>)[UI_SCRIPT_FLAG] = false;
    if (this.#here()) {
      location.reload();
      return;
    }
    this.#ui?.shadowHost.remove();
    this.#setAttached(false);
  }

  // ---------------------------------------------------------------- the page

  /** On /notifications, or on the way there (see #rendering). */
  #here() {
    return this.#rendering || isInboxUrl(location);
  }

  #hideList() {
    document.documentElement.classList.add(HIDDEN);
    if (!this.#style.isConnected) (document.head ?? document.documentElement).append(this.#style);
  }

  #showList() {
    document.documentElement.classList.remove(HIDDEN);
  }

  /** Put the page and the inbox in the state the address calls for. Runs on every change to the page. */
  #sync() {
    const here = this.#here();
    if (this.#state === 'given-back') {
      if (!here) this.#showList();
      return;
    }
    if (this.#state === 'deciding') return;
    if (!here) {
      this.#showList();
      this.#ui?.shadowHost.remove();
      this.#setAttached(false);
      return;
    }
    if (this.#state === 'declined') {
      // Arriving again in this document (GitHub's own navigation): decide again; it may have changed.
      if (!this.#decision()) {
        this.#showList();
        return;
      }
      this.#state = 'drawn';
    }
    this.#hideList();
    const main = document.querySelector('main');
    const parsed = document.readyState !== 'loading';
    if (!main) {
      // No <main> in a parsed document: not the page this was made for. GitHub's page, as it is.
      if (parsed && !this.#ui?.mounted) {
        this.#state = 'declined';
        this.#showList();
      }
      return;
    }
    if (!this.#ui) {
      this.#create();
      return;
    }
    const host = this.#ui.shadowHost;
    // Copies of the element that the page kept in a snapshot of itself (Turbo's cache): empty.
    for (const stale of document.querySelectorAll(HOST_TAG)) if (stale !== host) stale.remove();
    if (!this.#ui.mounted) {
      try {
        this.#ui.mount();
      } catch (e) {
        this.#failed(e);
        return;
      }
    } else if (host.nextElementSibling !== main || !host.isConnected) main.before(host);
    if (parsed && main.firstChild) main.replaceChildren();
    this.#setAttached(true);
  }

  #creating = false;
  #create() {
    if (this.#creating) return;
    this.#creating = true;
    createShadowRootUi(this.#ctx, {
      name: HOST_TAG,
      position: 'inline',
      anchor: () => document.querySelector('main'),
      append: 'before',
      css: ':host { display: block !important; }',
      onMount: (container) => {
        container.setAttribute('data-inbox-root', '');
        this.root = container;
        this.#followTheme();
        setHost(this);
        return mount(App, { target: container });
      },
    }).then(
      (ui) => {
        this.#ui = ui;
        // Typing in the inbox's fields is not GitHub's business: its shortcuts listen on the document,
        // where a key typed in here would look like one pressed on a plain element. Those keys are the
        // inbox's (#onKey) after the field's own handlers have had them.
        for (const type of ['keydown', 'keyup', 'keypress'] as const) {
          ui.shadowHost.addEventListener(type, (e) => {
            if (!isField(e.composedPath()[0])) return;
            if (type === 'keydown') this.#deliver(e as KeyboardEvent);
            e.stopPropagation();
          });
        }
        this.#sync();
      },
      (e) => this.#failed(e),
    );
  }

  /**
   * The inbox could not be made or mounted (its stylesheet didn't load, the app threw). GitHub's
   * list is still whole at this point (it is emptied only after a mount that worked): show it,
   * rather than leave the page blank under GitHub's header.
   */
  #failed(e: unknown) {
    console.warn('inbox: could not be drawn here', e);
    this.#state = 'declined';
    this.#ui?.shadowHost.remove();
    this.#ui = undefined;
    this.#creating = true; // not tried again in this document
    this.#showList();
  }

  #setAttached(attached: boolean) {
    if (attached === this.#attached) return;
    this.#attached = attached;
    if (attached && this.#title) document.title = this.#title;
    for (const fn of this.#visibilityFns) fn();
  }

  /** GitHub's theme (light, dark, or the OS's when it says auto), not the OS's alone. */
  #followTheme() {
    const html = document.documentElement;
    const dark = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const mode = html.getAttribute('data-color-mode');
      this.root.dataset.colorMode = mode === 'dark' || (mode !== 'light' && dark.matches) ? 'dark' : 'light';
    };
    apply();
    new MutationObserver(apply).observe(html, { attributes: true, attributeFilter: ['data-color-mode'] });
    dark.addEventListener('change', apply);
  }

  /**
   * GitHub's own visits to /notifications in this document: its list is hidden from the moment the
   * new page is drawn, and the inbox goes in before it in the same turn (#sync, from the
   * MutationObserver). Leaving, and Back / Forward, show up as changes to the page and the address.
   */
  #followNavigation() {
    const visiting = (e: Event) => {
      const ev = e as CustomEvent<{ url?: unknown }> & { wrappedJSObject?: { detail?: { url?: unknown } } };
      let url: URL | null = null;
      try {
        url = parseUrl(ev.detail?.url ?? ev.wrappedJSObject?.detail?.url, location.href);
      } catch {}
      this.#arriving = url !== null && isInboxUrl(url);
      clearTimeout(this.#arrivalTimer);
      if (this.#arriving) {
        this.#arrivalTimer = setTimeout(() => {
          this.#arriving = this.#rendering = false;
          this.#sync();
        }, ARRIVAL_MS);
      }
    };
    document.addEventListener('turbo:before-visit', visiting);
    document.addEventListener('turbo:visit', visiting);
    document.addEventListener('turbo:before-render', () => {
      if (!this.#arriving) return;
      this.#rendering = true;
      if (this.#state === 'drawn') this.#hideList();
    });
    document.addEventListener('turbo:load', () => {
      this.#arriving = this.#rendering = false;
      this.#sync();
    });
    for (const type of ['popstate', 'pageshow']) window.addEventListener(type, () => this.#sync());
    // The parser's last addition to <main> may come before the document says it is parsed.
    document.addEventListener('DOMContentLoaded', () => this.#sync());
  }

  // ---------------------------------------------------------------- keys

  /**
   * Every key, before the page's listeners. The inbox gets it when the focus is in the inbox or on
   * nothing; one typed in GitHub's own fields, menus or dialogs is GitHub's and isn't delivered.
   * A key the inbox handled (it prevented the default) goes no further. Keys typed in the inbox's
   * fields are delivered at the shadow root's host instead (#create), after the field's own handlers.
   */
  #onKey(e: KeyboardEvent) {
    if (!this.#attached || !this.#ui) return;
    const path = e.composedPath();
    const target = path[0];
    const inside = path.includes(this.#ui.shadowHost);
    if (inside && isField(target)) return;
    const nothing =
      target === document.body || target === document.documentElement || target === document || target === window;
    if (!inside && !nothing) return;
    if (this.#githubChord(e)) return;
    this.#deliver(e);
    if (e.defaultPrevented) e.stopImmediatePropagation();
  }

  /** `g` and the key after it are GitHub's, whatever the inbox has on that key. */
  #githubChord(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (e.key === 'g') {
      this.#gAt = e.timeStamp;
      return true;
    }
    if (e.timeStamp - this.#gAt < CHORD_MS && !['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) {
      this.#gAt = Number.NEGATIVE_INFINITY;
      return true;
    }
    return false;
  }

  #deliver(e: KeyboardEvent) {
    for (const fn of this.#keyFns) {
      try {
        fn(e);
      } catch (err) {
        console.warn(err);
      }
    }
  }
}

/** Resolves once the head has got as far as saying who is signed in (or the document is done without). */
function headParsed(): Promise<void> {
  return new Promise((resolve) => {
    const done = () =>
      document.querySelector('meta[name="user-login"]') !== null ||
      document.body !== null ||
      document.readyState !== 'loading';
    if (done()) return resolve();
    const mo = new MutationObserver(() => {
      if (!done()) return;
      mo.disconnect();
      resolve();
    });
    mo.observe(document, { childList: true, subtree: true });
  });
}
