<script lang="ts">
  import type { DispositionFilter } from '../lib/history';
  import { historyView, PAGE, RANGES } from '../lib/history-view.svelte';
  import { inbox } from '../lib/inbox.svelte';
  import { openSettingsTab } from '../lib/settings';
  import HistoryRow from './HistoryRow.svelte';
  import RepoPicker from './RepoPicker.svelte';

  let searchEl: HTMLInputElement | undefined = $state();

  export function focusSearch() {
    searchEl?.focus();
  }

  const DISPOSITIONS: [DispositionFilter, string][] = [
    ['all', 'Any status'],
    ['inbox', 'In the inbox'],
    ['done', 'Done'],
    ['unsubscribed', 'Unsubscribed'],
    ['other', 'Other (read, or cleared elsewhere)'],
  ];
  const rangeLabel = (days: number) => (days ? `Last ${days} days` : 'Any time');
  const fmt = (n: number) => n.toLocaleString();

  const left = $derived(historyView.matches.length - historyView.shown.length);
</script>

<section aria-label="Notification history" class="max-w-7xl px-5 pt-3 pb-20 max-md:px-3" data-history>
  {#if historyView.status === 'unavailable'}
    <p class="py-16 text-center text-base text-muted">
      History isn't available here: Firefox didn't let the extension open its local database (this happens in some
      private-browsing setups). The inbox works as usual.
    </p>
  {:else if !inbox.hasToken}
    <p class="py-16 text-center text-base text-muted">Sign in with GitHub (or add a token) in the settings to see your history.</p>
  {:else if historyView.status === 'no-account'}
    <p class="py-16 text-center text-base text-muted">
      Couldn't tell which GitHub account the token belongs to, so there's no history to show yet.
      <button type="button" class="link-btn" onclick={() => historyView.load()}>Try again</button>
    </p>
  {:else if historyView.status === 'loading'}
    <p class="py-16 text-center text-base text-muted">Loading…</p>
  {:else}
    <div class="mb-3 flex flex-wrap items-start gap-2">
      <input
        bind:this={searchEl}
        value={historyView.query}
        oninput={(e) => historyView.setQuery(e.currentTarget.value)}
        type="search"
        class="field max-w-[420px] min-w-[200px] flex-1"
        placeholder="Search title / repo / #number / author   ( / )"
        aria-label="Search the history"
        autocomplete="off"
      />
      <RepoPicker options={historyView.repoList} selected={historyView.repos} onpick={(r, on) => historyView.toggleRepo(r, on)} />
      <select
        class="field py-1"
        aria-label="Status"
        value={historyView.disposition}
        onchange={(e) => historyView.setDisposition(e.currentTarget.value as DispositionFilter)}
      >
        {#each DISPOSITIONS as [value, text] (value)}
          <option {value}>{text}</option>
        {/each}
      </select>
      <select
        class="field py-1"
        aria-label="Last seen"
        value={String(historyView.days)}
        onchange={(e) => historyView.setDays(Number(e.currentTarget.value))}
      >
        {#each RANGES as days (days)}
          <option value={String(days)}>{rangeLabel(days)}</option>
        {/each}
      </select>
    </div>
    <p class="mb-2 text-xs text-muted" data-history-count>
      {#if historyView.matches.length === historyView.records.length}
        {fmt(historyView.records.length)} thread(s) for {historyView.account}, most recently seen first
      {:else}
        {fmt(historyView.matches.length)} of {fmt(historyView.records.length)} thread(s) for {historyView.account}
      {/if}
      · stored on this computer only (<button type="button" class="link-btn" onclick={() => openSettingsTab()}
        >settings</button
      >)
    </p>

    {#if historyView.shown.length}
      <ul class="overflow-hidden rounded-lg border border-line">
        {#each historyView.shown as rec (rec.id)}
          <HistoryRow {rec} />
        {/each}
      </ul>
      {#if left > 0}
        <button
          type="button"
          class="mt-2 block w-full cursor-pointer rounded-md border border-line bg-subtle p-1.5 text-[0.875rem] text-accent hover:underline"
          onclick={() => historyView.showMore()}>Show {fmt(Math.min(PAGE, left))} more ({fmt(left)} not shown)</button
        >
      {/if}
    {:else}
      <p class="py-16 text-center text-base text-muted">
        {historyView.records.length
          ? 'Nothing in the history matches.'
          : 'Nothing recorded yet. Every notification the inbox lists is added here.'}
      </p>
    {/if}
  {/if}
</section>
