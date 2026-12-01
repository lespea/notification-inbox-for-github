<script lang="ts">
  import BellSlash from '~icons/octicon/bell-slash-16';
  import Check from '~icons/octicon/check-16';
  import Read from '~icons/octicon/read-16';
  import { inbox } from '../lib/inbox.svelte';

  const nSel = $derived(inbox.selected.size);
  const allSel = $derived(nSel > 0 && inbox.visibleIds.every((id) => inbox.selected.has(id)));
  const unreadVisible = $derived(inbox.visibleIds.filter((id) => inbox.items[id]?.unread).length);

  async function readSelected() {
    await inbox.markRead([...inbox.selected]);
    inbox.selected.clear();
  }
</script>

{#if inbox.all.length}
  <div class="sticky top-(--header-h,53px) z-[9] flex items-center gap-2 border-b border-line bg-canvas px-5 py-2 max-md:static max-md:px-3">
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
        <button type="button" class="btn" onclick={readSelected}><Read class="size-4" /><span class="max-md:hidden">Mark read</span></button>
      {/if}
      <button type="button" class="btn" onclick={() => inbox.markDone([...inbox.selected])}>
        <Check class="size-4" /><span class="max-md:hidden">Done</span>
      </button>
      <button type="button" class="btn" onclick={() => inbox.unsubscribe([...inbox.selected])}>
        <BellSlash class="size-4" /><span class="max-md:hidden">Unsubscribe</span>
      </button>
      <button type="button" class="btn btn-ghost" onclick={() => inbox.selected.clear()}>Clear selection</button>
    {:else if !inbox.doneMode}
      <button type="button" class="btn" disabled={!unreadVisible} onclick={() => inbox.markAllRead()}>
        <Read class="size-4" /><span>Mark all {unreadVisible} read</span>
      </button>
    {/if}
    <span class="flex-1"></span>
    <button type="button" class="btn btn-ghost" onclick={() => inbox.collapseAll()}>Collapse all</button>
    <button type="button" class="btn btn-ghost" onclick={() => inbox.collapsed.clear()}>Expand all</button>
  </div>
{/if}
