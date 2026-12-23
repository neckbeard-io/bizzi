import { useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { PIPELINE_STATUS_LABEL, fanoutGroupsEqual, pipelinesEqual, selectAgents, selectFanoutGroups, selectPipelines, selectSessionPrompt, selectWorkspaceSessionSections, sessionSectionsEqual, shallowEqual } from '@bizzi/client';
import { defaultProfileId, preferredProfile, profilesFor, ulid } from '@bizzi/protocol';
import type { SessionTreeRow } from '@bizzi/client';
import type { AgentKind, AgentListing, AgentProfile, SessionInfo, SessionMode, WorkspaceInfo } from '@bizzi/protocol';
import { useBizzi, useStore } from '../app/context.tsx';
import { navigate, useAction } from '../app/hooks.ts';
import { useMachine, useMachineOnline, useShowMachine } from '../app/machine.ts';
import { OfflineMachineBanner } from '../components/OfflineMachineBanner.tsx';
import { contextMenuHandler, menuButtonHandler } from '../app/contextMenu.ts';
import { reopenSessionFlow } from '../app/sessionActions.ts';
import { requestFind } from '../app/find.ts';
import { useNewSessionRequest } from '../app/workspaceIntents.ts';
import { findHive } from '../lib/hive.ts';
import { agentModes, defaultAgent, resolveMode } from '../lib/newSession.ts';
import { Icon } from '../components/icons.tsx';
import { ModelName, ModelPicker, useAgentModels } from '../components/ModelPicker.tsx';
import { MachineChip, WorkspaceTile, stripeStyle } from '../components/labels.tsx';
import { Page, PageHeader } from '../components/layout.tsx';
import { Badge, Button, Card, Disclosure, Empty, ErrorText, Field, IconButton, Input, Segmented, Select, Spinner, StatusBadge, cx } from '../components/ui.tsx';
import { WidgetRow } from '../components/Widget.tsx';
import { formatRelative } from '../lib/format.ts';
import { filterSessionBlocks, matchScore, queryTokens, sessionHaystack, snippetParts, textSearchQuery } from '../lib/quickSwitch.ts';
import { effortsFor } from '../lib/models.ts';
import { routeHref } from '../lib/router.ts';
import { AGENT_LABEL, BILLING_HINT, BILLING_LABEL, aheadBehind } from '../lib/states.ts';
import { FanoutDialog } from './fanout/FanoutDialog.tsx';
import { PipelineDialog } from './pipelines/PipelineDialog.tsx';
import { sessionMenu, workspaceMenu } from './menus.ts';
import { PIPELINE_TONE } from './pipelines/PipelineGateCard.tsx';
import { ResumeSessions } from './workspaces/ResumeSessions.tsx';
import { WorkspaceIdentityDialog, WorktreeDialog, removeWorkspaceFlow } from './workspaces/WorkspaceDialogs.tsx';
import { OrchestrationPanel } from './settings/OrchestrationPanel.tsx';

export function WorkspaceView(props: { workspaceId: string }): ReactNode {
  const store = useStore();
  const ws = useBizzi((s) => s.workspaces?.[props.workspaceId] ?? null);
  const wsLoaded = useBizzi((s) => s.workspaces !== null);
  // Open sessions first; ended ones (left out of the sidebar) in their own section below.
  const sections = useBizzi((s) => selectWorkspaceSessionSections(s, props.workspaceId), sessionSectionsEqual);
  const worktrees = useBizzi((s) => Object.values(s.workspaces ?? {}).filter((w) => w.parentWorkspaceId === props.workspaceId), shallowEqual);
  const git = useBizzi((s) => s.gitStatus[props.workspaceId] ?? null);
  const [creating, setCreating] = useNewSessionRequest(props.workspaceId);
  const [resuming, setResuming] = useState(false);
  const [newWorktree, setNewWorktree] = useState(false);
  const [fanout, setFanout] = useState(false);
  const groups = useBizzi((s) => selectFanoutGroups(s, props.workspaceId), fanoutGroupsEqual);
  const [pipeline, setPipeline] = useState(false);
  const pipelines = useBizzi((s) => selectPipelines(s, props.workspaceId), pipelinesEqual);
  const online = useMachineOnline(ws?.machineId);
  const machine = useMachine(ws?.machineId);
  const showMachine = useShowMachine(machine);
  const [editing, setEditing] = useState(false);
  const kind = ws?.kind;
  useEffect(() => {
    if (online && kind && kind !== 'dir') store.loadGitStatus(props.workspaceId).catch(() => {});
  }, [store, online, kind, props.workspaceId]);
  const remove = useAction(async () => (ws ? removeWorkspaceFlow(store, ws) : false));

  if (!ws) {
    return (
      <Page header={<PageHeader title="Workspace" back={() => navigate({ name: 'workspaces' })} />}>
        {wsLoaded ? <Empty icon="folder" title="Workspace not found" /> : <Spinner />}
      </Page>
    );
  }

  return (
    <Page
      header={
        <PageHeader
          style={stripeStyle(machine?.color)}
          title={
            <span className="flex min-w-0 items-center gap-2">
              <WorkspaceTile workspace={ws} size="md" />
              <span className="truncate">{ws.name}</span>
            </span>
          }
          subtitle={
            <span className="inline-flex max-w-full min-w-0 items-center gap-1">
              {showMachine && machine ? (
                <>
                  <MachineChip machine={machine} />
                  <span className="shrink-0">·</span>
                </>
              ) : null}
              <span className="truncate font-mono">{ws.path}</span>
            </span>
          }
          back={() => navigate({ name: 'workspaces' })}
          actions={
            <>
              <Button size="sm" variant="ghost" icon="bolt" disabled={!online} onClick={() => setPipeline(true)} title="Pipeline: planner → implementer → reviewer, one stage after another, with gates you approve">
                <span className="hidden sm:inline">Pipeline</span>
              </Button>
              <IconButton icon="edit" label="Name, color and icon" disabled={!online} onClick={() => setEditing(true)} />
              <IconButton icon="more" label="More workspace actions" onClick={menuButtonHandler(() => workspaceMenu(store, ws, online), ws.name)} />
              {ws.kind !== 'dir' ? (
                <Button size="sm" variant="ghost" icon="tree" disabled={!online} onClick={() => setFanout(true)} title="Fan out: the same prompt to several agents, each in its own worktree, then compare">
                  <span className="hidden sm:inline">Fan out</span>
                </Button>
              ) : null}
              {ws.kind !== 'dir' ? (
                <Button size="sm" variant="ghost" icon="branch" disabled={!online} onClick={() => setNewWorktree(true)} title="git worktree add: a new branch in its own directory, as a workspace">
                  <span className="hidden sm:inline">New worktree</span>
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" icon="refresh" disabled={!online} onClick={() => setResuming((r) => !r)} title="Resume a Claude Code or Codex conversation recorded in this folder, including ones started outside bizzi">
                <span className="hidden sm:inline">Resume</span>
              </Button>
              <Button variant="primary" size="sm" icon="plus" disabled={!online} onClick={() => setCreating((c) => !c)}>
                New session
              </Button>
            </>
          }
        />
      }
    >
      <OfflineMachineBanner machineId={ws.machineId} className="mb-3" />
      {editing ? <WorkspaceIdentityDialog workspace={ws} onClose={() => setEditing(false)} /> : null}
      {creating && online ? <NewSessionForm workspaceId={ws.id} onCancel={() => setCreating(false)} /> : null}
      {resuming && online ? <ResumeSessions workspaceId={ws.id} onCancel={() => setResuming(false)} /> : null}
      <RepoLine workspace={ws} git={git} worktrees={worktrees} />
      <WidgetRow placement="workspace" machineId={ws.machineId} className="mb-3" />
      {groups.length > 0 ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted">Fan-outs:</span>
          {groups.map((g) => (
            <a key={g.group} href={routeHref({ name: 'fanout', group: g.group })} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-panel-2">
              <Icon name="tree" size={12} className="text-muted" />
              <span className="max-w-[16rem] truncate">{g.title}</span>
              <span className="text-muted">· {g.sessions.length} runs</span>
            </a>
          ))}
        </div>
      ) : null}
      {pipelines.length > 0 ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted">Pipelines:</span>
          {pipelines.slice(0, 8).map((p) => (
            <a key={p.id} href={routeHref({ name: 'pipeline', pipelineId: p.id })} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-panel-2">
              <Icon name="bolt" size={12} className="text-muted" />
              <span className="max-w-[16rem] truncate">{p.title}</span>
              <Badge tone={PIPELINE_TONE[p.status]}>{p.status === 'running' ? `${p.stages[p.current]?.name ?? ''}` : PIPELINE_STATUS_LABEL[p.status]}</Badge>
            </a>
          ))}
        </div>
      ) : null}
      {sections.open.length === 0 ? (
        <Empty icon="chat" title={sections.ended.length > 0 ? 'No open sessions in this workspace' : 'No sessions in this workspace'}>
          Start one with an installed agent{sections.ended.length > 0 ? ', or reopen an ended one below' : ''}.
        </Empty>
      ) : (
        <SessionRows rows={sections.open} workspaceId={ws.id} />
      )}
      {sections.ended.length > 0 ? (
        <Disclosure
          className="mt-6"
          defaultOpen
          header={<span className="text-xs font-semibold tracking-wide text-muted uppercase">Ended ({sections.ended.filter((r) => r.depth === 0).length})</span>}
        >
          {() => <EndedSessions rows={sections.ended} workspace={ws} />}
        </Disclosure>
      ) : null}
      <Disclosure className="mt-6" header={<span className="text-xs font-semibold tracking-wide text-muted uppercase">Agent-to-agent limits for this workspace</span>}>
        {() => (
          <div className="mt-2">
            <OrchestrationPanel machineId={ws.machineId} workspaceId={ws.id} online={online} />
          </div>
        )}
      </Disclosure>
      <div className="mt-8 flex flex-wrap items-center gap-2 border-t border-border pt-4 text-xs text-muted">
        <span className="flex-1">
          {ws.kind === 'git'
            ? 'Git repository'
            : ws.kind === 'worktree'
              ? `Worktree of ${ws.branch ?? 'a branch'}`
              : ws.kind === 'container'
                ? `Container${ws.container ? ` (${ws.container.image})` : ''}`
                : 'Directory'}{' '}
          · added {formatRelative(ws.createdAt)}
        </span>
        <Button variant="ghost" size="sm" icon="trash" disabled={!online} busy={remove.busy} onClick={() => void remove.run()}>
          {ws.kind === 'worktree' ? 'Remove worktree' : 'Remove from bizzi'}
        </Button>
      </div>
      <ErrorText error={remove.error} />
      {newWorktree ? <WorktreeDialog workspace={ws} onClose={() => setNewWorktree(false)} /> : null}
      {fanout ? <FanoutDialog workspace={ws} onClose={() => setFanout(false)} /> : null}
      {pipeline ? <PipelineDialog workspace={ws} onClose={() => setPipeline(false)} /> : null}
    </Page>
  );
}

/** Branch, ahead/behind and the worktrees made from this repo. */
function RepoLine(props: { workspace: WorkspaceInfo; git: { branch?: string; ahead: number; behind: number; dirty: boolean } | null; worktrees: WorkspaceInfo[] }): ReactNode {
  const { workspace: w, git, worktrees } = props;
  const branch = git?.branch ?? w.branch;
  const ab = git ? aheadBehind(git.ahead, git.behind) : '';
  if (!branch && worktrees.length === 0) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
      {branch ? (
        <span className="inline-flex items-center gap-1 font-mono">
          <Icon name="branch" size={12} />
          {branch}
          {git?.dirty ? '*' : ''}
          {ab ? <span className="ml-1">{ab}</span> : null}
        </span>
      ) : null}
      {worktrees.length > 0 ? (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          worktrees:
          {worktrees.map((t) => (
            <a key={t.id} href={routeHref({ name: 'workspace', workspaceId: t.id })} className="font-mono text-fg hover:underline">
              {t.branch ?? t.name}
            </a>
          ))}
        </span>
      ) : null}
    </div>
  );
}

