// The window side of ui layers (docs/fleet-updates.md §6.1): which dir `app://bizzi` serves, moving the
// window onto a newly active ui, and falling back to the bundled ui when the active one doesn't come up.
//
// A load of a downloaded ui is on trial until the page calls one of the bridge hooks every ui calls as it
// starts (`setMenu`, `setChrome`, `log`; main reports them with `pageReady()`). If the page fails to load,
// its renderer dies first, or `readyTimeoutMs` passes, the store records the failure, the bundled ui
// becomes the one served and the window reloads onto it. The bundled ui is never on trial: it has nothing
// to fall back to.
//
// The window moves with a reload of the same URL, so the hash route stays; drafts live in localStorage,
// which belongs to the `app://bizzi` origin whichever dir serves it.
//
// When the app is about to update itself to the build the ui belongs to (`appUpdateTo`), a requested ui is
// held instead: the new app brings it, so reloading the window first would only blank it a moment before
// it closes anyway. If that update doesn't happen, the held ui is shown (`releaseHeld`).
//
// Electron-free: main/index.ts passes in the window operations.

import { compareSemver } from '../update/semver.ts';
import type { UiLayerState, UiLayerStore, UiRef, UiRequest } from './store.ts';

export const DEFAULT_READY_TIMEOUT_MS = 20_000;
/** A held ui is shown after this long even if nobody said the app's update failed. */
export const HOLD_MAX_MS = 10 * 60_000;

export interface UiLayerHostOptions {
  store: UiLayerStore;
  /** The ui inside the bundle (or the dev checkout's packages/ui/dist). */
  bundledDir: string;
  /** Reload the window's page in place (same URL, so the route stays). No-op when there is no window. */
  reloadWindow: () => void;
  log: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  /** The active ui changed (activate, revert, fallback): e.g. tell the core the new ui id. */
  onChange?: (active: UiRef | null, state: UiLayerState) => void;
  /** The version the app is about to install over itself without asking, or null. */
  appUpdateTo?: () => string | null;
  readyTimeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** What the update client calls (main process). Errors from stage/activate are `UiLayerError`s with a `code`. */
export interface UiLayerApi {
  /** Unpack a downloaded layer (`id`: `sha256:<hex>` or `<hex>`, checked against the file). */
  stageUi(id: string, tarPath: string, opts?: { shellApi?: number }): UiRef;
  /** Serve `id` and move the window onto it. Throws `needs-shell` when it needs a newer app. */
  activateUi(id: string): UiLayerState;
  /** Back to the previous ui (or the bundled one) and move the window onto it. */
  revertUi(): UiLayerState;
  /** Remove staged uis other than current and previous. */
  pruneUis(): string[];
  /** The id of the ui the window is served (null: the bundled one). */
  activeUiId(): string | null;
  state(): UiLayerState;
}

export class UiLayerHost implements UiLayerApi {
  private readonly o: UiLayerHostOptions;
  private active: UiRef | null;
  private trial: unknown = null;
  private trialId: string | null = null;
  private holdTimer: unknown = null;

  constructor(o: UiLayerHostOptions) {
    this.o = o;
    this.settleHeld();
    this.active = o.store.resolve();
    const s = o.store.readState();
    if (this.active) o.log('info', 'serving a downloaded ui', { uiId: this.active.id });
    else if (s.lastFailure) o.log('info', 'serving the bundled ui', { lastFailure: s.lastFailure });
  }

  /** The dir `app://bizzi` serves right now. */
  serveDir(): string {
    return this.active ? this.o.store.dirOf(this.active.id) : this.o.bundledDir;
  }

  activeUiId(): string | null {
    return this.active?.id ?? null;
  }

  state(): UiLayerState {
    return this.o.store.readState();
  }

  stageUi(id: string, tarPath: string, opts?: { shellApi?: number }): UiRef {
    const ref = this.o.store.stageUi(id, tarPath, opts);
    this.o.log('info', 'ui layer staged', { uiId: ref.id, shellApi: ref.shellApi });
    return ref;
  }

  activateUi(id: string): UiLayerState {
    const before = this.active?.id ?? null;
    const state = this.o.store.activate(id);
    this.switchTo(state.current, state, 'activated', before);
    return state;
  }

  revertUi(): UiLayerState {
    const before = this.active?.id ?? null;
    const state = this.o.store.revert();
    this.switchTo(state.current, state, 'reverted', before);
    return state;
  }

  pruneUis(): string[] {
    const removed = this.o.store.prune();
    if (removed.length) this.o.log('info', 'removed old ui layers', { removed });
    return removed;
  }

