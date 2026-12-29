// Where an inbox row is on the screen. The keys act on the focused row, so whether it can be seen
// matters: a key that clears it must not reach one that was scrolled away, and a refresh must not
// move it from where you are looking.
import { tick } from 'svelte';
import { host } from './host';

function rowEl(id: string): HTMLElement | null {
  return host().root.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);
}

/** The row's box without the peek, which opens below it inside the same <li>. */
function rowBox(el: HTMLElement): DOMRect {
  return (el.firstElementChild ?? el).getBoundingClientRect();
}

/** At least half of the row is in the window and not under the header or the select-all bar. */
function onScreen(el: HTMLElement): boolean {
  const { top, bottom } = rowBox(el);
  const middle = (top + bottom) / 2;
  const bars = [...host().root.querySelectorAll('[data-sticky]')].map((b) => b.getBoundingClientRect().bottom);
  return middle >= Math.max(0, ...bars) && middle <= window.innerHeight;
}

export function rowOnScreen(id: string): boolean {
  const el = rowEl(id);
  return el !== null && onScreen(el);
}

/** Scroll the row into view once what changed is drawn. `block`: 'nearest' doesn't move one in view. */
export function scrollToRow(id: string, block: 'nearest' | 'center' | 'start' = 'nearest') {
  tick().then(() => rowEl(id)?.scrollIntoView({ block }));
}

/** The same for a repo's card (a collapsed one: its header is all there is to it). */
export function scrollToRepo(repo: string) {
  const card = () => host().root.querySelector<HTMLElement>(`[data-repo="${CSS.escape(repo)}"]`);
  tick().then(() => card()?.scrollIntoView({ block: 'nearest' }));
}

/**
 * Call before the list changes: once the change is drawn, what you are looking at is where it was
 * on the screen, whatever came or went above it: the row `id` (the focused one), or if that was
 * scrolled away, the first row on the screen that `stays` in the list. At the very top of the page
 * nothing is above the screen, so the page is left there.
 */
export function keepInPlace(id: string | null, stays: (id: string) => boolean = () => true) {
  if (window.scrollY <= 0) return;
  const focused = id ? rowEl(id) : null;
  const before =
    focused && onScreen(focused)
      ? focused
      : [...host().root.querySelectorAll<HTMLElement>('[data-row]')].find(
          (el) => stays(el.dataset.row as string) && onScreen(el),
        );
  if (!before) return;
  const anchor = before.dataset.row as string;
  const { top } = rowBox(before);
  tick().then(() => {
    const after = rowEl(anchor);
    const moved = after ? rowBox(after).top - top : 0;
    if (Math.abs(moved) >= 1) window.scrollBy({ top: moved, behavior: 'instant' });
  });
}

/** Those of the rows `ids` that are above what is on the screen: scrolled away, or under the header. */
export function rowsAbove(ids: string[]): string[] {
  const covered = coveredTop();
  return ids.filter((id) => {
    const el = rowEl(id);
    if (!el) return false;
    const { top, bottom } = rowBox(el);
    return (top + bottom) / 2 < covered;
  });
}

/** How much of the window's top the header and the select-all bar cover once the page is scrolled. */
function coveredTop(): number {
  const bars = [...host().root.querySelectorAll<HTMLElement>('[data-sticky]')];
  return bars.reduce((sum, b) => sum + (getComputedStyle(b).position === 'sticky' ? b.offsetHeight : 0), 0);
}

/**
 * Tell `fn` whether `el` can be seen, now and whenever that changes: most of it in the window, not
 * under the header, and the inbox itself visible. Returns the function that stops it.
 */
export function whileSeen(el: HTMLElement, fn: (seen: boolean) => void): () => void {
  let inWindow = false;
  const update = () => fn(inWindow && host().visible());
  const observer = new IntersectionObserver(
    (entries) => {
      inWindow = entries[entries.length - 1].isIntersecting;
      update();
    },
    { rootMargin: `-${Math.round(coveredTop())}px 0px 0px 0px`, threshold: 0.5 },
  );
  observer.observe(el);
  const off = host().onVisibilityChange(update);
  return () => {
    observer.disconnect();
    off();
    fn(false);
  };
}
