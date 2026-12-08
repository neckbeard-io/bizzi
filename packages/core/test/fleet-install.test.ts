import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import type { UpdateManifest } from '@bizzi/protocol';
import { packLayer, type TarEntry } from '../../../scripts/release/tar.ts';
import {
  CANDIDATE_FILE,
  CORE_SWITCH_EXIT_CODE,
  COMPLETE_FILE,
  readCandidate,
} from '../src/overlay/contract.ts';
import {
  assembleCore,
  ContainerInstaller,
  DesktopInstaller,
  extractTarGz,
  fleetCoreId,
  HOST_WRAPPER,
  HOST_WRAPPER_MARKER,
  HostInstaller,
  installerFor,
  machineBuild,
  readZipEntry,
} from '../src/index.ts';

function tmp(t: { after: (fn: () => void) => void }): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'bizzi-fleet-core-')));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const file = (path: string, data: string, mode = 0o644): TarEntry => ({ path, mode, data: Buffer.from(data) });

function writeLayer(dir: string, name: string, entries: TarEntry[]): string {
  const p = join(dir, name);
  writeFileSync(p, packLayer(entries).bytes);
  return p;
}

/** src, deps and a Node archive shaped like the real ones. */
function layers(dir: string): { src: string; deps: string; node: string } {
  return {
    src: writeLayer(dir, 'src.tgz', [
      file('package.json', '{"name":"bizzi"}'),
      file('apps/cli/package.json', JSON.stringify({ name: '@bizzi/cli', version: '0.0.0', type: 'module' })),
      file('apps/cli/src/main.ts', 'console.log("hi")\n'),
      file('packages/core/package.json', JSON.stringify({ name: '@bizzi/core', type: 'module' })),
      file('packages/core/src/index.ts', 'export const x = 1;\n'),
      file(`packages/core/src/${'deep/'.repeat(30)}long.ts`, 'export {};\n'),
    ]),
    deps: writeLayer(dir, 'deps.tgz', [file('node_modules/shared/index.js', 'module.exports = 1;\n'), file('node_modules/tool/run.sh', '#!/bin/sh\n', 0o755)]),
    node: writeLayer(dir, 'node.tgz', [
      file('node-v26.0.0-darwin-arm64/bin/node', '#!/bin/sh\necho node\n', 0o755),
      { path: 'node-v26.0.0-darwin-arm64/bin/npm', mode: 0o777, linkTarget: '../lib/node_modules/npm/bin/npm-cli.js' },
      file('node-v26.0.0-darwin-arm64/include/node/node.h', '//\n'),
    ]),
  };
}

const INPUT = { platform: 'darwin-arm64' as const, version: '0.3.0-fast.abc', commit: 'c'.repeat(40), source: 'fast' as const, coreId: 'abcdef0123456789' };

