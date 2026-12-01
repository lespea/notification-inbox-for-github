// State of the History view in the inbox page: the current account's records, the filters, and
// which row has the keyboard focus. The records come from IndexedDB (src/lib/history.ts) through
// the recorder, and are filtered in memory (at most about 20,000 of them).
import { tick } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { browser } from 'wxt/browser';
import {
  byRecent,
  DAY_MS,
  type Disposition,
  type DispositionFilter,
  dispositionOf,
  filterRecords,
  type HistoryRecord,
  loadHistory,
  repoOptions,
} from './history';
import { inbox } from './inbox.svelte';
import { recorder } from './recorder';
import { githubUrl, repoUrl } from './urls';

/** The History view's address within the inbox page, and the mark on the history entry open() adds. */
const HASH = '#history';
const OWN_ENTRY = 'ghniHistoryView';

/** Rows rendered at first, and added by each "show more". */
export const PAGE = 200;
/** The date range choices, in days (0 = everything). */
export const RANGES = [7, 30, 90, 365, 0];

export type HistoryStatus = 'loading' | 'ready' | 'unavailable' | 'no-account';

class HistoryView {
  showing = $state(false);
  status = $state<HistoryStatus>('loading');
  /** The account's records, most recently seen first. */
  records = $state.raw<HistoryRecord[]>([]);
  account = $state<string | null>(null);
  /** The search box as typed; `text` follows it after a pause. */
  query = $state('');
  text = $state('');
  repos = new SvelteSet<string>();
  disposition = $state<DispositionFilter>('all');
  /** Only threads seen in the last N days (0 = all). */
  days = $state(0);
  /** How many matching rows are rendered. */
  limit = $state(PAGE);
  focusId = $state<string | null>(null);

  repoList = $derived(repoOptions(this.records));
  matches = $derived(
    filterRecords(this.records, {
      text: this.text,
      repos: this.repos,
      disposition: this.disposition,
      since: this.days ? inbox.now - this.days * DAY_MS : 0,
      inInbox: (id) => id in inbox.items,
    }),
  );
  shown = $derived(this.matches.slice(0, this.limit));

  #seq = 0;
  #searchTimer: ReturnType<typeof setTimeout> | undefined;
  #reloadTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    // Whatever this page records shows up here; other tabs' writes when the view is next opened.
    recorder.subscribe(() => {
      if (!this.showing) return;
      clearTimeout(this.#reloadTimer);
      this.#reloadTimer = setTimeout(() => this.load(), 300);
    });
  }

  /**
   * The view has its own entry in the tab's history (inbox.html#history), so the browser's Back
   * button leaves it like any other page, Forward returns to it, and a reload stays on it.
   */
  open() {
    if (this.showing) return;
    history.pushState({ [OWN_ENTRY]: true }, '', HASH);
    this.sync();
  }

  close() {
    if (!this.showing) return;
    this.showing = false;
    // Step back out of the entry open() added. If this one isn't it (the tab was opened on
    // #history), there is nothing of ours to go back to: drop the hash instead.
    if ((history.state as Record<string, unknown> | null)?.[OWN_ENTRY]) history.back();
    else history.replaceState(null, '', location.pathname + location.search);
  }

  /** Show what the address says: on load, and when Back / Forward moved between the entries. */
  sync() {
    const want = location.hash === HASH;
    if (want === this.showing) return;
    this.showing = want;
    if (want) this.load();
  }

  async load() {
    const seq = ++this.#seq;
    try {
      const db = await recorder.db();
      if (seq !== this.#seq) return;
      if (!db) {
        this.status = 'unavailable';
        return;
      }
      const account = await recorder.account();
      if (seq !== this.#seq) return;
      if (!account) {
        this.status = 'no-account';
        this.records = [];
        return;
      }
      const records = await loadHistory(db, account);
      if (seq !== this.#seq) return;
      this.account = account;
      this.records = records.sort(byRecent);
      this.status = 'ready';
    } catch (e) {
      console.warn('history: could not read it', e);
      if (seq === this.#seq) this.status = 'unavailable';
    }
  }

  // ------------------------------------------------------------ filters

  setQuery(value: string) {
    this.query = value;
    clearTimeout(this.#searchTimer);
    this.#searchTimer = setTimeout(() => {
      this.text = this.query;
      this.limit = PAGE;
    }, 150);
  }

  toggleRepo(repo: string, on: boolean) {
    if (on) this.repos.add(repo);
    else this.repos.delete(repo);
    this.limit = PAGE;
  }

  setDisposition(d: DispositionFilter) {
    this.disposition = d;
    this.limit = PAGE;
  }

  setDays(days: number) {
    this.days = days;
    this.limit = PAGE;
  }

  showMore() {
    this.limit += PAGE;
  }

  dispositionOf(rec: HistoryRecord): Disposition {
    return dispositionOf(rec, rec.id in inbox.items);
  }

  // ------------------------------------------------------------ rows

  /** The record's github.com link (checked again here: it is API data, if stored by this page). */
  url(rec: HistoryRecord): string {
    return githubUrl(rec.url, repoUrl({ html_url: '', full_name: rec.repo }));
  }

  /** Open a thread: as the inbox does if it is listed there, else just its link. */
  async openRecord(rec: HistoryRecord, background: boolean) {
    this.setFocus(rec.id, false);
    if (rec.id in inbox.items) return inbox.open(rec.id, background);
    await browser.tabs.create({ url: this.url(rec), active: !background });
    recorder.stamp([rec.id], 'opened');
  }

  /** The browser opened a row's link itself (middle / modifier click). */
  openedRecord(rec: HistoryRecord) {
    this.setFocus(rec.id, false);
    if (rec.id in inbox.items) inbox.opened(rec.id);
    else recorder.stamp([rec.id], 'opened');
  }

  setFocus(id: string | null, scroll = true) {
    this.focusId = id;
    if (scroll && id) {
      tick().then(() =>
        document.querySelector(`[data-history-row="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' }),
      );
    }
  }

  moveFocus(delta: number) {
    const rows = this.shown;
    if (!rows.length) return;
    const i = this.focusId ? rows.findIndex((r) => r.id === this.focusId) : -1;
    const next = i < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + delta));
    // Moving on from the last rendered row renders the next page.
    if (i === rows.length - 1 && delta > 0 && this.matches.length > rows.length) {
      this.showMore();
      this.setFocus(this.matches[i + 1].id);
      return;
    }
    this.setFocus(rows[next].id);
  }

  focused(): HistoryRecord | undefined {
    return this.shown.find((r) => r.id === this.focusId);
  }
}

export const historyView = new HistoryView();
