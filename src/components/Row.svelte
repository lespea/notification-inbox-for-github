<script lang="ts">
  import BellSlash from '~icons/octicon/bell-slash-16';
  import Check from '~icons/octicon/check-16';
  import Eye from '~icons/octicon/eye-16';
  import Read from '~icons/octicon/read-16';
  import { activityText } from '../lib/activity';
  import { DIRECT_REASONS, reasonLabel, relTime } from '../lib/format';
  import { inbox } from '../lib/inbox.svelte';
  import { whileSeen } from '../lib/row-view';
  import type { Thread } from '../lib/types';
  import { subjectNumber } from '../lib/urls';
  import Peek from './Peek.svelte';
  import TypeIcon from './TypeIcon.svelte';

  let { n }: { n: Thread } = $props();

  const info = $derived(inbox.infoFor(n));
  const num = $derived(subjectNumber(n));
  const selected = $derived(inbox.selected.has(n.id));
  const focused = $derived(inbox.focusId === n.id);
  const peeking = $derived(focused && inbox.peekOpen);
  // How big a pull request is matters while it can still be reviewed, not once it is merged or closed.
  const diff = $derived(info.state === 'open' || info.state === 'draft' ? info.diff : undefined);

  const id = $derived(n.id);
  const arrived = $derived(inbox.arrived.has(id));

  /**
   * The bar of a row that has just come in drains only while the row can be seen. By a timer, not a
   * CSS animation: that starts over whenever the row is moved in the page, as a refresh does.
   */
  function drain(el: HTMLElement) {
    if (!arrived) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = whileSeen(el, (seen) => {
      clearInterval(timer);
      if (!seen) return;
      let last = performance.now();
      timer = setInterval(() => {
        const now = performance.now();
        inbox.arrivedSeen(id, now - last);
        last = now;
      }, 250);
    });
    return () => {
      stop();
      clearInterval(timer);
    };
  }

  function onTitleClick(e: MouseEvent) {
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      inbox.opened(n.id); // the browser opens it itself
      return;
    }
    e.preventDefault();
    inbox.open(n.id, inbox.settings.openInBackground);
  }

  function onTitleAux(e: MouseEvent) {
    if (e.button === 1) inbox.opened(n.id);
  }

  /** Clicks on the row outside its own controls (the title link handles itself) and the peek. */
  const onControl = (e: MouseEvent) => (e.target as Element).closest('a, button, input, label, [data-peek]');

  // Anywhere on the row opens it like the title: click → per settings, Ctrl/⌘/middle-click → background.
  function onRowClick(e: MouseEvent) {
    if (onControl(e)) return;
    if (window.getSelection()?.toString()) return; // selecting text, not clicking
    inbox.open(n.id, e.ctrlKey || e.metaKey || inbox.settings.openInBackground);
  }

  function onRowAux(e: MouseEvent) {
    if (e.button === 1 && !onControl(e)) inbox.open(n.id, true);
  }

  function onRowMouseDown(e: MouseEvent) {
    if (e.button === 1 && !onControl(e)) e.preventDefault(); // no autoscroll cursor on middle-click
  }
</script>

<!-- The scroll margin keeps a row scrolled to clear of the sticky header and select-all bar. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<li
  data-row={n.id}
  data-unread={n.unread || undefined}
  data-selected={selected || undefined}
  data-focused={focused || undefined}
  class="group/row scroll-mt-[calc(var(--header-h,53px)+3.5rem)] cursor-pointer border-t border-line py-1.5 pr-2.5 pl-5 first:border-t-0 hover:bg-hover
    {selected ? 'bg-sel hover:bg-sel' : ''} {focused ? 'row-focused' : ''}"
  onclick={onRowClick}
  onauxclick={onRowAux}
  onmousedown={onRowMouseDown}
