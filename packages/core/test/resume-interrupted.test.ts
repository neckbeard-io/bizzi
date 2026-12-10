import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionChannel, type AgentAdapter, type ChannelEvent } from '@bizzi/protocol';
import { createNode } from '../src/node.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESTART_CAUSE_FILE, takeRestartCause } from '../src/restart-cause.ts';
import { CONTINUE_AFTER_RESTART, MAX_AUTO_RESUMES, MAX_EXTERNAL_RESUMES, MAX_PLANNED_RESUMES, continueAfterRestart } from '../src/sessions.ts';
import { Store } from '../src/store.ts';
import { FakeAdapter } from '../src/testing/index.ts';
import { tempDir, waitFor } from './helpers.ts';

function node(dataDir: string, adapters: AgentAdapter[], resumeInterrupted = true) {
  return createNode({ dataDir, adapters, version: '0.0.0-test', machineName: 'test-machine', interruptGraceMs: 200, resumeInterrupted, resumeDelayMs: 0 });
}

const turnsStarted = (events: ChannelEvent[]) => events.filter((e) => e.type === 'turn.started').map((e) => (e.data as { input: { text?: string }[] }).input[0]?.text);

/** A node with one idle session and one cut off mid-turn (waiting on an approval), then shut down. */
async function interruptedRun(dir: string): Promise<{ busy: string; quiet: string; ref: string }> {
  const n1 = await node(dir, [new FakeAdapter()]);
  const { workspace } = await n1.call('workspace.create', { path: dir + '/ws', create: true });
  const { session: busy } = await n1.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  const { session: quiet } = await n1.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await waitFor(() => n1.sessions.list().every((s) => s.status === 'idle'));
  await n1.call('session.send', { sessionId: quiet.id, input: [{ type: 'text', text: 'hello' }] });
  await waitFor(() => n1.sessions.get(quiet.id).session.status === 'idle' && n1.sessions.get(quiet.id).session.agentSessionRef);
  await n1.call('session.send', { sessionId: busy.id, input: [{ type: 'text', text: '/approve deploy' }] });
  await waitFor(() => n1.sessions.get(busy.id).session.status === 'waiting_approval');
  const ref = n1.sessions.get(busy.id).session.agentSessionRef!;
  await n1.close();
  return { busy: busy.id, quiet: quiet.id, ref };
}

test('a turn cut off by a shutdown continues on its own after the restart; idle sessions stay put', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const { busy, quiet, ref } = await interruptedRun(dir.path);

  const fake2 = new FakeAdapter();
  const n2 = await node(dir.path, [fake2]);
  t.after(() => n2.close());
  await waitFor(() => fake2.starts.length === 1, 5000, 'the interrupted session to start');
  assert.equal(fake2.starts[0]?.resumeRef, ref, 'resumed the same conversation');
  await waitFor(() => turnsStarted(n2.bus.replay(sessionChannel(busy))).includes(CONTINUE_AFTER_RESTART));
  const events = n2.bus.replay(sessionChannel(busy));
  assert.ok(events.some((e) => e.type === 'session.restarted'), 'the restart divider closes as usual');
  // bizzi's own message is marked as such and never names the session.
  const cont = events.find((e) => e.type === 'turn.started' && (e.data as { input: { text?: string }[] }).input[0]?.text === CONTINUE_AFTER_RESTART);
  assert.equal((cont?.data as { auto?: boolean }).auto, true);
  assert.equal(n2.sessions.get(busy).session.title, '/approve deploy');
  await waitFor(() => n2.sessions.get(busy).session.status === 'idle');
  assert.equal(turnsStarted(n2.bus.replay(sessionChannel(quiet))).includes(CONTINUE_AFTER_RESTART), false, 'an idle session is not poked');
});

test('a node killed mid-turn (turn still open at load) resumes it too', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const { busy } = await interruptedRun(dir.path);
  killMidTurn(dir.path, busy);

  const fake2 = new FakeAdapter();
  const n2 = await node(dir.path, [fake2]);
  t.after(() => n2.close());
  await waitFor(() => turnsStarted(n2.bus.replay(sessionChannel(busy))).includes(CONTINUE_AFTER_RESTART));
  assert.equal(fake2.starts.length, 1);
});

/** What a SIGKILL leaves: the turn never closed, so no interruptedTurn mark was written. */
function killMidTurn(dir: string, id: string, extra: Record<string, unknown> = {}): void {
  const store = new Store(dir);
  for (const row of store.listSessions()) {
    if (row.info.id !== id) continue;
    store.putSession({ info: { ...row.info, status: 'running' }, state: { ...row.state, interruptedTurn: undefined, currentTurnId: 't_killed', ...extra } });
  }
  store.close();
}

