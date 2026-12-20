import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GLOBAL_CHANNEL, sessionChannel } from '@bizzi/protocol';
import { FakeAdapter } from '../src/testing/index.ts';
import { cardsPrepareStart } from '../src/sessions.ts';
import { makeNode, record, tempDir, waitFor } from './helpers.ts';

const block = (items: unknown): string => `\n\n\`\`\`bizzi-card\n${JSON.stringify(items)}\n\`\`\``;
const CARDS = [
  { kind: 'question', title: 'Which host?', quote: 'Which one is it?' },
  { kind: 'decision', title: 'Delete the old tables?', options: ['Delete', 'Keep'] },
  { kind: 'answer', title: 'The disk was full' },
];
const REPLIES: Record<string, string> = {
  cards: `The disk was full. Which one is it?\n\nMore text.${block(CARDS)}`,
  answer: `Long text.${block([CARDS[2]])}`,
  plain: 'Done. Should I merge it?',
  broken: 'Done. Should I merge it?\n\n```bizzi-card\n[{"kind":',

};

async function setup(t: { after: (fn: () => unknown) => void }) {
  const dir = tempDir();
  const fake = new FakeAdapter({
    script: (input) => {
      const key = input[0]?.type === 'text' ? input[0].text : '';
      return [{ type: 'text', text: REPLIES[key] ?? 'ok', chunks: 25 }];
    },
  });
  const node = await makeNode(dir.path, [fake], { replyCards: true });
  t.after(async () => {
    await node.close();
    dir.cleanup();
  });
  const { workspace } = await node.call('workspace.create', { path: `${dir.path}/ws`, create: true });
  const { session } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await waitFor(() => node.sessions.get(session.id).session.status === 'idle');
  const ch = record(node, sessionChannel(session.id));
  const say = async (text: string) => {
    const { turnId } = await node.call('session.send', { sessionId: session.id, input: [{ type: 'text', text }] });
    return (await ch.waitFor('turn.completed', (e) => e.data.turnId === turnId)).data;
  };
  return { node, fake, workspace, session, ch, say, info: () => node.sessions.get(session.id).session };
}

test('a marked reply: the block never reaches clients, its items become cards and needs', async (t) => {
  const { ch, say, info } = await setup(t);
  const done = await say('cards');
  const msg = ch.find('message.completed')!;
  assert.equal(msg.data.text, 'The disk was full. Which one is it?\n\nMore text.');
  assert.deepEqual(msg.data.cards, CARDS);
  const streamed = ch.events.filter((e) => e.type === 'message.delta').map((e) => (e.data as { text: string }).text).join('');
  assert.equal(streamed.trimEnd(), msg.data.text);

  const needs = [
    { kind: 'decision', title: 'Delete the old tables?' },
    { kind: 'question', title: 'Which host?' },
  ];
  assert.deepEqual(done.needs, needs);
  assert.equal(done.asks, 'Delete the old tables? (+1 more)');
  assert.equal(done.answer, 'The disk was full');
  assert.deepEqual(info().needs, needs);
});

test('an answer card alone does not make the session wait', async (t) => {
  const { say, info } = await setup(t);
  await say('answer');
  assert.equal(info().needs, undefined);
  assert.equal(info().asks, undefined);
  assert.equal(info().answer, 'The disk was full');
  await say('other');
  assert.equal(info().answer, undefined);
});

test('without a usable block the questions in the text count', async (t) => {
  const { ch, say, info } = await setup(t);
  for (const key of ['plain', 'broken']) {
    await say(key);
    assert.deepEqual(info().needs, [{ kind: 'question', title: 'Should I merge it?' }], key);
  }
  for (const m of ch.events.filter((e) => e.type === 'message.completed')) {
    assert.equal((m.data as { text: string }).text, 'Done. Should I merge it?');
    assert.ok(!('cards' in m.data));
  }
});

test('set aside and clear: undone on request, over with the next turn', async (t) => {
  const { node, session, say, info } = await setup(t);
  const call = (on: boolean) => node.call('session.setAside', { sessionId: session.id, on });
  // Nothing to put off.
  await call(true);
  assert.equal(info().setAside, undefined);

  await say('cards');
  const g = record(node, GLOBAL_CHANNEL);
  const { updatedAt } = info();
  await call(true);
  assert.ok(info().setAside?.at);
  assert.equal(info().updatedAt, updatedAt);
  await g.waitFor('session.updated', (e) => e.data.session.setAside !== undefined);
  await call(false);
  assert.equal(info().setAside, undefined);

  await node.call('session.dismissAsks', { sessionId: session.id });
  assert.equal(info().needs, undefined);
  assert.equal(info().asks, undefined);
  await node.call('session.dismissAsks', { sessionId: session.id, undo: true });
  assert.equal(info().needs?.length, 2);

  await call(true);
  await say('plain');
  assert.equal(info().setAside, undefined);
  assert.equal(info().needs?.length, 1);
  // The earlier clear can't come back over the new reply.
  await node.call('session.dismissAsks', { sessionId: session.id, undo: true });
  assert.equal(info().needs?.length, 1);
});

test('the instructions go to sessions whose replies the user reads', async (t) => {
  const { fake, node, session } = await setup(t);
  assert.match(fake.starts[0]?.systemPromptAppend ?? '', /bizzi-card/);
  const s = node.sessions.get(session.id).session;
  const ws = {} as never;
  assert.deepEqual(await cardsPrepareStart({ ...s, spawnedBy: 's_x', scope: 'child' }, ws), {});
  assert.ok((await cardsPrepareStart({ ...s, spawnedBy: 's_x', scope: 'detached' }, ws)).systemPromptAppend);
  assert.deepEqual(await cardsPrepareStart({ ...s, mode: 'terminal' }, ws), {});
});
