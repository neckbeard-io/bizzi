// The node side of fleet updates (update-client.ts) against a real hub and real nodes, with the cores it
// switches to staged in temp dirs (desktop, host, container installers).

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ContainerInstaller,
  DesktopInstaller,
  DesktopUiLayers,
  HostInstaller,
  createNode,
  machineBuild,
  readDesktopBuild,
  type BizziNode,
  type CoreInstaller,
} from '@bizzi/core';
import { FakeAdapter } from '@bizzi/core/testing';
import { BizziError, GLOBAL_CHANNEL, type MachineBuild, type MachineUpdateState, type RolloutInfo, type UpdateManifest } from '@bizzi/protocol';
import { UiLayerStore } from '../../../apps/desktop/src/ui-layer/store.ts';
import { packLayer, type TarEntry } from '../../../scripts/release/tar.ts';
import { connectToHub, generateKeyPair, pairWithHub, signManifest, UpdateClient, type HubCredential, type HubLink } from '../src/index.ts';
import { COMMIT, fleetEnv, publishAll, type FleetEnv, type Layer, type TestBuild } from './fleet-helpers.ts';
import { tempDir, waitFor } from './helpers.ts';

const PLATFORM = 'darwin-arm64' as const;
const OLD = '0.2.0';
const APP_CORE = '1111222233334444';

const f = (path: string, data: string, mode = 0o644): TarEntry => ({ path, mode, data: Buffer.from(data) });
function layer(entries: TarEntry[]): Layer {
  const { bytes, hash } = packLayer(entries);
  return { hash, hex: hash.slice(7), size: bytes.length, data: bytes };
}

/** A build with real layers: a core that only has to exist (nothing runs it here), Node, a ui. */
function realBuild(version: string, o: { shellApi?: number; image?: number; ui?: string } = {}): TestBuild {
  const src = layer([
    f('package.json', '{"name":"bizzi","private":true}'),
    f('apps/cli/package.json', JSON.stringify({ name: '@bizzi/cli', version: '0.0.0', type: 'module' })),
    f('apps/cli/src/main.ts', 'export {};\n'),
    f('packages/core/package.json', JSON.stringify({ name: '@bizzi/core', type: 'module' })),
    f('packages/core/src/index.ts', 'export {};\n'),
  ]);
  const deps = layer([f('node_modules/shared/index.js', 'module.exports = 1;\n')]);
  const node = layer([f(`node-v26.0.0-${PLATFORM}/bin/node`, '#!/bin/sh\n', 0o755)]);
  const ui = layer([f('index.html', o.ui ?? '<!doctype html>')]);
  const manifest: UpdateManifest = {
    format: 1,
    version,
    commit: COMMIT,
    provenance: { source: 'fast', builtAt: new Date().toISOString() },
    protocol: '1.0',
    shellApi: o.shellApi ?? 1,
    image: o.image ?? 1,
    layers: {
      ui: { hash: ui.hash, size: ui.size },
      core: {
        src: { hash: src.hash, size: src.size },
        deps: { [PLATFORM]: { hash: deps.hash, size: deps.size } },
        lockHash: 'sha256:' + '0'.repeat(64),
        node: { version: '26.0.0', dists: { [PLATFORM]: { hash: node.hash, size: node.size } } },
      },
    },
  };
  return { manifest, layers: [ui, src, deps, node], node };
}

function desktopDir(dir: string, o: { shellApi?: number; coreSwitch?: number } = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'desktop-build.json'),
    JSON.stringify({ version: OLD, source: 'ci', shellVersion: OLD, shellApi: o.shellApi ?? 1, coreId: APP_CORE, appPid: process.pid, ...(o.coreSwitch === 0 ? {} : { coreSwitch: 1 }) }),
  );
}

interface Core {
  node: BizziNode;
  client: UpdateClient;
  link?: HubLink;
  restarts: number[];
  stop(): Promise<void>;
}

interface CoreOptions {
  dir: string;
  build: MachineBuild;
  installer: CoreInstaller | { unsupported: string };
  env?: FleetEnv;
  cred?: HubCredential;
  /** Don't link (a new core that never reaches the hub). */
  noLink?: boolean;
  healthTimeoutMs?: number;
  fetch?: typeof fetch;
  requestImageUpdate?: (m: UpdateManifest) => Promise<string | undefined>;
  /** Desktop: stage and switch the ui in the app's layout. */
  uiLayer?: boolean;
}

