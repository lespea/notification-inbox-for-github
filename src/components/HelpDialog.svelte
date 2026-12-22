<script lang="ts">
  import { ASK_ALL_DONE_OVER, inbox } from '../lib/inbox.svelte';

  let dialog: HTMLDialogElement;

  export function open() {
    dialog.showModal();
  }

  export function isOpen() {
    return dialog.open;
  }

  /**
   * A click outside the box closes it. Such a click lands on the dialog element itself (its
   * backdrop), as does one on the box's own padding, so tell them apart by where it was.
   */
  function onClick(e: MouseEvent) {
    if (e.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside = e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom;
    if (!inside) dialog.close();
  }

  const ALL_KEYS: [string[], string][] = [
    [['j', 'k'], 'Next / previous notification'],
    [['J', 'K'], 'Next / previous repo'],
    [['Enter'], 'Open, as a click does (in a background tab if the settings say so)'],
    [['Shift+Enter'], 'Open and go to the tab'],
    [['o'], 'Open in a background tab'],
    [['p'], 'Peek: what was said last, labels, checks (stays with the focused row)'],
    [['x'], 'Select / deselect'],
    [['*'], 'Select all visible / none'],
    [['r'], 'Mark read (selection or focused)'],
    [['R'], 'Mark whole repo read'],
    [['e'], 'Done (selection or focused)'],
    [['E'], 'Done for the rows the repo shows; its next ones then come up'],
    [['A'], `Done for everything listed (all that matches the filters; asks first above ${ASK_ALL_DONE_OVER})`],
    [['m'], 'Unsubscribe + done'],
    [['u'], 'Undo the Done / Unsubscribe actions its toast lists'],
    [['z', 'Z'], 'Collapse repo / expand all'],
    [['/'], 'Filter (search in the history)'],
    [['h'], 'History / back to the inbox'],
    [['.'], 'Refresh'],
    [['Esc'], 'Close the peek / clear selection / leave filter'],
  ];
  const READ_ONLY = new Set(['r', 'R']);
  const KEYS = $derived(inbox.doneMode ? ALL_KEYS.filter(([k]) => !READ_ONLY.has(k[0])) : ALL_KEYS);
</script>

<dialog
  bind:this={dialog}
  onclick={onClick}
  class="m-auto rounded-lg border border-line bg-canvas px-6 py-4 text-fg backdrop:bg-black/40"
>
  <h2 class="mb-3 text-base font-semibold">Keyboard shortcuts</h2>
  <table>
    <tbody>
      {#each KEYS as [keys, desc] (desc)}
        <tr>
          <td class="py-0.5 pr-4">
            {#each keys as k, i (k)}{#if i}&nbsp;/&nbsp;{/if}<kbd>{k}</kbd>{/each}
          </td>
          <td>{desc}</td>
        </tr>
      {/each}
    </tbody>
  </table>
  <p class="mt-2 text-xs text-muted">Capital letters mean Shift: Caps Lock doesn't change what a key does.</p>
  <p class="mt-1 text-xs text-muted">
    With the highlighted row off screen, the keys that clear it or its repo scroll to it instead: press again to go ahead.
  </p>
  <form method="dialog" class="mt-4"><button type="submit" class="btn">Close</button></form>
</dialog>
