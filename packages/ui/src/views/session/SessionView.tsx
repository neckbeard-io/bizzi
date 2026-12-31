import { Suspense, lazy, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { selectSessionPrompt } from '@bizzi/client';
import type { SessionStatus } from '@bizzi/protocol';
import { condensedStore, useCondensed } from '../../app/condensed.ts';
import { useBizzi, useStore } from '../../app/context.tsx';
import { navigate, useAction, useMediaQuery } from '../../app/hooks.ts';
import { usePaneAtLeast } from '../../app/panes.ts';
import { menuButtonHandler } from '../../app/contextMenu.ts';
import { reopenSessionFlow } from '../../app/sessionActions.ts';
import { useIsHub, useMachine, useMachineGone, useMachineOnline, useShowMachine } from '../../app/machine.ts';
import { Icon } from '../../components/icons.tsx';
import { MachineChip, WorkspaceTile, stripeStyle } from '../../components/labels.tsx';
import { PageHeader } from '../../components/layout.tsx';
import { ModelName } from '../../components/ModelPicker.tsx';
import { Button, Empty, ErrorText, IconButton, Spinner, StatusBadge, Tabs, cx } from '../../components/ui.tsx';
import { STATUS_LABEL, errorInfo, machinePresence } from '../../lib/format.ts';
import { statusSourceLabel } from '../../lib/states.ts';
import type { SessionTab } from '../../lib/router.ts';
import { Composer } from './Composer.tsx';
import { ForkToMachine } from './ForkToMachine.tsx';
import { sessionMenu } from '../menus.ts';
import { HelperTree } from './HelperTree.tsx';
import { LinksPanel, useSessionLinks } from './LinksPanel.tsx';
import { PlanPanel } from './PlanPanel.tsx';
import { SessionControls } from './SessionControls.tsx';
import { SessionHeaderBar } from './SessionHeaderBar.tsx';
import { Timeline } from './Timeline.tsx';

// Heavy, rarely-first panels load on demand.
const TerminalView = lazy(() => import('./TerminalView.tsx').then((m) => ({ default: m.TerminalView })));
const FilesPanel = lazy(() => import('./FilesPanel.tsx').then((m) => ({ default: m.FilesPanel })));
const GitPanel = lazy(() => import('./GitPanel.tsx').then((m) => ({ default: m.GitPanel })));

type SideTab = Exclude<SessionTab, 'chat'>;

/** How long to wait before opening a session again after its machine came back. */
const REOPEN_DELAY_MS = 1500;

/**
 * Opens (subscribes to) the session and returns the error if opening failed. An open that failed because
 * the machine was unreachable (a restart, a dropped hub link) is tried again once the machine is back
 * online, so the session keeps updating and the error doesn't outlive the outage.
 */
function useOpenSession(sessionId: string, online: boolean): unknown {
  const store = useStore();
  const [failure, setFailure] = useState<{ sessionId: string; error: unknown } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    store.openSession(sessionId).then(
      () => setFailure((f) => (f?.sessionId === sessionId ? null : f)),
      // Recorded even after the effect re-ran: a failed open leaves the session closed, so it must be retried.
      (error: unknown) => setFailure({ sessionId, error }),
    );
  }, [store, sessionId, attempt]);

  const error = failure?.sessionId === sessionId ? failure.error : null;
  const offline = error !== null && errorInfo(error).offline;

  useEffect(() => {
    if (!offline || !online) return;
    const t = setTimeout(() => setAttempt((n) => n + 1), REOPEN_DELAY_MS);
    return () => clearTimeout(t);
  }, [offline, online, failure]);

  return error;
}

const Loading = (): ReactNode => (
  <div className="flex h-full items-center justify-center text-muted">
    <Spinner />
  </div>
);

