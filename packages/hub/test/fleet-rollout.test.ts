import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BizziError, GLOBAL_CHANNEL, type FleetSigningKey, type RolloutInfo } from '@bizzi/protocol';
import { verifyManifest } from '../src/index.ts';
import { FakeNode, fleetEnv, makeBuild, publishAll, waitFor, type FleetEnv } from './fleet-helpers.ts';

const FAST = { track: 'dev-fast', mode: 'now' } as const;

function rollout(env: FleetEnv, id: string): RolloutInfo {
  return env.hub.fleet!.list().rollouts.find((r) => r.id === id)!;
}

function stage(env: FleetEnv, id: string, machineId: string): string | undefined {
  return rollout(env, id).machines.find((m) => m.machineId === machineId)?.stage;
}

async function nodes(env: FleetEnv, names: string[], o: Parameters<typeof FakeNode.pair>[3] = { update: FAST }): Promise<FakeNode[]> {
  const out: FakeNode[] = [];
  for (const n of names) {
    const node = await FakeNode.pair(env.hub, env.owner, n, o);
    await node.connect();
    out.push(node);
  }
  return out;
}

/** The node takes the update: downloading … restarts on the new version … healthy. */
async function takeIt(node: FakeNode, version: string): Promise<void> {
  node.progress(version, 'downloading', { progress: { done: 1, total: 2 } });
  node.progress(version, 'draining');
  await node.restartOn(version);
  node.progress(version, 'healthy');
}

test('fleet rollout: canary first, then the rest once it is healthy on the new build', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const [a, b, c] = await nodes(env, ['a', 'b', 'c']);
  const other = (await nodes(env, ['stable1'], { update: { track: 'stable', mode: 'now' } }))[0]!;
  const build = makeBuild('0.3.0-fast.3333333');
  await publishAll(env, build);
  const v = build.manifest.version;
  const { rollout: r } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: v, canary: b!.id });
  assert.equal(r.canary, b!.id);
  assert.equal(r.hub, undefined, 'the hub never takes fast builds');
  assert.deepEqual(new Set(r.machines.map((m) => m.machineId)), new Set([a!.id, b!.id, c!.id]), 'only machines on the track');

  // Only the canary got it, with the publisher's key to verify.
  await waitFor(() => b!.applied.length === 1, 3000, 'canary apply');
  const { signer } = b!.applied[0]!.params as { signer: FleetSigningKey };
  assert.equal(signer.keyId, env.ownerCred.deviceId);
  assert.ok(verifyManifest(b!.applied[0]!.manifest, signer.publicKey));
  b!.progress(v, 'downloading', { progress: { done: 1, total: 2 } });
  b!.progress(v, 'healthy'); // healthy, but still on the old build: not confirmed
  await waitFor(() => stage(env, r.id, b!.id) === 'healthy', 3000, 'canary healthy');
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(a!.applied.length + c!.applied.length, 0, 'nothing else moves until the canary runs the new build');

  await b!.restartOn(v);
  await waitFor(() => a!.applied.length === 1 && c!.applied.length === 1, 3000, 'the rest');
  assert.equal(other.applied.length, 0);
  await takeIt(a!, v);
  await takeIt(c!, v);
  await waitFor(() => rollout(env, r.id).state === 'done', 3000, 'done');
  assert.equal(env.hub.fleet!.list().targets['dev-fast'], v);
  // Clients saw it go by (events arrive over the socket a moment after the state is stored).
  const seen = (pred: (e: { type: string; data: unknown }) => boolean) => env.owner.on(GLOBAL_CHANNEL).some(pred);
  await waitFor(() => seen((e) => e.type === 'rollout.updated' && (e.data as { rollout: RolloutInfo }).rollout.state === 'done'), 3000, 'rollout.updated done');
  await waitFor(() => seen((e) => e.type === 'updates.changed'), 3000, 'updates.changed');
  await waitFor(() => seen((e) => e.type === 'update.progress' && (e.data as { state: { machineId: string } }).state.machineId === a!.id), 3000, 'update.progress');
});

