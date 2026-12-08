// The native side of ui layers (BizziUiPlugin.java and friends) is covered by JUnit tests under
// android/app/src/test; these keep the TypeScript and Java halves in step and test the bridge facade.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NATIVE_API, createBizziNative } from '../src/bridge/bridge.ts';
import { createUiLayers, rootMounted, whenUiMounted } from '../src/bridge/ui.ts';
import type { BizziUiPlugin, NativeUiState } from '../src/bridge/ui.ts';
import { BRIDGE_FILE } from '../scripts/inject.ts';

const javaDir = fileURLToPath(new URL('../android/app/src/main/java/dev/bizzi/app/', import.meta.url));
const java = (name: string) => readFileSync(javaDir + name, 'utf8');
const HEX = 'ab'.repeat(32);

test('NATIVE_API matches BizziUiPlugin.NATIVE_API', () => {
  const m = /public static final int NATIVE_API = (\d+);/.exec(java('BizziUiPlugin.java'));
  assert.ok(m, 'NATIVE_API in BizziUiPlugin.java');
  assert.equal(Number(m[1]), NATIVE_API);
});

test('the Java bridge injector uses the same file name and marker as scripts/inject.ts', () => {
  const src = java('BridgeInjector.java');
  assert.match(src, new RegExp(`BRIDGE_FILE = "${BRIDGE_FILE.replace('.', '\\.')}"`));
  const inject = readFileSync(fileURLToPath(new URL('../scripts/inject.ts', import.meta.url)), 'utf8');
  const marker = /const MARKER = '([^']+)'/.exec(inject)?.[1];
  assert.ok(marker);
  assert.match(src, new RegExp(`MARKER = "${marker}"`));
});

test('MainActivity registers the plugin and prepares the launch before the Bridge starts', () => {
  const src = java('MainActivity.java');
  const reg = src.indexOf('registerPlugin(BizziUiPlugin.class)');
  const prep = src.indexOf('BizziUiPlugin.prepareLaunch(this)');
  const sup = src.indexOf('super.onCreate(');
  assert.ok(reg >= 0 && prep >= 0 && sup > reg && sup > prep);
});

function fakePlugin() {
  const calls: unknown[] = [];
  const state: NativeUiState = { shellApi: 1, active: null, current: null, previous: null, trial: false, lastFailure: null };
  const plugin: BizziUiPlugin = {
    getState: async () => state,
    stage: async (o) => (calls.push(['stage', o]), { id: o.id.replace('sha256:', ''), shellApi: o.shellApi }),
    activate: async (o) => (calls.push(['activate', o]), state),
    revert: async () => (calls.push(['revert']), state),
    prune: async () => ({ removed: [] }),
    ready: async () => void calls.push(['ready']),
  };
  return { plugin, calls };
}

test('bizziNative.ui validates and passes calls to the plugin', async () => {
  const { plugin, calls } = fakePlugin();
  const ui = createUiLayers(plugin);
  await ui.stage({ id: `sha256:${HEX}`, url: 'https://hub/api/updates/blob/x', headers: { authorization: 'Bearer t', bad: 1 as unknown as string }, shellApi: 1 });
  await ui.activate(HEX);
  await ui.revert();
  assert.deepEqual(calls, [
    ['stage', { id: `sha256:${HEX}`, url: 'https://hub/api/updates/blob/x', headers: { authorization: 'Bearer t' }, shellApi: 1 }],
    ['activate', { id: HEX }],
    ['revert'],
  ]);
  await assert.rejects(ui.stage({ id: 'nope', url: 'https://x', shellApi: 1 }), /sha256/);
  await assert.rejects(ui.stage({ id: HEX, url: 'file:///etc/passwd', shellApi: 1 }), /http/);
  await assert.rejects(ui.stage({ id: HEX, url: 'https://x', shellApi: -1 }), /whole number/);
  await assert.rejects(ui.activate('../x'), /sha256/);
  assert.equal((await ui.state()).shellApi, 1);
});

test('the bridge exposes shellApi everywhere and ui only when given', () => {
  const base = {
    version: '0.0.1',
    store: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
    scanner: { scanBarcode: async () => ({}) },
    takePairLink: () => null,
    push: { enabled: false, token: null },
  };
  const ios = createBizziNative({ ...base, platform: 'ios' });
  assert.equal(ios.shellApi, NATIVE_API);
  assert.equal(ios.ui, undefined);
  const android = createBizziNative({ ...base, platform: 'android', ui: createUiLayers(fakePlugin().plugin) });
  assert.equal(typeof android.ui?.activate, 'function');
});

test('whenUiMounted reports once the ui rendered into #root, and gives up quietly', () => {
  let tick: (() => void) | null = null;
  let cleared = 0;
  let mounted = false;
  let calls = 0;
  const deps = {
    mounted: () => mounted,
    setInterval: (fn: () => void) => ((tick = fn), 1),
    clearInterval: () => void cleared++,
  };
  whenUiMounted(deps, () => calls++, 250, 1000);
  tick!();
  tick!();
  assert.equal(calls, 0);
  mounted = true;
  tick!();
  tick!();
  assert.equal(calls, 1);
  assert.equal(cleared, 1);

  mounted = false;
  calls = 0;
  whenUiMounted(deps, () => calls++, 250, 500);
  tick!();
  tick!();
  tick!();
  assert.equal(calls, 0);
  assert.equal(cleared, 2);
});

test('rootMounted looks for content in #root', () => {
  assert.equal(rootMounted({ getElementById: () => null }), false);
  assert.equal(rootMounted({ getElementById: () => ({ childElementCount: 0 }) }), false);
  assert.equal(rootMounted({ getElementById: (id) => (id === 'root' ? { childElementCount: 1 } : null) }), true);
});
