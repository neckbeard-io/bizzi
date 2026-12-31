import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createNode, type BizziNode } from '@bizzi/core';
import { FakeAdapter, defaultScript, type FakeScript } from '@bizzi/core/testing';
import type { McpServerSpec, ModelOption, SessionInfo } from '@bizzi/protocol';
import { createAgentsMcpServer, createOrchestrationExtension, HIVE_NOTE, MCP_SERVER_NAME, type OrchestrationExtension } from '../src/index.ts';

function tempDir(): { path: string; cleanup: () => void } {
  const path = mkdtempSync(join(os.tmpdir(), 'bizzi-orch-'));
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}

async function waitFor<T>(fn: () => T | undefined | false, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** "/review <path>": a reviewer that reads a file, edits it and reports. Everything else: the default script. */
const script: FakeScript = (input, ctx) => {
  const text = input.find((b) => b.type === 'text')?.text ?? '';
  if (text.startsWith('/review ')) {
    const path = text.slice(8).trim();
    return [
      { type: 'tool', title: `cat ${path}`, kind: 'read', name: 'Read' },
      { type: 'tool', title: `edit ${path}`, kind: 'edit', name: 'Edit' },
      { type: 'emit', event: { type: 'file.changed', data: { path, change: 'modified', diff: `@@ -1 +1 @@\n-old\n+new\n` } } },
      { type: 'text', text: `Found 1 issue in ${path}: off-by-one in the loop. Fixed it.` },
    ];
  }
  return defaultScript(input, ctx);
};

interface Harness {
  node: BizziNode;
  ext: OrchestrationExtension;
  claude: FakeAdapter;
  codex: FakeAdapter & { listModels?: () => Promise<ModelOption[]> };
  repo: string;
}

async function harness(t: import('node:test').TestContext): Promise<Harness> {
  const tmp = tempDir();
  const claude = new FakeAdapter({ script });
  const codex: Harness['codex'] = new FakeAdapter({ agent: 'codex', script, capabilities: { permissionModes: ['read-only', 'untrusted', 'auto', 'full-access'] } });
  const ext = createOrchestrationExtension();
  const node = await createNode({ dataDir: join(tmp.path, 'data'), adapters: [claude, codex], version: '0', interruptGraceMs: 200, extensions: [ext] });
  t.after(async () => {
    await node.close();
    tmp.cleanup();
  });
  const repo = join(tmp.path, 'repo');
  mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q'], { cwd: repo, env });
  writeFileSync(join(repo, 'a.ts'), 'old\n');
  execFileSync('git', ['add', '.'], { cwd: repo, env });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: repo, env });
  return { node, ext, claude, codex, repo: realpathSync(repo) };
}

/** Start a parent session and connect an MCP client with the spec its agent was given. */
async function parentWithClient(t: import('node:test').TestContext, h: Harness, extra: Record<string, unknown> = {}) {
  const { workspace } = await h.node.call('workspace.create', { path: h.repo });
  const { session } = await h.node.call('session.create', { workspaceId: workspace.id, agent: 'claude', ...extra });
  const opts = await waitFor(() => h.claude.starts.find((s) => s.sessionId === session.id), 'parent start');
  const spec = opts.mcpServers?.[MCP_SERVER_NAME] as Extract<McpServerSpec, { type: 'http' }> | undefined;
  assert.ok(spec, 'bizzi-agents injected');
  assert.equal(spec.type, 'http');
  // Claude reads the server's own instructions; the tools note is only for other agents.
  assert.doesNotMatch(opts.systemPromptAppend ?? '', /bizzi-agents tools/);
  const client = await connect(spec);
  t.after(() => client.close());
  return { session, workspace, spec, client };
}

async function connect(spec: Extract<McpServerSpec, { type: 'http' }>): Promise<Client> {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: spec.headers ?? {} } }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult & { structuredContent?: Record<string, unknown> }> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult & { structuredContent?: Record<string, unknown> };
}

function textOf(r: CallToolResult): string {
  return r.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
}

