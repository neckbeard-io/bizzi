// Downloaded ui layers on disk (docs/fleet-updates.md §6.1). The app serves `app://bizzi` from the active
// one, else from the ui inside the bundle.
//
//   <dataDir>/ui/<id>/              one ui: the layer's files (index.html, assets/…)
//   <dataDir>/ui/<id>/.complete     written last when staging: { shellApi, stagedAt }
//   <dataDir>/ui/<id>.tmp-*         staging in progress (pruned when older than an hour)
//   <dataDir>/ui/state.json         which ui is active: UiLayerState, written atomically
//   <dataDir>/ui/request.json       optional: another process (say, a core-side update client) asks the
//                                   app to `{ "action": "activate", "id": … }` or `{ "action": "revert" }`;
//                                   the app consumes it and the outcome shows in state.json
//
// `<id>` is the layer's content hash: the sha256 of its .tar.gz, as 64 lowercase hex (the `sha256:` of the
// manifest's `layers.ui.hash` dropped). Staging checks the tarball against it.
//
// Electron-free, so it is testable under plain Node; src/ui-layer/host.ts adds the window side.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractTarGz } from './tar.ts';

export const UI_LAYER_DIR = 'ui';
export const UI_STATE_FILE = 'state.json';
export const UI_REQUEST_FILE = 'request.json';
export const COMPLETE_FILE = '.complete';
const TMP_MAX_AGE_MS = 60 * 60 * 1000;

/** A ui and the shell API level it needs (the manifest's `shellApi`). */
export interface UiRef {
  id: string;
  shellApi: number;
}

export interface UiFailure {
  id: string;
  reason: string;
  at: string;
}

export interface UiLayerState {
  /** The ui the app serves; null: the one inside the bundle. */
  current: UiRef | null;
  /** What `current` replaced, kept for `revertUi`; null: the bundled ui. */
  previous: UiRef | null;
  /** The app version `current` was activated under. An app update goes back to its own bundled ui. */
  appVersion?: string;
  /** The last ui that failed to load and why; the app fell back to the bundled ui. */
  lastFailure: UiFailure | null;
  /**
   * A ui asked for while the app was about to update itself to `version`, which brings the same ui: the
   * window doesn't reload onto it first. It is shown after all when that update doesn't happen.
   */
  held?: { id: string; version: string };
  updatedAt: string;
}

export type UiRequest = { action: 'activate'; id: string } | { action: 'revert' };

export type UiLayerErrorCode = 'bad-id' | 'hash-mismatch' | 'invalid-layer' | 'not-staged' | 'needs-shell';

export class UiLayerError extends Error {
  readonly code: UiLayerErrorCode;
  constructor(code: UiLayerErrorCode, message: string) {
    super(message);
    this.name = 'UiLayerError';
    this.code = code;
  }
}

