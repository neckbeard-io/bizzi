// The container images' core supervisor and the switching contract (overlay/), with fake cores:
// tiny scripts that become healthy, exit, hang, or ignore SIGTERM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import {
  CANDIDATE_FILE,
  CORE_SWITCH_EXIT_CODE,
  IMAGE_CORE_ID,
  STATE_FILE,
  readCoreState,
  writeCoreState,
  emptyState,
} from '../src/overlay/contract.ts';
import { cancelCoreSwitch, requestCoreSwitch, stageCore, supervisedCoreRoot } from '../src/overlay/switch.ts';
import { healthUrlFor, startSupervisor, type Supervisor, type SupervisorEvent } from '../src/overlay/supervisor.ts';

type Behavior = 'healthy' | 'exit' | 'hang' | 'stubborn' | 'exit-once';

/**
 * A fake core tree: `apps/cli/src/main.ts` serves /healthz on --port (unless it exits or hangs),
 * exits 75 on SIGUSR2 (the update client's "switch now"), and drains briefly on SIGTERM.
 */
function writeCoreTree(dir: string, behavior: Behavior): void {
  mkdirSync(join(dir, 'apps/cli/src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  writeFileSync(
    join(dir, 'apps/cli/src/main.ts'),
    `import http from 'node:http';
import fs from 'node:fs';
const behavior = ${JSON.stringify(behavior)};
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
console.log('fake core', behavior, 'id=' + process.env.BIZZI_CORE_ID, 'supervised=' + process.env.BIZZI_SUPERVISED);
process.on('SIGUSR2', () => process.exit(${CORE_SWITCH_EXIT_CODE}));
if (behavior === 'stubborn') process.on('SIGTERM', () => console.log('ignoring SIGTERM'));
else process.on('SIGTERM', () => { console.log('draining on SIGTERM'); setTimeout(() => process.exit(0), 30); });
if (behavior === 'exit-once' && !fs.existsSync('started-once')) {
  fs.writeFileSync('started-once', '');
  console.error('boom: first start fails');
  process.exit(1);
}
if (behavior === 'exit') { console.error('boom: cannot start'); process.exit(3); }
if (behavior === 'hang' || behavior === 'stubborn') setInterval(() => {}, 1000);
else http.createServer((req, res) => res.end('{"ok":true}')).listen(port, '127.0.0.1');
`,
  );
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

const sink = () =>
  new Writable({
    write(_c, _e, cb) {
      cb();
    },
  });

interface Harness {
  root: string;
  coreRoot: string;
  image: string;
  events: SupervisorEvent[];
  sup: Supervisor;
  /** Resolves with the next event matching `pred` (or one already seen after index `from`). */
  next(pred: (e: SupervisorEvent) => boolean, from?: number): Promise<SupervisorEvent>;
  /** Stage a fake core with `behavior` as `id`. */
  stage(id: string, behavior: Behavior): Promise<void>;
  /** The running core's pid. */
  pid(): number;
  cleanup(): Promise<void>;
}

async function harness(
  t: { after(fn: () => unknown): void },
  opts: { image?: Behavior; before?: (h: { coreRoot: string; stage: Harness['stage'] }) => void | Promise<void>; healthTimeoutMs?: number; overlays?: boolean } = {},
): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'bizzi-overlay-'));
  const coreRoot = join(root, 'data', 'core');
  const image = join(root, 'app');
  writeCoreTree(image, opts.image ?? 'healthy');
  const stage = async (id: string, behavior: Behavior) => {
    await stageCore(coreRoot, id, (dir) => writeCoreTree(join(dir, 'core'), behavior));
  };
  await opts.before?.({ coreRoot, stage });
  const port = await freePort();
  const events: SupervisorEvent[] = [];
  const waiters: { pred: (e: SupervisorEvent) => boolean; resolve: (e: SupervisorEvent) => void }[] = [];
  const sup = startSupervisor({
    coreRoot,
    imageCoreDir: image,
    command: [process.execPath, join(image, 'apps/cli/src/main.ts'), 'serve', '--host', '0.0.0.0', '--port', String(port)],
    healthTimeoutMs: opts.healthTimeoutMs ?? 1500,
    healthIntervalMs: 40,
    killGraceMs: 300,
    restartDelayMs: 30,
    maxRestartDelayMs: 100,
    ...(opts.overlays === undefined ? {} : { overlays: opts.overlays }),
    stdout: sink(),
    stderr: sink(),
    log: () => {},
    onEvent: (e) => {
      events.push(e);
      for (const w of [...waiters]) {
        if (w.pred(e)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(e);
        }
      }
    },
  });
  const h: Harness = {
    root,
    coreRoot,
    image,
    events,
    sup,
    stage,
    next: (pred, from) => {
      const seen = from === undefined ? undefined : events.slice(from).find(pred);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        waiters.push({ pred, resolve });
        setTimeout(() => reject(new Error(`timed out waiting; events: ${JSON.stringify(events)}`)), 8000).unref();
      });
    },
    pid: () => [...events].reverse().find((e) => e.type === 'spawn')!.pid!,
    cleanup: async () => {
      sup.stop('SIGTERM');
      await sup.done;
      rmSync(root, { recursive: true, force: true });
    },
  };
  t.after(() => h.cleanup());
  return h;
}

