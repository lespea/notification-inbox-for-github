<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';
  import Check from '~icons/octicon/check-16';
  import Sync from '~icons/octicon/sync-16';
  import X from '~icons/octicon/x-12';
  import BulkBar from '../../components/BulkBar.svelte';
  import Chips from '../../components/Chips.svelte';
  import ConfirmDialog from '../../components/ConfirmDialog.svelte';
  import HelpDialog from '../../components/HelpDialog.svelte';
  import HistoryView from '../../components/HistoryView.svelte';
  import NewAbove from '../../components/NewAbove.svelte';
  import RepoGroup from '../../components/RepoGroup.svelte';
  import { historyView } from '../../lib/history-view.svelte';
  import { host, keyTarget } from '../../lib/host';
  import { ASK_ALL_DONE_OVER, inbox } from '../../lib/inbox.svelte';
  import { accountInUse, openSettings } from '../../lib/inbox-api';
  import { INBOX_FOCUSED_MESSAGE, UNREAD_CHANGED_MESSAGE } from '../../lib/inbox-relay';
  import { getSettings, openedChanges, restoredChanges, type Settings, setSettings } from '../../lib/settings';

  // This component and everything under it are drawn by a host (src/lib/host.ts): the extension's
  // inbox page, or a page of github.com's. What depends on which, it asks the host; tabs are opened
  // by the background (inbox-api.ts).
  const ICON = browser.runtime.getURL('/icon.svg');

  let help: HelpDialog;
  let confirmDialog: ConfirmDialog;
  let filterEl: HTMLInputElement | undefined = $state();
  let historyEl: HistoryView | undefined = $state();
  /** The History view instead of the inbox (never while the history is turned off). */
  const showingHistory = $derived(historyView.showing && inbox.settings.historyEnabled);
  function toggleHistory() {
    if (showingHistory) historyView.close();
    else if (inbox.settings.historyEnabled) historyView.open();
  }
  // The select-all bar sticks just below the header, whose height depends on text size and wrapping.
  // A ResizeObserver measures it, not bind:offsetHeight: that reads offsetHeight synchronously on
  // mount, which in github.com/notifications (mounted while the page is still loading) forces a
  // layout before GitHub's stylesheets are in, and Firefox warns about it. The observer reports in
  // the normal rendering pass; until then the 53px default stands.
  let headerH = $state(53);
  $effect(() => {
    host().root.style.setProperty('--header-h', `${headerH}px`);
  });
  function trackHeight(el: HTMLElement) {
    const observer = new ResizeObserver(([entry]) => {
      headerH = entry.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }
  const focusedGroup = (fn: (repo: string) => unknown) => () => {
    const g = inbox.groupOf(inbox.focusId);
    if (g) fn(g.repo);
  };

  /**
   * For the keys that clear the focused row or its repo: only when that row can be seen. A
   * selection is made on purpose and counted in the bar above the list, so what acts on one
   * (`orSelection`) works wherever its rows are.
   */
  const ifInView =
    (fn: () => unknown, orSelection = false) =>
    () => {
      if ((orSelection && inbox.selection.length) || inbox.focusInView()) fn();
    };

  async function allDone() {
    // The threads counted in the question are the ones marked, whatever a refresh meanwhile lists.
    // Those that have just arrived aren't: markAllDone() leaves them, and says so.
    const ids = inbox.visibleIds.filter((id) => !inbox.arrived.has(id));
    if (ids.length > ASK_ALL_DONE_OVER) {
      const ok = await confirmDialog.ask(
        inbox.filtersActive
          ? `Mark all ${ids.length} notifications that match the filters done?`
          : `Mark all ${ids.length} notifications done?`,
        "GitHub can't undo this. Undo (u) brings them back in this inbox only.",
        `Mark ${ids.length} done`,
      );
      if (!ok) return;
    }
    return inbox.markAllDone(ids);
  }

  /**
   * Enter opens a row as a click on it does: in the background if the settings say so. With Shift
   * it comes to the front whatever they say (o is always the background).
   */
  const enterInBackground = (e: KeyboardEvent) => !e.shiftKey && inbox.settings.openInBackground;

  const KEYS: Record<string, (e: KeyboardEvent) => unknown> = {
    j: () => inbox.moveFocus(1),
    k: () => inbox.moveFocus(-1),
    ArrowDown: () => inbox.moveFocus(1),
    ArrowUp: () => inbox.moveFocus(-1),
    J: () => inbox.moveGroup(1),
    K: () => inbox.moveGroup(-1),
    Enter: (e) => inbox.focusId && inbox.open(inbox.focusId, enterInBackground(e)),
    o: () => inbox.focusId && inbox.open(inbox.focusId, true),
    x: () => inbox.focusId && inbox.toggleSelect(inbox.focusId),
    '*': () => inbox.selectAllToggle(),
    r: () => {
      if (inbox.doneMode) return;
      if (inbox.selection.length) {
        inbox.markSelectionRead();
      } else if (inbox.focusInView()) {
        inbox.markRead(inbox.targets());
        inbox.moveFocus(1);
      }
    },
    R: () => {
      if (!inbox.doneMode && inbox.focusInView()) focusedGroup((r) => inbox.markGroupRead(r))();
    },
    e: ifInView(() => inbox.markDone(inbox.targets()), true),
    E: ifInView(focusedGroup((r) => inbox.markGroupDone(r))),
    A: allDone,
    m: ifInView(() => inbox.unsubscribe(inbox.targets()), true),
    u: () => inbox.undo(),
    p: () => inbox.togglePeek(),
    z: focusedGroup((r) => inbox.toggleCollapse(r)),
    Z: () => inbox.collapsed.clear(),
    '/': () => filterEl?.focus(),
    '.': () => inbox.refresh(),
    '?': () => help.open(),
    // The peek first: a second Esc then clears the selection.
    Escape: () => {
      if (inbox.peekOpen) inbox.peekOpen = false;
      else inbox.selected.clear();
    },
    h: toggleHistory,
  };

  /** In the History view: navigation only, none of the inbox's actions on hidden rows. */
  const openFocused = (background: boolean) => {
    const rec = historyView.focused();
    if (rec) historyView.openRecord(rec, background);
  };
  const HISTORY_KEYS: Record<string, (e: KeyboardEvent) => unknown> = {
    j: () => historyView.moveFocus(1),
    k: () => historyView.moveFocus(-1),
    ArrowDown: () => historyView.moveFocus(1),
    ArrowUp: () => historyView.moveFocus(-1),
    Enter: (e) => openFocused(enterInBackground(e)),
    o: () => openFocused(true),
    u: () => inbox.undo(),
    '/': () => historyEl?.focusSearch(),
    '?': () => help.open(),
    h: toggleHistory,
  };

  /**
   * The key a shortcut is looked up by. For a letter, Shift decides the case and Caps Lock doesn't:
   * with Caps Lock on, the e key reports "E" without Shift, which would turn Done for one row into
   * Done for the whole repo, and a key that means nothing (a) into Done for everything. Other keys
   * as they come, since what Shift makes of them depends on the keyboard layout.
   */
  function shortcutKey(e: KeyboardEvent): string {
    if (!/^[a-z]$/i.test(e.key)) return e.key;
    return e.shiftKey ? e.key.toUpperCase() : e.key.toLowerCase();
  }

  function onKeydown(e: KeyboardEvent) {
    const t = keyTarget(e);
    if (t instanceof HTMLElement && t.matches('input[type=search], input[type=text], textarea')) {
      if (e.key === 'Escape' || e.key === 'Enter') t.blur();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || help.isOpen() || confirmDialog.isOpen()) return;
    // Enter on a focused link or button activates that control, as it does everywhere else.
    if (e.key === 'Enter' && t instanceof Element && t.closest('a, button')) return;
    const fn = (showingHistory ? HISTORY_KEYS : KEYS)[shortcutKey(e)];
    if (fn) {
      e.preventDefault();
      fn(e);
    }
  }

  function onVisibility() {
    if (host().visible() && Date.now() - inbox.lastFetch > 30_000) inbox.catchUp();
  }

  $effect(() => {
    host().setTitle(inbox.count ? `(${inbox.count}) Notifications` : 'Notifications');
  });

  onMount(() => {
    // The address may say History (a reload, or Forward into it); the history needs the settings first.
    inbox.init().then(() => historyView.sync());

    // The settings and the account in use as stored now (the account as the background describes
    // it: this page never reads the credentials). Only the latest of overlapping reads is applied.
    let reads = 0;
    const reapply = async () => {
      const mine = ++reads;
      const [settings, account] = await Promise.all([getSettings(), accountInUse()]);
      if (mine === reads) inbox.applySettings(settings, account);
    };
    const onStorage = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area !== 'local') return;
      // Threads opened or marked done in another inbox tab.
      const opened = openedChanges(changes);
      if (opened.length) inbox.syncOpened(opened);
      const restored = restoredChanges(changes);
      if (restored.length) inbox.syncRestored(restored);
      if (Object.keys(changes).some((k) => k in inbox.settings)) reapply();
    };
    browser.storage.onChanged.addListener(onStorage);
    // Signed in or out, a token saved or removed, a sign-in renewed or lapsed: here or anywhere else.
    const offCredentials = host().onCredentialsChanged(reapply);

    // From the background: the unread list changed, or the toolbar button brought this inbox to
    // the front (the background did that). Only from the background, which sends from no tab: a
    // content script's messages reach the extension's pages too.
    const onMessage = (msg: unknown, sender: { tab?: unknown }) => {
      if (sender.tab) return;
      const type = (msg as { type?: unknown } | null)?.type;
      if (type === UNREAD_CHANGED_MESSAGE) inbox.unreadChanged();
      if (type === INBOX_FOCUSED_MESSAGE) inbox.load(false);
    };
    browser.runtime.onMessage.addListener(onMessage);

    const h = host();
    const off = [
      h.onKeydown(onKeydown),
      h.historyEntry.onChange(() => historyView.sync()),
      // Closing or reloading drops whatever is still to be sent (it lives in this page): ask first.
      h.guardLeaving(() => inbox.saving > 0),
      h.onVisibilityChange(onVisibility),
    ];

    return () => {
      browser.storage.onChanged.removeListener(onStorage);
      offCredentials();
      browser.runtime.onMessage.removeListener(onMessage);
      for (const f of off) f();
    };
  });

  const loadProgress = $derived(inbox.bar.progress);

  const setShowRead = (showRead: Settings['showRead']) => setSettings({ showRead });
