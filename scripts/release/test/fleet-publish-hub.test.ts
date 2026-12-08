// fleet:publish against the real hub (@bizzi/hub's update server), not a fake: the publishers list,
// machine-credential access on /ws, signature check, blob uploads and the dev-fast rollout.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { saveCredential } from '@bizzi/hub';
import { blobHex, type UpdateManifest } from '@bizzi/protocol';
import { FakeNode, fleetEnv } from '../../../packages/hub/test/fleet-helpers.ts';
import { publish } from '../../fleet-publish.ts';
import { makeFixture } from './fleet-fixture.ts';

test('publish against the hub: refused until the machine is a publisher, then published, uploaded and rolled out', async () => {
  const fx = makeFixture({ git: true });
  const env = await fleetEnv();
  const nodes: FakeNode[] = [];
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).trim();
    env.onDev.add(head);
    const me = await FakeNode.pair(env.hub, env.owner, 'publisher', { build: { version: '0.2.0', platform: 'linux-x64' } });
    const other = await FakeNode.pair(env.hub, env.owner, 'other', { build: { version: '0.2.0', platform: 'darwin-arm64' } });
    nodes.push(me, other);
    await me.connect();
    await other.connect();
    const dataDir = join(fx.root, 'data');
    mkdirSync(dataDir);
    saveCredential(dataDir, { ...me.cred, hubUrl: env.hub.url });
    const run = () => publish({ repo: fx.repo, dataDir, noFetch: true, bundle: fx.opts(), log: () => {} });

    await assert.rejects(run(), /doesn't let this machine publish builds[\s\S]*publishers list/);

    await env.owner.call('updates.publishers.set', { machineIds: [me.id] });
    const r = await run();
    assert.deepEqual(r.platforms, ['darwin-arm64', 'linux-x64']);
    assert.equal(r.build?.source, 'fast');
    assert.equal(r.rollout?.track, 'dev-fast');
    assert.equal(r.rollout?.version, r.version);
    // Every layer is on the hub now: ui, src, and deps + node for both platforms.
    for (const b of r.bundle.blobs) {
      const res = await fetch(`${env.hub.url}/api/updates/blob/${blobHex(b.hash)}`, { method: 'HEAD', headers: { authorization: `Bearer ${env.ownerToken}` } });
      assert.equal(res.status, 200, `${b.layer} ${b.platform ?? ''}`);
    }
    assert.equal(r.uploaded.length, 6);
    const listed = await env.owner.call<{ builds: { version: string; manifest: UpdateManifest }[] }>('updates.list', {});
    const stored = listed.builds.find((b) => b.version === r.version);
    assert.equal(stored?.manifest.signature?.keyId, me.cred.deviceId);
    assert.equal(stored?.manifest.provenance.machineId, me.id);
    assert.equal(stored?.manifest.provenance.deviceId, me.cred.deviceId);

    // Again: the hub has the build and its layers, so nothing is uploaded.
    const again = await run();
    assert.deepEqual(again.uploaded, []);
  } finally {
    for (const n of nodes) await n.disconnect().catch(() => {});
    await env.cleanup();
    rmSync(fx.root, { recursive: true, force: true });
  }
});