function SessionRows(props: { rows: SessionTreeRow[]; workspaceId: string; ended?: boolean; hits?: ReadonlyMap<string, EndedHit> | undefined }): ReactNode {
  return (
    <div className="grid gap-2">
      {props.rows.map((r) => (
        <SessionRow
          key={r.session.id}
          session={r.session}
          depth={r.depth}
          foreign={r.session.workspaceId !== props.workspaceId}
          reopenable={props.ended === true && r.depth === 0}
          hit={props.hits?.get(r.session.id)}
        />
      ))}
    </div>
  );
}

/** Where an ended session's prompts or replies matched the search: the text around it, and the words to find. */
interface EndedHit {
  snippet: string;
  term: string;
}

/** Text search below this many characters would match nearly everything; names filter from the first one. */
const MIN_TEXT_QUERY = 3;

/**
 * The workspace's ended sessions with a search box: names (title, agent, model) filter as you type; from three
 * characters, what was said too (prompts and replies, `history.search` over this repo and its worktrees).
 * Opening a session found by its text opens its find bar on the words that matched.
 */
function EndedSessions(props: { rows: SessionTreeRow[]; workspace: WorkspaceInfo }): ReactNode {
  const { rows, workspace: ws } = props;
  const store = useStore();
  const online = useMachineOnline(ws.machineId);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ReadonlyMap<string, EndedHit>>(new Map());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const q = query.trim();
  const textQuery = q.length >= MIN_TEXT_QUERY && online;

  useEffect(() => {
    if (!textQuery) {
      setHits(new Map());
      setBusy(false);
      setFailed(false);
      return;
    }
    let live = true;
    setBusy(true);
    const t = setTimeout(() => {
      store
        .searchHistory({ machineId: ws.machineId, workspaceId: ws.id, query: textSearchQuery(q), limit: 50 })
        .then(
          (r) => {
            if (!live) return;
            const out = new Map<string, EndedHit>();
            for (const h of r.hits) {
              if (out.has(h.sessionId)) continue;
              out.set(h.sessionId, { snippet: h.snippet, term: snippetParts(h.snippet).find((p) => p.hit)?.text ?? q });
            }
            setHits(out);
            setFailed(false);
          },
          () => {
            if (!live) return;
            setHits(new Map());
            setFailed(true);
          },
        )
        .finally(() => {
          if (live) setBusy(false);
        });
    }, 220);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [store, ws.machineId, ws.id, q, textQuery]);

  const shown = useMemo(() => {
    const tokens = queryTokens(q);
    if (tokens.length === 0) return rows;
    return filterSessionBlocks(rows, (s) => hits.has(s.id) || matchScore(s.title || 'Untitled session', sessionHaystack(s), tokens) !== null);
  }, [rows, q, hits]);
  const total = rows.filter((r) => r.depth === 0).length;
  const matched = shown.filter((r) => r.depth === 0).length;

  return (
    <div className="mt-2">
      <div className="mb-2 flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Icon name="search" size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault();
                setQuery('');
              }
            }}
            placeholder="Search ended sessions by name or by what was said"
            aria-label="Search ended sessions"
            className="pl-8"
          />
        </div>
        {busy ? <Spinner size={14} className="shrink-0 text-muted" /> : null}
        {q ? (
          <span className="shrink-0 text-xs text-muted tabular-nums">
            {matched} of {total}
          </span>
        ) : null}
      </div>
      {q && (!online || failed) ? (
        <div className="mb-2 text-xs text-muted">{!online ? 'The machine is offline, so only names are searched.' : 'Could not search what was said; only names are searched.'}</div>
      ) : null}
      {shown.length > 0 ? (
        <SessionRows rows={shown} workspaceId={ws.id} ended hits={q ? hits : undefined} />
      ) : (
        <div className="py-4 text-center text-sm text-muted">{busy ? 'Searching…' : `No ended sessions match “${q}”.`}</div>
      )}
    </div>
  );
}

