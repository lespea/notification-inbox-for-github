<script lang="ts">
  import { tick, untrack } from 'svelte';
  import Check from '~icons/octicon/check-16';
  import Dot from '~icons/octicon/dot-fill-16';
  import X from '~icons/octicon/x-16';
  import { relTime } from '../lib/format';
  import { inbox } from '../lib/inbox.svelte';
  import type { Peek } from '../lib/peek';
  import type { Thread } from '../lib/types';

  // Shown under the focused row while the peek is open (see Row.svelte).
  let { n }: { n: Thread } = $props();

  let el: HTMLElement | undefined = $state();
  const st = $derived(inbox.peekFor(n));
  const peek = $derived(st?.status === 'ready' ? st.peek : null);

  // Fetch it, again whenever the thread changes (a refresh brings a new object; a peek fetched a
  // moment ago is kept). One not seen yet waits a moment first: moving down the list with the peek
  // open passes rows without fetching each, since leaving a row cancels its timer.
  $effect(() => {
    const thread = n;
    const known = untrack(() => inbox.peekFor(thread)) !== undefined;
    const timer = setTimeout(() => inbox.loadPeek(thread), known ? 0 : 150);
    return () => clearTimeout(timer);
  });

  // It opens below the row and grows when its content arrives: keep the whole row in view.
  $effect(() => {
    const status = st?.status ?? 'loading';
    tick().then(() => status && el?.closest('li')?.scrollIntoView({ block: 'nearest' }));
  });

  const CHECKS: Record<NonNullable<Peek['checks']>, [string, string]> = {
    passing: ['Checks passing', 'text-open'],
    failing: ['Checks failing', 'text-closed'],
    running: ['Checks running', 'text-muted'],
  };
  const REVIEWS: Record<NonNullable<Peek['review']>, [string, string]> = {
    approved: ['Approved', 'text-open'],
    'changes requested': ['Changes requested', 'text-closed'],
    'review required': ['Review required', 'text-muted'],
  };
  const plural = (count: number, one: string) => `${count.toLocaleString()} ${one}${count === 1 ? '' : 's'}`;
</script>

<div
  bind:this={el}
  data-peek
  data-peek-status={st?.status ?? 'loading'}
  class="mt-1.5 mb-0.5 ml-12 min-h-9 max-w-4xl cursor-auto rounded-md border border-line bg-canvas px-3 py-2 text-xs text-muted max-md:ml-0"
>
  {#if st?.status === 'error'}
    <span class="text-danger-fg">Couldn't load the preview: {st.message}</span>
  {:else if st?.status !== 'ready'}
    Loading…
  {:else if !peek}
    Nothing to preview for this notification.
  {:else}
    {const latest = $derived(peek.latest)}
    {#if latest}
      <div data-peek-latest>
        <span class="font-semibold text-fg">{latest.actor ?? 'ghost'}</span>
        {latest.verb}
        {#if latest.at}
          <!-- The separator as an expression: whitespace at the edge of a block is trimmed. -->
          {'· '}<time datetime={latest.at} title={new Date(latest.at).toLocaleString()}>{relTime(latest.at, inbox.now)}</time>
        {/if}
      </div>
      {#if latest.text}
        <p data-peek-text class="mt-1 line-clamp-6 text-sm whitespace-pre-line text-fg">{latest.text}</p>
      {/if}
    {/if}
    {#if peek.checks || peek.review || peek.diff || peek.comments || peek.labels.length}
      <div data-peek-facts class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
        {#if peek.checks}
          {const [text, color] = $derived(CHECKS[peek.checks])}
          <span data-peek-checks class="inline-flex items-center gap-1 {color}">
            {#if peek.checks === 'passing'}<Check class="size-3.5" />{:else if peek.checks === 'failing'}<X
                class="size-3.5"
              />{:else}<Dot class="size-3.5" />{/if}{text}
          </span>
        {/if}
        {#if peek.review}
          {const [text, color] = $derived(REVIEWS[peek.review])}
          <span data-peek-review class={color}>{text}</span>
        {/if}
        {#if peek.diff}
          <span data-peek-diff>
            <span class="text-open">+{peek.diff.additions.toLocaleString()}</span>
            <span class="text-closed">−{peek.diff.deletions.toLocaleString()}</span>
            in {plural(peek.diff.files, 'file')}
          </span>
        {/if}
        {#if peek.comments}<span>{plural(peek.comments, 'comment')}</span>{/if}
        {#each peek.labels as label (label.name)}
          <span data-peek-label class="inline-flex items-center gap-1 rounded-full border border-line px-1.5 text-fg">
            <!-- style: sets the colour through the CSSOM; the pages' CSP allows no inline style attributes. -->
            <span class="size-2 rounded-full bg-neutral" style:background-color={label.color ? `#${label.color}` : null}
            ></span>{label.name}
          </span>
        {/each}
      </div>
    {/if}
  {/if}
</div>