async function startCore(o: CoreOptions): Promise<Core> {
  const node = await createNode({ dataDir: o.dir, adapters: [new FakeAdapter()], version: o.build.version, machineName: 'mac', build: o.build, interruptGraceMs: 100 });
  await node.call('machine.set', { machineId: node.machine.id, update: { track: 'dev-fast', mode: 'now' } });
  const restarts: number[] = [];
  let link: HubLink | undefined;
  const client = new UpdateClient({
    node,
    dataDir: o.dir,
    installer: o.installer,
    hub: () => (o.fetch ? { base: 'http://hub.test', token: async () => 't' } : link && o.env ? { base: o.env.hub.url, token: () => link!.token() } : undefined),
    waitLinked: (ms) => (link ? link.waitConnected(ms) : new Promise((_, reject) => setTimeout(() => reject(new Error('no hub link')), ms))),
    restart: (code) => {
      restarts.push(code);
    },
    idleWaitMs: 500,
    drainMs: 500,
    healthTimeoutMs: o.healthTimeoutMs ?? 5000,
    uptimeMs: () => 0,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.requestImageUpdate ? { requestImageUpdate: o.requestImageUpdate } : {}),
    ...(o.uiLayer ? { uiLayer: new DesktopUiLayers(o.dir, { pollMs: 20 }), uiActivateMs: 300 } : {}),
  });
  if (o.env && o.cred && !o.noLink) link = connectToHub(node, { url: o.env.hub.nodeUrl, credentials: o.cred, minBackoffMs: 20, maxBackoffMs: 200, updates: client });
  const core: Core = {
    node,
    client,
    restarts,
    stop: async () => {
      client.close();
      await link?.close();
      await node.close();
    },
  };
  if (link) core.link = link;
  return core;
}

function stages(node: BizziNode, version: string): string[] {
  return node.bus
    .replay(GLOBAL_CHANNEL, 0)
    .filter((e) => e.type === 'update.progress')
    .map((e) => (e.data as { state: MachineUpdateState }).state)
    .filter((s) => s.version === version)
    .map((s) => s.stage)
    .filter((s, i, a) => i === 0 || a[i - 1] !== s);
}

function rolloutOf(env: FleetEnv, id: string): RolloutInfo {
  return env.hub.fleet!.list().rollouts.find((r) => r.id === id)!;
}

async function pair(env: FleetEnv, dir: string): Promise<{ cred: HubCredential; machineId: string }> {
  // The machine id is the node's own; create the node once to learn it.
  const probe = await createNode({ dataDir: dir, adapters: [], version: OLD });
  const machineId = probe.machine.id;
  await probe.close();
  const { code } = await env.owner.call<{ code: string }>('pairing.create', { kind: 'node', name: 'mac' });
  const { credential } = await pairWithHub({ hubUrl: env.hub.url, code, kind: 'node', name: 'mac', machineId });
  return { cred: credential, machineId };
}

/** The core a staged dir reports, as `bizzi serve` builds it there under the desktop app. */
function stagedBuild(dir: string, coreId: string): MachineBuild {
  const desktop = readDesktopBuild(join(dir, 'desktop-build.json'));
  return machineBuild({ version: '0.0.0', coreRoot: join(dir, 'core', coreId, 'core'), platform: 'darwin', arch: 'arm64', ...(desktop ? { desktop } : {}) });
}

