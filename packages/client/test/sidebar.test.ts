import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentListing, SessionEvent, SessionEventBody, SessionInfo, WorkspaceInfo } from '@bizzi/protocol';
import {
  breakdownEqual,
  canClearNeeds,
  collapsedCounts,
  emptyTimeline,
  isDoneUnseen,
  machineTotalsLabel,
  nextSessionAfterClose,
  reduceTimeline,
  selectEndedSessions,
  selectHelperTreeModel,
  selectMachineSummary,
  selectInbox,
  selectMachineWorkspaces,
  selectNestedSessions,
  nowFeed,
  selectSessionNeeds,
  selectSessionsByState,
  selectWaitingCount,
  selectWorkspaceBreakdown,
  selectWorkspaceRow,
  selectWorktreeUse,
  selectWorkspaceSessionSections,
  sessionSectionsEqual,
  sessionContext,
  sessionMarkState,
  stateSectionsEqual,
  workspaceRowEqual,
} from '../src/index.ts';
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

test('mark states: waiting > failed > working > background > done-unseen > idle; ended sessions have no mark', () => {
  const s = state([
    sess('idle'),
    sess('done', { lastSeq: 9, seenThrough: 5 }),
    sess('run', { status: 'running' }),
    sess('fail', { status: 'failed' }),
    sess('wait', { status: 'waiting_approval' }),
    sess('gone', { status: 'ended' }),
    sess('legacy', { lastSeq: 9, seenThrough: undefined }),
    // Between turns with a background command still running; also unseen output, which it outranks.
    sess('bg', { lastSeq: 9, seenThrough: 5, background: [{ id: 't1', kind: 'shell', description: 'Wait for CI' }] }),
    // A running turn stays "working" whatever runs in the background.
    sess('runbg', { status: 'running', background: [{ id: 't2', kind: 'agent', description: 'Review' }] }),
  ]);
  const st = (id: string): ReturnType<typeof sessionMarkState> => sessionMarkState(s, s.sessions[id] as SessionInfo);
  assert.equal(st('idle'), 'idle');
  assert.equal(st('done'), 'done');
  assert.equal(st('run'), 'working');
  assert.equal(st('fail'), 'failed');
  assert.equal(st('wait'), 'waiting');
  assert.equal(st('gone'), null);
  // No seenThrough from the server: never "done, not yet seen".
  assert.equal(st('legacy'), 'idle');
  assert.equal(st('bg'), 'background');
  assert.equal(st('runbg'), 'working');

  const row = selectWorkspaceRow(s, 'w1');
  assert.deepEqual(
    row.marks.map((m) => m.state),
    ['waiting', 'failed', 'working', 'working', 'background', 'done', 'idle', 'idle'],
  );
  assert.equal(row.counts.idle, 2);
  assert.equal(row.counts.background, 1);
  assert.equal(row.urgent?.sessionId, 'wait');
  assert.equal(row.urgent?.state, 'waiting');
});

test('done-unseen clears once seenThrough catches up; the timeline lastSeq counts too', () => {
  const s1 = state([sess('a', { lastSeq: 3, seenThrough: 3 })]);
  assert.equal(isDoneUnseen(s1, s1.sessions.a as SessionInfo), false);
  // The open session's channel saw more events than the list knows.
  const t = tl('a', [
    { type: 'turn.started', data: { turnId: 't1', input: [] } },
    { type: 'message.completed', data: { messageId: 'm', role: 'assistant', text: '\n## Removed five unused selectors\nDetails…' } },
    { type: 'turn.completed', data: { turnId: 't1', stopReason: 'end_turn' } },
    { type: 'session.status', data: { status: 'idle' } },
  ]);
  const s2 = state([sess('a', { lastSeq: 3, seenThrough: 3 })], { timelines: { a: t } });
  assert.equal(isDoneUnseen(s2, s2.sessions.a as SessionInfo), true);
  const row = selectWorkspaceRow(s2, 'w1');
  assert.deepEqual(row.urgent, { sessionId: 'a', agent: 'claude', state: 'done', text: 'Removed five unused selectors' });
  const s3 = state([sess('a', { lastSeq: 3, seenThrough: 4 })], { timelines: { a: t } });
  assert.equal(selectWorkspaceRow(s3, 'w1').urgent, null);
});