/** `sha256:<hex>` or `<hex>` → the 64-hex id, or null. */
export function normalizeUiId(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  const hex = id.startsWith('sha256:') ? id.slice(7) : id;
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

const EMPTY: UiLayerState = { current: null, previous: null, lastFailure: null, updatedAt: new Date(0).toISOString() };

export interface UiLayerStoreOptions {
  dataDir: string;
  /** This shell's API level (`SHELL_API`): a ui that needs more is never activated. */
  shellApi: number;
  /** This app's version, kept with the active ui (see `UiLayerState.appVersion`). */
  appVersion: string;
  now?: () => Date;
}

export class UiLayerStore {
  readonly root: string;
  readonly shellApi: number;
  readonly appVersion: string;
  private readonly now: () => Date;

  constructor(o: UiLayerStoreOptions) {
    this.root = join(o.dataDir, UI_LAYER_DIR);
    this.shellApi = o.shellApi;
    this.appVersion = o.appVersion;
    this.now = o.now ?? (() => new Date());
  }

  dirOf(id: string): string {
    return join(this.root, id);
  }

  readState(): UiLayerState {
    try {
      return parseState(JSON.parse(readFileSync(join(this.root, UI_STATE_FILE), 'utf8')));
    } catch {
      return { ...EMPTY };
    }
  }

  private writeState(s: Omit<UiLayerState, 'updatedAt'>): UiLayerState {
    const state: UiLayerState = { ...s, updatedAt: this.now().toISOString() };
    if (!state.current) delete state.appVersion;
    mkdirSync(this.root, { recursive: true });
    const file = join(this.root, UI_STATE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    renameSync(tmp, file);
    return state;
  }

  /** The staged ui `id` (complete, with index.html), or null. */
  staged(id: string): UiRef | null {
    const dir = this.dirOf(id);
    try {
      const meta = JSON.parse(readFileSync(join(dir, COMPLETE_FILE), 'utf8')) as { shellApi?: unknown };
      if (!statSync(join(dir, 'index.html')).isFile()) return null;
      const shellApi = typeof meta.shellApi === 'number' && Number.isInteger(meta.shellApi) && meta.shellApi >= 0 ? meta.shellApi : 0;
      return { id, shellApi };
    } catch {
      return null;
    }
  }

  /**
   * Unpack the layer at `tarPath` into `ui/<id>/`: checks the tarball's sha256 against `id`, extracts into a
   * temp dir, requires index.html, writes `.complete` last and renames it into place. Staging an id that
   * is already staged does nothing. `shellApi`: the level the build needs (the manifest's `shellApi`).
   */
  stageUi(id: string, tarPath: string, opts: { shellApi?: number } = {}): UiRef {
    const hex = normalizeUiId(id);
    if (!hex) throw new UiLayerError('bad-id', `not a ui layer id: ${String(id)}`);
    const have = this.staged(hex);
    if (have) return have;
    const shellApi = opts.shellApi ?? 0;
    if (!Number.isInteger(shellApi) || shellApi < 0) throw new UiLayerError('invalid-layer', `bad shellApi: ${shellApi}`);
    const bytes = readFileSync(tarPath);
    const got = createHash('sha256').update(bytes).digest('hex');
    if (got !== hex) throw new UiLayerError('hash-mismatch', `ui layer ${hex.slice(0, 12)}: the file's sha256 is ${got.slice(0, 12)}`);
    mkdirSync(this.root, { recursive: true });
    const tmp = join(this.root, `${hex}.tmp-${process.pid}-${Date.now().toString(36)}`);
    try {
      extractTarGz(bytes, tmp);
      if (!existsSync(join(tmp, 'index.html'))) throw new UiLayerError('invalid-layer', `ui layer ${hex.slice(0, 12)} has no index.html`);
      writeFileSync(join(tmp, COMPLETE_FILE), JSON.stringify({ shellApi, stagedAt: this.now().toISOString() }) + '\n');
      rmSync(this.dirOf(hex), { recursive: true, force: true }); // a half-written leftover
      renameSync(tmp, this.dirOf(hex));
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      if (err instanceof UiLayerError) throw err;
      throw new UiLayerError('invalid-layer', `ui layer ${hex.slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { id: hex, shellApi };
  }

  /** Why `ref` can't be served by this shell, or null when it can. */
  refusal(ref: UiRef): UiLayerError | null {
    if (!this.staged(ref.id)) return new UiLayerError('not-staged', `ui ${ref.id.slice(0, 12)} is not staged`);
    if (ref.shellApi > this.shellApi) return new UiLayerError('needs-shell', `ui ${ref.id.slice(0, 12)} needs shell API ${ref.shellApi}; this app has ${this.shellApi}`);
    return null;
  }

  /** Make `id` the active ui (the old one becomes `previous`). Throws a UiLayerError when it can't be. */
  activate(id: string): UiLayerState {
    const hex = normalizeUiId(id);
    if (!hex) throw new UiLayerError('bad-id', `not a ui layer id: ${String(id)}`);
    const ref = this.staged(hex);
    if (!ref) throw new UiLayerError('not-staged', `ui ${hex.slice(0, 12)} is not staged`);
    const refused = this.refusal(ref);
    if (refused) throw refused;
    const s = this.readState();
    if (s.current?.id === hex) return s;
    return this.writeState({ current: ref, previous: s.current, appVersion: this.appVersion, lastFailure: s.lastFailure });
  }

  /** Keep `id` for later instead of showing it now (`UiLayerState.held`). Throws like `activate`. */
  hold(id: string, version: string): UiLayerState {
    const hex = normalizeUiId(id);
    if (!hex) throw new UiLayerError('bad-id', `not a ui layer id: ${String(id)}`);
    const refused = this.refusal(this.staged(hex) ?? { id: hex, shellApi: 0 });
    if (refused) throw refused;
    return this.writeState({ ...this.readState(), held: { id: hex, version } });
  }

  /** The held ui, which is no longer held; null when there is none. */
  takeHeld(): { id: string; version: string } | null {
    const { held, ...s } = this.readState();
    if (!held) return null;
    this.writeState(s);
    return held;
  }

  /** Back to `previous` (the bundled ui when there is none, or it can no longer be served). */
  revert(): UiLayerState {
    const s = this.readState();
    const prev = s.previous && !this.refusal(s.previous) ? s.previous : null;
    return this.writeState({ current: prev, previous: null, appVersion: this.appVersion, lastFailure: s.lastFailure });
  }

  /** `current` failed to load: serve the bundled ui and record why. `previous` stays for a later revert. */
  fail(id: string, reason: string): UiLayerState {
    const s = this.readState();
    const lastFailure = { id, reason, at: this.now().toISOString() };
    return this.writeState({ current: s.current?.id === id ? null : s.current, previous: s.previous, appVersion: this.appVersion, lastFailure, ...(s.held ? { held: s.held } : {}) });
  }

  /**
   * The ui to serve now, or null for the bundled one. Checked at start-up and before every load: a
   * missing or unusable dir, or an app version other than the one it was activated under, falls back
   * (and is recorded as a failure, except the app update).
   */
  resolve(): UiRef | null {
    const s = this.readState();
    if (!s.current) return null;
    if (s.appVersion !== undefined && s.appVersion !== this.appVersion) {
      this.writeState({ current: null, previous: null, lastFailure: s.lastFailure, ...(s.held ? { held: s.held } : {}) });
      return null;
    }
    const refused = this.refusal(s.current);
    if (refused) {
      this.fail(s.current.id, refused.message);
      return null;
    }
    return s.current;
  }

  /** Remove every staged ui but `current`, `previous` and `held`, and stale staging dirs. Returns what it removed. */
  prune(): string[] {
    const s = this.readState();
    const keep = new Set([s.current?.id, s.previous?.id, s.held?.id].filter((x): x is string => !!x));
    const removed: string[] = [];
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return removed;
    }
    const now = this.now().getTime();
    for (const name of names) {
      const p = join(this.root, name);
      if (/^[0-9a-f]{64}$/.test(name)) {
        if (keep.has(name)) continue;
      } else if (/^[0-9a-f]{64}\.tmp-/.test(name)) {
        try {
          if (now - statSync(p).mtimeMs < TMP_MAX_AGE_MS) continue;
        } catch {
          continue;
        }
      } else continue;
      rmSync(p, { recursive: true, force: true });
      removed.push(name);
    }
    return removed;
  }

  /**
   * Read and remove `request.json`; null when there is none. One that doesn't parse is left alone (it may
   * be half written; writers should write a temp file and rename it); a parsed but invalid one is removed.
   */
  takeRequest(): UiRequest | null {
    const file = join(this.root, UI_REQUEST_FILE);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
    rmSync(file, { force: true });
    return parseRequest(raw);
  }
}

export function parseRequest(v: unknown): UiRequest | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  if (r['action'] === 'revert') return { action: 'revert' };
  if (r['action'] === 'activate') {
    const id = normalizeUiId(r['id']);
    return id ? { action: 'activate', id } : null;
  }
  return null;
}

function parseRef(v: unknown): UiRef | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  const id = normalizeUiId(r['id']);
  const shellApi = r['shellApi'];
  if (!id || typeof shellApi !== 'number' || !Number.isInteger(shellApi) || shellApi < 0) return null;
  return { id, shellApi };
}

function parseState(v: unknown): UiLayerState {
  if (typeof v !== 'object' || v === null) return { ...EMPTY };
  const r = v as Record<string, unknown>;
  const f = r['lastFailure'] as Record<string, unknown> | null | undefined;
  const lastFailure =
    f && typeof f === 'object' && typeof f['id'] === 'string' && typeof f['reason'] === 'string' && typeof f['at'] === 'string'
      ? { id: f['id'], reason: f['reason'], at: f['at'] }
      : null;
  const state: UiLayerState = {
    current: parseRef(r['current']),
    previous: parseRef(r['previous']),
    lastFailure,
    updatedAt: typeof r['updatedAt'] === 'string' ? r['updatedAt'] : EMPTY.updatedAt,
  };
  if (typeof r['appVersion'] === 'string') state.appVersion = r['appVersion'];
  const h = r['held'] as Record<string, unknown> | null | undefined;
  const heldId = h && typeof h === 'object' ? normalizeUiId(h['id']) : null;
  if (heldId && typeof h!['version'] === 'string') state.held = { id: heldId, version: h!['version'] };
  return state;
}