test('desktop, through a real rollout: download, stage, drain, restart onto the new core, healthy', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const dir = tempDir('bizzi-upd-desktop-');
  t.after(dir.cleanup);
  desktopDir(dir.path);
  const { cred, machineId } = await pair(env, dir.path);
  const build = realBuild('0.3.0-fast.1234567');
  await publishAll(env, build);
  const v = build.manifest.version;

  // The app's side of the ui layers: it takes ui/request.json, as UiLayerHost does.
  const uiStore = new UiLayerStore({ dataDir: dir.path, shellApi: 1, appVersion: OLD });
  const uiApp = setInterval(() => {
    const req = uiStore.takeRequest();
    if (req?.action === 'activate') uiStore.activate(req.id);
  }, 20);
  t.after(() => clearInterval(uiApp));
  const uiId = build.manifest.layers.ui.hash.slice(7);

  let core = await startCore({ dir: dir.path, env, cred, build: { version: OLD, platform: PLATFORM, shellApi: 1 }, installer: new DesktopInstaller(dir.path), uiLayer: true });
  t.after(() => core.stop());
  await core.link!.waitConnected(5000);
  await waitFor(() => env.hub.relay.machineView(machineId)?.update?.mode === 'now', 3000, 'mode');
  // On a fleet hub the core tells the app's own updater to follow it, and keeps that current.
  const policyFile = join(dir.path, 'updates', 'policy.json');
  await waitFor(() => existsSync(policyFile) && JSON.parse(readFileSync(policyFile, 'utf8')).mode === 'now', 3000, 'policy');
  assert.equal(JSON.parse(readFileSync(policyFile, 'utf8')).coreVersion, OLD);
  await core.node.call('machine.set', { machineId, update: { mode: 'ask' } });
  await waitFor(() => JSON.parse(readFileSync(policyFile, 'utf8')).mode === 'ask', 3000, 'policy follows the prefs');
  await waitFor(() => env.hub.relay.machineView(machineId)?.update?.mode === 'ask', 3000, 'the hub saw ask');
  await core.node.call('machine.set', { machineId, update: { mode: 'now' } });
  await waitFor(() => env.hub.relay.machineView(machineId)?.update?.mode === 'now', 3000, 'mode again');
  const { rollout } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: v, canary: machineId });

  await waitFor(() => core.restarts.length === 1, 5000, 'restart');
  assert.deepEqual(core.restarts, [75]);
  assert.deepEqual(stages(core.node, v), ['queued', 'downloading', 'staged', 'draining', 'restarting']);
  const coreId = JSON.parse(readFileSync(join(dir.path, 'core', 'candidate.json'), 'utf8')).core as string;
  assert.ok(existsSync(join(dir.path, 'core', coreId, '.complete')), 'staged next to the app copies');
  assert.ok(existsSync(join(dir.path, 'core', coreId, 'node', 'bin', 'node')));
  assert.deepEqual(uiStore.staged(uiId), { id: uiId, shellApi: 1 }, 'the ui is staged with the core');
  assert.equal(uiStore.readState().current, null, 'and the window keeps its ui until the new core is in');
  await waitFor(() => rolloutOf(env, rollout.id).machines[0]?.stage === 'restarting', 3000, 'hub sees restarting');

  // The app restarts the core onto the candidate: a new process on the same data dir, reporting the new build.
  await core.stop();
  const after = stagedBuild(dir.path, coreId);
  assert.equal(after.version, v);
  assert.equal(after.coreId, coreId);
  core = await startCore({ dir: dir.path, env, cred, build: after, installer: new DesktopInstaller(dir.path, join(dir.path, 'core', coreId, 'core')), uiLayer: true });
  assert.equal(core.client.status().state?.stage, 'restarting', 'update.status survives the restart');
  await core.client.start();
  assert.equal(core.client.status().state?.stage, 'healthy');
  assert.equal(core.client.status().state?.message, undefined);
  assert.equal(uiStore.readState().current?.id, uiId, 'the app serves the new ui');
  await waitFor(() => rolloutOf(env, rollout.id).state === 'done', 5000, 'rollout done');
  assert.equal(rolloutOf(env, rollout.id).machines[0]?.stage, 'healthy');
  assert.equal(env.hub.relay.machineView(machineId)?.build?.version, v);

  // Same build again: nothing to do.
  const again = await core.client.apply({ manifest: build.manifest, signer: { keyId: env.ownerCred.deviceId, publicKey: env.ownerCred.publicKey } });
  assert.equal(again.state.stage, 'healthy');
  assert.equal(again.state.message, 'already runs it');

  // The CI release of the same commit: the same core, so no restart; the running core takes the release's name.
  const owner = generateKeyPair();
  const ci = signManifest({ ...build.manifest, version: '0.3.0-dev.9', provenance: { ...build.manifest.provenance, source: 'ci' } }, 'd_owner', owner.privateKey);
  const renamed = await core.client.apply({ manifest: ci, signer: { keyId: 'd_owner', publicKey: owner.publicKey } });
  assert.equal(renamed.state.stage, 'healthy');
  assert.equal(renamed.state.message, 'already runs this core');
  assert.equal(core.node.machine.build?.version, '0.3.0-dev.9');
  assert.equal(core.node.machine.build?.source, 'ci');
  assert.equal(stagedBuild(dir.path, coreId).version, '0.3.0-dev.9', 'and keeps it after a restart');
  assert.equal(core.restarts.length, 0);

  // A release that only changes the ui: the window gets it, still without a restart.
  const signer = { keyId: 'd_owner', publicKey: owner.publicKey };
  const uiOnly = realBuild('0.3.0-dev.10', { ui: '<!doctype html><title>new</title>' });
  const newUi = uiOnly.manifest.layers.ui;
  const newUiId = newUi.hash.slice(7);
  assert.notEqual(newUiId, uiId);
  const uiLayer = uiOnly.layers[0]!;
  await env.hub.fleet!.blobs.put(uiLayer.hex, [uiLayer.data], uiLayer.size);
  const next = signManifest({ ...ci, version: '0.3.0-dev.10', layers: { ...ci.layers, ui: newUi } }, 'd_owner', owner.privateKey);
  await core.client.apply({ manifest: next, signer });
  await waitFor(() => core.client.status().state?.stage === 'healthy', 5000, 'ui-only update');
  assert.equal(core.client.status().state?.version, '0.3.0-dev.10');
  assert.equal(core.client.status().state?.message, undefined);
  assert.equal(uiStore.readState().current?.id, newUiId, 'the app serves the new ui');
  assert.equal(core.node.machine.build?.version, '0.3.0-dev.10');
  assert.equal(core.restarts.length, 0);
});