const is = (type: SupervisorEvent['type'], core?: string) => (e: SupervisorEvent) => e.type === type && (core === undefined || e.core === core);

test('runs the image core without an overlay, and SIGTERM drains it and ends with its exit code', async (t) => {
  const h = await harness(t);
  await h.next(is('healthy', IMAGE_CORE_ID), 0);
  h.sup.stop('SIGTERM');
  assert.equal(await h.sup.done, 0);
  assert.deepEqual(
    h.events.map((e) => e.type),
    ['spawn', 'healthy', 'exit'],
  );
});

test('restarts the image core when it exits', async (t) => {
  const h = await harness(t, { image: 'exit-once' });
  await h.next(is('healthy', IMAGE_CORE_ID), 0);
  assert.equal(h.events.filter((e) => e.type === 'spawn').length, 2);
  assert.equal(h.events.find((e) => e.type === 'exit')?.code, 1);
  // after a crash once healthy, too
  process.kill(h.pid(), 'SIGKILL');
  const n = h.events.length;
  await h.next(is('healthy', IMAGE_CORE_ID), n);
});

test('switches to a staged candidate on exit 75, keeps the previous core, and prunes older ones', async (t) => {
  const h = await harness(t);
  await h.next(is('healthy', IMAGE_CORE_ID), 0);

  await h.stage('aaaa1111', 'healthy');
  assert.equal(requestCoreSwitch(h.coreRoot, 'aaaa1111', 'test'), CORE_SWITCH_EXIT_CODE);
  process.kill(h.pid(), 'SIGUSR2');
  await h.next(is('switched', 'aaaa1111'));
  let state = readCoreState(h.coreRoot);
  assert.equal(state.current, 'aaaa1111');
  assert.equal(state.previous, null);
  assert.equal(state.trial, null);
  assert.deepEqual(state.lastSwitch && { from: state.lastSwitch.from, to: state.lastSwitch.to }, { from: null, to: 'aaaa1111' });
  assert.equal(readlinkSync(join(h.coreRoot, 'current')), 'aaaa1111');
  assert.ok(!existsSync(join(h.coreRoot, CANDIDATE_FILE)));

  await h.stage('bbbb2222', 'healthy');
  requestCoreSwitch(h.coreRoot, 'bbbb2222');
  process.kill(h.pid(), 'SIGUSR2');
  await h.next(is('switched', 'bbbb2222'));
  state = readCoreState(h.coreRoot);
  assert.equal(state.current, 'bbbb2222');
  assert.equal(state.previous, 'aaaa1111');

  // a stale temp dir from an interrupted stage is pruned once it's old; a fresh one is left alone
  const oldTmp = join(h.coreRoot, 'dddd4444.tmp-1-1');
  const newTmp = join(h.coreRoot, 'eeee5555.tmp-1-2');
  mkdirSync(oldTmp);
  mkdirSync(newTmp);
  const old = new Date(Date.now() - 2 * 3600_000);
  utimesSync(oldTmp, old, old);

  await h.stage('cccc3333', 'healthy');
  requestCoreSwitch(h.coreRoot, 'cccc3333');
  process.kill(h.pid(), 'SIGUSR2');
  const pruned = await h.next(is('pruned'));
  assert.deepEqual(pruned.removed?.sort(), ['aaaa1111', 'dddd4444.tmp-1-1']);
  assert.ok(existsSync(join(h.coreRoot, 'bbbb2222')));
  assert.ok(existsSync(newTmp));
  assert.equal(readCoreState(h.coreRoot).previous, 'bbbb2222');
});

