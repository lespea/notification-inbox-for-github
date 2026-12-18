<script lang="ts">
  /**
   * A question in the page, answered with a button: no confirm(), whose box belongs to the browser
   * and can't be styled. The confirm button has the focus, so Enter confirms; Esc cancels.
   */
  let dialog: HTMLDialogElement;
  let confirmBtn: HTMLButtonElement;
  let question = $state('');
  let detail = $state('');
  let confirmLabel = $state('');
  let settle: ((ok: boolean) => void) | null = null;

  /** Resolves to true for the confirm button; false for Cancel or Esc. */
  export function ask(q: string, more: string, label: string): Promise<boolean> {
    settle?.(false);
    question = q;
    detail = more;
    confirmLabel = label;
    // Esc closes without a value, which would leave the previous answer in returnValue.
    dialog.returnValue = '';
    dialog.showModal();
    confirmBtn.focus();
    return new Promise((resolve) => {
      settle = resolve;
    });
  }

  export function isOpen() {
    return dialog.open;
  }

  function onClose() {
    const s = settle;
    settle = null;
    s?.(dialog.returnValue === 'confirm');
  }
</script>

<dialog
  bind:this={dialog}
  onclose={onClose}
  class="m-auto max-w-[460px] rounded-lg border border-line bg-canvas px-6 py-4 text-fg backdrop:bg-black/40"
  data-confirm
>
  <h2 class="mb-2 text-base font-semibold">{question}</h2>
  {#if detail}<p class="text-muted">{detail}</p>{/if}
  <div class="mt-4 flex justify-end gap-2">
    <button type="button" class="btn" onclick={() => dialog.close('cancel')}>Cancel</button>
    <button type="button" class="btn" bind:this={confirmBtn} onclick={() => dialog.close('confirm')} data-confirm-ok
      >{confirmLabel}</button
    >
  </div>
</dialog>
