// All inbox state and actions. Components read from and call into the `inbox` singleton.
import { tick } from 'svelte';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { browser } from 'wxt/browser';
import { ApiError, type GitHub, pollDue, runPool } from './api';
import type { AccountSummary } from './auth';
import { Enricher, infoKey } from './enrich';
import { fetchInbox } from './fetch-inbox';
import { host } from './host';
import { accountInUse, apiAccess, githubFor, openTab, recorder } from './inbox-api';
import { LoadBar } from './load-bar.svelte';
import { fetchPeek, type Peek } from './peek';
import { keepInPlace, rowOnScreen, scrollToRepo, scrollToRow } from './row-view';
import {
  addOpened,
  addRestored,
  DEFAULTS,
  getSettings,
  loadOpened,
  loadRestored,
  OPENED_TTL_MS,
  type OpenedChange,
  type OpenedMap,
  removeOpened,
  removeRestored,
  type Settings,
  type Sort,
  setSettings,
} from './settings';
import type { RepoGroup, SubjectInfo, Thread } from './types';
import { latestCommentUrl, subjectHtmlUrl, subjectNumber } from './urls';

/**
 * The line above the list. `retry`: the list, or part of it, could not be loaded, so it offers to
 * try again and GitHub's own page meanwhile; it stays until a load works (or another account is in use).
 */
export type Notice = { text: string; settingsLink?: string; after?: string; retry?: boolean };
export type Toast = { id: number; msg: string; kind: 'info' | 'error' };
/**
 * The Done / Unsubscribe actions that can still be taken back, together: the threads they removed
 * (only those that worked), and which of them were unsubscribed from as well.
 */
export type Undo = { msg: string; done: Thread[]; unsubscribed: Thread[]; gh: GitHub };

/** A thread's peek: on its way, here (null: nothing to show for it; `at`: when it was fetched), or failed. */
// biome-ignore format: one variant per line reads better than a packed union
export type PeekState =
  | { status: 'loading' }
  | { status: 'ready'; peek: Peek | null; at: number }
  | { status: 'error'; message: string };

/** A peek older than this is fetched again when shown: checks and reviews move without a notification. */
const PEEK_FRESH_MS = 60_000;
/** How long after the last Done / Unsubscribe they can be undone (the toast shows that long). */
const UNDO_MS = 10_000;
/**
 * A Done / Unsubscribe of one thread: `at` is null while the request is in flight, then when GitHub
 * confirmed it. `withdrawn`: the thread was put back (Undo, "Restore to inbox", or another tab)
 * while it was in flight, which outranks whatever the request says when it settles.
 */
type Removal = { at: number | null; withdrawn: boolean };
const isGone = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 410);

/**
 * Done for everything listed (A) asks first above this many threads. It is the one shortcut that
 * can clear hundreds of threads in one keypress, and GitHub can't take a Done back: Undo only puts
 * them back in this inbox. Below it, asking would only get in the way of clearing a short list.
 */
export const ASK_ALL_DONE_OVER = 25;

/** How long the mark of a row that has just come in takes to fade, while the row can be seen. */
const ARRIVED_FADE_MS = 10_000;
/** ...of which this, at the end, takes it from still easy to see (this opacity) to gone. */
const ARRIVED_END_MS = 500;
const ARRIVED_END_OPACITY = 0.4;

/** What a repo's place in the list goes by: its newest timestamp, or how many threads it has. */
type Place = { newest: string; count: number };

const byNewest = (a: Thread, b: Thread) => b.updated_at.localeCompare(a.updated_at);

/** A time of day, with the date too unless it is today: how old a list that could not be refreshed is. */
function clockTime(ms: number): string {
  const d = new Date(ms);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(
    [],
    today
      ? { hour: 'numeric', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  );
}

/** What a failed request has to say, without the method and path an ApiError starts with. */
function failureText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return (e instanceof ApiError ? msg.replace(/^[A-Z]+ \S+: /, '') : msg).replace(/\.$/, '') || 'unknown error';
}

class Inbox {
  settings = $state<Settings>({ ...DEFAULTS });
  /**
   * The account in use when the settings were last applied, as the background describes it: no
   * token. The page never holds a credential; the background sends its requests (inbox-api.ts).
   */
  account = $state.raw<AccountSummary | null>(null);
  items = $state<Record<string, Thread>>({});
  info = $state<Record<string, SubjectInfo>>({});
  selected = new SvelteSet<string>();
  collapsed = new SvelteSet<string>();
  expanded = new SvelteSet<string>();
  /**
   * Repo -> what it was sorted by (its newest timestamp, its number of threads) when some of its
   * rows, but not all, were taken out. It is still sorted by that, so the card stays where it is
   * instead of moving down to where its other rows belong, and the page after it. Until the list is
   * sorted afresh, or the repo is cleared.
   */
  #heldPlace = new SvelteMap<string, Place>();
  /**
   * What an automatic refresh found at and above the focused row: the repos down to its own, and
   * its repo's threads down to it. They stay first, in this order, so whatever is new comes in
   * below the row you are on instead of pushing it down. Set again by each such refresh, until the
   * list is sorted afresh: by a refresh or a sort you ask for, or on coming back to the inbox.
   */
  #leading = $state.raw<{ repos: string[]; ids: string[] }>({ repos: [], ids: [] });
  /**
   * Thread id -> how much was new in it (SubjectInfo.newCount) once the last load's details were
   * in, which "updates" sorts rows by: all at once, not each time some of the details arrive.
   */
  #updates = $state.raw<ReadonlyMap<string, number>>(new Map());
  /**
   * Threads an automatic refresh added to the list you were looking at, or found new activity in.
   * Not what came in while the inbox was hidden: you see that list afresh when you come back.
   * They are marked as such, and what clears a whole repo or list (E, A, R, Mark all read) leaves
   * them the first time: you may not have noticed them. Until the mark has faded, which takes a
   * while of the row being on the screen (Row.svelte), or the focus has been on the row, or comes
   * to or leaves its repo, or a full refresh.
   */
  arrived = new SvelteSet<string>();
  /** Thread id -> for how long the row has been seen since it arrived (ms). */
  #arrivedSeen = new SvelteMap<string, number>();
  reasons = new SvelteSet<string>();
  types = new SvelteSet<string>();
  filterText = $state('');
  focusId = $state<string | null>(null);
  /** The peek is open: it shows under the focused row, and follows the focus. */
  peekOpen = $state(false);
  /** Peeks fetched so far, keyed like `info`. */
  peeks = $state<Record<string, PeekState>>({});
  truncated = $state(false);
  loading = $state(false);
  /** Shows how far a load is that you are waiting for: any but an automatic refresh. */
  readonly bar = new LoadBar();
  lastFetch = $state(0);
  status = $state('');
  notice = $state<Notice | null>(null);
  toasts = $state<Toast[]>([]);
  /** What Undo (`u`) takes back right now: every Done / Unsubscribe of the last few seconds, or null. */
  undoable = $state.raw<Undo | null>(null);
  #undoTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ticks every minute so relative times re-render. */
  now = $state(Date.now());

