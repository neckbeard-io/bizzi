import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BizziError, NO_CAPABILITIES as NO_SESSION, sessionChannel } from '@bizzi/protocol';
import type { SessionInfo } from '@bizzi/protocol';
import { BizziClient, BizziStore, createManualScheduler, selectInbox } from '../src/index.ts';
import { FakeServer, waitFor } from './fake-server.ts';

const SESSION: SessionInfo = {
  id: 's_1',
  machineId: 'm_1',
  workspaceId: 'w_1',
  agent: 'claude',
  mode: 'structured',
  status: 'idle',
  createdAt: '2026-11-05T00:00:00Z',
  updatedAt: '2026-11-05T00:00:00Z',
  lastSeq: 0,
};

async function setup(t: TestContext) {
  const server = await FakeServer.start();
  server.handlers.set('sessions.list', () => ({ sessions: [SESSION] }));
  server.handlers.set('session.get', () => ({ session: SESSION, capabilities: NO_SESSION }));
  const client = new BizziClient({ backoff: { baseMs: 10, maxMs: 20 }, requestTimeoutMs: 1000 });
  const scheduler = createManualScheduler();
  const store = new BizziStore(client, { scheduler });
  t.after(async () => {
    store.dispose();
    client.close();
    await server.stop();
  });
  await client.connect(server.url, 'secret');
  await waitFor(() => server.requests.some((r) => r.method === 'sessions.list'));
  await new Promise((r) => setTimeout(r, 20));
  scheduler.flush();
  return { server, client, store, scheduler };
}

test('store loads lists after the handshake and subscribes to global', async (t) => {
  const { server, store } = await setup(t);
  const s = store.getState();
  assert.equal(s.connection.state, 'open');
  assert.equal(s.machine?.id, 'm_1');
  assert.equal(s.sessions['s_1']?.agent, 'claude');
  assert.ok(s.workspaces);
  assert.ok(server.requests.some((r) => r.method === 'subscribe' && (r.params as { ch: string }).ch === 'global'));
});

test('frame batching: many deltas → one notification; unrelated selectors stay stable', async (t) => {
  const { server, store, scheduler } = await setup(t);
  await store.openSession('s_1');
  scheduler.flush();
  const ch = sessionChannel('s_1');
  server.push(ch, { type: 'turn.started', data: { turnId: 't_1', input: [{ type: 'text', text: 'hi' }] } });
  server.push(ch, { type: 'message.delta', data: { messageId: 'a', role: 'assistant', text: 'A' } });
  server.push(ch, { type: 'message.completed', data: { messageId: 'a', role: 'assistant', text: 'A done' } });
  await waitFor(() => store.client.lastSeq(ch) === 3);
  scheduler.flush();

  const rowA = store.select((s) => s.timelines['s_1']?.items['msg:a']);
  const order = store.select((s) => s.timelines['s_1']?.order);
  const firstA = rowA.getSnapshot();
  const firstOrder = order.getSnapshot();
  assert.ok(firstA);

  let notified = 0;
  store.subscribe(() => notified++);
  server.push(ch, { type: 'message.delta', data: { messageId: 'b', role: 'assistant', text: 'x' } });
  for (let i = 0; i < 199; i++) server.push(ch, { type: 'message.delta', data: { messageId: 'b', role: 'assistant', text: 'x' } });
  await waitFor(() => store.client.lastSeq(ch) === 203);
  assert.equal(notified, 0, 'nothing is notified before the frame');
  assert.equal(scheduler.pending, 1, 'exactly one frame is scheduled');
  scheduler.flush();
  assert.equal(notified, 1, 'one notification for 200 deltas');
  const b = store.getState().timelines['s_1']?.items['msg:b'];
  assert.ok(b?.kind === 'message' && b.text.length === 200);
  assert.equal(rowA.getSnapshot(), firstA, 'row A did not change');
  assert.notEqual(order.getSnapshot(), firstOrder, 'order changed (new item)');

  // A further delta to b leaves both row A and the order untouched.
  const orderAfter = order.getSnapshot();
  server.push(ch, { type: 'message.delta', data: { messageId: 'b', role: 'assistant', text: 'y' } });
  await waitFor(() => store.client.lastSeq(ch) === 204);
  scheduler.flush();
  assert.equal(order.getSnapshot(), orderAfter);
  assert.equal(rowA.getSnapshot(), firstA);
});

