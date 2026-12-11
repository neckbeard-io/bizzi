import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FleetBuildInfo, FleetSigningKey, RolloutInfo, UpdateManifest } from '@bizzi/protocol';
import { nodeDistFile, verifyManifest } from '../src/index.ts';
import { FakeNode, fleetEnv, layer, makeBuild, sha, waitFor, type Layer } from './fleet-helpers.ts';

/** A fake api.github.com + release downloads + nodejs.org. */
class FakeWeb {
  readonly files = new Map<string, Buffer>();
  releases: unknown[] = [];
  readonly hits: string[] = [];

  fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    this.hits.push(url);
    if (url.startsWith('https://api.github.test/repos/neckbeard-io/bizzi/releases')) {
      return new Response(JSON.stringify(this.releases), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const f = this.files.get(url);
    if (!f) return new Response('not found', { status: 404 });
    return new Response(new Uint8Array(f), { status: 200, headers: { 'content-length': String(f.length) } });
  }) as typeof fetch;

  /** A release whose assets are `files` (name → bytes), with SHA256SUMS.txt over them unless `sums` overrides. */
  release(tag: string, prerelease: boolean, files: Map<string, Buffer>, sums?: string): void {
    const lines = sums ?? [...files].map(([n, b]) => `${sha(b)}  ${n}`).join('\n') + '\n';
    const all = new Map([...files, ['SHA256SUMS.txt', Buffer.from(lines)]]);
    for (const [name, data] of all) this.files.set(`https://dl.test/${tag}/${name}`, data);
    this.releases.push({
      tag_name: tag,
      draft: false,
      prerelease,
      assets: [...all].map(([name, data]) => ({ name, size: data.length, browser_download_url: `https://dl.test/${tag}/${name}` })),
    });
  }
}

function releaseFiles(m: UpdateManifest, layers: Layer[]): Map<string, Buffer> {
  const files = new Map<string, Buffer>([['fleet-manifest.json', Buffer.from(JSON.stringify(m))]]);
  // ui, src, deps are fleet-<hex> assets; the Node archive is not (it comes from nodejs.org).
  for (const l of layers.slice(0, 3)) files.set(`fleet-${l.hex}`, l.data);
  files.set('bizzi-0.3.0-dev.5-linux-x64.AppImage', Buffer.from('app'));
  return files;
}

test('fleet mirror: verifies a release against SHA256SUMS.txt and nodejs.org, signs it, and rolls it out on its track', async (t) => {
  const web = new FakeWeb();
  const env = await fleetEnv({}, { github: { apiUrl: 'https://api.github.test', fetch: web.fetch }, nodeDistBase: 'https://node.test/dist' });
  t.after(env.cleanup);
  const devNode = await FakeNode.pair(env.hub, env.owner, 'server', {
    build: { version: '0.3.0-dev.4', platform: 'linux-x64' },
    update: { track: 'dev', mode: 'now' },
  });
  await devNode.connect();

  // The dev pre-release: linux-x64, plus a macOS shell nobody in the fleet runs (not mirrored).
  const b = makeBuild('0.3.0-dev.5', { source: 'ci', platform: 'linux-x64' });
  const shell = layer(Buffer.from('mac app'));
  b.manifest.layers.shell = { 'darwin-arm64': { hash: shell.hash, size: shell.size, file: 'bizzi-0.3.0-dev.5-macos-arm64.zip' } };
  const files = releaseFiles(b.manifest, b.layers);
  files.set('bizzi-0.3.0-dev.5-macos-arm64.zip', shell.data);
  web.release('v0.3.0-dev.5', true, files);
  const nodeFile = nodeDistFile('26.0.0', 'linux-x64');
  web.files.set(`https://node.test/dist/v26.0.0/${nodeFile}`, b.node.data);
  web.files.set('https://node.test/dist/v26.0.0/SHASUMS256.txt', Buffer.from(`${'0'.repeat(64)}  other.tar.gz\n${b.node.hex}  ${nodeFile}\n`));

  // A stable release whose layer doesn't match its sums: refused, nothing stored.
  const s = makeBuild('0.3.0', { source: 'ci', platform: 'linux-x64', node: b.node });
  const sFiles = releaseFiles(s.manifest, s.layers);
  const tampered = [...sFiles].map(([n, d]) => `${n.startsWith('fleet-') && n !== 'fleet-manifest.json' ? '1'.repeat(64) : sha(d)}  ${n}`).join('\n');
  web.release('v0.3.0', false, sFiles, tampered);

  const mirrored = await env.hub.fleet!.mirrorOnce();
  assert.deepEqual(mirrored, ['0.3.0-dev.5']);
  const list = await env.owner.call<{ builds: FleetBuildInfo[]; targets: Record<string, string>; hubKey: FleetSigningKey; rollouts: RolloutInfo[] }>('updates.list');
  assert.deepEqual(list.builds.map((x) => x.version), ['0.3.0-dev.5']);
  assert.equal(list.targets.dev, '0.3.0-dev.5');
  assert.equal(list.targets.stable, undefined);
  const stored = list.builds[0]!.manifest;
  assert.equal(stored.signature?.keyId, list.hubKey.keyId);
  assert.ok(verifyManifest(stored, list.hubKey.publicKey), 'signed with the hub key the list exposes');
  assert.equal(stored.provenance.release, 'v0.3.0-dev.5');
  const fleet = env.hub.fleet!;
  for (const l of b.layers) assert.ok(fleet.blobs.has(l.hex), `${l.hex.slice(0, 8)} mirrored`);
  assert.equal(fleet.blobs.has(shell.hex), false, 'shells only for platforms whose apps are in the fleet');
  assert.ok(web.hits.includes(`https://node.test/dist/v26.0.0/${nodeFile}`), 'Node came from nodejs.org');

  // The machine on dev gets it, signed by the hub.
  await waitFor(() => devNode.applied.length === 1, 3000, 'apply');
  const { signer } = devNode.applied[0]!.params as { signer: FleetSigningKey };
  assert.deepEqual(signer, list.hubKey);
  assert.ok(verifyManifest(devNode.applied[0]!.manifest, signer.publicKey));

  // A second poll does nothing new; the tampered release is tried again (and refused again).
  assert.deepEqual(await fleet.mirrorOnce(), []);
  assert.equal(fleet.list().builds.length, 1);
});

