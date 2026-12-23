import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canRecord, downloadPercent, elapsed, floatToPcm16, isSilent, microphoneError, mixDown } from '../src/lib/voice.ts';

test('audio becomes 16-bit little-endian mono', () => {
  assert.deepEqual([...floatToPcm16(new Float32Array([0, 1, -1, 2]))], [0, 0, 0xff, 0x7f, 0, 0x80, 0xff, 0x7f]);
  assert.deepEqual([...mixDown([new Float32Array([1, 0]), new Float32Array([0, 0.5])])], [0.5, 0.25]);
  assert.equal(isSilent(new Float32Array(10)), true);
  assert.equal(isSilent(new Float32Array([0, 0.1])), false);
});

test('labels and errors', () => {
  assert.equal(canRecord(), false);
  assert.equal(elapsed(65_400), '1:05');
  assert.equal(downloadPercent({ state: 'downloading', model: 'm', sizeBytes: 200, receivedBytes: 99 }), 49);
  assert.match(microphoneError(new DOMException('x', 'NotAllowedError')), /isn't allowed/);
  assert.equal(microphoneError(new Error('boom')), 'boom');
});