  #gh: GitHub | null = null;
  #enricher: Enricher | null = null;
  /** Thread id -> updated_at when we marked it read; masks API lag on refresh. */
  #localRead = new Map<string, string>();
  /**
   * Done workflow: threads opened from the inbox and not marked done yet. A copy of what's in
   * storage, which other inbox tabs change too; syncOpened() keeps it current.
   */
  #opened: OpenedMap = {};
  /**
   * Both workflows: threads put back by Undo or from the history, listed until marked done. Like
   * #opened, a copy of storage that syncRestored() keeps current.
   */
  #restored: OpenedMap = {};
  /** Thread id -> when this tab restored it: a fetch that started before then doesn't list it yet. */
  #restoredSince = new Map<string, number>();
  /**
   * Thread id -> this tab's Done / Unsubscribe of it. A fetch that started before GitHub confirmed
   * the request may still list the thread as unread, so the thread is not listed again while the
   * request is in flight, nor by such a fetch; one that started later is right again. The mirror
   * image of #restoredSince.
   */
  #removing = new Map<string, Removal>();
  /**
   * Threads with a Done, Unsubscribe, mark-read or resubscribe still to be sent or answered. They
   * live in this page only: closing it loses the rest, so the header shows the count and closing asks.
   */
  saving = $state(0);
  /** Settles once #opened is loaded from storage. */
  #openedLoaded: Promise<void> = Promise.resolve();
  #lastSelectId: string | null = null;
  #toastId = 0;

  // ------------------------------------------------------------ derived view

  text = $derived(this.filterText.trim().toLowerCase());
  filtersActive = $derived(this.reasons.size > 0 || this.types.size > 0 || this.text !== '');
  all = $derived(Object.values(this.items));
  unreadCount = $derived(this.all.filter((n) => n.unread).length);
  doneMode = $derived(this.settings.workflow === 'done');
  /** Header/title count: everything not done (done workflow) or unread (read workflow). */
  count = $derived(this.doneMode ? this.all.length : this.unreadCount);
  groups = $derived(this.#buildGroups(this.all.filter((n) => this.#matches(n))));
  /** Visible row ids in display order (keyboard navigation). */
  nav = $derived(this.groups.flatMap((g) => this.shown(g).map((n) => n.id)));
  /** Every id matching the filters, including collapsed / beyond-cap rows. */
  visibleIds = $derived(this.groups.flatMap((g) => g.items.map((n) => n.id)));
  /**
   * The selection that counts: selected threads that match the filters, collapsed and beyond-cap
   * rows included (select-all selects those on purpose). Threads selected earlier that the filters
   * now hide stay in `selected`, but are neither counted nor acted on until the filters show them
   * again: an action on "the selection" must not reach rows you can't see.
   */
  selection = $derived(this.visibleIds.filter((id) => this.selected.has(id)));
  /** There is a credential: a sign-in (even one that has to be renewed by signing in again) or a pasted token. */
  hasToken = $derived(this.account !== null);

  #matches(n: Thread): boolean {
    if (this.reasons.size && !this.reasons.has(n.reason)) return false;
    if (this.types.size && !this.types.has(n.subject.type)) return false;
    if (this.text) {
      const num = subjectNumber(n);
      const hay = `${n.subject.title} ${n.repository.full_name} ${num ? `#${num}` : ''}`.toLowerCase();
      if (!this.text.split(/\s+/).every((t) => hay.includes(t))) return false;
    }
    return true;
  }

