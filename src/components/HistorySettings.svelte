<script lang="ts">
  // The history's section of the settings page: what is stored and where, on/off, how long, how
  // much, and deleting it. Turning it off deletes everything, so with anything stored that asks
  // first, in the page (no confirm(): the page is also embedded in about:addons).
  import { onMount, untrack } from 'svelte';
  import {
    clearHistory,
    HISTORY_CAP,
    HISTORY_DAYS_MAX,
    HISTORY_DAYS_MIN,
    type HistoryStats,
    historyStats,
    openHistory,
  } from '../lib/history';
  import { DEFAULTS, getSettings, setSettings } from '../lib/settings';

  interface Props {
    /** Changes when another part of the page deleted the history: show the size again. */
    historyRev?: number;
    /** Called after this section deleted the history. */
    onHistoryDeleted?: () => void;
  }
  let { historyRev = 0, onHistoryDeleted }: Props = $props();

  let enabled = $state(DEFAULTS.historyEnabled);
  let days = $state(DEFAULTS.historyDays);
  let db: IDBDatabase | null = null;
  /** null until read; `unavailable` when IndexedDB can't be opened here. */
  let stats = $state<HistoryStats | null>(null);
  let unavailable = $state(false);
  /** Waiting for the user to confirm deleting the history (and turning it off, for 'off'). */
  let confirming = $state<'off' | 'clear' | null>(null);
  let msg = $state('');

  const count = $derived(stats?.count ?? 0);
  const fmtCount = $derived(count.toLocaleString());

  async function refresh() {
    if (!db) return;
    try {
      stats = await historyStats(db);
    } catch (e) {
      console.warn('history: could not read its size', e);
    }
  }

  let msgTimer: ReturnType<typeof setTimeout>;
  function say(text: string) {
    msg = text;
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => (msg = ''), 2500);
  }

  async function onToggle(e: Event & { currentTarget: HTMLInputElement }) {
    const box = e.currentTarget; // null once the event is over, i.e. after the first await
    if (box.checked) {
      confirming = null;
      enabled = true;
      await setSettings({ historyEnabled: true });
      say('History turned on.');
      return;
    }
    await refresh();
    if (count > 0) {
      // Not off until confirmed.
      box.checked = true;
      confirming = 'off';
      return;
    }
    enabled = false;
    await setSettings({ historyEnabled: false });
    say('History turned off.');
  }

  async function confirmDelete() {
    const off = confirming === 'off';
    confirming = null;
    // Off first, so the inbox's writes stop being stored before the delete (the background deletes
    // too when it goes off, after any it was storing).
    if (off) {
      enabled = false;
      await setSettings({ historyEnabled: false });
    }
    try {
      if (db) await clearHistory(db);
      say(off ? 'History turned off and deleted.' : 'History deleted.');
    } catch (e) {
      console.warn(e);
      say(`Couldn't delete the history: ${(e as Error).message}`);
    }
    await refresh();
    onHistoryDeleted?.();
  }

  // The first read is onMount's, once the database is open. A question about deleting what is now
  // gone goes away with it.
  $effect(() => {
    if (!historyRev) return;
    untrack(async () => {
      await refresh();
      if (!count) confirming = null;
    });
  });

  async function saveDays(el: HTMLInputElement) {
    const v = Math.round(Number(el.value));
    if (!Number.isFinite(v) || v < HISTORY_DAYS_MIN || v > HISTORY_DAYS_MAX) return;
    days = v;
    await setSettings({ historyDays: v });
    say('Saved.');
  }

  onMount(() => {
    getSettings().then((s) => {
      enabled = s.historyEnabled;
      days = s.historyDays;
    });
    openHistory()
      .then((opened) => {
        db = opened;
        refresh();
      })
      .catch((e) => {
        console.warn('history: unavailable, IndexedDB could not be opened', e);
        unavailable = true;
      });
    // The inbox keeps recording in other tabs: show the current size when coming back to this one.
    const onVisible = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      db?.close();
    };
  });
</script>

<section class="mb-4 rounded-lg border border-line p-4" data-history-settings>
  <h2 class="mb-2 text-base font-semibold">Notification history</h2>
  <p class="mb-3">
    The inbox keeps a searchable history of every notification it lists (title, repository, number, author, state) and
    what you did with it, so you can find a notification again and put it back in the inbox after marking it done. That
    includes notifications from private repositories. It is stored on this computer only, in this Firefox profile,
    unencrypted, and is never sent anywhere.
  </p>
  <label class="mb-2 block font-semibold">
    <input type="checkbox" checked={enabled} onchange={onToggle} />
    Keep a notification history
  </label>
  {#if confirming}
    <div role="alert" class="mb-3 flex flex-wrap items-center gap-2 rounded-md bg-danger-bg p-2.5 text-danger-fg" data-history-confirm>
      <span class="min-w-48 flex-1">
        {confirming === 'off'
          ? `Turn off the history and delete ${fmtCount} thread(s)?`
          : `Delete all ${fmtCount} thread(s) from the history?`}
        This can't be undone.
      </span>
      <button type="button" class="btn btn-sm" onclick={confirmDelete}>Delete</button>
      <button type="button" class="btn btn-sm" onclick={() => (confirming = null)}>Cancel</button>
    </div>
  {/if}
  {#if enabled}
    <label class="mb-2 block">
      Keep threads for
      <input
        type="number"
        class="field w-20 px-1.5 py-0.5"
        min={HISTORY_DAYS_MIN}
        max={HISTORY_DAYS_MAX}
        value={days}
        onchange={(e) => saveDays(e.currentTarget)}
      />
      days after the inbox last listed them (at most {HISTORY_CAP.toLocaleString()} threads; older ones are removed when
      the inbox starts and once a day).
    </label>
  {/if}
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
    <span class="text-[0.875rem]" data-history-size>
      {#if unavailable}
        History can't be stored here: Firefox doesn't let the extension open its local database (this happens in some
        private-browsing setups).
      {:else if !stats}
        …
      {:else if stats.count}
        {fmtCount} thread(s) stored{#if stats.oldest}, the oldest last seen {new Date(stats.oldest).toLocaleDateString()}{/if}.
      {:else}
        Nothing stored.
      {/if}
    </span>
    <button
      type="button"
      class="btn btn-sm"
      disabled={!count || confirming !== null}
      onclick={async () => {
        await refresh();
        if (count) confirming = 'clear';
      }}>Clear history</button
    >
  </div>
  <p class="min-h-5 text-[0.875rem] text-open" aria-live="polite">{msg}</p>
</section>