test('bizzi-agents MCP: Claude asks Codex to review in a worktree, waits, reads the findings', async (t) => {
  const h = await harness(t);
  const { session: parent, workspace, client } = await parentWithClient(t, h, { permissionMode: 'acceptEdits' });

  const tools = (await client.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(tools, ['agent_models', 'machines_list', 'native_sessions_list', 'session_answer', 'session_interrupt', 'session_peek', 'session_read', 'session_send', 'session_start', 'session_stop', 'session_wait', 'sessions_list', 'sessions_overview', 'workspace_add']);

  const started = await call(client, 'session_start', {
    agent: 'codex',
    prompt: '/review a.ts',
    worktree: 'review/a',
    permissionMode: 'full-access',
  });
  assert.equal(started.isError, undefined, textOf(started));
  const sc = started.structuredContent!;
  const helperId = sc.sessionId as string;
  assert.equal(sc.agent, 'codex');
  assert.equal(sc.scope, 'child');
  assert.equal(sc.depth, 1);
  assert.equal(sc.branch, 'review/a');
  assert.equal(sc.permissionMode, 'auto', 'clamped to the parent (acceptEdits = workspace edits)');
  assert.match(textOf(started), /Note: permission mode full-access is looser/);

  const helper = h.node.sessions.get(helperId).session;
  assert.equal(helper.spawnedBy, parent.id);
  const wt = h.node.workspaces.get(helper.workspaceId);
  assert.equal(wt.kind, 'worktree');
  assert.equal(wt.parentWorkspaceId, workspace.id);
  assert.equal(h.codex.starts.at(-1)?.cwd, wt.path);

  const waited = await call(client, 'session_wait', { sessionId: helperId, until: 'done', timeout: 5 });
  assert.equal(textOf(waited), 'idle: turn finished (end_turn)');
  assert.deepEqual(waited.structuredContent, { sessionId: helperId, state: 'idle', reached: true, reason: 'turn finished (end_turn)' });

  const read = await call(client, 'session_read', { sessionId: helperId });
  const r = read.structuredContent!;
  assert.equal(r.finalMessage, 'Found 1 issue in a.ts: off-by-one in the loop. Fixed it.');
  assert.equal(r.stopReason, 'end_turn');
  assert.deepEqual(r.changedFiles, [{ path: 'a.ts', change: 'modified', diffRef: 'a.ts' }]);
  assert.deepEqual(r.tools, { total: 2, byKind: { read: 1, edit: 1 }, failed: 0, denied: 0 });
  assert.equal(r.transcript, undefined, 'no transcript by default');
  const diff = await call(client, 'session_read', { sessionId: helperId, detail: 'diff', path: 'a.ts' });
  assert.match(String(diff.structuredContent!.diff), /\+new/);

  // Follow-up turn and list.
  const sent = await call(client, 'session_send', { sessionId: helperId, text: 'thanks, anything else?' });
  assert.match(textOf(sent), /turn t_/);
  await call(client, 'session_wait', { sessionId: helperId, timeout: 5 });
  const again = await call(client, 'session_read', { sessionId: helperId, since: r.cursor as number });
  assert.equal(again.structuredContent!.finalMessage, 'echo: thanks, anything else?');
  const list = await call(client, 'sessions_list');
  assert.deepEqual((list.structuredContent!.helpers as { sessionId: string }[]).map((x) => x.sessionId), [helperId]);

  // The user (not the agent) sees the helper nested under the parent.
  const nested = await h.node.call('sessions.list', { spawnedBy: parent.id });
  assert.deepEqual(nested.sessions.map((s: SessionInfo) => s.id), [helperId]);

  await call(client, 'session_interrupt', { sessionId: helperId });
  const stopped = await call(client, 'session_stop', { sessionId: helperId });
  assert.equal(textOf(stopped), 'Stopped.');
  assert.equal(h.node.sessions.get(helperId).session.status, 'ended');
});

test('bizzi-agents MCP: workspace_add registers a new folder, then session_start runs a helper in it', async (t) => {
  const h = await harness(t);
  const { client } = await parentWithClient(t, h, { permissionMode: 'acceptEdits' });
  const dir = join(dirname(h.repo), 'new', 'project');

  const unknown = await call(client, 'session_start', { agent: 'claude', prompt: 'x', workspace: dir });
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /not registered .*workspace_add/);

  const added = await call(client, 'workspace_add', { path: dir, name: 'Project', create: true });
  assert.equal(added.isError, undefined, textOf(added));
  const sc = added.structuredContent!;
  assert.equal(sc.added, true);
  assert.equal(sc.name, 'Project');
  assert.equal(sc.kind, 'dir');
  assert.equal(sc.path, realpathSync(dir));
  assert.match(textOf(added), /Registered workspace Project \(dir\) at .* on /);

  const again = await call(client, 'workspace_add', { path: dir });
  assert.equal(again.structuredContent!.added, false);
  assert.equal(again.structuredContent!.workspaceId, sc.workspaceId);

  const started = await call(client, 'session_start', { agent: 'claude', prompt: 'hello', workspace: dir });
  assert.equal(started.isError, undefined, textOf(started));
  assert.equal(h.node.sessions.get(started.structuredContent!.sessionId as string).session.workspaceId, sc.workspaceId);
});

