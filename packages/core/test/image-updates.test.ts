import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { MANUAL_IMAGE_UPDATE_COMMAND, holdUpdaterEnv, imageUpdateResult, requestImageUpdate, updaterStatus } from '../src/index.ts';

const TOKEN = 't'.repeat(40);
let server: Server;
let url: string;
const seen: Array<{ method: string; path: string; auth?: string; body: string }> = [];

before(async () => {
  // Stands in for bizzi-updater (its own tests cover the real server).
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method!, path: req.url!, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body });
      const json = (status: number, b: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: { code: 'unauthorized', message: 'missing or wrong updater token' } });
      if (req.url === '/v1/status') return json(200, { updater: { version: '1', project: 'bizzi', services: ['node', 'hub'], busy: false }, containers: [], missing: [], leftovers: [], lastUpdate: null });
      if (req.url === '/v1/update') return json(202, { id: 'u_1', state: 'running', request: JSON.parse(body), startedAt: 'now', services: [] });
      if (req.url === '/v1/updates/u_1') return json(200, { id: 'u_1', state: 'succeeded', request: {}, startedAt: 'now', services: [] });
      json(404, { error: { code: 'not-found', message: 'no such update' } });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

test('without BIZZI_UPDATER_URL the helpers say so and give the manual command', async () => {
  const s = await updaterStatus({ env: {} });
  assert.deepEqual(s, { configured: false, reason: 'BIZZI_UPDATER_URL is not set (no bizzi-updater sidecar)', command: MANUAL_IMAGE_UPDATE_COMMAND });
  assert.equal(MANUAL_IMAGE_UPDATE_COMMAND, 'docker compose pull && docker compose up -d');
  const u = await requestImageUpdate({ tag: 'dev' }, { env: { BIZZI_UPDATER_URL: url } });
  assert.equal(u.configured, false);
  assert.match((u as { reason: string }).reason, /BIZZI_UPDATER_TOKEN/);
  assert.equal(seen.length, 0);
});

test('with an updater: status, request and result go to it with the token', async () => {
  const env = { BIZZI_UPDATER_URL: `${url}/`, BIZZI_UPDATER_TOKEN: TOKEN };
  const s = await updaterStatus({ env });
  assert.ok(s.configured && s.ok);
  assert.equal(s.status.updater.project, 'bizzi');
  const u = await requestImageUpdate({ tag: 'dev', minImageLevel: 2 }, { env });
  assert.ok(u.configured && u.ok);
  assert.equal(u.operation.id, 'u_1');
  assert.deepEqual(JSON.parse(seen.at(-1)!.body), { tag: 'dev', minImageLevel: 2 });
  assert.equal(seen.at(-1)!.auth, `Bearer ${TOKEN}`);
  const r = await imageUpdateResult('u_1', { env });
  assert.ok(r.configured && r.ok && r.operation.state === 'succeeded');
});

test('a wrong token or an unreachable updater comes back as a failure, not a throw', async () => {
  const wrong = await updaterStatus({ env: { BIZZI_UPDATER_URL: url, BIZZI_UPDATER_TOKEN: 'nope' } });
  assert.ok(wrong.configured && !wrong.ok);
  assert.equal(wrong.status, 401);
  assert.equal(wrong.code, 'unauthorized');
  const gone = await requestImageUpdate({}, { env: { BIZZI_UPDATER_URL: 'http://127.0.0.1:1', BIZZI_UPDATER_TOKEN: TOKEN }, timeoutMs: 2000 });
  assert.ok(gone.configured && !gone.ok);
  assert.equal(gone.status, 0);
  assert.equal(gone.command, MANUAL_IMAGE_UPDATE_COMMAND);
});

test('holdUpdaterEnv takes the token out of the environment agents inherit and keeps it for the helpers', async () => {
  const env: NodeJS.ProcessEnv = { BIZZI_UPDATER_URL: url, BIZZI_UPDATER_TOKEN: TOKEN, PATH: '/bin' };
  assert.equal(holdUpdaterEnv(env), true);
  assert.deepEqual(env, { PATH: '/bin' });
  const s = await updaterStatus();
  assert.ok(s.configured && s.ok);
});
