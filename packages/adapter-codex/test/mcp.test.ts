import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpFromCodex, mcpStartup } from '../src/mcp.ts';
import { ctx, EventLog, fakeAdapter, startOpts } from './helpers.ts';

const tool = (name: string) => ({ name, inputSchema: {} });

test('mcpFromCodex: runtime status wins, else the startup state, else tools mean connected', () => {
  const base = { pluginId: null, httpOrigin: null, serverInfo: null, serverCapabilities: null, toolListMeta: null, toolsError: null, resources: [], resourceTemplates: [], authStatus: 'unknown' as const };
  const resp = {
    data: [
      { ...base, name: 'bizzi_mem', runtimeStatus: 'connected' as const, tools: { recall: tool('recall') } },
      { ...base, name: 'gh', runtimeStatus: 'authenticationRequired' as const, tools: {}, pluginId: 'github@1' },
      { ...base, name: 'slow', runtimeStatus: null, tools: {} },
      { ...base, name: 'quiet', runtimeStatus: null, tools: { a: tool('a') } },
    ],
    nextCursor: null,
  };
  const startup = new Map([
    ['slow', mcpStartup({ threadId: null, name: 'slow', status: 'starting', error: null, failureReason: null })],
    ['gone', mcpStartup({ threadId: null, name: 'gone', status: 'failed', error: 'reauth', failureReason: 'reauthenticationRequired' })],
  ]);
  assert.deepEqual(mcpFromCodex(resp, startup, new Set(['bizzi_mem'])), [
    { name: 'bizzi_mem', status: 'connected', bizzi: true, tools: ['recall'] },
    { name: 'gh', status: 'needs-auth', source: 'plugin' },
    { name: 'slow', status: 'pending' },
    { name: 'quiet', status: 'connected', tools: ['a'] },
    { name: 'gone', status: 'needs-auth', error: 'reauth' },
  ]);
});

test('session reports MCP servers from the list plus startup notifications', async () => {
  const log = new EventLog();
  const s = await fakeAdapter({ env: { FAKE_MCP_STARTUP: '1' } }).start(startOpts({ mcpServers: { 'bizzi.mem': { type: 'stdio', command: 'x' } } }), log.emit, ctx());
  try {
    const deadline = Date.now() + 3000;
    let latest: { name: string; status: string; bizzi?: true; tools?: string[]; error?: string }[] | undefined;
    while (Date.now() < deadline) {
      latest = log.ofType('session.info').flatMap((i) => (i.mcpServers ? [i.mcpServers] : [])).at(-1);
      if (latest?.length === 3) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(latest, [
      { name: 'bizzi_mem', status: 'connected', bizzi: true, tools: ['recall'] },
      { name: 'other', status: 'connected', tools: ['big'] },
      { name: 'broken', status: 'failed', error: 'spawn ENOENT' },
    ]);
  } finally {
    await s.stop();
  }
});