test('bizzi-agents MCP: auth, ownership, guardrail errors and child cascade', async (t) => {
  const h = await harness(t);
  const { session: parent, spec, client } = await parentWithClient(t, h);

  // No / wrong token: 401. Wrong host: 403.
  const post = (headers: Record<string, string>, url = spec.url) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ authorization: 'Bearer nope' })).status, 401);
  assert.equal(await rawStatus(spec.url, { ...spec.headers, host: 'evil.example:80' }), 403);
  assert.equal((await fetch(spec.url, { headers: spec.headers ?? {} })).status, 405);

  // A second session's helpers are invisible to the first.
  const { session: other } = await h.node.call('session.create', { workspaceId: parent.workspaceId, agent: 'claude' });
  const otherSpec = (await waitFor(() => h.claude.starts.find((s) => s.sessionId === other.id), 'other start')).mcpServers?.[MCP_SERVER_NAME] as Extract<McpServerSpec, { type: 'http' }>;
  assert.notEqual(otherSpec.headers?.Authorization, spec.headers?.Authorization);
  const otherClient = await connect(otherSpec);
  t.after(() => otherClient.close());
  const mine = await call(client, 'session_start', { agent: 'claude', prompt: '/slow 2000' });
  const helperId = mine.structuredContent!.sessionId as string;
  const denied = await call(otherClient, 'session_stop', { sessionId: helperId });
  assert.equal(denied.isError, true);
  assert.match(textOf(denied), /not_found: no helper/);
  const notHelper = await call(client, 'session_read', { sessionId: other.id });
  assert.equal(notHelper.isError, true);

  // Timeout: reached false, quickly.
  const w = await call(client, 'session_wait', { sessionId: helperId, until: 'done', timeout: 0.05 });
  assert.equal(w.structuredContent!.reached, false);
  assert.match(textOf(w), /^running \(not yet\): still running/);

  // Depth: helpers at the limit don't get the tools; the core refuses deeper starts anyway.
  await h.node.call('orchestration.settings.set', { workspaceId: parent.workspaceId, settings: { maxDepth: 1 } });
  const leaf = await call(client, 'session_start', { agent: 'claude', prompt: 'leaf' });
  const leafId = leaf.structuredContent!.sessionId as string;
  const leafStart = await waitFor(() => h.claude.starts.find((s) => s.sessionId === leafId), 'leaf start');
  assert.equal(leafStart.mcpServers?.[MCP_SERVER_NAME], undefined);
  await expectRejectDepth(h.node, leafId);

  // Concurrency (fail).
  await h.node.call('orchestration.settings.set', { workspaceId: parent.workspaceId, settings: { maxHelpersPerParent: 2 } });
  const over = await call(client, 'session_start', { agent: 'claude', prompt: 'third' });
  assert.equal(over.isError, true);
  assert.match(textOf(over), /conflict: this session already has 2 live helper\(s\) \(max 2\)/);

  // Stopping the parent stops its child helpers and revokes its token.
  await h.node.call('session.stop', { sessionId: parent.id });
  await waitFor(() => h.node.sessions.get(helperId).session.status === 'ended', 'child stopped');
  await waitFor(() => h.node.sessions.get(leafId).session.status === 'ended', 'leaf stopped');
  assert.equal((await post(spec.headers ?? {})).status, 401);
});

