<script lang="ts">
  import BellSlash from '~icons/octicon/bell-slash-16';
  import Check from '~icons/octicon/check-16';
  import Read from '~icons/octicon/read-16';
  import { inbox } from '../lib/inbox.svelte';
  import type { Sort } from '../lib/settings';

  const SORTS: { sort: Sort; label: string; title: string }[] = [
    { sort: 'latest', label: 'Latest', title: 'Newest activity first' },
    { sort: 'name', label: 'Name', title: 'Repos from A to Z, newest first in each' },
    {
      sort: 'updates',
      label: 'Updates',
      title: 'Repos with the most notifications first, and in each what has the most new activity',
    },
  ];

  // Only what the filters show counts (see inbox.selection).
  const nSel = $derived(inbox.selection.length);
  const allSel = $derived(nSel > 0 && nSel === inbox.visibleIds.length);
  const unreadVisible = $derived(inbox.visibleIds.filter((id) => inbox.items[id]?.unread).length);
</script>

{#if inbox.all.length}
  <div data-sticky class="sticky top-(--header-h,53px) z-[9] flex items-center gap-2 border-b border-line bg-canvas px-5 py-2 max-md:static max-md:flex-wrap max-md:px-3">
    <label class="flex min-w-30 cursor-pointer items-center gap-1.5 text-[0.875rem]">
      <input
        type="checkbox"
        checked={allSel}
        indeterminate={nSel > 0 && !allSel}
        onclick={(e) => {
          e.preventDefault();
          inbox.selectAllToggle();
        }}
      />
      {nSel ? `${nSel} selected` : 'Select all'}
    </label>
    {#if nSel}
      {#if !inbox.doneMode}
        <button type="button" class="btn" onclick={() => inbox.markSelectionRead()}><Read class="size-4" /><span class="max-md:hidden">Mark read</span></button>
      {/if}
      <button type="button" class="btn" onclick={() => inbox.markDone([...inbox.selection])}>
        <Check class="size-4" /><span class="max-md:hidden">Done</span>
      </button>
      <button type="button" class="btn" onclick={() => inbox.unsubscribe([...inbox.selection])}>
        <BellSlash class="size-4" /><span class="max-md:hidden">Unsubscribe</span>
      </button>
      <button type="button" class="btn btn-ghost" onclick={() => inbox.selected.clear()}>Clear selection</button>
    {:else if !inbox.doneMode}
      <button type="button" class="btn" disabled={!unreadVisible} onclick={() => inbox.markAllRead()}>
        <Read class="size-4" /><span>Mark all {unreadVisible} read</span>
      </button>
    {/if}
    <span class="flex-1"></span>
    <div class="flex items-center gap-1" role="group" aria-label="Sort by">
      <span class="mr-0.5 text-xs text-muted">Sort</span>
      {#each SORTS as { sort, label, title } (sort)}
        <button type="button" class="chip {inbox.settings.sort === sort ? 'chip-on' : ''}" {title} aria-pressed={inbox.settings.sort === sort} data-sort={sort} onclick={() => inbox.sortBy(sort)}
          >{label}</button
        >
      {/each}
    </div>
    <button type="button" class="btn btn-ghost" onclick={() => inbox.collapseAll()}>Collapse all</button>
    <button type="button" class="btn btn-ghost" onclick={() => inbox.collapsed.clear()}>Expand all</button>
  </div>
{/if}