test('a new core that never links goes back, and the hub hears rolled-back from the old one', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const dir = tempDir('bizzi-upd-rollback-');
  t.after(dir.cleanup);
  desktopDir(dir.path);
  const { cred, machineId } = await pair(env, dir.path);
  const build = realBuild('0.3.0-fast.7654321');
  await publishAll(env, build);
  const v = build.manifest.version;

  let core = await startCore({ dir: dir.path, env, cred, build: { version: OLD, platform: PLATFORM, shellApi: 1 }, installer: new DesktopInstaller(dir.path) });
  t.after(() => core.stop());
  await core.link!.waitConnected(5000);
  await waitFor(() => env.hub.relay.machineView(machineId)?.update?.mode === 'now', 3000, 'mode');
  const { rollout } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: v, canary: machineId });
  await waitFor(() => core.restarts.length === 1, 5000, 'restart');
  const coreId = JSON.parse(readFileSync(join(dir.path, 'core', 'candidate.json'), 'utf8')).core as string;
  await core.stop();

  // The new core comes up but can't reach the hub.
  core = await startCore({ dir: dir.path, env, cred, noLink: true, healthTimeoutMs: 200, build: stagedBuild(dir.path, coreId), installer: new DesktopInstaller(dir.path, join(dir.path, 'core', coreId, 'core')) });
  await core.client.start();
  assert.deepEqual(core.restarts, [75]);
  assert.equal(core.client.status().state?.stage, 'rolled-back');
  assert.match(core.client.status().state!.message!, /not linked to the hub/);
  assert.ok(!existsSync(join(dir.path, 'core', coreId, '.complete')), 'it gave itself up, so the app falls back');
  await core.stop();

  // The app is back on its own core; the old core links and the hub replays what happened.
  core = await startCore({ dir: dir.path, env, cred, build: { version: OLD, platform: PLATFORM, shellApi: 1 }, installer: new DesktopInstaller(dir.path) });
  await core.client.start();
  assert.equal(core.client.status().state?.stage, 'rolled-back');
  await waitFor(() => rolloutOf(env, rollout.id).state === 'failed', 5000, 'rollout failed');
  assert.equal(rolloutOf(env, rollout.id).machines[0]?.stage, 'rolled-back');
});