/** POST with arbitrary headers (fetch won't override Host). */
function rawStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end('{}');
  });
}

async function expectRejectDepth(node: BizziNode, leafId: string): Promise<void> {
  await assert.rejects(node.orchestration.startHelper(leafId, { agent: 'claude', prompt: 'too deep' }), /depth limit reached \(max 1\)/);
}

test('bizzi-agents: no tools for terminal sessions; tokens are re-minted on restart of the agent process', async (t) => {
  const tmp = tempDir();
  const fake = new FakeAdapter({ modes: ['structured', 'terminal'] });
  const ext = createOrchestrationExtension();
  const node = await createNode({ dataDir: join(tmp.path, 'data'), adapters: [fake], version: '0', extensions: [ext] });
  t.after(async () => {
    await node.close();
    tmp.cleanup();
  });
  assert.match(ext.url ?? '', /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const { workspace } = await node.call('workspace.create', { path: join(tmp.path, 'ws'), create: true });
  const { session: term } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', mode: 'terminal' });
  const termStart = await waitFor(() => fake.starts.find((s) => s.sessionId === term.id), 'terminal start');
  assert.equal(termStart.mcpServers?.[MCP_SERVER_NAME], undefined);

  const { session } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  const first = (await waitFor(() => fake.starts.find((s) => s.sessionId === session.id), 'start')).mcpServers?.[MCP_SERVER_NAME] as Extract<McpServerSpec, { type: 'http' }>;
  // Crash, then send again: a new agent process with a new token; the old one is dead.
  await node.call('session.send', { sessionId: session.id, input: [{ type: 'text', text: '/crash' }] });
  await waitFor(() => node.sessions.get(session.id).session.status === 'failed', 'failed');
  await node.call('session.send', { sessionId: session.id, input: [{ type: 'text', text: 'again' }] });
  const second = (await waitFor(() => fake.starts.filter((s) => s.sessionId === session.id)[1], 'restart')).mcpServers?.[MCP_SERVER_NAME] as Extract<McpServerSpec, { type: 'http' }>;
  assert.notEqual(first.headers?.Authorization, second.headers?.Authorization);
  const client = await connect(second);
  t.after(() => client.close());
  assert.equal((await call(client, 'sessions_list')).structuredContent!.helpers instanceof Array, true);
  await assert.rejects(connect(first));
});

test('bizzi-agents: the fake agent calls the tools itself with its own token (/mcp, as in smoke:v12)', async (t) => {
  const h = await harness(t);
  const { workspace } = await h.node.call('workspace.create', { path: h.repo });
  const { session } = await h.node.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  const events: { type: string; data: any }[] = [];
  const off = h.node.bus.on(`session:${session.id}`, (ev) => events.push(ev));
  t.after(off);
  const run = async (text: string) => {
    const before = events.length;
    await h.node.call('session.send', { sessionId: session.id, input: [{ type: 'text', text }] });
    await waitFor(() => events.slice(before).some((e) => e.type === 'turn.completed'), text);
    return events.slice(before).find((e) => e.type === 'tool.completed')!.data;
  };
  const started = await run('/mcp bizzi-agents session_start {"agent":"codex","prompt":"hi"}');
  assert.equal(started.status, 'ok', started.error);
  const helperId = JSON.parse(started.output).structuredContent.sessionId as string;
  assert.equal(h.node.sessions.get(helperId).session.spawnedBy, session.id);
  const listed = await run('/mcp bizzi-agents sessions_list');
  assert.deepEqual(JSON.parse(listed.output).structuredContent.helpers.map((x: { sessionId: string }) => x.sessionId), [helperId]);
  const missing = await run('/mcp nope sessions_list');
  assert.equal(missing.status, 'error');
  assert.match(missing.error, /no such MCP server/);
});

test('bizzi-agents: session_answer with parentAnswersApprovals (spec §12.5)', async (t) => {
  const h = await harness(t);
  const { session: parent, workspace, client } = await parentWithClient(t, h, { permissionMode: 'acceptEdits' });
  // Off: the parent sees no pending list and cannot answer.
  const off = await call(client, 'session_start', { agent: 'claude', prompt: '/approve-edit a.ts', permissionMode: 'default' });
  const offId = off.structuredContent?.sessionId as string;
  const offWait = await call(client, 'session_wait', { sessionId: offId, until: 'waiting', timeout: 5 });
  assert.equal(offWait.structuredContent?.pending, undefined);
  const offApproval = h.node.sessions.pending(offId).approvals[0]!.approvalId;
  const refused = await call(client, 'session_answer', { sessionId: offId, id: offApproval, decision: 'allow' });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /conflict: .*without parentAnswersApprovals/);
  await call(client, 'session_stop', { sessionId: offId });

  await h.node.call('orchestration.settings.set', { workspaceId: workspace.id, settings: { parentAnswersApprovals: true } });
  const started = await call(client, 'session_start', { agent: 'claude', prompt: '/approve-edit a.ts', permissionMode: 'default', worktree: 'answers/a' });
  const helperId = started.structuredContent?.sessionId as string;
  assert.match(textOf(started), /session_answer/);
  const waited = await call(client, 'session_wait', { sessionId: helperId, until: 'done', timeout: 5 });
  const pending = waited.structuredContent?.pending as { id: string; parentMay: string[] }[];
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]!.parentMay, ['allow', 'deny']);
  assert.match(textOf(waited), new RegExp(`- approval ${pending[0]!.id}: Run edit a.ts\\? — you may allow or deny`));
  const answered = await call(client, 'session_answer', { sessionId: helperId, id: pending[0]!.id, decision: 'allow' });
  assert.equal(answered.isError, undefined, textOf(answered));
  assert.equal(answered.structuredContent?.answered, true);
  const done = await call(client, 'session_wait', { sessionId: helperId, until: 'done', timeout: 5 });
  assert.equal(done.structuredContent?.state, 'idle');
  const resolved = h.node.bus.replay(`session:${helperId}`, 0).find((e) => e.type === 'approval.resolved');
  assert.deepEqual(resolved?.data, { approvalId: pending[0]!.id, decision: 'allow', by: 'parent', bySessionId: parent.id });
  const late = await call(client, 'session_answer', { sessionId: helperId, id: pending[0]!.id, decision: 'deny' });
  assert.equal(late.isError, undefined);
  assert.equal(late.structuredContent?.answered, false);
  assert.match(textOf(late), /Already answered by parent session/);
});