test('terminal output bypasses the store', async (t) => {
  const { server, store, scheduler } = await setup(t);
  await store.openSession('s_1');
  scheduler.flush();
  const chunks: string[] = [];
  store.terminal.subscribe('s_1', (c) => chunks.push(new TextDecoder().decode(c)));
  const v = store.getState().version;
  server.push(sessionChannel('s_1'), { type: 'term.output', data: { dataBase64: Buffer.from('hello').toString('base64') } });
  await waitFor(() => chunks.length === 1);
  assert.equal(chunks[0], 'hello');
  assert.equal(scheduler.pending, 0);
  assert.equal(store.getState().version, v);
});

test('inbox collects pending approvals, and sessions waiting for approval are watched automatically', async (t) => {
  const { server, store, scheduler } = await setup(t);
  const ch = sessionChannel('s_2');
  server.push(ch, { type: 'turn.started', data: { turnId: 't', input: [] } }, { send: false });
  server.push(ch, { type: 'approval.requested', data: { approvalId: 'ap_9', kind: 'shell', title: 'rm -rf build', editable: false, options: ['allow', 'deny'] } }, { send: false });
  server.handlers.set('session.get', (p) => ({ session: { ...SESSION, id: p.sessionId, status: 'waiting_approval' }, capabilities: NO_SESSION }));
  server.push('global', { type: 'session.updated', data: { session: { ...SESSION, id: 's_2', status: 'waiting_approval' } } });
  // The global event is applied at the next frame; that triggers the subscription to s_2.
  await waitFor(() => {
    scheduler.flush();
    return store.client.lastSeq(ch) === 2;
  });
  scheduler.flush();
  const inbox = selectInbox(store.getState());
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0]?.sessionId, 's_2');
  assert.equal(inbox[0]?.item.kind, 'approval');
});

test('install jobs that finished before the client connected are not brought back by the replay', async (t) => {
  const server = await FakeServer.start();
  const client = new BizziClient({ backoff: { baseMs: 10, maxMs: 20 }, requestTimeoutMs: 1000 });
  const scheduler = createManualScheduler();
  const store = new BizziStore(client, { scheduler });
  t.after(async () => {
    store.dispose();
    client.close();
    await server.stop();
  });
  // History from before this client: a finished update, a detected version change, and an install still running.
  server.push('global', { type: 'install.progress', data: { agent: 'codex', jobId: 'job_old', stage: 'install', step: 1, total: 2 } });
  server.push('global', { type: 'install.progress', data: { agent: 'codex', jobId: 'job_old', stage: 'done', step: 2, total: 2, done: true, ok: true } });
  server.push('global', { type: 'install.progress', data: { agent: 'codex', jobId: 'watch_1', stage: 'detected', message: 'codex 0.1 → 0.2 installed', done: true, ok: true } });
  server.push('global', { type: 'install.progress', data: { agent: 'opencode', jobId: 'job_run', stage: 'install', step: 1, total: 2 } });
  await client.connect(server.url, 'secret');
  await waitFor(() => client.lastSeq('global') === 4 && client.replayEnd('global') === 4);
  scheduler.flush();
  assert.deepEqual(Object.keys(store.getState().jobs), ['job_run']);

  // Live events still show: the running job finishing, and a new detection.
  server.push('global', { type: 'install.progress', data: { agent: 'opencode', jobId: 'job_run', stage: 'done', step: 2, total: 2, done: true, ok: true } });
  server.push('global', { type: 'install.progress', data: { agent: 'codex', jobId: 'watch_2', stage: 'detected', message: 'codex 0.2 → 0.3 installed', done: true, ok: true } });
  await waitFor(() => client.lastSeq('global') === 6);
  scheduler.flush();
  const jobs = store.getState().jobs;
  assert.deepEqual(Object.keys(jobs).sort(), ['job_run', 'watch_2']);
  assert.equal(jobs.job_run?.done, true);
  assert.equal(jobs.job_run?.log.length, 2);
});

