import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PROTOCOL_VERSION } from '@bizzi/protocol';
import WebSocket from 'ws';
import { uiCsp } from '../src/server.ts';
import { makeHub, pairDevice, setupCode, tempDir, TestClient, tokenFor } from './helpers.ts';

function closedOf(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}

test('an unauthenticated socket that sends too much is dropped; an authenticated one is not', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const hub = await makeHub(dir.path);
  t.after(() => hub.close());

  for (const url of [hub.clientUrl, hub.nodeUrl]) {
    const ws = new WebSocket(url);
    await new Promise((r) => ws.once('open', r));
    const closed = closedOf(ws);
    ws.send('x'.repeat(1024 * 1024));
    assert.equal(await closed, 1006, `${url}: dropped without a close frame`);
  }

  const owner = await pairDevice(hub, setupCode(hub));
  const c = await TestClient.connect(hub.clientUrl, await tokenFor(hub, owner));
  t.after(() => c.close());
  const big = await c.request('theme.save', { theme: { id: 'big', name: 'x'.repeat(256 * 1024) } });
  assert.ok(big.result !== undefined || big.error?.code !== undefined, 'a large request after hello gets an answer');
  assert.equal(c.ws.readyState, WebSocket.OPEN);
});

test('caps how many unauthenticated sockets one client may hold open', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const hub = await makeHub(dir.path);
  t.after(() => hub.close());

  const open: WebSocket[] = [];
  for (let i = 0; i < 16; i++) {
    const ws = new WebSocket(hub.clientUrl);
    await new Promise((r) => ws.once('open', r));
    open.push(ws);
  }
  const refused = new WebSocket(hub.clientUrl);
  const status = await new Promise<number>((resolve) => refused.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)));
  assert.equal(status, 503);

  // Authenticating frees the slot.
  const owner = await pairDevice(hub, setupCode(hub));
  const token = await tokenFor(hub, owner);
  open[0]!.send(JSON.stringify({ id: '1', method: 'hello', params: { protocol: PROTOCOL_VERSION, client: { name: 'x', version: '0' }, token } }));
  await new Promise((r) => open[0]!.once('message', r));
  const next = new WebSocket(hub.clientUrl);
  await new Promise((resolve, reject) => {
    next.once('open', resolve);
    next.once('unexpected-response', () => reject(new Error('still refused after a socket authenticated')));
  });
  for (const w of [...open, next]) w.terminate();
});

test('the web UI is served with a strict CSP; health does not reveal the version', async (t) => {
  const dir = tempDir();
  const ui = tempDir('bizzi-hub-ui-');
  t.after(() => {
    dir.cleanup();
    ui.cleanup();
  });
  writeFileSync(join(ui.path, 'index.html'), '<!doctype html><title>bizzi</title>');
  const hub = await makeHub(dir.path, { uiDir: ui.path, publicUrl: 'https://bizzi.example.com' });
  t.after(() => hub.close());

  const res = await fetch(`${hub.url}/`);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.match(csp, /connect-src 'self' wss:\/\/bizzi\.example\.com;/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  assert.equal((await fetch(`${hub.url}/%E0%A4%A`)).status, 400, 'a malformed escape is a bad request, not a server error');

  const health = (await (await fetch(`${hub.url}/healthz`)).json()) as Record<string, unknown>;
  assert.deepEqual(health, { ok: true, role: 'hub' });

  assert.match(uiCsp('http://127.0.0.1:7777'), /connect-src 'self' ws:\/\/127\.0\.0\.1:7777;/);
});
