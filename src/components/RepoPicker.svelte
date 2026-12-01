<script lang="ts">
  // Multi-select with autocomplete (ARIA combobox + listbox): type to filter the options, arrow keys
  // and Enter (or a click) to pick one, picked ones as removable chips, Backspace in an empty box
  // removes the last. Focus stays in the text box throughout, as the ARIA combobox pattern has it.
  import X from '~icons/octicon/x-12';

  let {
    options,
    selected,
    onpick,
    label = 'Repositories',
  }: {
    /** In the order they are offered (most relevant first). */
    options: string[];
    selected: ReadonlySet<string>;
    onpick: (value: string, on: boolean) => void;
    label?: string;
  } = $props();

  const id = $props.id();
  const listId = `${id}-list`;
  const optionId = (i: number) => `${id}-opt-${i}`;
  /** Options listed at once; typing narrows the rest down. */
  const MAX = 50;

  let input: HTMLInputElement;
  let query = $state('');
  let open = $state(false);
  let active = $state(0);

  const matches = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return options.filter((o) => !selected.has(o) && (!q || o.toLowerCase().includes(q))).slice(0, MAX);
  });
  const activeIdx = $derived(Math.max(0, Math.min(active, matches.length - 1)));
  const expanded = $derived(open && matches.length > 0);

  function pick(value: string) {
    onpick(value, true);
    query = '';
    active = 0;
    input.focus();
  }

  function remove(value: string) {
    onpick(value, false);
    input.focus();
  }

  function onkeydown(e: KeyboardEvent) {
    // Keys handled here don't reach the page's shortcuts.
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    switch (e.key) {
      case 'ArrowDown':
        handled();
        if (!open) open = true;
        else active = Math.min(activeIdx + 1, matches.length - 1);
        break;
      case 'ArrowUp':
        handled();
        open = true;
        active = Math.max(activeIdx - 1, 0);
        break;
      case 'Home':
      case 'End':
        if (!expanded) break;
        handled();
        active = e.key === 'Home' ? 0 : matches.length - 1;
        break;
      case 'Enter':
        handled();
        if (expanded) pick(matches[activeIdx]);
        break;
      case 'Escape':
        if (expanded) {
          handled();
          open = false;
        } else if (query) {
          handled();
          query = '';
        }
        break;
      case 'Backspace': {
        const last = [...selected].at(-1);
        if (!query && last) {
          handled();
          remove(last);
        }
        break;
      }
      case 'Tab':
        open = false;
        break;
    }
  }
</script>

<div class="relative flex min-w-56 flex-1 flex-wrap items-center gap-1 rounded-md border border-line bg-canvas px-1.5 py-1 focus-within:outline-2 focus-within:outline-accent">
  {#if selected.size}
    <ul class="contents" aria-label="Selected {label.toLowerCase()}">
      {#each [...selected] as value (value)}
        <li class="contents">
          <button
            type="button"
            class="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full bg-accent px-2 py-px text-xs text-white"
            aria-label="Remove {value}"
            title="Remove {value}"
            onclick={() => remove(value)}
          >
            <span class="truncate">{value}</span><X class="size-3 shrink-0" aria-hidden="true" />
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  <input
    bind:this={input}
    bind:value={query}
    type="text"
    class="min-w-32 flex-1 bg-transparent px-1 py-0.5 text-fg outline-none"
    role="combobox"
    aria-label="Filter by {label.toLowerCase()}"
    aria-expanded={expanded}
    aria-controls={listId}
    aria-autocomplete="list"
    aria-activedescendant={expanded ? optionId(activeIdx) : undefined}
    placeholder={selected.size ? '' : `${label}…`}
    autocomplete="off"
    spellcheck="false"
    oninput={() => {
      open = true;
      active = 0;
    }}
    onfocus={() => (open = true)}
    onblur={() => (open = false)}
    onclick={() => (open = true)}
    {onkeydown}
  />
  <ul
    id={listId}
    role="listbox"
    aria-label={label}
    class="absolute top-full right-0 left-0 z-20 mt-1 max-h-72 overflow-y-auto rounded-md border border-line bg-canvas py-1 shadow-lg
      {expanded ? '' : 'hidden'}"
  >
    {#each matches as value, i (value)}
      <!-- Picked with the mouse on mousedown (so the text box keeps the focus) or from the text box
           with the keyboard; options are never focused themselves. -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <li
        id={optionId(i)}
        role="option"
        aria-selected={i === activeIdx}
        tabindex="-1"
        class="cursor-pointer truncate px-2.5 py-1 {i === activeIdx ? 'bg-sel' : ''}"
        onmousedown={(e) => {
          e.preventDefault();
          pick(value);
        }}
        onmousemove={() => (active = i)}
      >
        {value}
      </li>
    {/each}
  </ul>
</div>