test('the previous core after a fallback reports rolled-back with the failed core output', async (t) => {
  const dir = tempDir('bizzi-upd-fallback-');
  t.after(dir.cleanup);
  const root = join(dir.path, 'overlay');
  const build = realBuild('0.3.0-fast.aaaaaaa', { image: 1 });
  const owner = generateKeyPair();
  const manifest = signManifest(build.manifest, 'd_owner', owner.privateKey);
  const signer = { keyId: 'd_owner', publicKey: owner.publicKey };
  const installer = new ContainerInstaller(root, { BIZZI_SUPERVISED: '1', BIZZI_CORE_ROOT: root, BIZZI_CORE_ID: 'image' });
  let core = await startCore({ dir: dir.path, fetch: blobFetch(build), build: { version: OLD, platform: PLATFORM, image: 1 }, installer });
  t.after(() => core.stop());
  await core.client.apply({ manifest, signer });
  await waitFor(() => core.restarts.length === 1, 5000, 'restart');
  const coreId = JSON.parse(readFileSync(join(root, 'candidate.json'), 'utf8')).core as string;
  await core.stop();
  // The supervisor gave the candidate up and recorded why.
  writeFileSync(join(root, 'state.json'), JSON.stringify({ current: null, previous: null, trial: null, lastFailure: { core: coreId, at: 'now', reason: 'not healthy within 60 s', exitCode: null, signal: 'SIGTERM', output: 'Error: boom' } }));
  core = await startCore({ dir: dir.path, fetch: blobFetch(build), build: { version: OLD, platform: PLATFORM, image: 1 }, installer });
  await core.client.start();
  const s = core.client.status().state!;
  assert.equal(s.stage, 'rolled-back');
  assert.equal(s.message, 'not healthy within 60 s');
  assert.equal(s.log, 'Error: boom');
});

/** A hub stand-in for direct `apply` calls: serves the build's layers, `tamper` ones with wrong bytes. */
function blobFetch(b: TestBuild, tamper?: string): typeof fetch {
  return (async (url: string | URL) => {
    const hex = String(url).split('/').pop()!;
    const l = b.layers.find((x) => x.hex === hex);
    if (!l) return new Response('no', { status: 404 });
    const data = hex === tamper ? Buffer.from(l.data).fill(0x41, 0, 8) : l.data;
    return new Response(new Uint8Array(data));
  }) as typeof fetch;
}

async function directCore(t: { after: (fn: () => Promise<void> | void) => void }, o: Partial<CoreOptions> & { build: MachineBuild; installer: CoreOptions['installer'] }, b: TestBuild): Promise<{ core: Core; dir: string }> {
  const dir = tempDir('bizzi-upd-direct-');
  t.after(dir.cleanup);
  if (o.installer instanceof DesktopInstaller || o.dir) desktopDir(o.dir ?? dir.path);
  const core = await startCore({ dir: o.dir ?? dir.path, fetch: blobFetch(b), ...o });
  t.after(() => core.stop());
  return { core, dir: o.dir ?? dir.path };
}

test('update.apply refuses builds that do not verify, and installs that cannot switch', async (t) => {
  const b = realBuild('0.3.0-fast.bbbbbbb');
  const owner = generateKeyPair();
  const other = generateKeyPair();
  const signed = signManifest(b.manifest, 'd_owner', owner.privateKey);
  const dir = tempDir('bizzi-upd-verify-');
  t.after(dir.cleanup);
  desktopDir(dir.path);
  const { core } = await directCore(t, { dir: dir.path, build: { version: OLD, platform: PLATFORM, shellApi: 1 }, installer: new DesktopInstaller(dir.path) }, b);
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof BizziError ? e.code : String(e)));
  assert.equal(await code(core.client.apply({ manifest: signed })), 'unauthorized', 'no signer');
  assert.equal(await code(core.client.apply({ manifest: signed, signer: { keyId: 'd_owner', publicKey: other.publicKey } })), 'unauthorized', 'wrong key');
  assert.equal(await code(core.client.apply({ manifest: signed, signer: { keyId: 'd_else', publicKey: owner.publicKey } })), 'unauthorized', 'key id differs');
  assert.equal(await code(core.client.apply({ manifest: { ...signed, version: '9.9.9' }, signer: { keyId: 'd_owner', publicKey: owner.publicKey } })), 'unauthorized', 'tampered');
  assert.equal(await code(core.client.apply({ manifest: { nope: 1 }, signer: { keyId: 'd_owner', publicKey: owner.publicKey } })), 'bad_request');
  assert.equal(core.client.status().state?.stage, 'failed');
  // An app without the core-switch handshake: unsupported, so the hub skips the machine.
  desktopDir(dir.path, { coreSwitch: 0 });
  assert.equal(await code(core.client.apply({ manifest: signed, signer: { keyId: 'd_owner', publicKey: owner.publicKey } })), 'unsupported');
  assert.equal(core.restarts.length, 0);
});

