import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectionChanged, isConnection } from '../src/shared/ipc.ts';

const A = { url: 'ws://127.0.0.1:50876/ws', token: 't1' };

test('the page is told about a core connection only when it differs from the one it has', () => {
  assert.equal(connectionChanged(null, A), true, 'the core came up');
  assert.equal(connectionChanged(A, { ...A }), false, 'same core');
  assert.equal(connectionChanged(A, { ...A, url: 'ws://127.0.0.1:61388/ws' }), true, 'replaced on a new port');
  assert.equal(connectionChanged(A, { ...A, token: 't2' }), true, 'new token');
  assert.equal(connectionChanged(A, null), false, 'core went away: nothing to move to yet');
  assert.equal(connectionChanged(null, null), false);
});

test('only a ws(s) URL with a token passes as a connection', () => {
  assert.equal(isConnection(A), true);
  assert.equal(isConnection({ url: 'wss://x/ws', token: '' }), true);
  assert.equal(isConnection({ url: 'http://x', token: 't' }), false);
  assert.equal(isConnection({ url: 'ws://x' }), false);
  assert.equal(isConnection(null), false);
  assert.equal(isConnection('ws://x'), false);
});