test('fleet mirror: a Node archive that does not match nodejs.org is refused', async (t) => {
  const web = new FakeWeb();
  const env = await fleetEnv({}, { github: { apiUrl: 'https://api.github.test', fetch: web.fetch }, nodeDistBase: 'https://node.test/dist' });
  t.after(env.cleanup);
  const n = await FakeNode.pair(env.hub, env.owner, 'server', { build: { version: '0.3.0-dev.4', platform: 'linux-x64' }, update: { track: 'dev', mode: 'now' } });
  await n.connect();
  const b = makeBuild('0.3.0-dev.6', { source: 'ci', platform: 'linux-x64' });
  web.release('v0.3.0-dev.6', true, releaseFiles(b.manifest, b.layers));
  const nodeFile = nodeDistFile('26.0.0', 'linux-x64');
  web.files.set(`https://node.test/dist/v26.0.0/${nodeFile}`, b.node.data);
  web.files.set('https://node.test/dist/v26.0.0/SHASUMS256.txt', Buffer.from(`${'2'.repeat(64)}  ${nodeFile}\n`));
  assert.deepEqual(await env.hub.fleet!.mirrorOnce(), []);
  assert.equal(env.hub.fleet!.list().builds.length, 0);
  assert.equal(env.hub.fleet!.blobs.has(b.node.hex), false);
});

