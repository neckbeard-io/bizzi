import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { BizziError, sessionChannel, type SessionInfo } from '@bizzi/protocol';
import { createNode, hiveChange, type BizziNode } from '../src/index.ts';
import { FakeAdapter } from '../src/testing/index.ts';
import { tempDir, waitFor } from './helpers.ts';

async function setup(t: import('node:test').TestContext, hiveWake: { batchMs?: number; maxWakes?: number } = { batchMs: 20 }) {
  const tmp = tempDir();
  const fake = new FakeAdapter();
  const node = await createNode({
    dataDir: join(tmp.path, 'data'),
    adapters: [fake, new FakeAdapter({ agent: 'shell', modes: ['terminal'] })],
    version: '0.0.0-test',
    machineName: 'test-machine',
    interruptGraceMs: 200,
    hiveWake,
  });
  t.after(async () => {
    await node.close();
    tmp.cleanup();
  });
  const { workspace } = await node.call('workspace.create', { path: join(tmp.path, 'ws'), create: true });
  return { node, workspace, fake };
}

async function idle(node: BizziNode, id: string): Promise<SessionInfo> {
  return waitFor(() => {
    const s = node.sessions.get(id).session;
    return s.status === 'idle' && !node.sessions.isBusy(id) ? s : undefined;
  }, 5000, `${id} idle`);
}

async function rejects(p: Promise<unknown>, code: string, check?: (err: BizziError) => void): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof BizziError, String(err));
    assert.equal(err.code, code, err.message);
    check?.(err);
    return true;
  });
}

/** The automatic turns bizzi started in a session, as text. */
function autoTurns(node: BizziNode, id: string): string[] {
  return node.bus
    .replay(sessionChannel(id))
    .flatMap((e) => (e.type === 'turn.started' && e.data.auto ? [e.data.input.map((b) => (b.type === 'text' ? b.text : '')).join('')] : []));
}

test('hiveChange: done after running, waiting, failed; nothing else', () => {
  assert.equal(hiveChange('running', 'idle'), 'done');
  assert.equal(hiveChange('starting', 'idle'), undefined, 'an agent coming up is not a finished turn');
  assert.equal(hiveChange('running', 'waiting_approval'), 'waiting');
  assert.equal(hiveChange('idle', 'waiting_input'), 'waiting');
  assert.equal(hiveChange('running', 'failed'), 'failed');
  assert.equal(hiveChange('idle', 'idle'), undefined);
  assert.equal(hiveChange('running', 'ended'), undefined);
});

test('one hive per workspace; it gets the hive defaults; ended ones make room, reopening checks again', async (t) => {
  const { node, workspace } = await setup(t);
  const { session: hive } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' });
  assert.equal(hive.role, 'hive');
  assert.equal(hive.model, 'opus', 'hive model default');
  assert.equal(hive.effort, 'low', 'hive effort default');

  await rejects(node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' }), 'conflict', (err) => {
    assert.deepEqual(err.data, { hiveId: hive.id });
  });
  await rejects(node.call('session.create', { workspaceId: workspace.id, agent: 'shell', mode: 'terminal', role: 'hive' }), 'bad_request');
  await rejects(node.call('session.create', { workspaceId: workspace.id, agent: 'claude', hive: { helperModel: 'x' } }), 'bad_request');
  assert.equal(node.sessions.hiveOf(workspace.id)?.id, hive.id);

  // Explicit choices win over the defaults; hive options are kept on the session.
  await node.call('session.stop', { sessionId: hive.id });
  assert.equal(node.sessions.hiveOf(workspace.id), undefined);
  const { session: second } = await node.call('session.create', {
    workspaceId: workspace.id,
    agent: 'claude',
    role: 'hive',
    model: 'sonnet',
    effort: 'medium',
    hive: { helperModel: 'opus', helperEffort: 'high' },
  });
  assert.equal(second.model, 'sonnet');
  assert.equal(second.effort, 'medium');
  assert.deepEqual(second.hive, { helperModel: 'opus', helperEffort: 'high' });

  await rejects(node.call('session.reopen', { sessionId: hive.id }), 'conflict');
  await node.call('session.stop', { sessionId: second.id });
  const reopened = await node.call('session.reopen', { sessionId: hive.id });
  assert.equal(reopened.session.status, 'idle');
});

test("a hive's helpers get its helper model and effort, and the hive's own helper limit with queueing", async (t) => {
  const { node, workspace } = await setup(t);
  await node.call('orchestration.settings.set', { settings: { maxHelpersPerParent: 1, hiveMaxHelpers: 2 } });
  const { session: hive } = await node.call('session.create', {
    workspaceId: workspace.id,
    agent: 'claude',
    role: 'hive',
    hive: { helperModel: 'opus', helperEffort: 'high' },
  });
  await idle(node, hive.id);
  const orch = node.orchestration;
  const a = await orch.startHelper(hive.id, { agent: 'claude', prompt: '/slow 400' });
  assert.equal(a.session.model, 'opus');
  assert.equal(a.session.effort, 'high', 'not the hive’s low effort');
  const b = await orch.startHelper(hive.id, { agent: 'claude', prompt: '/slow 400', effort: 'low' });
  assert.equal(b.session.effort, 'low', 'an explicit effort wins');
  assert.equal(b.queued, false, 'two helpers fit the hive limit though maxHelpersPerParent is 1');
  const c = await orch.startHelper(hive.id, { agent: 'claude', prompt: 'third' });
  assert.equal(c.queued, true, 'over the hive limit: queued, not refused');

  // An ordinary session keeps maxHelpersPerParent and onLimit: fail.
  const { session: plain } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await idle(node, plain.id);
  const p1 = await orch.startHelper(plain.id, { agent: 'claude', prompt: 'x' });
  assert.equal(p1.session.effort, undefined, 'no hive defaults for an ordinary parent');
  await rejects(orch.startHelper(plain.id, { agent: 'claude', prompt: 'y' }), 'conflict');
});

