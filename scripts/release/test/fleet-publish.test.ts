import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { generateKeyPair, saveCredential, verifyChallenge, type HubCredential } from '@bizzi/hub';
import { blobHex, manifestSigningBytes, type MachineInfo, type UpdateManifest } from '@bizzi/protocol';
import { checkTree, fastVersion, fleetPlatforms, publish, readLastPublished, signManifest, skipReason, writeLastPublished } from '../../fleet-publish.ts';
import { makeFixture } from './fleet-fixture.ts';

interface FakeHub {
  url: string;
  calls: { method: string; params: Record<string, unknown> }[];
  puts: string[];
  blobs: Map<string, Buffer>;
  close: () => Promise<void>;
}

/**
 * Just enough hub for fleet:publish: challenge/token, /ws with hello, machines.list and updates.*, and
 * PUT /api/updates/blob/<hex>. `mode` 'old' answers updates.* like a hub without fleet updates;
 * 'no-machines' rejects machine credentials on /ws like today's hub.
 */
async function fakeHub(cred: HubCredential, o: { mode?: 'ok' | 'old' | 'no-machines'; machines?: Partial<MachineInfo>[]; have?: string[] } = {}): Promise<FakeHub> {
  const token = randomBytes(16).toString('hex');
  const nonces = new Set<string>();
  const calls: FakeHub['calls'] = [];
  const puts: string[] = [];
  const blobs = new Map<string, Buffer>();
  let manifest: UpdateManifest | undefined;
  const body = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  };
  const server: Server = createServer(async (req, res) => {
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    const data = await body(req);
    if (req.url === '/api/auth/challenge') {
      const nonce = randomBytes(8).toString('hex');
      nonces.add(nonce);
      return json(200, { nonce, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }
    if (req.url === '/api/auth/token') {
      const p = JSON.parse(data.toString()) as { deviceId: string; nonce: string; signature: string };
      if (p.deviceId !== cred.deviceId || !nonces.delete(p.nonce) || !verifyChallenge(cred.publicKey, p.deviceId, p.nonce, p.signature)) {
        return json(401, { error: { code: 'unauthorized', message: 'bad signature' } });
      }
      return json(200, { token, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    const m = /^\/api\/updates\/blob\/([0-9a-f]{64})$/.exec(req.url ?? '');
    if (m && req.method === 'PUT' && o.mode !== 'old') {
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: { code: 'unauthorized', message: 'no token' } });
      if (createHash('sha256').update(data).digest('hex') !== m[1]) return json(400, { error: { code: 'bad_request', message: 'hash mismatch' } });
      puts.push(m[1]!);
      blobs.set(m[1]!, data);
      return res.writeHead(204).end();
    }
    return json(404, { error: { code: 'not_found', message: 'not found' } });
  });
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    let authed = false;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { id: string; method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => ws.send(JSON.stringify({ id: msg.id, result }));
      const fail = (code: string, message: string) => ws.send(JSON.stringify({ id: msg.id, error: { code, message } }));
      if (!authed) {
        if (msg.method !== 'hello' || msg.params.token !== token) return fail('unauthorized', 'expected hello');
        if (o.mode === 'no-machines') {
          fail('unauthorized', 'this credential belongs to a machine; machines connect on /ws/node');
          return ws.close(4001);
        }
        authed = true;
        return ok({ protocol: 'bizzi/1', serverVersion: 'fake', machine: {} });
      }
      calls.push({ method: msg.method, params: msg.params });
      // Interleaved events must not confuse the client.
      ws.send(JSON.stringify({ ch: 'global', seq: calls.length, ts: '', type: 'noise' }));
      if (msg.method === 'machines.list') return ok({ machines: o.machines ?? [] });
      if (msg.method.startsWith('updates.') && o.mode === 'old') return fail('unsupported', `unknown method ${msg.method}`);
      if (msg.method === 'updates.publish') {
        manifest = msg.params.manifest as UpdateManifest;
        const sig = manifest.signature!;
        const key = createPublicKey({ key: { ...cred.publicKey }, format: 'jwk' });
        if (sig.keyId !== cred.deviceId || !verify(null, manifestSigningBytes(manifest), key, Buffer.from(sig.sig, 'base64url'))) {
          return fail('unauthorized', 'bad manifest signature');
        }
        const core = manifest.layers.core;
        const all = [manifest.layers.ui, core.src, ...Object.values(core.deps), ...Object.values(core.node.dists)].map((r) => r.hash);
        const missing = [...new Set(all)].filter((h) => !(o.have ?? []).includes(h) && !blobs.has(blobHex(h)));
        return ok({ build: { version: manifest.version, commit: manifest.commit, source: 'fast', publishedAt: '', manifest }, missing });
      }
      if (msg.method === 'updates.rollout') {
        const core = manifest!.layers.core;
        const all = [manifest!.layers.ui, core.src, ...Object.values(core.deps), ...Object.values(core.node.dists)];
        const absent = all.filter((r) => !(o.have ?? []).includes(r.hash) && !blobs.has(blobHex(r.hash)));
        if (absent.length) return fail('conflict', `layers missing: ${absent.length}`);
        return ok({ rollout: { id: 'r_1', version: msg.params.version, track: msg.params.track, state: 'running', canary: 'm_me', machines: [], startedAt: '' } });
      }
      return fail('not_found', `unknown method ${msg.method}`);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/ws/node`,
    calls,
    puts,
    blobs,
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => r());
      }),
  };
}

function setup(o: { mode?: 'ok' | 'old' | 'no-machines'; machines?: Partial<MachineInfo>[]; have?: (fx: ReturnType<typeof makeFixture>) => string[] } = {}) {
  const fx = makeFixture({ git: true });
  const keys = generateKeyPair();
  const cred: HubCredential = {
    version: 1,
    hubUrl: 'ws://placeholder/ws/node',
    deviceId: 'd_publisher',
    kind: 'node',
    machineId: 'm_me',
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    pairedAt: new Date().toISOString(),
  };
  const dataDir = `${fx.root}/data`;
  execFileSync('mkdir', ['-p', dataDir]);
  return { fx, cred, dataDir };
}

test('fastVersion, fleetPlatforms, signManifest', () => {
  const log = '# Changelog\n\n## Unreleased\n\n## v0.2.0 — 2026-12-01\n- x\n';
  assert.equal(fastVersion(log, 'a220b09ffff'), '0.2.1-fast.a220b09');
  assert.equal(fastVersion(log, '0123456789'), '0.2.1-fast.g0123456'); // no leading-zero numeric identifier
  assert.equal(fastVersion('# Changelog\n', 'abcdef01'), '0.1.0-fast.abcdef0');
  assert.deepEqual(fleetPlatforms([{ build: { version: '1', platform: 'linux-x64' } }, {}, { build: { version: '1', platform: 'darwin-arm64' } }, { build: { version: '1', platform: 'linux-x64' } }] as MachineInfo[]), ['darwin-arm64', 'linux-x64']);
  assert.equal(fleetPlatforms([{}] as MachineInfo[]), undefined);
  const keys = generateKeyPair();
  const m = { format: 1, version: '1.0.0', commit: 'c' } as unknown as UpdateManifest;
  const signed = signManifest(m, { deviceId: 'd_x', privateKey: keys.privateKey });
  assert.equal(signed.signature!.keyId, 'd_x');
  assert.ok(verify(null, manifestSigningBytes(signed), createPublicKey({ key: { ...keys.publicKey }, format: 'jwk' }), Buffer.from(signed.signature!.sig, 'base64url')));
});

test('checkTree refuses a dirty tree and a HEAD that is not origin/dev', () => {
  const { fx } = setup();
  try {
    assert.match(checkTree(fx.repo, { noFetch: true }), /^[0-9a-f]{40}$/);
    writeFileSync(`${fx.repo}/packages/core/src/index.ts`, 'changed\n');
    assert.throws(() => checkTree(fx.repo, { noFetch: true }), /only publishes merged code[\s\S]*index\.ts/);
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'local'], { cwd: fx.repo });
    assert.throws(() => checkTree(fx.repo, { noFetch: true }), /only publishes origin\/dev; HEAD is/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('publish: platforms from the hub, signed manifest, only missing blobs uploaded, rollout on dev-fast', async () => {
  const { fx, cred, dataDir } = setup();
  const hub = await fakeHub(cred, {
    machines: [{ build: { version: '0.2.0', platform: 'linux-arm64' } }, { build: { version: '0.2.0', platform: 'darwin-arm64' } }, {}],
  });
  try {
    saveCredential(dataDir, { ...cred, hubUrl: hub.url });
    const r = await publish({ repo: fx.repo, dataDir, noFetch: true, bundle: fx.opts(), log: () => {} });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.repo, encoding: 'utf8' }).trim();
    assert.equal(r.version, `0.2.1-fast.${head.slice(0, 7)}`);
    assert.deepEqual(r.platforms, ['darwin-arm64', 'linux-arm64']);
    assert.deepEqual(hub.calls.map((c) => c.method), ['machines.list', 'updates.publish', 'updates.rollout']);
    const sent = hub.calls[1]!.params.manifest as UpdateManifest;
    assert.equal(sent.commit, head);
    assert.equal(sent.version, r.version);
    assert.deepEqual(sent.provenance.source, 'fast');
    assert.equal(sent.provenance.machineId, 'm_me');
    assert.equal(sent.provenance.deviceId, 'd_publisher');
    assert.equal(sent.signature!.keyId, 'd_publisher');
    assert.deepEqual(hub.calls[2]!.params, { version: r.version, track: 'dev-fast' });
    assert.equal(r.rollout?.id, 'r_1');
    assert.equal(hub.puts.length, 6); // ui, src, 2 × deps, 2 × node
    assert.deepEqual(r.uploaded.map(blobHex).sort(), [...hub.puts].sort());

    // Published again with the layers in place: nothing is uploaded.
    hub.calls.length = 0;
    hub.puts.length = 0;
    const again = await publish({ repo: fx.repo, dataDir, noFetch: true, platforms: ['darwin-arm64'], bundle: fx.opts(), log: () => {} });
    assert.deepEqual(hub.calls.map((c) => c.method), ['updates.publish', 'updates.rollout']); // --platforms skips machines.list
    assert.deepEqual(again.uploaded, []);
    assert.deepEqual(hub.puts, []);
  } finally {
    await hub.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('publish: --dry-run needs no hub or credential; a hub without fleet updates gets a clear message', async () => {
  const { fx, cred, dataDir } = setup();
  try {
    const dry = await publish({ repo: fx.repo, dataDir, dryRun: true, noFetch: true, bundle: fx.opts({ node: false }), log: () => {} });
    assert.equal(Object.keys(dry.bundle.manifest.layers.core.deps).length, 6);
    assert.equal(dry.bundle.manifest.signature, undefined);
    await assert.rejects(publish({ repo: fx.repo, dataDir, noFetch: true, bundle: fx.opts(), log: () => {} }), /isn't paired with a hub/);

    const old = await fakeHub(cred, { mode: 'old' });
    saveCredential(dataDir, { ...cred, hubUrl: old.url });
    await assert.rejects(publish({ repo: fx.repo, dataDir, noFetch: true, platforms: ['linux-x64'], bundle: fx.opts({ node: false }), log: () => {} }), /doesn't support fleet updates yet \(updates\.publish/);
    await old.close();

    const strict = await fakeHub(cred, { mode: 'no-machines' });
    saveCredential(dataDir, { ...cred, hubUrl: strict.url });
    await assert.rejects(publish({ repo: fx.repo, dataDir, noFetch: true, platforms: ['linux-x64'], bundle: fx.opts({ node: false }), log: () => {} }), /doesn't let this machine publish builds[\s\S]*publishers list/);
    await strict.close();
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('skipReason: helper sessions, an unchanged commit and docs-only changes skip; app changes publish', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bizzi-skip-'));
  const repo = join(dir, 'repo');
  const data = join(dir, 'data');
  try {
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
    const commitFile = (rel: string): string => {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      writeFileSync(join(repo, rel), `${rel} ${Math.random()}\n`);
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', rel);
      return git('rev-parse', 'HEAD');
    };
    mkdirSync(repo, { recursive: true });
    git('init', '-q');
    const first = commitFile('packages/core/src/a.ts');

    // Nothing published yet from this machine: go ahead.
    assert.equal(skipReason({ repo, dataDir: data, commit: first, env: {} }), undefined);
    // A helper session never publishes.
    assert.match(skipReason({ repo, dataDir: data, commit: first, env: { BIZZI_PARENT_SESSION_ID: 's_parent' } }) ?? '', /helper session/);

    writeLastPublished(data, { commit: first, version: '0.2.1-fast.aaaaaaa', at: '' });
    assert.deepEqual(readLastPublished(data)?.commit, first);
    assert.match(skipReason({ repo, dataDir: data, commit: first, env: {} }) ?? '', /already published/);

    const docs = commitFile('docs/notes.md');
    commitFile('packages/core/test/a.test.ts');
    const tests = git('rev-parse', 'HEAD');
    assert.match(skipReason({ repo, dataDir: data, commit: docs, env: {} }) ?? '', /nothing the app runs changed/);
    assert.match(skipReason({ repo, dataDir: data, commit: tests, env: {} }) ?? '', /2 file\(s\)/);

    const app = commitFile('packages/ui/src/b.tsx');
    assert.equal(skipReason({ repo, dataDir: data, commit: app, env: {} }), undefined);

    // A last commit this clone doesn't have: publish rather than guess.
    writeLastPublished(data, { commit: 'f'.repeat(40), version: 'x', at: '' });
    assert.equal(skipReason({ repo, dataDir: data, commit: app, env: {} }), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