test('fleet mirror: a CI dev build reaches Fast machines only when it is not older than their fast build', async (t) => {
  const web = new FakeWeb();
  let newer = false;
  const compared: [string, string][] = [];
  const env = await fleetEnv(
    {},
    {
      github: { apiUrl: 'https://api.github.test', fetch: web.fetch },
      nodeDistBase: 'https://node.test/dist',
      commitAtOrAfter: async (base: string, head: string) => {
        compared.push([base, head]);
        return newer;
      },
    },
  );
  t.after(env.cleanup);
  const fast = await FakeNode.pair(env.hub, env.owner, 'fast', { build: { version: '0.3.0-fast.aaaaaaa', platform: 'linux-x64' }, update: { track: 'dev', mode: 'now' } });
  const asks = await FakeNode.pair(env.hub, env.owner, 'asks', { build: { version: '0.3.0-dev.4', platform: 'linux-x64' }, update: { track: 'dev', mode: 'ask' } });
  await fast.connect();
  await asks.connect();
  // dev-fast is on a fast build of commit aaaa…
  const store = env.hub.relay.store.fleet;
  const fb = makeBuild('0.3.0-fast.aaaaaaa', { source: 'fast', platform: 'linux-x64' });
  store.putBuild({ version: fb.manifest.version, commit: 'f'.repeat(40), source: 'fast', publishedAt: new Date().toISOString(), manifest: fb.manifest });
  store.setTarget('dev-fast', fb.manifest.version, new Date().toISOString());

  const nodeFile = nodeDistFile('26.0.0', 'linux-x64');
  const release = (v: string) => {
    const b = makeBuild(v, { source: 'ci', platform: 'linux-x64' });
    web.release(`v${v}`, true, releaseFiles(b.manifest, b.layers));
    web.files.set(`https://node.test/dist/v26.0.0/${nodeFile}`, b.node.data);
    web.files.set('https://node.test/dist/v26.0.0/SHASUMS256.txt', Buffer.from(`${b.node.hex}  ${nodeFile}\n`));
    return b;
  };

  // An older CI build (the fast build is ahead of it): Fast machines stay put; the asking one waits for approval.
  const older = release('0.3.0-dev.5');
  web.releases.reverse();
  assert.deepEqual(await env.hub.fleet!.mirrorOnce(), ['0.3.0-dev.5']);
  assert.deepEqual(compared, [['f'.repeat(40), older.manifest.commit]]);
  let list = env.hub.fleet!.list();
  assert.equal(list.targets['dev-fast'], '0.3.0-fast.aaaaaaa');
  const r1 = list.rollouts.find((r) => r.version === '0.3.0-dev.5')!;
  assert.deepEqual(r1.machines.map((m) => m.machineId), [asks.id]);
  await waitFor(() => env.hub.fleet!.list().rollouts.find((r) => r.version === '0.3.0-dev.5')?.machines[0]?.stage === 'waiting', 3000, 'waiting for approval');

  // A newer one: everyone on dev gets it, and it becomes dev-fast's target.
  newer = true;
  release('0.3.0-dev.6');
  web.releases.reverse();
  assert.deepEqual(await env.hub.fleet!.mirrorOnce(), ['0.3.0-dev.6']);
  list = env.hub.fleet!.list();
  assert.equal(list.targets['dev-fast'], '0.3.0-dev.6');
  const r2 = list.rollouts.find((r) => r.version === '0.3.0-dev.6')!;
  assert.deepEqual(new Set(r2.machines.map((m) => m.machineId)), new Set([fast.id, asks.id]));
  await waitFor(() => fast.applied.length === 1, 3000, 'the Fast machine applies it without asking');
  assert.equal(asks.applied.length, 0, 'the asking machine still waits');
});

test('fleet mirror: a machine on a newer build is never moved back; one that gets there another way counts as done', async (t) => {
  const web = new FakeWeb();
  const env = await fleetEnv({}, { github: { apiUrl: 'https://api.github.test', fetch: web.fetch }, nodeDistBase: 'https://node.test/dist' });
  t.after(env.cleanup);
  const ahead = await FakeNode.pair(env.hub, env.owner, 'ahead', { build: { version: '0.3.1-dev.2', platform: 'linux-x64' }, update: { track: 'stable', mode: 'now' } });
  const behind = await FakeNode.pair(env.hub, env.owner, 'behind', { build: { version: '0.2.9', platform: 'linux-x64' }, update: { track: 'stable', mode: 'ask' } });
  await ahead.connect();
  await behind.connect();
  const nodeFile = nodeDistFile('26.0.0', 'linux-x64');
  const b = makeBuild('0.3.0', { source: 'ci', platform: 'linux-x64' });
  web.release('v0.3.0', false, releaseFiles(b.manifest, b.layers));
  web.files.set(`https://node.test/dist/v26.0.0/${nodeFile}`, b.node.data);
  web.files.set('https://node.test/dist/v26.0.0/SHASUMS256.txt', Buffer.from(`${b.node.hex}  ${nodeFile}\n`));
  assert.deepEqual(await env.hub.fleet!.mirrorOnce(), ['0.3.0']);
  const r = () => env.hub.fleet!.list().rollouts.find((x) => x.version === '0.3.0')!;
  const entry = (id: string) => r().machines.find((m) => m.machineId === id)!;
  assert.equal(entry(ahead.id).stage, 'skipped');
  assert.match(entry(ahead.id).message!, /newer build \(0\.3\.1-dev\.2\)/);
  await waitFor(() => entry(behind.id).stage === 'waiting', 3000, 'waiting for approval');
  // It relinks after a reconnect: still not sent.
  await ahead.disconnect();
  await ahead.connect();
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(ahead.applied.length, 0);
  // The asking machine updates its app by hand to the same version: its part is done.
  await behind.restartOn('0.3.0');
  await waitFor(() => entry(behind.id).stage === 'healthy', 3000, 'healthy without the rollout');
  await waitFor(() => r().state === 'done', 3000, 'done');
});
