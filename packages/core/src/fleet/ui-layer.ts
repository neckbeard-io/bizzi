// The desktop app's downloaded ui layers, seen from its core (docs/fleet-updates.md §6.1). The app owns
// `<dataDir>/ui/` (apps/desktop/src/ui-layer/store.ts); the core's update client stages a layer there in
// the same layout and asks the app to switch with `ui/request.json`, then reads the outcome from
// `ui/state.json`. The file formats here must stay in step with the app's store.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractTarGz } from './archive.ts';

export const DESKTOP_UI_DIR = 'ui';

/** Where a ui switch stands, from the app's `ui/state.json`. */
export type UiActivation =
  | { outcome: 'active' }
  /** The app fell back to its bundled ui; `reason` is the app's. */
  | { outcome: 'failed'; reason: string }
  /** The app is about to update itself to `version`, which brings this ui; it shows then. */
  | { outcome: 'held'; version: string }
  /** The app hasn't taken the request (it isn't running, or it's slow). */
  | { outcome: 'pending' };

export interface UiLayerTarget {
  /** Whether `id` (64 hex, the layer's sha256) is staged already. */
  isStaged(id: string): boolean;
  /** Whether the app serves `id` now (false while it serves its bundled ui). */
  isActive(id: string): boolean;
  /** Unpack the layer (already checked against `id`) so the app can serve it. */
  stage(id: string, tarFile: string, shellApi: number): Promise<void>;
  /** Ask the app to serve `id` and wait up to `timeoutMs` for the outcome. */
  activate(id: string, timeoutMs: number): Promise<UiActivation>;
}

interface StateFile {
  current?: { id?: unknown } | null;
  lastFailure?: { id?: unknown; reason?: unknown; at?: unknown } | null;
  held?: { id?: unknown; version?: unknown } | null;
}

/** The desktop app's `<dataDir>/ui/`. */
export class DesktopUiLayers implements UiLayerTarget {
  readonly root: string;
  readonly #pollMs: number;

  constructor(dataDir: string, opts: { pollMs?: number } = {}) {
    this.root = join(dataDir, DESKTOP_UI_DIR);
    this.#pollMs = opts.pollMs ?? 250;
  }

  isStaged(id: string): boolean {
    const dir = join(this.root, id);
    try {
      JSON.parse(readFileSync(join(dir, '.complete'), 'utf8'));
      return statSync(join(dir, 'index.html')).isFile();
    } catch {
      return false;
    }
  }

  isActive(id: string): boolean {
    return this.#state()?.current?.id === id;
  }

  async stage(id: string, tarFile: string, shellApi: number): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`not a ui layer id: ${id}`);
    if (this.isStaged(id)) return;
    mkdirSync(this.root, { recursive: true });
    // The app prunes `<id>.tmp-*` dirs older than an hour.
    const tmp = join(this.root, `${id}.tmp-${process.pid}-${Date.now().toString(36)}`);
    try {
      await extractTarGz(tarFile, tmp);
      if (!existsSync(join(tmp, 'index.html'))) throw new Error(`ui layer ${id.slice(0, 12)} has no index.html`);
      writeFileSync(join(tmp, '.complete'), JSON.stringify({ shellApi, stagedAt: new Date().toISOString() }) + '\n');
      rmSync(join(this.root, id), { recursive: true, force: true });
      renameSync(tmp, join(this.root, id));
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
  }

  async activate(id: string, timeoutMs: number): Promise<UiActivation> {
    const since = Date.now();
    mkdirSync(this.root, { recursive: true });
    const file = join(this.root, 'request.json');
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ action: 'activate', id }) + '\n');
    renameSync(tmp, file);
    // The app consumes the request and switches; a ui on trial that doesn't come up falls back within
    // its own 20 s and records lastFailure. Active means: taken and still current at the end.
    const until = Date.now() + timeoutMs;
    let taken = false;
    for (;;) {
      const s = this.#state();
      const f = s?.lastFailure;
      if (f && f.id === id && typeof f.at === 'string' && Date.parse(f.at) >= since) {
        return { outcome: 'failed', reason: typeof f.reason === 'string' ? f.reason : 'the ui did not load' };
      }
      if (!existsSync(file) && s?.held?.id === id) return { outcome: 'held', version: String(s.held.version) };
      if (!existsSync(file) && s?.current?.id === id) taken = true;
      else if (!existsSync(file) && taken) return { outcome: 'failed', reason: 'the app went back to another ui' };
      if (Date.now() >= until) return taken ? { outcome: 'active' } : existsSync(file) ? { outcome: 'pending' } : { outcome: 'failed', reason: 'the app refused the ui' };
      await new Promise((r) => setTimeout(r, this.#pollMs));
    }
  }

  #state(): StateFile | undefined {
    try {
      return JSON.parse(readFileSync(join(this.root, 'state.json'), 'utf8')) as StateFile;
    } catch {
      return undefined;
    }
  }
}