  /** A main-frame load of the page started (a reload, or the first load). */
  pageLoadStarted(): void {
    this.endTrial();
    // Checked again before every load: the dir may have gone since start-up.
    if (this.active && this.o.store.refusal(this.active)) {
      const refused = this.o.store.refusal(this.active)!;
      this.fallBack(this.active.id, refused.message, false);
      return;
    }
    if (!this.active) return;
    const id = this.active.id;
    this.trialId = id;
    const ms = this.o.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.trial = (this.o.setTimer ?? setTimeout)(() => {
      this.trial = null;
      if (this.trialId === id) this.pageFailed(`the page didn't start within ${Math.round(ms / 1000)} s`);
    }, ms);
  }

  /** The page called a bridge hook: it came up. */
  pageReady(): void {
    if (this.trialId) this.o.log('info', 'downloaded ui came up', { uiId: this.trialId });
    this.endTrial();
  }

  /**
   * The page failed to load or its renderer died. Only counts while a downloaded ui is on trial: once a
   * page is up, a later crash isn't the ui's doing as far as we can tell. True when it fell back to the
   * bundled ui (and reloaded the window); false leaves recovering to the caller.
   */
  pageFailed(reason: string): boolean {
    const id = this.trialId;
    if (!id || this.active?.id !== id) return false;
    this.endTrial();
    this.fallBack(id, reason, true);
    return true;
  }

  /** The dir holding the staged uis, state.json and request.json. */
  get root(): string {
    return this.o.store.root;
  }

  /** Apply `ui/request.json` if there is one (main calls this when the ui dir changes). */
  checkRequest(): void {
    const req = this.o.store.takeRequest();
    if (req) this.applyRequest(req);
  }

  /** Apply a request from another process. Errors are logged, not thrown. */
  applyRequest(req: UiRequest): void {
    try {
      const appVersion = req.action === 'activate' ? (this.o.appUpdateTo?.() ?? null) : null;
      if (req.action === 'activate' && appVersion && req.id !== this.activeUiId()) this.hold(req.id, appVersion);
      else if (req.action === 'activate') this.activateUi(req.id);
      else this.revertUi();
    } catch (err) {
      this.o.log('warn', 'ui layer request refused', { request: req, error: err instanceof Error ? err.message : String(err), code: (err as { code?: string }).code });
    }
  }

  /** The app isn't updating itself after all: show the ui that waited for it, if any. */
  releaseHeld(): void {
    this.endHold();
    const held = this.o.store.takeHeld();
    if (held) this.applyHeld(held.id);
  }

  private hold(id: string, version: string): void {
    this.o.store.hold(id, version);
    this.o.log('info', 'ui held; the app is updating itself and brings it', { uiId: id, version });
    this.endHold();
    this.holdTimer = (this.o.setTimer ?? setTimeout)(() => {
      this.holdTimer = null;
      this.releaseHeld();
    }, HOLD_MAX_MS);
    (this.holdTimer as { unref?: () => void } | null)?.unref?.();
  }

  /** At launch, before there is a window: the app updated (it brings the ui), or it didn't (show the held one). */
  private settleHeld(): void {
    const held = this.o.store.takeHeld();
    if (!held || compareSemver(this.o.store.appVersion, held.version) >= 0) return;
    try {
      this.o.store.activate(held.id);
    } catch (err) {
      this.o.log('warn', 'held ui refused', { uiId: held.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private applyHeld(id: string): void {
    this.o.log('info', 'the app did not update itself; showing the held ui', { uiId: id });
    try {
      this.activateUi(id);
    } catch (err) {
      this.o.log('warn', 'held ui refused', { uiId: id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private endHold(): void {
    if (this.holdTimer !== null) (this.o.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout)))(this.holdTimer);
    this.holdTimer = null;
  }

  private fallBack(id: string, reason: string, reload: boolean): void {
    this.o.log('error', 'downloaded ui failed; falling back to the bundled ui', { uiId: id, reason });
    const state = this.o.store.fail(id, reason);
    this.active = null;
    this.o.onChange?.(null, state);
    if (reload) this.o.reloadWindow();
  }

  private switchTo(next: UiRef | null, state: UiLayerState, why: string, before: string | null): void {
    this.active = next;
    if ((next?.id ?? null) === before) return;
    this.endTrial();
    this.o.log('info', `ui ${why}; moving the window onto it`, { from: before ?? 'bundled', to: next?.id ?? 'bundled' });
    this.o.onChange?.(next, state);
    this.o.reloadWindow();
  }

  private endTrial(): void {
    if (this.trial !== null) (this.o.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout)))(this.trial);
    this.trial = null;
    this.trialId = null;
  }
}
