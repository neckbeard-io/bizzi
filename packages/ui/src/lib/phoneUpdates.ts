// The phone app's ui updates (docs/fleet-updates.md §6.4): the Android app follows an update track on its
// hub (Stable, Dev or Dev, fast) and moves its WebView onto each new build's ui layer, through the app's
// native `window.bizziNative.ui` (apps/mobile/src/bridge/ui.ts). The APK itself still updates by hand.
//
// When: at start, when the app comes back to the foreground, every few minutes while it is open, and when
// the hub says a track's target changed. A ui downloaded at start or on resume is switched to at once (the
// page has only just appeared); one downloaded while the app is in use waits for the next resume, or for
// "Reload now" in Settings, so the page never reloads under the user's fingers. Never a downgrade: a target
// older than what runs (the APK's bundled ui or a downloaded one) is left alone.

import { UPDATE_TRACKS, blobHex, type FleetBuildInfo, type UpdateTrack } from '@bizzi/protocol';
import { compareVersions } from './fleet.ts';

/** `window.bizziNative.ui`'s state (apps/mobile/src/bridge/ui.ts `NativeUiState`). */
export interface PhoneUiState {
  shellApi: number;
  appVersion?: string | null;
  active: string | null;
  current: { id: string; shellApi: number } | null;
  previous: { id: string; shellApi: number } | null;
  trial: boolean;
  lastFailure: { id: string; reason: string; at: string } | null;
}

/** `window.bizziNative.ui` (Android app only). */
export interface PhoneUiLayers {
  state(): Promise<PhoneUiState>;
  stage(o: { id: string; url: string; headers?: Record<string, string>; shellApi: number }): Promise<{ id: string; shellApi: number }>;
  activate(id: string): Promise<PhoneUiState>;
  revert(): Promise<PhoneUiState>;
  prune(): Promise<{ removed: string[] }>;
}

/** The phone app's ui layers, or null (browsers, the desktop app, iOS, older phone apps). */
export function phoneUiLayers(): PhoneUiLayers | null {
  const n = (globalThis as { bizziNative?: { ui?: Partial<PhoneUiLayers> } }).bizziNative;
  const ui = n?.ui;
  return ui && typeof ui.state === 'function' && typeof ui.stage === 'function' && typeof ui.activate === 'function' ? (ui as PhoneUiLayers) : null;
}

export interface UpdatesList {
  builds: FleetBuildInfo[];
  targets: Record<string, string>;
}

/** What to do about the track's target. */
export type PhonePlan =
  | { kind: 'none'; reason: string }
  | { kind: 'current'; version: string | null; reason: string }
  | { kind: 'needs-app'; build: FleetBuildInfo; reason: string }
  | { kind: 'failed'; build: FleetBuildInfo; reason: string }
  | { kind: 'update'; build: FleetBuildInfo; uiId: string; nativeApi: number };

/** The version the phone shows right now: the downloaded ui's build, else the app's own. Null when unknown. */
export function runningPhoneVersion(state: PhoneUiState, builds: readonly FleetBuildInfo[]): string | null {
  if (state.active) return builds.find((b) => blobHex(b.manifest.layers.ui.hash) === state.active)?.version ?? null;
  return state.appVersion ?? null;
}

/** Pure: compare the track's target with what the phone runs. */
export function planPhoneUpdate(list: UpdatesList | null, track: UpdateTrack, state: PhoneUiState): PhonePlan {
  if (!list) return { kind: 'none', reason: "The hub doesn't serve updates." };
  const version = list.targets[track];
  const build = version ? list.builds.find((b) => b.version === version) : undefined;
  if (!build) return { kind: 'none', reason: 'No build on this track yet.' };
  const uiId = blobHex(build.manifest.layers.ui.hash);
  const running = runningPhoneVersion(state, list.builds);
  if (state.active === uiId) return { kind: 'current', version: build.version, reason: 'Up to date.' };
  const nativeApi = build.manifest.nativeApi;
  if (nativeApi === undefined) return { kind: 'current', version: running, reason: `v${build.version} was built before phones took interface updates.` };
  if (running && compareVersions(build.version, running) <= 0) return { kind: 'current', version: running, reason: 'Up to date.' };
  if (nativeApi > state.shellApi) return { kind: 'needs-app', build, reason: `v${build.version} needs a newer app: install its APK from the release page.` };
  if (state.lastFailure?.id === uiId) return { kind: 'failed', build, reason: `v${build.version} didn't start on this phone (${state.lastFailure.reason}); staying on the current interface.` };
  return { kind: 'update', build, uiId, nativeApi };
}