test('goes back to the previous core when the candidate exits before it is healthy, with its output', async (t) => {
  const h = await harness(t);
  await h.next(is('healthy', IMAGE_CORE_ID), 0);
  await h.stage('aaaa1111', 'exit');
  requestCoreSwitch(h.coreRoot, 'aaaa1111');
  process.kill(h.pid(), 'SIGUSR2');
  await h.next(is('failed', 'aaaa1111'));
  const n = h.events.length;
  await h.next(is('healthy', IMAGE_CORE_ID), n);
  const state = readCoreState(h.coreRoot);
  assert.equal(state.current, null);
  assert.equal(state.trial, null);
  assert.equal(state.lastFailure?.core, 'aaaa1111');
  assert.equal(state.lastFailure?.exitCode, 3);
  assert.match(state.lastFailure!.reason, /exited with code 3 before it was healthy/);
  assert.match(state.lastFailure!.output, /boom: cannot start/);
  assert.ok(!existsSync(join(h.coreRoot, 'current')));
});

test('gives up on a candidate that is not healthy in time and kills it even if it ignores SIGTERM', async (t) => {
  const h = await harness(t, { healthTimeoutMs: 600 });
  await h.next(is('healthy', IMAGE_CORE_ID), 0);
  await h.stage('aaaa1111', 'healthy');
  requestCoreSwitch(h.coreRoot, 'aaaa1111');
  process.kill(h.pid(), 'SIGUSR2');
  await h.next(is('switched', 'aaaa1111'));

  await h.stage('bbbb2222', 'stubborn');
  requestCoreSwitch(h.coreRoot, 'bbbb2222');
  process.kill(h.pid(), 'SIGUSR2');
  const failed = await h.next(is('failed', 'bbbb2222'));
  assert.match(failed.reason!, /not healthy within/);
  const n = h.events.length;
  await h.next(is('healthy', 'aaaa1111'), n);
  const state = readCoreState(h.coreRoot);
  assert.equal(state.current, 'aaaa1111');
  assert.equal(state.lastFailure?.signal, 'SIGKILL');
  assert.match(state.lastFailure!.output, /ignoring SIGTERM/);
  // the failed candidate stays until the next prune; it is not current or previous
  assert.equal(state.previous, null);
});

test('starts from the current overlay core at boot, with its id in the environment', async (t) => {
  const h = await harness(t, {
    before: async ({ coreRoot, stage }) => {
      await stage('aaaa1111', 'healthy');
      writeCoreState(coreRoot, { ...emptyState(), current: 'aaaa1111' });
    },
  });
  const spawn = await h.next(is('spawn'), 0);
  assert.equal(spawn.core, 'aaaa1111');
  await h.next(is('healthy', 'aaaa1111'), 0);
});

test('with overlays off (the images), a core left in the volume is dropped and the image core runs', async (t) => {
  const h = await harness(t, {
    overlays: false,
    before: async ({ coreRoot, stage }) => {
      await stage('aaaa1111', 'healthy');
      await stage('bbbb2222', 'healthy');
      writeCoreState(coreRoot, { ...emptyState(), current: 'aaaa1111', previous: 'bbbb2222' });
    },
  });
  const spawn = await h.next(is('spawn'), 0);
  assert.equal(spawn.core, IMAGE_CORE_ID);
  const state = readCoreState(h.coreRoot);
  assert.equal(state.current, null);
  assert.equal(state.previous, null);
  assert.ok(!existsSync(join(h.coreRoot, 'aaaa1111')), 'the overlay core is pruned');
});

test('falls back to the previous core, then the image core, when the current one fails at boot', async (t) => {
  const h = await harness(t, {
    before: async ({ coreRoot, stage }) => {
      await stage('aaaa1111', 'healthy');
      await stage('bbbb2222', 'exit');
      writeCoreState(coreRoot, { ...emptyState(), current: 'bbbb2222', previous: 'aaaa1111' });
    },
  });
  await h.next(is('healthy', 'aaaa1111'), 0);
  let state = readCoreState(h.coreRoot);
  assert.equal(state.current, 'aaaa1111');
  assert.equal(state.previous, null);
  assert.equal(state.lastFailure?.core, 'bbbb2222');

  // and when that one fails too, the image's core takes over
  rmSync(join(h.coreRoot, 'aaaa1111', '.complete'));
  const n = h.events.length;
  process.kill(h.pid(), 'SIGKILL');
  await h.next(is('healthy', IMAGE_CORE_ID), n);
  state = readCoreState(h.coreRoot);
  assert.equal(state.current, null);
  assert.equal(state.lastFailure?.core, 'aaaa1111');
});

test('an incomplete current core dir falls back to the image core', async (t) => {
  const h = await harness(t, {
    before: async ({ coreRoot }) => {
      mkdirSync(join(coreRoot, 'aaaa1111', 'core'), { recursive: true }); // no .complete
      writeCoreState(coreRoot, { ...emptyState(), current: 'aaaa1111' });
    },
  });
  await h.next(is('healthy', IMAGE_CORE_ID), 0);
  const state = readCoreState(h.coreRoot);
  assert.equal(state.current, null);
  assert.match(state.lastFailure!.reason, /missing or incomplete/);
});

