import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionChannel, type ImportedHistoryItem, type NativeSession } from '@bizzi/protocol';
import { FakeAdapter } from '../src/testing/index.ts';
import { makeNode, record, tempDir, waitFor } from './helpers.ts';

const REF_A = '11111111-1111-4111-8111-111111111111';
const REF_B = '22222222-2222-4222-8222-222222222222';

/** A fake claude adapter that lists two conversations and has history for REF_A. */
function nativeFake(calls: { list: string[]; history: string[] } = { list: [], history: [] }) {
  const fake = new FakeAdapter();
  const history: ImportedHistoryItem[] = [
    { kind: 'user', text: 'find me a food show', at: '2026-11-25T02:53:00.000Z' },
    { kind: 'tool', name: 'Bash', toolKind: 'shell', text: 'curl plex' },
    { kind: 'assistant', text: 'Try this one.' },
  ];
  Object.assign(fake, {
    async listNativeSessions(cwd: string, opts: { limit: number }): Promise<Omit<NativeSession, 'sessionId'>[]> {
      calls.list.push(cwd);
      return [
        { agent: 'claude', ref: REF_B, preview: 'older one', updatedAt: '2026-11-20T00:00:00.000Z' },
        { agent: 'claude', ref: REF_A, title: 'Food shows', preview: 'find me a food show', updatedAt: '2026-11-26T00:00:00.000Z' },
      ].slice(0, opts.limit) as Omit<NativeSession, 'sessionId'>[];
    },
    async readNativeHistory(ref: string, opts: { maxItems: number }) {
      calls.history.push(ref);
      if (ref !== REF_A) return undefined;
      return { items: history.slice(-opts.maxItems), omitted: 2 };
    },
  });
  return { fake, history, calls };
}

async function setup(t: { after: (fn: () => unknown) => void }, fake: FakeAdapter) {
  const dir = tempDir();
  const node = await makeNode(dir.path, [fake]);
  t.after(async () => {
    await node.close();
    dir.cleanup();
  });
  const { workspace } = await node.call('workspace.create', { path: dir.path + '/ws', create: true });
  return { node, workspace };
}

test('sessions.native lists the agent conversations newest first and marks the ones bizzi has', async (t) => {
  const { fake, calls } = nativeFake();
  const { node, workspace } = await setup(t, fake);

  const before = await node.call('sessions.native', { workspaceId: workspace.id });
  assert.deepEqual(
    before.sessions.map((s) => s.ref),
    [REF_A, REF_B],
  );
  assert.ok(calls.list.includes(workspace.path));
  assert.equal(before.sessions[0]?.sessionId, undefined);

  const { session } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', resumeRef: REF_A });
  const after = await node.call('sessions.native', { workspaceId: workspace.id });
  assert.equal(after.sessions.find((s) => s.ref === REF_A)?.sessionId, session.id);
  assert.equal(after.sessions.find((s) => s.ref === REF_B)?.sessionId, undefined);

  // Another agent has nothing to list.
  assert.deepEqual((await node.call('sessions.native', { workspaceId: workspace.id, agent: 'codex' })).sessions, []);
});

test('a session that resumes a conversation shows its earlier history before anything else', async (t) => {
  const { fake, history } = nativeFake();
  const { node, workspace } = await setup(t, fake);

  const { session } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', resumeRef: REF_A });
  const ch = record(node, sessionChannel(session.id));
  const imported = await ch.waitFor('history.imported');
  assert.equal(imported.data.ref, REF_A);
  assert.equal(imported.data.agent, 'claude');
  assert.deepEqual(imported.data.items, history);
  assert.equal(imported.data.omitted, 2);
  assert.equal(ch.events[0]?.type, 'history.imported', 'first on the channel');
  await waitFor(() => node.sessions.get(session.id).session.status === 'idle');
  assert.equal(fake.starts[0]?.resumeRef, REF_A);
  // Display only: no turn was counted.
  assert.equal(ch.events.filter((e) => e.type === 'turn.started').length, 0);
});

test('nothing is imported for a fresh session, an unknown conversation or a failing reader', async (t) => {
  const { fake, calls } = nativeFake();
  const { node, workspace } = await setup(t, fake);

  const fresh = (await node.call('session.create', { workspaceId: workspace.id, agent: 'claude' })).session;
  const unknown = (await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', resumeRef: REF_B })).session;
  Object.assign(fake, {
    async readNativeHistory() {
      throw new Error('boom');
    },
  });
  const failing = (await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', resumeRef: REF_A })).session;
  for (const s of [fresh, unknown, failing]) {
    await waitFor(() => node.sessions.get(s.id).session.status === 'idle');
    const ch = record(node, sessionChannel(s.id));
    assert.equal(ch.find('history.imported'), undefined, s.id);
    ch.stop();
  }
  assert.deepEqual(calls.history, [REF_B]);
});
