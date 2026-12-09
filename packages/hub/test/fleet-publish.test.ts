import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FleetBuildInfo, FleetSigningKey, RolloutInfo } from '@bizzi/protocol';
import { requestToken, signManifest, verifyManifest } from '../src/index.ts';
import { COMMIT, FakeNode, fleetEnv, getBlob, layer, makeBuild, OTHER_COMMIT, pairDevice, publishAll, putBlob, signWith, TestClient, tokenFor } from './fleet-helpers.ts';

test('fleet: who may publish (owner, listed machine, refused cases) and what a machine credential may do', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const { hub, owner, ownerCred } = env;

  // The owner publishes; the hub asks for every layer, verifies the signature and records the publisher.
  const b1 = makeBuild('0.3.0-fast.aaaaaaa');
  b1.manifest = signWith(b1.manifest, ownerCred);
  const pub = await owner.call<{ build: FleetBuildInfo; missing: string[] }>('updates.publish', { manifest: b1.manifest });
  assert.equal(pub.build.publishedBy, ownerCred.deviceId);
  assert.deepEqual(new Set(pub.missing), new Set(b1.layers.map((l) => l.hash)));
  // Publishing the same build again is fine (idempotent), and says what is still missing.
  assert.equal((await owner.call<{ missing: string[] }>('updates.publish', { manifest: b1.manifest })).missing.length, 4);

  // A non-owner device may not publish or upload, but may download and list.
  const { code } = await owner.call<{ code: string }>('pairing.create', { kind: 'device', name: 'phone' });
  const phoneCred = await pairDevice(hub, code, 'phone');
  const phoneToken = await tokenFor(hub, phoneCred);
  const phone = await TestClient.connect(hub.clientUrl, phoneToken);
  t.after(() => phone.close());
  const b2 = makeBuild('0.3.0-fast.bbbbbbb');
  assert.equal((await phone.request('updates.publish', { manifest: signWith(b2.manifest, phoneCred) })).error?.code, 'unauthorized');
  assert.equal((await phone.request('updates.publishers.set', { machineIds: [] })).error?.code, 'unauthorized');
  assert.equal((await putBlob(hub, phoneToken, b1.layers[0]!)).status, 403);
  assert.equal((await putBlob(hub, env.ownerToken, b1.layers[0]!)).status, 200);
  const got = await getBlob(hub, phoneToken, b1.layers[0]!.hex);
  assert.equal(got.status, 200);
  assert.deepEqual(got.data, b1.layers[0]!.data);
  assert.ok((await phone.call<{ builds: FleetBuildInfo[] }>('updates.list')).builds.some((b) => b.version === b1.manifest.version));

  // A machine that is not on the publishers list can't use /ws at all.
  const pub1 = await FakeNode.pair(hub, owner, 'builder', { update: { track: 'dev-fast', mode: 'now' } });
  await pub1.connect();
  const nodeToken = (await requestToken({ hubUrl: hub.url, deviceId: pub1.cred.deviceId, privateKey: pub1.cred.privateKey })).token;
  await assert.rejects(TestClient.connect(hub.clientUrl, nodeToken), /belongs to a machine/);
  assert.equal((await putBlob(hub, nodeToken, b1.layers[1]!)).status, 403);
  // ...but it may download (any paired device or node).
  assert.equal((await getBlob(hub, nodeToken, b1.layers[0]!.hex)).status, 200);

  // The owner lists it; now its credential may use exactly machines.list, updates.publish, updates.rollout and the PUT.
  assert.deepEqual((await owner.call<{ publishers: string[] }>('updates.publishers.set', { machineIds: [pub1.id] })).publishers, [pub1.id]);
  assert.deepEqual((await owner.call<{ publishers: string[] }>('updates.list')).publishers, [pub1.id]);
  assert.equal((await owner.request('updates.publishers.set', { machineIds: ['m_nope'] })).error?.code, 'not_found');
  const builder = await TestClient.connect(hub.clientUrl, nodeToken);
  t.after(() => builder.close());
  assert.ok((await builder.call<{ machines: unknown[] }>('machines.list')).machines.length >= 1);
  const b3 = makeBuild('0.3.0-fast.ccccccc', { node: b1.node });
  b3.manifest = signWith(b3.manifest, pub1.cred);
  const res3 = await builder.call<{ build: FleetBuildInfo; missing: string[] }>('updates.publish', { manifest: b3.manifest });
  assert.equal(res3.build.publishedBy, pub1.cred.deviceId);
  assert.ok(!res3.missing.includes(b1.node.hash) || !hub.fleet!.blobs.has(b1.node.hex));
  for (const hash of res3.missing) assert.equal((await putBlob(hub, nodeToken, b3.layers.find((l) => l.hash === hash)!)).status, 200);
  const { rollout } = await builder.call<{ rollout: RolloutInfo }>('updates.rollout', { version: b3.manifest.version, track: 'dev-fast' });
  assert.equal(rollout.track, 'dev-fast');
  assert.equal(rollout.canary, pub1.id, "a fast build's canary is the publisher's machine");
  for (const [method, params] of [
    ['updates.list', {}],
    ['updates.publishers.set', { machineIds: [pub1.id] }],
    ['updates.pause', { rolloutId: rollout.id, paused: true }],
    ['updates.rollback', { track: 'dev-fast' }],
    ['sessions.list', {}],
    ['workspaces.list', {}],
    ['pairing.create', { kind: 'device' }],
    ['subscribe', { ch: 'global' }],
    ['update.apply', { manifest: b3.manifest, machineId: pub1.id }],
  ] as const) {
    assert.equal((await builder.request(method, params)).error?.code, 'unauthorized', `${method} must be refused for a machine credential`);
  }
  // Only fast builds on dev-fast.
  assert.equal((await builder.request('updates.rollout', { version: b3.manifest.version, track: 'dev' })).error?.code, 'bad_request');

  // Taken off the list: the open connection loses publish at once.
  await owner.call('updates.publishers.set', { machineIds: [] });
  assert.equal((await builder.request('updates.publish', { manifest: b3.manifest })).error?.code, 'unauthorized');
  assert.equal((await putBlob(hub, nodeToken, b3.layers[0]!)).status, 403);

  // update.* never goes through the hub from a client.
  assert.equal((await owner.request('update.apply', { manifest: b3.manifest, machineId: pub1.id })).error?.code, 'unauthorized');
  assert.equal((await owner.request('update.status', { machineId: pub1.id })).error?.code, 'unauthorized');
  await pub1.disconnect();
});

