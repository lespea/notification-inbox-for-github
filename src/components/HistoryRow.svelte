<script lang="ts">
  import Bell from '~icons/octicon/bell-16';
  import History from '~icons/octicon/history-16';
  import { DIRECT_REASONS, reasonLabel, relTime } from '../lib/format';
  import type { Disposition, HistoryRecord } from '../lib/history';
  import { historyView } from '../lib/history-view.svelte';
  import { inbox } from '../lib/inbox.svelte';
  import TypeIcon from './TypeIcon.svelte';

  let { rec }: { rec: HistoryRecord } = $props();

  const LABELS: Record<Disposition, [string, string]> = {
    inbox: ['In the inbox', 'text-accent'],
    done: ['Done', 'text-open'],
    unsubscribed: ['Unsubscribed', 'text-closed'],
    read: ['Read, not done', 'text-muted'],
    gone: ['Left the inbox', 'text-muted'],
  };
  const disposition = $derived(historyView.dispositionOf(rec));
  const [label, color] = $derived(LABELS[disposition]);
  const focused = $derived(historyView.focusId === rec.id);
  const seen = $derived(new Date(rec.lastSeen));
  let busy = $state(false);

  function onTitleClick(e: MouseEvent) {
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      historyView.openedRecord(rec); // the browser opens it itself
      return;
    }
    e.preventDefault();
    historyView.openRecord(rec, inbox.settings.openInBackground);
  }

  function onTitleAux(e: MouseEvent) {
    if (e.button === 1) historyView.openedRecord(rec);
  }

  async function run(fn: () => Promise<unknown>) {
    busy = true;
    try {
      await fn();
    } finally {
      busy = false;
    }
  }
</script>

<li
  data-history-row={rec.id}
  data-disposition={disposition}
  data-focused={focused || undefined}
  class="flex items-center gap-2.5 border-t border-line py-1.5 pr-2.5 pl-3.5 first:border-t-0 hover:bg-hover max-md:flex-wrap
    {focused ? 'bg-hover shadow-[inset_3px_0_0_var(--gh-accent)]' : ''}"
>
  <TypeIcon type={rec.type} state={rec.state} />
  <div class="min-w-0 flex-1">
    <a
      class="block truncate text-fg hover:text-accent"
      href={historyView.url(rec)}
      target="_blank"
      rel="noopener"
      onclick={onTitleClick}
      onauxclick={onTitleAux}>{rec.title}</a
    >
    <div class="flex flex-wrap gap-x-2.5 text-xs text-muted">
      <span class="font-semibold">{rec.repo}</span>
      {#if rec.number}<span>#{rec.number}</span>{/if}
      <span class={DIRECT_REASONS.has(rec.reason) ? 'font-semibold text-accent' : ''}>{reasonLabel(rec.reason)}</span>
      {#if rec.author}<span>{rec.author}</span>{/if}
      <span class="font-semibold {color}" data-disposition-label>{label}</span>
    </div>
  </div>
  <time class="min-w-11 text-right text-xs text-muted" datetime={seen.toISOString()} title="Last seen {seen.toLocaleString()}">
    {relTime(seen.toISOString(), inbox.now)}
  </time>
  <div class="flex gap-1">
    {#if disposition === 'unsubscribed'}
      <button
        type="button"
        class="btn btn-sm"
        title="Subscribe to this thread again"
        disabled={busy}
        onclick={() => run(() => inbox.resubscribe(rec.id))}
      >
        <Bell class="size-4" /><span class="max-md:hidden">Resubscribe</span>
      </button>
    {/if}
    {#if disposition !== 'inbox'}
      <button
        type="button"
        class="btn btn-sm"
        title="List it in the inbox again until you mark it done"
        disabled={busy}
        onclick={() => run(() => inbox.restoreFromHistory(rec.id))}
      >
        <History class="size-4" /><span class="max-md:hidden">Restore to inbox</span>
      </button>
    {/if}
  </div>
</li>
