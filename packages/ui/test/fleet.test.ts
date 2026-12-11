import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MachineInfo } from '@bizzi/protocol';
import { compareVersions, fleetKind, fleetMachines, fleetStatus, followedTrack, trackTargets, updatePrefs, versionFitsTrack, waitingUpdates } from '../src/lib/fleet.ts';
import { parseHash, routeHref } from '../src/lib/router.ts';

const machine = (id: string, over: Partial<MachineInfo> = {}): MachineInfo => ({
  id,
  name: id,
  hostname: id,
  os: 'linux',
  arch: 'x64',
  headful: false,
  alwaysOn: true,
  tags: [],
  online: true,
  roles: ['node'],
  bizziVersion: '0.2.0',
  ...over,
});

test('compareVersions: semver with dev, local and fast builds', () => {
  const sorted = ['0.1.9', '0.2.1-dev.2', '0.2.1-dev.10', '0.2.1-fast.abcdef1', '0.2.1-local.202612071530', '0.2.1', '0.10.0'];
  for (let i = 0; i < sorted.length - 1; i++) assert.ok(compareVersions(sorted[i]!, sorted[i + 1]!) < 0, `${sorted[i]} < ${sorted[i + 1]}`);
  assert.equal(compareVersions('0.2.1', '0.2.1'), 0);
  assert.equal(compareVersions('v0.2.1', '0.2.1'), 0);
});

test('versionFitsTrack: local builds never set a target', () => {
  assert.ok(versionFitsTrack('0.2.1', 'stable'));
  assert.ok(!versionFitsTrack('0.2.1-dev.3', 'stable'));
  assert.ok(versionFitsTrack('0.2.1-dev.3', 'dev'));
  assert.ok(!versionFitsTrack('0.2.1-fast.abc', 'dev'));
  assert.ok(versionFitsTrack('0.2.1-fast.abc', 'dev-fast'));
  for (const t of ['stable', 'dev', 'dev-fast'] as const) assert.ok(!versionFitsTrack('0.2.1-local.2026', t));
});

test('fleet status: the hub target wins; without it the newest version on the track', () => {
  const a = machine('a', { build: { version: '0.2.1-dev.7' }, update: { track: 'dev', mode: 'now' } });
  const b = machine('b', { build: { version: '0.2.1-dev.8', source: 'ci' }, update: { track: 'dev', mode: 'now' } });
  const c = machine('c', { build: { version: '0.2.0', source: 'ci' } });
  const local = machine('d', { build: { version: '0.2.1-local.202612071530', source: 'local' }, update: { track: 'dev', mode: 'now' } });
  const pinned = machine('e', { build: { version: '0.2.1-dev.1' }, update: { track: 'dev', mode: 'pinned', pinnedVersion: '0.2.1-dev.1' } });
  const old = machine('f');
  const all = [a, b, c, local, pinned, old];

  const fleet = trackTargets(all, null);
  assert.equal(fleet.fromHub, false);
  assert.deepEqual(fleet.targets, { stable: '0.2.0', dev: '0.2.1-dev.8', 'dev-fast': '0.2.1-dev.8' }, 'a local build is no target; a release counts for every track; dev builds count for Fast');
  assert.equal(fleetStatus(a, fleet.targets).state, 'behind');
  assert.equal(fleetStatus(b, fleet.targets).state, 'current');
  assert.equal(fleetStatus(c, fleet.targets).state, 'current');
  assert.equal(fleetStatus(local, fleet.targets).state, 'ahead');
  assert.equal(fleetStatus(pinned, fleet.targets).state, 'pinned');
  assert.equal(fleetStatus(old, fleet.targets).state, 'unknown', 'no build reported');
  for (const m of all) assert.match(fleetStatus(m, fleet.targets).label, /^[✓↓↑📌?]/u, 'every state has a symbol');

  const hub = trackTargets(all, { stable: '0.2.1', dev: '0.2.2-dev.1' });
  assert.equal(hub.fromHub, true);
  assert.equal(fleetStatus(b, hub.targets).state, 'behind');
  assert.equal(fleetStatus(c, hub.targets).state, 'behind');
  assert.equal(fleetStatus(c, hub.targets).target, '0.2.1');
});

test('fleet rows: the hub first; kinds', () => {
  const hub = machine('h', { name: 'hub', roles: ['hub'] });
  const rows = fleetMachines({ b: machine('b'), a: machine('a', { install: 'desktop' }) }, hub);
  assert.deepEqual(rows.map((m) => m.id), ['h', 'a', 'b']);
  assert.equal(fleetKind(rows[0]!), 'hub');
  assert.equal(fleetKind(rows[1]!), 'desktop');
  assert.equal(fleetKind(machine('c', { container: true })), 'container');
});

test('the fleet settings route parses', () => {
  assert.deepEqual(parseHash('#/settings/fleet'), { name: 'settings', section: 'fleet' });
  assert.equal(routeHref({ name: 'settings', section: 'fleet' }), '#/settings/fleet');
});

test('update modes: Fast on Dev follows the fast builds; old dev-fast prefs read as Dev + Fast; waiting machines', () => {
  const fast = machine('f', { build: { version: '0.2.1-fast.abc1234', source: 'fast' }, update: { track: 'dev', mode: 'now' } });
  const legacy = machine('l', { build: { version: '0.2.1-dev.8', source: 'ci' }, update: { track: 'dev-fast', mode: 'ask' } });
  const asks = machine('a', { build: { version: '0.2.1-dev.8', source: 'ci' }, update: { track: 'dev', mode: 'ask' } });
  assert.deepEqual(updatePrefs(legacy), { track: 'dev', mode: 'now' });
  const targets = { dev: '0.2.1-dev.9', 'dev-fast': '0.2.1-fast.abc1234' };
  assert.equal(followedTrack(fast, targets), 'dev-fast');
  assert.equal(fleetStatus(fast, targets).state, 'current');
  assert.equal(followedTrack(asks, targets), 'dev');
  assert.equal(fleetStatus(asks, targets).state, 'behind');
  // No fast build yet: Fast machines follow dev.
  assert.equal(followedTrack(fast, { dev: '0.2.1-dev.9' }), 'dev');

  const at = (min: number) => new Date(Date.UTC(2026, 11, 10, 12, min)).toISOString();
  const waiting = waitingUpdates([
    { id: 'r1', version: '0.2.1-dev.8', track: 'dev', state: 'running', startedAt: at(1), machines: [{ machineId: 'a', version: '0.2.1-dev.8', stage: 'waiting', at: at(1) }] },
    { id: 'r2', version: '0.2.1-dev.9', track: 'dev', state: 'running', startedAt: at(5), machines: [{ machineId: 'a', version: '0.2.1-dev.9', stage: 'waiting', at: at(5) }, { machineId: 'b', version: '0.2.1-dev.9', stage: 'queued', at: at(5) }] },
    { id: 'r3', version: '0.2.1-dev.7', track: 'dev', state: 'failed', startedAt: at(0), machines: [{ machineId: 'c', version: '0.2.1-dev.7', stage: 'waiting', at: at(0) }] },
  ]);
  assert.deepEqual([...waiting], [['a', '0.2.1-dev.9']], 'the newest running rollout; finished ones never ask');
});