</script>

<header {@attach trackHeight} data-sticky class="sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b border-line bg-subtle px-5 py-2.5 max-md:px-3">
  <div class="flex items-center gap-2">
    <img src={ICON} alt="" width="22" height="22" />
    <h1 class="text-base font-semibold">Notifications</h1>
    {#if inbox.all.length}<span class="pill">{inbox.count}</span>{/if}
  </div>
  {#if showingHistory}
    <h2 class="text-base font-semibold text-muted">/ History</h2>
  {:else}
    <input
      bind:this={filterEl}
      bind:value={inbox.filterText}
      type="search"
      class="field max-w-[520px] min-w-[200px] flex-1"
      placeholder="Filter title / repo / #number   ( / )"
      autocomplete="off"
    />
    {#if !inbox.doneMode}
      <label class="flex cursor-pointer items-center gap-1 text-muted select-none">
        <input type="checkbox" checked={inbox.settings.showRead} onchange={(e) => setShowRead(e.currentTarget.checked)} />
        Show read
      </label>
    {/if}
    <button type="button" class="icon-btn border-line bg-canvas" title="Refresh (.)" onclick={() => inbox.refresh()}>
      <Sync class="size-4 {inbox.loading ? 'animate-spin' : ''}" />
    </button>
    <span class="text-xs text-muted">{inbox.status}</span>
  {/if}
  {#if inbox.saving}
    <span class="text-xs text-muted" title="Changes still being sent to GitHub" data-saving>Saving {inbox.saving}…</span>
  {/if}
  <nav class="ml-auto flex items-center gap-3.5 text-[0.875rem]">
    {#if inbox.settings.historyEnabled}
      <button type="button" class="link-btn" data-nav-history onclick={toggleHistory}
        >{showingHistory ? 'Inbox' : 'History'} <kbd>h</kbd></button
      >
    {/if}
    <button type="button" class="link-btn" title="Keyboard shortcuts" onclick={() => help.open()}>Shortcuts <kbd>?</kbd></button>
    <a href="https://github.com/notifications?native=1" title="GitHub's own page (this tab then stays on it)">GitHub view</a>
    <button type="button" class="link-btn" onclick={openSettings}>Settings</button>
  </nav>
  {#if inbox.bar.shown && !showingHistory}
    <!-- Over the header's bottom border, so nothing moves when it comes and goes. -->
    <div
      class="absolute inset-x-0 -bottom-px h-0.5 overflow-hidden transition-opacity duration-200 {inbox.bar.fading
        ? 'opacity-0'
        : ''}"
      role="progressbar"
      aria-label="Loading notifications"
      aria-valuemin={0}
      aria-valuemax={loadProgress.total || undefined}
      aria-valuenow={loadProgress.total ? loadProgress.done : undefined}
      data-load-bar
    >
      {#if loadProgress.filled}
        <div
          class="h-full bg-accent transition-[width] duration-200 motion-reduce:transition-none"
          style:width="{loadProgress.filled * 100}%"
        ></div>
      {:else}
        <div class="load-bar-moving h-full w-1/4 bg-accent"></div>
      {/if}
    </div>
  {/if}
</header>

{#if !showingHistory}
  <Chips />
  <BulkBar />
{/if}

{#if inbox.notice}
  <div class="mx-5 mt-3 rounded-md border border-line bg-subtle px-3.5 py-2.5" role="status" data-notice>
    {inbox.notice.text}{#if inbox.notice.settingsLink}<button type="button" class="link-btn" onclick={openSettings}
        >{inbox.notice.settingsLink}</button
      >{/if}{inbox.notice.after ?? ''}
    {#if inbox.notice.retry}
      <!-- The button stays put while it runs (a focused one that went away would drop the focus). -->
      <span class="ml-1 inline-flex flex-wrap items-center gap-3">
        <button type="button" class="btn btn-sm" onclick={() => inbox.refresh()}
          >{inbox.loading ? 'Trying again…' : 'Try again'}</button
        >
        <a href="https://github.com/notifications?native=1" title="GitHub's own page (this tab then stays on it)"
          >Open GitHub's notifications</a
        >
      </span>
    {/if}
  </div>
{/if}

{#if showingHistory}
  <HistoryView bind:this={historyEl} />
{:else}
<NewAbove />
<main class="max-w-7xl px-5 pt-3 pb-20 max-md:px-3">
  {#each inbox.groups as g (g.repo)}
    <RepoGroup {g} />
  {:else}
    {#if inbox.hasToken}
      <div class="py-16 text-center text-base text-muted">
        {#if inbox.loading && !inbox.all.length}
          Loading…{inbox.bar.shown && loadProgress.total ? ` ${loadProgress.done} of ${loadProgress.total}` : ''}
        {:else if inbox.all.length && inbox.filtersActive}
          Nothing matches the current filters.
        {:else if inbox.lastFetch}
          <Check class="mx-auto mb-3 size-10 text-open" />All caught up.
        {/if}
      </div>
    {/if}
  {/each}
</main>
{/if}

<div class="fixed right-5 bottom-5 z-20 flex flex-col gap-2" aria-live="polite">
  {#each inbox.toasts as t (t.id)}
    <div
      class="max-w-[420px] rounded-md border border-line px-3.5 py-2.5 shadow-lg
        {t.kind === 'error' ? 'bg-danger-bg text-danger-fg' : 'bg-subtle'}"
    >
      {t.msg}
    </div>
  {/each}
  {#if inbox.undoable}
    <div class="flex max-w-[420px] items-center gap-3 rounded-md border border-line bg-subtle px-3.5 py-2 shadow-lg" data-undo>
      <span class="flex-1">{inbox.undoable.msg}</span>
      <button type="button" class="btn btn-sm" title="Undo (u)" onclick={() => inbox.undo()}>Undo</button>
      <button type="button" class="icon-btn" title="Dismiss" aria-label="Dismiss" onclick={() => inbox.dismissUndo()}>
        <X class="size-3" />
      </button>
    </div>
  {/if}
</div>

<HelpDialog bind:this={help} />
<ConfirmDialog bind:this={confirmDialog} />
