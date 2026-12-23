import { useState } from 'react';
import type { ReactNode } from 'react';
import { selectAgents, selectMachineOnline } from '@bizzi/client';
import type { BizziStore } from '@bizzi/client';
import type { InputBlock } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { navigate, useAction } from '../../app/hooks.ts';
import { Icon } from '../../components/icons.tsx';
import { Button, ErrorText, IconButton } from '../../components/ui.tsx';
import { failedInput, isLatestTurn, loginEnds } from '../../lib/authError.ts';
import { AGENT_LABEL } from '../../lib/states.ts';
import { loadString, saveString } from '../../lib/storage.ts';

/** Send a message again after signing in. The agent process may still hold the old login, so it starts afresh first. */
export async function resend(store: BizziStore, sessionId: string, input: InputBlock[]): Promise<void> {
  // Agents that can't restart in place just get the message.
  await store.restartSession(sessionId).catch(() => {});
  await store.send(sessionId, input);
}

function useSignIn(sessionId: string): { run: () => Promise<unknown>; busy: boolean; error: unknown } {
  const store = useStore();
  const session = useBizzi((s) => s.sessions[sessionId] ?? null);
  return useAction(async () => {
    if (!session) return;
    const login = await store.loginAgent({ machineId: session.machineId, agent: session.agent });
    navigate({ name: 'login', sessionId: login.id, from: sessionId });
  });
}

/** Under an error about the login: sign in on the session's machine from here, or send the message again. */
export function SignInActions(props: { sessionId: string; itemId: string }): ReactNode {
  const { sessionId } = props;
  const store = useStore();
  const latest = useBizzi((s) => isLatestTurn(s.timelines[sessionId], props.itemId));
  const input = useBizzi((s) => failedInput(s.timelines[sessionId]));
  const online = useBizzi((s) => selectMachineOnline(s, s.sessions[sessionId]?.machineId));
  const ended = useBizzi((s) => (s.timelines[sessionId]?.status ?? s.sessions[sessionId]?.status) === 'ended');
  const machine = useBizzi((s) => s.machines[s.sessions[sessionId]?.machineId ?? '']?.name ?? null);
  const signIn = useSignIn(sessionId);
  const again = useAction(async () => {
    if (input) await resend(store, sessionId, input);
  });
  if (!latest) return null;
  return (
    <div className="mt-2 flex flex-col gap-1.5 text-fg">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" icon="key" busy={signIn.busy} disabled={!online} onClick={() => void signIn.run()}>
          Sign in{machine ? ` on ${machine}` : ''}
        </Button>
        {input && !ended ? (
          <Button size="sm" variant="secondary" icon="refresh" busy={again.busy} disabled={!online} onClick={() => void again.run()} title="Already signed in? Send the message that failed again">
            Send again
          </Button>
        ) : null}
      </div>
      <ErrorText error={signIn.error ?? again.error} />
    </div>
  );
}

const HIDDEN_KEY = 'bizzi.loginEnds.hidden';

/** Above the message box in the last days of the agent's login: renew it now, before it cuts a session off. */
export function LoginEndsNotice(props: { sessionId: string }): ReactNode {
  const { sessionId } = props;
  const session = useBizzi((s) => s.sessions[sessionId] ?? null);
  const agent = useBizzi((s) => selectAgents(s, session?.machineId ?? null)?.find((a) => a.agent === session?.agent));
  const machine = useBizzi((s) => s.machines[session?.machineId ?? '']?.name ?? null);
  const online = useBizzi((s) => selectMachineOnline(s, session?.machineId));
  const signIn = useSignIn(sessionId);
  const key = `${session?.machineId}:${session?.agent}:${agent?.authExpiresAt}`;
  const [hidden, setHidden] = useState(() => loadString(HIDDEN_KEY));
  const ends = loginEnds(agent, Date.now());
  if (!session || !ends || hidden === key) return null;
  return (
    <div className="mb-2 rounded-lg border border-warn/40 bg-warn/5 px-3 py-1.5 text-sm">
      <div className="flex items-center gap-2">
        <Icon name="key" size={14} className="shrink-0 text-warn" />
        <span className="min-w-0 flex-1">
          The {AGENT_LABEL[session.agent] ?? session.agent} login{machine ? ` on ${machine}` : ''} ends {ends}.
        </span>
        <Button size="sm" variant="secondary" busy={signIn.busy} disabled={!online} onClick={() => void signIn.run()}>
          Sign in again
        </Button>
        <IconButton
          icon="x"
          label="Hide"
          size={14}
          onClick={() => {
            saveString(HIDDEN_KEY, key);
            setHidden(key);
          }}
        />
      </div>
      <ErrorText error={signIn.error} />
    </div>
  );
}
