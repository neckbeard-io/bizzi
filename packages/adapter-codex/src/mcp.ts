import { clampMcpServers, type McpServerState } from '@bizzi/protocol';
import type { ListMcpServerStatusResponse } from './generated/v2/ListMcpServerStatusResponse.ts';
import type { McpServerConnectionStatus } from './generated/v2/McpServerConnectionStatus.ts';
import type { McpServerStatusUpdatedNotification } from './generated/v2/McpServerStatusUpdatedNotification.ts';

/** What `mcpServer/startupStatus/updated` said about a server, kept until (and after) the list arrives. */
export interface McpStartup {
  status: McpServerState['status'];
  error?: string;
}

const RUNTIME: Record<McpServerConnectionStatus, McpServerState['status']> = {
  notStarted: 'pending',
  starting: 'pending',
  connected: 'connected',
  authenticationRequired: 'needs-auth',
  failed: 'failed',
  cancelled: 'failed',
  disabled: 'disabled',
};

export function mcpStartup(n: McpServerStatusUpdatedNotification): McpStartup {
  const status: McpServerState['status'] =
    n.failureReason === 'reauthenticationRequired' ? 'needs-auth' : n.status === 'ready' ? 'connected' : n.status === 'starting' ? 'pending' : 'failed';
  return { status, ...(n.error ? { error: n.error } : n.status === 'cancelled' ? { error: 'cancelled' } : {}) };
}

/**
 * `mcpServerStatus/list` (+ startup notifications) as bizzi's server list. `bizzi`: the sanitized names of
 * the servers bizzi injected. A server without a runtime status takes its startup state, else: connected
 * when it listed tools, pending otherwise.
 */
export function mcpFromCodex(resp: ListMcpServerStatusResponse | undefined, startup: ReadonlyMap<string, McpStartup>, bizzi: ReadonlySet<string>): McpServerState[] {
  const out: McpServerState[] = [];
  const seen = new Set<string>();
  for (const s of resp?.data ?? []) {
    seen.add(s.name);
    const tools = Object.values(s.tools ?? {}).flatMap((t) => (t?.name ? [t.name] : []));
    const early = startup.get(s.name);
    const status = s.runtimeStatus ? RUNTIME[s.runtimeStatus] ?? 'pending' : (early?.status ?? (tools.length ? 'connected' : 'pending'));
    const error = s.toolsError ?? (status === early?.status ? early?.error : undefined);
    out.push({
      name: s.name,
      status,
      ...(s.pluginId ? { source: 'plugin' } : {}),
      ...(bizzi.has(s.name) ? { bizzi: true as const } : {}),
      ...(tools.length ? { tools } : {}),
      ...(error ? { error } : {}),
    });
  }
  // Servers that reported startup but that the list doesn't (yet) include.
  for (const [name, st] of startup) {
    if (seen.has(name)) continue;
    out.push({ name, status: st.status, ...(bizzi.has(name) ? { bizzi: true as const } : {}), ...(st.error ? { error: st.error } : {}) });
  }
  return clampMcpServers(out);
}