test('replayed session and workspace history does not override the loaded lists', async (t) => {
  const server = await FakeServer.start();
  server.handlers.set('sessions.list', () => ({ sessions: [SESSION] }));
  server.handlers.set('session.get', () => ({ session: SESSION, capabilities: NO_SESSION }));
  const client = new BizziClient({ backoff: { baseMs: 10, maxMs: 20 }, requestTimeoutMs: 1000 });
  const scheduler = createManualScheduler();
  const store = new BizziStore(client, { scheduler });
  t.after(async () => {
    store.dispose();
    client.close();
    await server.stop();
  });
  // History: s_1 once waited on an approval, s_gone was created and later deleted, s_old's last
  // snapshot never made it into the current list.
  const old = { ...SESSION, status: 'waiting_approval' as const };
  server.push('global', { type: 'session.created', data: { session: { ...SESSION, id: 's_gone' } } });
  server.push('global', { type: 'session.updated', data: { session: old } });
  server.push('global', { type: 'session.created', data: { session: { ...SESSION, id: 's_old', status: 'running' } } });
  server.push('global', { type: 'session.removed', data: { sessionId: 's_gone', workspaceId: 'w_1' } });
  server.push('global', { type: 'workspace.created', data: { workspace: { id: 'w_old', machineId: 'm_1', path: '/tmp/old', name: 'old', createdAt: SESSION.createdAt } } as never });
  await client.connect(server.url, 'secret');
  await waitFor(() => client.lastSeq('global') === 5 && server.requests.some((r) => r.method === 'sessions.list'));
  await new Promise((r) => setTimeout(r, 20));
  scheduler.flush();
  const s = store.getState();
  assert.deepEqual(Object.keys(s.sessions), ['s_1']);
  assert.equal(s.sessions.s_1?.status, 'idle');
  assert.equal(s.workspaces?.w_old, undefined);
  assert.ok(!server.requests.some((r) => r.method === 'session.get'), 'no session opened for a long-gone approval');

  // Live updates still apply.
  server.push('global', { type: 'session.updated', data: { session: { ...SESSION, status: 'running' } } });
  await waitFor(() => client.lastSeq('global') === 6);
  scheduler.flush();
  assert.equal(store.getState().sessions.s_1?.status, 'running');
});

test('opening a session applies its replayed history at once, not frame by frame', async (t) => {
  const { server, store, client, scheduler } = await setup(t);
  const ch = sessionChannel('s_1');
  server.push(ch, { type: 'turn.started', data: { turnId: 't_1', input: [{ type: 'text', text: 'hi' }] } });
  server.push(ch, { type: 'message.delta', data: { messageId: 'a', role: 'assistant', text: 'Hel' } });
  server.push(ch, { type: 'message.completed', data: { messageId: 'a', role: 'assistant', text: 'Hello' } });
  server.push(ch, { type: 'turn.completed', data: { turnId: 't_1', stopReason: 'end_turn' } } as never);
  // The first half of the replay arrives; the rest is still on its way.
  server.replayUpTo = 2;
  await store.openSession('s_1');
  await waitFor(() => client.lastSeq(ch) === 2);
  assert.equal(client.catchingUp(ch), true);
  scheduler.flush();
  assert.equal(store.getState().timelines.s_1?.order.length, 0, 'nothing shown mid-replay');
  assert.equal(store.getState().sessions.s_1?.status, 'idle', 'an old turn does not show the session running');

  for (const ev of server.logs.get(ch)!.slice(2)) server.sendRaw(ev);
  await waitFor(() => client.lastSeq(ch) === 4);
  assert.equal(client.catchingUp(ch), false);
  scheduler.flush();
  const tl = store.getState().timelines.s_1;
  const msg = tl?.items['msg:a'];
  assert.ok(msg?.kind === 'message' && msg.text === 'Hello');
  assert.equal(store.getState().sessions.s_1?.status, 'idle');

  // Live events after the replay apply on the next frame as before.
  server.push(ch, { type: 'turn.started', data: { turnId: 't_2', input: [{ type: 'text', text: 'again' }] } });
  await waitFor(() => client.lastSeq(ch) === 5);
  scheduler.flush();
  assert.equal(store.getState().sessions.s_1?.status, 'running');
});

test('closing a session mid-replay applies what it already received', async (t) => {
  const { server, store, client, scheduler } = await setup(t);
  const ch = sessionChannel('s_1');
  server.push(ch, { type: 'message.completed', data: { messageId: 'a', role: 'assistant', text: 'one' } });
  server.push(ch, { type: 'message.completed', data: { messageId: 'b', role: 'assistant', text: 'two' } });
  server.replayUpTo = 1;
  await store.openSession('s_1');
  await waitFor(() => client.lastSeq(ch) === 1);
  scheduler.flush();
  assert.equal(store.getState().timelines.s_1?.order.length, 0);
  await store.closeSession('s_1');
  scheduler.flush();
  assert.ok(store.getState().timelines.s_1?.items['msg:a']);
});