test('done-unseen counts finished turns only: events after a seen turn (an agent restart) do not', () => {
  // Seen through 5, then a restart added events 6..9 with no new turn.
  const s1 = state([sess('a', { lastSeq: 9, seenThrough: 5, doneSeq: 4 }), sess('fresh', { lastSeq: 7, seenThrough: 3, doneSeq: 0 })]);
  assert.equal(isDoneUnseen(s1, s1.sessions.a as SessionInfo), false);
  assert.equal(isDoneUnseen(s1, s1.sessions.fresh as SessionInfo), false, 'never prompted: never done');
  const s2 = state([sess('a', { lastSeq: 9, seenThrough: 5, doneSeq: 8 })]);
  assert.equal(isDoneUnseen(s2, s2.sessions.a as SessionInfo), true);
  // The open session's channel saw a turn finish before the list caught up.
  const t = tl('a', [
    { type: 'turn.started', data: { turnId: 't1', input: [] } },
    { type: 'turn.completed', data: { turnId: 't1', stopReason: 'end_turn' } },
  ]);
  const s3 = state([sess('a', { lastSeq: 1, seenThrough: 1, doneSeq: 0 })], { timelines: { a: t } });
  assert.equal(isDoneUnseen(s3, s3.sessions.a as SessionInfo), true);
});

test('row 2 shows the waiting reason from the pending approval (shell command in backticks)', () => {
  const t = tl('w', [
    { type: 'turn.started', data: { turnId: 't', input: [] } },
    { type: 'approval.requested', data: { approvalId: 'ap', kind: 'shell', title: 'Run build', input: { command: ['bun', 'run', 'build'] }, editable: false, options: ['allow', 'deny'] } },
  ]);
  const s = state([sess('w', { status: 'waiting_approval', updatedAt: T(5) }), sess('f', { status: 'failed', updatedAt: T(9) })], { timelines: { w: t } });
  const row = selectWorkspaceRow(s, 'w1');
  assert.equal(row.urgent?.text, 'approve `bun run build`?');
  // Budget waits read their reason.
  const b = tl('b', [{ type: 'session.status', data: { status: 'waiting_input', prompt: 'budget', reason: '$2.00 cap reached' } }]);
  const s2 = state([sess('b', { status: 'waiting_input' })], { timelines: { b } });
  assert.equal(selectWorkspaceRow(s2, 'w1').urgent?.text, 'budget: $2.00 cap reached');
});

test('helpers count inside their parent mark and escalate its state', () => {
  const s = state([
    sess('p', { status: 'running', updatedAt: T(3) }),
    sess('h1', { spawnedBy: 'p', depth: 1, agent: 'codex', status: 'waiting_input', createdAt: T(1) }),
    sess('h2', { spawnedBy: 'p', depth: 1, agent: 'opencode', workspaceId: 'w2', createdAt: T(2) }),
    sess('h3', { spawnedBy: 'h1', depth: 2, status: 'ended', createdAt: T(3) }),
    sess('orphan', { spawnedBy: 'unknown', status: 'running' }),
  ]);
  const row = selectWorkspaceRow(s, 'w1');
  assert.equal(row.marks.length, 2);
  const parent = row.marks.find((m) => m.sessionId === 'p');
  assert.deepEqual(parent, { sessionId: 'p', agent: 'claude', state: 'waiting', helpers: 2 });
  assert.ok(row.marks.some((m) => m.sessionId === 'orphan'));
  assert.equal(row.urgent?.sessionId, 'h1');
  // A helper in another workspace (worktree) doesn't get a mark there either.
  assert.equal(selectWorkspaceRow(s, 'w2').marks.length, 0);

  const nested = selectNestedSessions(s, 'w1').map((r) => `${r.session.id}@${r.depth}`);
  assert.deepEqual(nested, ['p@0', 'h1@1', 'h3@2', 'h2@1', 'orphan@0']);
  assert.deepEqual(
    selectNestedSessions(s, 'w2').map((r) => r.session.id),
    ['h2'],
  );
  assert.deepEqual(
    selectWorkspaceBreakdown(s, 'w1').map((l) => [l.sessionId, l.state, l.depth]),
    [
      ['p', 'working', 0],
      ['h1', 'waiting', 1],
      ['h2', 'idle', 1],
      ['orphan', 'working', 0],
    ],
  );
});

test('helper tree: root totals count metered spend only', () => {
  const usage = (cost: number): Timeline => tl('x', [{ type: 'usage.updated', data: { inputTokens: 1000, outputTokens: 200, costUsd: cost } }]);
  const s = state(
    [sess('p', { billing: 'plan' }), sess('a', { spawnedBy: 'p', billing: 'metered' }), sess('b', { spawnedBy: 'p', billing: 'budgetless' }), sess('c', { spawnedBy: 'a', billing: 'metered' })],
    { timelines: { p: usage(3), a: usage(0.5), b: usage(9), c: usage(0.25) } },
  );
  const tree = selectHelperTreeModel(s, 'p');
  assert.ok(tree);
  assert.deepEqual(
    tree.nodes.map((n) => [n.sessionId, n.depth, n.meteredUsd]),
    [
      ['p', 0, undefined],
      ['a', 1, 0.5],
      ['c', 2, 0.25],
      ['b', 1, undefined],
    ],
  );
  assert.equal(tree.meteredUsd, 0.75);
  assert.equal(tree.nodes[0]?.tokens, 1200);
});

