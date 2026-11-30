<script lang="ts">
  import { reasonLabel, typeLabel } from '../lib/format';
  import { inbox } from '../lib/inbox.svelte';
  import type { Thread } from '../lib/types';

  function counts(key: (n: Thread) => string): [string, number][] {
    const m = new Map<string, number>();
    for (const n of inbox.all) m.set(key(n), (m.get(key(n)) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }

  const rows = $derived([
    {
      kind: 'reason' as const,
      title: 'Reason',
      set: inbox.reasons,
      label: reasonLabel,
      values: counts((n) => n.reason),
    },
    { kind: 'type' as const, title: 'Type', set: inbox.types, label: typeLabel, values: counts((n) => n.subject.type) },
  ]);
</script>

{#if inbox.all.length}
  <div class="flex flex-col gap-1.5 px-5 pt-2 max-md:px-3">
    {#each rows as row (row.kind)}
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="w-13 text-xs text-muted">{row.title}</span>
        {#each row.values as [value, count] (value)}
          <button
            type="button"
            class="chip {row.set.has(value) ? 'chip-on' : ''}"
            onclick={() => inbox.toggleFilter(row.kind, value)}
          >
            {row.label(value)} <span class={row.set.has(value) ? 'text-white/80' : 'text-muted'}>{count}</span>
          </button>
        {/each}
        {#if row.kind === 'type' && inbox.filtersActive}
          <button type="button" class="chip border-dashed text-muted" onclick={() => inbox.clearFilters()}>Clear filters</button>
        {/if}
      </div>
    {/each}
  </div>
{/if}
