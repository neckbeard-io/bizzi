// Fleet core switching: the app's side of the handshake (src/core/switch.ts) and the supervisor around it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneCoreCopies } from '../src/core/copy.ts';
import { nullLogger } from '../src/core/log.ts';
import { CoreManager } from '../src/core/manager.ts';
import { CoreSwitch, type CorePick } from '../src/core/switch.ts';

const STUB = fileURLToPath(new URL('./fixtures/stub-core.ts', import.meta.url));
const BUNDLED = 'b0b0b0b0b0b0b0b0';
const NEW = 'a1a1a1a1a1a1a1a1';
const BAD = 'dead0000dead0000';

function dataDir(t: { after: (fn: () => void) => void }): string {
  const d = mkdtempSync(join(tmpdir(), 'bizzi-desktop-switch-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function stage(dir: string, id: string): void {
  mkdirSync(join(dir, 'core', id, 'core', 'apps', 'cli', 'src'), { recursive: true });
  writeFileSync(join(dir, 'core', id, 'core', 'apps', 'cli', 'src', 'main.ts'), '');
  writeFileSync(join(dir, 'core', id, '.complete'), '');
}

function candidate(dir: string, id: string): void {
  writeFileSync(join(dir, 'core', 'candidate.json'), JSON.stringify({ core: id, requestedAt: new Date().toISOString() }));
}

test('CoreSwitch: a first run, with no core dir yet, picks the bundled core', (t) => {
  const dir = join(dataDir(t), 'not-created-yet');
  const sw = new CoreSwitch({ dataDir: dir, bundledCoreId: BUNDLED });
  assert.equal(sw.wanted(), BUNDLED);
  assert.deepEqual(sw.next(), { id: BUNDLED, trial: false });
  assert.equal(sw.readState().base, BUNDLED);
  assert.deepEqual(readdirSync(join(dir, 'core')), ['state.json']);
});

test('CoreSwitch: a staged candidate is a trial, becomes current once ready, and falls back when it fails', (t) => {
  const dir = dataDir(t);
  stage(dir, BUNDLED);
  stage(dir, NEW);
  const sw = new CoreSwitch({ dataDir: dir, bundledCoreId: BUNDLED });
  assert.deepEqual(sw.next(), { id: BUNDLED, trial: false });
  candidate(dir, NEW);
  assert.equal(sw.wanted(), NEW, 'a pending candidate is what the app wants running');
  assert.deepEqual(sw.next(), { id: NEW, trial: true });
  sw.trialReady(NEW);
  assert.equal(sw.readState().current, NEW);
  assert.deepEqual(sw.next(), { id: NEW, trial: false }, 'stays on it');

  // The new core gave itself up (no hub link): back to the bundled core.
  rmSync(join(dir, 'core', NEW, '.complete'));
  assert.deepEqual(sw.next(), { id: BUNDLED, trial: false });
  assert.equal(sw.readState().current, null);

  // A candidate that isn't staged is refused; a trial that fails goes back.
  candidate(dir, BAD);
  assert.deepEqual(sw.next(), { id: BUNDLED, trial: false });
  assert.equal(sw.readState().lastFailure?.core, BAD);
  stage(dir, BAD);
  candidate(dir, BAD);
  assert.deepEqual(sw.next(), { id: BAD, trial: true });
  sw.trialFailed(BAD, 'did not come up');
  assert.deepEqual(sw.next(), { id: BUNDLED, trial: false });
  assert.match(sw.readState().lastFailure!.reason, /did not come up/);

  // A trial still open at a launch (the app quit mid-switch) isn't retried.
  candidate(dir, BAD);
  sw.next();
  assert.deepEqual(sw.next(), { id: BUNDLED, trial: false });
  assert.match(sw.readState().lastFailure!.reason, /cut off/);
});

test('CoreSwitch: an app update with another core drops the fleet core; pruning keeps what the switch needs', (t) => {
  const dir = dataDir(t);
  for (const id of [BUNDLED, NEW, BAD]) stage(dir, id);
  const sw = new CoreSwitch({ dataDir: dir, bundledCoreId: BUNDLED });
  candidate(dir, NEW);
  sw.next();
  sw.trialReady(NEW);
  const updated = new CoreSwitch({ dataDir: dir, bundledCoreId: 'c2c2c2c2c2c2c2c2' });
  assert.equal(updated.wanted(), 'c2c2c2c2c2c2c2c2');
  assert.deepEqual(updated.next(), { id: 'c2c2c2c2c2c2c2c2', trial: false });

  const again = new CoreSwitch({ dataDir: dir, bundledCoreId: BUNDLED });
  candidate(dir, NEW);
  again.next();
  again.trialReady(NEW);
  mkdirSync(join(dir, 'core', `${NEW}.tmp-1-2`));
  pruneCoreCopies(dir, [BUNDLED, ...again.keep()]);
  assert.deepEqual(readdirSync(join(dir, 'core')).sort(), [BUNDLED, NEW, `${NEW}.tmp-1-2`, 'state.json'].sort(), 'files, fresh temp dirs and kept cores stay');
});

test('CoreSwitch: an app update to the build the fleet core already runs keeps that core', (t) => {
  const dir = dataDir(t);
  for (const id of [BUNDLED, NEW]) stage(dir, id);
  const build = { version: '0.3.0-dev.2', commit: 'c'.repeat(40) };
  writeFileSync(join(dir, 'core', NEW, 'core', 'build.json'), JSON.stringify(build));
  const old = new CoreSwitch({ dataDir: dir, bundledCoreId: BUNDLED });
  candidate(dir, NEW);
  old.next();
  old.trialReady(NEW);

  const APP = 'c2c2c2c2c2c2c2c2';
  const other = new CoreSwitch({ dataDir: dir, bundledCoreId: APP, build: { ...build, version: '0.3.0-dev.3' } });
  assert.equal(other.wanted(), APP, 'another build replaces it');
  const same = new CoreSwitch({ dataDir: dir, bundledCoreId: APP, build });
  assert.equal(same.wanted(), NEW, 'nothing to restart');
  assert.deepEqual(same.next(), { id: NEW, trial: false });
  assert.equal(same.readState().base, APP);
  assert.equal(same.wanted(), NEW);
  rmSync(join(dir, 'core', NEW, '.complete'));
  assert.deepEqual(same.next(), { id: APP, trial: false }, 'and falls back to the app\'s own');
});

function manager(dir: string, envFor: (pick: CorePick | undefined) => Record<string, string>) {
  const picks: (CorePick | undefined)[] = [];
  const m = new CoreManager({
    dataDir: dir,
    logger: nullLogger,
    coreId: BUNDLED,
    switcher: new CoreSwitch({ dataDir: dir, bundledCoreId: BUNDLED }),
    resolveLaunch: async (pick) => {
      picks.push(pick);
      return { command: process.execPath, args: [STUB], env: envFor(pick) };
    },
    readyTimeoutMs: 5000,
    healthIntervalMs: 50,
    healthTimeoutMs: 200,
    stopTimeoutMs: 3000,
    backoff: { initialMs: 50, maxMs: 200, jitter: 0 },
  });
  return { m, picks };
}

async function until(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('CoreManager: a core that exits 75 is restarted at once onto the staged candidate', async (t) => {
  const dir = dataDir(t);
  stage(dir, BUNDLED);
  stage(dir, NEW);
  const { m, picks } = manager(dir, (pick): Record<string, string> => (pick?.id === BUNDLED ? { STUB_SWITCH_TO: NEW, STUB_SWITCH_AFTER_MS: '200' } : {}));
  t.after(() => m.stop());
  await m.start();
  await until(() => picks.length === 2 && m.status.state === 'running');
  assert.deepEqual(picks, [{ id: BUNDLED, trial: false }, { id: NEW, trial: true }]);
  assert.equal(m.runningCoreId, NEW);
  const sw = new CoreSwitch({ dataDir: dir, bundledCoreId: BUNDLED });
  assert.equal(sw.readState().current, NEW);
  assert.equal(sw.readState().previous, null, 'previous: the bundled core');
});

test('CoreManager: a switched-to core that dies within 60 s is given up, and the previous core runs again', async (t) => {
  const dir = dataDir(t);
  stage(dir, BUNDLED);
  stage(dir, BAD);
  let switched = false;
  const { m, picks } = manager(dir, (pick): Record<string, string> => {
    if (pick?.id === BAD) return { STUB_CRASH_AFTER_MS: '150' };
    if (switched) return {};
    switched = true;
    return { STUB_SWITCH_TO: BAD, STUB_SWITCH_AFTER_MS: '100' };
  });
  t.after(() => m.stop());
  await m.start();
  await until(() => picks.length >= 3 && m.status.state === 'running' && m.runningCoreId === BUNDLED);
  assert.deepEqual(picks.slice(0, 3), [{ id: BUNDLED, trial: false }, { id: BAD, trial: true }, { id: BUNDLED, trial: false }]);
  const s = new CoreSwitch({ dataDir: dir, bundledCoreId: BUNDLED }).readState();
  assert.equal(s.current, null);
  assert.equal(s.lastFailure?.core, BAD);
  assert.match(s.lastFailure!.reason, /exited within 60 s/);
});