/**
 * A session card; `reopenable` (an ended top-level session) adds a button that lets it take messages again;
 * `hit` (found by the ended-session search) shows where what was said matched.
 */
function SessionRow(props: { session: SessionInfo; depth?: number; foreign?: boolean; reopenable?: boolean; hit?: EndedHit | undefined }): ReactNode {
  const s = props.session;
  const store = useStore();
  const online = useMachineOnline(s.machineId);
  const prompt = useBizzi((st) => selectSessionPrompt(st, s.id));
  const where = useBizzi((st) => (props.foreign ? (st.workspaces?.[s.workspaceId]?.branch ?? st.workspaces?.[s.workspaceId]?.name ?? null) : null));
  const depth = props.depth ?? 0;
  const title = s.title || 'Untitled session';
  return (
    <div className="relative" style={{ marginLeft: depth * 20 }}>
      <a
        href={routeHref({ name: 'session', sessionId: s.id, tab: 'chat' })}
        className="block"
        onClick={() => {
          if (props.hit) requestFind({ sessionId: s.id, query: props.hit.term });
        }}
        onContextMenu={contextMenuHandler(() => sessionMenu(store, s, online), title)}
      >
        <Card className={cx('flex items-center gap-3 hover:bg-panel-2', depth > 0 ? 'p-2.5' : 'p-3', props.reopenable && 'pr-12')}>
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-panel-2 text-muted">
            <Icon name={s.mode === 'terminal' ? 'terminal' : 'chat'} size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{title}</div>
            <div className="truncate text-xs text-muted">
              {depth > 0 ? <span className="text-fg/80">helper · </span> : null}
              {AGENT_LABEL[s.agent]}
              {s.model ? (
                <>
                  {' · '}
                  <ModelName machineId={s.machineId} agent={s.agent} model={s.model} />
                </>
              ) : null}{' '}
              · {formatRelative(s.updatedAt)}
              {s.forkedFrom ? ' · fork' : ''}
              {where ? ` · in ${where}` : ''}
            </div>
            {props.hit ? (
              <div className="mt-0.5 truncate text-xs text-muted">
                {snippetParts(props.hit.snippet).map((p, k) =>
                  p.hit ? (
                    <mark key={k} className="rounded-sm bg-warn/25 px-0.5 text-fg">
                      {p.text}
                    </mark>
                  ) : (
                    <span key={k}>{p.text}</span>
                  ),
                )}
              </div>
            ) : null}
          </div>
          {s.billing && s.billing !== 'plan' ? <Badge title={BILLING_HINT[s.billing]}>{BILLING_LABEL[s.billing]}</Badge> : null}
          <StatusBadge status={s.status} prompt={prompt} />
        </Card>
      </a>
      {props.reopenable ? (
        <IconButton
          icon="refresh"
          label={`Reopen ${title}: it takes messages again`}
          className="absolute top-1/2 right-2 -translate-y-1/2"
          disabled={!online}
          onClick={() => void reopenSessionFlow(store, s, { open: true })}
        />
      ) : null}
    </div>
  );
}

