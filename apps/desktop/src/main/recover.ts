/**
 * How often a window whose renderer died is reloaded: up to `max` times within `windowMs`, so a page that
 * dies every time it loads ends up blank (and logged) instead of reloading forever.
 */
export class ReloadBudget {
  readonly #max: number;
  readonly #windowMs: number;
  #times: number[] = [];

  constructor(opts: { max?: number; windowMs?: number } = {}) {
    this.#max = opts.max ?? 3;
    this.#windowMs = opts.windowMs ?? 60_000;
  }

  /** Whether another reload is allowed at `now` (ms); counts it when it is. */
  take(now: number): boolean {
    this.#times = this.#times.filter((t) => now - t < this.#windowMs);
    if (this.#times.length >= this.#max) return false;
    this.#times.push(now);
    return true;
  }
}

/** Delay before reloading a window whose renderer died. */
export const RENDERER_RELOAD_DELAY_MS = 500;
