<script lang="ts">
  // What signing out leaves behind: the notification history. Signing out (or removing a pasted
  // token) doesn't delete it, since whether to keep it is the user's call, but someone signing out
  // of a shared computer should know that private-repository titles are still on it. Shown right
  // after either way of signing out: says how much is stored and how long it stays, and deletes it
  // on request, asking first in the page (no confirm(): the page is also embedded in about:addons).
  import { onMount, untrack } from 'svelte';
  import { clampDays, clearHistory, historyStats, openHistory } from '../lib/history';
  import { getSettings } from '../lib/settings';

  interface Props {
    /** Changes when another part of the page deleted the history: count again. */
    historyRev?: number;
    /** Called after deleting the history from here. */
    onHistoryDeleted?: () => void;
    /** Draw its own box (where it doesn't sit inside a notice that has one). */
    framed?: boolean;
  }
  let { historyRev = 0, onHistoryDeleted, framed = false }: Props = $props();

  /**
   * The history stored (all accounts', as the history section counts it) and how many days it is
   * kept; days is null with the history off, when nothing prunes it. null: nothing stored.
   */
  let leftover = $state<{ count: number; days: number | null } | null>(null);
  let confirming = $state(false);
  /** What became of deleting it from here: done, or why not. */
  let deleted = $state<{ ok: boolean; text: string } | null>(null);

  const fmtCount = $derived(leftover?.count.toLocaleString() ?? '');

  /** Where IndexedDB can't be opened there is no history to speak of. */
  async function read() {
    let db: IDBDatabase | null = null;
    try {
      db = await openHistory();
      const [{ count }, settings] = await Promise.all([historyStats(db), getSettings()]);
      leftover = count ? { count, days: settings.historyEnabled ? clampDays(settings.historyDays) : null } : null;
    } catch (e) {
      console.warn('history: could not read its size', e);
      leftover = null;
    } finally {
      db?.close();
    }
    if (!leftover) confirming = false;
  }

  async function remove() {
    confirming = false;
    let db: IDBDatabase | null = null;
    try {
      db = await openHistory();
      await clearHistory(db);
      leftover = null;
      deleted = { ok: true, text: 'The notification history was deleted.' };
    } catch (e) {
      console.warn(e);
      deleted = { ok: false, text: `Couldn't delete the history: ${(e as Error).message}` };
    } finally {
      db?.close();
    }
    onHistoryDeleted?.();
  }

  onMount(read);
  // Deleted in the history section: stop offering to.
  $effect(() => {
    if (historyRev) untrack(read);
  });
</script>

<!-- Always there, if empty, so that the live region below exists before its text does. -->
<div
  class={framed && (leftover || deleted) ? 'mb-2 rounded-md border border-line bg-subtle p-3 text-[0.875rem]' : ''}
  data-leftover-history
>
  {#if leftover}
    <p class={framed ? '' : 'mt-2'} data-signed-out-history>
      The notification history is still stored in this browser: {fmtCount} thread(s), titles from private repositories
      included. It stays until you delete it{#if leftover.days !== null}, or until a thread has gone {leftover.days}
        day(s) without the inbox listing it{/if}.
    </p>
    {#if confirming}
      <div
        role="alert"
        class="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-danger-bg p-2.5 text-danger-fg"
        data-signed-out-confirm
      >
        <span class="min-w-48 flex-1">Delete all {fmtCount} thread(s) from the history? This can't be undone.</span>
        <button type="button" class="btn btn-sm" onclick={remove}>Delete</button>
        <button type="button" class="btn btn-sm" onclick={() => (confirming = false)}>Cancel</button>
      </div>
    {:else}
      <p class="mt-2">
        <button type="button" class="btn btn-sm" onclick={() => (confirming = true)}>Delete the history</button>
      </p>
    {/if}
  {/if}
  <p
    role="status"
    class={deleted ? `${leftover || !framed ? 'mt-2 ' : ''}${deleted.ok ? 'text-open' : 'text-closed'}` : ''}
    data-signed-out-deleted
  >
    {deleted?.text ?? ''}
  </p>
</div>