function setState(dir: string, id: string, extra: Record<string, unknown>): void {
  const store = new Store(dir);
  for (const row of store.listSessions()) if (row.info.id === id) store.putSession({ info: row.info, state: { ...row.state, ...extra } });
  store.close();
}

test(`after ${MAX_AUTO_RESUMES} automatic resumes after crashes in a row, bizzi leaves a notice instead`, async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const { busy } = await interruptedRun(dir.path);
  killMidTurn(dir.path, busy, { autoResumes: MAX_AUTO_RESUMES });

  const fake2 = new FakeAdapter();
  const n2 = await node(dir.path, [fake2]);
  t.after(() => n2.close());
  const notice = await waitFor(() => n2.bus.replay(sessionChannel(busy)).find((e) => e.type === 'error' && (e.data as { code?: string }).code === 'resume_skipped'));
  assert.match((notice.data as { message: string }).message, /Send a message to continue/);
  assert.equal(fake2.starts.length, 0, 'nothing was started');

  // A message from someone resets the count.
  await n2.call('session.send', { sessionId: busy, input: [{ type: 'text', text: 'carry on' }] });
  await waitFor(() => n2.sessions.get(busy).session.status === 'idle');
  await n2.close();
  const after = new Store(dir.path);
  t.after(() => after.close());
  assert.equal(after.listSessions().find((r) => r.info.id === busy)?.state.autoResumes, undefined);
});

/** What `install:local` leaves in the data dir before it restarts bizzi from inside a session. */
function causedBy(dataDir: string, sessionId: string, at = new Date()): void {
  writeFileSync(join(dataDir, RESTART_CAUSE_FILE), JSON.stringify({ reason: 'install:local', sessionId, at: at.toISOString() }));
}

test('clean stops have their own, higher cap: crash resumes do not hold back a planned restart', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const { busy } = await interruptedRun(dir.path);
  setState(dir.path, busy, { autoResumes: MAX_AUTO_RESUMES, plannedResumes: MAX_PLANNED_RESUMES - 1 });

  const fake2 = new FakeAdapter();
  const n2 = await node(dir.path, [fake2]);
  await waitFor(() => turnsStarted(n2.bus.replay(sessionChannel(busy))).includes(CONTINUE_AFTER_RESTART));
  // Cut it off again mid-turn: this time it is at the planned cap.
  await waitFor(() => n2.sessions.get(busy).session.status === 'idle');
  await n2.call('session.send', { sessionId: busy, input: [{ type: 'text', text: '/approve deploy' }] });
  await waitFor(() => n2.sessions.get(busy).session.status === 'waiting_approval');
  // This session ran the install that restarts bizzi: its own restarts count against the planned cap.
  causedBy(dir.path, busy);
  await n2.close();
  // That send reset the counts; put the session back at the planned cap.
  setState(dir.path, busy, { plannedResumes: MAX_PLANNED_RESUMES });

  const fake3 = new FakeAdapter();
  const n3 = await node(dir.path, [fake3]);
  t.after(() => n3.close());
  await waitFor(() => n3.bus.replay(sessionChannel(busy)).find((e) => e.type === 'error' && (e.data as { code?: string }).code === 'resume_skipped'));
  assert.equal(fake3.starts.length, 0, 'nothing was started');
});

/** A node with one session whose turn ended while it left background work running, then shut down. */
async function backgroundRun(dir: string): Promise<{ id: string; ref: string }> {
  const n1 = await node(dir, [new FakeAdapter()]);
  const { workspace } = await n1.call('workspace.create', { path: dir + '/ws', create: true });
  const { session } = await n1.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await waitFor(() => n1.sessions.get(session.id).session.status === 'idle');
  await n1.call('session.send', { sessionId: session.id, input: [{ type: 'text', text: '/bg Watch PR 75 checks' }] });
  await waitFor(() => n1.sessions.get(session.id).session.background?.length === 1 && !n1.sessions.isBusy(session.id));
  assert.equal(n1.sessions.unsafeReason(session.id), 'background work is running', 'an agent update waits for it');
  const ref = n1.sessions.get(session.id).session.agentSessionRef!;
  await n1.close();
  return { id: session.id, ref };
}

const continued = (events: ChannelEvent[]) => turnsStarted(events).find((t) => t?.startsWith('[bizzi] bizzi restarted'));

