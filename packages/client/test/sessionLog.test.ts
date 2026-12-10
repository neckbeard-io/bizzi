import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Logger, SessionEvent, SessionEventBody, SessionInfo, WorkspaceInfo } from '@bizzi/protocol';
import { BizziClient, BizziStore, diffShownSessions, emptyTimeline, logShownSessions, reduceTimeline } from '../src/index.ts';
import type { BizziState, Timeline } from '../src/index.ts';

const T = (min: number): string => new Date(Date.parse('2026-11-10T10:00:00Z') + min * 60_000).toISOString();

function sess(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return { id, machineId: 'm1', workspaceId: 'w1', agent: 'claude', mode: 'structured', status: 'idle', createdAt: T(0), updatedAt: T(0), lastSeq: 5, seenThrough: 5, ...over };
}

function ws(id: string, over: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return { id, machineId: 'm1', name: id, path: `/src/${id}`, kind: 'git', createdAt: T(0), ...over };
}

function state(sessions: SessionInfo[], over: Partial<BizziState> = {}): BizziState {
  return {
    version: 1,
    connection: { state: 'open', url: 'x', sessions: 1 } as BizziState['connection'],
    machine: null,
    role: 'hub',
    selectedMachineId: 'm1',
    machines: { m1: { id: 'm1', name: 'laptop', hostname: 'l', os: 'darwin', arch: 'arm64', headful: true, alwaysOn: false, tags: [], online: true, roles: ['node'], bizziVersion: '1' } },
    agents: {},
    machineErrors: {},
    workspaces: { w1: ws('w1') },
    sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
    loginSessions: {},
    sessionsLoaded: true,
    capabilities: {},
    timelines: {},
    jobs: {},
    devices: null,
    knowledgeInbox: null,
    knowledgeSettings: null,
    knowledgeRev: 0,
    gaps: {},
    accounts: {},
    usageState: 'ok',
    widgets: {},
    gitStatus: {},
    pipelines: {},
    prefs: null,
    models: {},
    ...over,
  };
}

function tl(sessionId: string, bodies: SessionEventBody[]): Timeline {
  const evs = bodies.map((b, i) => ({ ...b, ch: `session:${sessionId}`, seq: i + 1, ts: T(i) }) as SessionEvent);
  return reduceTimeline(emptyTimeline(sessionId), evs);
}

test('the first look records every session and reports no changes', () => {
  const { next, changes } = diffShownSessions(null, state([sess('a'), sess('b', { status: 'ended' })]));
  assert.deepEqual(changes, []);
  assert.equal(next.get('a')?.shown, true);
  assert.equal(next.get('b')?.shown, false);
});

test('sessions appearing, leaving the list, changing status and disappearing are each reported', () => {
  const first = diffShownSessions(null, state([sess('a'), sess('b'), sess('c'), sess('d')])).next;
  const { changes } = diffShownSessions(first, state([sess('a', { status: 'running' }), sess('b', { status: 'ended' }), sess('c'), sess('e')]));
  const by = Object.fromEntries(changes.map((c) => [c.sessionId, c]));
  assert.equal(changes.length, 4);
  assert.deepEqual([by['a']?.change, by['a']?.from, by['a']?.to], ['status', 'idle', 'running']);
  assert.deepEqual([by['b']?.change, by['b']?.to], ['hidden', 'ended']);
  assert.deepEqual([by['d']?.change, by['d']?.from], ['gone', 'idle']);
  assert.deepEqual([by['e']?.change, by['e']?.from, by['e']?.to], ['shown', null, 'idle']);
});

test('a timeline status that overrides the list says both', () => {
  const first = diffShownSessions(null, state([sess('a')])).next;
  const s = state([sess('a')], { timelines: { a: tl('a', [{ type: 'session.status', data: { status: 'ended' } }]) } });
  const [c] = diffShownSessions(first, s).changes;
  assert.equal(c?.change, 'hidden');
  assert.equal(c?.to, 'ended');
  assert.equal(c?.listStatus, 'idle');
  assert.equal(c?.timelineStatus, undefined);
});

test('logShownSessions logs the first look, then each change', async () => {
  const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
  const logger: Logger = {
    log: (_level, msg, fields) => void lines.push(fields ? { msg, fields } : { msg }),
    child() {
      return logger;
    },
  };
  const cache = { load: () => ({ v: 1 as const, machines: {}, agents: {}, workspaces: {}, sessions: { a: sess('a'), b: sess('b') }, selectedMachineId: null }), save: () => {} };
  const store = new BizziStore(new BizziClient(), { cache, autoLoad: false, watchAttention: false });
  const stop = logShownSessions(store, logger, { intervalMs: 1 });
  const first = lines.find((l) => l.msg === 'sidebar sessions');
  assert.equal(first?.fields?.['open'], 2);
  (store as unknown as { applyGlobal(ev: unknown): void }).applyGlobal({ ch: 'global', seq: 1, ts: T(1), type: 'session.removed', data: { sessionId: 'a', workspaceId: 'w1' } });
  // The store batches notifications and the logger waits intervalMs after that: poll, don't guess a delay.
  const until = Date.now() + 2000;
  while (!lines.some((l) => l.msg === 'sidebar session gone') && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  stop();
  const gone = lines.find((l) => l.msg === 'sidebar session gone');
  assert.equal(gone?.fields?.['sessionId'], 'a');
  store.dispose();
});