test('fleet rollout: a canary that rolls back fails the rollout; nobody else gets it', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const [a, b] = await nodes(env, ['a', 'b']);
  const build = makeBuild('0.3.0-fast.4444444');
  await publishAll(env, build);
  const v = build.manifest.version;
  const { rollout: r } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: v });
  const canary = r.canary === a!.id ? a! : b!;
  const rest = canary === a ? b! : a!;
  await waitFor(() => canary.applied.length === 1, 3000, 'canary apply');
  canary.progress(v, 'rolled-back', { message: 'not healthy within 60 s', log: 'boom' });
  await waitFor(() => rollout(env, r.id).state === 'failed', 3000, 'failed');
  assert.match(rollout(env, r.id).reason!, /rolled back/);
  assert.equal(rollout(env, r.id).machines.find((m) => m.machineId === canary.id)?.log, 'boom');
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(rest.applied.length, 0);
});

test('fleet rollout: mode ask waits for approval, pinned is skipped, a machine that cannot update is skipped', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const [ask] = await nodes(env, ['ask'], { update: { track: 'dev-fast', mode: 'ask' } });
  const [pinned] = await nodes(env, ['pinned'], { update: { track: 'dev-fast', mode: 'pinned' } });
  const [old] = await nodes(env, ['old'], { update: FAST });
  old!.onApply = () => {
    throw new BizziError('unsupported', 'unknown method update.apply');
  };
  const build = makeBuild('0.3.0-fast.5555555');
  await publishAll(env, build);
  const v = build.manifest.version;
  const { rollout: r } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: v });
  assert.equal(stage(env, r.id, pinned!.id), 'skipped');
  assert.equal(r.canary, old!.id, 'mode now goes before mode ask');
  // The old node can't take it: skipped, and the canary moves on to the ask machine, which waits.
  await waitFor(() => stage(env, r.id, old!.id) === 'skipped', 3000, 'old skipped');
  await waitFor(() => stage(env, r.id, ask!.id) === 'waiting', 3000, 'waiting');
  assert.equal(rollout(env, r.id).canary, ask!.id);
  assert.equal(ask!.applied.length, 0);
  assert.equal((await env.owner.request('updates.approve', { machineId: pinned!.id, version: v, approve: true })).error?.code, 'not_found');
  await env.owner.call('updates.approve', { machineId: ask!.id, version: v, approve: true });
  await waitFor(() => ask!.applied.length === 1, 3000, 'approved apply');
  await takeIt(ask!, v);
  await waitFor(() => rollout(env, r.id).state === 'done', 3000, 'done');
  assert.equal(pinned!.applied.length, 0);
});

