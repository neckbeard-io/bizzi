import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blobHex, isBlobHash, nodeDistFile, nodeDistUrl, type UpdateManifest } from '@bizzi/protocol';
import { buildBundle, parsePlatforms, readLevels } from '../bundle.ts';
import { coreSourceFiles, toolchainGzip } from '../core-layout.ts';
import { FLEET_MANIFEST_ASSET, fleetBlobAsset, shellAssets, writeFleetAssets } from '../fleet-release.ts';
import { gzipHere, packLayer, packTar } from '../tar.ts';
import { makeFixture, NODE_VERSION } from './fleet-fixture.ts';

const sha = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const list = (blob: string) => execFileSync('tar', ['-tzf', blob], { encoding: 'utf8' }).trim().split('\n').sort();
const layerHashes = (m: UpdateManifest) => ({
  ui: m.layers.ui.hash,
  src: m.layers.core.src.hash,
  deps: m.layers.core.deps,
  node: m.layers.core.node.dists,
});

test('tar: round-trips through the system tar, with long paths, modes and symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bizzi-tar-'));
  try {
    const long = `${'segment-'.repeat(20)}/${'x'.repeat(120)}.txt`; // too long for ustar name + prefix → PAX
    const split = `${'a/'.repeat(60)}file.ts`; // fits with a prefix
    const tar = packTar([
      { path: 'run.sh', mode: 0o755, data: Buffer.from('#!/bin/sh\n') },
      { path: long, mode: 0o644, data: Buffer.from('long\n') },
      { path: split, mode: 0o600, data: Buffer.from('split\n') },
      { path: 'link', mode: 0o777, linkTarget: 'run.sh' },
    ]);
    writeFileSync(join(dir, 'a.tar'), tar);
    mkdirSync(join(dir, 'x'));
    execFileSync('tar', ['-xf', join(dir, 'a.tar'), '-C', join(dir, 'x')]);
    assert.equal(readFileSync(join(dir, 'x', long), 'utf8'), 'long\n');
    assert.equal(readFileSync(join(dir, 'x', split), 'utf8'), 'split\n');
    assert.equal(statSync(join(dir, 'x', 'run.sh')).mode & 0o777, 0o755);
    assert.equal(statSync(join(dir, 'x', split)).mode & 0o777, 0o644); // normalized
    assert.ok(lstatSync(join(dir, 'x', 'link')).isSymbolicLink());
    assert.equal(readlinkSync(join(dir, 'x', 'link')), 'run.sh');
    // Entry order doesn't matter; duplicates and escapes are refused.
    const a = packLayer([{ path: 'b', mode: 0o644, data: Buffer.from('b') }, { path: 'a', mode: 0o644, data: Buffer.from('a') }]);
    const b = packLayer([{ path: 'a', mode: 0o644, data: Buffer.from('a') }, { path: 'b', mode: 0o644, data: Buffer.from('b') }]);
    assert.equal(a.hash, b.hash);
    assert.equal(a.bytes.readUInt32LE(4), 0); // gzip mtime
    // The pinned toolchain's gzip runs in that node; with this one it matches in-process gzip.
    const small = packTar([{ path: 'a', mode: 0o644, data: Buffer.from('hello '.repeat(1000)) }]);
    assert.deepEqual(toolchainGzip({ version: process.versions.node, node: process.execPath, npmCli: '' })(small), gzipHere(small));
    assert.throws(() => packTar([{ path: '../x', mode: 0o644, data: Buffer.alloc(0) }]), /bad entry/);
    assert.throws(() => packTar([{ path: 'a', mode: 0o644 }, { path: 'a', mode: 0o644 }]), /duplicate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bundle: manifest shape, blobs named by hash, levels read from the repo', async () => {
  const fx = makeFixture();
  try {
    const b = await buildBundle(fx.opts({ platforms: ['linux-x64', 'darwin-arm64'], provenance: { source: 'fast', machineId: 'm_1', deviceId: 'd_1' } }));
    const m = JSON.parse(readFileSync(join(b.dir, 'manifest.json'), 'utf8')) as UpdateManifest;
    assert.deepEqual(m, b.manifest);
    assert.equal(b.dir, join(fx.root, 'out', '0.2.1-fast.abc1234'));
    assert.equal(m.format, 1);
    assert.equal(m.version, '0.2.1-fast.abc1234');
    assert.equal(m.commit, 'abc1234def5678abc1234def5678abc1234def56');
    assert.equal(m.provenance.source, 'fast');
    assert.equal(m.provenance.machineId, 'm_1');
    assert.equal(m.provenance.deviceId, 'd_1');
    assert.ok(!Number.isNaN(Date.parse(m.provenance.builtAt)));
    assert.equal(m.protocol, 'bizzi/1');
    assert.equal(m.shellApi, 3);
    assert.equal(m.image, 2);
    assert.equal(m.nativeApi, 4);
    assert.equal(m.signature, undefined);
    assert.equal(m.layers.shell, undefined);
    assert.equal(m.layers.core.lockHash, sha(readFileSync(join(fx.repo, 'package-lock.json'))));
    assert.equal(m.layers.core.node.version, NODE_VERSION);
    assert.deepEqual(Object.keys(m.layers.core.deps), ['darwin-arm64', 'linux-x64']);
    assert.deepEqual(Object.keys(m.layers.core.node.dists), ['darwin-arm64', 'linux-x64']);
    // Node layers are the official archives, byte for byte.
    const nodeArchive = readFileSync(join(fx.nodeMirror, nodeDistFile(NODE_VERSION, 'linux-x64')));
    assert.equal(m.layers.core.node.dists['linux-x64']!.hash, sha(nodeArchive));
    assert.equal(nodeDistUrl(NODE_VERSION, 'win32-x64'), 'https://nodejs.org/dist/v26.0.0/node-v26.0.0-win-x64.zip');
    // Every ref has its blob, named by its hash, with that size and content.
    const refs = [m.layers.ui, m.layers.core.src, ...Object.values(m.layers.core.deps), ...Object.values(m.layers.core.node.dists)];
    assert.equal(b.blobs.length, refs.length);
    for (const r of refs) {
      assert.ok(isBlobHash(r.hash), r.hash);
      const data = readFileSync(join(b.dir, 'blobs', blobHex(r.hash)));
      assert.equal(data.length, r.size);
      assert.equal(sha(data), r.hash);
    }

    // ui: the dist contents at the root.
    assert.deepEqual(list(join(b.dir, 'blobs', blobHex(m.layers.ui.hash))), ['assets/app.js', 'index.html']);
    // src: core sources only (no ui, tests, desktop, or node_modules), the CLI version left alone.
    const src = list(join(b.dir, 'blobs', blobHex(m.layers.core.src.hash)));
    assert.ok(src.includes('packages/core/src/index.ts'));
    assert.ok(src.includes('apps/cli/package.json'));
    assert.ok(src.includes('package-lock.json') && src.includes('LICENSE') && src.includes('tsconfig.base.json'));
    assert.ok(src.some((f) => f.endsWith('long-file-name.ts')));
    assert.ok(!src.some((f) => /packages\/ui|\/test\/|apps\/desktop|CHANGELOG|node_modules/.test(f)), src.join('\n'));
    // deps: node_modules only, pruned like stage.ts, the platform's own natives.
    const deps = list(join(b.dir, 'blobs', blobHex(m.layers.core.deps['linux-x64']!.hash)));
    assert.deepEqual(deps, [
      'node_modules/.package-lock.json',
      'node_modules/@lydell/node-pty-linux-x64/prebuilds/pty.node',
      'node_modules/shared/index.js',
      'packages/core/node_modules/nested/index.js',
    ]);
    assert.notEqual(m.layers.core.deps['linux-x64']!.hash, m.layers.core.deps['darwin-arm64']!.hash);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('bundle: the same tree gives the same hashes, whatever the mtimes, order or output dir', async () => {
  const fx = makeFixture();
  try {
    const a = await buildBundle(fx.opts({ outDir: join(fx.root, 'out-a'), cacheDir: join(fx.root, 'cache-a') }));
    const old = new Date('2001-02-03T04:05:06Z');
    for (const f of ['packages/core/src/index.ts', 'packages/ui/dist/index.html', 'apps/cli/package.json']) utimesSync(join(fx.repo, f), old, old);
    const b = await buildBundle(fx.opts({ outDir: join(fx.root, 'out-b'), cacheDir: join(fx.root, 'cache-b'), platforms: [...Object.keys(a.manifest.layers.core.deps)].reverse() as never }));
    assert.deepEqual(layerHashes(a.manifest), layerHashes(b.manifest));
    assert.equal(Object.keys(a.manifest.layers.core.deps).length, 6);
    // A version-only change keeps every layer.
    const c = await buildBundle(fx.opts({ version: '0.2.1-fast.fff0000', outDir: join(fx.root, 'out-c') }));
    assert.deepEqual(layerHashes(c.manifest), layerHashes(a.manifest));
    // A source change moves src and nothing else.
    writeFileSync(join(fx.repo, 'packages/core/src/index.ts'), 'export const x = 2;\n');
    const d = await buildBundle(fx.opts({ outDir: join(fx.root, 'out-d') }));
    assert.notEqual(d.manifest.layers.core.src.hash, a.manifest.layers.core.src.hash);
    assert.equal(d.manifest.layers.ui.hash, a.manifest.layers.ui.hash);
    assert.deepEqual(d.manifest.layers.core.deps, a.manifest.layers.core.deps);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('bundle: platform selection, node opt-out, and a checksum mismatch fails', async () => {
  const fx = makeFixture();
  try {
    const one = await buildBundle(fx.opts({ platforms: ['win32-x64'], node: false }));
    assert.deepEqual(Object.keys(one.manifest.layers.core.deps), ['win32-x64']);
    assert.deepEqual(one.manifest.layers.core.node.dists, {});
    // 'refs': the archives' hashes and sizes, without blobs or downloads.
    const full = await buildBundle(fx.opts({ platforms: ['linux-x64'], outDir: join(fx.root, 'out-full') }));
    const refs = await buildBundle(fx.opts({ platforms: ['linux-x64'], node: 'refs', cacheDir: join(fx.root, 'cache-refs'), outDir: join(fx.root, 'out-refs') }));
    assert.deepEqual(refs.manifest.layers.core.node.dists, full.manifest.layers.core.node.dists);
    assert.deepEqual(refs.blobs.map((x) => x.layer).sort(), ['deps', 'src', 'ui']);
    assert.ok(!existsSync(join(fx.root, 'cache-refs', 'node', 'v26.0.0', nodeDistFile(NODE_VERSION, 'linux-x64'))));
    await assert.rejects(buildBundle(fx.opts({ platforms: ['plan9-x64' as never] })), /unknown platform plan9-x64/);
    await assert.rejects(buildBundle(fx.opts({ version: 'latest' })), /not a version/);
    assert.equal(parsePlatforms(undefined), undefined);
    assert.equal(parsePlatforms('all'), undefined);
    assert.deepEqual(parsePlatforms('linux-x64, darwin-arm64'), ['linux-x64', 'darwin-arm64']);
    assert.throws(() => parsePlatforms('linux-x64,amiga'), /unknown platform amiga/);
    // A tampered archive in the mirror is refused (and nothing gets cached).
    writeFileSync(join(fx.nodeMirror, nodeDistFile(NODE_VERSION, 'linux-arm64')), 'tampered');
    await assert.rejects(buildBundle(fx.opts({ platforms: ['linux-arm64'], cacheDir: join(fx.root, 'cache-2') })), /checksum mismatch/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('bundle: tracked sources only in a git checkout; readLevels defaults to 0', async () => {
  const fx = makeFixture({ git: true });
  try {
    writeFileSync(join(fx.repo, 'packages/core/src/untracked.ts'), 'stray\n');
    assert.ok(coreSourceFiles(fx.repo).includes('packages/core/src/untracked.ts'));
    assert.ok(!coreSourceFiles(fx.repo, { tracked: true }).includes('packages/core/src/untracked.ts'));
    const b = await buildBundle(fx.opts({ platforms: ['linux-x64'], node: false }));
    assert.ok(!list(join(b.dir, 'blobs', blobHex(b.manifest.layers.core.src.hash))).includes('packages/core/src/untracked.ts'));
    assert.deepEqual(readLevels(fx.root), { shellApi: 0, image: 0, nativeApi: 0 });
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('fleet-release: shell entries for every app build, layers as fleet-<hex> assets, no Node archives', async () => {
  const fx = makeFixture();
  try {
    const version = '0.2.1-dev.7';
    const b = await buildBundle(fx.opts({ version, platforms: ['darwin-arm64', 'linux-x64'] }));
    const dist = join(fx.root, 'dist');
    mkdirSync(dist);
    const shells = shellAssets(version);
    assert.equal(shells['darwin-arm64'], 'bizzi-0.2.1-dev.7-macos-arm64.zip');
    assert.equal(shells['linux-x64'], 'bizzi-0.2.1-dev.7-linux-x86_64.AppImage');
    assert.equal(shells['win32-x64'], 'bizzi-0.2.1-dev.7-windows-x64-setup.exe');
    assert.equal(shells.android, 'bizzi-0.2.1-dev.7-android-universal.apk');
    const files = Object.values(shells).filter(Boolean);
    for (const f of files.slice(1)) writeFileSync(join(dist, f), `app ${f}`);
    assert.throws(() => writeFleetAssets({ bundleDir: b.dir, dist, version }), /missing app builds/);
    writeFileSync(join(dist, files[0]!), `app ${files[0]}`);
    assert.throws(() => writeFleetAssets({ bundleDir: b.dir, dist, version: '9.9.9' }), /bundle is 0.2.1-dev.7/);

    const m = writeFleetAssets({ bundleDir: b.dir, dist, version });
    assert.deepEqual(JSON.parse(readFileSync(join(dist, FLEET_MANIFEST_ASSET), 'utf8')), m);
    assert.deepEqual(Object.keys(m.layers.shell!).sort(), ['android', 'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']);
    assert.deepEqual(m.layers.shell!['android'], { hash: sha(Buffer.from(`app ${shells.android}`)), size: `app ${shells.android}`.length, file: shells.android });
    for (const r of [m.layers.ui, m.layers.core.src, ...Object.values(m.layers.core.deps)]) assert.ok(existsSync(join(dist, fleetBlobAsset(r.hash))));
    for (const r of Object.values(m.layers.core.node.dists)) assert.ok(!existsSync(join(dist, fleetBlobAsset(r.hash))));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
