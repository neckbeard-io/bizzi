import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { NativeSession } from '@bizzi/protocol';
import { useStore } from '../../app/context.tsx';
import { navigate, useAction } from '../../app/hooks.ts';
import { Badge, Button, Card, Empty, ErrorText, Spinner } from '../../components/ui.tsx';
import { formatRelative } from '../../lib/format.ts';
import { AGENT_LABEL } from '../../lib/states.ts';

/** Longest title a resumed session gets from the conversation's first prompt. */
const TITLE_CHARS = 80;

/**
 * The agents' own conversations in this workspace's directory (`sessions.native`), including ones
 * started outside bizzi. Resume opens one as a bizzi session with its earlier history shown; a
 * conversation bizzi already has opens that session instead.
 */
export function ResumeSessions(props: { workspaceId: string; onCancel: () => void }): ReactNode {
  const store = useStore();
  const [list, setList] = useState<NativeSession[] | null>(null);
  const load = useAction(async () => setList(await store.nativeSessions(props.workspaceId)));
  useEffect(() => {
    void load.run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.workspaceId]);

  const resume = useAction(async (n: NativeSession) => {
    const title = n.title ?? (n.preview && n.preview.length > TITLE_CHARS ? `${n.preview.slice(0, TITLE_CHARS - 1)}…` : n.preview);
    const s = await store.createSession({ workspaceId: props.workspaceId, agent: n.agent, mode: 'structured', resumeRef: n.ref, ...(title ? { title } : {}) });
    navigate({ name: 'session', sessionId: s.id, tab: 'chat' });
  });
  const [resuming, setResuming] = useState<string | null>(null);

  return (
    <Card className="mb-4 p-4">
      <div className="mb-3 flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">Resume a conversation</div>
          <div className="text-xs text-muted">Claude Code and Codex conversations recorded in this folder, including ones started outside bizzi.</div>
        </div>
        <Button size="sm" variant="ghost" icon="refresh" busy={load.busy} onClick={() => void load.run()}>
          Refresh
        </Button>
        <Button size="sm" variant="ghost" onClick={props.onCancel}>
          Close
        </Button>
      </div>
      {list === null && load.busy ? <Spinner /> : null}
      <ErrorText error={load.error} />
      {list && list.length === 0 ? <Empty icon="chat" title="Nothing to resume">No agent has recorded a conversation in this folder yet.</Empty> : null}
      {list && list.length > 0 ? (
        <ul className="divide-y divide-border">
          {list.map((n) => {
            const key = `${n.agent}:${n.ref}`;
            return (
              <li key={key} className="flex items-center gap-3 py-2">
                <Badge>{AGENT_LABEL[n.agent] ?? n.agent}</Badge>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">{n.title ?? n.preview ?? n.ref}</div>
                  {n.title && n.preview ? <div className="truncate text-xs text-muted">{n.preview}</div> : null}
                </div>
                <span className="shrink-0 text-xs text-muted" title={n.updatedAt}>
                  {formatRelative(n.updatedAt)}
                </span>
                {n.sessionId ? (
                  <Button size="sm" variant="ghost" icon="external" onClick={() => navigate({ name: 'session', sessionId: n.sessionId!, tab: 'chat' })} title="Already a bizzi session: open it">
                    Open
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    icon="refresh"
                    busy={resume.busy && resuming === key}
                    disabled={resume.busy}
                    onClick={() => {
                      setResuming(key);
                      void resume.run(n);
                    }}
                    title="Open it as a bizzi session, with its earlier messages shown"
                  >
                    Resume
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      <ErrorText error={resume.error} className="mt-2" />
    </Card>
  );
}