test('background work a shutdown stopped between turns: the agent is told after the restart and checks on it', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const { id, ref } = await backgroundRun(dir.path);

  const fake2 = new FakeAdapter();
  const n2 = await node(dir.path, [fake2]);
  t.after(() => n2.close());
  const text = await waitFor(() => continued(n2.bus.replay(sessionChannel(id))));
  assert.equal(fake2.starts[0]?.resumeRef, ref, 'resumed the same conversation');
  assert.equal(text, continueAfterRestart({ idle: true, background: [{ kind: 'shell', description: 'Watch PR 75 checks' }] }));
  assert.match(text, /after your last turn ended/);
  assert.match(text, /- Watch PR 75 checks \(shell\)/);
  assert.equal(n2.sessions.get(id).session.background, undefined, 'the dead work is no longer listed');
  await n2.close();
  const store = new Store(dir.path);
  t.after(() => store.close());
  const row = store.listSessions().find((r) => r.info.id === id);
  assert.equal(row?.state.externalResumes, 1, 'counted as a clean stop someone else caused');
  assert.equal(row?.state.plannedResumes, undefined);
});

test('background work still listed at load (the node was killed) gets the same nudge, counted as a crash', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const { id } = await backgroundRun(dir.path);
  // What a SIGKILL leaves: no mark, and the work still listed.
  const store = new Store(dir.path);
  for (const row of store.listSessions()) {
    if (row.info.id !== id) continue;
    store.putSession({ info: { ...row.info, background: [{ id: 'bg_1', kind: 'shell', description: 'Run the dev server' }] }, state: { ...row.state, interruptedTurn: undefined } });
  }
  store.close();

  const n2 = await node(dir.path, [new FakeAdapter()]);
  t.after(() => n2.close());
  const text = await waitFor(() => continued(n2.bus.replay(sessionChannel(id))));
  assert.match(text, /- Run the dev server \(shell\)/);
  await n2.close();
  const after = new Store(dir.path);
  t.after(() => after.close());
  assert.equal(after.listSessions().find((r) => r.info.id === id)?.state.autoResumes, 1);
});

test('a turn cut off with background work running names the work too', () => {
  const text = continueAfterRestart({ background: [{ kind: 'agent', description: 'Review the diff' }] });
  assert.match(text, /cut off partway/);
  assert.match(text, /- Review the diff \(agent\)/);
  assert.equal(continueAfterRestart({}), CONTINUE_AFTER_RESTART);
});

test('resumeInterrupted: false leaves cut-off sessions for the next message', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  await interruptedRun(dir.path);
  const fake2 = new FakeAdapter();
  const n2 = await node(dir.path, [fake2], false);
  t.after(() => n2.close());
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake2.starts.length, 0);
});

test('a rename, a close and a fresh-start mark survive a restart', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const n1 = await node(dir.path, [new FakeAdapter()]);
  const { workspace } = await n1.call('workspace.create', { path: dir.path + '/ws', create: true });
  const { session: renamed } = await n1.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  const { session: stopped } = await n1.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await waitFor(() => n1.sessions.list().every((s) => s.status === 'idle'));
  await n1.call('session.set', { sessionId: renamed.id, title: 'my name' });
  await n1.call('session.stop', { sessionId: stopped.id });
  await n1.close();

  const store = new Store(dir.path);
  t.after(() => store.close());
  const rows = new Map(store.listSessions().map((r) => [r.info.id, r]));
  assert.equal(rows.get(renamed.id)?.state.titleByUser, true, 'agent titles keep away from a renamed session');
  assert.equal(rows.get(stopped.id)?.state.closed, true, 'the close marker is stored, not inferred');
});

test('the continue message says a cut-off tool call was the restart, not the user declining', () => {
  for (const text of [CONTINUE_AFTER_RESTART, continueAfterRestart({ background: [{ kind: 'agent', description: 'Review the diff' }] })]) {
    assert.match(text, /^\[bizzi\] bizzi restarted while you were working, and your last turn was cut off partway\. /);
    assert.match(text, /not from the user/);
    assert.match(text, /The user doesn't want to take this action right now/);
  }
  // After the turn ended nothing was cut off mid-call, so the idle variant doesn't mention it.
  assert.doesNotMatch(continueAfterRestart({ idle: true, background: [{ kind: 'shell', description: 'x' }] }), /not from the user/);
});

test('restarts another session caused only count against the high backstop, so a fan-out helper keeps going', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const { busy } = await interruptedRun(dir.path);
  // Far past the planned cap, but those restarts were someone else's.
  setState(dir.path, busy, { plannedResumes: MAX_PLANNED_RESUMES, externalResumes: MAX_PLANNED_RESUMES + 5 });
  const fake2 = new FakeAdapter();
  const n2 = await node(dir.path, [fake2]);
  t.after(() => n2.close());
  await waitFor(() => turnsStarted(n2.bus.replay(sessionChannel(busy))).includes(CONTINUE_AFTER_RESTART), 5000, 'the helper to continue');
  await waitFor(() => n2.sessions.get(busy).session.status === 'idle');
  await n2.close();
  const after = new Store(dir.path);
  t.after(() => after.close());
  const state = after.listSessions().find((r) => r.info.id === busy)?.state;
  assert.equal(state?.externalResumes, MAX_PLANNED_RESUMES + 6);
  assert.equal(state?.plannedResumes, MAX_PLANNED_RESUMES, 'its own count is untouched');
});

