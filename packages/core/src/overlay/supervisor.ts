// The container images' core supervisor (docs/fleet-updates.md §6.3, contract in contract.ts).
//
// deploy/docker/entrypoint.sh runs it for `… serve` commands:
//   node /app/packages/core/src/overlay/supervisor.ts node apps/cli/src/main.ts serve --port 7777 …
// It always runs from the image (/app), never from an overlay, so its behaviour is part of the image
// level. It runs the command against the current overlay core (`<coreRoot>/<id>/core` as the working
// dir, with that core's own `node` when it ships one) or, without a healthy overlay, the image's core.
// It restarts the core when it exits, switches cores on CORE_SWITCH_EXIT_CODE, falls back when a core
// isn't healthy within HEALTH_TIMEOUT_MS, and forwards SIGTERM/SIGINT so `docker stop` drains the core.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync, symlinkSync, renameSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CANDIDATE_FILE,
  CORE_SWITCH_EXIT_CODE,
  CORE_TREE,
  CURRENT_LINK,
  ENV_CORE_ID,
  ENV_CORE_ROOT,
  ENV_SUPERVISED,
  HEALTH_TIMEOUT_MS,
  IMAGE_CORE_ID,
  coreDir,
  isCoreId,
  isStagedCore,
  readCandidate,
  readCoreState,
  writeCoreState,
  type CoreFailure,
  type CoreState,
} from './contract.ts';

export interface SupervisorEvent {
  type: 'spawn' | 'healthy' | 'exit' | 'failed' | 'switched' | 'pruned';
  /** Core id, or IMAGE_CORE_ID. */
  core: string;
  pid?: number;
  code?: number | null;
  signal?: string | null;
  reason?: string;
  removed?: string[];
}

export interface SupervisorOptions {
  /** `/data/core`. */
  coreRoot: string;
  /** The image's core tree (`/app`); the command's relative paths resolve against it. */
  imageCoreDir: string;
  /** The core command, e.g. `node apps/cli/src/main.ts serve --port 7777 …`. */
  command: string[];
  env?: NodeJS.ProcessEnv;
  /** Health URL; default http://127.0.0.1:<--port>/healthz from the command. */
  healthUrl?: string;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  /** How long a core that is being given up on gets between SIGTERM and SIGKILL. */
  killGraceMs?: number;
  /** First restart delay after a crash; doubles up to maxRestartDelayMs, reset once healthy. */
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  /** How many lines of a failed core's output state.json keeps. */
  tailLines?: number;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  onEvent?: (e: SupervisorEvent) => void;
  /**
   * Run overlay cores (default true). The images pass false: containers update by image only (§6.3), so the
   * image's core always runs, and a core an older image left in the volume is dropped at start.
   */
  overlays?: boolean;
}

export interface Supervisor {
  /** Resolves with the exit code to leave with, after stop() and the core's exit. */
  done: Promise<number>;
  /** Forwards `signal` to the core and stops supervising (call again to forward a second signal). */
  stop(signal: NodeJS.Signals): void;
}

/** Where a core runs from. */
interface Target {
  id: string; // core id, or IMAGE_CORE_ID
  cwd: string;
  argv: string[];
  /** Started as a switch: falls back to the current core when it isn't healthy. */
  trial: boolean;
}

type Started =
  | { kind: 'healthy' }
  | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'timeout' }
  | { kind: 'stopping' };

const TMP_MAX_AGE_MS = 60 * 60_000;

/** http://<host>:<port>/healthz from `--host`/`--port` in the command (defaults 127.0.0.1:7777). */
export function healthUrlFor(command: readonly string[]): string {
  const flag = (name: string): string | undefined => {
    for (let i = 0; i < command.length; i++) {
      const a = command[i]!;
      if (a === name) return command[i + 1];
      if (a.startsWith(name + '=')) return a.slice(name.length + 1);
    }
    return undefined;
  };
  const port = flag('--port') ?? '7777';
  const host = flag('--host');
  const h = !host || host === '0.0.0.0' || host === '::' || host === '[::]' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  return `http://${h}:${port}/healthz`;
}

