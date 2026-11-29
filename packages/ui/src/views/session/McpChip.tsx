import { useState } from 'react';
import type { ReactNode } from 'react';
import type { McpServerState } from '@bizzi/protocol';
import { useBizzi } from '../../app/context.tsx';
import { Badge, Modal, cx } from '../../components/ui.tsx';
import { MCP_STATE, mcpSummary } from '../../lib/mcp.ts';

/** `MCP 4` in the session header (absent until the agent reports its servers); click for the list. */
export function McpChip(props: { sessionId: string }): ReactNode {
  const servers = useBizzi((s) => s.timelines[props.sessionId]?.info.mcpServers);
  const [open, setOpen] = useState(false);
  if (!servers || servers.length === 0) return null;
  const sum = mcpSummary(servers);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="rounded-full" title={sum.title}>
        <Badge tone={sum.tone} className="cursor-pointer hover:brightness-125">
          {sum.text}
        </Badge>
      </button>
      {open ? <McpServersModal servers={servers} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function McpServersModal(props: { servers: readonly McpServerState[]; onClose: () => void }): ReactNode {
  const order: McpServerState['status'][] = ['failed', 'needs-auth', 'pending', 'connected', 'disabled'];
  const sorted = [...props.servers].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.name.localeCompare(b.name));
  return (
    <Modal title="MCP servers" onClose={props.onClose}>
      <p className="mb-3 text-xs text-muted">As the agent last reported them: its own configuration plus the servers bizzi adds.</p>
      <ul className="flex flex-col gap-2 text-sm">
        {sorted.map((m) => (
          <McpServerRow key={m.name} server={m} />
        ))}
      </ul>
      <p className="mt-4 rounded-md bg-panel-2 px-3 py-2 text-xs text-muted">
        Read only for now: add, remove or log in to servers in the agent's own configuration (for example <code>claude mcp</code> or Codex's{' '}
        <code>config.toml</code>), then restart the session.
      </p>
    </Modal>
  );
}

function McpServerRow(props: { server: McpServerState }): ReactNode {
  const m = props.server;
  const st = MCP_STATE[m.status];
  const tools = m.tools ?? [];
  return (
    <li className="rounded-md border border-border px-3 py-2">
      <div className="flex items-center gap-2">
        <span className={cx('w-4 shrink-0 text-center font-semibold', st.text)} aria-hidden>
          {st.symbol}
        </span>
        <span className="min-w-0 truncate font-medium">{m.name}</span>
        {m.bizzi ? (
          <Badge tone="accent" title="bizzi adds this server to every session">
            bizzi
          </Badge>
        ) : null}
        {m.source ? <Badge title="Where the agent's configuration defines it">{m.source}</Badge> : null}
        <span className={cx('ml-auto shrink-0 text-xs', st.text)}>{st.label}</span>
      </div>
      {m.error ? <div className="mt-1 pl-6 text-xs break-words text-err">{m.error}</div> : null}
      {tools.length ? (
        <details className="mt-1 pl-6 text-xs text-muted">
          <summary className="cursor-pointer select-none">
            {tools.length} tool{tools.length === 1 ? '' : 's'}
          </summary>
          <div className="mt-1 flex flex-wrap gap-1">
            {tools.map((t) => (
              <code key={t} className="rounded bg-panel-2 px-1 py-px">
                {t}
              </code>
            ))}
          </div>
        </details>
      ) : null}
    </li>
  );
}