test('machine summary: totals, waiting, cached when offline, unsupported agents and stale sessions', () => {
  const agents: AgentListing[] = [
    { agent: 'opencode', installed: true, auth: 'ok', support: 'unsupported' },
    { agent: 'claude', installed: true, auth: 'ok', staleSessions: 2 },
  ];
  const s = state([sess('a', { status: 'running' }), sess('b', { status: 'waiting_input' }), sess('c', { status: 'ended' })], { agents: { m1: agents } });
  const m = selectMachineSummary(s, 'm1');
  assert.deepEqual(m, { live: 2, waiting: 1, online: true, cached: false, unsupported: ['opencode'], staleSessions: 2 });
  assert.equal(machineTotalsLabel(m), '2 · 1 waiting');
  const off = selectMachineSummary(state([sess('a')], { machines: { m1: { ...(s.machines.m1 as BizziState['machines'][string]), online: false } } }), 'm1');
  assert.equal(machineTotalsLabel(off), '1 (cached)');
  assert.equal(selectWaitingCount(s), 1);
});

test('worktree workspaces are grouped under their parent repo', () => {
  const s = state([], {
    workspaces: {
      a: ws('a', { name: 'acme' }),
      z: ws('z', { name: 'zeta' }),
      wt: ws('wt', { name: 'acme-oauth', kind: 'worktree', parentWorkspaceId: 'a', branch: 'feat/oauth' }),
      lost: ws('lost', { name: 'lost', kind: 'worktree', parentWorkspaceId: 'gone' }),
      other: ws('other', { machineId: 'm2' }),
    },
  });
  assert.deepEqual(
    selectMachineWorkspaces(s, 'm1').map((r) => `${r.workspace.id}@${r.depth}`),
    ['a@0', 'wt@1', 'lost@0', 'z@0'],
  );
});

test('phone: more than three marks collapse to counts; row equality ignores unrelated changes', () => {
  const s = state([sess('a', { status: 'waiting_input' }), sess('b', { status: 'running' }), sess('c', { status: 'running' }), sess('d'), sess('e')]);
  const row = selectWorkspaceRow(s, 'w1');
  assert.deepEqual(collapsedCounts(row), [
    { state: 'waiting', n: 1 },
    { state: 'working', n: 2 },
    { state: 'idle', n: 2 },
  ]);
  assert.equal(collapsedCounts(selectWorkspaceRow(state([sess('a')]), 'w1')), null);
  // A new state object with the same sessions (e.g. a streaming delta elsewhere) gives an equal row.
  const again = selectWorkspaceRow({ ...s, version: 2, sessions: { ...s.sessions } }, 'w1');
  assert.notEqual(again, row);
  assert.ok(workspaceRowEqual(row, again));
});

test('session context: the open timeline wins, else the session list; unknown without either', () => {
  const s = state(
    [
      sess('listed', { context: { used: 50_000, window: 200_000, usable: 100_000 } }),
      sess('open', { context: { used: 10_000, window: 200_000 } }),
      sess('none'),
      sess('gone', { status: 'ended', context: { used: 1, window: 2 } }),
    ],
    { timelines: { open: tl('open', [{ type: 'context.updated', data: { used: 100_000, window: 200_000 } }]) } },
  );
  assert.equal(sessionContext(s, s.sessions['listed']!), 0.5);
  assert.equal(sessionContext(s, s.sessions['open']!), 0.5);
  assert.equal(sessionContext(s, s.sessions['none']!), undefined);
  const lines = selectWorkspaceBreakdown(s, 'w1');
  assert.deepEqual(
    lines.map((l) => [l.sessionId, l.context, l.mode]).sort(),
    [
      ['listed', 0.5, 'structured'],
      ['none', undefined, 'structured'],
      ['open', 0.5, 'structured'],
    ],
  );
  assert.ok(breakdownEqual(lines, selectWorkspaceBreakdown(s, 'w1')));
  const moved = state([...Object.values(s.sessions).filter((x) => x.id !== 'listed'), sess('listed', { context: { used: 60_000, window: 200_000, usable: 100_000 } })], { timelines: s.timelines });
  assert.equal(breakdownEqual(lines, selectWorkspaceBreakdown(moved, 'w1')), false);
});

