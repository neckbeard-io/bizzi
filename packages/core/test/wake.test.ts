import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { sessionChannel, type SessionInfo } from '@bizzi/protocol';
import type { BizziNode } from '../src/index.ts';
import { FakeAdapter } from '../src/testing/index.ts';
import { makeNode, tempDir, waitFor } from './helpers.ts';

const QUIET_MS = 200;
const quiet = () => new Promise((r) => setTimeout(r, QUIET_MS));

async function setup(t: import('node:test').TestContext, helperWake: { batchMs?: number; maxWakes?: number } = { batchMs: 20 }) {
  const tmp = tempDir();
  const claude = new FakeAdapter();
  // Every structured agent is told the same way: a turn bizzi starts.
  const agents = (['codex', 'opencode', 'agy'] as const).map((agent) => new FakeAdapter({ agent }));
  const open = () => makeNode(join(tmp.path, 'data'), [claude, ...agents], { helperWake, resumeDelayMs: 10 });
  let node = await open();
  t.after(async () => {
    await node.close();
    tmp.cleanup();
  });
  const { workspace } = await node.call('workspace.create', { path: join(tmp.path, 'ws'), create: true });
  const parent = async (extra: Record<string, unknown> = {}) => {
    const { session } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', ...extra } as never);
    return idle(node, session.id);
  };
  const reopen = async () => {
    await node.close();
    return (node = await open());
  };
  return { node, claude, parent, reopen };
}

async function idle(node: BizziNode, id: string): Promise<SessionInfo> {
  return waitFor(() => {
    const s = node.sessions.get(id).session;
    return s.status === 'idle' && !node.sessions.isBusy(id) ? s : undefined;
  }, 5000, `${id} idle`);
}

/** The notices a session got, as text. */
function notices(node: BizziNode, id: string): string[] {
  return node.bus
    .replay(sessionChannel(id))
    .flatMap((e) => (e.type === 'turn.started' && e.data.auto ? [e.data.input.map((b) => (b.type === 'text' ? b.text : '')).join('')] : []))
    .filter((x) => /helpers? changed/.test(x));
}

const told = (node: BizziNode, id: string, n = 1) => waitFor(() => notices(node, id).length >= n && notices(node, id), 5000, `notice ${n}`);

for (const agent of ['claude', 'codex', 'opencode', 'agy'] as const) {
  test(`an idle ${agent} parent is told when its helper finishes`, async (t) => {
    const { node, parent } = await setup(t);
    const p = await parent({ agent });
    const r = await node.orchestration.startHelper(p.id, { agent: 'claude', prompt: 'build it' });
    assert.equal(r.notify, true);
    const [text] = await told(node, p.id);
    assert.match(text!, new RegExp(`\\(${r.session.id}\\) is done: "echo: build it"`));
    await quiet();
    assert.equal(notices(node, p.id).length, 1, 'once');
  });
}

test('told of a failed turn, a crash, and a helper that needs the user, but not once the user answered', async (t) => {
  const { node, claude, parent } = await setup(t);
  const orch = node.orchestration;
  const start = async (prompt: string) => {
    const p = await parent();
    return { p, h: (await orch.startHelper(p.id, { agent: 'claude', prompt })).session };
  };
  const failed = await start('/fail no disk');
  assert.match((await told(node, failed.p.id))[0]!, /stopped with an error: no disk/);
  const crashed = await start('/crash');
  assert.match((await told(node, crashed.p.id))[0]!, /failed/);
  const asks = await start('/approve rm x');
  assert.match((await told(node, asks.p.id))[0]!, /is waiting on the user: an approval, Run rm x/);

  // Answered while the parent was still busy: nothing left to tell but the end.
  const p = await parent();
  await node.call('session.send', { sessionId: p.id, input: [{ type: 'text', text: '/slow 300' }] });
  const { session: h } = await orch.startHelper(p.id, { agent: 'claude', prompt: '/approve ls' });
  const fake = claude.sessions.find((s) => s.opts.sessionId === h.id)!;
  const id = await waitFor(() => fake.pendingApprovals[0], 5000, 'approval');
  await node.call('approval.respond', { sessionId: h.id, approvalId: id, decision: 'allow' });
  const all = await told(node, p.id);
  assert.match(all[0]!, /is done/);
  assert.doesNotMatch(all[0]!, /waiting on the user/);
});

