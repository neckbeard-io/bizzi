import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FleetBuildInfo, UpdateTrack } from '@bizzi/protocol';
import { PhoneUpdater, SWITCH_WINDOW_MS, defaultTrack, planPhoneUpdate, runningPhoneVersion } from '../src/lib/phoneUpdates.ts';
import type { PhoneUiLayers, PhoneUiState, UpdatesList } from '../src/lib/phoneUpdates.ts';

const hex = (c: string) => c.repeat(64);

function build(version: string, ui: string, nativeApi: number | null = 1): FleetBuildInfo {
  return {
    version,
    commit: 'a'.repeat(40),
    source: 'ci',
    publishedAt: '2026-12-08T00:00:00Z',
    manifest: {
      format: 1,
      version,
      commit: 'a'.repeat(40),
      provenance: { source: 'ci', builtAt: '2026-12-08T00:00:00Z' },
      protocol: '1',
      shellApi: 1,
      image: 1,
      ...(nativeApi === null ? {} : { nativeApi }),
      layers: {
        ui: { hash: `sha256:${hex(ui)}`, size: 10 },
        core: { src: { hash: `sha256:${hex('f')}`, size: 1 }, deps: {}, lockHash: 'x', node: { version: '26.0.0', dists: {} } },
      },
    },
  };
}

function state(p: Partial<PhoneUiState> = {}): PhoneUiState {
  return { shellApi: 1, appVersion: '0.2.1-dev.5', active: null, current: null, previous: null, trial: false, lastFailure: null, ...p };
}

const list = (builds: FleetBuildInfo[], targets: Record<string, string>): UpdatesList => ({ builds, targets });

