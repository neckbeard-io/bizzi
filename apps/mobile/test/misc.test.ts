import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { barStyleForTheme } from '../src/bridge/theme.ts';
import { registerPush } from '../src/bridge/push.ts';
import type { PushPlugin } from '../src/bridge/push.ts';
import { readFileSync } from 'node:fs';
import { ICON_SVG, adaptiveBackground, adaptiveForeground, decodePng, encodePng, iconParts, opaquePng, splash } from '../scripts/icons.ts';

test('barStyleForTheme', () => {
  assert.equal(barStyleForTheme('dark'), 'DARK');
  assert.equal(barStyleForTheme('light'), 'LIGHT');
  assert.equal(barStyleForTheme(undefined), 'DEFAULT');
  assert.equal(barStyleForTheme('sepia'), 'DEFAULT');
});

function fakePush(receive: string, afterPrompt = receive) {
  const calls: string[] = [];
  const cbs: Record<string, (x: never) => void> = {};
  const plugin: PushPlugin = {
    checkPermissions: async () => (calls.push('check'), { receive }),
    requestPermissions: async () => (calls.push('request'), { receive: afterPrompt }),
    register: async () => void calls.push('register'),
    addListener: async (event: string, cb: (x: never) => void) => {
      cbs[event] = cb;
      return {};
    },
  } as PushPlugin;
  return { plugin, calls, cbs };
}

test('registerPush: prompts once, registers when granted, records the token', async () => {
  const { plugin, calls, cbs } = fakePush('prompt', 'granted');
  const state = { enabled: true, token: null as string | null };
  const tokens: string[] = [];
  assert.equal(await registerPush({ plugin, state, onToken: (t) => tokens.push(t), onError: () => {} }), true);
  assert.deepEqual(calls, ['check', 'request', 'register']);
  (cbs['registration'] as (t: { value: string }) => void)({ value: 'apns-hex' });
  assert.equal(state.token, 'apns-hex');
  assert.deepEqual(tokens, ['apns-hex']);
});

test('registerPush: does not register when denied', async () => {
  const { plugin, calls } = fakePush('denied');
  assert.equal(await registerPush({ plugin, state: { enabled: true, token: null }, onToken: () => {}, onError: () => {} }), false);
  assert.deepEqual(calls, ['check']);
});

test('icons: built from the desktop icon, the tile mapped onto the visible part of an adaptive icon', () => {
  const parts = iconParts(readFileSync(ICON_SVG, 'utf8'));
  assert.deepEqual(parts.tile, { x: 100, y: 100, size: 824 });
  assert.match(parts.art, /stinger/);
  assert.doesNotMatch(parts.art, /url\(#tile\)/, 'the art leaves the tile out');
  // 108dp canvas, 72dp visible: the tile spans the middle two thirds.
  assert.match(adaptiveForeground(parts), /viewBox="-106 -106 1236 1236"/);
  assert.doesNotMatch(adaptiveForeground(parts), /url\(#tile/);
  assert.match(adaptiveBackground(parts), /fill="url\(#tileUser\)"/);
  // splash: the tile spans half the shorter side, centered
  assert.match(splash(parts, 400, 800), /viewBox="-312 -1136 1648 3296"/);
  assert.throws(() => iconParts('<svg></svg>'));
});

test('icons: PNG round trip, alpha dropped for iOS', () => {
  const size = 5;
  const rgba = Buffer.alloc(size * size * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37) & 0xff;
  const png = encodePng(size, size, rgba, 4);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual(decodePng(png).pixels, rgba);
  const opaque = opaquePng(png);
  assert.equal(opaque[25], 2, 'RGB, no alpha channel');
  const rgb = decodePng(opaque);
  assert.equal(rgb.channels, 3);
  assert.deepEqual([...rgb.pixels.subarray(0, 6)], [...rgba.subarray(0, 3), ...rgba.subarray(4, 7)]);
});

test('icons: decodes the committed (filtered) PNGs', () => {
  const file = new URL('../android/app/src/main/res/mipmap-mdpi/ic_launcher_background.png', import.meta.url);
  const { width, height, channels, pixels } = decodePng(readFileSync(file));
  assert.deepEqual([width, height, channels], [108, 108, 3]);
  // the gradient runs from light indigo (top left) to dark (bottom right)
  assert.ok(pixels[2]! > pixels[pixels.length - 1]!);
});