test('fleet rollout: offline machines catch up when they link; pause; rollback; the hub step is recorded', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const dev = { update: { track: 'dev', mode: 'now' } } as const;
  const [a, away] = await nodes(env, ['a', 'away'], dev);
  await away!.disconnect();

  // CI builds come from the mirror; put two in directly as the mirror would (signed by the hub).
  const fleet = env.hub.fleet!;
  const v1 = makeBuild('0.3.0-dev.1', { source: 'ci' });
  const v2 = makeBuild('0.3.0-dev.2', { source: 'ci', node: v1.node });
  for (const b of [v1, v2]) {
    for (const l of b.layers) await fleet.blobs.put(l.hex, [l.data], l.size);
    env.hub.relay.store.fleet.putBuild({ version: b.manifest.version, commit: b.manifest.commit, source: 'ci', publishedAt: new Date().toISOString(), manifest: b.manifest });
  }
  // Unsigned CI builds have no trusted signer: the machine's step fails rather than sending an unverifiable build.
  const { rollout: bad } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: '0.3.0-dev.1' });
  await waitFor(() => rollout(env, bad.id).state === 'failed', 3000, 'unsigned fails');
  for (const b of [v1, v2]) {
    const signed = (await import('../src/index.ts')).signManifest(b.manifest, fleet.key.keyId, fleet.key.privateKey);
    b.manifest = signed;
    env.hub.relay.store.fleet.putBuild({ version: signed.version, commit: signed.commit, source: 'ci', publishedAt: new Date().toISOString(), manifest: signed });
  }

  const { rollout: r1 } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: '0.3.0-dev.1' });
  assert.equal(r1.track, 'dev', 'a pre-release goes to dev by default');
  assert.equal(r1.hub?.stage, 'queued');
  assert.equal(r1.canary, a!.id, 'the online machine goes first');
  assert.match(r1.machines.find((m) => m.machineId === away!.id)!.message!, /offline/);
  await waitFor(() => a!.applied.length === 1, 3000, 'a apply');
  assert.equal((a!.applied[0]!.params as { signer: FleetSigningKey }).signer.keyId, fleet.key.keyId);
  await takeIt(a!, '0.3.0-dev.1');
  await waitFor(() => rollout(env, r1.id).state === 'done', 3000, 'done without the offline one');
  assert.match(rollout(env, r1.id).hub!.message!, /pending/);
  assert.equal(stage(env, r1.id, away!.id), 'queued');

  // The mirror makes a dev build dev-fast's target too, which a dev machine on mode `now` follows.
  env.hub.relay.store.fleet.setTarget('dev-fast', '0.3.0-dev.1', new Date(Date.now() + 1).toISOString());

  // The offline machine links: it gets the update on its own.
  await away!.connect();
  await waitFor(() => away!.applied.length === 1, 3000, 'catch-up');
  await takeIt(away!, '0.3.0-dev.1');
  await waitFor(() => stage(env, r1.id, away!.id) === 'healthy', 3000, 'caught up');

  // A newer build, paused and resumed, then rolled back to the previous target.
  const { rollout: r2 } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: '0.3.0-dev.2' });
  await waitFor(() => r2.canary !== undefined && [a!, away!].some((n) => n.applied.length === 2), 3000, 'v2 canary');
  const paused = await env.owner.call<{ rollout: RolloutInfo }>('updates.pause', { rolloutId: r2.id, paused: true });
  assert.equal(paused.rollout.state, 'paused');
  assert.equal((await env.owner.call<{ rollout: RolloutInfo }>('updates.pause', { rolloutId: r2.id, paused: false })).rollout.state, 'running');
  const list = env.hub.fleet!.list();
  assert.equal(list.targets.dev, '0.3.0-dev.2');
  assert.equal(list.previous.dev, '0.3.0-dev.1');
  const { rollout: back } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollback', { track: 'dev' });
  assert.equal(back.version, '0.3.0-dev.1');
  assert.equal(rollout(env, r2.id).state, 'failed');
  assert.match(rollout(env, r2.id).reason!, /superseded/);
  assert.equal(env.hub.fleet!.list().targets.dev, '0.3.0-dev.1');
});

test('fleet rollout: a machine that never reports back times out', async (t) => {
  const env = await fleetEnv({}, { stepTimeoutMs: 150 });
  t.after(env.cleanup);
  const [a, b] = await nodes(env, ['a', 'b']);
  const build = makeBuild('0.3.0-fast.6666666');
  await publishAll(env, build);
  const { rollout: r } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: build.manifest.version, canary: a!.id });
  await waitFor(() => rollout(env, r.id).state === 'failed', 3000, 'timed out');
  assert.match(rollout(env, r.id).machines.find((m) => m.machineId === a!.id)!.message!, /no healthy report/);
  assert.equal(b!.applied.length, 0);
});