/** Keeps the last `max` lines of a stream of chunks. */
class Tail {
  private lines: string[] = [];
  private partial = '';
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  push(chunk: Buffer | string): void {
    const parts = (this.partial + chunk.toString()).split('\n');
    this.partial = parts.pop() ?? '';
    this.lines.push(...parts);
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
    if (this.partial.length > 4096) this.partial = this.partial.slice(-4096);
  }
  text(): string {
    return [...this.lines, ...(this.partial ? [this.partial] : [])].slice(-this.max).join('\n');
  }
}

export function startSupervisor(opts: SupervisorOptions): Supervisor {
  const env = opts.env ?? process.env;
  const healthUrl = opts.healthUrl ?? healthUrlFor(opts.command);
  const healthTimeoutMs = opts.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
  const healthIntervalMs = opts.healthIntervalMs ?? 1000;
  const killGraceMs = opts.killGraceMs ?? 15_000;
  const restartDelayMs = opts.restartDelayMs ?? 1000;
  const maxRestartDelayMs = opts.maxRestartDelayMs ?? 30_000;
  const tailLines = opts.tailLines ?? 60;
  const out = opts.stdout ?? process.stdout;
  const err = opts.stderr ?? process.stderr;
  const log = opts.log ?? ((msg, fields) => err.write(`bizzi-supervisor: ${msg}${fields ? ' ' + JSON.stringify(fields) : ''}\n`));
  const emit = (e: SupervisorEvent) => opts.onEvent?.(e);
  const { coreRoot } = opts;

  let child: ChildProcess | null = null;
  let stopping = false;
  let lastCode = 0;
  let wake: () => void = () => {};

  const stop = (signal: NodeJS.Signals) => {
    if (!stopping) log('stopping', { signal });
    stopping = true;
    wake();
    if (child && child.exitCode === null && child.signalCode === null) child.kill(signal);
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(t);
        resolve();
      };
    });

  // ---- choosing what to run -------------------------------------------------------------------

  /** The command, rewritten for a core dir: relative entry, and the core's own node if it has one. */
  const argvFor = (id: string): string[] => {
    const [exe, entry, ...rest] = opts.command;
    let argv0 = exe!;
    let argv1 = entry;
    if (argv1 && isAbsolute(argv1) && argv1.startsWith(opts.imageCoreDir + '/')) argv1 = relative(opts.imageCoreDir, argv1);
    if (id !== IMAGE_CORE_ID && basename(argv0) === 'node') {
      const own = join(coreDir(coreRoot, id), 'node', 'bin', 'node');
      if (existsSync(own)) argv0 = own;
    }
    return argv1 === undefined ? [argv0] : [argv0, argv1, ...rest];
  };

  const target = (id: string | null, trial = false): Target => {
    if (!id) return { id: IMAGE_CORE_ID, cwd: opts.imageCoreDir, argv: argvFor(IMAGE_CORE_ID), trial: false };
    return { id, cwd: join(coreDir(coreRoot, id), CORE_TREE), argv: argvFor(id), trial };
  };

  /** Can `id` run the command? Staged, complete, and has the command's entry file. */
  const runnable = (id: string): string | null => {
    if (!isStagedCore(coreRoot, id)) return `core ${id} is missing or incomplete`;
    const entry = argvFor(id)[1];
    if (entry && !isAbsolute(entry) && !existsSync(join(coreDir(coreRoot, id), CORE_TREE, entry))) return `core ${id} has no ${entry}`;
    return null;
  };

  let state: CoreState = readCoreState(coreRoot);
  const save = () => {
    try {
      writeCoreState(coreRoot, state);
      syncCurrentLink();
    } catch (e) {
      log('could not write state.json', { err: String(e) });
    }
  };

  const syncCurrentLink = () => {
    const link = join(coreRoot, CURRENT_LINK);
    if (!state.current) {
      rmSync(link, { force: true });
      return;
    }
    const tmp = `${link}.tmp-${process.pid}`;
    rmSync(tmp, { force: true });
    symlinkSync(state.current, tmp);
    renameSync(tmp, link);
  };

  const recordFailure = (core: string, reason: string, extra: Partial<CoreFailure> = {}) => {
    const failure: CoreFailure = { core, at: new Date().toISOString(), reason, exitCode: null, signal: null, output: '', ...extra };
    state.lastFailure = failure;
    log('core failed', { core, reason });
    emit({ type: 'failed', core, reason });
  };

  /** Falls back from a current overlay core that can't run: to `previous`, else the image's core. */
  const demoteCurrent = () => {
    state.current = state.previous && state.previous !== state.current && !runnable(state.previous) ? state.previous : null;
    state.previous = null;
  };

  const consumeCandidate = (): Target | null => {
    const c = readCandidate(coreRoot);
    rmSync(join(coreRoot, CANDIDATE_FILE), { force: true });
    if (!c || opts.overlays === false) return null;
    if (c.core === state.current) {
      log('candidate is already the current core; restarting it', { core: c.core });
      return null;
    }
    const why = runnable(c.core);
    if (why) {
      recordFailure(c.core, why);
      save();
      return null;
    }
    state.trial = { core: c.core, startedAt: new Date().toISOString() };
    save();
    log('switching core', { from: state.current ?? IMAGE_CORE_ID, to: c.core, ...(c.reason ? { reason: c.reason } : {}) });
    return target(c.core, true);
  };

  const currentTarget = (): Target => {
    while (state.current) {
      const why = runnable(state.current);
      if (!why) return target(state.current);
      recordFailure(state.current, why);
      demoteCurrent();
      save();
    }
    return target(null);
  };

  const prune = () => {
    const keep = new Set([state.current, state.previous, state.trial?.core, readCandidate(coreRoot)?.core].filter(Boolean));
    const removed: string[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(coreRoot);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(coreRoot, name);
      // `<id>` dirs, and `<id>.tmp-…` leftovers of an interrupted stageCore (recent ones may be in use)
      const id = name.split('.tmp-')[0]!;
      if (!isCoreId(id)) continue;
      try {
        if (id === name ? keep.has(id) : Date.now() - statSync(path).mtimeMs < TMP_MAX_AGE_MS) continue;
        rmSync(path, { recursive: true, force: true });
        removed.push(name);
      } catch {
        // gone already, or not ours to remove
      }
    }
    if (removed.length) {
      log('pruned old cores', { removed });
      emit({ type: 'pruned', core: state.current ?? IMAGE_CORE_ID, removed });
    }
  };

  // ---- running one core -----------------------------------------------------------------------

  const run = (t: Target) => {
    const tail = new Tail(tailLines);
    const proc = spawn(t.argv[0]!, t.argv.slice(1), {
      cwd: t.cwd,
      env: { ...env, [ENV_SUPERVISED]: '1', [ENV_CORE_ROOT]: coreRoot, [ENV_CORE_ID]: t.id },
      stdio: ['inherit', 'pipe', 'pipe'],
    });
    child = proc;
    proc.stdout!.on('data', (c: Buffer) => {
      out.write(c);
      tail.push(c);
    });
    proc.stderr!.on('data', (c: Buffer) => {
      err.write(c);
      tail.push(c);
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      proc.on('error', (e) => {
        tail.push(`spawn failed: ${e.message}\n`);
        resolve({ code: null, signal: null });
      });
      proc.on('exit', (code, signal) => resolve({ code, signal }));
    });
    // `exit` can fire before the pipes drain; wait for both so the tail is complete.
    const closed = new Promise<void>((resolve) => {
      proc.on('close', () => resolve());
      proc.on('error', () => resolve());
    });
    const finished = exited.then(async (r) => {
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1000))]);
      if (child === proc) child = null;
      return r;
    });
    log('core started', { core: t.id, pid: proc.pid, trial: t.trial || undefined });
    emit({ type: 'spawn', core: t.id, pid: proc.pid });
    if (stopping) proc.kill('SIGTERM');
    return { proc, tail, finished };
  };

  const healthy = async (): Promise<boolean> => {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(Math.max(500, Math.min(5000, healthIntervalMs * 3))) });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  };

  /** Waits until the core is healthy, exits, runs out of time (only when `limited`), or we stop. */
  const waitStarted = async (finished: Promise<{ code: number | null; signal: NodeJS.Signals | null }>, limited: boolean): Promise<Started> => {
    const seen: { exit: Started | null } = { exit: null };
    void finished.then((r) => {
      seen.exit = { kind: 'exited', ...r };
      wake();
    });
    const deadline = Date.now() + healthTimeoutMs;
    for (;;) {
      if (seen.exit) return seen.exit;
      if (stopping) return { kind: 'stopping' };
      if (await healthy()) return seen.exit ?? { kind: 'healthy' };
      if (seen.exit) return seen.exit;
      if (limited && Date.now() >= deadline) return { kind: 'timeout' };
      await sleep(healthIntervalMs);
    }
  };

  const kill = async (proc: ChildProcess, finished: Promise<unknown>) => {
    proc.kill('SIGTERM');
    const t = setTimeout(() => proc.kill('SIGKILL'), killGraceMs);
    await finished;
    clearTimeout(t);
  };

  const describe = (r: { code: number | null; signal: NodeJS.Signals | null }) =>
    r.signal ? `was killed by ${r.signal}` : r.code === null ? 'could not be started' : `exited with code ${r.code}`;

  const exitCodeOf = (r: { code: number | null; signal: NodeJS.Signals | null }) =>
    r.code ?? (r.signal ? 128 + (signalNumber(r.signal) ?? 15) : 1);

  // ---- the loop -------------------------------------------------------------------------------

  const loop = async (): Promise<number> => {
    if (opts.overlays === false && (state.current || state.previous || state.trial || existsSync(join(coreRoot, CANDIDATE_FILE)))) {
      log('containers update by image: dropping the overlay core', { core: state.current ?? state.trial?.core ?? null });
      rmSync(join(coreRoot, CANDIDATE_FILE), { force: true });
      state.current = null;
      state.previous = null;
      state.trial = null;
      save();
      prune();
    }
    if (state.trial) {
      // The container stopped (or the supervisor died) while a candidate was on trial: it never
      // proved itself, so stay on the current core. A new update can try again.
      recordFailure(state.trial.core, 'the container stopped before the new core was confirmed healthy');
      state.trial = null;
      save();
    }
    // A switch request that never got its restart (the container stopped right after it): honour it.
    let next: Target = (existsSync(join(coreRoot, CANDIDATE_FILE)) && consumeCandidate()) || currentTarget();
    let failures = 0;

    while (!stopping) {
      const t = next;
      const { proc, tail, finished } = run(t);
      // Only give up on a core when there is something to fall back to.
      const fallback = t.trial || t.id !== IMAGE_CORE_ID;
      const started = await waitStarted(finished, fallback);

      if (started.kind === 'stopping') {
        const r = await finished;
        lastCode = exitCodeOf(r);
        if (t.trial) {
          recordFailure(t.id, 'the container stopped before the new core was healthy', { exitCode: r.code, signal: r.signal, output: tail.text() });
          state.trial = null;
          save();
        }
        break;
      }

      if (started.kind !== 'healthy') {
        let reason: string;
        let r: { code: number | null; signal: NodeJS.Signals | null };
        if (started.kind === 'timeout') {
          reason = `not healthy within ${Math.round(healthTimeoutMs / 1000)} s`;
          await kill(proc, finished);
          r = await finished;
        } else {
          r = started;
          reason = `${describe(r)} before it was healthy`;
        }
        lastCode = exitCodeOf(r);
        emit({ type: 'exit', core: t.id, code: r.code, signal: r.signal });
        if (t.trial) {
          // Stopped while a health check was under way: the exit is seen first, but the trial ended all the same.
          if (stopping) reason = 'the container stopped before the new core was healthy';
          recordFailure(t.id, reason, { exitCode: r.code, signal: r.signal, output: tail.text() });
          state.trial = null;
          save();
          if (stopping) break;
          log('going back to the previous core', { core: state.current ?? IMAGE_CORE_ID });
          next = currentTarget();
          continue; // the previous core was healthy before: no delay
        }
        if (stopping) break;
        if (t.id !== IMAGE_CORE_ID) {
          recordFailure(t.id, reason, { exitCode: r.code, signal: r.signal, output: tail.text() });
          demoteCurrent();
          save();
          next = currentTarget();
          continue;
        }
        // The image's core: nothing to fall back to, so retry with a growing delay.
        failures++;
        const delay = Math.min(maxRestartDelayMs, restartDelayMs * 2 ** (failures - 1));
        log('core exited before it was healthy; restarting', { core: t.id, code: r.code, signal: r.signal, delayMs: delay });
        await sleep(delay);
        next = currentTarget();
        continue;
      }

      // healthy
      failures = 0;
      emit({ type: 'healthy', core: t.id, pid: proc.pid });
      if (t.trial) {
        const from = state.current;
        state.previous = from;
        state.current = t.id;
        state.trial = null;
        state.lastSwitch = { from, to: t.id, at: new Date().toISOString() };
        save();
        log('switched core', { from: from ?? IMAGE_CORE_ID, to: t.id });
        emit({ type: 'switched', core: t.id });
        prune();
      } else {
        log('core healthy', { core: t.id });
      }

      const r = await finished;
      lastCode = exitCodeOf(r);
      emit({ type: 'exit', core: t.id, code: r.code, signal: r.signal });
      if (stopping) break;
      if (r.code === CORE_SWITCH_EXIT_CODE) {
        log('core asked for a restart', { core: t.id });
        next = consumeCandidate() ?? currentTarget();
        continue;
      }
      // A stale request from a core that then crashed: drop it, the update client retries.
      rmSync(join(coreRoot, CANDIDATE_FILE), { force: true });
      log('core exited; restarting', { core: t.id, code: r.code, signal: r.signal });
      await sleep(restartDelayMs);
      next = currentTarget();
    }
    return lastCode;
  };

  const done = loop().catch((e) => {
    log('supervisor failed', { err: String(e?.stack ?? e) });
    if (child) child.kill('SIGTERM');
    return 1;
  });
  return { done, stop };
}

