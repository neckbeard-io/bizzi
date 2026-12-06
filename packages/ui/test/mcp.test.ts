import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpSummary } from '../src/lib/mcp.ts';

test('mcpSummary: count, worst state called out with a symbol', () => {
  const ok = { name: 'a', status: 'connected' as const };
  assert.deepEqual({ ...mcpSummary([ok, { ...ok, name: 'b' }]), title: '' }, { text: 'MCP 2', tone: 'neutral', title: '' });
  assert.equal(mcpSummary([ok, { name: 'b', status: 'pending' }]).text, '◐ MCP 2 · starting');
  assert.equal(mcpSummary([ok, { name: 'b', status: 'needs-auth' }]).text, '⚠ MCP 2 · 1 needs login');
  const bad = mcpSummary([ok, { name: 'b', status: 'needs-auth' }, { name: 'c', status: 'failed' }]);
  assert.equal(bad.text, '✗ MCP 3 · 1 failed');
  assert.equal(bad.tone, 'err');
  assert.match(bad.title, /1 of 3 MCP servers connected/);
});