>
  <!-- The row proper; the peek opens below it, inside the same <li>. -->
  <div {@attach drain} class="relative flex items-center gap-2.5">
  {#if arrived}
    <!-- Between the row's edge and the unread dot. -->
    <span class="just-in-bar" aria-hidden="true">
      <span data-arrived-bar style:height="{inbox.arrivedLeft(id) * 100}%"></span>
    </span>
  {/if}
  {#if n.unread}
    <!-- In the <li>'s left padding (pl-5), 8px from its edge. -->
    <span class="absolute top-1/2 -left-3 size-1.5 -translate-y-1/2 rounded-full bg-accent" aria-label="unread"></span>
  {/if}
  <input
    type="checkbox"
    checked={selected}
    aria-label="Select"
    onclick={(e) => {
      e.preventDefault();
      inbox.toggleSelect(n.id, e.shiftKey);
    }}
  />
  <span class={n.unread ? '' : 'opacity-60'}><TypeIcon type={n.subject.type} state={info.state} /></span>
  <div class="min-w-0 flex-1">
    <a
      class="block truncate {n.unread ? 'font-semibold text-fg' : 'text-muted'} hover:text-accent"
      href={inbox.rowUrl(n)}
      target="_blank"
      rel="noopener"
      onclick={onTitleClick}
      onauxclick={onTitleAux}>{n.subject.title}</a
    >
    <div class="flex flex-wrap gap-x-2.5 text-xs text-muted">
      {#if arrived}
        <span
          data-arrived
          class="just-in-pill"
          title="Came in, or has new activity, while you were on this list. Until the green bar runs out, clearing the whole repo or list leaves it the first time."
          >just in</span
        >
      {/if}
      {#if num}<span>#{num}</span>{/if}
      <span class={DIRECT_REASONS.has(n.reason) ? 'font-semibold text-accent' : ''}>{reasonLabel(n.reason)}</span>
      {#if info.author}<span title="Opened by {info.author}">{info.author}</span>{/if}
      {#if diff}
        <span data-diff title="Lines added and removed">
          <span class="text-open">+{diff.additions.toLocaleString()}</span>
          <span class="text-closed">−{diff.deletions.toLocaleString()}</span>
        </span>
      {/if}
      {#if info.latest}
        <span
          data-latest
          class={n.unread ? 'text-fg' : ''}
          title="Latest activity{info.latest.at ? `: ${new Date(info.latest.at).toLocaleString()}` : ''}"
          >{activityText(info.latest)}</span
        >
      {/if}
      {#if n.unread && info.newCount}
        <span data-new class="font-semibold text-fg" title="Comments, reviews, pushes and state changes since you last opened it"
          >{info.newCount} new</span
        >
      {/if}
    </div>
  </div>
  <time class="min-w-11 text-right text-xs text-muted" datetime={n.updated_at} title={new Date(n.updated_at).toLocaleString()}>
    {relTime(n.updated_at, inbox.now)}
  </time>
  <!-- Hidden until the row is hovered or focused; focus-within shows them to whoever tabs into them. -->
  <div
    class="flex gap-0.5 opacity-0 group-hover/row:opacity-100 focus-within:opacity-100 max-md:opacity-100 {focused ? 'opacity-100' : ''}"
  >
    <button
      type="button"
      class="icon-btn {peeking ? 'text-accent' : ''}"
      title="Peek (p)"
      aria-pressed={peeking}
      onclick={() => inbox.togglePeek(n.id)}
    >
      <Eye class="size-4" />
    </button>
    {#if !inbox.doneMode}
      <button type="button" class="icon-btn" title="Mark read (r)" disabled={!n.unread} onclick={() => inbox.markRead([n.id])}>
        <Read class="size-4" />
      </button>
    {/if}
    <button type="button" class="icon-btn" title="Done (e)" onclick={() => inbox.markDone([n.id])}>
      <Check class="size-4" />
    </button>
    <button type="button" class="icon-btn" title="Unsubscribe (m)" onclick={() => inbox.unsubscribe([n.id])}>
      <BellSlash class="size-4" />
    </button>
  </div>
  </div>
  {#if peeking}<Peek {n} />{/if}
</li>
