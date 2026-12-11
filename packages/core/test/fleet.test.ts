// Fleet updates phase 1 (docs/fleet-updates.md §8.1): MachineInfo.build and machine.set { update }.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BizziError, DEFAULT_UPDATE_PREFS, GLOBAL_CHANNEL } from '@bizzi/protocol';
import { createNode, hashTree, machineBuild, readDesktopBuild } from '../src/index.ts';
import { FakeAdapter } from '../src/testing/index.ts';
import { makeNode, record, tempDir } from './helpers.ts';

const rejectsWith = (code: string) => (err: unknown) => err instanceof BizziError && err.code === code;

test('machineBuild reads the build stamp, core id, ui, desktop file and image level', (t) => {
  const dir = tempDir();
  t.after(() => dir.cleanup());
  const root = join(dir.path, 'core');
  mkdirSync(root);
  writeFileSync(join(root, 'build.json'), JSON.stringify({ version: '0.2.1-dev.7', commit: 'a220b09c', source: 'ci', uiId: 'ffff0000ffff0000' }));
  writeFileSync(join(root, 'core-id'), '0123456789abcdef\n');

  // A host install: the stamp as is; the staged ui id is the desktop's, not this core's.
  const host = machineBuild({ version: '0.0.0', coreRoot: root, env: {}, platform: 'linux', arch: 'x64' });
  assert.deepEqual(host, { version: '0.2.1-dev.7', commit: 'a220b09c', source: 'ci', platform: 'linux-x64', coreId: '0123456789abcdef' });

  // Under the desktop app the app's word wins (it may be newer than a core kept across an update).
  writeFileSync(join(dir.path, 'desktop-build.json'), JSON.stringify({ version: '0.2.1-dev.8', commit: 'bbbbbbbb', source: 'local', uiId: 'aaaa0000aaaa0000', shellVersion: '0.2.1-dev.8', shellApi: 3, junk: 1 }));
  const desktop = readDesktopBuild(join(dir.path, 'desktop-build.json'));
  assert.ok(desktop);
  const d = machineBuild({ version: '0.0.0', coreRoot: root, env: {}, platform: 'darwin', arch: 'arm64', desktop });
  assert.deepEqual(d, {
    version: '0.2.1-dev.8',
    commit: 'bbbbbbbb',
    source: 'local',
    platform: 'darwin-arm64',
    coreId: '0123456789abcdef',
    uiId: 'aaaa0000aaaa0000',
    shellApi: 3,
    shellVersion: '0.2.1-dev.8',
  });

  // A container hub: no stamp files here, the ui it serves is hashed, the image level comes from the env.
  const ui = join(dir.path, 'ui');
  mkdirSync(join(ui, 'assets'), { recursive: true });
  writeFileSync(join(ui, 'index.html'), '<!doctype html>');
  writeFileSync(join(ui, 'assets', 'a.js'), 'x');
  const uiId = hashTree(ui);
  assert.match(uiId ?? '', /^[0-9a-f]{16}$/);
  const hub = machineBuild({ version: '0.2.0', coreRoot: dir.path, uiDir: ui, env: { BIZZI_IMAGE_LEVEL: '3' }, platform: 'linux', arch: 'arm64' });
  assert.deepEqual(hub, { version: '0.2.0', source: 'unknown', platform: 'linux-arm64', uiId, image: 3 });
  writeFileSync(join(ui, 'assets', 'a.js'), 'y');
  assert.notEqual(hashTree(ui), uiId, 'the ui id follows the content');

  // Unknown platforms, bad stamps and bad levels are left out.
  writeFileSync(join(root, 'build.json'), JSON.stringify({ version: 'no spaces allowed', commit: 'XYZ', source: 'nightly' }));
  writeFileSync(join(root, 'core-id'), 'not-an-id');
  assert.deepEqual(machineBuild({ version: '0.1.0', coreRoot: root, env: { BIZZI_IMAGE_LEVEL: 'two' }, platform: 'freebsd', arch: 'x64' }), {
    version: '0.1.0',
    source: 'unknown',
  });
});