test('assembleCore lays a build out like the desktop copies: core/, node/bin/node, stamps, workspace links', async (t) => {
  const dir = tmp(t);
  const l = layers(dir);
  const out = join(dir, 'staged');
  await assembleCore(out, { ...l, ...INPUT });
  assert.equal(readFileSync(join(out, 'core/apps/cli/src/main.ts'), 'utf8'), 'console.log("hi")\n');
  assert.equal(readFileSync(join(out, 'core/node_modules/shared/index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.ok(existsSync(join(out, `core/packages/core/src/${'deep/'.repeat(30)}long.ts`)), 'PAX long paths');
  assert.equal(lstatSync(join(out, 'core/node_modules/tool/run.sh')).mode & 0o777, 0o755);
  assert.equal(lstatSync(join(out, 'node/bin/node')).mode & 0o777, 0o755);
  assert.ok(!existsSync(join(out, 'node/bin/npm')) && !existsSync(join(out, 'node/include')), 'only bin/node from the Node archive');
  assert.equal(JSON.parse(readFileSync(join(out, 'core/apps/cli/package.json'), 'utf8')).version, INPUT.version, 'version stamped');
  assert.equal(readFileSync(join(out, 'core/core-id'), 'utf8').trim(), INPUT.coreId);
  assert.equal(readlinkSync(join(out, 'core/node_modules/@bizzi/core')), '../../packages/core');
  assert.equal(readlinkSync(join(out, 'core/node_modules/@bizzi/cli')), '../../apps/cli');
  // The core reports the build it was assembled from.
  const b = machineBuild({ version: '0.0.0', coreRoot: join(out, 'core'), env: {}, platform: 'darwin', arch: 'arm64' });
  assert.deepEqual([b.version, b.commit, b.source, b.coreId], [INPUT.version, INPUT.commit, 'fast', INPUT.coreId]);
  // Under the desktop app, a fleet core's own stamp wins over the app's word; the app's own core keeps the app's.
  const desktop = { version: '0.2.0', commit: 'd'.repeat(40), source: 'ci' as const, shellApi: 1, shellVersion: '0.2.0', coreId: '1111222233334444' };
  assert.equal(machineBuild({ version: '0', coreRoot: join(out, 'core'), env: {}, desktop }).version, INPUT.version);
  assert.equal(machineBuild({ version: '0', coreRoot: join(out, 'core'), env: {}, desktop }).shellApi, 1);
  assert.equal(machineBuild({ version: '0', coreRoot: join(out, 'core'), env: {}, desktop: { ...desktop, coreId: INPUT.coreId } }).version, '0.2.0');
});

test('extractTarGz refuses paths and links that leave the destination', async (t) => {
  const dir = tmp(t);
  const bad = [
    [{ path: 'a/../../x', mode: 0o644, data: Buffer.from('x') }],
    [{ path: 'evil', mode: 0o777, linkTarget: '../../etc' }],
    [{ path: 'abs', mode: 0o777, linkTarget: '/etc/passwd' }],
    [
      { path: 'inner', mode: 0o777, linkTarget: '.' },
      { path: 'z', mode: 0o644, data: Buffer.from('ok') },
    ],
  ] as TarEntry[][];
  for (const [i, entries] of bad.entries()) {
    const f = join(dir, `bad${i}.tgz`);
    // The writer refuses `..` itself; build that one by hand from a good path.
    const bytes = i === 0 ? packLayer([{ path: 'a/xx/xx/x', mode: 0o644, data: Buffer.from('x') }]).bytes : packLayer(entries).bytes;
    writeFileSync(f, bytes);
    if (i === 0) {
      const { gunzipSync, gzipSync } = await import('node:zlib');
      const raw = gunzipSync(bytes);
      raw.write('a/../../x', 0, 'utf8');
      // fix the checksum
      raw.fill(0x20, 148, 156);
      let sum = 0;
      for (let k = 0; k < 512; k++) sum += raw[k]!;
      raw.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      writeFileSync(f, gzipSync(raw));
    }
    const dest = join(dir, `out${i}`);
    if (i === 3) {
      // A link to `.` stays inside: allowed.
      assert.equal(await extractTarGz(f, dest), 1);
      continue;
    }
    await assert.rejects(extractTarGz(f, dest), /unsafe|leaves/, `case ${i}`);
  }
  assert.ok(!existsSync(join(dir, 'x')));
});

test('readZipEntry finds node.exe in a Windows Node archive (stored and deflated)', (t) => {
  const dir = tmp(t);
  const entries = [
    { name: 'node-v26.0.0-win-x64/README.md', data: Buffer.from('readme'), method: 0 },
    { name: 'node-v26.0.0-win-x64/node.exe', data: Buffer.from('MZ fake exe '.repeat(50)), method: 8 },
  ];
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const body = e.method === 8 ? deflateRawSync(e.data) : e.data;
    const name = Buffer.from(e.name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(e.method, 8);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(e.method, 10);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, body);
    central.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const zip = join(dir, 'node.zip');
  writeFileSync(zip, Buffer.concat([...locals, cd, eocd]));
  assert.equal(readZipEntry(zip, (n) => /^[^/]+\/node\.exe$/.test(n))?.toString(), entries[1]!.data.toString());
  assert.equal(readZipEntry(zip, (n) => n.endsWith('nope')), undefined);
});

test('fleetCoreId hashes src, deps and node of the platform', () => {
  const ref = (c: string) => ({ hash: `sha256:${c.repeat(64)}`, size: 1 });
  const m = { layers: { core: { src: ref('a'), deps: { 'linux-x64': ref('b') }, node: { version: '26.0.0', dists: { 'linux-x64': ref('c') } } } } } as unknown as UpdateManifest;
  const id = fleetCoreId(m, 'linux-x64');
  assert.match(id!, /^[0-9a-f]{16}$/);
  assert.equal(fleetCoreId(m, 'darwin-arm64'), undefined);
  (m.layers.core.deps as Record<string, unknown>)['linux-x64'] = ref('d');
  assert.notEqual(fleetCoreId(m, 'linux-x64'), id);
});

test('desktop installer: needs the app to switch, stages next to the copies, asks through candidate.json', async (t) => {
  const dataDir = tmp(t);
  const d = new DesktopInstaller(dataDir);
  assert.match(d.unsupported()!, /update the app/);
  writeFileSync(join(dataDir, 'desktop-build.json'), JSON.stringify({ shellVersion: '0.2.0', coreSwitch: 1, appPid: process.pid, coreId: '1111222233334444' }));
  assert.equal(d.unsupported(), undefined);
  assert.equal(d.restartBlocked(), undefined, 'the app is running');
  const l = layers(dataDir);
  const id = INPUT.coreId;
  await d.stage(id, (dir) => assembleCore(dir, { ...l, ...INPUT }));
  assert.ok(d.isStaged(id));
  assert.ok(existsSync(join(dataDir, 'core', id, 'core', 'apps', 'cli', 'src', 'main.ts')));
  assert.equal(d.switchTo(id, 'test'), CORE_SWITCH_EXIT_CODE);
  assert.equal(readCandidate(join(dataDir, 'core'))?.core, id);
  // Going back: the core gives itself up, so the app falls back on its next start.
  assert.equal(d.rollback(id), CORE_SWITCH_EXIT_CODE);
  assert.ok(!existsSync(join(dataDir, 'core', id, COMPLETE_FILE)));
  writeFileSync(join(dataDir, 'desktop-build.json'), JSON.stringify({ shellVersion: '0.2.0', coreSwitch: 1, appPid: 999_999_99 }));
  assert.match(d.restartBlocked()!, /isn't running/);
});

test('container installer: the supervisor contract; refused without the supervisor', async (t) => {
  const root = tmp(t);
  assert.ok('unsupported' in installerFor({ install: 'container', dataDir: root, coreRoot: root, env: {} }));
  const c = installerFor({ install: 'container', dataDir: root, coreRoot: root, env: { BIZZI_SUPERVISED: '1', BIZZI_CORE_ROOT: root, BIZZI_CORE_ID: 'image' } });
  assert.ok(c instanceof ContainerInstaller);
  assert.equal(c.runningCoreId(), undefined);
  const l = layers(root);
  await c.stage(INPUT.coreId, (dir) => assembleCore(dir, { ...l, ...INPUT }));
  assert.equal(c.switchTo(INPUT.coreId), CORE_SWITCH_EXIT_CODE);
  assert.ok(existsSync(join(root, CANDIDATE_FILE)));
  writeFileSync(join(root, 'state.json'), JSON.stringify({ current: null, previous: null, lastFailure: { core: INPUT.coreId, at: 'x', reason: 'not healthy within 60 s', exitCode: null, signal: null, output: 'boom' } }));
  assert.deepEqual(c.failure(INPUT.coreId), { reason: 'not healthy within 60 s', output: 'boom' });
});

test('host installer: stages under core/<id>, swaps current/previous with a trial, goes back, refreshes the wrapper', async (t) => {
  const home = tmp(t);
  const nodeHome = join(home, '.local/share/bizzi-node');
  const v1 = join(nodeHome, 'versions/0.2.0');
  mkdirSync(join(v1, 'core'), { recursive: true });
  symlinkSync(v1, join(nodeHome, 'current'));
  const wrapper = join(home, '.local/bin/bizzi-node');
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(wrapper, `#!/bin/sh\n${HOST_WRAPPER_MARKER}\nexec old\n`, { mode: 0o755 });
  const env = { HOME: home, INVOCATION_ID: 'x' };
  const h = new HostInstaller({ coreRoot: join(v1, 'core'), env, journal: () => 'journal tail' });
  assert.equal(h.unsupported(), undefined);
  assert.match(new HostInstaller({ coreRoot: join(v1, 'core'), env: { HOME: home } }).unsupported()!, /systemd/);
  assert.match(new HostInstaller({ coreRoot: home, env }).unsupported()!, /doesn't run from the host install/);

  const l = layers(home);
  await h.stage(INPUT.coreId, (dir) => assembleCore(dir, { ...l, ...INPUT }));
  assert.equal(h.switchTo(INPUT.coreId), CORE_SWITCH_EXIT_CODE);
  assert.equal(readlinkSync(join(nodeHome, 'current')), join(nodeHome, 'core', INPUT.coreId));
  assert.equal(readlinkSync(join(nodeHome, 'previous')), v1);
  assert.equal(readFileSync(join(nodeHome, 'trial'), 'utf8').trim(), '0');
  assert.equal(readFileSync(wrapper, 'utf8'), HOST_WRAPPER, 'an install.sh wrapper is brought up to date');

  // The wrapper falls back after two starts that didn't confirm the trial.
  // Each start runs the staged (fake) node, which never confirms the trial; the third start goes back.
  const run = () => execFileSync('sh', [wrapper, 'serve'], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(run().trim(), 'node');
  run();
  assert.equal(readFileSync(join(nodeHome, 'trial'), 'utf8').trim(), '2');
  assert.throws(run, /went back to/, 'the old version dir here has no node to exec');
  assert.ok(!existsSync(join(nodeHome, 'trial')));
  assert.equal(readlinkSync(join(nodeHome, 'current')), v1, 'went back');

  // The core going back itself, then confirming another switch.
  h.switchTo(INPUT.coreId);
  assert.equal(h.rollback(INPUT.coreId), CORE_SWITCH_EXIT_CODE);
  assert.equal(readlinkSync(join(nodeHome, 'current')), v1);
  assert.ok(!existsSync(join(nodeHome, 'trial')));
  mkdirSync(join(nodeHome, 'core', 'ffffffffffffffff'));
  h.switchTo(INPUT.coreId);
  h.confirm(INPUT.coreId);
  assert.ok(!existsSync(join(nodeHome, 'trial')));
  assert.ok(existsSync(join(nodeHome, 'core', INPUT.coreId)) && !existsSync(join(nodeHome, 'core', 'ffffffffffffffff')), 'old cores pruned');
  assert.deepEqual(h.failure(), { reason: "the updated core didn't start; bizzi-node went back to the previous one", output: 'journal tail' });
});

test('install.sh writes the same bizzi-node wrapper the update refreshes', () => {
  const sh = readFileSync(new URL('../../../scripts/install.sh', import.meta.url), 'utf8');
  const start = sh.indexOf(`cat > "\${LINUX_BIN}/bizzi-node.new" <<'EOF'\n`);
  assert.ok(start > 0);
  const body = sh.slice(sh.indexOf('\n', start) + 1, sh.indexOf('\nEOF\n', start) + 1);
  assert.equal(body, HOST_WRAPPER);
});