export type PhoneUpdatePhase = 'idle' | 'checking' | 'downloading' | 'ready' | 'switching' | 'current' | 'needs-app' | 'failed' | 'unavailable' | 'error';

export interface PhoneUpdateStatus {
  phase: PhoneUpdatePhase;
  track: UpdateTrack;
  /** Tracks the hub has a target for (Dev, fast only once it has one). */
  tracks: UpdateTrack[];
  /** What the phone runs: a version when known. */
  running: string | null;
  /** Whether that is a downloaded ui (else the app's built-in one). */
  downloaded: boolean;
  /** The track's target version. */
  target: string | null;
  message: string | null;
  checkedAt: number | null;
}

/** Why a check runs: start/resume/manual may switch at once, the others only download. */
export type CheckReason = 'start' | 'resume' | 'manual' | 'poll' | 'event';

export interface PhoneUpdaterDeps {
  ui: PhoneUiLayers;
  listUpdates(): Promise<UpdatesList | null>;
  /** The hub's https base, e.g. `https://bizzi.example.com`. */
  hubBase: string;
  token(): Promise<string | undefined>;
  loadTrack(): UpdateTrack | null;
  saveTrack(t: UpdateTrack): void;
  now?(): number;
  log?(level: 'info' | 'warn', message: string, fields?: Record<string, unknown>): void;
}

/** How long after a start or resume a finished download may still switch at once. */
export const SWITCH_WINDOW_MS = 30_000;

export function defaultTrack(appVersion: string | null | undefined): UpdateTrack {
  return appVersion && /-dev\./.test(appVersion) ? 'dev' : 'stable';
}

export class PhoneUpdater {
  readonly #d: PhoneUpdaterDeps;
  #status: PhoneUpdateStatus;
  readonly #listeners = new Set<() => void>();
  #running: Promise<void> | null = null;
  #again: CheckReason | null = null;
  /** A staged ui waiting for a quiet moment. */
  #pending: string | null = null;

  constructor(deps: PhoneUpdaterDeps) {
    this.#d = deps;
    this.#status = { phase: 'idle', track: deps.loadTrack() ?? 'stable', tracks: ['stable', 'dev'], running: null, downloaded: false, target: null, message: null, checkedAt: null };
  }

  get status(): PhoneUpdateStatus {
    return this.#status;
  }

  subscribe(l: () => void): () => void {
    this.#listeners.add(l);
    return () => this.#listeners.delete(l);
  }

  #set(p: Partial<PhoneUpdateStatus>): void {
    this.#status = { ...this.#status, ...p };
    for (const l of this.#listeners) l();
  }

  setTrack(track: UpdateTrack): Promise<void> {
    this.#d.saveTrack(track);
    this.#pending = null;
    this.#set({ track });
    return this.check('manual');
  }

  /** Switch to a downloaded ui now (Settings › Reload now). */
  async applyNow(): Promise<void> {
    if (this.#pending) await this.#activate(this.#pending);
  }

  /** Run a check; one at a time (a check asked for meanwhile runs after it, once). */
  check(reason: CheckReason): Promise<void> {
    if (this.#running) {
      if (!this.#again || reason === 'start' || reason === 'resume' || reason === 'manual') this.#again = reason;
      return this.#running;
    }
    this.#running = this.#check(reason).finally(() => {
      this.#running = null;
      const next = this.#again;
      this.#again = null;
      if (next) void this.check(next);
    });
    return this.#running;
  }