test('a node reports its build, and setBuild publishes a change', async (t) => {
  const dir = tempDir();
  t.after(() => dir.cleanup());
  const plain = await makeNode(dir.path);
  assert.deepEqual(plain.machine.build, { version: '0.0.0-test' }, 'default: just the version');
  await plain.close();

  const build = { version: '0.2.1-dev.7', commit: 'a220b09c', source: 'ci' as const, platform: 'darwin-arm64' as const, coreId: '0123456789abcdef' };
  const node = await createNode({ dataDir: dir.path, adapters: [new FakeAdapter()], version: '0.2.1-dev.7', build });
  try {
    assert.deepEqual((await node.call('machines.list', {})).machines[0]?.build, build);
    assert.deepEqual((await node.call('hello', {} as never)).machine.build, build);
    const log = record(node, GLOBAL_CHANNEL);
    node.setBuild({ ...build, version: '0.2.1-dev.8', uiId: 'aaaa0000aaaa0000', shellVersion: '0.2.1-dev.8' });
    const ev = await log.waitFor('machine.updated', (e) => e.data.machine.build?.version === '0.2.1-dev.8');
    assert.equal(ev.data.machine.build?.uiId, 'aaaa0000aaaa0000');
    log.stop();
  } finally {
    await node.close();
  }
});

test('machine.set { update } stores track and mode, keeps them across restarts, and validates them', async (t) => {
  const dir = tempDir();
  t.after(() => dir.cleanup());
  const node = await makeNode(dir.path);
  assert.equal(node.machine.update, undefined, 'absent until set: DEFAULT_UPDATE_PREFS');
  const log = record(node, GLOBAL_CHANNEL);
  await node.call('machine.set', { tags: ['gui'] });
  const { machine } = await node.call('machine.set', { update: { track: 'dev' } });
  assert.deepEqual(machine.update, { ...DEFAULT_UPDATE_PREFS, track: 'dev' });
  assert.deepEqual(machine.tags, ['gui'], 'other fields are kept');
  await log.waitFor('machine.updated', (e) => e.data.machine.update?.track === 'dev');
  const pinned = await node.call('machine.set', { update: { mode: 'pinned', pinnedVersion: '0.2.0' } });
  assert.deepEqual(pinned.machine.update, { track: 'dev', mode: 'pinned', pinnedVersion: '0.2.0' });
  // Other edits keep the prefs; dev-fast (older clients) is stored as what it means now: dev + Fast.
  assert.equal((await node.call('machine.set', { description: 'Mac mini.' })).machine.update?.mode, 'pinned');
  assert.deepEqual((await node.call('machine.set', { update: { track: 'dev-fast' } })).machine.update, { track: 'dev', mode: 'now', pinnedVersion: '0.2.0' });
  await node.call('machine.set', { update: { mode: 'pinned' } });
  log.stop();
  await node.close();

  const again = await makeNode(dir.path);
  try {
    assert.deepEqual(again.machine.update, { track: 'dev', mode: 'pinned', pinnedVersion: '0.2.0' });
    const cleared = await again.call('machine.set', { update: { mode: 'now', pinnedVersion: '' } });
    assert.deepEqual(cleared.machine.update, { track: 'dev', mode: 'now' });
    for (const bad of [{ track: 'nightly' }, { mode: 'later' }, { pinnedVersion: 'v 1' }, { pinnedVersion: 3 }]) {
      await assert.rejects(again.call('machine.set', { update: bad as never }), rejectsWith('bad_request'), JSON.stringify(bad));
    }
    await assert.rejects(again.call('machine.set', { update: 'dev' as never }), rejectsWith('bad_request'));
    // A rejected call changes nothing, not even the fields that were fine.
    await assert.rejects(again.call('machine.set', { tags: ['x'], update: { track: 'nope' as never } }), rejectsWith('bad_request'));
    assert.deepEqual(again.machine.tags, ['gui']);
    assert.deepEqual(again.machine.update, { track: 'dev', mode: 'now' });
  } finally {
    await again.close();
  }
});
