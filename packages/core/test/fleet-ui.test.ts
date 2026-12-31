// The core's side of the desktop ui layers (fleet/ui-layer.ts), against the app's own store
// (apps/desktop/src/ui-layer/store.ts) so the two keep agreeing on the files.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { UiLayerStore } from '../../../apps/desktop/src/ui-layer/store.ts';
import { packLayer } from '../../../scripts/release/tar.ts';
import { DesktopUiLayers } from '../src/index.ts';

function setup(t: { after: (fn: () => void) => void }): { dir: string; id: string; tar: string; store: UiLayerStore } {
  const dir = mkdtempSync(join(tmpdir(), 'bizzi-fleet-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { bytes } = packLayer([
    { path: 'index.html', mode: 0o644, data: Buffer.from('<!doctype html>') },
    { path: 'assets/app.js', mode: 0o644, data: Buffer.from('1') },
  ]);
  const tar = join(dir, 'ui.tar.gz');
  writeFileSync(tar, bytes);
  const id = createHash('sha256').update(bytes).digest('hex');
  return { dir, id, tar, store: new UiLayerStore({ dataDir: dir, shellApi: 1, appVersion: '1.0.0' }) };
}

/** The app's side: consume request.json as UiLayerHost does, then maybe fail the ui like a load that never came up. */
function fakeApp(store: UiLayerStore, fail?: string): () => void {
  const timer = setInterval(() => {
    const req = store.takeRequest();
    if (req?.action !== 'activate') return;
    try {
      store.activate(req.id);
      if (fail) setTimeout(() => store.fail(req.id, fail), 50);
    } catch {
      // refused: the app only logs it
    }
  }, 20);
  return () => clearInterval(timer);
}

test('a staged ui is one the app can serve, and the app switches to it on request', async (t) => {
  const { dir, id, tar, store } = setup(t);
  const layers = new DesktopUiLayers(dir, { pollMs: 20 });
  assert.equal(layers.isStaged(id), false);
  await layers.stage(id, tar, 1);
  assert.equal(layers.isStaged(id), true);
  assert.deepEqual(store.staged(id), { id, shellApi: 1 }, "the app's store sees it staged");
  assert.ok(existsSync(join(dir, 'ui', id, 'assets', 'app.js')));

  t.after(fakeApp(store));
  assert.deepEqual(await layers.activate(id, 300), { outcome: 'active' });
  assert.equal(store.readState().current?.id, id);
  assert.equal(existsSync(join(dir, 'ui', 'request.json')), false);
});

test("a ui that doesn't load, one the app refuses, and no app at all", async (t) => {
  const { dir, id, tar, store } = setup(t);
  const layers = new DesktopUiLayers(dir, { pollMs: 20 });

  // No app running: the request waits for it.
  await layers.stage(id, tar, 1);
  assert.deepEqual(await layers.activate(id, 100), { outcome: 'pending' });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'ui', 'request.json'), 'utf8')), { action: 'activate', id });

  // The app takes it, then the ui fails its trial: the reason comes back.
  const stop = fakeApp(store, 'the page did not come up within 20 s');
  const r = await layers.activate(id, 2000);
  stop();
  assert.deepEqual(r, { outcome: 'failed', reason: 'the page did not come up within 20 s' });
  assert.equal(store.readState().current, null);

  // A ui that needs a newer shell: the app refuses it (and only logs that).
  const strict = new UiLayerStore({ dataDir: dir, shellApi: 0, appVersion: '1.0.0' });
  t.after(fakeApp(strict));
  const refused = await layers.activate(id, 200);
  assert.equal(refused.outcome, 'failed');
});

test('a ui the app holds because it is updating itself answers at once', async (t) => {
  const { dir, id, tar, store } = setup(t);
  const layers = new DesktopUiLayers(dir, { pollMs: 20 });
  await layers.stage(id, tar, 1);
  const app = setInterval(() => {
    const req = store.takeRequest();
    if (req?.action === 'activate') store.hold(req.id, '1.1.0');
  }, 20);
  t.after(() => clearInterval(app));
  assert.deepEqual(await layers.activate(id, 5000), { outcome: 'held', version: '1.1.0' });
});

test('a layer without index.html is not staged', async (t) => {
  const { dir } = setup(t);
  const { bytes } = packLayer([{ path: 'other.html', mode: 0o644, data: Buffer.from('x') }]);
  const tar = join(dir, 'bad.tar.gz');
  writeFileSync(tar, bytes);
  const id = createHash('sha256').update(bytes).digest('hex');
  const layers = new DesktopUiLayers(dir);
  await assert.rejects(layers.stage(id, tar, 1), /no index\.html/);
  assert.equal(layers.isStaged(id), false);
  assert.equal(existsSync(join(dir, 'ui', id)), false);
});