test('login sessions and hidden workspaces stay out of the lists', async (t) => {
  const server = await FakeServer.start();
  const login: SessionInfo = { ...SESSION, id: 's_login', workspaceId: 'w_home', mode: 'terminal', title: 'Log in to claude', purpose: 'login' };
  const ws = { machineId: 'm_1', kind: 'dir' as const, createdAt: '2026-11-05T00:00:00Z' };
  server.handlers.set('sessions.list', () => ({ sessions: [SESSION, login] }));
  server.handlers.set('workspaces.list', () => ({
    workspaces: [
      { ...ws, id: 'w_1', name: 'repo', path: '/repo' },
      { ...ws, id: 'w_home', name: 'Home', path: '/home', hidden: true },
    ],
  }));
  server.handlers.set('session.get', () => ({ session: login, capabilities: NO_SESSION }));
  const client = new BizziClient({ backoff: { baseMs: 10, maxMs: 20 }, requestTimeoutMs: 1000 });
  const scheduler = createManualScheduler();
  const store = new BizziStore(client, { scheduler });
  t.after(async () => {
    store.dispose();
    client.close();
    await server.stop();
  });
  await client.connect(server.url, 'secret');
  await waitFor(() => server.requests.some((r) => r.method === 'sessions.list') && server.requests.some((r) => r.method === 'workspaces.list'));
  await new Promise((r) => setTimeout(r, 20));
  scheduler.flush();

  let s = store.getState();
  assert.deepEqual(Object.keys(s.sessions), ['s_1']);
  assert.equal(s.loginSessions['s_login']?.title, 'Log in to claude');
  assert.deepEqual(Object.keys(s.workspaces ?? {}), ['w_1']);

  // The user adding the hidden directory turns it into a regular workspace.
  server.push('global', { type: 'workspace.updated', data: { workspace: { ...ws, id: 'w_home', name: 'home', path: '/home' } } });
  await waitFor(() => { scheduler.flush(); return 'w_home' in (store.getState().workspaces ?? {}); });
  s = store.getState();
  assert.deepEqual(Object.keys(s.workspaces ?? {}).sort(), ['w_1', 'w_home']);
});

test('a model list the machine could not give is asked for again once it is back', async (t) => {
  const { server, client, store, scheduler } = await setup(t);
  const MODELS = [{ id: 'claude-opus-5-5' }];
  let reachable = false;
  server.handlers.set('agents.models', () => {
    if (!reachable) throw new BizziError('machine_offline', 'restarting');
    return { models: MODELS };
  });
  await store.loadModels('m_1', 'claude');
  scheduler.flush();
  assert.deepEqual(store.getState().models['m_1:claude'], [], 'shown as free text while it fails');

  // The machine comes back: the reconnect reloads it, and the failed list with it.
  reachable = true;
  const before = server.requests.filter((r) => r.method === 'agents.models').length;
  server.dropAll();
  await waitFor(() => server.requests.filter((r) => r.method === 'agents.models').length > before && client.isOpen());
  await new Promise((r) => setTimeout(r, 20));
  scheduler.flush();
  assert.deepEqual(store.getState().models['m_1:claude'], MODELS);

  // A list that loaded isn't asked for again on the next reconnect.
  const after = server.requests.filter((r) => r.method === 'agents.models').length;
  server.dropAll();
  await waitFor(() => server.requests.filter((r) => r.method === 'sessions.list').length >= 3 && client.isOpen());
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(server.requests.filter((r) => r.method === 'agents.models').length, after);
});