test('plan: a newer target on the track is taken', () => {
  const p = planPhoneUpdate(list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7' }), 'dev', state());
  assert.equal(p.kind, 'update');
  assert.equal(p.kind === 'update' && p.uiId, hex('a'));
  assert.equal(p.kind === 'update' && p.nativeApi, 1);
});

test('plan: nothing on the track, or no hub support', () => {
  assert.equal(planPhoneUpdate(null, 'dev', state()).kind, 'none');
  assert.equal(planPhoneUpdate(list([], {}), 'dev', state()).kind, 'none');
});

test('plan: the active ui is the target', () => {
  const p = planPhoneUpdate(list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7' }), 'dev', state({ active: hex('a') }));
  assert.equal(p.kind, 'current');
});

test('plan: builds without nativeApi (no phone updater in their ui) are never taken', () => {
  const p = planPhoneUpdate(list([build('0.2.1-dev.7', 'a', null)], { dev: '0.2.1-dev.7' }), 'dev', state());
  assert.equal(p.kind, 'current');
  assert.match(p.kind === 'current' ? p.reason : '', /before phones/);
});

test('plan: never a downgrade below the app or the downloaded ui', () => {
  const builds = [build('0.2.0', 'b'), build('0.2.1-dev.5', 'e'), build('0.2.1-dev.9', 'c')];
  assert.equal(planPhoneUpdate(list(builds, { stable: '0.2.0' }), 'stable', state()).kind, 'current');
  assert.equal(planPhoneUpdate(list(builds, { dev: '0.2.1-dev.5' }), 'dev', state({ appVersion: '0.2.1-dev.5' })).kind, 'current');
  // On a downloaded dev.9, a stable 0.2.0 target is older: stay.
  assert.equal(planPhoneUpdate(list(builds, { stable: '0.2.0' }), 'stable', state({ active: hex('c') })).kind, 'current');
  // A local APK build (0.0.0-local) takes anything.
  assert.equal(planPhoneUpdate(list(builds, { stable: '0.2.0' }), 'stable', state({ appVersion: '0.0.0-local' })).kind, 'update');
});

test('plan: a build that needs a newer app, and one that already failed here', () => {
  const b = list([build('0.2.1-dev.7', 'a', 2)], { dev: '0.2.1-dev.7' });
  assert.equal(planPhoneUpdate(b, 'dev', state()).kind, 'needs-app');
  const f = planPhoneUpdate(list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7' }), 'dev', state({ lastFailure: { id: hex('a'), reason: 'timeout', at: 'x' } }));
  assert.equal(f.kind, 'failed');
});

test('runningPhoneVersion and defaultTrack', () => {
  const builds = [build('0.2.1-dev.9', 'c')];
  assert.equal(runningPhoneVersion(state({ active: hex('c') }), builds), '0.2.1-dev.9');
  assert.equal(runningPhoneVersion(state({ active: hex('d') }), builds), null);
  assert.equal(runningPhoneVersion(state(), builds), '0.2.1-dev.5');
  assert.equal(defaultTrack('0.2.1-dev.5'), 'dev');
  assert.equal(defaultTrack('0.2.1'), 'stable');
  assert.equal(defaultTrack(null), 'stable');
});

function fakeUi(initial: PhoneUiState) {
  let s = initial;
  const calls: string[] = [];
  const staged: { id: string; url: string; headers?: Record<string, string>; shellApi: number }[] = [];
  const ui: PhoneUiLayers = {
    state: async () => s,
    stage: async (o) => {
      calls.push(`stage ${o.id.slice(0, 1)}`);
      staged.push(o);
      return { id: o.id, shellApi: o.shellApi };
    },
    activate: async (id) => {
      calls.push(`activate ${id.slice(0, 1)}`);
      s = { ...s, active: id, current: { id, shellApi: 1 } };
      return s;
    },
    revert: async () => s,
    prune: async () => {
      calls.push('prune');
      return { removed: [] };
    },
  };
  return { ui, calls, staged };
}

function updater(ui: PhoneUiLayers, l: UpdatesList | null, o: { track?: UpdateTrack | null; clock?: () => number } = {}) {
  let track = o.track === undefined ? 'dev' : o.track;
  const u = new PhoneUpdater({
    ui,
    listUpdates: async () => l,
    hubBase: 'https://hub.example/',
    token: async () => 'tok',
    loadTrack: () => track,
    saveTrack: (t) => {
      track = t;
    },
    ...(o.clock ? { now: o.clock } : {}),
  });
  return u;
}

test('updater: at start it downloads the target from the hub and switches to it', async () => {
  const { ui, calls, staged } = fakeUi(state());
  const u = updater(ui, list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7', stable: '0.2.0' }));
  await u.check('start');
  assert.deepEqual(calls, ['stage a', 'activate a']);
  assert.equal(staged[0]!.url, `https://hub.example/api/updates/blob/${hex('a')}`);
  assert.deepEqual(staged[0]!.headers, { authorization: 'Bearer tok' });
  assert.equal(staged[0]!.shellApi, 1);
});

test('updater: a check while in use only downloads; resume or Reload now switches', async () => {
  const { ui, calls } = fakeUi(state());
  const u = updater(ui, list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7' }));
  await u.check('poll');
  assert.deepEqual(calls, ['stage a']);
  assert.equal(u.status.phase, 'ready');
  await u.check('resume');
  assert.deepEqual(calls, ['stage a', 'activate a'], 'no second download');
  const b = fakeUi(state());
  const v = updater(b.ui, list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7' }));
  await v.check('event');
  await v.applyNow();
  assert.deepEqual(b.calls, ['stage a', 'activate a']);
});

test('updater: a slow download at start waits instead of switching mid-use', async () => {
  const { ui, calls } = fakeUi(state());
  let t = 0;
  const slow: PhoneUiLayers = {
    ...ui,
    stage: async (o) => {
      t += SWITCH_WINDOW_MS + 1;
      return ui.stage(o);
    },
  };
  const u = updater(slow, list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7' }), { clock: () => t });
  await u.check('start');
  assert.deepEqual(calls, ['stage a']);
  assert.equal(u.status.phase, 'ready');
});

test('updater: up to date prunes; errors are reported; the default track follows the app', async () => {
  const a = fakeUi(state({ active: hex('a') }));
  const u = updater(a.ui, list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7' }));
  await u.check('start');
  assert.deepEqual(a.calls, ['prune']);
  assert.equal(u.status.phase, 'current');
  assert.equal(u.status.running, '0.2.1-dev.7');
  assert.equal(u.status.downloaded, true);

  const b = fakeUi(state());
  const failing: PhoneUiLayers = { ...b.ui, stage: async () => Promise.reject(Object.assign(new Error('hash mismatch'), { code: 'hash-mismatch' })) };
  const v = updater(failing, list([build('0.2.1-dev.7', 'a')], { dev: '0.2.1-dev.7' }));
  await v.check('start');
  assert.equal(v.status.phase, 'error');
  assert.equal(v.status.message, 'hash mismatch');

  const c = fakeUi(state({ appVersion: '0.2.1-dev.5' }));
  const w = updater(c.ui, list([build('0.2.1-dev.7', 'a'), build('0.2.0', 'b')], { dev: '0.2.1-dev.7', stable: '0.2.0' }), { track: null });
  await w.check('start');
  assert.equal(w.status.track, 'dev');
  assert.deepEqual(c.calls, ['stage a', 'activate a']);
});

test('updater: Dev, fast is offered once the hub has a fast build; switching track checks at once', async () => {
  const { ui, calls } = fakeUi(state());
  const builds = [build('0.2.1-dev.7', 'a'), build('0.2.2-fast.abc1234', 'b')];
  const u = updater(ui, list(builds, { dev: '0.2.1-dev.7', 'dev-fast': '0.2.2-fast.abc1234' }), { track: 'stable' });
  await u.check('poll');
  assert.deepEqual(u.status.tracks, ['stable', 'dev', 'dev-fast']);
  await u.setTrack('dev-fast');
  assert.equal(u.status.track, 'dev-fast');
  assert.deepEqual(calls, ['stage b', 'activate b']);
});