test('session_wait keeps a long wait alive with progress, and returns early when the client has no progress token', async (t) => {
  const h = await harness(t);
  const { workspace } = await h.node.call('workspace.create', { path: h.repo });
  const { session: parent } = await h.node.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  const server = createAgentsMcpServer(h.node, parent.id, { progressEveryMs: 30, silentWaitMaxMs: 150 });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  t.after(() => client.close());
  const { session: helper } = await h.node.orchestration.startHelper(parent.id, { agent: 'claude', prompt: 'hi' });
  await h.node.orchestration.wait(parent.id, helper.id, 'idle', 5000);

  // With a progress token: keep-alives until the timeout; the helper never ends, so reached is false.
  let beats = 0;
  const kept = (await client.callTool({ name: 'session_wait', arguments: { sessionId: helper.id, until: 'ended', timeout: 0.3 } }, undefined, {
    onprogress: () => {
      beats += 1;
    },
  })) as CallToolResult & { structuredContent?: Record<string, unknown> };
  assert.equal(kept.structuredContent?.reached, false);
  assert.ok(beats >= 3, `expected keep-alives, got ${beats}`);

  // Without one: a long wait comes back after silentWaitMaxMs instead of outliving the client's patience.
  const t0 = Date.now();
  const early = await call(client, 'session_wait', { sessionId: helper.id, until: 'ended', timeout: 30 });
  assert.equal(early.structuredContent?.reached, false);
  assert.ok(Date.now() - t0 < 5000, 'returned early');
});