test('freshenModels asks again for an old model list and keeps it when that fails', async (t) => {
  const { server, store, scheduler } = await setup(t);
  let models = [{ id: 'old' }];
  let fail = false;
  server.handlers.set('agents.models', () => {
    if (fail) throw new BizziError('machine_offline', 'restarting');
    return { models };
  });
  const shown = () => (scheduler.flush(), store.getState().models['m_1:claude']);
  await store.freshenModels('m_1', 'claude');
  assert.deepEqual(shown(), [{ id: 'old' }]);
  models = [{ id: 'new' }];
  await store.freshenModels('m_1', 'claude');
  assert.deepEqual(shown(), [{ id: 'old' }], 'a recent list is kept');
  await store.freshenModels('m_1', 'claude', 0);
  assert.deepEqual(shown(), [{ id: 'new' }]);
  fail = true;
  await store.freshenModels('m_1', 'claude', 0);
  assert.deepEqual(shown(), [{ id: 'new' }]);
});

test('an older node that cannot list models is not asked again', async (t) => {
  const { server, store, scheduler } = await setup(t);
  // The fake server answers `unsupported` for methods without a handler.
  await store.loadModels('m_1', 'claude');
  scheduler.flush();
  const asked = server.requests.filter((r) => r.method === 'agents.models').length;
  server.dropAll();
  await waitFor(() => server.requests.filter((r) => r.method === 'sessions.list').length >= 2);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(server.requests.filter((r) => r.method === 'agents.models').length, asked);
});

test('event pacing: a lone event shows on the next frame, a stream at most every eventIntervalMs, user changes at once', async (t) => {
  const server = await FakeServer.start();
  server.handlers.set('sessions.list', () => ({ sessions: [SESSION] }));
  server.handlers.set('session.get', () => ({ session: SESSION, capabilities: NO_SESSION }));
  const client = new BizziClient({ backoff: { baseMs: 10, maxMs: 20 }, requestTimeoutMs: 1000 });
  const scheduler = createManualScheduler();
  const store = new BizziStore(client, { scheduler, eventIntervalMs: 80 });
  t.after(async () => {
    store.dispose();
    client.close();
    await server.stop();
  });
  await client.connect(server.url, 'secret');
  await waitFor(() => server.requests.some((r) => r.method === 'sessions.list'));
  await waitFor(() => scheduler.pending > 0);
  scheduler.flush();
  await store.openSession('s_1');
  scheduler.flush();
  const ch = sessionChannel('s_1');
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const delta = (text: string) => server.push(ch, { type: 'message.delta', data: { messageId: 'a', role: 'assistant', text } });
  const text = () => {
    const item = store.getState().timelines['s_1']?.items['msg:a'];
    return item?.kind === 'message' ? item.text : '';
  };

  await sleep(100);
  delta('a');
  await waitFor(() => client.lastSeq(ch) === 1);
  assert.equal(scheduler.pending, 1, 'after a quiet spell the event gets the next frame');
  scheduler.flush();
  assert.equal(text(), 'a');

  delta('b');
  delta('c');
  await waitFor(() => client.lastSeq(ch) === 3);
  assert.equal(scheduler.pending, 0, 'right after a flush the stream waits');
  await waitFor(() => scheduler.pending === 1);
  scheduler.flush();
  assert.equal(text(), 'abc', 'both deltas land in one flush');

  delta('d');
  await waitFor(() => client.lastSeq(ch) === 4);
  assert.equal(scheduler.pending, 0);
  store.selectMachine('m_2');
  assert.equal(scheduler.pending, 1, 'a change the user makes is not held back');
  scheduler.flush();
  assert.equal(text(), 'abcd');
});

test('a message a restarting machine refuses is sent again until it is back; other refusals are not', async (t) => {
  const { server, store } = await setup(t);
  const answers = [
    () => { throw new BizziError('conflict', 'node is shutting down; not accepting new turns', { restarting: true }); },
    () => { throw new BizziError('machine_offline', 'machine m_1 is offline', { machineId: 'm_1' }); },
    () => ({ turnId: 't_9' }),
  ];
  let calls = 0;
  server.handlers.set('session.send', () => answers[calls++]!());
  assert.deepEqual(await store.send('s_1', 'hello'), { turnId: 't_9' });
  assert.equal(calls, 3);

  calls = 0;
  server.handlers.set('session.send', () => {
    calls++;
    throw new BizziError('conflict', 'a turn is already in progress');
  });
  await assert.rejects(store.send('s_1', 'x'), /already in progress/);
  server.handlers.set('session.send', () => {
    calls++;
    throw new BizziError('machine_offline', 'machine m_1 is offline', { machineId: 'm_1' });
  });
  await assert.rejects(store.send('s_1', 'x'), /offline/);
  assert.equal(calls, 2);
});
