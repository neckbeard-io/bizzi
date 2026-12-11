import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentListing, SessionInfo } from '@bizzi/protocol';
import { CLOSED_MAX, findHive, hiveSessionParams, liveChildHelpers, pushClosed, takeClosed } from '../src/lib/hive.ts';

const now = '2026-12-10T00:00:00.000Z';
function session(id: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { id, machineId: 'm', workspaceId: 'w', agent: 'claude', mode: 'structured', status: 'idle', createdAt: now, updatedAt: now, lastSeq: 0, ...extra };
}
const byId = (...list: SessionInfo[]): Record<string, SessionInfo> => Object.fromEntries(list.map((s) => [s.id, s]));

test('findHive: the open hive of the workspace only', () => {
  const sessions = byId(session('a'), session('old', { role: 'hive', status: 'ended' }), session('h', { role: 'hive' }), session('x', { role: 'hive', workspaceId: 'other' }));
  assert.equal(findHive(sessions, 'w')?.id, 'h');
  assert.equal(findHive(byId(session('old', { role: 'hive', status: 'ended' })), 'w'), undefined);
});

test('liveChildHelpers: child-scope helpers that are still live', () => {
  const sessions = byId(
    session('h', { role: 'hive' }),
    session('c1', { spawnedBy: 'h', scope: 'child', status: 'running' }),
    session('c2', { spawnedBy: 'h', scope: 'child', status: 'ended' }),
    session('d', { spawnedBy: 'h', scope: 'detached', status: 'running' }),
    session('f', { spawnedBy: 'h', scope: 'child', status: 'failed' }),
  );
  assert.deepEqual(liveChildHelpers(sessions, 'h').map((s) => s.id), ['c1']);
});

test('hiveSessionParams: role hive, your profile for its helpers and its permission mode', () => {
  const listing: AgentListing = {
    agent: 'claude',
    installed: true,
    auth: 'ok',
    capabilities: { permissionModes: ['default', 'acceptEdits', 'bypassPermissions'], modes: ['structured'] } as unknown as AgentListing['capabilities'],
  } as AgentListing;
  const p = hiveSessionParams('w', listing, { id: 'default:claude', agent: 'claude', name: 'Default', model: 'opus', effort: 'high', permissionMode: 'bypassPermissions' });
  assert.deepEqual(p, { workspaceId: 'w', agent: 'claude', mode: 'structured', role: 'hive', title: 'Hive', permissionMode: 'bypassPermissions', hive: { helperModel: 'opus', helperEffort: 'high' } });
  assert.equal(p.model, undefined, 'the hive’s own model comes from the node’s hive settings');
  const bare = hiveSessionParams('w', listing, { id: 'default:claude', agent: 'claude', name: 'Default' });
  assert.equal(bare.hive, undefined);
});

test('closed sessions: newest last, capped, deduplicated; taking skips reopened and deleted ones', () => {
  let list: string[] = [];
  for (let i = 0; i < CLOSED_MAX + 5; i++) list = pushClosed(list, `s${i}`);
  assert.equal(list.length, CLOSED_MAX);
  assert.equal(list.at(-1), `s${CLOSED_MAX + 4}`);
  assert.deepEqual(pushClosed(['a', 'b'], 'a'), ['b', 'a']);

  const sessions = byId(session('a', { status: 'ended' }), session('b', { status: 'idle' }));
  assert.deepEqual(takeClosed(['a', 'gone', 'b'], sessions), { id: 'a', rest: [] });
  assert.deepEqual(takeClosed(['b'], sessions), { rest: [] });
});
