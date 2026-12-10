// Finds or starts the bizzi core (node role) for this laptop and keeps it running.
//
// - attach: `<dataDir>/serve.json` names a live pid whose /healthz answers -> use it (e.g. a
//   launchd `bizzi serve`). It is polled; if it goes away we attach-or-spawn again.
// - spawn: run `<node> <cli entry> serve --host 127.0.0.1 --port 0 --data-dir <dataDir>` as a
//   detached process (its own process group, stderr straight to the log file) so it survives a UI
//   crash, read the ready line from stdout, and restart it with backoff if it dies.
// - stop: only a core this app spawned is stopped (SIGTERM, which drains), never an attached one.
//   Ownership is recorded in `<dataDir>/desktop-core.json` so a relaunched app re-adopts a core
//   that an earlier instance had spawned.
// - detach: what quitting does when the core runs from its own copy (copy.ts): the core and its
//   sessions keep running, and the next launch re-adopts it. The owner file records the core's id;
//   a relaunched app whose bundle carries a different id restarts that core (the core changed), and
//   one with the same id just attaches (only the UI or the version changed).
// - stopping a core is quick: SIGTERM starts its drain, and a second SIGTERM after a grace period
//   tells it to stop without waiting for turns. It records the turns it cuts off and continues them
//   on the next start, so a restart onto new code doesn't wait for running work to finish.
// - switch (fleet updates, switch.ts): a core that exits with 75 asked to move onto a staged core; it is
//   restarted at once onto `switcher.next()`, given 60 s to come up, and fallen back from if it doesn't.
//
// Electron-free, so it is testable under plain Node.

import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Logger, ServeReady } from '@bizzi/protocol';
import { Backoff, type BackoffOptions } from './backoff.ts';
import { rotateIfLarge } from './log.ts';
import { waitForReadyLine } from './ready-line.ts';
import { checkHealth, decideAttach, isPidAlive, type HealthCheck } from './serve-file.ts';
import { CORE_SWITCH_EXIT_CODE, TRIAL_MS, type CorePick, type CoreSwitch } from './switch.ts';

export interface CoreLaunch {
  command: string;
  /** Arguments before `serve ...`, typically the CLI entry path. */
  args: string[];
  env?: Record<string, string>;
}

export type CoreState = 'idle' | 'starting' | 'attached' | 'running' | 'restarting' | 'stopping' | 'stopped';

export interface CoreStatus {
  state: CoreState;
  connection: ServeReady | null;
  /** True when this app spawned (and will stop) the core. */
  owned: boolean;
  lastError?: string;
  restarts: number;
}

export interface CoreManagerOptions {
  dataDir: string;
  /**
   * Resolved lazily (and again on every spawn) so a fixed PATH/BIZZI_NODE is picked up. With a switcher,
   * `pick` is the core to run (the bundled one, or a fleet core in `<dataDir>/core/<id>/`).
   */
  resolveLaunch: (pick?: CorePick) => Promise<CoreLaunch>;
  logger: Logger;
  /** Where the core's stderr goes. Default `<dataDir>/logs/core.log`. */
  logFile?: string;
  readyTimeoutMs?: number;
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  /** How long a stopping core may stop after the second SIGTERM before it is killed. Default 15 s. */
  stopTimeoutMs?: number;
  /** How long `stop()` lets running turns finish before the second SIGTERM. Default 5 s. */
  drainMs?: number;
  /** The same when replacing an out-of-date core: the new one continues cut-off turns. Default 0.5 s. */
  handoffMs?: number;
  backoff?: BackoffOptions;
  health?: HealthCheck;
  onStatus?: (status: CoreStatus) => void;
  /**
   * The id of the core this app would spawn (copy.ts). When set, an owned core with another id is
   * restarted on attach. Null/undefined: never restart on attach (dev runs, older builds).
   */
  coreId?: string | null;
  /** Fleet core switching (switch.ts); with it, the core to run comes from `switcher.next()`. */
  switcher?: CoreSwitch;
}

interface OwnerRecord {
  pid: number;
  coreId?: string;
}

const OWNER_FILE = 'desktop-core.json';

interface PreparedLaunch {
  pick: CorePick | undefined;
  launch: CoreLaunch;
}

export class CoreManager {
  readonly #o: CoreManagerOptions;
  readonly #log: Logger;
  readonly #backoff: Backoff;
  #state: CoreState = 'idle';
  #conn: ServeReady | null = null;
  #owned = false;
  #child: ChildProcess | null = null;
  #since = 0;
  #restarts = 0;
  #lastError: string | undefined;
  #restartTimer: NodeJS.Timeout | null = null;
  #healthTimer: NodeJS.Timeout | null = null;
  #healthFailures = 0;
  #ensuring: Promise<void> | null = null;
  #runningCoreId: string | null = null;
  /** A switched-to core that must stay up until then, or it counts as failed (switch.ts). */
  #trial: { id: string; until: number } | null = null;