test('the hive is woken when a helper finishes, with its reply, once, and not for helpers it already read', async (t) => {
  const { node, workspace } = await setup(t);
  const { session: hive } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' });
  await idle(node, hive.id);
  const orch = node.orchestration;
  const h = await orch.startHelper(hive.id, { agent: 'claude', prompt: 'build the thing' });
  const turns = await waitFor(() => {
    const t = autoTurns(node, hive.id);
    return t.length > 0 ? t : undefined;
  }, 5000, 'hive woken');
  assert.equal(turns.length, 1);
  assert.match(turns[0]!, /^\[bizzi\] A helper changed:/);
  assert.match(turns[0]!, new RegExp(`\\(${h.session.id}\\) is done: "echo: build the thing"`));
  await idle(node, hive.id);

  // A helper the hive reads after it finished isn't reported again.
  await orch.send(hive.id, h.session.id, [{ type: 'text', text: 'again' }]);
  await idle(node, h.session.id);
  await orch.read(hive.id, h.session.id);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(autoTurns(node, hive.id).length, 1, 'already read: no wake');

  // An ordinary parent isn't woken.
  const { session: plain } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await idle(node, plain.id);
  const ph = await orch.startHelper(plain.id, { agent: 'claude', prompt: 'hi' });
  await idle(node, ph.session.id);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(autoTurns(node, plain.id), []);
});

test('changes that land while the hive works wait for its turn to end, batched into one message', async (t) => {
  const { node, workspace } = await setup(t);
  const { session: hive } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' });
  await idle(node, hive.id);
  const orch = node.orchestration;
  await node.call('session.send', { sessionId: hive.id, input: [{ type: 'text', text: '/slow 500' }] });
  const a = await orch.startHelper(hive.id, { agent: 'claude', prompt: 'one' });
  const b = await orch.startHelper(hive.id, { agent: 'claude', prompt: '/fail broke it' });
  const turns = await waitFor(() => {
    const t = autoTurns(node, hive.id);
    return t.length > 0 ? t : undefined;
  }, 5000, 'hive woken');
  assert.equal(turns.length, 1);
  assert.match(turns[0]!, /^\[bizzi\] 2 helpers changed:/);
  assert.match(turns[0]!, new RegExp(`\\(${a.session.id}\\) is done`));
  assert.match(turns[0]!, new RegExp(`\\(${b.session.id}\\) is done`));
});

test('bizzi stops waking the hive after maxWakes in a row, and a message from the user resets it', async (t) => {
  const { node, workspace } = await setup(t, { batchMs: 10, maxWakes: 1 });
  const { session: hive } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' });
  await idle(node, hive.id);
  const orch = node.orchestration;
  const h = await orch.startHelper(hive.id, { agent: 'claude', prompt: 'one' });
  await waitFor(() => autoTurns(node, hive.id).length === 1, 5000, 'first wake');
  await idle(node, hive.id);
  await orch.send(hive.id, h.session.id, [{ type: 'text', text: 'two' }]);
  const note = await waitFor(
    () => node.bus.replay(sessionChannel(hive.id)).find((e) => e.type === 'error' && e.data.code === 'hive_wakes_paused'),
    5000,
    'paused note',
  );
  assert.ok(note);
  assert.equal(autoTurns(node, hive.id).length, 1);

  await node.call('session.send', { sessionId: hive.id, input: [{ type: 'text', text: 'carry on' }] });
  await idle(node, hive.id);
  await orch.send(hive.id, h.session.id, [{ type: 'text', text: 'three' }]);
  await waitFor(() => autoTurns(node, hive.id).length === 2, 5000, 'woken again after a user message');
});

test("closing a hive with helpers: 'detach' lets them carry on, the default stops them", async (t) => {
  const { node, workspace } = await setup(t);
  const orch = node.orchestration;
  const { session: hive } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' });
  await idle(node, hive.id);
  const kept = await orch.startHelper(hive.id, { agent: 'claude', prompt: '/slow 300' });
  await node.call('session.stop', { sessionId: hive.id, helpers: 'detach' });
  const after = node.sessions.get(kept.session.id).session;
  assert.equal(after.scope, 'detached');
  assert.notEqual(after.status, 'ended');
  await idle(node, kept.session.id);

  const { session: hive2 } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' });
  await idle(node, hive2.id);
  const stopped = await orch.startHelper(hive2.id, { agent: 'claude', prompt: '/slow 300' });
  await node.call('session.stop', { sessionId: hive2.id });
  await waitFor(() => node.sessions.get(stopped.session.id).session.status === 'ended', 5000, 'child stopped with the hive');
});