/** What a profile sets, as the form holds it ('' = the agent's default). */
interface ProfileFields {
  mode: SessionMode | '';
  model: string;
  permissionMode: string;
  effort: string;
}

function fieldsOf(p: AgentProfile): ProfileFields {
  return { mode: p.mode ?? '', model: p.model ?? '', permissionMode: p.permissionMode ?? '', effort: p.effort ?? '' };
}

function sameFields(a: ProfileFields, b: ProfileFields): boolean {
  return a.mode === b.mode && a.model === b.model && a.permissionMode === b.permissionMode && a.effort === b.effort;
}

function withFields(p: AgentProfile, f: ProfileFields): AgentProfile {
  const out: AgentProfile = { id: p.id, agent: p.agent, name: p.name };
  if (f.mode) out.mode = f.mode;
  if (f.model.trim()) out.model = f.model.trim();
  if (f.permissionMode) out.permissionMode = f.permissionMode;
  if (f.effort) out.effort = f.effort;
  return out;
}

function NewSessionForm(props: { workspaceId: string; onCancel: () => void }): ReactNode {
  const store = useStore();
  const machineId = useBizzi((s) => s.workspaces?.[props.workspaceId]?.machineId ?? null);
  const agents = useBizzi((s) => selectAgents(s, machineId));
  const prefs = useBizzi((s) => s.prefs);
  const installed = useMemo(() => (agents ?? []).filter((a) => a.installed), [agents]);
  const preselected = defaultAgent(installed);
  const [agent, setAgent] = useState<AgentKind | ''>(preselected?.agent ?? '');
  const listing: AgentListing | undefined = installed.find((a) => a.agent === agent) ?? preselected;
  const caps = listing?.capabilities;
  const modes = agentModes(listing);

  // Profiles (user-wide prefs). Without prefs support on the server there are none: plain fields.
  const profiles = useMemo(() => (listing ? profilesFor(prefs ?? undefined, listing.agent) : []), [prefs, listing]);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [fields, setFields] = useState<ProfileFields>({ mode: '', model: '', permissionMode: '', effort: '' });
  /** The user changed something since the profile was applied: prefs arriving late must not overwrite it. */
  const [touched, setTouched] = useState(false);
  const profile = profiles.find((p) => p.id === profileId) ?? (listing ? preferredProfile(prefs ?? undefined, listing.agent) : undefined);
  useEffect(() => {
    if (!listing || touched) return;
    const p = preferredProfile(prefs ?? undefined, listing.agent);
    setProfileId(p.id);
    setFields(fieldsOf(p));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listing?.agent, prefs]);
  const edit = (patch: Partial<ProfileFields>): void => {
    setTouched(true);
    setFields((f) => ({ ...f, ...patch }));
  };
  const pickProfile = (id: string): void => {
    const p = profiles.find((x) => x.id === id);
    if (!p) return;
    setProfileId(p.id);
    setTouched(true);
    // A hive keeps its own light model and effort; the profile is what its helpers use.
    if (hive) {
      setHelper({ model: p.model ?? '', effort: p.effort ?? '' });
      setFields((f) => ({ ...f, permissionMode: p.permissionMode ?? '' }));
      return;
    }
    setFields(fieldsOf(p));
  };
  const pickAgent = (a: AgentKind): void => {
    setAgent(a);
    const p = preferredProfile(prefs ?? undefined, a);
    setProfileId(p.id);
    setFields(fieldsOf(p));
    setTouched(false);
  };

  // The hive (spec §12.6): one per workspace. On, the form's model and effort become the hive's own (its
  // light defaults) and what the profile had moves to "Helpers use".
  const existingHive = useBizzi((s) => findHive(s.sessions, props.workspaceId) ?? null);
  const [hive, setHive] = useState(false);
  const [helper, setHelper] = useState<{ model: string; effort: string }>({ model: '', effort: '' });
  const toggleHive = async (on: boolean): Promise<void> => {
    if (on === hive) return;
    setHive(on);
    if (!on) {
      setFields((f) => ({ ...f, model: helper.model, effort: helper.effort }));
      return;
    }
    setHelper({ model: fields.model, effort: fields.effort });
    const settings = await store.getOrchestrationSettings({ machineId, workspaceId: props.workspaceId }).catch(() => null);
    setFields((f) => ({
      ...f,
      model: listing?.agent === 'claude' && settings?.hiveModel !== undefined ? settings.hiveModel : f.model,
      effort: settings?.hiveEffort ?? f.effort,
    }));
  };

  const mode: SessionMode = hive ? 'structured' : resolveMode(fields.mode, modes);
  const { models } = useAgentModels(machineId, caps && mode === 'structured' && caps.models === 'dynamic' ? listing?.agent : undefined);
  const efforts = effortsFor(models, fields.model, caps?.effort ?? undefined);
  const helperEfforts = effortsFor(models, helper.model, caps?.effort ?? undefined);
  const [title, setTitle] = useState('');

  const unsupported = listing?.support === 'unsupported';
  const create = useAction(async () => {
    if (!listing) throw new Error('No installed agent');
    const params: Parameters<typeof store.createSession>[0] = { workspaceId: props.workspaceId, agent: listing.agent, mode };
    if (title.trim()) params.title = title.trim();
    if (mode === 'structured') {
      if (fields.model.trim()) params.model = fields.model.trim();
      if (fields.permissionMode) params.permissionMode = fields.permissionMode;
      if (fields.effort && efforts.includes(fields.effort)) params.effort = fields.effort;
      if (hive) {
        params.role = 'hive';
        if (!params.title) params.title = 'Hive';
        const options: NonNullable<typeof params.hive> = {};
        if (helper.model.trim()) options.helperModel = helper.model.trim();
        if (helper.effort && helperEfforts.includes(helper.effort)) options.helperEffort = helper.effort;
        if (options.helperModel || options.helperEffort) params.hive = options;
      }
    } else {
      params.cols = 100;
      params.rows = 30;
    }
    return store.createSession(params);
  });

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const s = await create.run();
    if (s) navigate({ name: 'session', sessionId: s.id, tab: 'chat' });
  };

  if (agents === null) return <Spinner />;
  if (installed.length === 0) {
    return (
      <Card className="mb-4 p-4 text-sm text-muted">
        No agents are installed on this machine. See <a href={routeHref({ name: 'machine' })} className="text-accent-text underline">Machine</a> to install one.
      </Card>
    );
  }

  const structured = mode === 'structured';
  const canHive = modes.includes('structured');
  return (
    <Card className="mb-4 p-4">
      <form onSubmit={(e) => void submit(e)} className="grid gap-3 sm:grid-cols-2">
        {existingHive ? (
          <div className="flex items-center gap-2 text-sm text-muted sm:col-span-2">
            <Icon name="hive" size={14} className="shrink-0" />
            <span className="min-w-0 flex-1">This workspace has a hive: send it your requests and it hands them to helpers.</span>
            <Button size="sm" onClick={() => navigate({ name: 'session', sessionId: existingHive.id, tab: 'chat' })}>
              Open
            </Button>
          </div>
        ) : canHive ? (
          <Field
            label="Kind"
            className="sm:col-span-2"
            hint={hive ? 'The hive takes every request for this workspace, answers what it can and hands the rest to helpers. One per workspace.' : undefined}
          >
            <Segmented
              value={hive ? 'hive' : 'session'}
              onChange={(v) => void toggleHive(v === 'hive')}
              items={[
                { value: 'session', label: 'Session' },
                { value: 'hive', label: 'Hive' },
              ]}
            />
          </Field>
        ) : null}
        <Field label="Agent">
          <Select value={listing?.agent ?? ''} onChange={(e) => pickAgent(e.target.value as AgentKind)}>
            {installed.map((a) => (
              <option key={a.agent} value={a.agent}>
                {a.agent}
                {a.version ? ` ${a.version}` : ''}
                {a.auth !== 'ok' ? ` (${a.auth === 'expired' ? 'login expired' : 'not signed in'})` : ''}
              </option>
            ))}
          </Select>
        </Field>
        {prefs && listing && profile ? (
          <ProfileField
            agent={listing.agent}
            profiles={profiles}
            profile={profile}
            fields={
              hive
                ? { ...fields, mode: fields.mode && modes.includes(fields.mode) ? fields.mode : '', model: helper.model, effort: helper.effort }
                : { ...fields, mode: fields.mode && modes.includes(fields.mode) ? fields.mode : '' }
            }
            preferredId={preferredProfile(prefs, listing.agent).id}
            onPick={pickProfile}
            onSaved={(p) => {
              setProfileId(p.id);
              if (hive) setHelper({ model: p.model ?? '', effort: p.effort ?? '' });
              else setFields(fieldsOf(p));
            }}
          />
        ) : (
          <div className="hidden sm:block" />
        )}
        {hive ? null : (
          <Field label="Mode">
            <div className="flex h-9 gap-1 rounded-md border border-border p-0.5">
              {modes.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => edit({ mode: m })}
                  className={`flex-1 rounded px-2 text-sm capitalize ${mode === m ? 'bg-panel-2 font-medium' : 'text-muted'}`}
                >
                  {m}
                </button>
              ))}
            </div>
          </Field>
        )}
        {structured && caps && listing ? (
          <>
            {caps.models === 'dynamic' || caps.models.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted">Model</span>
                <ModelPicker
                  machineId={machineId}
                  agent={listing.agent}
                  value={fields.model}
                  onChange={(model) => edit({ model })}
                  {...(Array.isArray(caps.models) ? { fixed: caps.models } : {})}
                />
              </div>
            ) : (
              <div className="hidden sm:block" />
            )}
            {caps.permissionModes.length > 0 ? (
              <Field label="Permission mode">
                <Select value={fields.permissionMode} onChange={(e) => edit({ permissionMode: e.target.value })}>
                  <option value="">Agent default</option>
                  {caps.permissionModes.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {efforts.length ? (
              <Field label={hive ? 'Hive effort' : 'Effort'}>
                <Select value={efforts.includes(fields.effort) ? fields.effort : ''} onChange={(e) => edit({ effort: e.target.value })}>
                  <option value="">Agent default</option>
                  {efforts.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {hive ? (
              <>
                <div className="text-xs font-medium text-muted sm:col-span-2">Helpers use</div>
                {caps.models === 'dynamic' || caps.models.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-muted">Helper model</span>
                    <ModelPicker
                      machineId={machineId}
                      agent={listing.agent}
                      value={helper.model}
                      onChange={(model) => setHelper((h) => ({ ...h, model }))}
                      {...(Array.isArray(caps.models) ? { fixed: caps.models } : {})}
                    />
                  </div>
                ) : null}
                {helperEfforts.length ? (
                  <Field label="Helper effort">
                    <Select value={helperEfforts.includes(helper.effort) ? helper.effort : ''} onChange={(e) => setHelper((h) => ({ ...h, effort: e.target.value }))}>
                      <option value="">Agent default</option>
                      {helperEfforts.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </Select>
                  </Field>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}
        <Field label="Title (optional)" className="sm:col-span-2">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={hive ? 'Hive' : structured ? 'What is this session about?' : 'Terminal'} />
        </Field>
        {unsupported && mode === 'structured' ? (
          <div className="text-xs text-err sm:col-span-2">
            {listing?.supportReason ?? 'This version is not supported.'} Structured sessions won't start; use terminal mode or fix it on the machine page.
          </div>
        ) : null}
        {listing && listing.auth !== 'ok' ? (
          <div className="text-xs text-warn sm:col-span-2">
            <Badge tone="warn">{listing.auth}</Badge> {listing.agent} may ask you to log in before it can work.
          </div>
        ) : null}
        <div className="flex items-center justify-end gap-2 sm:col-span-2">
          <Button variant="ghost" onClick={props.onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={create.busy}>
            {hive ? 'Start hive' : 'Start session'}
          </Button>
        </div>
        <div className="sm:col-span-2">
          <ErrorText error={create.error} />
        </div>
      </form>
    </Card>
  );
}

/**
 * Profile picker with its actions: save the form into the selected profile, save it as a new one,
 * preselect it for this agent (star), delete it (not Default).
 */
function ProfileField(props: {
  agent: AgentKind;
  profiles: readonly AgentProfile[];
  profile: AgentProfile;
  fields: ProfileFields;
  preferredId: string;
  onPick: (id: string) => void;
  onSaved: (p: AgentProfile) => void;
}): ReactNode {
  const store = useStore();
  const { agent, profiles, profile, fields } = props;
  const [naming, setNaming] = useState<string | null>(null);
  const isDefault = profile.id === defaultProfileId(agent);
  const dirty = !sameFields(fieldsOf(profile), fields);
  const preferred = props.preferredId === profile.id;

  const save = useAction(async (list: AgentProfile[], preferredChange?: string | null) => store.saveAgentProfiles(agent, list, preferredChange));
  /** Stored profiles of this agent; Default is stored only once it differs from blank. */
  const stored = (): AgentProfile[] => profiles.filter((p) => p.id !== defaultProfileId(agent) || p.model || p.mode || p.permissionMode || p.effort);

  const update = async (): Promise<void> => {
    const next = withFields(profile, fields);
    const list = stored().some((p) => p.id === next.id) ? stored().map((p) => (p.id === next.id ? next : p)) : [next, ...stored()];
    if (await save.run(list)) props.onSaved(next);
  };
  const saveAs = async (name: string): Promise<void> => {
    const next = withFields({ id: `pr_${ulid()}`, agent, name: name.trim() }, fields);
    if (await save.run([...stored(), next])) {
      setNaming(null);
      props.onSaved(next);
    }
  };
  const remove = async (): Promise<void> => {
    if (isDefault) return;
    if (await save.run(stored().filter((p) => p.id !== profile.id), preferred ? null : undefined)) props.onPick(defaultProfileId(agent));
  };

  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-muted">Profile</span>
      {naming !== null ? (
        <div className="flex items-center gap-1">
          <Input
            value={naming}
            onChange={(e) => setNaming(e.target.value)}
            placeholder="Profile name"
            autoFocus
            maxLength={80}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (naming.trim()) void saveAs(naming);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setNaming(null);
              }
            }}
          />
          <Button size="md" variant="primary" disabled={!naming.trim()} busy={save.busy} onClick={() => void saveAs(naming)}>
            Save
          </Button>
          <IconButton icon="x" label="Cancel" className="h-9 w-9" onClick={() => setNaming(null)} />
        </div>
      ) : (
        <div className="flex items-center gap-1">
          <Select value={profile.id} onChange={(e) => props.onPick(e.target.value)}>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.id === props.preferredId ? ' ★' : ''}
              </option>
            ))}
          </Select>
          <IconButton
            icon="sparkle"
            label={preferred ? 'Preselected for new sessions' : 'Preselect this profile for new sessions'}
            className={cx('h-9 w-9', preferred && 'text-accent-text')}
            disabled={preferred || save.busy}
            onClick={() => void save.run(stored(), isDefault ? null : profile.id)}
          />
          <IconButton icon="plus" label="Save these settings as a new profile" className="h-9 w-9" disabled={save.busy} onClick={() => setNaming('')} />
          {!isDefault ? <IconButton icon="trash" label={`Delete profile ${profile.name}`} className="h-9 w-9" disabled={save.busy} onClick={() => void remove()} /> : null}
        </div>
      )}
      {dirty && naming === null ? (
        <div className="flex items-center gap-2 text-xs text-muted">
          <span>Changed from {profile.name}.</span>
          <button type="button" className="text-accent-text underline disabled:opacity-50" disabled={save.busy} onClick={() => void update()}>
            Update profile
          </button>
        </div>
      ) : null}
      <ErrorText error={save.error} />
    </div>
  );
}