export function SessionView(props: { sessionId: string; tab: SessionTab }): ReactNode {
  const { sessionId } = props;
  const store = useStore();
  const session = useBizzi((s) => s.sessions[sessionId] ?? null);
  const sessionsLoaded = useBizzi((s) => s.sessionsLoaded);
  const status = useBizzi((s) => s.timelines[sessionId]?.status ?? s.sessions[sessionId]?.status ?? null);
  const prompt = useBizzi((s) => selectSessionPrompt(s, sessionId));
  const statusSource = useBizzi((s) => s.timelines[sessionId]?.statusSource);
  const statusReason = useBizzi((s) => s.timelines[sessionId]?.statusReason);
  const lastSeq = useBizzi((s) => s.timelines[sessionId]?.lastSeq ?? 0);
  const canFork = useBizzi((s) => s.capabilities[sessionId]?.fork ?? false);
  const isLogin = useBizzi((s) => s.timelines[sessionId]?.login != null);
  const machine = useMachine(session?.machineId);
  const online = useMachineOnline(session?.machineId);
  const gone = useMachineGone(session?.machineId);
  const showMachine = useShowMachine(machine);
  const workspace = useBizzi((s) => (session ? (s.workspaces?.[session.workspaceId] ?? null) : null));
  const planCount = useBizzi((s) => s.timelines[sessionId]?.plan?.filter((p) => p.status !== 'completed').length ?? 0);
  const fileCount = useBizzi((s) => Object.keys(s.timelines[sessionId]?.files ?? {}).length);
  const links = useSessionLinks(sessionId);
  // The side panel beside the chat: by the pane's width when panes are open, else the window's.
  const split = usePaneAtLeast(840, useMediaQuery('(min-width: 1100px)'));
  const condensed = useCondensed();
  const openError = useOpenSession(sessionId, online);
  const [showControls, setShowControls] = useState(false);
  const [showForkTo, setShowForkTo] = useState(false);
  const isHub = useIsHub();
  const [sideTab, setSideTab] = useState<SideTab>(props.tab === 'chat' ? 'links' : props.tab);
  const fork = useAction(async () => {
    const s = await store.forkSession(sessionId);
    navigate({ name: 'session', sessionId: s.id, tab: 'chat' });
  });
  const reopen = useAction(async () => {
    if (session) await reopenSessionFlow(store, session);
  });
  const remove = useAction(async () => {
    const workspaceId = session?.workspaceId;
    await store.deleteSession(sessionId);
    navigate(workspaceId ? { name: 'workspace', workspaceId } : { name: 'workspaces' }, { replace: true });
  });

  // Viewing a session marks it seen through what has arrived (spec §4 seen_through), so "done, not yet
  // seen" clears here and on every other device. Only while the page is visible; never backwards.
  useEffect(() => {
    if (lastSeq === 0) return;
    const mark = (): void => {
      if (document.visibilityState === 'visible') store.markSeen(sessionId, lastSeq);
    };
    // Debounced: a streaming turn advances lastSeq every frame; "done" only matters once it settles.
    const t = setTimeout(mark, 500);
    document.addEventListener('visibilitychange', mark);
    return () => {
      clearTimeout(t);
      document.removeEventListener('visibilitychange', mark);
    };
  }, [store, sessionId, lastSeq]);

  if (!session) {
    return (
      <div className="flex h-full flex-col">
        <PageHeader title="Session" back={() => navigate({ name: 'workspaces' })} />
        {openError ? (
          <div className="p-4">
            <ErrorText error={openError} />
          </div>
        ) : sessionsLoaded ? (
          <Empty icon="chat" title="Session not found">
            It may have been deleted.
          </Empty>
        ) : (
          <Loading />
        )}
      </div>
    );
  }

  const terminal = session.mode === 'terminal';
  const shownTab = <T extends SessionTab>(tab: T): T | 'plan' => (terminal && tab === 'links' ? 'plan' : tab);
  const setTab = (tab: SessionTab): void => navigate({ name: 'session', sessionId, tab }, { replace: true });
  const tabs: { value: SessionTab; label: string; badge?: ReactNode }[] = [
    { value: 'chat', label: terminal ? 'Terminal' : 'Chat' },
    // A terminal has no replies to take links from.
    ...(terminal ? [] : [{ value: 'links' as const, label: 'Links', badge: links?.length ? <Count n={links.length} /> : undefined }]),
    { value: 'plan', label: 'Plan', badge: planCount ? <Count n={planCount} /> : undefined },
    { value: 'files', label: 'Files' },
    { value: 'changes', label: 'Changes', badge: fileCount ? <Count n={fileCount} /> : undefined },
  ];

  const main = terminal ? (
    <Suspense fallback={<Loading />}>
      <TerminalView key={sessionId} sessionId={sessionId} />
    </Suspense>
  ) : (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">
        <Timeline key={sessionId} sessionId={sessionId} />
      </div>
      <Composer sessionId={sessionId} />
    </div>
  );

  const side = (tab: SideTab): ReactNode => (
    <Suspense fallback={<Loading />}>
      {tab === 'links' ? <LinksPanel sessionId={sessionId} links={links} /> : tab === 'plan' ? <PlanPanel sessionId={sessionId} /> : tab === 'files' ? <FilesPanel workspaceId={session.workspaceId} /> : <GitPanel workspaceId={session.workspaceId} />}
    </Suspense>
  );

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={session.title || 'Untitled session'}
        style={stripeStyle(machine?.color)}
        subtitle={
          <span className="inline-flex max-w-full min-w-0 items-center gap-1">
            {session.role === 'hive' ? (
              <span className="inline-flex shrink-0 items-center gap-1 text-accent-text" title="This workspace's hive: send it your requests and it hands them to helpers">
                <Icon name="hive" size={12} />
                Hive ·
              </span>
            ) : null}
            <span className="shrink-0 capitalize">{session.agent}</span>
            {session.model ? <span className="shrink-0">· <ModelName machineId={session.machineId} agent={session.agent} model={session.model} /></span> : null}
            {showMachine && machine ? (
              <>
                <span className="shrink-0">·</span>
                <MachineChip machine={machine} />
              </>
            ) : null}
            {workspace ? (
              <>
                <span className="shrink-0">·</span>
                <a className="inline-flex min-w-0 items-center gap-1 hover:underline" href={`#/w/${encodeURIComponent(workspace.id)}`}>
                  <WorkspaceTile workspace={workspace} />
                  <span className="truncate">{workspace.name}</span>
                </a>
              </>
            ) : null}
          </span>
        }
        back={() => navigate({ name: 'workspace', workspaceId: session.workspaceId })}
        actions={
          <>
            <StatusBadge status={status} prompt={prompt} title={statusTitle(status, statusReason, statusSource)} />
            {!terminal ? (
              <IconButton
                icon="condense"
                label={condensed ? 'Show every tool call' : 'Condense tool calls to one line each'}
                onClick={() => condensedStore.set(!condensed)}
                className={cx(condensed && 'bg-panel-2 text-fg')}
              />
            ) : null}
            {!terminal ? <IconButton icon="settings" label="Session settings" onClick={() => setShowControls((v) => !v)} className={cx(showControls && 'bg-panel-2 text-fg')} /> : null}
            {canFork ? <IconButton icon="fork" label="Fork: new session continuing this conversation" disabled={!online || fork.busy} onClick={() => void fork.run()} /> : null}
            {isHub && !terminal ? (
              <IconButton icon="machine" label="Fork to another machine" disabled={!online} onClick={() => setShowForkTo((v) => !v)} className={cx(showForkTo && 'bg-panel-2 text-fg')} />
            ) : null}
            <IconButton icon="more" label="More session actions" onClick={menuButtonHandler(() => sessionMenu(store, session, online), session.title || 'Untitled session')} />
            <IconButton
              icon="trash"
              label="Delete session permanently"
              disabled={!online || remove.busy}
              onClick={() => {
                if (window.confirm(`Delete "${session.title || 'this session'}"? The agent is stopped and the session and its history are removed. This cannot be undone.`)) void remove.run();
              }}
              className="text-err! hover:bg-err/10!"
            />
          </>
        }
      />
      <SessionHeaderBar session={session} />
      <HelperTree sessionId={sessionId} />
      {showControls && !terminal ? (
        <div className="shrink-0 border-b border-border bg-panel px-3 py-2 md:px-5">
          <SessionControls sessionId={sessionId} />
        </div>
      ) : null}
      {showForkTo && isHub && !terminal ? (
        <div className="shrink-0 border-b border-border bg-panel px-3 py-2 md:px-5">
          <ForkToMachine session={session} onDone={() => setShowForkTo(false)} />
        </div>
      ) : null}
      {gone ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-xs text-warn md:px-5" role="status">
          <Icon name="wifiOff" size={14} className="shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="font-medium">{machine?.name ?? 'The machine'} is offline</span>
            {machine ? ` (${machinePresence(machine)})` : ''}. Showing the cached timeline; sending, approvals and changes are disabled until it reconnects.
          </span>
        </div>
      ) : null}
      {status === 'ended' ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-panel-2 px-3 py-1.5 text-xs text-muted md:px-5" role="status">
          <Icon name="stop" size={14} className="shrink-0" />
          <span className="min-w-0 flex-1">This session has ended. Its history is kept; reopen it to {terminal ? 'start its terminal again' : 'send it messages again'}.</span>
          <Button size="sm" variant="ghost" icon="refresh" busy={reopen.busy} disabled={!online} onClick={() => void reopen.run()}>
            Reopen
          </Button>
        </div>
      ) : null}
      {isLogin ? (
        <a href={`#/login/${encodeURIComponent(sessionId)}`} className="flex shrink-0 items-center gap-2 border-b border-border bg-accent-soft px-3 py-1.5 text-xs text-accent-text md:px-5">
          <Icon name="key" size={14} /> This is a login session. Open the login helper for links and codes.
        </a>
      ) : null}
      {/* While the machine is offline its bar above already says so. */}
      <ErrorText error={(online || !errorInfo(openError).offline ? openError : null) ?? fork.error ?? remove.error} />
      {split ? (
        <div className="flex min-h-0 flex-1">
          <section className="min-w-0 flex-1">{main}</section>
          <aside className="flex w-[380px] shrink-0 flex-col border-l border-border bg-panel">
            <Tabs<SideTab> className="shrink-0 border-b border-border px-2 py-1.5" value={shownTab(sideTab)} onChange={setSideTab} items={tabs.filter((t): t is { value: SideTab; label: string; badge?: ReactNode } => t.value !== 'chat')} />
            <div className="min-h-0 flex-1">{side(shownTab(sideTab))}</div>
          </aside>
        </div>
      ) : (
        <>
          <Tabs<SessionTab> className="shrink-0 border-b border-border bg-panel px-2 py-1" value={shownTab(props.tab)} onChange={setTab} items={tabs} />
          <div className="min-h-0 flex-1">{props.tab === 'chat' ? main : side(shownTab(props.tab) as SideTab)}</div>
        </>
      )}
    </div>
  );
}

/** Status tooltip: the status, its reason and what produced it ("via OSC 7501", "detector: claude-permission"). */
function statusTitle(status: SessionStatus | null, reason: string | undefined, source: string | undefined): string | undefined {
  if (!status) return undefined;
  const src = statusSourceLabel(source);
  return [STATUS_LABEL[status], reason, src].filter(Boolean).join(' · ');
}

function Count(props: { n: number }): ReactNode {
  return <span className="rounded-full bg-panel-2 px-1.5 text-[10px] font-semibold text-muted">{props.n}</span>;
}
