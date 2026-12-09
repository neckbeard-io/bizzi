// Downloaded ui layers on the phone (docs/fleet-updates.md §6.4): `window.bizziNative.ui`, a thin facade over
// the app's own native plugin `BizziUi` (android/…/BizziUiPlugin.java), and the "the ui came up" signal the
// plugin's fallback waits for. Android only: on iOS there is no plugin and `ui` is left out.

/** A staged ui and the native API level it needs. `id` is the layer's sha256 (64 hex). */
export interface NativeUiRef {
  id: string;
  shellApi: number;
}

export interface NativeUiState {
  /** This app's native API level (same as `bizziNative.shellApi`). */
  shellApi: number;
  /** The app's release version (the bundled ui's), e.g. `0.2.1-dev.7`. Absent from apps before this field. */
  appVersion?: string | null;
  /** The ui the WebView is served from right now; null: the bundled one. */
  active: string | null;
  /** The ui the next launch serves; null: the bundled one. */
  current: NativeUiRef | null;
  previous: NativeUiRef | null;
  /** `current` hasn't come up yet since it was activated. */
  trial: boolean;
  /** The last ui that failed to load and why (the app went back to the bundled ui). */
  lastFailure: { id: string; reason: string; at: string } | null;
}

export interface StageUiOptions {
  /** `sha256:<hex>` or `<hex>`: the layer's hash; the download is checked against it. */
  id: string;
  /** Where to download the .tar.gz (the hub's `/api/updates/blob/<hex>`). */
  url: string;
  /** E.g. `{ authorization: 'Bearer …' }`. */
  headers?: Record<string, string>;
  /** The build's `shellApi`: the native API level the ui needs. */
  shellApi: number;
}

/**
 * What the update client calls. Rejections carry a `code`: bad-id, hash-mismatch, invalid-layer,
 * not-staged, needs-shell, download-failed, io.
 */
export interface NativeUiLayers {
  state(): Promise<NativeUiState>;
  /** Download, verify and unpack a layer (adds this app's native-bridge.js). Staging a staged id is a no-op. */
  stage(o: StageUiOptions): Promise<NativeUiRef>;
  /** Serve a staged ui from now on and reload onto it (same route, drafts kept). Refused when it needs a newer app. */
  activate(id: string): Promise<NativeUiState>;
  /** Back to the previous ui, or the bundled one. */
  revert(): Promise<NativeUiState>;
  /** Remove staged uis other than current and previous. */
  prune(): Promise<{ removed: string[] }>;
}

/** The native plugin's surface (`registerPlugin('BizziUi')`). */
export interface BizziUiPlugin {
  getState(): Promise<NativeUiState>;
  stage(o: StageUiOptions): Promise<NativeUiRef>;
  activate(o: { id: string }): Promise<NativeUiState>;
  revert(): Promise<NativeUiState>;
  prune(): Promise<{ removed: string[] }>;
  ready(): Promise<void>;
}

const UI_ID = /^(sha256:)?[0-9a-f]{64}$/;

export function createUiLayers(plugin: BizziUiPlugin): NativeUiLayers {
  return {
    state: () => plugin.getState(),
    async stage(o) {
      if (!o || typeof o.id !== 'string' || !UI_ID.test(o.id)) throw new TypeError('bizziNative.ui.stage: id must be a sha256 hash');
      if (typeof o.url !== 'string' || !/^https?:\/\//.test(o.url)) throw new TypeError('bizziNative.ui.stage: url must be http(s)');
      if (!Number.isInteger(o.shellApi) || o.shellApi < 0) throw new TypeError('bizziNative.ui.stage: shellApi must be a whole number');
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(o.headers ?? {})) if (typeof v === 'string') headers[k] = v;
      return plugin.stage({ id: o.id, url: o.url, headers, shellApi: o.shellApi });
    },
    async activate(id) {
      if (typeof id !== 'string' || !UI_ID.test(id)) throw new TypeError('bizziNative.ui.activate: id must be a sha256 hash');
      return plugin.activate({ id });
    },
    revert: () => plugin.revert(),
    prune: () => plugin.prune(),
  };
}

export interface MountWatchDeps {
  /** Whether the ui has mounted (React rendered into #root). */
  mounted(): boolean;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(t: unknown): void;
}

/**
 * Calls `onMounted` once the ui has rendered into #root (checked every `intervalMs`, for up to `giveUpMs`).
 * The native side falls back to the bundled ui when this never comes. Returns a cancel function.
 */
export function whenUiMounted(deps: MountWatchDeps, onMounted: () => void, intervalMs = 250, giveUpMs = 120_000): () => void {
  let left = Math.ceil(giveUpMs / intervalMs);
  let done = false;
  const t = deps.setInterval(() => {
    if (done) return;
    if (deps.mounted()) {
      done = true;
      deps.clearInterval(t);
      onMounted();
    } else if (--left <= 0) {
      done = true;
      deps.clearInterval(t);
    }
  }, intervalMs);
  return () => {
    done = true;
    deps.clearInterval(t);
  };
}

/** #root has content: the ui's bundle ran and React mounted. */
export function rootMounted(doc: { getElementById(id: string): { childElementCount: number } | null }): boolean {
  return (doc.getElementById('root')?.childElementCount ?? 0) > 0;
}
