import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyTimeline, reduceTimeline } from '@bizzi/client';
import type { SessionEvent, SessionEventBody } from '@bizzi/protocol';
import { failedInput, isAuthError, isLatestTurn, loginEnds } from '../src/lib/authError.ts';
import { parseHash, routeHref } from '../src/lib/router.ts';

const input = [{ type: 'text' as const, text: 'Build it' }];
const failure: SessionEventBody[] = [
  { type: 'turn.started', data: { turnId: 't1', input } },
  { type: 'error', data: { message: 'Failed to authenticate: …', code: 'authentication_failed', fatal: false } },
  { type: 'turn.completed', data: { turnId: 't1', stopReason: 'error', error: 'Failed to authenticate: …' } },
];
const timeline = (bodies: SessionEventBody[]) =>
  reduceTimeline(emptyTimeline('s1'), bodies.map((b, i) => ({ ...b, ch: 'session:s1', seq: i + 1, ts: '2026-12-23T20:00:00.000Z' }) as SessionEvent));

test('auth errors are told by code, or by the message when there is none', () => {
  assert.equal(isAuthError({ code: 'authentication_failed', message: 'x' }), true);
  assert.equal(isAuthError({ code: 'unauthorized', message: 'x' }), true);
  assert.equal(isAuthError({ code: 'rate_limit', message: 'Please run /login' }), false);
  assert.equal(isAuthError({ message: 'Not signed in. Please run /login' }), true);
  assert.equal(isAuthError({ message: 'exit code 1' }), false);
});

test('the message that failed on the login can be sent again, until another one is sent', () => {
  const failed = timeline(failure);
  assert.deepEqual(failedInput(failed), input);
  assert.equal(isLatestTurn(failed, 'err:2'), true);

  const running = timeline([...failure, { type: 'turn.started', data: { turnId: 't2', input } }]);
  assert.equal(failedInput(running), null);
  assert.equal(isLatestTurn(running, 'err:2'), false);

  const recovered = timeline([failure[0]!, failure[1]!, { type: 'turn.completed', data: { turnId: 't1', stopReason: 'end_turn' } }]);
  assert.equal(failedInput(recovered), null);
  assert.equal(failedInput(undefined), null);
});

test('a login is mentioned only in its last days', () => {
  const now = Date.parse('2027-01-10T00:00:00Z');
  const ends = (at?: string) => loginEnds(at ? { authExpiresAt: at } : {}, now);
  assert.equal(ends(), null);
  assert.equal(ends('garbage'), null);
  assert.equal(ends('2027-01-21T00:00:00Z'), null);
  assert.equal(ends('2027-01-09T00:00:00Z'), null);
  assert.equal(ends('2027-01-13T12:00:00Z'), 'in 3 days');
  assert.equal(ends('2027-01-10T01:30:00Z'), 'in 1 hour');
  assert.equal(ends('2027-01-10T00:30:00Z'), 'in less than an hour');
});

test('the login page remembers the session it came from', () => {
  for (const r of [{ name: 'login', sessionId: 's_1' }, { name: 'login', sessionId: 's_1', from: 's_2' }] as const) assert.deepEqual(parseHash(routeHref(r)), r);
});
