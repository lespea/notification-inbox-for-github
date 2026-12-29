<!-- "N new above": what came in above the part of the list on the screen, which a refresh leaves where it is. -->
<script lang="ts">
  import { tick } from 'svelte';
  import ArrowUp from '~icons/octicon/arrow-up-16';
  import { listen } from '../lib/host';
  import { inbox } from '../lib/inbox.svelte';
  import { rowsAbove, scrollToRow } from '../lib/row-view';

  let above = $state.raw<string[]>([]);

  /** The rows that have just come in and are drawn, from the top. */
  const arrived = $derived(inbox.arrived.size ? inbox.nav.filter((id) => inbox.arrived.has(id)) : []);

  $effect(() => {
    const ids = arrived;
    const update = () => {
      above = ids.length ? rowsAbove(ids) : [];
    };
    tick().then(update); // once the rows are drawn, and the page is scrolled to match
    if (!ids.length) return;
    const off = [listen(window, 'scroll', update), listen(window, 'resize', update)];
    return () => {
      for (const f of off) f();
    };
  });
</script>

{#if above.length}
  <button
    type="button"
    data-new-above
    class="fixed top-[calc(var(--header-h,53px)+3.75rem)] left-1/2 z-20 inline-flex -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full bg-accent px-3 py-1 text-[0.875rem] font-semibold text-white shadow-lg"
    onclick={() => scrollToRow(above[0], 'start')}
  >
    <ArrowUp class="size-4" />{above.length} new above
  </button>
{/if}
