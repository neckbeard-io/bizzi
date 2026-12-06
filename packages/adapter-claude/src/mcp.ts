import type { McpServerStatus } from '@anthropic-ai/claude-agent-sdk';
import { clampMcpServers, type McpServerState } from '@bizzi/protocol';

const STATES = new Set<McpServerState['status']>(['connected', 'pending', 'failed', 'needs-auth', 'disabled']);

/** The SDK's `mcpServerStatus()` (or the init message's `mcp_servers`) as bizzi's server list. */
/** `mcpServerStatus()` entries, or the init message's looser `{ name, status: string, source? }`. */
type SdkMcp = Omit<Partial<McpServerStatus>, 'status'> & { status?: string };

export function mcpFromSdk(list: readonly SdkMcp[], injected: readonly string[] = []): McpServerState[] {
  const norm = (n: string): string => n.replace(/[^a-zA-Z0-9_-]/g, '_');
  const ours = new Set(injected.map(norm));
  const out: McpServerState[] = [];
  for (const m of list) {
    if (typeof m.name !== 'string' || !m.name) continue;
    const status = STATES.has(m.status as McpServerState['status']) ? (m.status as McpServerState['status']) : 'pending';
    const source = m.source ?? m.scope;
    out.push({
      name: m.name,
      status,
      ...(typeof source === 'string' && source ? { source } : {}),
      ...(ours.has(norm(m.name)) ? { bizzi: true as const } : {}),
      ...(Array.isArray(m.tools) ? { tools: m.tools.map((t) => t.name).filter((n): n is string => typeof n === 'string') } : {}),
      ...(typeof m.error === 'string' && m.error ? { error: m.error } : {}),
    });
  }
  return clampMcpServers(out);
}
