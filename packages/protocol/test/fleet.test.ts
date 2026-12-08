import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blobHex, isBlobHash, manifestSigningBytes, platformKey, type UpdateManifest } from '../src/index.ts';

const blob = { hash: `sha256:${'a'.repeat(64)}`, size: 1 };
const manifest: UpdateManifest = {
  format: 1,
  version: '0.2.1-fast.abc',
  commit: 'abc',
  provenance: { source: 'fast', builtAt: '2026-12-08T00:00:00.000Z' },
  protocol: '1.0',
  shellApi: 1,
  image: 1,
  layers: { ui: blob, core: { src: blob, deps: { 'linux-x64': blob }, lockHash: 'x', node: { version: '24.0.0', dists: {} } } },
};

test('platformKey knows the platforms bizzi builds', () => {
  assert.equal(platformKey('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(platformKey('linux', 'x64'), 'linux-x64');
  assert.equal(platformKey('freebsd', 'x64'), undefined);
});

test('blob hashes', () => {
  assert.ok(isBlobHash(blob.hash));
  assert.ok(!isBlobHash('sha256:xyz'));
  assert.equal(blobHex(blob.hash), 'a'.repeat(64));
});

test('the signed bytes ignore key order and the signature itself', () => {
  const reordered = Object.fromEntries(Object.entries(manifest).reverse()) as unknown as UpdateManifest;
  const signed: UpdateManifest = { ...manifest, signature: { keyId: 'd_x', sig: 'sig' } };
  const a = Buffer.from(manifestSigningBytes(manifest)).toString();
  assert.equal(Buffer.from(manifestSigningBytes(reordered)).toString(), a);
  assert.equal(Buffer.from(manifestSigningBytes(signed)).toString(), a);
  assert.ok(!a.includes('signature'));
  assert.ok(a.startsWith('{"commit":"abc","format":1,'));
});
