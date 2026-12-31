import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AdapterSession } from '@bizzi/protocol';
import { EventLog, ctx, fakeAdapter, startOpts } from './helpers.ts';

const open: AdapterSession[] = [];
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'bizzi-acp-test-')));
after(async () => {
  await Promise.allSettled(open.map((s) => s.stop()));
  rmSync(scratch, { recursive: true, force: true });
});

async function start(extra: Parameters<typeof startOpts>[0] = {}, adapterOpts: Parameters<typeof fakeAdapter>[0] = {}) {
  const adapter = fakeAdapter(adapterOpts);
  const log = new EventLog();
  const session = await adapter.start(startOpts(extra), log.emit, ctx());
  open.push(session);
  return { adapter, log, session };
}

async function turn(log: EventLog, session: AdapterSession, turnId: string, text: string) {
  await session.send(turnId, [{ type: 'text', text }]);
  return log.waitFor('turn.completed', (d) => d.turnId === turnId);
}

describe('AcpAdapter (agy preset, fake agent)', () => {
  it('probes the binary and advertises structured capabilities', async () => {
    const a = fakeAdapter();
    const p = await a.probe();
    assert.equal(p.agent, 'agy');
    assert.equal(p.installed, true);
    assert.equal(p.version, '9.9.9');
    const caps = a.capabilities('structured');
    assert.deepEqual(caps.modes, ['structured']);
    assert.equal(caps.steer, true);
    assert.deepEqual(caps.permissionModes, ['default', 'accept-edits', 'auto', 'plan']);
    assert.deepEqual(a.capabilities('terminal').modes, []);
    const missing = await fakeAdapter({ binaryPath: '/nonexistent/agy' }).probe();
    assert.equal(missing.installed, false);
  });

  it('refuses terminal mode', async () => {
    await assert.rejects(fakeAdapter().start(startOpts({ mode: 'terminal' }), () => {}, ctx()), { code: 'unsupported' });
  });

  it('starts a session, applies settings and reports them', async () => {
    const { log, session } = await start({ model: 'smart-2', effort: 'low', permissionMode: 'accept-edits' });
    assert.match(session.agentSessionRef() ?? '', /^fake-/);
    const infos = log.ofType('session.info');
    assert.deepEqual(infos[0], { agentSessionRef: session.agentSessionRef(), model: 'fast-1', effort: 'high', permissionMode: 'default' });
    const last = Object.assign({}, ...infos);
    assert.equal(last.model, 'smart-2');
    assert.equal(last.effort, 'low');
    assert.equal(last.permissionMode, 'accept-edits');
    const done = await turn(log, session, 't_1', 'echo me');
    assert.equal(done.stopReason, 'end_turn');
    assert.match(log.ofType('message.completed').at(-1)!.text, /mode=accept-edits model=smart-2 effort=low/);
  });

  it('streams messages and reasoning, usage, context, title, commands and plan', async () => {
    const { log, session } = await start();
    const done = await turn(log, session, 't_1', 'hello');
    assert.deepEqual(done.usage, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, contextWindow: 100000 });
    assert.deepEqual(
      log.ofType('message.delta').map((d) => d.text),
      ['Hi ', 'there'],
    );
    const msg = log.ofType('message.completed');
    assert.equal(msg.length, 1);
    assert.equal(msg[0]!.text, 'Hi there');
    assert.equal(log.ofType('reasoning.completed')[0]!.text, 'thinking…');
    assert.deepEqual(log.ofType('context.updated').at(-1), { used: 1200, window: 100000 });
    assert.equal(log.ofType('session.info').filter((i) => i.commands).length, 1, 'repeated command lists are sent once');
    assert.ok(log.ofType('session.info').some((i) => i.title === 'A greeting'));
    assert.deepEqual(log.ofType('plan.updated').at(-1), { items: [{ text: 'step one', status: 'in_progress' }] });
    assert.deepEqual(log.ofType('usage.updated').at(-1), done.usage);
    // The turn completes after its content.
    const types = log.types();
    assert.ok(types.lastIndexOf('message.completed') < types.indexOf('turn.completed'));
  });

  it('maps tool calls with output and file edits with diffs', async () => {
    const { log, session } = await start({ cwd: scratch });
    await turn(log, session, 't_1', 'tool');
    const started = log.ofType('tool.started')[0]!;
    assert.equal(started.kind, 'shell');
    assert.equal(started.title, 'ls -la');
    assert.deepEqual(started.input, { CommandLine: 'ls -la', command: 'ls -la' });
    assert.deepEqual(log.ofType('tool.completed')[0], { toolId: 'c1', status: 'ok', output: 'total 0' });

    await turn(log, session, 't_2', 'edit');
    const edit = log.ofType('tool.started').find((t) => t.toolId === 'e1')!;
    assert.equal(edit.kind, 'edit');
    assert.equal(edit.title, 'a.txt', 'file tools are titled by their path, relative to the workspace');
    assert.deepEqual(edit.input, { paths: [`${scratch}/a.txt`] }, 'locations become paths, so approvals can be checked');
    const fc = log.ofType('file.changed')[0]!;
    assert.equal(fc.path, `${scratch}/a.txt`);
    assert.equal(fc.change, 'modified');
    const rel = `${scratch}/a.txt`.slice(1);
    assert.equal(fc.diff, [`--- a/${rel}`, `+++ b/${rel}`, '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three'].join('\n'));
  });

  it('asks for approval and answers with the matching option', async () => {
    const { log, session } = await start();
    await session.send('t_1', [{ type: 'text', text: 'ask' }]);
    const req = await log.waitFor('approval.requested');
    assert.equal(req.kind, 'shell');
    assert.equal(req.toolId, 'p1');
    assert.deepEqual(req.options, ['allow', 'allow_always', 'deny']);
    assert.equal((req.input as { command: string }).command, 'rm -rf build');
    await session.respondApproval(req.approvalId, { decision: 'allow_always' });
    await log.waitFor('turn.completed', (d) => d.turnId === 't_1');
    assert.deepEqual(log.ofType('approval.resolved')[0], { approvalId: req.approvalId, decision: 'allow_always' });
    assert.match(log.ofType('message.completed').at(-1)!.text, /outcome=always/);
    await assert.rejects(session.respondApproval(req.approvalId, { decision: 'allow' }), { code: 'not_found' });

    await session.send('t_2', [{ type: 'text', text: 'ask' }]);
    const req2 = await log.waitFor('approval.requested', (d) => d.approvalId !== req.approvalId);
    await session.respondApproval(req2.approvalId, { decision: 'deny' });
    await log.waitFor('turn.completed', (d) => d.turnId === 't_2');
    const denied = log.ofType('tool.completed').filter((t) => t.toolId === 'p1').at(-1)!;
    assert.equal(denied.status, 'denied');
    assert.match(log.ofType('message.completed').at(-1)!.text, /outcome=no/);
  });

  it('an interrupt cancels an open approval and ends the turn as interrupted', async () => {
    const { log, session } = await start();
    await session.send('t_1', [{ type: 'text', text: 'ask' }]);
    const req = await log.waitFor('approval.requested');
    await session.interrupt();
    const done = await log.waitFor('turn.completed', (d) => d.turnId === 't_1');
    assert.equal(done.stopReason, 'interrupted');
    assert.deepEqual(log.ofType('approval.resolved')[0], { approvalId: req.approvalId, decision: 'cancelled', by: 'bizzi' });
  });

  it('interrupts a running turn through session/cancel', async () => {
    const { log, session } = await start();
    await session.send('t_1', [{ type: 'text', text: 'wait' }]);
    await log.waitFor('message.delta');
    await session.interrupt();
    const done = await log.waitFor('turn.completed', (d) => d.turnId === 't_1');
    assert.equal(done.stopReason, 'interrupted');
    // The session keeps working afterwards.
    assert.equal((await turn(log, session, 't_2', 'again')).stopReason, 'end_turn');
  });

  it('steers a running turn: the turn ends with the newest prompt', async () => {
    const { log, session } = await start();
    await session.send('t_1', [{ type: 'text', text: 'slow' }]);
    await new Promise((r) => setTimeout(r, 100));
    await session.steer!([{ type: 'text', text: 'more please' }]);
    const done = await log.waitFor('turn.completed', (d) => d.turnId === 't_1');
    assert.equal(done.stopReason, 'end_turn');
    assert.equal(log.ofType('turn.completed').length, 1);
    assert.match(log.ofType('message.completed').at(-1)!.text, /^echo: more please/);
  });

  it('turns a form request into a question and sends the answers back typed', async () => {
    const { log, session } = await start();
    await session.send('t_1', [{ type: 'text', text: 'form' }]);
    const q = await log.waitFor('question.asked');
    assert.equal(q.text, 'Pick a color');
    assert.deepEqual(q.options, ['Red', 'Green']);
    assert.deepEqual(
      q.questions!.map((x) => x.id),
      ['color', 'count', 'sure'],
    );
    await assert.rejects(session.respondQuestion!(q.questionId, { count: 'many' }), { code: 'bad_request' });
    await session.respondQuestion!(q.questionId, { color: 'Green', count: '3', sure: 'Yes' });
    await log.waitFor('turn.completed', (d) => d.turnId === 't_1');
    const reply = log.ofType('message.completed').at(-1)!.text;
    assert.equal(reply, `form=${JSON.stringify({ action: 'accept', content: { color: 'g', count: 3, sure: true } })}`);
  });

  it('reports work the agent does on its own as an agent turn', async () => {
    const { log, session } = await start();
    await turn(log, session, 't_1', 'wake');
    const started = await log.waitFor('turn.started', (d) => d.agent === true);
    assert.deepEqual(started.input, []);
    const done = await log.waitFor('turn.completed', (d) => d.turnId === started.turnId);
    assert.equal(done.stopReason, 'end_turn');
    assert.ok(log.ofType('message.completed').some((m) => m.text === 'background task finished'));
  });

  it('passes MCP servers to the agent, HTTP ones too for agy', async () => {
    const { log, session } = await start({
      mcpServers: { mem: { type: 'stdio', command: 'mem-mcp', args: ['--x'] }, agents: { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { authorization: 'Bearer t' } } },
    });
    await turn(log, session, 't_1', 'mcp');
    assert.deepEqual(JSON.parse(log.ofType('message.completed').at(-1)!.text.slice('mcp='.length)), [
      { name: 'mem', command: 'mem-mcp', args: ['--x'], env: [] },
      { type: 'http', name: 'agents', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'authorization', value: 'Bearer t' }] },
    ]);
  });

  it('appends bizzi instructions through the agent-specific _meta path', async () => {
    const { log, session } = await start({ systemPromptAppend: 'Rules: be nice.' });
    await turn(log, session, 't_1', 'sys');
    assert.equal(log.ofType('message.completed').at(-1)!.text, 'system=Rules: be nice.');
  });

  it('changes model, effort and mode mid-session and rejects unknown values', async () => {
    const { log, session } = await start();
    await session.set!({ model: 'smart-2', effort: 'low', permissionMode: 'plan' });
    const last = Object.assign({}, ...log.ofType('session.info'));
    assert.deepEqual([last.model, last.effort, last.permissionMode], ['smart-2', 'low', 'plan']);
    await assert.rejects(session.set!({ model: 'nope' }), { code: 'bad_request' });
  });

  it('resumes a conversation by ref and reports a missing one', async () => {
    const { session } = await start({ resumeRef: 'conv-7' });
    assert.equal(session.agentSessionRef(), 'conv-7');
    await assert.rejects(fakeAdapter().start(startOpts({ resumeRef: 'missing' }), () => {}, ctx()), { code: 'not_found' });
  });

  it('fails the session when the agent process dies', async () => {
    const { log, session } = await start();
    await session.send('t_1', [{ type: 'text', text: 'die' }]);
    const done = await log.waitFor('turn.completed', (d) => d.turnId === 't_1');
    assert.equal(done.stopReason, 'error');
    assert.match(done.error ?? '', /exited with code 3/);
    assert.equal(log.ofType('session.status').at(-1)!.status, 'failed');
    await assert.rejects(session.send('t_2', [{ type: 'text', text: 'hi' }]), { code: 'agent_unavailable' });
  });

  it('stop ends the session and is idempotent', async () => {
    const { log, session } = await start();
    await session.stop();
    await session.stop();
    assert.deepEqual(log.ofType('session.status'), [{ status: 'ended' }]);
  });

  it('lists models with the thinking levels of each one, whatever a live session runs', async () => {
    const a = fakeAdapter();
    const models = await a.listModels();
    assert.deepEqual(models, [
      { id: 'fast-1', label: 'Fast One', isDefault: true, efforts: ['low', 'high'] },
      { id: 'smart-2', label: 'Smart Two', efforts: ['low', 'high', 'xhigh'] },
      { id: 'plain-3', label: 'Plain Three', efforts: [] },
    ]);
  });

  it('lists saved conversations for a folder, newest first', async () => {
    const list = await fakeAdapter().listNativeSessions('/work/a', { limit: 10 });
    assert.deepEqual(list, [
      { agent: 'agy', ref: 'new', updatedAt: '2026-02-01T00:00:00Z', title: 'Newer one' },
      { agent: 'agy', ref: 'old', updatedAt: '2026-01-01T00:00:00Z', title: 'Older one' },
    ]);
    assert.equal((await fakeAdapter().listNativeSessions('/work/a', { limit: 1 })).length, 1);
  });

  it('reads a conversation’s history from its replay', async () => {
    const h = await fakeAdapter().readNativeHistory('conv-1', { cwd: '/work/a', maxItems: 10 });
    assert.deepEqual(h, {
      items: [
        { kind: 'user', text: 'fix the bug' },
        { kind: 'tool', name: 'execute', toolKind: 'shell', text: 'npm test' },
        { kind: 'assistant', text: 'Fixed it.' },
      ],
      omitted: 0,
    });
    assert.deepEqual((await fakeAdapter().readNativeHistory('conv-1', { cwd: '/work/a', maxItems: 1 }))?.omitted, 2);
    assert.equal(await fakeAdapter().readNativeHistory('missing', { cwd: '/work/a', maxItems: 10 }), undefined);
  });
});
