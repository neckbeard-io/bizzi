import { useState } from 'react';
import type { ReactNode } from 'react';
import type { McpServerAction, McpServerState } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useAction } from '../../app/hooks.ts';
import { Badge, Button, ErrorText, Modal, cx } from '../../components/ui.tsx';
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
      {open ? <McpServersModal sessionId={props.sessionId} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

const ORDER: McpServerState['status'][] = ['failed', 'needs-auth', 'pending', 'connected', 'disabled'];
const NO_SERVERS: readonly McpServerState[] = [];
const NO_ACTIONS: readonly McpServerAction[] = [];

/** The session's MCP servers, live, with reconnect / enable / disable where the agent can do them (`/mcp`, the header chip). */
export function McpServersModal(props: { sessionId: string; onClose: () => void }): ReactNode {
  const { sessionId } = props;
  const store = useStore();
  const servers = useBizzi((s) => s.timelines[sessionId]?.info.mcpServers) ?? NO_SERVERS;
  const actions = useBizzi((s) => s.capabilities[sessionId]?.mcpControl) ?? NO_ACTIONS;
  const sorted = [...servers].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.name.localeCompare(b.name));
  const broken = actions.includes('reconnect') ? sorted.filter((m) => m.status === 'failed' || m.status === 'needs-auth') : [];
  const reconnectAll = useAction(async () => {
    const results = await Promise.allSettled(broken.map((m) => store.sessionMcp(sessionId, m.name, 'reconnect')));
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed) throw new Error(`${failed} of ${broken.length} servers didn't reconnect; each one's error is in the list.`);
  });
  return (
    <Modal title="MCP servers" onClose={props.onClose}>
      <div className="mb-3 flex items-start gap-3">
        <p className="min-w-0 flex-1 text-xs text-muted">As the agent last reported them: its own configuration plus the servers bizzi adds.</p>
        {broken.length > 1 ? (
          <Button size="sm" icon="refresh" busy={reconnectAll.busy} onClick={() => void reconnectAll.run()}>
            Reconnect {broken.length}
          </Button>
        ) : null}
      </div>
      <ErrorText error={reconnectAll.error} className="mb-3" />
      {sorted.length === 0 ? (
        <p className="text-sm text-muted">The agent hasn't reported its servers yet. They show once it starts: send a message.</p>
      ) : (
        <ul className="flex flex-col gap-2 text-sm">
          {sorted.map((m) => (
            <McpServerRow key={m.name} sessionId={sessionId} server={m} actions={actions} />
          ))}
        </ul>
      )}
      <p className="mt-4 rounded-md bg-panel-2 px-3 py-2 text-xs text-muted">
        {actions.length ? 'Disable and Enable are saved in the agent\'s settings, like its own /mcp, so they carry over to new sessions. ' : null}
        To add or remove a server, or log in to one that needs it, use the agent's own configuration (for example <code>claude mcp</code> or
        Codex's <code>config.toml</code>){actions.includes('reconnect') ? ', then Reconnect it here' : ', then restart the session'}.
      </p>
    </Modal>
  );
}

function McpServerRow(props: { sessionId: string; server: McpServerState; actions: readonly McpServerAction[] }): ReactNode {
  const { sessionId, actions } = props;
  const m = props.server;
  const store = useStore();
  const act = useAction((action: McpServerAction) => store.sessionMcp(sessionId, m.name, action));
  const st = MCP_STATE[m.status];
  const tools = m.tools ?? [];
  const toggle: McpServerAction = m.status === 'disabled' ? 'enable' : 'disable';
  const canToggle = actions.includes(toggle) && m.status !== 'pending';
  const canReconnect = actions.includes('reconnect') && m.status !== 'disabled';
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
      {canReconnect || canToggle ? (
        <div className="mt-1.5 flex flex-wrap gap-1.5 pl-6">
          {canReconnect ? (
            <Button
              size="sm"
              variant={m.status === 'failed' || m.status === 'needs-auth' ? 'primary' : 'ghost'}
              icon="refresh"
              busy={act.busy}
              onClick={() => void act.run('reconnect')}
              title="Drop the connection and connect again"
            >
              Reconnect
            </Button>
          ) : null}
          {canToggle ? (
            <Button size="sm" variant="ghost" disabled={act.busy} onClick={() => void act.run(toggle)} title={toggle === 'disable' ? 'Turn it off (saved in the agent\'s settings)' : 'Turn it back on'}>
              {toggle === 'disable' ? 'Disable' : 'Enable'}
            </Button>
          ) : null}
        </div>
      ) : null}
      <ErrorText error={act.error} className="mt-1.5 ml-6" />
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
