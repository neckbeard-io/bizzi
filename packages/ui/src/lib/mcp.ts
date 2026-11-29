import type { McpServerState } from '@bizzi/protocol';
import type { Tone } from './format.ts';

/** Symbol + text per state, so a state never rests on hue alone. */
export const MCP_STATE: Record<McpServerState['status'], { symbol: string; label: string; text: string }> = {
  connected: { symbol: '✓', label: 'connected', text: 'text-ok' },
  pending: { symbol: '◐', label: 'starting', text: 'text-info' },
  'needs-auth': { symbol: '⚠', label: 'needs login', text: 'text-warn' },
  failed: { symbol: '✗', label: 'failed', text: 'text-err' },
  disabled: { symbol: '○', label: 'disabled', text: 'text-muted' },
};

/** The chip's summary: count, and the worst state worth calling out. */
export function mcpSummary(servers: readonly McpServerState[]): { text: string; tone: Tone; title: string } {
  const failed = servers.filter((m) => m.status === 'failed').length;
  const auth = servers.filter((m) => m.status === 'needs-auth').length;
  const pending = servers.filter((m) => m.status === 'pending').length;
  const connected = servers.filter((m) => m.status === 'connected').length;
  const title = `${connected} of ${servers.length} MCP servers connected. Click for the list.`;
  if (failed) return { text: `✗ MCP ${servers.length} · ${failed} failed`, tone: 'err', title };
  if (auth) return { text: `⚠ MCP ${servers.length} · ${auth} need${auth === 1 ? 's' : ''} login`, tone: 'warn', title };
  if (pending) return { text: `◐ MCP ${servers.length} · starting`, tone: 'info', title };
  return { text: `MCP ${servers.length}`, tone: 'neutral', title };
}
