import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { extractTarGz } from '../src/ui-layer/tar.ts';
import { UI_REQUEST_FILE, UiLayerError, UiLayerStore, normalizeUiId, parseRequest } from '../src/ui-layer/store.ts';
import { UiLayerHost } from '../src/ui-layer/host.ts';

// --- a tiny tar writer for fixtures (ustar, PAX for long names, like scripts/release/tar.ts) ---------

type Entry = { path: string; data?: string; type?: string; link?: string };

function header(name: string, size: number, type: string, link = '', prefix = ''): Buffer {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, 'utf8');
  b.write('0000644\0', 100, 8, 'ascii');
  b.write('0000000\0', 108, 8, 'ascii');
  b.write('0000000\0', 116, 8, 'ascii');
  b.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  b.write('00000000000\0', 136, 12, 'ascii');
  b.write(type, 156, 1, 'ascii');
  b.write(link, 157, 100, 'utf8');
  b.write('ustar\0', 257, 6, 'ascii');
  b.write('00', 263, 2, 'ascii');
  b.write(prefix, 345, 155, 'utf8');
  b.fill(0x20, 148, 156);
  let sum = 0;
  for (const x of b) sum += x;
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return b;
}

const pad = (d: Buffer): Buffer => (d.length % 512 ? Buffer.concat([d, Buffer.alloc(512 - (d.length % 512))]) : d);