test('fleet: publish refuses bad signatures, unmerged commits, CI builds and malformed manifests', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const { hub, owner, ownerCred } = env;
  const { code } = await owner.call<{ code: string }>('pairing.create', { kind: 'device', name: 'other' });
  const other = await pairDevice(hub, code, 'other');

  const err = async (manifest: unknown) => (await owner.request('updates.publish', { manifest })).error;
  const b = makeBuild('0.3.0-fast.ddddddd');
  assert.match((await err(b.manifest))!.message, /not signed/);
  // Signed by a different device's key, but claiming to be the owner.
  const forged = signWith(b.manifest, other);
  assert.equal((await err({ ...forged, signature: { keyId: ownerCred.deviceId, sig: forged.signature!.sig } }))?.code, 'unauthorized');
  // keyId is another device.
  assert.match((await err(forged))!.message, /not by the publishing device/);
  // Changed after signing.
  const signed = signWith(b.manifest, ownerCred);
  assert.equal((await err({ ...signed, shellApi: 9 }))?.code, 'unauthorized');
  // Not on origin/dev.
  const off = makeBuild('0.3.0-fast.eeeeeee', { commit: OTHER_COMMIT });
  assert.match((await err(signWith(off.manifest, ownerCred)))!.message, /not on origin\/dev/);
  // A CI build can't be published by hand.
  const ci = makeBuild('0.3.0-dev.1', { source: 'ci' });
  assert.match((await err(signWith(ci.manifest, ownerCred)))!.message, /release mirror/);
  // Malformed.
  assert.equal((await err({ ...signed, commit: 'abc' }))?.code, 'bad_request');
  assert.equal((await err({ ...signed, layers: { ...signed.layers, ui: { hash: 'md5:x', size: 1 } } }))?.code, 'bad_request');
  assert.equal((await err(null))?.code, 'bad_request');
  assert.equal((await err({ ...signed, nativeApi: 'one' }))?.code, 'bad_request');
  // The good one goes through, and a different build under the same version is a conflict.
  await owner.call('updates.publish', { manifest: signed });
  const clash = makeBuild('0.3.0-fast.ddddddd', { commit: COMMIT });
  env.onDev.add(OTHER_COMMIT);
  const clashSigned = signWith({ ...clash.manifest, commit: OTHER_COMMIT }, ownerCred);
  assert.equal((await err(clashSigned))?.code, 'conflict');

  // The GitHub check is cached and its failures are reported, not swallowed.
  const failing = await fleetEnv({}, { commitOnDev: async () => Promise.reject(new Error('rate limited')) });
  t.after(failing.cleanup);
  const f = makeBuild('0.3.0-fast.fffffff');
  const e = (await failing.owner.request('updates.publish', { manifest: signWith(f.manifest, failing.ownerCred) })).error;
  assert.equal(e?.code, 'unsupported');
  assert.match(e!.message, /rate limited/);
});