test('ended sessions: their own group, newest first, without nested helpers', () => {
  const st = state([
    sess('live', { updatedAt: T(9) }),
    sess('old', { status: 'ended', updatedAt: T(1) }),
    sess('new', { status: 'ended', updatedAt: T(5) }),
    sess('helper', { status: 'ended', spawnedBy: 'new', updatedAt: T(6) }),
    sess('elsewhere', { status: 'ended', workspaceId: 'w2' }),
  ]);
  assert.deepEqual(selectEndedSessions(st, 'w1').map((x) => x.id), ['new', 'old']);
  // The live list leaves them out.
  assert.deepEqual(selectWorkspaceBreakdown(st, 'w1').map((l) => l.sessionId), ['live']);
  // The workspace page splits its trees: ended ones (with their helpers) go to their own section.
  const sections = selectWorkspaceSessionSections(st, 'w1');
  const ids = (rows: typeof sections.open) => rows.map((r) => `${r.session.id}@${r.depth}`);
  assert.deepEqual(ids(sections.open), ['live@0']);
  assert.deepEqual(ids(sections.ended), ['new@0', 'helper@1', 'old@0']);
  assert.equal(sessionSectionsEqual(sections, selectWorkspaceSessionSections(st, 'w1')), true);
});

test('after closing a session: the next live one in its workspace, else the one before, else none', () => {
  const st = state([
    sess('a', { updatedAt: T(9) }),
    sess('b', { updatedAt: T(8) }),
    sess('b-helper', { spawnedBy: 'b', updatedAt: T(8), createdAt: T(1) }),
    sess('c', { updatedAt: T(7) }),
    sess('gone', { status: 'ended', updatedAt: T(6) }),
    sess('other', { workspaceId: 'w2', updatedAt: T(10) }),
  ]);
  assert.equal(nextSessionAfterClose(st, 'a'), 'b');
  assert.equal(nextSessionAfterClose(st, 'b'), 'c', 'its helper ends with it');
  assert.equal(nextSessionAfterClose(st, 'c'), 'b', 'other sessions\' helpers are skipped');
  assert.equal(nextSessionAfterClose(st, 'b-helper'), 'c', 'closing a helper');
  assert.equal(nextSessionAfterClose(st, 'gone'), 'a', 'already ended: the first live one');
  assert.equal(nextSessionAfterClose(st, 'other'), null, 'nothing else in its workspace');
  assert.equal(nextSessionAfterClose(st, 'nope'), null);
});

test('helpers nest under the session that started them, wherever they run; worktrees keep only their own sessions', () => {
  const st = state(
    [
      sess('lead', { updatedAt: T(1) }),
      sess('other', { updatedAt: T(9) }),
      sess('h1', { spawnedBy: 'lead', workspaceId: 'wt1', createdAt: T(2), updatedAt: T(8) }),
      sess('h1a', { spawnedBy: 'h1', workspaceId: 'wt1', createdAt: T(3) }),
      sess('h2', { spawnedBy: 'lead', createdAt: T(4) }),
      sess('h3', { spawnedBy: 'lead', workspaceId: 'wt2', status: 'ended', createdAt: T(5) }),
      sess('mine', { workspaceId: 'wt3' }),
      // A detached helper whose parent ended: a top-level row of its own workspace.
      sess('gone', { status: 'ended', workspaceId: 'w1', updatedAt: T(0) }),
      sess('orphan', { spawnedBy: 'gone', workspaceId: 'wt2', scope: 'detached' }),
    ],
    {
      workspaces: {
        w1: ws('w1'),
        wt1: ws('wt1', { kind: 'worktree', parentWorkspaceId: 'w1', branch: 'feat/keep-awake' }),
        wt2: ws('wt2', { kind: 'worktree', parentWorkspaceId: 'w1', branch: 'fix/old' }),
        wt3: ws('wt3', { kind: 'worktree', parentWorkspaceId: 'w1', branch: 'feat/mine' }),
        wt4: ws('wt4', { kind: 'worktree', parentWorkspaceId: 'w1', branch: 'leftover' }),
      },
    },
  );
  const lines = selectWorkspaceBreakdown(st, 'w1');
  assert.deepEqual(
    lines.map((l) => [l.sessionId, l.depth, l.parentId ?? null, l.helpers ?? 0, l.endedHelpers ?? 0, l.elsewhere?.label ?? null]),
    [
      ['other', 0, null, 0, 0, null],
      ['lead', 0, null, 3, 1, null],
      ['h1', 1, 'lead', 1, 0, 'feat/keep-awake'],
      ['h1a', 2, 'h1', 0, 0, null],
      ['h2', 1, 'lead', 0, 0, null],
    ],
  );
  // The worktrees only list sessions started there without a live parent.
  assert.deepEqual(selectWorkspaceBreakdown(st, 'wt1'), []);
  assert.deepEqual(selectWorkspaceBreakdown(st, 'wt2').map((l) => l.sessionId), ['orphan']);
  assert.deepEqual(selectWorkspaceBreakdown(st, 'wt3').map((l) => l.sessionId), ['mine']);
  assert.deepEqual(['wt1', 'wt2', 'wt3', 'wt4'].map((id) => selectWorktreeUse(st, id)), ['helpers', 'sessions', 'sessions', 'empty']);
  // The folded workspace's mark for the lead counts its helpers in worktrees; the worktree has no marks for them.
  const lead = selectWorkspaceRow(st, 'w1').marks.find((m) => m.sessionId === 'lead');
  assert.equal(lead?.helpers, 3);
  assert.equal(selectWorkspaceRow(st, 'wt1').marks.length, 0);
  // Closing a helper in a worktree moves on within its parent's tree.
  assert.equal(nextSessionAfterClose(st, 'h1'), 'h2');
});