function signalNumber(signal: NodeJS.Signals): number | undefined {
  const n: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return n[signal];
}

/** CLI: `supervisor.ts <command…>`, configured from the environment (see deploy/README.md). */
async function main(): Promise<void> {
  const command = process.argv.slice(2);
  if (command[0] === '--') command.shift();
  if (!command.length) {
    process.stderr.write('usage: supervisor.ts <core command…>\n');
    process.exit(2);
  }
  const env = process.env;
  const dataDir = env.BIZZI_DATA_DIR || '/data';
  const timeout = Number(env.BIZZI_CORE_HEALTH_TIMEOUT);
  const sup = startSupervisor({
    coreRoot: env.BIZZI_CORE_ROOT || join(dataDir, 'core'),
    imageCoreDir: env.BIZZI_IMAGE_CORE_DIR || process.cwd(),
    command,
    // Containers update by image only; BIZZI_CORE_OVERLAYS=1 brings back in-place core switches.
    overlays: env.BIZZI_CORE_OVERLAYS === '1',
    ...(env.BIZZI_HEALTH_URL ? { healthUrl: env.BIZZI_HEALTH_URL } : {}),
    ...(timeout > 0 ? { healthTimeoutMs: timeout * 1000 } : {}),
  });
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => sup.stop(s));
  process.exit(await sup.done);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) void main();
