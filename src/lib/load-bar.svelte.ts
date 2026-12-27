// The progress bar of a load you are waiting for: when it shows, and how full it is.

/** A load that is over sooner than this shows no bar: one that only flashes makes it seem slower. */
const SHOW_AFTER_MS = 400;
/** Once it shows, it does for at least this long. */
const SHOW_AT_LEAST_MS = 300;
/** How long it fades at the end; the header's `duration-200` is the same. */
const FADE_MS = 200;

export interface LoadProgress {
  /** Requests answered, of those the load takes; `total` is 0 until that is known. */
  done: number;
  total: number;
  /** 0 to 1. Unlike done / total it never goes back, should the load turn out to take more. */
  filled: number;
}

const UNKNOWN: LoadProgress = { done: 0, total: 0, filled: 0 };

export class LoadBar {
  shown = $state(false);
  /** The load is over, and the bar on its way out. */
  fading = $state(false);
  progress = $state.raw<LoadProgress>(UNKNOWN);
  /** What the bar does next: show, fade or go. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  #waiting = false;
  #shownAt = 0;

  /** Somebody waits for the load that runs now, or for the one queued behind it. */
  start() {
    if (this.#waiting) return;
    this.#hide(); // the last load's, if it is still on its way out
    this.#waiting = true;
    this.#timer = setTimeout(() => {
      this.shown = true;
      this.#shownAt = Date.now();
    }, SHOW_AFTER_MS);
  }

  /** A fetch begins: what it takes isn't known yet. */
  reset() {
    this.progress = UNKNOWN;
  }

  report(done: number, total: number) {
    this.progress = { done, total, filled: Math.max(this.progress.filled, done / total) };
  }

  /** The load is over. After one that failed the bar just goes: filling up would say that it worked. */
  end(ok: boolean) {
    if (!this.#waiting) return;
    if (!ok || !this.shown) {
      this.#hide();
      return;
    }
    this.#waiting = false;
    this.progress = { ...this.progress, filled: 1 };
    this.#timer = setTimeout(
      () => {
        this.fading = true;
        this.#timer = setTimeout(() => this.#hide(), FADE_MS);
      },
      Math.max(0, SHOW_AT_LEAST_MS - (Date.now() - this.#shownAt)),
    );
  }

  #hide() {
    clearTimeout(this.#timer);
    this.#waiting = false;
    this.shown = false;
    this.fading = false;
  }
}