test('a detached session is a top-level row of its own workspace while the session that started it is live', () => {
  const st = state(
    [
      sess('lead', { updatedAt: T(9) }),
      sess('child', { spawnedBy: 'lead', scope: 'child', createdAt: T(1) }),
      sess('handoff', { spawnedBy: 'lead', scope: 'detached', workspaceId: 'w2', status: 'running', createdAt: T(2) }),
      sess('handoff-helper', { spawnedBy: 'handoff', scope: 'child', workspaceId: 'w2', createdAt: T(3) }),
      sess('here', { spawnedBy: 'lead', scope: 'detached', updatedAt: T(5), createdAt: T(4) }),
      sess('done', { spawnedBy: 'lead', scope: 'detached', workspaceId: 'w2', status: 'ended', createdAt: T(5) }),
    ],
    { workspaces: { w1: ws('w1'), w2: ws('w2') } },
  );
  const rows = (id: string) => selectWorkspaceBreakdown(st, id).map((l) => [l.sessionId, l.depth, l.parentId ?? null, l.helpers ?? 0, l.endedHelpers ?? 0]);
  assert.deepEqual(rows('w1'), [
    ['lead', 0, null, 1, 0],
    ['child', 1, 'lead', 0, 0],
    ['here', 0, null, 0, 0],
  ]);
  assert.deepEqual(rows('w2'), [
    ['handoff', 0, null, 1, 0],
    ['handoff-helper', 1, 'handoff', 0, 0],
  ]);
  // Its state shows on its own workspace's mark, not on the mark of the session that started it.
  assert.deepEqual(selectWorkspaceRow(st, 'w1').marks.map((m) => [m.sessionId, m.state, m.helpers]).sort(), [['here', 'idle', 0], ['lead', 'idle', 1]]);
  assert.deepEqual(selectWorkspaceRow(st, 'w2').marks.map((m) => [m.sessionId, m.state, m.helpers]), [['handoff', 'working', 1]]);
  assert.equal(selectWorktreeUse(st, 'w2'), 'sessions');
  // Once ended it is in its workspace's "Ended" group, and the workspace page lists it the same way.
  assert.deepEqual(selectEndedSessions(st, 'w2').map((x) => x.id), ['done']);
  assert.deepEqual(selectNestedSessions(st, 'w1').map((r) => `${r.session.id}@${r.depth}`), ['lead@0', 'child@1', 'here@0']);
  // The page of the session that started it still lists it, with what it cost.
  assert.deepEqual(selectHelperTreeModel(st, 'lead')?.nodes.map((n) => n.sessionId), ['lead', 'child', 'handoff', 'handoff-helper', 'here', 'done']);
  // Closing the starter doesn't end it, so it can be the next session shown.
  assert.equal(nextSessionAfterClose(st, 'lead'), 'here');
});

test('helpers on another machine are not nested under their parent', () => {
  const st = state([sess('lead'), sess('remote', { spawnedBy: 'lead', machineId: 'm2', workspaceId: 'w9' })]);
  assert.deepEqual(selectWorkspaceBreakdown(st, 'w1').map((l) => l.sessionId), ['lead']);
  assert.deepEqual(selectWorkspaceBreakdown(st, 'w9').map((l) => l.sessionId), ['remote']);
});

