// Fleet updates switch the desktop app's core (docs/fleet-updates.md §6.1). The core stages a new core next
// to the app's own copies and asks the app to move onto it; the app owns the core process, so it does the
// switch, keeps the previous core and falls back when the new one doesn't come up. The same files as the
// container supervisor (packages/core/src/overlay/contract.ts), in `<dataDir>/core/`:
//
//   <id>/{core,node,.complete}   a core: the app's own copies (copy.ts) and staged fleet cores alike
//   candidate.json               the core asks: { core, requestedAt, reason? }. It then drains and exits 75
//                                (CORE_SWITCH_EXIT_CODE); a relaunched app that finds one restarts onto it
//   state.json                   written by the app only: { current, previous, base, trial, lastFailure, … }.
//                                `current` null means the app's bundled core
//
// The handshake, as the app sees it:
//   1. The running core exits with 75 (or is gone, or a launch finds candidate.json pending).
//   2. `next()` takes the candidate as a trial when it is staged; the app spawns it with 60 s to print its
//      ready line.
//   3. Ready: `trialReady` makes it `current` (the old one `previous`). Before ready, or exiting within 60 s:
//      `trialFailed` records why with the tail of core.log, and the next start is the previous core again.
//   4. The new core then checks its own hub link (60 s from its start). If that fails it removes its own
//      `.complete` and exits 75; `next()` finds `current` unusable and falls back to `previous`.
//
// An overlay belongs to the bundle it was taken under (`base`): an app update with a different core id brings
// its own core and drops the overlay, unless the overlay is that same build (version and commit). The app
// advertises the handshake in desktop-build.json (`coreSwitch: 1`); older apps never see a candidate, and the
// core doesn't offer to update.
//
// Electron-free, so it is testable under plain Node.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CORE_SWITCH_EXIT_CODE = 75;
/** The desktop-build.json `coreSwitch` level this app speaks. */
export const CORE_SWITCH_LEVEL = 1;
export const TRIAL_MS = 60_000;
const CANDIDATE_FILE = 'candidate.json';
const STATE_FILE = 'state.json';
const COMPLETE = '.complete';
const ID = /^[0-9a-f]{8,64}$/;

export interface CoreFailure {
  core: string;
  at: string;
  reason: string;
  exitCode: number | null;
  signal: string | null;
  output: string;
}

export interface SwitchState {
  /** The fleet core in use; null: the bundled core. */
  current: string | null;
  /** What `current` replaced (null: the bundled core). */
  previous: string | null;
  /** The bundled core id `current` was taken under. */
  base: string | null;
  trial: { core: string; startedAt: string } | null;
  lastFailure: CoreFailure | null;
  lastSwitch: { from: string | null; to: string; at: string } | null;
  updatedAt: string;
}

const EMPTY: SwitchState = { current: null, previous: null, base: null, trial: null, lastFailure: null, lastSwitch: null, updatedAt: new Date(0).toISOString() };

export interface CorePick {
  id: string;
  /** Started as a switch: falls back when it doesn't come up. */
  trial: boolean;
}

export class CoreSwitch {
  readonly root: string;
  readonly bundled: string;
  readonly #logFile: string | undefined;
  readonly #build: { version?: string; commit?: string } | undefined;

  /** `build`: the bundled core's stamp (its build.json). */
  constructor(o: { dataDir: string; bundledCoreId: string; logFile?: string; build?: { version?: string; commit?: string } }) {
    this.root = join(o.dataDir, 'core');
    this.bundled = o.bundledCoreId;
    this.#logFile = o.logFile;
    this.#build = o.build;
  }

  staged(id: string | null | undefined): id is string {
    return !!id && ID.test(id) && existsSync(join(this.root, id, COMPLETE)) && existsSync(join(this.root, id, 'core', 'apps', 'cli', 'src', 'main.ts'));
  }

  readState(): SwitchState {
    try {
      const r = JSON.parse(readFileSync(join(this.root, STATE_FILE), 'utf8')) as Partial<SwitchState>;
      const id = (v: unknown) => (typeof v === 'string' && ID.test(v) ? v : null);
      return {
        current: id(r.current),
        previous: id(r.previous),
        base: id(r.base),
        trial: r.trial && id(r.trial.core) ? { core: r.trial.core, startedAt: String(r.trial.startedAt) } : null,
        lastFailure: r.lastFailure ?? null,
        lastSwitch: r.lastSwitch ?? null,
        updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : EMPTY.updatedAt,
      };
    } catch {
      return { ...EMPTY };
    }
  }

  #write(s: SwitchState): void {
    const file = join(this.root, STATE_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    // A first run has no core dir yet: the bundled core is copied there only after it's picked.
    mkdirSync(this.root, { recursive: true });
    writeFileSync(tmp, JSON.stringify({ ...s, updatedAt: new Date().toISOString() }, null, 2) + '\n');
    renameSync(tmp, file);
  }