test('bizzi-agents: sessions_overview and session_peek see every session, read-only', async (t) => {
  const h = await harness(t);
  const { session: me, workspace, client } = await parentWithClient(t, h);
  const { session: other } = await h.node.call('session.create', { workspaceId: workspace.id, agent: 'claude', title: 'Other work' });
  await waitFor(() => h.node.sessions.get(other.id).session.status === 'idle', 'other idle');
  await h.node.call('session.send', { sessionId: other.id, input: [{ type: 'text', text: 'Shall I push?' }] });
  await waitFor(() => h.node.sessions.get(other.id).session.status === 'idle' && !h.node.sessions.isBusy(other.id), 'other done');

  const ov = await call(client, 'sessions_overview', { workspace: h.repo });
  assert.equal(ov.isError, undefined, textOf(ov));
  const sessions = ov.structuredContent!.sessions as { sessionId: string; self?: boolean; waiting?: { asks?: { heuristic: boolean } } }[];
  assert.deepEqual(new Set(sessions.map((s) => s.sessionId)), new Set([me.id, other.id]));
  assert.equal(sessions.find((s) => s.sessionId === me.id)!.self, true);
  assert.equal(sessions.find((s) => s.sessionId === other.id)!.waiting?.asks?.heuristic, true);
  assert.match(textOf(ov), /WAITING ON THE USER: asks \(heuristic\): Shall I push\?/);
  assert.match(textOf(ov), /asked: Shall I push\?/);

  const waiting = await call(client, 'sessions_overview', { waitingOnly: true, limit: 5 });
  assert.deepEqual((waiting.structuredContent!.sessions as { sessionId: string }[]).map((s) => s.sessionId), [other.id]);

  const peek = await call(client, 'session_peek', { sessionId: other.id });
  assert.equal(peek.isError, undefined, textOf(peek));
  assert.equal(peek.structuredContent!.finalMessage, 'echo: Shall I push?');
  assert.equal(peek.structuredContent!.title, 'Other work');

  // Peeking doesn't make it yours: driving it is still refused.
  for (const [tool, args] of [['session_send', { sessionId: other.id, text: 'hi' }], ['session_stop', { sessionId: other.id }], ['session_read', { sessionId: other.id }]] as const) {
    const r = await call(client, tool, args);
    assert.equal(r.isError, true, tool);
    assert.match(textOf(r), /not_found: no helper/);
  }
  assert.equal(h.node.sessions.get(other.id).session.status, 'idle');
});