test('fleet: blob upload, download, hash mismatch, limits, and rollouts wait for layers', async (t) => {
  const env = await fleetEnv({}, { maxBlobBytes: 1024 });
  t.after(env.cleanup);
  const { hub, owner, ownerCred, ownerToken } = env;
  const big = layer(Buffer.alloc(2048, 1));
  const b = makeBuild('0.3.0-fast.1111111');
  b.manifest.layers.ui = { hash: big.hash, size: big.size };
  b.layers[0] = big;
  b.manifest = signWith(b.manifest, ownerCred);
  await owner.call('updates.publish', { manifest: b.manifest });

  // Not a layer of any build: refused before reading the body.
  assert.equal((await putBlob(hub, ownerToken, layer())).status, 404);
  // No token / bad token.
  assert.equal((await putBlob(hub, undefined, b.layers[1]!)).status, 401);
  assert.equal((await getBlob(hub, 'bzt_nope', b.layers[1]!.hex)).status, 401);
  // Bigger than the limit.
  assert.equal((await putBlob(hub, ownerToken, big)).status, 413);
  // Bytes that don't hash to the name.
  const src = b.layers[1]!;
  const wrong = await fetch(`${hub.url}/api/updates/blob/${src.hex}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${ownerToken}` },
    body: new Uint8Array(Buffer.alloc(src.size, 7)),
  });
  assert.equal(wrong.status, 400);
  assert.match(((await wrong.json()) as { error: { message: string } }).error.message, /hashes to/);
  assert.equal(hub.fleet!.blobs.has(src.hex), false);
  assert.equal((await getBlob(hub, ownerToken, src.hex)).status, 404);

  // A rollout needs the layers first.
  const r = await owner.request('updates.rollout', { version: b.manifest.version });
  assert.equal(r.error?.code, 'conflict');

  // The right bytes go in, come back out, and a second upload is a no-op.
  assert.equal((await putBlob(hub, ownerToken, src)).status, 200);
  assert.deepEqual((await getBlob(hub, ownerToken, src.hex)).data, src.data);
  assert.equal((await putBlob(hub, ownerToken, src)).body.existed, true);
  const head = await fetch(`${hub.url}/api/updates/blob/${src.hex}`, { method: 'HEAD', headers: { authorization: `Bearer ${ownerToken}` } });
  assert.equal(head.headers.get('content-length'), String(src.size));
});

test('fleet: the hub signs with its own key and lists it; signManifest/verifyManifest agree', async (t) => {
  const env = await fleetEnv();
  t.after(env.cleanup);
  const { hubKey } = await env.owner.call<{ hubKey: FleetSigningKey }>('updates.list');
  assert.equal(hubKey.keyId, env.hub.relay.machine.id);
  const b = makeBuild('0.3.0-dev.2', { source: 'ci' });
  const signed = signManifest(b.manifest, hubKey.keyId, env.hub.fleet!.key.privateKey);
  assert.ok(verifyManifest(signed, hubKey.publicKey));
  assert.ok(!verifyManifest({ ...signed, version: '0.3.0-dev.3' }, hubKey.publicKey));
  // publishAll is the helper the rollout tests use; check it end to end once.
  await publishAll(env, makeBuild('0.3.0-fast.2222222'));
});
