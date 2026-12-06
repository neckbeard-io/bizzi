import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UI_LOG_MAX_FIELDS, connectionChanged, isConnection, parseUiLog, uiLogLimiter } from '../src/shared/ipc.ts';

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

test('a page log line needs a known level and a short message; fields stay plain JSON', () => {
  assert.deepEqual(parseUiLog({ level: 'info', msg: 'connection', fields: { state: 'open' } }), { level: 'info', msg: 'connection', fields: { state: 'open' } });
  assert.deepEqual(parseUiLog({ level: 'warn', msg: 'x' }), { level: 'warn', msg: 'x' });
  assert.equal(parseUiLog({ level: 'fatal', msg: 'x' }), null);
  assert.equal(parseUiLog({ level: 'info', msg: '' }), null);
  assert.equal(parseUiLog({ level: 'info', msg: 'x'.repeat(201) }), null);
  assert.equal(parseUiLog({ level: 'info', msg: 'x', fields: [1] }), null);
  assert.equal(parseUiLog({ level: 'info', msg: 'x', fields: { big: 'y'.repeat(UI_LOG_MAX_FIELDS) } }), null);
  assert.equal(parseUiLog(null), null);
  // The line's own keys can't be overwritten.
  assert.deepEqual(parseUiLog({ level: 'info', msg: 'x', fields: { proc: 'core', ts: 1, a: 1 } })?.fields, { a: 1 });
});

test('page log lines are rate limited, and the drops are counted once the window turns', () => {
  let t = 0;
  const limit = uiLogLimiter(2, 1000, () => t);
  assert.deepEqual([limit(), limit(), limit(), limit()], ['log', 'log', 'drop', 'drop']);
  t = 1000;
  assert.deepEqual(limit(), { dropped: 2 });
  assert.equal(limit(), 'log');
});