  /** `list` with the items that `leading` names (by `key`) first, in its order; the rest stay in theirs. */
  #leadingFirst<T>(list: T[], leading: string[], key: (item: T) => string): T[] {
    if (!leading.length) return list;
    const rank = new Map(leading.map((k, i) => [k, i]));
    const of = (item: T) => rank.get(key(item)) ?? leading.length;
    return list.sort((a, b) => of(a) - of(b));
  }

  #buildGroups(threads: Thread[]): RepoGroup[] {
    const map = new Map<string, Thread[]>();
    for (const n of threads) {
      const k = n.repository.full_name;
      const list = map.get(k);
      if (list) list.push(n);
      else map.set(k, [n]);
    }
    const { sort } = this.settings;
    const out = [...map].map(([repo, items]) => {
      items.sort(byNewest);
      const { repository, updated_at: newest } = items[0];
      if (sort === 'updates') {
        const updates = (n: Thread) => this.#updates.get(n.id) ?? 0;
        items.sort((a, b) => updates(b) - updates(a)); // stable: newest first among equals
      }
      this.#leadingFirst(items, this.#leading.ids, (n) => n.id);
      return { repo, items, repository, newest, unread: items.filter((n) => n.unread).length };
    });
    const places = new Map(out.map((g) => [g.repo, this.#place(g)]));
    const of = (g: RepoGroup) => places.get(g.repo) as Place;
    out.sort((a, b) => {
      if (sort === 'name') return a.repo.localeCompare(b.repo);
      const byDate = of(b).newest.localeCompare(of(a).newest); // ISO strings sort chronologically
      return sort === 'updates' ? of(b).count - of(a).count || byDate : byDate;
    });
    return this.#leadingFirst(out, this.#leading.repos, (g) => g.repo);
  }

  /** Keep the thread, its repo and everything above them where they are in the list (see #leading). */
  #holdPlace(id: string) {
    const n = this.items[id];
    if (!n) return;
    // Every thread, not only those the filters show: the order has to hold when they are cleared.
    const groups = this.#buildGroups(this.all);
    const at = groups.findIndex((g) => g.repo === n.repository.full_name);
    const ids = groups[at].items.map((x) => x.id);
    this.#leading = { repos: groups.slice(0, at + 1).map((g) => g.repo), ids: ids.slice(0, ids.indexOf(id) + 1) };
  }

  /** From here on everything is where the sorting puts it. */
  #sortAfresh() {
    this.#heldPlace.clear();
    this.#leading = { repos: [], ids: [] };
  }

  /** What a repo is sorted by (see #heldPlace). */
  #place(g: RepoGroup): Place {
    const held = this.#heldPlace.get(g.repo);
    const here = { newest: g.newest, count: g.items.length };
    if (!held) return here;
    return {
      newest: held.newest.localeCompare(here.newest) > 0 ? held.newest : here.newest,
      count: Math.max(held.count, here.count),
    };
  }

  /**
   * Sort everything this way, from now on (it is a setting), and go to the top, on the top row. The
   * way it is sorted already does so too: repos partly cleared go where they now belong.
   */
  sortBy(sort: Sort) {
    const changed = sort !== this.settings.sort;
    this.settings.sort = sort;
    this.#sortAfresh();
    // Not setFocus(): you haven't been through the rows that have just come in, so they stay marked.
    this.focusId = this.nav[0] ?? null;
    host().scrollToTop();
    if (changed) return setSettings({ sort });
  }

  /** The details of what is listed are in: sort by them (see #updates), the focused row staying put. */
  #countUpdates() {
    const next = new Map<string, number>();
    for (const n of this.all) {
      const count = n.unread && this.infoFor(n).newCount;
      if (count) next.set(n.id, count);
    }
    if (this.settings.sort !== 'updates') {
      this.#updates = next;
      return;
    }
    // Sorted afresh a moment ago, and still on the top row: on the one that is the top row now.
    const onTop = !this.#leading.ids.length && this.focusId !== null && this.focusId === this.nav[0];
    if (!onTop) keepInPlace(this.focusId);
    this.#updates = next;
    if (onTop) this.focusId = this.nav[0];
    else this.#focusShown();
  }

  shown(g: RepoGroup): Thread[] {
    if (this.collapsed.has(g.repo)) return [];
    const cap = this.settings.repoCap;
    return this.expanded.has(g.repo) || g.items.length <= cap ? g.items : g.items.slice(0, cap);
  }

  groupOf(id: string | null): RepoGroup | undefined {
    const n = id ? this.items[id] : undefined;
    return n ? this.groups.find((g) => g.repo === n.repository.full_name) : undefined;
  }

  infoFor(n: Thread): SubjectInfo {
    return this.info[infoKey(n)] ?? {};
  }

  rowUrl(n: Thread): string {
    const base = this.infoFor(n).url ?? subjectHtmlUrl(n);
    return n.unread ? latestCommentUrl(n, base) : base;
  }

  // ------------------------------------------------------------ loading

  async init() {
    this.#openedLoaded = Promise.all([loadOpened(), loadRestored()]).then(([opened, restored]) => {
      this.#opened = opened;
      this.#restored = restored;
    });
    await this.#openedLoaded;
    this.applySettings(await getSettings(), await accountInUse(), true);
    setInterval(() => {
      this.now = Date.now();
    }, 60_000);
  }

  #pollTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * Bumped when the account, workflow or "show read" changes. A fetch started under an older epoch
   * answers settings that no longer apply, so what it brings back (list or error) is discarded.
   */
  #epoch = 0;
  /** A load asked for while one was in flight (the value is its `full`); it runs once that ends. */
  #queued: boolean | null = null;

  /** Take the settings and the account in use as they are stored now, and act on what changed. */
  applySettings(s: Settings, account: AccountSummary | null, first = false) {
    const prev = this.settings;
    this.settings = s;
    if (s.sort !== prev.sort) this.#sortAfresh(); // chosen in another tab
    // What matters is whose notifications these are, not the token: a sign-in's access token is
    // renewed every few hours, and the list must not be thrown away each time. The summary's id
    // changes with the account only.
    const before = this.account;
    this.account = account;
    const tokenChanged = first || (account?.id ?? '') !== (before?.id ?? '');
    // The same account signed in again (other scopes, or after its sign-in lapsed), or its sign-in
    // has just lapsed: load again, which shows or clears the notice, and fetch state icons afresh.
    const accessChanged = !tokenChanged && (account?.access ?? '') !== (before?.access ?? '');
    if (tokenChanged || accessChanged || s.showRead !== prev.showRead || s.workflow !== prev.workflow) {
      this.#epoch++;
      if (accessChanged && this.#gh) {
        this.peeks = {};
        this.info = {};
        this.#enricher = new Enricher(this.#gh, this.info);
      }
      if (tokenChanged) {
        // The client's requests are sent by the background with the token of the moment (so they
        // follow renewals), and are tied to this account: once another one is in use, they fail
        // instead of going out.
        this.#gh = account
          ? githubFor(account, {
              onWait: (secs) => this.toast(`GitHub rate limit reached; continuing in ${secs} s`),
            })
          : null;
        this.peeks = {};
        this.info = {};
        this.#enricher = this.#gh ? new Enricher(this.#gh, this.info) : null;
        this.items = {};
        this.truncated = false;
        // A list of the previous account's is no list of this one's: until this one's first load
        // works, a failure says the list couldn't be loaded, not that what is shown is old.
        this.lastFetch = 0;
        this.#localRead.clear();
        // The previous account's requests still settle, but nothing they did is hidden here any more.
        this.#removing.clear();
        this.selected.clear();
        this.notice = this.#gh
          ? null
          : { text: 'Not connected to GitHub. ', settingsLink: 'Open settings', after: ' to sign in.' };
        if (!this.#gh) this.status = ''; // nothing will load
      }
      this.load(true); // queued behind a load already in flight, whose result is now stale
    }
    // The background files the history under this account's login, and keeps it only while the
    // setting is on. Every message names the account, so the background refuses what no longer
    // applies; with the setting off nothing is sent.
    recorder.configure({ enabled: s.historyEnabled, account });
    if (first || s.pollMinutes !== prev.pollMinutes) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = setInterval(() => this.#poll(), Math.max(1, s.pollMinutes) * 60_000);
    }
  }

  /**
   * The poll timer fired. A hidden tab doesn't poll: it loads when it is shown again (App.svelte),
   * and until then when the background's badge poll, the one request that is always made, finds
   * that the unread list has changed (see unreadChanged). Nor is GitHub asked before the
   * X-Poll-Interval it answered the last load with is over.
   */
  #poll() {
    if (!host().visible()) return;
    if (this.#gh && !pollDue(this.#gh.pollAgainAt)) return;
    this.load(false);
  }

  /** The background's badge poll found the unread list changed: a hidden tab, which doesn't poll, loads. */
  unreadChanged() {
    if (!host().visible()) this.load(false);
  }

  /** The load in flight is for an inbox that is shown again: what it finds came in while you were away. */
  #catchingUp = false;
  /** Where you were in the list when it was shown again. */
  #cameBackTo: { focus: string | null; scroll: number } | null = null;

  /** The inbox is shown again: load what the hidden one may have missed. */
  catchUp() {
    this.#catchingUp = true;
    this.#cameBackTo = { focus: this.focusId, scroll: window.scrollY };
    return this.load(false);
  }

  /** The top row a refresh() in flight put the focus on; null if none is, or there was no row. */
  #refreshTop: string | null = null;

  /**
   * The refresh you ask for: back to the top at once, and on the top row of the new list when it
   * comes, unless you have moved on from there meanwhile.
   */
  refresh() {
    this.#refreshTop = this.nav[0] ?? null;
    if (this.#refreshTop) this.setFocus(this.#refreshTop, false);
    host().scrollToTop();
    return this.load(true);
  }

  /**
   * full=true replaces the list with what the server says. full=false (auto-refresh) adds and
   * updates items but keeps rows you marked read in place, and while you are looking, the focused row
   * where it is with what is new below it (see #leading), so the list doesn't move under you.
   *
   * One fetch runs at a time. Loads asked for meanwhile collapse into a single follow-up (full if
   * any of them was), so a settings change during a load is always followed by a load under the
   * new settings.
   */
  async load(full: boolean) {
    if (!this.#gh) {
      this.#catchingUp = false;
      return;
    }
    if (full) this.bar.start();
    if (this.loading) {
      this.#queued = this.#queued || full;
      return;
    }
    this.loading = true;
    let fresh = false;
    let ok = false;
    try {
      for (let next: boolean | null = full; next !== null && this.#gh; next = this.#queued) {
        this.#queued = null;
        ok = await this.#fetch(this.#gh, next);
        if (ok) fresh = true;
      }
    } finally {
      this.#queued = null;
      this.#refreshTop = null;
      this.#catchingUp = false;
      this.loading = false;
      this.bar.end(ok);
    }
    // Details (state, author) fill in after the spinner stops. A load that starts meanwhile is
    // fine: the enricher skips what another run is already fetching.
    if (fresh) {
      await this.#enricher?.run(Object.values(this.items)).catch((e) => console.error(e));
      this.#countUpdates();
      recorder.enriched(Object.values(this.items), (n) => this.infoFor(n));
    }
  }

  /** One fetch under the current settings. False if it failed or the settings changed under it. */
  async #fetch(gh: GitHub, full: boolean): Promise<boolean> {
    const epoch = this.#epoch;
    const started = Date.now();
    this.status = 'Loading…';
    this.bar.reset();
    try {
      const { items, truncated, gone, failed } = await fetchInbox(
        gh,
        this.settings,
        this.#kept(),
        (id) => {
          const n = this.items[id];
          return n && ($state.snapshot(n) as Thread);
        },
        (done, total) => this.bar.report(done, total),
      );
      if (epoch !== this.#epoch) return false;
      if (gone.length) this.#forgetOpened(gone);
      const listsRead = !this.doneMode && this.settings.showRead;
      // Marked done before this fetch started: GitHub's answer already knows.
      for (const [id, r] of this.#removing) if (r.at !== null && r.at < started) this.#removing.delete(id);
      const next: Record<string, Thread> = {};
      for (const n of items) {
        // Marked done (or unsubscribed from) here, and GitHub may not have known when it answered.
        if (this.#removing.has(n.id)) continue;
        // Unless read threads are listed anyway, a read thread is listed only while it's kept
        // (opened or restored). Skip one that was forgotten (marked done in another tab) while
        // this fetch was in flight.
        if (!n.unread && !listsRead && !this.#isKept(n.id)) continue;
        const lr = this.#localRead.get(n.id);
        if (lr && n.unread) {
          if (n.updated_at <= lr) n.unread = false;
          else this.#localRead.delete(n.id); // new activity since we read it
        }
        next[n.id] = n;
      }
      // Restored while this fetch was in flight: not asked for, but listed until marked done.
      for (const [id, at] of this.#restoredSince) {
        if (at < started) this.#restoredSince.delete(id);
        else if (!(id in next) && this.items[id] && this.#isKept(id)) {
          next[id] = $state.snapshot(this.items[id]) as Thread;
        }
      }
      if (full) {
        for (const id of this.#localRead.keys()) if (!(id in next)) this.#localRead.delete(id);
      } else {
        for (const n of this.all) {
          if (!(n.id in next) && !n.unread && this.#localRead.has(n.id)) next[n.id] = $state.snapshot(n) as Thread;
        }
      }

      recorder.seen(Object.values(next), (n) => this.infoFor(n));
      // The focused row, or the one that takes over if it is gone: picked in the order on screen
      // now, not the refreshed one, where the same position may be a row of another repo.
      // After a refresh() you stayed at the top of: none, so that the new top row is picked below.
      // The same when you come back to the inbox and there is something new.
      const back = !full && this.#startsAfresh(next);
      const toTop = back || (full && this.#refreshTop !== null && this.focusId === this.#refreshTop);
      const stayAtTop = back || (toTop && rowOnScreen(this.#refreshTop as string));
      const focus = toTop ? null : this.#focusAfterRemoving(Object.keys(this.items).filter((id) => !(id in next)));
      if (!toTop) keepInPlace(focus, (id) => id in next);
      this.truncated = truncated;
      if (full || back) this.#sortAfresh();
      else if (focus) this.#holdPlace(focus);
      this.#noteArrived(next, full);
      this.items = next;
      for (const id of this.selected) if (!(id in next)) this.selected.delete(id);
      this.focusId = focus && focus in next ? focus : null;
      this.#focusTop();
      if (stayAtTop) tick().then(() => host().scrollToTop());
      this.#focusShown(); // sorted again, it may be behind "show more"
      this.lastFetch = Date.now();
      this.notice = this.#partialNotice(
        truncated ? items.length : 0,
        // Not those marked done, or put back into the list, while this fetch was in flight.
        failed.filter((id) => this.#isKept(id) && !this.#removing.has(id) && !(id in next)).length,
      );
      this.status = `Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
      this.#pushBadge();
      return true;
    } catch (e) {
      if (epoch !== this.#epoch) return false;
      console.error(e);
      let notice: Notice;
      if ((e as { status?: number }).status === 401) {
        notice =
          this.account?.kind === 'oauth'
            ? { text: 'Your GitHub sign-in has expired or was revoked. ', settingsLink: 'Sign in again', after: '.' }
            : { text: 'GitHub rejected the token (401). ', settingsLink: 'Check settings', after: '.' };
      } else {
        // Not a toast: one that goes after a few seconds left a blank page behind on a first load,
        // and came back with every poll. The notice stays until a load works, and a failure while
        // it is up (a poll, Try again) only rewrites it, so it doesn't blink away and back.
        notice = await this.#failureNotice(e);
        if (epoch !== this.#epoch) return false;
      }
      this.notice = notice;
      this.status = this.lastFetch ? "Couldn't refresh" : "Couldn't load";
      return false;
    }
  }

  /**
   * Whether to start at the top of the list when `next` replaces it: something in it is new, and you
   * weren't looking (the inbox is hidden, or has just been shown again and nothing was touched yet).
   * Not from a thread you opened and may be coming back to mark done: the focus stays on that.
   */
  #startsAfresh(next: Record<string, Thread>): boolean {
    if (host().visible()) {
      const at = this.#catchingUp ? this.#cameBackTo : null;
      if (!at || at.focus !== this.focusId || Math.abs(at.scroll - window.scrollY) >= 1) return false;
    }
    if (this.focusId && this.focusId in this.items && this.focusId in this.#opened) return false;
    return Object.values(next).some((n) => {
      const before = this.items[n.id];
      return !before || n.updated_at > before.updated_at;
    });
  }

  /** Before `next` replaces the list: note what is new in it (see `arrived`). */
  #noteArrived(next: Record<string, Thread>, full: boolean) {
    if (full) this.arrived.clear();
    for (const id of this.arrived) if (!(id in next)) this.arrived.delete(id);
    // In a list that was empty everything is new, and there is nothing to tell it apart from.
    if (full || !this.all.length || this.#catchingUp || !host().visible()) return;
    for (const n of Object.values(next)) {
      const before = this.items[n.id];
      // A kept thread that wasn't listed was put back in another tab: no news.
      const isNew = before ? n.updated_at > before.updated_at : !this.#isKept(n.id);
      if (n.unread && isNew) {
        this.arrived.add(n.id);
        this.#arrivedSeen.set(n.id, 0);
      }
    }
  }

  /** The notice for a list that is not complete: cut short after `first`, or without `missing` kept threads. */
  #partialNotice(first: number, missing: number): Notice | null {
    const parts: string[] = [];
    if (first) parts.push(`Showing the first ${first} notifications (page limit reached).`);
    if (missing) parts.push(`Couldn't load ${missing} notification(s) you haven't marked done yet.`);
    return parts.length ? { text: parts.join(' '), retry: missing > 0 } : null;
  }

  /** The notice for a list request that failed (other than with a 401). */
  async #failureNotice(e: unknown): Promise<Notice> {
    const what = this.lastFetch ? "Couldn't refresh the list" : "Couldn't load your notifications";
    // Rows that stay on screen after a failed refresh look current unless something says otherwise.
    const since = this.lastFetch
      ? ` What's listed is from the last successful refresh, at ${clockTime(this.lastFetch)}.`
      : '';
    // fetch() rejects with a bare TypeError when no answer came back at all: offline, or Firefox
    // refused to send the request. (The background's fetch(): its failure comes back here as the
    // same TypeError, see api-relay.ts.) A host permission revoked in about:addons looks exactly like
    // being offline, and it is the one cause this page can tell apart, by asking Firefox. The page
    // can't ask for the permission itself (that needs a click on the settings page).
    if (e instanceof TypeError && !(await apiAccess())) {
      return {
        text: `${what}: the extension is not allowed to access api.github.com. `,
        settingsLink: 'Open settings',
        after: ` to grant access.${since}`,
        retry: true,
      };
    }
    return { text: `${what}: ${failureText(e)}.${since}`, retry: true };
  }

  /** The threads listed even when read: opened ones (done workflow) and restored ones. */
  #kept(): OpenedMap {
    return this.doneMode ? { ...this.#opened, ...this.#restored } : this.#restored;
  }

  #isKept(id: string): boolean {
    return id in this.#restored || (this.doneMode && id in this.#opened);
  }

  /** Forget opened and restored threads (marked done, or GitHub no longer has them). */
  #forgetOpened(ids: string[]) {
    const known = ids.filter((id) => id in this.#opened);
    for (const id of known) delete this.#opened[id];
    if (known.length) removeOpened(known);
    const restored = ids.filter((id) => id in this.#restored);
    for (const id of restored) delete this.#restored[id];
    if (restored.length) removeRestored(restored);
  }

  /**
   * Opened threads changed in storage. Every inbox tab hears of every change, including the tab
   * that made it (which has applied it already, so this has to be idempotent).
   */
  async syncOpened(changes: OpenedChange[]) {
    await this.#openedLoaded; // a change that arrives while init() is still reading applies on top
    const cutoff = Date.now() - OPENED_TTL_MS;
    const drop: string[] = [];
    for (const { id, at } of changes) {
      if (at !== undefined) {
        // Opened in another tab: GitHub marks it read when that page loads.
        this.#opened[id] = at;
        const n = this.doneMode ? this.items[id] : undefined;
        if (n?.unread) n.unread = false;
      } else if (id in this.#opened) {
        // Forgotten in another tab: marked done there, or GitHub no longer has it. The exception
        // is an entry that merely expired; a thread that is unread again still belongs here.
        const expired = this.#opened[id] <= cutoff;
        delete this.#opened[id];
        if (this.doneMode && !(id in this.#restored) && !(expired && this.items[id]?.unread)) drop.push(id);
      }
    }
    this.#dropRows(drop);
  }

  /** Restored threads changed in storage: like syncOpened(), in both workflows. */
  async syncRestored(changes: OpenedChange[]) {
    await this.#openedLoaded;
    const cutoff = Date.now() - OPENED_TTL_MS;
    const drop: string[] = [];
    let missing = false;
    for (const { id, at } of changes) {
      if (at !== undefined) {
        // Restored in another tab (or this one, which has done all this already).
        if (this.#restored[id] === at) continue;
        this.#restored[id] = at;
        this.#withdraw([id]);
        if (!(id in this.items)) missing = true;
      } else if (id in this.#restored) {
        // Forgotten in another tab: marked done there, or GitHub no longer has it.
        const expired = this.#restored[id] <= cutoff;
        delete this.#restored[id];
        if (!this.#isKept(id) && !(expired && this.items[id]?.unread)) drop.push(id);
      }
    }
    this.#dropRows(drop);
    if (missing) this.load(false);
  }

  #pushBadge() {
    if (!this.doneMode && this.settings.showRead && this.truncated) return; // count would be wrong
    if (this.account?.kind === 'oauth' && this.account.invalid) return; // the badge says "!" (sign in again); leave it
    browser.runtime.sendMessage({ type: 'badge', count: this.unreadCount }).catch(() => {});
  }

  // ------------------------------------------------------------ focus

  setFocus(id: string | null, scroll = true) {
    this.#noticeArrived(this.focusId, id);
    this.focusId = id;
    if (scroll && id) scrollToRow(id);
  }

  /**
   * The opacity of the mark of a row that has just come in: 1 to 0. It doesn't fade evenly into
   * nothing: as long as the row counts as just in, the mark can be seen, and then it goes quickly.
   */
  arrivedMark(id: string): number {
    const left = ARRIVED_FADE_MS - (this.#arrivedSeen.get(id) ?? 0);
    if (left <= ARRIVED_END_MS) return Math.max(0, (left / ARRIVED_END_MS) * ARRIVED_END_OPACITY);
    const slow = (left - ARRIVED_END_MS) / (ARRIVED_FADE_MS - ARRIVED_END_MS);
    return ARRIVED_END_OPACITY + slow * (1 - ARRIVED_END_OPACITY);
  }

  /** The row was seen for `ms` more. Once its mark has faded away, it is a row like any other. */
  arrivedSeen(id: string, ms: number) {
    this.#arrivedSeen.set(id, (this.#arrivedSeen.get(id) ?? 0) + ms);
    if (this.arrivedMark(id) > 0) return;
    this.arrived.delete(id);
    this.#arrivedSeen.delete(id);
  }

  /** The focus moves: the rows it leaves and comes to were seen, and in another repo, all of both repos. */
  #noticeArrived(from: string | null, to: string | null) {
    if (!this.arrived.size) return;
    const repoOf = (id: string | null) => (id ? this.items[id]?.repository.full_name : undefined);
    const repos = [repoOf(from), repoOf(to)];
    const moved = repos[0] !== repos[1];
    for (const id of this.arrived) {
      if (id === from || id === to || (moved && repos.includes(repoOf(id)))) this.arrived.delete(id);
    }
  }

  /**
   * Whether the focused row can be seen, for the keys that clear it or its repo: they must not
   * reach a row you don't know you are on (scrolled away, collapsed, or hidden by the filters).
   * If it can't, say so and scroll to it, so the same key works when pressed again. One that isn't
   * listed keeps the focus, as ever, for when it is listed again.
   */
  focusInView(): boolean {
    const id = this.focusId;
    if (!id || rowOnScreen(id)) return true;
    if (this.nav.includes(id)) {
      scrollToRow(id, 'center');
      this.toast('Nothing changed: the highlighted row was off screen. Here it is; press the key again to go ahead.');
    } else this.toast("Nothing changed: the highlighted row isn't in the list shown. Press j to go to the first one.");
    return false;
  }

  /**
   * Rows, and none of them focused: focus the top one, so j/k/e/E/Enter work straight away. That is
   * the first load, and just as much a list that was empty (or lost its focused row) when a batch
   * came in or rows were put back. A focus there already is left where it is.
   */
  #focusTop() {
    if (!this.focusId && this.nav.length) this.setFocus(this.nav[0], false);
  }

  /**
   * Rows put back, or a refresh, can push the focused one behind "show more", where the keys
   * would act on a row that isn't shown: focus the top row of its repo instead. (Not one the
   * filters hide: that keeps the focus.)
   */
  #focusShown() {
    const g = this.groupOf(this.focusId);
    const shown = g ? this.shown(g) : [];
    const isFocus = (n: Thread) => n.id === this.focusId;
    if (shown.length && g?.items.some(isFocus) && !shown.some(isFocus)) this.setFocus(shown[0].id);
  }

  moveFocus(delta: number) {
    const nav = this.nav;
    if (!nav.length) return;
    const i = this.focusId ? nav.indexOf(this.focusId) : -1;
    const next = i < 0 ? (delta > 0 ? 0 : nav.length - 1) : Math.max(0, Math.min(nav.length - 1, i + delta));
    this.setFocus(nav[next]);
  }

  moveGroup(delta: number) {
    const withRows = this.groups.filter((g) => this.shown(g).length);
    if (!withRows.length) return;
    const cur = this.groupOf(this.focusId);
    let i = cur ? withRows.findIndex((g) => g.repo === cur.repo) : -1;
    i = i < 0 ? (delta > 0 ? 0 : withRows.length - 1) : Math.max(0, Math.min(withRows.length - 1, i + delta));
    this.setFocus(this.shown(withRows[i])[0].id);
    if (i === 0) host().scrollToTop();
  }

  /**
   * The id focus should move to if `ids` disappear: the next row shown in its repo, else the one
   * that comes up there from behind "show more", else the next row of another repo.
   */
  #focusAfterRemoving(ids: string[]): string | null {
    const gone = new Set(ids);
    if (!this.focusId || !gone.has(this.focusId)) return this.focusId;
    const nav = this.nav;
    const i = nav.indexOf(this.focusId);
    const g = this.groupOf(this.focusId);
    const inRepo = i < 0 || !g ? [] : g.items.map((n) => n.id);
    const nextInRepo = inRepo.slice(inRepo.indexOf(this.focusId) + 1).find((id) => !gone.has(id));
    if (nextInRepo) return nextInRepo;
    const after = nav.slice(i + 1).find((id) => !gone.has(id));
    const before = nav
      .slice(0, i)
      .reverse()
      .find((id) => !gone.has(id));
    return after ?? before ?? null;
  }

  // ------------------------------------------------------------ peek

  /**
   * Open the peek on a row (the focused one unless given), or close it if it is open there. While
   * open it stays with the focus, so j/k and Done move it along.
   */
  togglePeek(id: string | null = this.focusId) {
    if (!id || !(id in this.items)) return;
    if (this.peekOpen && this.focusId === id) {
      this.peekOpen = false;
      return;
    }
    this.setFocus(id, false);
    this.peekOpen = true;
  }

  peekFor(n: Thread): PeekState | undefined {
    return this.peeks[infoKey(n)];
  }

  /** Fetch a thread's peek unless a recent one is at hand. One being refreshed stays up meanwhile. */
  async loadPeek(n: Thread) {
    const gh = this.#gh;
    if (!gh) return;
    const key = infoKey(n);
    const cur = this.peeks[key];
    if (cur?.status === 'loading' || (cur?.status === 'ready' && Date.now() - cur.at < PEEK_FRESH_MS)) return;
    if (cur?.status !== 'ready') this.peeks[key] = { status: 'loading' };
    let next: PeekState;
    try {
      next = { status: 'ready', peek: await fetchPeek(gh, n), at: Date.now() };
    } catch (e) {
      console.warn(e);
      next = { status: 'error', message: (e as Error).message };
    }
    // Another account since: its peeks were dropped, and this one isn't theirs.
    if (gh === this.#gh) this.peeks[key] = next;
  }

  // ------------------------------------------------------------ actions

  /**
   * The selection (as far as the filters show it), or else the focused row. The focus stays put
   * when a filter hides its row, so a hidden focused row is no target either.
   */
  targets(): string[] {
    if (this.selection.length) return [...this.selection];
    return this.focusId && this.visibleIds.includes(this.focusId) ? [this.focusId] : [];
  }

  #threads(ids: string[]): Thread[] {
    return ids.map((id) => this.items[id]).filter(Boolean);
  }

  /**
   * `ids` without those that have just arrived, for the actions on a whole repo or list. It says how
   * many were left, and they count as seen from then on: the same action again includes them.
   */
  #sparingArrived(ids: string[]): string[] {
    const left = ids.filter((id) => this.arrived.has(id));
    if (!left.length) return ids;
    const rest = ids.filter((id) => !this.arrived.has(id));
    for (const id of left) this.arrived.delete(id);
    this.toast(
      `Left ${left.length} notification(s) that just came in or have new activity. Do it again to include them.`,
    );
    return rest;
  }

  /** Optimistically flip items to read, run `request`, revert whatever it reports as failed. */
  async #optimisticRead(items: Thread[], request: (xs: Thread[]) => Promise<Thread[]>, failMsg: string) {
    if (!items.length) return;
    for (const n of items) {
      n.unread = false;
      this.#localRead.set(n.id, n.updated_at);
    }
    this.#pushBadge();
    const failed = await request(items);
    recorder.stamp(
      items.filter((n) => !failed.includes(n)).map((n) => n.id),
      'read',
    );
    if (failed.length) {
      for (const n of failed) {
        n.unread = true;
        this.#localRead.delete(n.id);
      }
      this.#pushBadge();
      this.toast(failMsg.replace('{n}', String(failed.length)), 'error');
    }
  }

  /** One API call for a whole batch: all items fail together. */
  #batch(fn: () => Promise<unknown>) {
    return async (items: Thread[]) => {
      this.saving += items.length;
      try {
        await fn();
        return [];
      } catch (e) {
        console.warn(e);
        return items;
      } finally {
        this.saving -= items.length;
      }
    };
  }

  /** runPool, with every item counted in `saving` from now (queued too) until its own call settles. */
  #send<T>(items: T[], fn: (item: T) => Promise<unknown>): Promise<T[]> {
    this.saving += items.length;
    return runPool(items, async (n) => {
      try {
        await fn(n);
      } finally {
        this.saving--;
      }
    });
  }

  markRead(ids: string[]) {
    const gh = this.#gh;
    if (!gh) return Promise.resolve();
    return this.#optimisticRead(
      this.#threads(ids).filter((n) => n.unread),
      (xs) => this.#send(xs, (n) => gh.markRead(n.id)),
      "Couldn't mark {n} notification(s) read",
    );
  }

  /**
   * Mark the selection read, then deselect what was marked. Selected rows the filters hide were
   * not marked, so they stay selected.
   */
  async markSelectionRead() {
    const ids = [...this.selection];
    await this.markRead(ids);
    for (const id of ids) this.selected.delete(id);
  }

  /**
   * Everything in a repo. With no filters this is one repo-level call, bounded by the newest
   * timestamp shown so anything that arrived since stays unread. What has just come in is left the
   * first time (see `arrived`), and the rest is then marked one by one.
   */
  markGroupRead(repo: string) {
    const g = this.groups.find((x) => x.repo === repo);
    const gh = this.#gh;
    if (!g || !gh) return;
    const unread = g.items.filter((n) => n.unread).map((n) => n.id);
    const ids = this.#sparingArrived(unread);
    if (this.filtersActive || this.truncated || ids.length < unread.length) return this.markRead(ids);
    return this.#optimisticRead(
      g.items.filter((n) => n.unread),
      this.#batch(() => gh.markRepoRead(repo, g.newest)),
      `Couldn't mark ${repo} read`,
    );
  }

  /** Everything listed, in the same way. */
  markAllRead() {
    const gh = this.#gh;
    if (!gh) return;
    const items = this.#threads(this.visibleIds).filter((n) => n.unread);
    const ids = this.#sparingArrived(items.map((n) => n.id));
    if (this.filtersActive || this.truncated || ids.length < items.length) return this.markRead(ids);
    const newest =
      items
        .map((n) => n.updated_at)
        .sort()
        .at(-1) ?? ''; // ISO strings sort chronologically
    return this.#optimisticRead(
      items,
      this.#batch(() => gh.markAllRead(newest)),
      "Couldn't mark all read",
    );
  }

  /**
   * The collapsed repo that comes up in place of the focused row's once `ids` are gone, if the
   * focus moves to `focus` in another repo; null if the next repo there is open, or there is none.
   */
  #collapsedNext(ids: string[], focus: string | null): string | null {
    const from = this.groupOf(this.focusId);
    if (!from || this.groupOf(focus)?.repo === from.repo) return null;
    const gone = new Set(ids);
    const later = this.groups.slice(this.groups.indexOf(from) + 1);
    const next = later.find((g) => g.items.some((n) => !gone.has(n.id)));
    return next && this.collapsed.has(next.repo) ? next.repo : null;
  }

  /** Take rows out of the list, moving focus off them and deselecting them. */
  #dropRows(ids: string[]) {
    const present = ids.filter((id) => id in this.items);
    if (!present.length) return;
    const focus = this.#focusAfterRemoving(present);
    // Scrolled to: with a tall repo gone, the next row can be above what is on screen. Not past
    // collapsed repos, though, which can be a long way: then to the one that comes up next.
    if (focus !== this.focusId) {
      const next = this.#collapsedNext(present, focus);
      this.setFocus(focus, !next);
      if (next) scrollToRepo(next);
    }
    const repos = new Set(this.#threads(present).map((n) => n.repository.full_name));
    for (const g of this.groups) if (repos.has(g.repo)) this.#heldPlace.set(g.repo, this.#place(g));
    for (const id of present) {
      delete this.items[id];
      this.selected.delete(id);
      this.arrived.delete(id);
    }
    for (const n of this.all) repos.delete(n.repository.full_name);
    for (const repo of repos) this.#heldPlace.delete(repo); // nothing left of it
    this.#pushBadge();
  }

  /**
   * Optimistically remove rows, run `fn` per item, put failures back. Resolves to the ones that
   * worked and were not put back meanwhile (see Removal).
   */
  async #removeWith(gh: GitHub, ids: string[], fn: (n: Thread) => Promise<unknown>, verb: string): Promise<Thread[]> {
    const items = this.#threads(ids).map((n) => $state.snapshot(n) as Thread);
    if (!items.length) return [];
    const mine = new Map<string, Removal>();
    for (const n of items) {
      const r: Removal = { at: null, withdrawn: false };
      mine.set(n.id, r);
      this.#removing.set(n.id, r);
    }
    const removal = (n: Thread) => mine.get(n.id) as Removal;
    this.#dropRows(ids);
    const failed = await this.#send(items, async (n) => {
      await fn(n);
      removal(n).at = Date.now();
    });
    const standing = items.filter((n) => !removal(n).withdrawn);
    const failedIds = new Set(failed.map((n) => n.id));
    for (const n of failed) if (this.#removing.get(n.id) === removal(n)) this.#removing.delete(n.id);
    const worked = standing.filter((n) => !failedIds.has(n.id));
    this.#forgetOpened(worked.map((n) => n.id));
    if (failed.length) {
      // Not into another account's list, and not over a row that was put back meanwhile.
      if (gh === this.#gh) for (const n of standing) if (failedIds.has(n.id)) this.items[n.id] = n;
      this.#focusShown();
      this.#pushBadge();
      this.toast(`Couldn't ${verb} ${failed.length} notification(s)`, 'error');
    }
    return worked;
  }

  /** Threads put back: no longer hidden from a refresh, and their Done / Unsubscribe in flight has no say. */
  #withdraw(ids: string[]) {
    for (const id of ids) {
      const r = this.#removing.get(id);
      if (!r) continue;
      r.withdrawn = true;
      this.#removing.delete(id);
    }
  }

  async markDone(ids: string[]) {
    const gh = this.#gh;
    if (!gh) return;
    const worked = await this.#removeWith(gh, ids, (n) => gh.markDone(n.id), 'mark done');
    recorder.stamp(
      worked.map((n) => n.id),
      'done',
    );
    if (worked.length) this.#offerUndo('done', worked, gh);
  }

  /**
   * Done for everything listed: every thread that matches the filters, including collapsed repos
   * and rows behind "show more". Only what this page has loaded; whatever GitHub has got since the
   * last refresh is left alone, and so is, the first time, what has just come in (see `arrived`).
   * `ids`: those listed when it was asked for, if that was a while ago.
   */
  markAllDone(ids = this.visibleIds) {
    const seen = new Set(this.#sparingArrived(this.visibleIds));
    return this.markDone(ids.filter((id) => seen.has(id)));
  }

  /**
   * Done for the rows a repo shows. Those behind "show more" are left alone and come up next, in the
   * same place and with the focus on the first of them, so the repo can be cleared a batch at a time.
   * A collapsed repo shows no rows to choose from: all of it is marked. Rows that have just come in
   * are left the first time (see `arrived`), with the focus on the first of them.
   */
  markGroupDone(repo: string) {
    const g = this.groups.find((x) => x.repo === repo);
    if (!g || !this.#gh) return;
    const collapsed = this.collapsed.has(repo);
    const ids = (collapsed ? g.items : this.shown(g)).map((n) => n.id);
    const seen = this.#sparingArrived(ids);
    const left = ids.find((id) => !seen.includes(id));
    if (left && !collapsed && this.groupOf(this.focusId)?.repo === repo) this.setFocus(left);
    return this.markDone(seen);
  }

  async unsubscribe(ids: string[]) {
    const gh = this.#gh;
    if (!gh || !ids.length) return;
    const done = await this.#removeWith(
      gh,
      ids,
      async (n) => {
        await gh.unsubscribe(n.id);
        await gh.markDone(n.id);
      },
      'unsubscribe from',
    );
    recorder.stamp(
      done.map((n) => n.id),
      'unsubscribed',
    );
    // Failures have their own (error) toast; only claim (and offer to undo) what worked.
    if (done.length) this.#offerUndo('unsubscribe', done, gh);
  }

  // ------------------------------------------------------------ undo / restore

  /**
   * One Undo toast for all of it: a Done / Unsubscribe that follows another within UNDO_MS joins
   * it, and the toast then stays UNDO_MS longer. Undo takes back everything it lists. (One toast
   * per action piled up over the rows' buttons when triaging by mouse.)
   */
  #offerUndo(kind: 'done' | 'unsubscribe', items: Thread[], gh: GitHub) {
    // Actions of another account can't be undone any more (see undo()), so they don't carry over.
    const prev = this.undoable?.gh === gh ? this.undoable : null;
    // A thread that came back meanwhile (restored from the history) and went again counts once.
    const again = new Set(items.map((n) => n.id));
    const earlier = (list: Thread[] = []) => list.filter((n) => !again.has(n.id));
    const done = [...earlier(prev?.done), ...(kind === 'done' ? items : [])];
    const unsubscribed = [...earlier(prev?.unsubscribed), ...(kind === 'unsubscribe' ? items : [])];
    const parts: string[] = [];
    if (done.length) parts.push(`Marked ${done.length} notification(s) done`);
    if (unsubscribed.length) {
      parts.push(`${parts.length ? 'unsubscribed' : 'Unsubscribed'} from ${unsubscribed.length} thread(s)`);
    }
    this.undoable = { msg: parts.join(', '), done, unsubscribed, gh };
    clearTimeout(this.#undoTimer);
    this.#undoTimer = setTimeout(() => {
      this.undoable = null;
    }, UNDO_MS);
  }

  /** Put the Undo toast away: what it lists stays done. */
  dismissUndo() {
    this.undoable = null;
    clearTimeout(this.#undoTimer);
  }

  /** Take back every Done / Unsubscribe the Undo toast lists. */
  async undo() {
    const u = this.undoable;
    if (!u) return;
    this.undoable = null;
    clearTimeout(this.#undoTimer);
    // The client is replaced only when the account changes (not when a sign-in's token is renewed).
    if (u.gh !== this.#gh) {
      this.toast("Can't undo: the GitHub account changed since", 'error');
      return;
    }
    await this.#restore(u.gh, [...u.done, ...u.unsubscribed], u.unsubscribed);
  }

  /** Remember threads as restored (both workflows): listed, read or not, until marked done. */
  #keep(ids: string[]) {
    const at = Date.now();
    this.#withdraw(ids);
    for (const id of ids) {
      this.#restored[id] = at;
      this.#restoredSince.set(id, at);
    }
    addRestored(ids, at).catch((e) => console.warn(e));
    recorder.stamp(ids, 'restored');
  }

  /**
   * Put threads that were marked done back into the inbox, at once, and remember them. GitHub has
   * no "undone": the thread stays read and done there and comes back in this inbox only. Then ask
   * GitHub for each one: a thread it no longer has (404/410) is dropped again. `resubscribe`: the
   * ones among them that were unsubscribed from, to subscribe to again.
   */
  async #restore(gh: GitHub, threads: Thread[], resubscribe: Thread[]) {
    const ids = threads.map((n) => n.id);
    this.#keep(ids);
    // GitHub marked them read along with done.
    for (const n of threads) if (!(n.id in this.items)) this.items[n.id] = { ...n, unread: false };
    this.#focusTop();
    this.#focusShown();
    this.#pushBadge();
    let failedSub: Thread[] = [];
    if (resubscribe.length) {
      failedSub = await this.#send(resubscribe, (n) => gh.resubscribe(n.id));
      recorder.stamp(
        resubscribe.filter((n) => !failedSub.includes(n)).map((n) => n.id),
        'resubscribed',
      );
    }
    const gone: string[] = [];
    await runPool(
      threads,
      async (n) => {
        try {
          const fresh = await gh.getThread(n.id);
          if (gh === this.#gh && this.items[n.id]) this.items[n.id] = fresh;
        } catch (e) {
          if (isGone(e)) gone.push(n.id);
          // Anything else: the next refresh asks again.
        }
      },
      6,
    );
    if (gh !== this.#gh) return;
    if (gone.length) {
      this.#forgetOpened(gone);
      this.#dropRows(gone);
      this.toast(this.#goneMsg(gone.length), 'error');
    }
    if (failedSub.length) this.toast(`Couldn't resubscribe to ${failedSub.length} thread(s)`, 'error');
    const back = threads.length - gone.length;
    if (back) this.toast(`Restored ${back} notification(s) to the inbox`);
  }

  #goneMsg(n: number) {
    const history = this.settings.historyEnabled;
    if (n === 1) {
      return `GitHub no longer has this notification.${history ? ' It stays in the history, and its link still works.' : ''}`;
    }
    return `GitHub no longer has ${n} of these notifications.${history ? ' They stay in the history, and their links still work.' : ''}`;
  }

  /**
   * "Restore to inbox" from the history: fetch the thread by id (GitHub may no longer have it) and
   * list it again until it is marked done. Resolves to whether it is in the inbox now.
   */
  async restoreFromHistory(id: string): Promise<boolean> {
    const gh = this.#gh;
    if (!gh) return false;
    if (id in this.items) return true;
    let n: Thread;
    try {
      n = await gh.getThread(id);
    } catch (e) {
      console.warn(e);
      this.toast(isGone(e) ? this.#goneMsg(1) : `Couldn't restore: ${(e as Error).message}`, 'error');
      return false;
    }
    if (gh !== this.#gh) return false;
    this.#keep([id]);
    this.items[id] = n;
    this.#focusTop();
    this.#pushBadge();
    this.toast('Restored to the inbox');
    return true;
  }

  /** Subscribe again to a thread unsubscribed from (Unsubscribe's counterpart; not a mute). */
  async resubscribe(id: string): Promise<boolean> {
    const gh = this.#gh;
    if (!gh) return false;
    this.saving++;
    try {
      await gh.resubscribe(id);
    } catch (e) {
      console.warn(e);
      this.toast(`Couldn't resubscribe: ${(e as Error).message}`, 'error');
      return false;
    } finally {
      this.saving--;
    }
    recorder.stamp([id], 'resubscribed');
    this.toast('Subscribed to the thread again');
    return true;
  }

  async open(id: string, background: boolean) {
    const n = this.items[id];
    if (!n) return;
    await openTab(this.rowUrl(n), !background);
    this.opened(id);
  }

  /** Called after the browser opened a row's link (middle/modifier click) or we did. */
  opened(id: string) {
    this.setFocus(id, false);
    recorder.stamp([id], 'opened');
    if (this.doneMode) {
      // GitHub marks it read when the page loads; keep it listed until it's marked done.
      const at = Date.now();
      this.#opened[id] = at;
      addOpened(id, at);
      const n = this.items[id];
      if (n) n.unread = false;
    } else if (this.settings.markReadOnOpen) this.markRead([id]);
  }

  // ------------------------------------------------------------ selection / layout

  toggleSelect(id: string, range = false) {
    const nav = this.nav;
    if (range && this.#lastSelectId && nav.includes(this.#lastSelectId)) {
      const a = nav.indexOf(this.#lastSelectId);
      const b = nav.indexOf(id);
      const on = !this.selected.has(id);
      for (const x of nav.slice(Math.min(a, b), Math.max(a, b) + 1)) {
        if (on) this.selected.add(x);
        else this.selected.delete(x);
      }
    } else if (this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
    this.#lastSelectId = id;
  }

  selectGroup(repo: string) {
    const g = this.groups.find((x) => x.repo === repo);
    if (!g) return;
    const all = g.items.every((n) => this.selected.has(n.id));
    for (const n of g.items) {
      if (all) this.selected.delete(n.id);
      else this.selected.add(n.id);
    }
  }

  /** Select everything the filters show, or deselect it; selected rows they hide stay as they are. */
  selectAllToggle() {
    const ids = this.visibleIds;
    const all = ids.length > 0 && this.selection.length === ids.length;
    for (const id of ids) {
      if (all) this.selected.delete(id);
      else this.selected.add(id);
    }
  }

  toggleCollapse(repo: string) {
    if (this.collapsed.has(repo)) {
      this.collapsed.delete(repo);
      return;
    }
    const focusedRepo = this.groupOf(this.focusId)?.repo;
    const idx = this.groups.findIndex((g) => g.repo === repo);
    this.collapsed.add(repo);
    if (focusedRepo === repo) {
      const next = this.groups.slice(idx + 1).find((g) => this.shown(g).length);
      this.focusId = next ? this.shown(next)[0].id : null;
    }
  }

  toggleExpand(repo: string) {
    if (this.expanded.has(repo)) this.expanded.delete(repo);
    else this.expanded.add(repo);
  }

  collapseAll() {
    for (const g of this.groups) this.collapsed.add(g.repo);
  }

  toggleFilter(kind: 'reason' | 'type', value: string) {
    const set = kind === 'reason' ? this.reasons : this.types;
    if (set.has(value)) set.delete(value);
    else set.add(value);
  }

  clearFilters() {
    this.reasons.clear();
    this.types.clear();
    this.filterText = '';
  }

  // ------------------------------------------------------------ toasts

  toast(msg: string, kind: Toast['kind'] = 'info') {
    const id = ++this.#toastId;
    this.toasts.push({ id, msg, kind });
    setTimeout(
      () => {
        this.toasts = this.toasts.filter((t) => t.id !== id);
      },
      kind === 'error' ? 8000 : 3000,
    );
  }
}

export const inbox = new Inbox();