test('bizzi-agents: the /history endpoint serves bizzi-memory with its own per-session token, scoped to the project', async (t) => {
  const h = await harness(t);
  const { session: me, workspace } = await parentWithClient(t, h);
  const { session: other } = await h.node.call('session.create', { workspaceId: workspace.id, agent: 'claude', title: 'Earlier' });
  await waitFor(() => h.node.sessions.get(other.id).session.status === 'idle', 'other idle');
  await h.node.call('session.send', { sessionId: other.id, input: [{ type: 'text', text: 'migrate the billing tables' }] });
  await waitFor(() => h.node.sessions.get(other.id).session.status === 'idle' && !h.node.sessions.isBusy(other.id), 'other done');
  const elsewhere = join(h.repo, '..', 'elsewhere');
  mkdirSync(elsewhere);
  const { workspace: ws2 } = await h.node.call('workspace.create', { path: elsewhere });
  const { session: far } = await h.node.call('session.create', { workspaceId: ws2.id, agent: 'claude' });
  await waitFor(() => h.node.sessions.get(far.id).session.status === 'idle', 'far idle');
  await h.node.call('session.send', { sessionId: far.id, input: [{ type: 'text', text: 'billing in another project' }] });
  await waitFor(() => h.node.sessions.get(far.id).session.status === 'idle' && !h.node.sessions.isBusy(far.id), 'far done');

  const ep = h.ext.historyEndpoint(me.id)!;
  assert.match(ep.url, /^http:\/\/127\.0\.0\.1:\d+\/history$/);
  const post = (body: unknown, token = ep.token) =>
    fetch(ep.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const search = (await (await post({ method: 'search', params: { query: 'billing' } })).json()) as { result: { hits: { sessionId: string }[] } };
  assert.deepEqual(new Set(search.result.hits.map((x) => x.sessionId)), new Set([other.id]), 'not the other project');
  const brief = (await (await post({ method: 'brief', params: { sessionId: other.id } })).json()) as { result: { brief: { asked: { first: string } } } };
  assert.equal(brief.result.brief.asked.first, 'migrate the billing tables');
  const refused = (await (await post({ method: 'brief', params: { sessionId: far.id } })).json()) as { error: { code: string } };
  assert.equal(refused.error.code, 'not_found');
  const bad = (await (await post({ method: 'stop', params: {} })).json()) as { error: { code: string } };
  assert.equal(bad.error.code, 'bad_request');

  // The MCP bearer is not a history token, and vice versa; a re-mint replaces the old one; ending revokes it.
  const mcpToken = (h.claude.starts.find((s) => s.sessionId === me.id)!.mcpServers![MCP_SERVER_NAME] as { headers: Record<string, string> }).headers.Authorization!.slice(7);
  assert.equal((await post({ method: 'search', params: { query: 'x' } }, mcpToken)).status, 401);
  const next = h.ext.historyEndpoint(me.id)!;
  assert.equal((await post({ method: 'search', params: { query: 'x' } })).status, 401, 'old token replaced');
  assert.equal((await post({ method: 'search', params: { query: 'x' } }, next.token)).status, 200);
  // An agent start mints the history token, then the bizzi-agents one; the second must not revoke the first.
  await h.ext.prepareStart!(h.node.sessions.get(me.id).session, workspace);
  assert.equal((await post({ method: 'search', params: { query: 'x' } }, next.token)).status, 200, 'history token survives a bizzi-agents mint');
  await h.node.call('session.stop', { sessionId: me.id });
  await waitFor(() => h.node.sessions.get(me.id).session.status === 'ended', 'me ended');
  assert.equal((await post({ method: 'search', params: { query: 'x' } }, next.token)).status, 401);
});

test('session.context lists what bizzi-agents adds: instructions and each tool definition; the note only for other agents', async (t) => {
  const h = await harness(t);
  const { session, workspace } = await parentWithClient(t, h);
  const parts = (await h.node.call('session.context', { sessionId: session.id })).injection?.parts ?? [];
  assert.deepEqual(parts.map((p) => p.kind), ['mcp-instructions', 'mcp-tools']);
  const tools = parts[1]!;
  assert.equal(tools.server, MCP_SERVER_NAME);
  assert.ok(tools.items?.some((i) => i.label === 'session_start'));
  assert.equal(tools.tokens, tools.items!.reduce((n, i) => n + i.tokens, 0));

  const { session: cx } = await h.node.call('session.create', { workspaceId: workspace.id, agent: 'codex' });
  await waitFor(() => h.codex.starts.find((s) => s.sessionId === cx.id), 'codex start');
  const codexParts = (await h.node.call('session.context', { sessionId: cx.id })).injection?.parts ?? [];
  assert.equal(codexParts[0]?.label, 'Note about the bizzi-agents tools');
});

test("a hive's system prompt carries the hive instruction from its first start; other sessions don't get it", async (t) => {
  const h = await harness(t);
  const { session: plain, workspace } = await parentWithClient(t, h);
  const { session: hive } = await h.node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' });
  const start = await waitFor(() => h.claude.starts.find((s) => s.sessionId === hive.id), 'hive start');
  assert.ok(start.systemPromptAppend?.includes(HIVE_NOTE), 'the hive instruction is in the system prompt');
  assert.ok(start.mcpServers?.[MCP_SERVER_NAME], 'with the bizzi-agents tools');
  const parts = (await h.node.call('session.context', { sessionId: hive.id })).injection?.parts ?? [];
  assert.ok(parts.some((p) => p.label === 'Hive instruction'));
  const plainStart = h.claude.starts.find((s) => s.sessionId === plain.id);
  assert.ok(!plainStart?.systemPromptAppend?.includes(HIVE_NOTE));
});

test('session_start checks model and effort, and agent_models lists what it takes', async (t) => {
  const h = await harness(t);
  h.codex.listModels = async () => [
    { id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts: ['low', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['low', 'high'] },
    { id: 'orchestrator', efforts: [] },
  ];
  const { client } = await parentWithClient(t, h);
  const list = await call(client, 'agent_models', { agent: 'codex' });
  assert.equal(textOf(list), 'gemini-4-neon (Gemini Neon, default): effort low, high, xhigh\ngemini-4-carbon (Gemini Carbon): effort low, high\norchestrator: no effort setting');
  assert.equal((list.structuredContent!.models as unknown[]).length, 3);

  const bad = await call(client, 'session_start', { agent: 'codex', prompt: 'hi', model: 'gemini-9' });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /has no model "gemini-9".*Valid models: gemini-4-neon, gemini-4-carbon, orchestrator/);
  const ok = await call(client, 'session_start', { agent: 'codex', prompt: 'hi', model: 'gemini-4-carbon-high' });
  assert.equal(ok.isError, undefined, textOf(ok));
  assert.equal(ok.structuredContent!.model, 'gemini-4-carbon');
  assert.equal(ok.structuredContent!.effort, 'high');
  const start = (await client.listTools()).tools.find((x) => x.name === 'session_start')!;
  assert.match(start.description!, /agent_models/);
});

test('session_send says whether a mid-turn message was steered or queued', async (t) => {
  const h = await harness(t);
  const { client } = await parentWithClient(t, h);
  const start = async () => (await call(client, 'session_start', { agent: 'codex', prompt: '/slow 250' })).structuredContent!.sessionId as string;
  const steered = await call(client, 'session_send', { sessionId: await start(), text: 'wider' });
  assert.equal(steered.structuredContent!.delivery, 'steered', textOf(steered));
  assert.match(textOf(steered), /into the running turn/);
  h.codex.options.capabilities = { ...h.codex.options.capabilities, steer: false };
  const queued = await call(client, 'session_send', { sessionId: await start(), text: 'wider' });
  assert.deepEqual(queued.structuredContent, { delivery: 'queued' });
  assert.match(textOf(queued), /as soon as its turn ends/);
});

test('session_start says whether bizzi will message the caller or it has to wait', async (t) => {
  const h = await harness(t);
  const { client, workspace } = await parentWithClient(t, h);
  const child = await call(client, 'session_start', { agent: 'claude', prompt: 'hi' });
  assert.equal(child.structuredContent!.notify, true);
  assert.match(textOf(child), /bizzi messages you when it finishes, fails or needs the user/);
  const handed = await call(client, 'session_start', { agent: 'claude', prompt: 'hi', scope: 'detached' });
  assert.equal(handed.structuredContent!.notify, false);
  assert.match(textOf(handed), /not told how it ends/);
  const stage = await parentWithClient(t, h, { group: 'pl_1', workspaceId: workspace.id });
  const s = await call(stage.client, 'session_start', { agent: 'claude', prompt: 'hi' });
  assert.equal(s.structuredContent!.notify, false);
  assert.match(textOf(s), /Next: session_wait/);
});
