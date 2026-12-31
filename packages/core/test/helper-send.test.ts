import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { BizziError, sessionChannel, type InputBlock } from '@bizzi/protocol';
import type { BizziNode } from '../src/index.ts';
import { FakeAdapter } from '../src/testing/index.ts';
import { makeNode, tempDir, waitFor } from './helpers.ts';

const say = (text: string): InputBlock[] => [{ type: 'text', text }];

async function setup(t: import('node:test').TestContext, steer: boolean) {
  const tmp = tempDir();
  const codex = new FakeAdapter({ agent: 'codex', capabilities: { steer, permissionModes: ['auto'] } });
  const open = () => makeNode(join(tmp.path, 'data'), [new FakeAdapter(), codex], { resumeDelayMs: 10 });
  const node = await open();
  let current = node;
  t.after(async () => {
    await current.close();
    tmp.cleanup();
  });
  const { workspace } = await node.call('workspace.create', { path: join(tmp.path, 'ws'), create: true });
  const { session: parent } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', permissionMode: 'acceptEdits' });
  await waitFor(() => node.sessions.get(parent.id).session.status === 'idle', 5000, 'parent idle');
  const reopen = async () => {
    await current.close();
    return (current = await open());
  };
  return { node, parent, codex, reopen };
}

/** What started each turn, in order. */
function prompts(node: BizziNode, id: string): string[] {
  return node.bus.replay(sessionChannel(id)).flatMap((e) => (e.type === 'turn.started' ? [e.data.input.map((b) => (b.type === 'text' ? b.text : '')).join('|')] : []));
}

test('session_send mid-turn goes into the running turn; between turns it starts one', async (t) => {
  const { node, parent, codex } = await setup(t, true);
  const orch = node.orchestration;
  const { session: h } = await orch.startHelper(parent.id, { agent: 'codex', prompt: '/slow 300' });
  const r = await orch.send(parent.id, h.id, say('also check the docs'));
  assert.equal(r.delivery, 'steered');
  assert.deepEqual(codex.last!.steered, [say('also check the docs')]);
  const steered = node.bus.replay(sessionChannel(h.id)).find((e) => e.type === 'turn.steered');
  assert.equal(steered?.type === 'turn.steered' && steered.data.turnId, r.turnId, 'the turn it reports');
  await orch.wait(parent.id, h.id, 'done', 5000);
  assert.deepEqual(prompts(node, h.id), ['/slow 300'], 'no extra turn');
  assert.equal((await orch.send(parent.id, h.id, say('next'))).delivery, 'started');
});

test('an agent that takes nothing mid-turn gets the messages when its turn ends, and is not done before', async (t) => {
  const { node, parent } = await setup(t, false);
  const orch = node.orchestration;
  const { session: h } = await orch.startHelper(parent.id, { agent: 'codex', prompt: '/slow 200' });
  assert.deepEqual(await orch.send(parent.id, h.id, say('one')), { delivery: 'queued' });
  assert.deepEqual(await orch.send(parent.id, h.id, say('two')), { delivery: 'queued' });
  const w = await orch.wait(parent.id, h.id, 'done', 5000);
  assert.equal(w.reached, true);
  assert.deepEqual(prompts(node, h.id), ['/slow 200', 'one|two'], 'in order, in one turn, before the wait returned');
});

test('a turn the agent refuses to steer (a race, a review) queues instead of failing', async (t) => {
  const { node, parent, codex } = await setup(t, true);
  const orch = node.orchestration;
  const { session: h } = await orch.startHelper(parent.id, { agent: 'codex', prompt: '/slow 150' });
  codex.last!.steer = async () => {
    throw new BizziError('conflict', 'turn/steer rejected');
  };
  assert.equal((await orch.send(parent.id, h.id, say('later'))).delivery, 'queued');
  await orch.wait(parent.id, h.id, 'done', 5000);
  assert.deepEqual(prompts(node, h.id), ['/slow 150', 'later']);
});

test('queued messages go with a stopped helper; an ended or over-budget one is refused', async (t) => {
  const { node, parent } = await setup(t, false);
  const orch = node.orchestration;
  const { session: h } = await orch.startHelper(parent.id, { agent: 'codex', prompt: '/slow 300' });
  await orch.send(parent.id, h.id, say('never'));
  await orch.stop(parent.id, h.id);
  await assert.rejects(orch.send(parent.id, h.id, say('x')), (e: unknown) => e instanceof BizziError && e.code === 'conflict' && /ended/.test(e.message));
  assert.deepEqual(prompts(node, h.id), ['/slow 300']);

  const { session: b } = await orch.startHelper(parent.id, { agent: 'codex', prompt: 'hi', budget: { turns: 1 } });
  await orch.wait(parent.id, b.id, 'done', 5000);
  await assert.rejects(orch.send(parent.id, b.id, say('more')), (e: unknown) => e instanceof BizziError && /budget/.test(e.message));
});

test('a queued message survives a restart, after the cut-off turn continued', async (t) => {
  const { node, parent, reopen } = await setup(t, false);
  const { session: h } = await node.orchestration.startHelper(parent.id, { agent: 'codex', prompt: '/slow 5000' });
  await node.orchestration.send(parent.id, h.id, say('and the tests'));
  const again = await reopen();
  await waitFor(() => prompts(again, h.id).length === 3, 8000, 'both turns after the restart');
  const [, second, third] = prompts(again, h.id);
  assert.match(second!, /^\[bizzi\]/);
  assert.equal(third, 'and the tests');
});