test('not told about a helper it waited on, read, interrupted or stopped, nor about work it handed off', async (t) => {
  const { node, parent } = await setup(t, { batchMs: 60 });
  const orch = node.orchestration;
  const p = await parent();
  const start = async (prompt: string, scope?: 'detached') => (await orch.startHelper(p.id, { agent: 'claude', prompt, ...(scope ? { scope } : {}) })).session.id;
  await orch.wait(p.id, await start('a'), 'done', 5000);
  const b = await start('b');
  await idle(node, b);
  await orch.read(p.id, b);
  await orch.stop(p.id, await start('/slow 2000'));
  const c = await start('/slow 2000');
  await orch.interrupt(p.id, c);
  await idle(node, c);
  const handed = await orch.startHelper(p.id, { agent: 'claude', prompt: 'd', scope: 'detached' });
  assert.equal(handed.notify, false);
  await idle(node, handed.session.id);
  await quiet();
  assert.deepEqual(notices(node, p.id), []);
  // Interrupting once doesn't silence the next turn.
  await orch.send(p.id, c, [{ type: 'text', text: 'again' }]);
  assert.match((await told(node, p.id))[0]!, /is done: "echo: again"/);
});

test("told when the user stops a helper, and that a helper's own helper still runs", async (t) => {
  const { node, parent } = await setup(t);
  const orch = node.orchestration;
  const p = await parent();
  const { session: h } = await orch.startHelper(p.id, { agent: 'claude', prompt: '/slow 2000' });
  await node.call('session.stop', { sessionId: h.id });
  assert.match((await told(node, p.id))[0]!, /was stopped before it finished/);

  const q = await parent();
  const { session: mid } = await orch.startHelper(q.id, { agent: 'claude', prompt: '/slow 100' });
  await orch.startHelper(mid.id, { agent: 'claude', prompt: '/slow 600' });
  assert.match((await told(node, q.id))[0]!, /is done with its turn \(1 helper of its own still running\)/);
});

test('a pipeline stage is never woken; a notice not given yet survives a restart', async (t) => {
  const { node, parent, reopen } = await setup(t);
  const stage = await parent({ group: 'pl_1' });
  const s = await node.orchestration.startHelper(stage.id, { agent: 'claude', prompt: 'x' });
  assert.equal(s.notify, false);
  await idle(node, s.session.id);
  await quiet();
  assert.deepEqual(notices(node, stage.id), []);

  const p = await parent();
  await node.call('session.send', { sessionId: p.id, input: [{ type: 'text', text: '/slow 5000' }] });
  const { session: h } = await node.orchestration.startHelper(p.id, { agent: 'claude', prompt: 'quick' });
  await idle(node, h.id);
  await quiet();
  assert.deepEqual(notices(node, p.id), [], 'the parent is still working');
  const again = await reopen();
  assert.match((await told(again, p.id))[0]!, new RegExp(`\\(${h.id}\\) is done: "echo: quick"`));
});

test('a restart that cuts a helper off is not reported as its end', async (t) => {
  const { node, parent, reopen } = await setup(t);
  const p = await parent();
  const { session: h } = await node.orchestration.startHelper(p.id, { agent: 'claude', prompt: '/slow 3000' });
  const again = await reopen();
  const all = await told(again, p.id);
  assert.equal(all.length, 1);
  assert.match(all[0]!, new RegExp(`\\(${h.id}\\) is done: "echo: \\[bizzi\\]`), 'told after the continued turn');
});