test('a layer that does not match its hash fails the update before anything is staged', async (t) => {
  const b = realBuild('0.3.0-fast.ccccccc');
  const owner = generateKeyPair();
  const manifest = signManifest(b.manifest, 'd_owner', owner.privateKey);
  const dir = tempDir('bizzi-upd-hash-');
  t.after(dir.cleanup);
  desktopDir(dir.path);
  const src = b.layers[1]!;
  const core = await startCore({ dir: dir.path, fetch: blobFetch(b, src.hex), build: { version: OLD, platform: PLATFORM, shellApi: 1 }, installer: new DesktopInstaller(dir.path) });
  t.after(() => core.stop());
  const r = await core.client.apply({ manifest, signer: { keyId: 'd_owner', publicKey: owner.publicKey } });
  assert.equal(r.state.stage, 'queued');
  await waitFor(() => core.client.status().state?.stage === 'failed', 5000, 'failed');
  assert.match(core.client.status().state!.message!, /doesn't match its hash/);
  assert.ok(!existsSync(join(dir.path, 'core', 'candidate.json')));
  assert.ok(!existsSync(join(dir.path, 'updates', 'blobs', src.hex)), 'the bad download is not kept');
  assert.deepEqual(core.restarts, []);
  assert.equal(core.node.draining, false);
});

test('containers update by image only: a CI build asks for its image, a fast build is skipped', async (t) => {
  const b = realBuild('0.3.0-dev.4');
  const owner = generateKeyPair();
  const ci = signManifest({ ...b.manifest, provenance: { ...b.manifest.provenance, source: 'ci' } }, 'd_owner', owner.privateKey);
  const fast = signManifest({ ...realBuild('0.3.0-fast.ddddddd').manifest }, 'd_owner', owner.privateKey);
  const dir = tempDir('bizzi-upd-image-');
  t.after(dir.cleanup);
  const root = join(dir.path, 'overlay');
  const asked: string[] = [];
  const core = await startCore({
    dir: dir.path,
    fetch: blobFetch(b),
    build: { version: OLD, platform: PLATFORM, image: 1 },
    installer: new ContainerInstaller(root, { BIZZI_SUPERVISED: '1', BIZZI_CORE_ROOT: root }),
    requestImageUpdate: async (m) => {
      asked.push(m.version);
      return 'bizzi-updater is pulling the image';
    },
  });
  t.after(() => core.stop());
  const signer = { keyId: 'd_owner', publicKey: owner.publicKey };
  const f = await core.client.apply({ manifest: fast, signer });
  assert.equal(f.state.stage, 'skipped');
  assert.match(f.state.message!, /update by image/);
  const r = await core.client.apply({ manifest: ci, signer });
  assert.equal(r.state.stage, 'needs-image');
  assert.equal(r.state.message, 'bizzi-updater is pulling the image');
  assert.deepEqual(asked, [ci.version]);
  assert.ok(!existsSync(root), 'nothing staged');
  assert.deepEqual(core.restarts, []);
});

test('needs-shell: a desktop app below the build shell API takes the core, keeps its ui, and says so', async (t) => {
  const b = realBuild('0.3.0-fast.eeeeeee', { shellApi: 2 });
  const owner = generateKeyPair();
  const manifest = signManifest(b.manifest, 'd_owner', owner.privateKey);
  const dir = tempDir('bizzi-upd-shell-');
  t.after(dir.cleanup);
  desktopDir(dir.path, { shellApi: 1 });
  let core = await startCore({ dir: dir.path, fetch: blobFetch(b), build: { version: OLD, platform: PLATFORM, shellApi: 1 }, installer: new DesktopInstaller(dir.path) });
  t.after(() => core.stop());
  const r = await core.client.apply({ manifest, signer: { keyId: 'd_owner', publicKey: owner.publicKey } });
  assert.match(r.state.message!, /updating the core only/);
  await waitFor(() => core.restarts.length === 1, 5000, 'restart');
  const coreId = JSON.parse(readFileSync(join(dir.path, 'core', 'candidate.json'), 'utf8')).core as string;
  assert.ok(!existsSync(join(dir.path, 'updates', 'blobs', b.layers[0]!.hex)), 'the ui layer is not downloaded');
  await core.stop();
  core = await startCore({ dir: dir.path, fetch: blobFetch(b), build: stagedBuild(dir.path, coreId), installer: new DesktopInstaller(dir.path, join(dir.path, 'core', coreId, 'core')) });
  // Its hub link comes up (a stand-in: no hub here).
  const linked = new UpdateClient({ node: core.node, dataDir: dir.path, installer: new DesktopInstaller(dir.path), hub: () => undefined, waitLinked: async () => {}, restart: () => {} });
  await linked.start();
  assert.equal(linked.status().state?.stage, 'needs-shell');
  assert.match(linked.status().state!.message!, /needs a newer bizzi app/);
});

test('host: the update points current at the staged core with a trial, and the new core confirms it', async (t) => {
  const b = realBuild('0.3.0-fast.fffffff');
  const owner = generateKeyPair();
  const manifest = signManifest(b.manifest, 'd_owner', owner.privateKey);
  const dir = tempDir('bizzi-upd-host-');
  t.after(dir.cleanup);
  const home = realpathSync(dir.path);
  const nodeHome = join(home, '.local/share/bizzi-node');
  const v1 = join(nodeHome, 'versions', OLD);
  mkdirSync(join(v1, 'core'), { recursive: true });
  symlinkSync(v1, join(nodeHome, 'current'));
  const data = join(home, '.bizzi');
  const env = { HOME: home, INVOCATION_ID: 'test' };
  let core = await startCore({ dir: data, fetch: blobFetch(b), build: { version: OLD, platform: PLATFORM }, installer: new HostInstaller({ coreRoot: join(v1, 'core'), env }) });
  t.after(() => core.stop());
  await core.client.apply({ manifest, signer: { keyId: 'd_owner', publicKey: owner.publicKey } });
  await waitFor(() => core.restarts.length === 1, 5000, 'restart');
  const target = readlinkSync(join(nodeHome, 'current'));
  assert.match(target, /\/core\/[0-9a-f]{16}$/);
  assert.equal(readlinkSync(join(nodeHome, 'previous')), v1);
  assert.ok(existsSync(join(nodeHome, 'trial')));
  await core.stop();
  // systemd starts `bizzi-node serve` again, which now runs the staged core.
  const build = machineBuild({ version: '0.0.0', coreRoot: join(target, 'core'), platform: 'darwin', arch: 'arm64' });
  assert.equal(build.version, manifest.version);
  core = await startCore({ dir: data, fetch: blobFetch(b), build, installer: new HostInstaller({ coreRoot: join(target, 'core'), env }) });
  const linked = new UpdateClient({ node: core.node, dataDir: data, installer: new HostInstaller({ coreRoot: join(target, 'core'), env }), hub: () => undefined, waitLinked: async () => {}, restart: () => {} });
  await linked.start();
  assert.equal(linked.status().state?.stage, 'healthy');
  assert.ok(!existsSync(join(nodeHome, 'trial')), 'trial confirmed');
});

test('update.* over the hub link only reach the update client; a client of the hub cannot send them', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const r = await env.owner.request('update.apply', { machineId: 'm_x', manifest: {} });
  assert.equal(r.error?.code, 'unauthorized');
  const s = await env.owner.request('update.status', { machineId: 'm_x' });
  assert.equal(s.error?.code, 'unauthorized');
  // A node linked without an update client answers unsupported (the hub then skips it).
  const dir = tempDir('bizzi-upd-none-');
  t.after(dir.cleanup);
  const { cred, machineId } = await pair(env, dir.path);
  const node = await createNode({ dataDir: dir.path, adapters: [], version: OLD, build: { version: OLD, platform: PLATFORM } });
  const link = connectToHub(node, { url: env.hub.nodeUrl, credentials: cred, minBackoffMs: 20 });
  t.after(async () => {
    await link.close();
    await node.close();
  });
  await link.waitConnected(5000);
  const answer = await env.hub.relay.linkFor(machineId)!.request('update.status', {}).then(
    () => 'ok',
    (e: unknown) => (e as BizziError).code,
  );
  assert.equal(answer, 'unsupported');
});