test('by state: sessions of every workspace and machine in urgency sections, empty sections left out', () => {
  const s = state(
    [
      sess('idle-old', { updatedAt: T(1) }),
      sess('idle-new', { workspaceId: 'w2', updatedAt: T(5) }),
      sess('wait-new', { status: 'waiting_input', updatedAt: T(9) }),
      sess('wait-old', { status: 'waiting_approval', machineId: 'm2', workspaceId: 'w3', updatedAt: T(2) }),
      sess('bg', { background: [{ id: 'b1', kind: 'shell', description: 'Wait for CI' }], updatedAt: T(8) }),
      sess('run', { status: 'running', updatedAt: T(3) }),
      sess('done', { lastSeq: 9, seenThrough: 5 }),
      sess('gone', { status: 'ended' }),
    ],
    { workspaces: { w1: ws('w1'), w2: ws('w2'), w3: ws('w3', { machineId: 'm2' }) } },
  );
  const sections = selectSessionsByState(s);
  assert.deepEqual(
    sections.map((x) => [x.key, x.label, x.lines.map((l) => l.line.sessionId)]),
    [
      // Longest waiting first; everything else most recent first, working before background.
      ['waiting', 'Needs you', ['wait-old', 'wait-new']],
      ['working', 'Working', ['run', 'bg']],
      ['done', 'Done', ['done']],
      ['idle', 'Idle', ['idle-new', 'idle-old']],
    ],
  );
  const waitOld = sections[0]!.lines[0]!;
  assert.equal(waitOld.machineId, 'm2');
  assert.equal(waitOld.workspaceId, 'w3');
  assert.equal(sections[1]!.lines[1]!.line.reason, 'Wait for CI');
});

test('by state: helpers sit under their own state, naming their parent; the parent counts them', () => {
  const s = state(
    [
      sess('parent', { title: 'Plan the release', updatedAt: T(1) }),
      sess('h1', { spawnedBy: 'parent', status: 'waiting_approval', workspaceId: 'wt', createdAt: T(1) }),
      sess('h2', { spawnedBy: 'parent', status: 'failed', createdAt: T(2) }),
    ],
    { workspaces: { w1: ws('w1'), wt: ws('wt', { kind: 'worktree', parentWorkspaceId: 'w1', branch: 'feat/x' }) } },
  );
  const sections = selectSessionsByState(s);
  assert.deepEqual(
    sections.map((x) => [x.key, x.lines.map((l) => l.line.sessionId)]),
    [
      ['waiting', ['h1']],
      ['failed', ['h2']],
      ['idle', ['parent']],
    ],
  );
  const h1 = sections[0]!.lines[0]!;
  assert.equal(h1.parentTitle, 'Plan the release');
  assert.equal(h1.line.parentId, 'parent');
  assert.equal(h1.workspaceId, 'wt');
  assert.deepEqual(h1.line.elsewhere, { workspaceId: 'wt', label: 'feat/x' });
  assert.equal(sections[2]!.lines[0]!.line.helpers, 2);
  assert.equal(sections[2]!.lines[0]!.parentTitle, undefined);
});

test('by state: equality tracks what the view shows', () => {
  const a = state([sess('x', { status: 'running' }), sess('y')]);
  assert.ok(stateSectionsEqual(selectSessionsByState(a), selectSessionsByState({ ...a, sessions: { ...a.sessions } })));
  const b = { ...a, sessions: { ...a.sessions, y: sess('y', { status: 'waiting_input' }) } };
  assert.equal(stateSectionsEqual(selectSessionsByState(a), selectSessionsByState(b)), false);
  const c = { ...a, sessions: { ...a.sessions, y: sess('y', { title: 'Renamed' }) } };
  assert.equal(stateSectionsEqual(selectSessionsByState(a), selectSessionsByState(c)), false);
  assert.deepEqual(selectSessionsByState(state([])), []);
});

test('a session whose last reply asks the user waits on them, seen or not, with the question as its reason', () => {
  const s = state([
    sess('a', { asks: 'Which ones do you want me to take on?', doneSeq: 5 }),
    sess('b', { asks: 'stale', status: 'running' }),
  ]);
  assert.equal(sessionMarkState(s, s.sessions.a!), 'waiting');
  assert.equal(sessionMarkState(s, s.sessions.b!), 'working');
  assert.equal(selectWaitingCount(s), 1);
  const row = selectWorkspaceRow(s, 'w1');
  assert.deepEqual(row.urgent && { state: row.urgent.state, text: row.urgent.text }, { state: 'waiting', text: 'Which ones do you want me to take on?' });
});

test('now feed: working, then failed, unseen and last-day sessions, newest first', () => {
  const s = state(
    [
      sess('wait', { status: 'waiting_input', updatedAt: T(1) }),
      sess('run', { status: 'running', updatedAt: T(2) }),
      sess('failed-old', { status: 'failed', updatedAt: T(-5000) }),
      // Finished and not yet seen: stays however old.
      sess('done-old', { updatedAt: T(-4000), lastSeq: 9, seenThrough: 5, doneSeq: 9 }),
      sess('idle-new', { updatedAt: T(3) }),
      sess('idle-old', { updatedAt: T(-3000) }),
    ],
    { workspaces: { w1: ws('w1') } },
  );
  const feed = nowFeed(selectSessionsByState(s), Date.parse(T(10)));
  assert.deepEqual(feed.working.map((l) => l.line.sessionId), ['run']);
  assert.deepEqual(feed.recent.map((l) => l.line.sessionId), ['idle-new', 'done-old', 'failed-old']);
});