test('fleet: pruning keeps targets, previous targets and pinned versions under the cap', async (t) => {
  const env = await fleetEnv({}, { maxBytes: 1 });
  t.after(env.cleanup);
  const fleet = env.hub.fleet!;
  const [pinned] = await nodes(env, ['pinned'], { update: { track: 'stable', mode: 'pinned', pinnedVersion: '0.3.0-fast.0000003' } });
  const builds = [1, 2, 3, 4].map((i) => makeBuild(`0.3.0-fast.000000${i}`));
  const shared = builds[0]!.node;
  for (const b of builds.slice(1)) {
    b.manifest.layers.core.node.dists['darwin-arm64'] = { hash: shared.hash, size: shared.size };
    b.layers[3] = shared;
  }
  for (const b of builds) await publishAll(env, b);
  // 1 then 2 become dev-fast targets (2 current, 1 previous); 3 is pinned; 4 is nobody's.
  env.hub.relay.store.fleet.setTarget('dev-fast', builds[0]!.manifest.version, new Date().toISOString());
  env.hub.relay.store.fleet.setTarget('dev-fast', builds[1]!.manifest.version, new Date().toISOString());
  assert.ok(pinned);

  // Young builds are kept (uploads may be under way)...
  assert.deepEqual(fleet.prune().removedBuilds, []);
  // ...an hour later only build 4 goes, and with it only its own layers.
  const { removedBuilds } = fleet.prune(Date.now() + 2 * 60 * 60_000);
  assert.deepEqual(removedBuilds, [builds[3]!.manifest.version]);
  for (const l of builds[3]!.layers.slice(0, 3)) assert.equal(fleet.blobs.has(l.hex), false);
  assert.ok(fleet.blobs.has(shared.hex), 'a layer other builds use stays');
  for (const b of builds.slice(0, 3)) for (const l of b.layers) assert.ok(fleet.blobs.has(l.hex));
  assert.deepEqual(
    fleet.list().builds.map((b) => b.version).sort(),
    builds.slice(0, 3).map((b) => b.manifest.version).sort(),
  );
});

test('fleet rollout: an older rollout still going never takes a machine back from where its track moved on to', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const [m] = await nodes(env, ['m'], { update: { track: 'dev', mode: 'now' } });
  await m!.disconnect();
  // Waits for approval, so the older rollout stays open.
  const [asker] = await nodes(env, ['asker'], { update: { track: 'dev', mode: 'ask' } });
  // A dev build, then (while the machine is away) a newer fast build for dev + Fast machines.
  const older = makeBuild('0.3.0-fast.1111111');
  const newer = makeBuild('0.3.0-fast.7777777');
  await publishAll(env, older);
  await publishAll(env, newer);
  const fleet = env.hub.fleet!;
  const r1 = fleet.startRollout(env.hub.relay.store.fleet.getBuild(older.manifest.version)!, 'dev', {}).info;
  await new Promise((res) => setTimeout(res, 5));
  const { rollout: r2 } = await env.owner.call<{ rollout: RolloutInfo }>('updates.rollout', { version: newer.manifest.version });
  assert.ok(r1.machines.some((e) => e.machineId === m!.id) && r2.machines.some((e) => e.machineId === m!.id));
  assert.equal(rollout(env, r1.id).state, 'running');
  await m!.connect();
  await waitFor(() => m!.applied.length === 1, 3000, 'the newer build');
  assert.equal(m!.applied[0]!.manifest.version, newer.manifest.version);
  // The older rollout's canary goes ahead; then the rest would follow, but this machine has moved on.
  await env.owner.call('updates.approve', { machineId: asker!.id, version: older.manifest.version, approve: true });
  await waitFor(() => asker!.applied.length === 1, 3000, 'canary apply');
  await takeIt(asker!, older.manifest.version);
  await waitFor(() => stage(env, r1.id, m!.id) === 'skipped', 3000, 'skipped in the older rollout');
  assert.match(rollout(env, r1.id).machines.find((e) => e.machineId === m!.id)!.message!, /moved on to 0\.3\.0-fast\.7777777/);
  await takeIt(m!, newer.manifest.version);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(m!.applied.length, 1, 'the older build never comes');
});
