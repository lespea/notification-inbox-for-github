<script lang="ts">
  import Check from '~icons/octicon/check-16';
  import ChevronDown from '~icons/octicon/chevron-down-16';
  import Read from '~icons/octicon/read-16';
  import { inbox } from '../lib/inbox.svelte';
  import type { RepoGroup } from '../lib/types';
  import { avatarUrl, repoUrl } from '../lib/urls';
  import Row from './Row.svelte';

  let { g }: { g: RepoGroup } = $props();

  const collapsed = $derived(inbox.collapsed.has(g.repo));
  const shown = $derived(inbox.shown(g));
  const hidden = $derived(g.items.length - shown.length);
  const nSel = $derived(g.items.filter((n) => inbox.selected.has(n.id)).length);
  /** Just come in: those behind "show more" or in a collapsed repo too, which nothing else shows. */
  const nArrived = $derived(g.items.filter((n) => inbox.arrived.has(n.id)).length);
  /** The focused row is one of those shown here: this is the repo that E and R act on. */
  const active = $derived(shown.some((n) => n.id === inbox.focusId));
  // API data: only a github.com link and an image from GitHub's avatar host are rendered.
  const avatar = $derived(avatarUrl(g.repository.owner?.avatar_url, 40));
  const repoLink = $derived(repoUrl(g.repository));
  const more = $derived(
    collapsed
      ? null
      : hidden > 0
        ? `Show ${hidden} more`
        : g.items.length > inbox.settings.repoCap
          ? 'Show fewer'
          : null,
  );
</script>

<section
  class="mb-3.5 scroll-mt-[calc(var(--header-h,53px)+3.5rem)] overflow-hidden rounded-lg border {active ? 'border-accent' : 'border-line'}"
  data-repo={g.repo}
  data-active={active || undefined}
>
  <header class="flex items-center gap-2 bg-subtle px-2.5 py-1.5 {collapsed ? '' : 'border-b border-line'}">
    <button
      type="button"
      class="flex cursor-pointer p-0.5 text-muted transition-transform {collapsed ? '-rotate-90' : ''}"
      title="Collapse / expand (z)"
      onclick={() => inbox.toggleCollapse(g.repo)}
    >
      <ChevronDown class="size-4" />
    </button>
    <input
      type="checkbox"
      title="Select all in repo"
      checked={nSel > 0 && nSel === g.items.length}
      indeterminate={nSel > 0 && nSel < g.items.length}
      onclick={(e) => {
        e.preventDefault();
        inbox.selectGroup(g.repo);
      }}
    />
    {#if avatar}<img class="size-5 rounded" src={avatar} alt="" loading="lazy" />{/if}
    <a class="font-semibold text-fg" href={repoLink} target="_blank" rel="noopener">{g.repo}</a>
    {#if inbox.doneMode}
      <span class="pill" title="notifications">{g.items.length}</span>
    {:else}
      <span class="pill" title="unread / total">
        {g.unread}{#if g.unread !== g.items.length}<span class="font-normal text-muted"> / {g.items.length}</span>{/if}
      </span>
    {/if}
    {#if nArrived}
      <span class="just-in-pill text-xs" data-repo-arrived title="Came in, or have new activity, while you were on this list">
        {nArrived} just in
      </span>
    {/if}
    <span class="flex-1"></span>
    {#if !inbox.doneMode}
      <button
        type="button"
        class="btn btn-sm"
        title="Mark everything in this repo read (R)"
        disabled={!g.unread}
        onclick={() => inbox.markGroupRead(g.repo)}
      >
        <Read class="size-4" /><span class="max-md:hidden">Mark repo read</span>
      </button>
    {/if}
    <button type="button" class="btn btn-sm" title={!collapsed && hidden > 0
        ? `Mark the ${shown.length} shown here done, then show the next ones (E)`
        : 'Mark everything in this repo done (E)'} onclick={() => inbox.markGroupDone(g.repo)}>
      <Check class="size-4" /><span class="max-md:hidden">Done</span>
    </button>
  </header>
  {#if !collapsed}
    <ul>
      {#each shown as n (n.id)}
        <Row {n} />
      {/each}
    </ul>
  {/if}
  {#if more}
    <button
      type="button"
      class="block w-full cursor-pointer border-t border-line bg-subtle p-1.5 text-[0.875rem] text-accent hover:underline"
      onclick={() => inbox.toggleExpand(g.repo)}>{more}</button
    >
  {/if}
</section>