test('the hive comes first in its workspace, sidebar and page, with its helpers under it', () => {
  const s = state([
    sess('new', { updatedAt: T(30) }),
    sess('hive', { role: 'hive', updatedAt: T(1) }),
    sess('h1', { spawnedBy: 'hive', scope: 'child', depth: 1, status: 'running', updatedAt: T(20) }),
    sess('old', { updatedAt: T(10) }),
  ]);
  const lines = selectWorkspaceBreakdown(s, 'w1');
  assert.deepEqual(
    lines.map((l) => [l.sessionId, l.depth, l.hive ?? false]),
    [
      ['hive', 0, true],
      ['h1', 1, false],
      ['new', 0, false],
      ['old', 0, false],
    ],
  );
  assert.deepEqual(
    selectNestedSessions(s, 'w1').map((r) => r.session.id),
    ['hive', 'h1', 'new', 'old'],
  );
});

// ---- what a session needs, set aside and clear (spec §11.4)

/** The session's needs as `kind×count: text`, with `bodies` as its open timeline when given. */
function needsOf(over: Partial<SessionInfo>, bodies?: SessionEventBody[]): string[] {
  const s = state([sess('a', over)], bodies ? { timelines: { a: tl('a', bodies) } } : {});
  return selectSessionNeeds(s, s.sessions.a!).map((n) => `${n.kind}×${n.count}: ${n.text}`);
}

const approval = (approvalId: string, command: string): SessionEventBody => ({ type: 'approval.requested', data: { approvalId, kind: 'shell', title: `Run ${command}`, input: { command } } }) as SessionEventBody;
const status = (st: SessionInfo['status'], prompt?: string, reason?: string): SessionEventBody =>
  ({ type: 'session.status', data: { status: st, ...(prompt ? { prompt } : {}), ...(reason ? { reason } : {}) } }) as SessionEventBody;

test('needs: each kind of an open session, with its count and the first item', () => {
  assert.deepEqual(needsOf({ status: 'waiting_approval' }, [approval('1', 'bun test'), approval('2', 'bun lint')]), ['approve×2: bun test']);
  assert.deepEqual(needsOf({ status: 'waiting_input' }, [status('waiting_input', 'login')]), ['login×1: sign in to continue']);
  assert.deepEqual(needsOf({ status: 'waiting_input' }, [status('waiting_input', 'budget', '$2.00 budget reached')]), ['budget×1: $2.00 budget reached']);
  // The agent's own question tool is a question; one form can ask several things.
  const form = { type: 'question.asked', data: { questionId: 'q', text: 'Which database?', questions: [{ id: '1', text: 'Which database?' }, { id: '2', text: 'Which region?' }] } } as SessionEventBody;
  assert.deepEqual(needsOf({ status: 'waiting_input' }, [form, status('waiting_input', 'question')]), ['question×2: Which database?']);
});

test('needs: reply cards by kind, decisions before questions whatever order they come in', () => {
  const needs: SessionInfo['needs'] = [
    { kind: 'question', title: 'Which host?' },
    { kind: 'decision', title: 'Ship it now?' },
    { kind: 'question', title: 'Who signs?' },
  ];
  assert.deepEqual(needsOf({ asks: 'Which host? (+2 more)', needs }), ['decision×1: Ship it now?', 'question×2: Which host?']);
  assert.deepEqual(needsOf({ needs }), ['decision×1: Ship it now?', 'question×2: Which host?'], 'needs alone is enough');
  assert.deepEqual(needsOf({ needs, status: 'running' }), [], 'a new turn is running: the cards are stale');
  assert.deepEqual(needsOf({ needs, status: 'ended' }), []);
  // A question of the agent's stands after an approval.
  const ask = { type: 'question.asked', data: { questionId: 'q', text: 'Which database?' } } as SessionEventBody;
  assert.deepEqual(needsOf({ status: 'waiting_approval' }, [ask, approval('1', 'ls')]), ['approve×1: ls', 'question×1: Which database?']);
});

test('needs: older nodes send only `asks`, which is one question', () => {
  assert.deepEqual(needsOf({ asks: 'Which host? (+2 more)' }), ['question×1: Which host? (+2 more)']);
});