test('the backstop still stops a session cut off by others MAX_EXTERNAL_RESUMES times in a row', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const { busy } = await interruptedRun(dir.path);
  setState(dir.path, busy, { externalResumes: MAX_EXTERNAL_RESUMES });
  const fake2 = new FakeAdapter();
  const n2 = await node(dir.path, [fake2]);
  t.after(() => n2.close());
  await waitFor(() => n2.bus.replay(sessionChannel(busy)).find((e) => e.type === 'error' && (e.data as { code?: string }).code === 'resume_skipped'));
  assert.equal(fake2.starts.length, 0);
});

test('close() marks only the session that caused the restart as self-caused', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const n1 = await node(dir.path, [new FakeAdapter()]);
  const { workspace } = await n1.call('workspace.create', { path: dir.path + '/ws', create: true });
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) ids.push((await n1.call('session.create', { workspaceId: workspace.id, agent: 'claude' })).session.id);
  await waitFor(() => n1.sessions.list().every((s) => s.status === 'idle'));
  for (const id of ids) {
    await n1.call('session.send', { sessionId: id, input: [{ type: 'text', text: '/approve deploy' }] });
    await waitFor(() => n1.sessions.get(id).session.status === 'waiting_approval');
  }
  causedBy(dir.path, ids[0]!);
  await n1.close();
  const store = new Store(dir.path);
  t.after(() => store.close());
  const cut = (id: string) => store.listSessions().find((r) => r.info.id === id)?.state.interruptedTurn;
  assert.equal(cut(ids[0]!)?.self, true);
  assert.equal(cut(ids[0]!)?.planned, true);
  assert.equal(cut(ids[1]!)?.self, undefined);
  assert.equal(cut(ids[1]!)?.planned, true);
});

test('agents get their session id, and helpers their parent id, in the environment', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const fake = new FakeAdapter();
  const n = await node(dir.path, [fake]);
  t.after(() => n.close());
  const { workspace } = await n.call('workspace.create', { path: dir.path + '/ws', create: true });
  const { session } = await n.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await waitFor(() => fake.starts.length === 1);
  assert.equal(fake.starts[0]!.env?.BIZZI_SESSION_ID, session.id);
  assert.equal(fake.starts[0]!.env?.BIZZI_PARENT_SESSION_ID, undefined);
});

test('the restart cause is read once, and ignored when stale or malformed', () => {
  const dir = tempDir();
  try {
    const now = Date.parse('2026-12-08T09:00:00Z');
    causedBy(dir.path, 's_ABC', new Date(now - 60_000));
    assert.deepEqual(takeRestartCause(dir.path, now), { reason: 'install:local', at: '2026-12-08T08:59:00.000Z', sessionId: 's_ABC' });
    assert.equal(takeRestartCause(dir.path, now), undefined, 'removed after reading');
    causedBy(dir.path, 's_ABC', new Date(now - 11 * 60_000));
    assert.equal(takeRestartCause(dir.path, now), undefined, 'stale');
    writeFileSync(join(dir.path, RESTART_CAUSE_FILE), '{"reason":"install:local","sessionId":"../x","at":"2026-12-08T09:00:00Z"}');
    assert.equal(takeRestartCause(dir.path, now)?.sessionId, undefined, 'a malformed id is dropped');
    writeFileSync(join(dir.path, RESTART_CAUSE_FILE), 'not json');
    assert.equal(takeRestartCause(dir.path, now), undefined);
  } finally {
    dir.cleanup();
  }
});

test('close runs beforeStoreClose after the sessions stopped, with the event log still readable', async (t) => {
  const dir = tempDir();
  t.after(dir.cleanup);
  const n = await node(dir.path, [new FakeAdapter()]);
  const { workspace } = await n.call('workspace.create', { path: dir.path + '/ws', create: true });
  const { session } = await n.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await waitFor(() => n.sessions.get(session.id).session.status === 'idle');
  await n.call('session.send', { sessionId: session.id, input: [{ type: 'text', text: '/approve deploy' }] });
  await waitFor(() => n.sessions.get(session.id).session.status === 'waiting_approval');
  let seen: { status: string; interrupted: boolean } | null = null;
  await n.close({
    beforeStoreClose: async () => {
      // What a hub link still relays at this point: the cut-off turn, read from the open store.
      const events = n.bus.replay(sessionChannel(session.id));
      seen = { status: n.sessions.get(session.id).session.status, interrupted: events.some((e) => e.type === 'turn.completed') };
    },
  });
  assert.deepEqual(seen, { status: 'idle', interrupted: true });
});