function tarGz(entries: Entry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    let name = e.path;
    if (Buffer.byteLength(name) > 100) {
      const rec = ` path=${name}\n`;
      let len = rec.length + 2;
      while (String(len).length + rec.length !== len) len++;
      const body = Buffer.from(`${len}${rec}`);
      chunks.push(header('PaxHeader', body.length, 'x'), pad(body));
      name = name.slice(-100);
    }
    chunks.push(header(name, e.type === '2' || e.type === '5' ? 0 : data.length, e.type ?? '0', e.link ?? ''));
    if (data.length && (e.type ?? '0') === '0') chunks.push(pad(data));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

const UI_FILES: Entry[] = [
  { path: 'index.html', data: '<!doctype html><div id="root"></div>' },
  { path: 'assets/index-abc.js', data: 'console.log(1)' },
];

function tmp(t: { after: (fn: () => void) => void }): string {
  const d = mkdtempSync(join(tmpdir(), 'bizzi-ui-layer-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** Writes the layer as a file and returns its path and id. */
function layer(dir: string, entries: Entry[] = UI_FILES, salt = ''): { file: string; id: string } {
  const withSalt = salt ? [...entries, { path: 'salt.txt', data: salt }] : entries;
  const bytes = tarGz(withSalt);
  const id = createHash('sha256').update(bytes).digest('hex');
  const file = join(dir, `${id}.tar.gz`);
  writeFileSync(file, bytes);
  return { file, id };
}

function store(dataDir: string, o: { shellApi?: number; appVersion?: string } = {}): UiLayerStore {
  return new UiLayerStore({ dataDir, shellApi: o.shellApi ?? 1, appVersion: o.appVersion ?? '0.2.1' });
}

// --- tar --------------------------------------------------------------------------------------------

test('extractTarGz unpacks files, ./ prefixes, directories and PAX long names', (t) => {
  const d = tmp(t);
  const long = `assets/${'x'.repeat(120)}.js`;
  const r = extractTarGz(tarGz([{ path: './', type: '5' }, { path: './index.html', data: 'hi' }, { path: 'a/b/', type: '5' }, { path: long, data: 'long' }]), join(d, 'out'));
  assert.equal(r.files, 2);
  assert.equal(readFileSync(join(d, 'out', 'index.html'), 'utf8'), 'hi');
  assert.ok(existsSync(join(d, 'out', 'a', 'b')));
  assert.equal(readFileSync(join(d, 'out', long), 'utf8'), 'long');
});

test('extractTarGz refuses paths outside the target, links and bad checksums', (t) => {
  const d = tmp(t);
  assert.throws(() => extractTarGz(tarGz([{ path: '../evil', data: 'x' }]), join(d, 'a')), /unsafe path/);
  assert.throws(() => extractTarGz(tarGz([{ path: '/etc/evil', data: 'x' }]), join(d, 'b')), /absolute path/);
  assert.throws(() => extractTarGz(tarGz([{ path: 'link', type: '2', link: '/etc/passwd' }]), join(d, 'c')), /unsupported tar entry type '2'/);
  const raw = tarGz([{ path: 'index.html', data: 'x' }]);
  const tar = gunzipSync(raw);
  tar[0] = 'j'.charCodeAt(0); // name changed, checksum not
  assert.throws(() => extractTarGz(gzipSync(tar), join(d, 'd')), /checksum/);
  assert.ok(!existsSync(join(d, '..', 'evil')));
});

// --- store ------------------------------------------------------------------------------------------

test('normalizeUiId and parseRequest', () => {
  const hex = 'a'.repeat(64);
  assert.equal(normalizeUiId(`sha256:${hex}`), hex);
  assert.equal(normalizeUiId(hex), hex);
  assert.equal(normalizeUiId('abc'), null);
  assert.equal(normalizeUiId('../../x'), null);
  assert.deepEqual(parseRequest({ action: 'activate', id: `sha256:${hex}` }), { action: 'activate', id: hex });
  assert.deepEqual(parseRequest({ action: 'revert' }), { action: 'revert' });
  assert.equal(parseRequest({ action: 'activate', id: 'nope' }), null);
  assert.equal(parseRequest({ action: 'rm -rf' }), null);
});

test('stageUi verifies the hash, needs index.html and writes .complete last', (t) => {
  const d = tmp(t);
  const s = store(join(d, 'data'));
  const { file, id } = layer(d);
  const ref = s.stageUi(`sha256:${id}`, file, { shellApi: 1 });
  assert.deepEqual(ref, { id, shellApi: 1 });
  assert.equal(readFileSync(join(s.dirOf(id), 'index.html'), 'utf8'), '<!doctype html><div id="root"></div>');
  assert.equal(JSON.parse(readFileSync(join(s.dirOf(id), '.complete'), 'utf8')).shellApi, 1);
  assert.deepEqual(s.staged(id), { id, shellApi: 1 });
  // Again: nothing to do.
  assert.deepEqual(s.stageUi(id, file), { id, shellApi: 1 });

  const other = layer(d, UI_FILES, 'other');
  assert.throws(() => s.stageUi(id.replace(/^./, id[0] === 'a' ? 'b' : 'a'), other.file), (e: unknown) => e instanceof UiLayerError && e.code === 'hash-mismatch');

  const noIndex = layer(d, [{ path: 'assets/x.js', data: '1' }]);
  assert.throws(() => s.stageUi(noIndex.id, noIndex.file), (e: unknown) => e instanceof UiLayerError && e.code === 'invalid-layer');
  assert.equal(s.staged(noIndex.id), null);
  assert.deepEqual(readdirSync(s.root).filter((n) => n.includes('.tmp-')), [], 'no temp dirs left behind');

  const evil = layer(d, [{ path: 'index.html', data: 'x' }, { path: '../../escape', data: 'x' }]);
  assert.throws(() => s.stageUi(evil.id, evil.file), (e: unknown) => e instanceof UiLayerError && e.code === 'invalid-layer');
  assert.ok(!existsSync(join(d, 'escape')));
});

test('a half-staged dir (no .complete) is not staged and is replaced by the next stage', (t) => {
  const d = tmp(t);
  const s = store(join(d, 'data'));
  const { file, id } = layer(d);
  mkdirSync(s.dirOf(id), { recursive: true });
  writeFileSync(join(s.dirOf(id), 'index.html'), 'partial');
  assert.equal(s.staged(id), null);
  assert.throws(() => s.activate(id), (e: unknown) => e instanceof UiLayerError && e.code === 'not-staged');
  s.stageUi(id, file);
  assert.equal(readFileSync(join(s.dirOf(id), 'index.html'), 'utf8'), '<!doctype html><div id="root"></div>');
});

test('activate keeps the previous ui, revert goes back, and shellApi gates activation', (t) => {
  const d = tmp(t);
  const s = store(join(d, 'data'), { shellApi: 2 });
  const a = layer(d, UI_FILES, 'a');
  const b = layer(d, UI_FILES, 'b');
  const c = layer(d, UI_FILES, 'c');
  s.stageUi(a.id, a.file, { shellApi: 1 });
  s.stageUi(b.id, b.file, { shellApi: 2 });
  s.stageUi(c.id, c.file, { shellApi: 3 });

  assert.equal(s.resolve(), null, 'bundled until something is active');
  let st = s.activate(a.id);
  assert.deepEqual(st.current, { id: a.id, shellApi: 1 });
  assert.equal(st.previous, null);
  assert.equal(st.appVersion, '0.2.1');
  st = s.activate(b.id);
  assert.deepEqual([st.current?.id, st.previous?.id], [b.id, a.id]);

  assert.throws(() => s.activate(c.id), (e: unknown) => e instanceof UiLayerError && e.code === 'needs-shell');
  assert.equal(s.readState().current?.id, b.id, 'a refused activation changes nothing');

  st = s.revert();
  assert.deepEqual([st.current?.id, st.previous], [a.id, null]);
  st = s.revert();
  assert.equal(st.current, null, 'reverting with no previous goes to the bundled ui');
});

test('prune keeps current and previous and drops old staging dirs', (t) => {
  const d = tmp(t);
  const s = store(join(d, 'data'));
  const ids = ['a', 'b', 'c'].map((x) => layer(d, UI_FILES, x));
  for (const l of ids) s.stageUi(l.id, l.file);
  s.activate(ids[0]!.id);
  s.activate(ids[1]!.id);
  const fresh = join(s.root, `${ids[2]!.id}.tmp-1-x`);
  const stale = join(s.root, `${ids[2]!.id}.tmp-2-y`);
  mkdirSync(fresh);
  mkdirSync(stale);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(stale, old, old);
  writeFileSync(join(s.root, 'unrelated.txt'), 'keep');
  const removed = s.prune().sort();
  assert.deepEqual(removed, [ids[2]!.id, `${ids[2]!.id}.tmp-2-y`].sort());
  assert.ok(existsSync(s.dirOf(ids[0]!.id)) && existsSync(s.dirOf(ids[1]!.id)) && existsSync(fresh));
  assert.ok(existsSync(join(s.root, 'state.json')) && existsSync(join(s.root, 'unrelated.txt')));
});

test('resolve falls back when the active dir lost index.html, and after an app update', (t) => {
  const d = tmp(t);
  const data = join(d, 'data');
  const s = store(data);
  const a = layer(d, UI_FILES, 'a');
  s.stageUi(a.id, a.file);
  s.activate(a.id);
  assert.equal(s.resolve()?.id, a.id);
  assert.equal(store(data, { appVersion: '0.2.2' }).resolve(), null, 'a new app serves its own ui');
  assert.equal(s.readState().current, null);
  assert.equal(s.readState().lastFailure, null, 'an app update is not a failure');

  s.activate(a.id);
  rmSync(join(s.dirOf(a.id), 'index.html'));
  assert.equal(s.resolve(), null);
  const st = s.readState();
  assert.equal(st.current, null);
  assert.equal(st.lastFailure?.id, a.id);
  assert.match(st.lastFailure?.reason ?? '', /not staged/);
});

test('takeRequest consumes request.json, leaves a half-written one alone', (t) => {
  const d = tmp(t);
  const s = store(join(d, 'data'));
  mkdirSync(s.root, { recursive: true });
  const file = join(s.root, UI_REQUEST_FILE);
  assert.equal(s.takeRequest(), null);
  writeFileSync(file, '{"action":"rev');
  assert.equal(s.takeRequest(), null);
  assert.ok(existsSync(file));
  writeFileSync(file, '{"action":"revert"}');
  assert.deepEqual(s.takeRequest(), { action: 'revert' });
  assert.ok(!existsSync(file));
});

// --- host -------------------------------------------------------------------------------------------

function host(t: { after: (fn: () => void) => void }, o: { shellApi?: number } = {}) {
  const d = tmp(t);
  const data = join(d, 'data');
  const bundled = join(d, 'bundled');
  mkdirSync(bundled);
  writeFileSync(join(bundled, 'index.html'), 'bundled');
  const s = store(data, o);
  const reloads: number[] = [];
  const logs: string[] = [];
  const changes: (string | null)[] = [];
  const timers = new Map<number, () => void>();
  let next = 1;
  const mk = (over: { appUpdateTo?: () => string | null } = {}) =>
    new UiLayerHost({
      ...over,
      store: s,
      bundledDir: bundled,
      reloadWindow: () => reloads.push(1),
      log: (_level, msg) => logs.push(msg),
      onChange: (active) => changes.push(active?.id ?? null),
      readyTimeoutMs: 1000,
      setTimer: (fn) => {
        const id = next++;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (id) => timers.delete(id as number),
    });
  const fire = () => {
    const fns = [...timers.values()];
    timers.clear();
    for (const f of fns) f();
  };
  return { d, s, bundled, reloads, logs, changes, timers, fire, mk };
}

test('host: activate serves the new dir and reloads the window; revert goes back', (t) => {
  const h = host(t);
  const a = layer(h.d, UI_FILES, 'a');
  const ui = h.mk();
  assert.equal(ui.serveDir(), h.bundled);
  assert.equal(ui.activeUiId(), null);
  ui.stageUi(`sha256:${a.id}`, a.file, { shellApi: 1 });
  ui.activateUi(a.id);
  assert.equal(ui.serveDir(), h.s.dirOf(a.id));
  assert.equal(ui.activeUiId(), a.id);
  assert.equal(h.reloads.length, 1);
  assert.deepEqual(h.changes, [a.id]);
  ui.activateUi(a.id);
  assert.equal(h.reloads.length, 1, 'activating the active ui again does nothing');
  ui.revertUi();
  assert.equal(ui.serveDir(), h.bundled);
  assert.equal(h.reloads.length, 2);
  // A new host (the next launch) picks up the state.
  ui.activateUi(a.id);
  assert.equal(h.mk().activeUiId(), a.id);
});

test('host: a ui that needs a newer shell is never activated', (t) => {
  const h = host(t, { shellApi: 1 });
  const a = layer(h.d, UI_FILES, 'a');
  const ui = h.mk();
  ui.stageUi(a.id, a.file, { shellApi: 2 });
  assert.throws(() => ui.activateUi(a.id), (e: unknown) => e instanceof UiLayerError && e.code === 'needs-shell');
  assert.equal(ui.serveDir(), h.bundled);
  assert.equal(h.reloads.length, 0);
});

test('host: a downloaded ui that never calls a bridge hook falls back to the bundled ui', (t) => {
  const h = host(t);
  const a = layer(h.d, UI_FILES, 'a');
  const ui = h.mk();
  ui.stageUi(a.id, a.file);
  ui.activateUi(a.id);
  ui.pageLoadStarted();
  assert.equal(h.timers.size, 1);
  h.fire();
  assert.equal(ui.serveDir(), h.bundled);
  assert.equal(h.reloads.length, 2, 'activate, then the fallback');
  const st = h.s.readState();
  assert.equal(st.current, null);
  assert.equal(st.lastFailure?.id, a.id);
  assert.match(st.lastFailure?.reason ?? '', /didn't start within 1 s/);
  assert.deepEqual(h.changes, [a.id, null]);
  // The bundled ui is never on trial.
  ui.pageLoadStarted();
  assert.equal(h.timers.size, 0);
  assert.equal(ui.pageFailed('crash'), false, 'the window recovers on its own');
  assert.equal(h.reloads.length, 2);
});

test('host: a ui that comes up stays; failures after that are not its doing', (t) => {
  const h = host(t);
  const a = layer(h.d, UI_FILES, 'a');
  const ui = h.mk();
  ui.stageUi(a.id, a.file);
  ui.activateUi(a.id);
  ui.pageLoadStarted();
  ui.pageReady();
  assert.equal(h.timers.size, 0);
  assert.equal(ui.pageFailed('renderer crashed (exit 1)'), false, 'left to the window to reload');
  assert.equal(ui.activeUiId(), a.id);
  assert.equal(h.s.readState().lastFailure, null);
});

test('host: a load failure or renderer crash during the trial falls back', (t) => {
  const h = host(t);
  const a = layer(h.d, UI_FILES, 'a');
  const ui = h.mk();
  ui.stageUi(a.id, a.file);
  ui.activateUi(a.id);
  ui.pageLoadStarted();
  assert.equal(ui.pageFailed('renderer crashed (exit 11)'), true, 'it fell back and reloaded');
  assert.equal(ui.activeUiId(), null);
  assert.equal(h.s.readState().lastFailure?.reason, 'renderer crashed (exit 11)');
  // previous is kept for a later revert by the update client.
  const b = layer(h.d, UI_FILES, 'b');
  ui.stageUi(b.id, b.file);
  ui.activateUi(b.id);
  assert.equal(ui.activeUiId(), b.id);
});

test('host: an active dir that vanished falls back at the next load without a reload loop', (t) => {
  const h = host(t);
  const a = layer(h.d, UI_FILES, 'a');
  const ui = h.mk();
  ui.stageUi(a.id, a.file);
  ui.activateUi(a.id);
  rmSync(h.s.dirOf(a.id), { recursive: true });
  ui.pageLoadStarted();
  assert.equal(ui.serveDir(), h.bundled, 'the load that just started is served the bundled ui');
  assert.equal(h.reloads.length, 1, 'no extra reload');
  assert.equal(h.s.readState().lastFailure?.id, a.id);
  assert.equal(h.mk().activeUiId(), null);
});

test('host: request.json activates or reverts; refusals are logged', (t) => {
  const h = host(t, { shellApi: 1 });
  const a = layer(h.d, UI_FILES, 'a');
  const b = layer(h.d, UI_FILES, 'b');
  const ui = h.mk();
  ui.stageUi(a.id, a.file);
  ui.stageUi(b.id, b.file, { shellApi: 5 });
  mkdirSync(ui.root, { recursive: true });
  writeFileSync(join(ui.root, UI_REQUEST_FILE), JSON.stringify({ action: 'activate', id: `sha256:${a.id}` }));
  ui.checkRequest();
  assert.equal(ui.activeUiId(), a.id);
  writeFileSync(join(ui.root, UI_REQUEST_FILE), JSON.stringify({ action: 'activate', id: b.id }));
  ui.checkRequest();
  assert.equal(ui.activeUiId(), a.id);
  assert.ok(h.logs.includes('ui layer request refused'));
  writeFileSync(join(ui.root, UI_REQUEST_FILE), JSON.stringify({ action: 'revert' }));
  ui.checkRequest();
  assert.equal(ui.activeUiId(), null);
});

test('host: a ui the app is about to bring itself is held, and shown only if that update fails', (t) => {
  const h = host(t);
  const a = layer(h.d, UI_FILES, 'a');
  let to: string | null = '9.0.0';
  const ui = h.mk({ appUpdateTo: () => to });
  ui.stageUi(a.id, a.file);
  const ask = () => {
    writeFileSync(join(ui.root, UI_REQUEST_FILE), JSON.stringify({ action: 'activate', id: a.id }));
    ui.checkRequest();
  };
  ask();
  assert.equal(h.reloads.length, 0, 'the window stays as it is');
  assert.equal(ui.activeUiId(), null);
  assert.deepEqual(h.s.readState().held, { id: a.id, version: '9.0.0' });
  assert.deepEqual(ui.pruneUis(), [], 'a held ui is kept');

  // The app's update failed.
  to = null;
  ui.releaseHeld();
  assert.equal(ui.activeUiId(), a.id);
  assert.equal(h.reloads.length, 1);
  assert.equal(h.s.readState().held, undefined);
  ui.releaseHeld();
  assert.equal(h.reloads.length, 1, 'nothing left to show');
  ui.revertUi();

  // Nobody said so: it shows after a while anyway.
  to = '9.0.0';
  ask();
  assert.equal(ui.activeUiId(), null);
  h.fire();
  assert.equal(ui.activeUiId(), a.id);
});

test('host: at launch a held ui is dropped by the app that brings it, and shown by one that never updated', (t) => {
  const h = host(t);
  const a = layer(h.d, UI_FILES, 'a');
  h.mk().stageUi(a.id, a.file);
  h.s.hold(a.id, '9.0.0');
  assert.equal(h.mk().activeUiId(), a.id, 'the update never happened');
  assert.equal(h.reloads.length, 0, 'there is no window yet');
  h.s.revert();

  h.s.hold(a.id, h.s.appVersion);
  assert.equal(h.mk().activeUiId(), null, 'the updated app shows its own');
  assert.equal(h.s.readState().held, undefined);
});
