import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { McpServerStatus } from '@anthropic-ai/claude-agent-sdk';
import type { StartSessionOptions } from '@bizzi/protocol';
import { ClaudeAdapter } from '../src/index.ts';
import { mcpFromSdk } from '../src/mcp.ts';
import { collector, fakeQueryFn, init, result, silentLogger, waitFor } from './fake.ts';

const base: StartSessionOptions = { sessionId: 's_1', mode: 'structured', cwd: '/tmp/ws' };

test('mcpFromSdk: status, source, tool names, error; bizzi-injected servers flagged', () => {
  const list = [
    { name: 'bizzi-memory', status: 'connected', scope: 'dynamic', tools: [{ name: 'memory_search' }, { name: 'memory_add' }] },
    { name: 'linear', status: 'needs-auth', source: 'user' },
    { name: 'broken', status: 'failed', error: 'spawn ENOENT' },
    { name: 'odd', status: 'weird' },
    { status: 'connected' },
  ] as Partial<McpServerStatus>[];
  assert.deepEqual(mcpFromSdk(list, ['bizzi-memory']), [
    { name: 'bizzi-memory', status: 'connected', source: 'dynamic', bizzi: true, tools: ['memory_search', 'memory_add'] },
    { name: 'linear', status: 'needs-auth', source: 'user' },
    { name: 'broken', status: 'failed', error: 'spawn ENOENT' },
    { name: 'odd', status: 'pending' },
  ]);
});

test('session reports MCP servers at start, polls while one is starting, and re-reads when a turn shows a change', async () => {
  let statuses: Partial<McpServerStatus>[] = [
    { name: 'bizzi-memory', status: 'connected', tools: [{ name: 'memory_search' }] },
    { name: 'linear', status: 'pending', source: 'user' },
  ];
  let reads = 0;
  const fq = fakeQueryFn(
    (q, m) => q.emit(init('ref-1', { mcp_servers: [{ name: 'bizzi-memory', status: 'connected' }, { name: 'linear', status: 'failed' }] }), result([m.uuid!], 0)),
    (q) =>
      Object.assign(q, {
        mcpServerStatus: async () => {
          reads++;
          return statuses;
        },
      }),
  );
  const adapter = new ClaudeAdapter({ claudePath: null, queryFn: fq.queryFn, hasTranscript: async () => true, mcpPollMs: 5 });
  const c = collector();
  const session = await adapter.start(
    { ...base, mcpServers: { 'bizzi-memory': { type: 'stdio', command: 'x' } } },
    c.emit,
    { logger: silentLogger },
  );
  const lists = () => c.of('session.info').flatMap((i) => (i.mcpServers ? [i.mcpServers] : []));
  await waitFor(() => lists().length === 1);
  assert.deepEqual(lists()[0], [
    { name: 'bizzi-memory', status: 'connected', bizzi: true, tools: ['memory_search'] },
    { name: 'linear', status: 'pending', source: 'user' },
  ]);

  // Still starting: polled; an unchanged answer isn't resent.
  await waitFor(() => reads >= 3);
  assert.equal(lists().length, 1);
  statuses = [statuses[0]!, { name: 'linear', status: 'failed', source: 'user', error: 'timed out' }];
  await waitFor(() => lists().length === 2);
  assert.equal(lists()[1]![1]!.status, 'failed');
  const settled = reads;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reads, settled, 'no polling once nothing is pending');

  // A turn whose init agrees with what was sent doesn't re-read.
  await session.send('t_1', [{ type: 'text', text: 'hi' }]);
  await waitFor(() => c.of('turn.completed').length === 1);
  assert.equal(reads, settled);
  await session.stop();
});

test('session.mcp: reconnect and enable/disable reach the SDK, then the new list is reported', async () => {
  let statuses: Partial<McpServerStatus>[] = [{ name: 'linear', status: 'failed', source: 'user', error: 'timed out' }];
  const calls: string[] = [];
  const fq = fakeQueryFn(
    () => {},
    (q) =>
      Object.assign(q, {
        mcpServerStatus: async () => statuses,
        reconnectMcpServer: async (name: string) => {
          calls.push(`reconnect ${name}`);
          statuses = [{ name, status: 'connected', source: 'user' }];
        },
        toggleMcpServer: async (name: string, enabled: boolean) => {
          calls.push(`${enabled ? 'enable' : 'disable'} ${name}`);
          statuses = [{ name, status: enabled ? 'connected' : 'disabled', source: 'user' }];
        },
      }),
  );
  const adapter = new ClaudeAdapter({ claudePath: null, queryFn: fq.queryFn, hasTranscript: async () => true, mcpPollMs: 5 });
  assert.deepEqual(adapter.capabilities('structured').mcpControl, ['reconnect', 'enable', 'disable']);
  const c = collector();
  const session = await adapter.start(base, c.emit, { logger: silentLogger });
  const last = () => c.of('session.info').flatMap((i) => (i.mcpServers ? [i.mcpServers] : [])).at(-1);
  await waitFor(() => last()?.[0]?.status === 'failed');

  await session.mcp!('linear', 'reconnect');
  assert.equal(last()?.[0]?.status, 'connected');
  await session.mcp!('linear', 'disable');
  assert.equal(last()?.[0]?.status, 'disabled');
  await session.mcp!('linear', 'enable');
  assert.deepEqual(calls, ['reconnect linear', 'disable linear', 'enable linear']);
  assert.equal(last()?.[0]?.status, 'connected');
  await session.stop();
});

test('session.mcp: a failed reconnect still re-reads the list, and the error reaches the caller', async () => {
  let reads = 0;
  const fq = fakeQueryFn(
    () => {},
    (q) =>
      Object.assign(q, {
        mcpServerStatus: async () => {
          reads++;
          return [{ name: 'linear', status: 'failed', error: reads > 1 ? 'still down' : 'timed out' }];
        },
        reconnectMcpServer: async () => {
          throw new Error('connection refused');
        },
      }),
  );
  const adapter = new ClaudeAdapter({ claudePath: null, queryFn: fq.queryFn, hasTranscript: async () => true, mcpPollMs: 5 });
  const c = collector();
  const session = await adapter.start(base, c.emit, { logger: silentLogger });
  await waitFor(() => reads === 1);
  await assert.rejects(session.mcp!('linear', 'reconnect'), /connection refused/);
  const last = c.of('session.info').flatMap((i) => (i.mcpServers ? [i.mcpServers] : [])).at(-1);
  assert.equal(last?.[0]?.error, 'still down');
  await session.stop();
});