test('a trial interrupted by a container stop is recorded as failed and not retried', async (t) => {
  const h = await harness(t, {
    before: async ({ coreRoot, stage }) => {
      await stage('aaaa1111', 'healthy');
      writeCoreState(coreRoot, { ...emptyState(), trial: { core: 'aaaa1111', startedAt: new Date().toISOString() } });
    },
  });
  await h.next(is('healthy', IMAGE_CORE_ID), 0);
  const state = readCoreState(h.coreRoot);
  assert.equal(state.trial, null);
  assert.equal(state.current, null);
  assert.equal(state.lastFailure?.core, 'aaaa1111');
});

test('a switch request left at boot is honoured', async (t) => {
  const h = await harness(t, {
    before: async ({ coreRoot, stage }) => {
      await stage('aaaa1111', 'healthy');
      requestCoreSwitch(coreRoot, 'aaaa1111');
    },
  });
  await h.next(is('switched', 'aaaa1111'), 0);
  assert.equal(readCoreState(h.coreRoot).current, 'aaaa1111');
});

test('stopping during a trial ends supervision and records the trial as failed', async (t) => {
  const h = await harness(t, { healthTimeoutMs: 5000 });
  await h.next(is('healthy', IMAGE_CORE_ID), 0);
  await h.stage('aaaa1111', 'hang');
  requestCoreSwitch(h.coreRoot, 'aaaa1111');
  process.kill(h.pid(), 'SIGUSR2');
  await h.next(is('spawn', 'aaaa1111'));
  await new Promise((r) => setTimeout(r, 300)); // let it install its SIGTERM handler
  h.sup.stop('SIGTERM');
  assert.equal(await h.sup.done, 0);
  const state = readCoreState(h.coreRoot);
  assert.equal(state.trial, null);
  assert.equal(state.current, null);
  assert.equal(state.lastFailure?.core, 'aaaa1111');
});

test('exit 75 without a candidate restarts the same core', async (t) => {
  const h = await harness(t);
  await h.next(is('healthy', IMAGE_CORE_ID), 0);
  const n = h.events.length;
  process.kill(h.pid(), 'SIGUSR2');
  const exit = await h.next(is('exit'), n);
  assert.equal(exit.code, CORE_SWITCH_EXIT_CODE);
  await h.next(is('healthy', IMAGE_CORE_ID), n);
  assert.ok(!existsSync(join(h.coreRoot, STATE_FILE)) || readCoreState(h.coreRoot).lastFailure === null);
});

test('switch helper: validates ids and staging, and knows when it runs supervised', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bizzi-overlay-'));
  try {
    await assert.rejects(stageCore(root, '../evil', () => {}), /not a core id/);
    await assert.rejects(stageCore(root, 'aaaa1111', () => {}), /has no core\/apps\/cli\/src\/main.ts/);
    assert.ok(!existsSync(join(root, 'aaaa1111')), 'a failed stage leaves nothing behind');
    assert.throws(() => requestCoreSwitch(root, 'aaaa1111'), /not staged/);
    assert.throws(() => requestCoreSwitch(root, 'current'), /not a core id/);

    const dir = await stageCore(root, 'aaaa1111', (d) => writeCoreTree(join(d, 'core'), 'healthy'));
    assert.equal(dir, join(root, 'aaaa1111'));
    let filled = false;
    await stageCore(root, 'aaaa1111', () => {
      filled = true;
    });
    assert.equal(filled, false, 'an already staged core is kept');
    requestCoreSwitch(root, 'aaaa1111', 'because');
    assert.equal(JSON.parse(readFileSync(join(root, CANDIDATE_FILE), 'utf8')).reason, 'because');
    cancelCoreSwitch(root);
    assert.ok(!existsSync(join(root, CANDIDATE_FILE)));

    assert.equal(supervisedCoreRoot({}), null);
    assert.equal(supervisedCoreRoot({ BIZZI_SUPERVISED: '1', BIZZI_CORE_ROOT: '/data/core' }), '/data/core');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('health URL comes from the command', () => {
  assert.equal(healthUrlFor(['node', 'main.ts', 'serve', '--host', '0.0.0.0', '--port', '7777']), 'http://127.0.0.1:7777/healthz');
  assert.equal(healthUrlFor(['node', 'main.ts', 'hub', 'serve', '--port=8080']), 'http://127.0.0.1:8080/healthz');
  assert.equal(healthUrlFor(['node', 'main.ts', 'serve', '--host', '10.0.0.5']), 'http://10.0.0.5:7777/healthz');
});