test('needs: sessions nobody has open are known by their status alone', () => {
  assert.deepEqual(needsOf({ status: 'waiting_approval' }), ['approve×1: waiting for your approval']);
  assert.deepEqual(needsOf({ status: 'waiting_input' }), ['question×1: waiting for input']);
  assert.deepEqual(needsOf({}), []);
});

test('clear is offered only when everything comes from the last reply', () => {
  const can = (over: Partial<SessionInfo>, bodies?: SessionEventBody[]): boolean => {
    const s = state([sess('a', over)], bodies ? { timelines: { a: tl('a', bodies) } } : {});
    return canClearNeeds(s, s.sessions.a!);
  };
  assert.equal(can({ needs: [{ kind: 'decision', title: 'x' }] }), true);
  assert.equal(can({ asks: 'x?' }), true);
  assert.equal(can({ asks: 'x?', setAside: { at: T(0) } }), true, 'set aside too');
  assert.equal(can({ status: 'waiting_approval' }), false);
  assert.equal(can({ status: 'waiting_input' }), false);
  assert.equal(can({ asks: 'x?' }, [status('waiting_input', 'login')]), false);
  assert.equal(can({}), false);
});

test('set aside: out of the counts, badges, totals, urgent lines and inbox; its own state and section', () => {
  const aside = { setAside: { at: T(0) } };
  const waiting = [sess('card', { needs: [{ kind: 'decision', title: 'Ship it?' }] }), sess('ap', { status: 'waiting_approval' })];
  const opts = { timelines: { ap: tl('ap', [approval('1', 'ls')]) } };
  const before = state(waiting, opts);
  assert.equal(selectWaitingCount(before), 2);
  assert.equal(selectInbox(before).length, 1);

  const s = state([...waiting.map((x) => ({ ...x, ...aside })), sess('idle')], opts);
  assert.equal(sessionMarkState(s, s.sessions.card!), 'aside');
  assert.equal(sessionMarkState(s, s.sessions.ap!), 'aside', 'an agent that is stopped can be set aside too');
  assert.equal(selectWaitingCount(s), 0);
  assert.equal(machineTotalsLabel(selectMachineSummary(s, 'm1')), '3');
  assert.deepEqual(selectInbox(s), []);
  const row = selectWorkspaceRow(s, 'w1');
  assert.equal(row.urgent, null);
  assert.equal(row.counts.waiting, 0);
  assert.equal(row.counts.aside, 2);
  assert.deepEqual(row.marks.map((m) => m.state), ['aside', 'aside', 'idle'], 'after done, before idle');
  const sections = selectSessionsByState(s);
  assert.deepEqual(sections.map((x) => [x.key, x.lines.length]), [['aside', 2], ['idle', 1]]);
  assert.ok(sections[0]!.lines.every((l) => l.line.needs === undefined), 'no pills');
  assert.deepEqual(nowFeed(sections, Date.parse(T(1))).aside.map((l) => l.line.sessionId).sort(), ['ap', 'card']);
  // In the tree it stays where it was.
  const order = (st: BizziState): string[] => selectWorkspaceBreakdown(st, 'w1').map((l) => l.sessionId);
  assert.deepEqual(order(s).filter((id) => id !== 'idle'), order(before));
  // A leftover flag on a session that needs nothing changes nothing.
  const left = state([sess('x', aside)]);
  assert.equal(sessionMarkState(left, left.sessions.x!), 'idle');
});

test('rows carry what a waiting session needs, and re-render when it changes', () => {
  const a = state([sess('a', { needs: [{ kind: 'decision', title: 'Ship it?' }] })]);
  const b = state([sess('a', { needs: [{ kind: 'question', title: 'Ship it?' }] })]);
  const line = selectWorkspaceBreakdown(a, 'w1')[0]!;
  assert.deepEqual(line.needs, [{ kind: 'decision', count: 1, text: 'Ship it?' }]);
  assert.equal(line.clearable, true);
  assert.deepEqual(selectWorkspaceRow(a, 'w1').urgent?.needs, line.needs);
  assert.equal(breakdownEqual([line], selectWorkspaceBreakdown(b, 'w1')), false);
  assert.equal(workspaceRowEqual(selectWorkspaceRow(a, 'w1'), selectWorkspaceRow(b, 'w1')), false);
});

test('a finished session you have not seen shows its answer', () => {
  const s = state([sess('a', { doneSeq: 9, seenThrough: 5, answer: 'Yes, it fits' }), sess('seen', { answer: 'Old news' })]);
  const lines = new Map(selectWorkspaceBreakdown(s, 'w1').map((l) => [l.sessionId, l.reason]));
  assert.equal(lines.get('a'), 'Yes, it fits');
  assert.equal(lines.get('seen'), undefined);
  assert.equal(selectWorkspaceRow(s, 'w1').urgent?.text, 'Yes, it fits');
});