  candidate(): string | null {
    try {
      const c = JSON.parse(readFileSync(join(this.root, CANDIDATE_FILE), 'utf8')) as { core?: unknown };
      return typeof c.core === 'string' && ID.test(c.core) ? c.core : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether `current` is the same build as the bundled core under its fleet id (the two ids hash different
   * things). An app update that follows the fleet update to its version then has nothing to restart.
   */
  #sameBuild(s: SwitchState): boolean {
    const b = this.#build;
    if (!b?.version || !b.commit || !this.staged(s.current)) return false;
    try {
      const c = JSON.parse(readFileSync(join(this.root, s.current, 'core', 'build.json'), 'utf8')) as { version?: unknown; commit?: unknown };
      return c.version === b.version && c.commit === b.commit;
    } catch {
      return false;
    }
  }

  /** The fleet core to run when nothing is pending: `current` while it's usable and belongs to this bundle. */
  #settled(s: SwitchState): string | null {
    if (s.base !== this.bundled) return this.#sameBuild(s) ? s.current : null;
    if (this.staged(s.current)) return s.current;
    return s.previous && this.staged(s.previous) ? s.previous : null;
  }

  /** The core the app wants running now (a pending candidate first). The attach check compares with it. */
  wanted(): string {
    const c = this.candidate();
    if (c && this.staged(c)) return c;
    return this.#settled(this.readState()) ?? this.bundled;
  }

  /** What to spawn next, consuming candidate.json. Records failures and fallbacks in state.json. */
  next(): CorePick {
    const s = this.readState();
    const c = this.candidate();
    rmSync(join(this.root, CANDIDATE_FILE), { force: true });
    if (s.trial) {
      // A trial still open at a spawn: the app quit or crashed mid-trial. It doesn't get another go.
      this.#fail(s, s.trial.core, 'the switch was cut off before the core came up', null, null);
    }
    if (s.base !== this.bundled && (s.current || s.previous)) {
      // An app update brought its own core; the fleet core stays only if it is that same build.
      if (!this.#sameBuild(s)) s.current = null;
      s.previous = null;
    }
    s.base = this.bundled;
    if (c && c !== (s.current ?? this.bundled)) {
      if (c === this.bundled || this.staged(c)) {
        s.trial = { core: c, startedAt: new Date().toISOString() };
        this.#write(s);
        return { id: c, trial: true };
      }
      this.#fail(s, c, `core ${c} is missing or incomplete`, null, null);
    }
    if (s.current && !this.staged(s.current)) {
      // The core gave itself up (removed its .complete) or its dir is gone: fall back.
      const gone = s.current;
      s.current = s.previous && this.staged(s.previous) ? s.previous : null;
      s.previous = null;
      s.lastSwitch = { from: gone, to: s.current ?? this.bundled, at: new Date().toISOString() };
    }
    this.#write(s);
    return { id: s.current ?? this.bundled, trial: false };
  }

  /** A trial core printed its ready line: it is `current` now. */
  trialReady(id: string): void {
    const s = this.readState();
    if (s.trial?.core !== id) return;
    const from = s.current;
    s.trial = null;
    if (id === this.bundled) {
      s.previous = from;
      s.current = null;
    } else {
      s.previous = from;
      s.current = id;
    }
    s.base = this.bundled;
    s.lastSwitch = { from, to: id, at: new Date().toISOString() };
    this.#write(s);
  }

  /** A trial core didn't come up, or died within TRIAL_MS of it: go back to what ran before. */
  trialFailed(id: string, reason: string, exitCode: number | null = null, signal: string | null = null): void {
    const s = this.readState();
    if (s.trial?.core === id) {
      this.#fail(s, id, reason, exitCode, signal);
      this.#write(s);
      return;
    }
    if (s.current === id) {
      s.current = s.previous && this.staged(s.previous) ? s.previous : null;
      s.previous = null;
      this.#fail(s, id, reason, exitCode, signal);
      s.lastSwitch = { from: id, to: s.current ?? this.bundled, at: new Date().toISOString() };
      this.#write(s);
    }
  }

  #fail(s: SwitchState, core: string, reason: string, exitCode: number | null, signal: string | null): void {
    s.trial = null;
    s.lastFailure = { core, at: new Date().toISOString(), reason, exitCode, signal, output: this.#tail() };
  }

  /** Core ids pruning must keep. */
  keep(): string[] {
    const s = this.readState();
    return [this.bundled, s.current, s.previous, s.trial?.core, this.candidate()].filter((x): x is string => !!x);
  }

  /** The last lines of the core log (the new core's output). */
  #tail(lines = 60): string {
    if (!this.#logFile) return '';
    try {
      const size = statSync(this.#logFile).size;
      const len = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(len);
      const fd = openSync(this.#logFile, 'r');
      try {
        readSync(fd, buf, 0, len, size - len);
      } finally {
        closeSync(fd);
      }
      return buf.toString('utf8').split('\n').filter(Boolean).slice(-lines).join('\n');
    } catch {
      return '';
    }
  }
}