  constructor(opts: CoreManagerOptions) {
    this.#o = opts;
    this.#log = opts.logger.child({ component: 'core-supervisor' });
    this.#backoff = new Backoff(opts.backoff);
  }

  get status(): CoreStatus {
    return {
      state: this.#state,
      connection: this.#conn,
      owned: this.#owned,
      lastError: this.#lastError,
      restarts: this.#restarts,
    };
  }

  /** The id of the core in use when this app owns it (from the owner file or this spawn). */
  get runningCoreId(): string | null {
    return this.#runningCoreId;
  }

  get logFile(): string {
    return this.#o.logFile ?? join(this.#o.dataDir, 'logs', 'core.log');
  }

  /** First attach-or-spawn attempt. Resolves with the connection, or null if that attempt failed
   *  (a retry is then already scheduled). */
  async start(): Promise<ServeReady | null> {
    if (this.#state !== 'idle') return this.#conn;
    await this.#ensure();
    return this.#conn;
  }

  /** Stops a core this app spawned (draining via SIGTERM); detaches from any other. */
  async stop(): Promise<void> {
    if (this.#state === 'stopped') return;
    this.#setState('stopping');
    this.#clearTimers();
    await this.#ensuring?.catch(() => {});
    const conn = this.#conn;
    if (this.#owned && conn) {
      this.#log.log('info', 'stopping core', { pid: conn.pid });
      await this.#terminate(conn.pid, this.#child, this.#o.drainMs ?? 5000);
      await rm(join(this.#o.dataDir, OWNER_FILE), { force: true });
    } else if (conn) {
      this.#log.log('info', 'detaching from core (not spawned by this app)', { pid: conn.pid });
    }
    this.#conn = null;
    this.#owned = false;
    this.#child = null;
    this.#setState('stopped');
  }

  /** Lets go of the core without stopping it: it keeps serving, and the next launch re-adopts it. */
  async detach(): Promise<void> {
    if (this.#state === 'stopped') return;
    this.#setState('stopping');
    this.#clearTimers();
    await this.#ensuring?.catch(() => {});
    const conn = this.#conn;
    if (conn) this.#log.log('info', 'leaving the core running', { pid: conn.pid, owned: this.#owned });
    // Our end of its stdout pipe goes away with us; the core ignores EPIPE after its ready line.
    this.#child?.stdout?.destroy();
    this.#child?.unref();
    this.#conn = null;
    this.#child = null;
    this.#setState('stopped');
  }

  // -------------------------------------------------------------------------------------------

  #ensure(): Promise<void> {
    this.#ensuring ??= this.#attachOrSpawn().finally(() => {
      this.#ensuring = null;
    });
    return this.#ensuring;
  }

  async #attachOrSpawn(): Promise<void> {
    if (this.#isStopping()) return;
    this.#setState('starting');
    try {
      const decision = await decideAttach(this.#o.dataDir, { health: this.#o.health });
      if (this.#isStopping()) return;
      if (decision.attach) {
        await this.#attach(decision.ready);
        return;
      }
      this.#log.log('info', 'no running core to attach to; spawning one', {
        reason: decision.reason,
        detail: decision.detail,
      });
      await this.#spawn();
    } catch (err) {
      if (this.#isStopping()) return;
      this.#lastError = err instanceof Error ? err.message : String(err);
      this.#log.log('error', 'core start failed', { error: this.#lastError });
      this.#scheduleRestart();
    }
  }

  async #attach(ready: ServeReady): Promise<void> {
    const owner = await this.#readOwner();
    const mine = owner && owner.pid === ready.pid ? owner : null;
    const want = this.#o.switcher ? this.#o.switcher.wanted() : this.#o.coreId;
    if (mine && want && mine.coreId !== want) {
      // The bundle carries a different core than the one running: restart it on the new code.
      this.#log.log('info', 'running core is out of date; restarting it', { pid: ready.pid, running: mine.coreId ?? null, bundled: want });
      // Copy and check the new core while the old one still serves: that takes seconds (the first run of a
      // freshly copied Node binary), and the machine is offline on the hub from the old core's stop on.
      let prepared: PreparedLaunch | null = null;
      try {
        prepared = await this.#prepareLaunch();
      } catch (err) {
        this.#log.log('warn', 'could not prepare the new core; staying on the running one', { error: err instanceof Error ? err.message : String(err) });
      }
      if (prepared) {
        if (this.#isStopping()) return;
        await this.#terminate(ready.pid, null, this.#o.handoffMs ?? 500);
        await rm(join(this.#o.dataDir, OWNER_FILE), { force: true });
        if (this.#isStopping()) return;
        await this.#spawn(prepared);
        return;
      }
    }
    this.#owned = mine !== null;
    this.#runningCoreId = mine?.coreId ?? null;
    this.#child = null;
    this.#conn = ready;
    this.#since = Date.now();
    this.#lastError = undefined;
    this.#log.log('info', 'attached to running core', { pid: ready.pid, url: ready.url, owned: this.#owned });
    this.#startHealthPolling();
    this.#setState('attached');
  }

  /** Picks the core to run and resolves how to launch it (copying it into place if needed). */
  async #prepareLaunch(): Promise<PreparedLaunch> {
    const pick = this.#o.switcher?.next();
    if (pick?.trial) this.#log.log('info', 'switching core', { to: pick.id });
    try {
      return { pick, launch: await this.#o.resolveLaunch(pick) };
    } catch (err) {
      if (pick?.trial) this.#o.switcher?.trialFailed(pick.id, `could not launch: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  async #spawn(prepared?: PreparedLaunch): Promise<void> {
    const { pick, launch } = prepared ?? (await this.#prepareLaunch());
    const args = [...launch.args, 'serve', '--host', '127.0.0.1', '--port', '0', '--data-dir', this.#o.dataDir];
    mkdirSync(this.#o.dataDir, { recursive: true });
    mkdirSync(dirname(this.logFile), { recursive: true });
    rotateIfLarge(this.logFile);
    const errFd = openSync(this.logFile, 'a');
    let child: ChildProcess;
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, ...launch.env };
      if (!launch.env?.['ELECTRON_RUN_AS_NODE']) delete env['ELECTRON_RUN_AS_NODE'];
      // The machine shows as a desktop app on the hub (MachineInfo.install).
      env['BIZZI_INSTALL'] = 'desktop';
      child = spawn(launch.command, args, {
        stdio: ['ignore', 'pipe', errFd],
        env,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } finally {
      closeSync(errFd);
    }
    this.#log.log('info', 'spawned core', { pid: child.pid, command: launch.command, args });

    const exited = new Promise<never>((_, reject) => {
      child.once('error', (err) => reject(err));
      child.once('exit', (code, signal) => reject(new Error(`core exited before ready (code ${code}, signal ${signal})`)));
    });
    exited.catch(() => {});

    let ready: ServeReady;
    try {
      ready = await Promise.race([
        waitForReadyLine(child.stdout!, {
          timeoutMs: pick?.trial ? Math.max(this.#o.readyTimeoutMs ?? 30_000, TRIAL_MS) : (this.#o.readyTimeoutMs ?? 30_000),
          onOtherLine: (line) => this.#log.log('warn', 'unexpected core stdout', { line }),
        }),
        exited,
      ]);
    } catch (err) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (pick?.trial) {
        this.#log.log('warn', 'switched-to core did not come up; going back', { core: pick.id, error: String(err) });
        this.#o.switcher?.trialFailed(pick.id, `did not come up: ${err instanceof Error ? err.message : String(err)}`, child.exitCode, child.signalCode);
      }
      throw err;
    }

    if (this.#isStopping()) {
      await this.#terminate(ready.pid, child, 0);
      return;
    }

    this.#child = child;
    this.#conn = ready;
    this.#owned = true;
    this.#since = Date.now();
    this.#lastError = undefined;
    this.#runningCoreId = pick?.id ?? this.#o.coreId ?? null;
    if (pick?.trial) {
      this.#o.switcher?.trialReady(pick.id);
      this.#trial = { id: pick.id, until: Date.now() + TRIAL_MS };
    } else this.#trial = null;
    const record: OwnerRecord & { startedAt: string } = { pid: ready.pid, startedAt: new Date().toISOString() };
    if (this.#runningCoreId) record.coreId = this.#runningCoreId;
    await writeFile(join(this.#o.dataDir, OWNER_FILE), JSON.stringify(record) + '\n');
    child.once('exit', (code, signal) => this.#onChildExit(child, code, signal));
    this.#log.log('info', 'core ready', { pid: ready.pid, url: ready.url, machineId: ready.machineId });
    this.#setState('running');
  }

  #onChildExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#child !== child || this.#isStopping()) return;
    const uptime = Date.now() - this.#since;
    this.#child = null;
    this.#conn = null;
    this.#owned = false;
    const trial = this.#trial;
    this.#trial = null;
    if (code === CORE_SWITCH_EXIT_CODE && this.#o.switcher) {
      // The core asked to move onto another one (a fleet update, or going back from one): right away.
      this.#log.log('info', 'core asked to switch; restarting it', { uptimeMs: uptime });
      this.#lastError = undefined;
      this.#backoff.reset();
      this.#restartNow();
      return;
    }
    this.#log.log('warn', 'core exited', { code, signal, uptimeMs: uptime });
    this.#lastError = `core exited (code ${code}, signal ${signal})`;
    if (trial && Date.now() < trial.until) this.#o.switcher?.trialFailed(trial.id, `exited within ${TRIAL_MS / 1000} s of the switch (code ${code}, signal ${signal})`, code, signal);
    this.#backoff.onExit(uptime);
    this.#scheduleRestart();
  }

  #restartNow(): void {
    if (this.#isStopping()) return;
    this.#restarts++;
    this.#setState('restarting');
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      void this.#ensure();
    }, 0);
  }

  #startHealthPolling(): void {
    this.#stopHealthPolling();
    this.#healthFailures = 0;
    const interval = this.#o.healthIntervalMs ?? 5000;
    const health = this.#o.health ?? checkHealth;
    this.#healthTimer = setInterval(async () => {
      const conn = this.#conn;
      if (!conn || this.#state !== 'attached') return;
      const alive = isPidAlive(conn.pid);
      const ok = alive && (await health(conn, this.#o.healthTimeoutMs ?? 2000));
      if (this.#conn !== conn || this.#state !== 'attached') return;
      this.#healthFailures = ok ? 0 : this.#healthFailures + 1;
      // A core that is gone (it exits to switch, say) needs no second look.
      if (this.#healthFailures >= 2 || !alive) {
        const uptime = Date.now() - this.#since;
        this.#log.log('warn', 'attached core stopped answering', { pid: conn.pid, uptimeMs: uptime });
        this.#lastError = 'attached core stopped answering';
        this.#stopHealthPolling();
        this.#conn = null;
        this.#owned = false;
        this.#backoff.onExit(uptime);
        this.#scheduleRestart();
      }
    }, interval);
    this.#healthTimer.unref();
  }

  #stopHealthPolling(): void {
    if (this.#healthTimer) clearInterval(this.#healthTimer);
    this.#healthTimer = null;
  }

  #scheduleRestart(): void {
    if (this.#isStopping()) return;
    const delay = this.#backoff.next();
    this.#restarts++;
    this.#log.log('info', 'restarting core', { inMs: delay, attempt: this.#backoff.attempt });
    this.#setState('restarting');
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      void this.#ensure();
    }, delay);
  }

  /**
   * SIGTERM (the core drains), then after `drainMs` a second SIGTERM (it stops now, recording the
   * turns it cuts off), then after `stopTimeoutMs` SIGKILL.
   */
  async #terminate(pid: number, child: ChildProcess | null, drainMs: number): Promise<void> {
    const timeoutMs = this.#o.stopTimeoutMs ?? 15_000;
    const gone = child
      ? new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once('exit', () => resolve());
        })
      : waitForPidExit(pid, drainMs + timeoutMs + 1000);
    const exitedWithin = (ms: number) => Promise.race([gone.then(() => true), sleep(ms).then(() => false)]);
    if (!signal(pid, 'SIGTERM')) return; // already gone
    if (await exitedWithin(drainMs)) return;
    this.#log.log('info', 'asking the core to stop without waiting for turns', { pid, drainMs });
    if (!signal(pid, 'SIGTERM')) return;
    if (await exitedWithin(timeoutMs)) return;
    this.#log.log('warn', 'core did not stop in time; killing it', { pid, timeoutMs });
    signal(pid, 'SIGKILL');
  }

  async #readOwner(): Promise<OwnerRecord | null> {
    try {
      const v = JSON.parse(await readFile(join(this.#o.dataDir, OWNER_FILE), 'utf8')) as { pid?: unknown; coreId?: unknown };
      if (typeof v.pid !== 'number') return null;
      return typeof v.coreId === 'string' ? { pid: v.pid, coreId: v.coreId } : { pid: v.pid };
    } catch {
      return null;
    }
  }

  #isStopping(): boolean {
    return this.#state === 'stopping' || this.#state === 'stopped';
  }

  #clearTimers(): void {
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
    this.#stopHealthPolling();
  }

  #setState(state: CoreState): void {
    if (this.#state === 'stopped') return;
    this.#state = state;
    this.#o.onStatus?.(this.status);
  }
}

/** False when the process is already gone. */
function signal(pid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await sleep(100);
}