  async #check(reason: CheckReason): Promise<void> {
    const now = this.#d.now ?? Date.now;
    const started = now();
    const quiet = reason === 'start' || reason === 'resume' || reason === 'manual';
    const { ui } = this.#d;
    this.#set({ phase: 'checking', message: null });
    try {
      const [list, state] = await Promise.all([this.#d.listUpdates(), ui.state()]);
      if (!this.#d.loadTrack()) this.#set({ track: defaultTrack(state.appVersion) });
      const track = this.#status.track;
      const tracks = UPDATE_TRACKS.filter((t) => t !== 'dev-fast' || !!list?.targets['dev-fast']);
      const base = { tracks, checkedAt: now(), downloaded: state.active !== null, running: list ? runningPhoneVersion(state, list.builds) : (state.appVersion ?? null), target: list?.targets[track] ?? null };
      const plan = planPhoneUpdate(list, track, state);
      switch (plan.kind) {
        case 'none':
          return this.#set({ ...base, phase: 'unavailable', message: plan.reason });
        case 'current':
          this.#pending = null;
          void ui.prune().catch(() => {});
          return this.#set({ ...base, phase: 'current', message: plan.reason });
        case 'needs-app':
          return this.#set({ ...base, phase: 'needs-app', message: plan.reason });
        case 'failed':
          return this.#set({ ...base, phase: 'failed', message: plan.reason });
        case 'update': {
          const { build, uiId, nativeApi } = plan;
          if (this.#pending !== uiId) {
            this.#set({ ...base, phase: 'downloading', message: `Downloading v${build.version}…` });
            const token = await this.#d.token();
            await ui.stage({
              id: uiId,
              url: `${this.#d.hubBase.replace(/\/+$/, '')}/api/updates/blob/${uiId}`,
              headers: token ? { authorization: `Bearer ${token}` } : {},
              shellApi: nativeApi,
            });
            this.#pending = uiId;
            this.#d.log?.('info', 'phone ui staged', { version: build.version, uiId, track });
          }
          if (quiet && now() - started <= SWITCH_WINDOW_MS) return this.#activate(uiId, build.version);
          return this.#set({ ...base, phase: 'ready', message: `v${build.version} is ready: it switches over when you next open the app.` });
        }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.#d.log?.('warn', 'phone ui update failed', { reason, error: message });
      this.#set({ phase: 'error', message, checkedAt: now() });
    }
  }

  async #activate(uiId: string, version?: string): Promise<void> {
    this.#d.log?.('info', 'phone ui switching', { uiId, version });
    this.#set({ phase: 'switching', message: version ? `Switching to v${version}…` : 'Switching…' });
    // The WebView reloads onto the new ui (same route, drafts kept); this page goes away.
    await this.#d.ui.activate(uiId);
    this.#pending = null;
  }
}

// ---- running it in the app ---------------------------------------------------------------------

/** Checks while the app is open (on top of start, resume and the hub's `updates.changed`). */
export const POLL_MS = 10 * 60_000;
const TRACK_KEY = 'bizzi.phoneUpdates.track';

let active: PhoneUpdater | null = null;
const activeListeners = new Set<() => void>();

/** The running phone updater (Settings reads it), or null off the Android app or off a hub. */
export function currentPhoneUpdater(): PhoneUpdater | null {
  return active;
}

export function subscribePhoneUpdater(l: () => void): () => void {
  activeListeners.add(l);
  return () => activeListeners.delete(l);
}

function setActive(u: PhoneUpdater | null): void {
  active = u;
  for (const l of activeListeners) l();
}

export interface PhoneUpdateRuntime {
  ui: PhoneUiLayers;
  listUpdates(): Promise<UpdatesList | null>;
  hubBase: string;
  token(): Promise<string | undefined>;
  /** `updates.changed` from the hub. Returns an unsubscribe. */
  onTargetsChanged(cb: () => void): () => void;
  log?: PhoneUpdaterDeps['log'];
  storage: { load(key: string): string | null; save(key: string, value: string): void };
  doc: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
}

/** Start the updater for one hub connection (once it is open). Returns a stop function. */
export function startPhoneUpdates(rt: PhoneUpdateRuntime): () => void {
  const updater = new PhoneUpdater({
    ui: rt.ui,
    listUpdates: rt.listUpdates,
    hubBase: rt.hubBase,
    token: rt.token,
    loadTrack: () => {
      const t = rt.storage.load(TRACK_KEY);
      return (UPDATE_TRACKS as readonly string[]).includes(t ?? '') ? (t as UpdateTrack) : null;
    },
    saveTrack: (t) => rt.storage.save(TRACK_KEY, t),
    ...(rt.log ? { log: rt.log } : {}),
  });
  setActive(updater);
  void updater.check('start');
  let hiddenAt: number | null = null;
  const onVisibility = (): void => {
    if (rt.doc.visibilityState === 'hidden') hiddenAt = Date.now();
    else if (hiddenAt !== null) {
      hiddenAt = null;
      void updater.check('resume');
    }
  };
  rt.doc.addEventListener('visibilitychange', onVisibility);
  const poll = setInterval(() => {
    if (rt.doc.visibilityState === 'visible') void updater.check('poll');
  }, POLL_MS);
  const unsub = rt.onTargetsChanged(() => void updater.check('event'));
  return () => {
    clearInterval(poll);
    unsub();
    rt.doc.removeEventListener('visibilitychange', onVisibility);
    if (active === updater) setActive(null);
  };
}
