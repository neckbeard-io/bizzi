import type { AgentCapabilities } from './capabilities.ts';
import type { NodeCaller } from './hub.ts';
import type {
  AccountUsage,
  AgentKind,
  AgentProbe,
  ContainerLifecycle,
  ContainerMount,
  ContainerStatus,
  ContextBaseline,
  ContextUsage,
  SessionInjection,
  ApprovalDecision,
  DeviceInfo,
  DeviceKind,
  ForkSessionSpec,
  ForkSource,
  ForkTarget,
  ForkTransfer,
  HelperModels,
  HelperParent,
  HelperReadResult,
  HelperSendResult,
  HelperStartRequest,
  HelperStartResult,
  HelperWaitResult,
  HelperWaitUntil,
  HelperWorkspaceRequest,
  HelperWorkspaceResult,
  HistorySearchResult,
  InputBlock,
  InstallAction,
  McpServerAction,
  InstallPlan,
  KnowledgeChange,
  KnowledgeInboxCard,
  KnowledgeItemInfo,
  KnowledgePromotePreview,
  KnowledgeRecord,
  KnowledgeScope,
  KnowledgeScopeLevel,
  KeepAwakeSettings,
  MachinePermissionId,
  MachinePermissions,
  KnowledgeSettings,
  LabelColor,
  LoginMode,
  MachineInfo,
  MachineRole,
  NodeHubLink,
  ModelOption,
  NativeSession,
  OrchestrationSettings,
  PipelineInfo,
  PipelineSpec,
  QuestionAnswers,
  RestartPolicy,
  RouteDecision,
  RouteDecisionInput,
  RouteSuggestion,
  RoutingRule,
  SecretInfo,
  SessionBrief,
  SessionBudget,
  SessionPurpose,
  SessionRole,
  HiveOptions,
  SessionInfo,
  SessionMode,
  ThemeFile,
  UpdatePolicy,
  UserPrefs,
  WebPushSubscription,
  VoiceStatus,
  WidgetValue,
  WorkspaceInfo,
} from './model.ts';
import type { FleetBuildInfo, FleetSigningKey, MachineUpdatePrefs, MachineUpdateState, RolloutInfo, UpdateManifest, UpdateTrack } from './fleet.ts';

type Empty = Record<string, never>;

export interface FsEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size?: number;
}

/**
 * A directory offered by the workspace picker (`fs.browse` / `fs.complete` / `fs.suggest`). Only
 * directories and symlinks that resolve to directories are ever listed.
 */
export interface BrowseEntry {
  name: string;
  /** Absolute path on the machine (not symlink-resolved). */
  path: string;
  kind: 'dir' | 'symlink';
  /** Has a `.git` entry (a repository root or a worktree). */
  git?: boolean;
  /** Already registered as this bizzi workspace (compared by real path). */
  workspaceId?: string;
  /** Name starts with '.'. */
  hidden?: boolean;
  /** `fs.suggest` only: why it was offered. */
  suggest?: 'home' | 'root' | 'recent' | 'repo';
}

export interface GitFileStatus {
  path: string;
  /** Porcelain v1 XY code, e.g. " M", "??", "A ". */
  status: string;
}

export interface AgentListing extends AgentProbe {
  capabilities?: AgentCapabilities;
}

/**
 * Routing to a machine (hub). Methods that name a session or workspace are routed by that id.
 * Methods without one take an optional `machineId`: required when talking to a hub, ignored by a
 * node when it matches its own machine (a different id → `not_found`).
 */
export interface MachineTarget {
  machineId?: string;
}

/** Client → server methods. Every method is a request with exactly one response. */
export interface Methods {
  hello: {
    params: { protocol: string; client: { name: string; version: string }; token?: string };
    /** `machine` is the node's machine (role 'node') or the hub's own host (role 'hub'). */
    result: { protocol: string; serverVersion: string; machine: MachineInfo; role?: MachineRole };
  };
  /** Replays events with seq > since (default 0), then streams live ones. */
  subscribe: { params: { ch: string; since?: number }; result: { ch: string; lastSeq: number } };
  unsubscribe: { params: { ch: string }; result: Empty };

  'machines.list': { params: Empty; result: { machines: MachineInfo[] } };
  /**
   * Set a machine's user-owned fields (knowledge.md §9.1–9.2, spec §11.1): `tags` replaces the list,
   * `description` replaces the text (`''` clears it), `color` sets the identity color (`''` clears it),
   * `keepAwake` changes the given keep-awake fields (spec §8.1). Emits `machine.updated`.
   */
  'machine.set': {
    params: MachineTarget & {
      tags?: string[];
      description?: string;
      color?: LabelColor | '';
      keepAwake?: Partial<KeepAwakeSettings>;
      /** Update track and mode (fleet-updates.md §5); changes only the given fields. */
      update?: Partial<MachineUpdatePrefs>;
    };
    result: { machine: MachineInfo };
  };
  /** The macOS privacy permissions agents on this machine have, and which are missing (spec §8.2). */
  'machine.permissions': { params: MachineTarget; result: { permissions: MachinePermissions } };
  /**
   * Get a permission: `ask` shows the macOS prompt where there is one (and waits for the answer, up to
   * a few minutes) and opens System Settings where there isn't; `settings` opens its System Settings
   * pane on the machine's screen (and shows the app in Finder to drag in, where the pane needs that).
   */
  'machine.permission.request': {
    params: MachineTarget & { id: MachinePermissionId; action?: 'ask' | 'settings' };
    result: { permissions: MachinePermissions };
  };
  'agents.list': { params: MachineTarget & { refresh?: boolean }; result: { agents: AgentListing[] } };
  /**
   * The models an agent offers on this machine (from the agent itself where it can say; its
   * capability's fixed list otherwise). Cached per agent version; `refresh` asks again. An empty list
   * means the agent can't list them: clients fall back to a free-text model field.
   */
  'agents.models': { params: MachineTarget & { agent: AgentKind; refresh?: boolean }; result: { models: ModelOption[] } };

  'workspaces.list': { params: MachineTarget; result: { workspaces: WorkspaceInfo[] } };
  /** Adopt an existing directory, or create it when `create` is true. */
  'workspace.create': {
    /** `hidden`: register it for bizzi's own use (`WorkspaceInfo.hidden`); a known path keeps its state. */
    params: MachineTarget & { path: string; name?: string; create?: boolean; hidden?: boolean };
    result: { workspace: WorkspaceInfo };
  };
  /** Removes the workspace from bizzi's registry only; files are untouched. */
  'workspace.remove': { params: { workspaceId: string }; result: Empty };

  /**
   * `git worktree add` + a new workspace (kind 'worktree') grouped under the repo workspace.
   * Creates `branch` from `base` (default HEAD) unless it already exists.
   */
  'worktree.create': {
    params: { workspaceId: string; branch: string; base?: string; path?: string; name?: string };
    result: { workspace: WorkspaceInfo };
  };
  /** Removes the worktree and its workspace. Never deletes the branch; refuses on uncommitted changes unless `force`. */
  'worktree.remove': { params: { workspaceId: string; force?: boolean }; result: Empty };

  /**
   * The agent's own conversations in the workspace's directory that `session.create` can resume
   * (`resumeRef`), newest first, including ones started outside bizzi. `agent`: only that agent's.
   */
  'sessions.native': {
    params: { workspaceId: string; agent?: AgentKind; limit?: number };
    result: { sessions: NativeSession[] };
  };
  /** `spawnedBy`: only that parent's helpers. */
  'sessions.list': {
    params: MachineTarget & { workspaceId?: string; spawnedBy?: string };
    result: { sessions: SessionInfo[] };
  };
  'session.get': { params: { sessionId: string }; result: { session: SessionInfo; capabilities: AgentCapabilities } };
  /**
   * What fills the session's context right now: `usage` asks the running agent for its breakdown with
   * details (Claude; absent when the agent isn't running or can't say), and `injection` is what bizzi
   * added when the agent last started (absent before it started since the node did).
   */
  'session.context': { params: { sessionId: string }; result: { usage?: ContextUsage; injection?: SessionInjection } };
  /**
   * Act on one MCP server of the session's running agent (capability `mcpControl` lists the actions).
   * Resolves once the agent has done it; the new state arrives as `session.info.mcpServers`.
   * `agent_unavailable` when the agent isn't running (it connects every server when it next starts).
   */
  'session.mcp': { params: { sessionId: string; server: string; action: McpServerAction }; result: Empty };
  'session.create': {
    params: {
      workspaceId: string;
      agent: AgentKind;
      mode?: SessionMode;
      model?: string;
      permissionMode?: string;
      effort?: string;
      title?: string;
      /** Resume an existing agent-native session (Claude session id, Codex thread id, …). */
      resumeRef?: string;
      /** Terminal mode: initial size. */
      cols?: number;
      rows?: number;
      /** Terminal mode only: run this command (argv) instead of the agent's TUI. */
      command?: string[];
      budget?: SessionBudget;
      /** Fan-out group id (spec §12), stored on the session; at most 128 characters. */
      group?: string;
      /** Stored on the session (`SessionInfo.purpose`). */
      purpose?: SessionPurpose;
      /**
       * 'hive': start the workspace's hive (spec §12.6). `conflict` with `data.hiveId` when the workspace
       * already has one that isn't ended; `bad_request` for a terminal session or a helper.
       */
      role?: SessionRole;
      /** Hives only: what its helpers get when its `session_start` names no model or effort. */
      hive?: HiveOptions;
      /**
       * The first message the caller sends right after creating the session. `session.create` doesn't
       * send it; bizzi uses it to pick what it injects when the agent starts (the memory digest).
       */
      promptHint?: string;
    };
    result: { session: SessionInfo };
  };
  /** New session continuing from the source session's conversation (agent-native fork when supported). */
  'session.fork': { params: { sessionId: string; title?: string }; result: { session: SessionInfo } };
  /** Stop the session if needed and remove it and its events. */
  'session.delete': { params: { sessionId: string }; result: Empty };
  /**
   * Full-text search over past sessions on this node: the user's prompts and the agents' top-level replies
   * (bizzi-memory `history_search`). Words are ANDed; "quoted phrases", `word*` prefixes and `OR` work.
   * `workspaceId` includes a repo's worktrees; `projectId` every workspace of the project. Best match first.
   * `limit` default 10, max 50.
   */
  'history.search': {
    params: MachineTarget & {
      query: string;
      workspaceId?: string;
      projectId?: string;
      sessionId?: string;
      role?: 'user' | 'assistant';
      limit?: number;
      offset?: number;
    };
    result: HistorySearchResult;
  };
  /** A compact brief of one session for picking up its work (bizzi-memory `handoff_brief`). */
  'history.brief': { params: { sessionId: string }; result: { brief: SessionBrief } };
  'session.send': { params: { sessionId: string; input: InputBlock[] }; result: { turnId: string } };
  'session.steer': { params: { sessionId: string; input: InputBlock[] }; result: Empty };
  'session.interrupt': { params: { sessionId: string }; result: Empty };
  /** Record that the user has seen the session through `seq` (spec §4 `seen_through`). Never moves backwards. */
  'session.markSeen': { params: { sessionId: string; seq: number }; result: { seenThrough: number } };
  /**
   * Clear what the last reply needs (`SessionInfo.asks`, `.needs`): the user won't act on it. A no-op without
   * one. `undo` brings back what was cleared last, until the next turn starts or the node restarts.
   */
  'session.dismissAsks': { params: { sessionId: string; undo?: boolean }; result: Empty };
  /**
   * Put off whatever the session waits on (`SessionInfo.setAside`), or bring it back. Also for approvals,
   * questions, logins and budget stops; the agent stays stopped on those. `on` without anything waiting: no-op.
   */
  'session.setAside': { params: { sessionId: string; on: boolean }; result: Empty };
  /** Restart the agent process on the installed version at the next safe point and resume (updates.md §5). */
  'session.restart': { params: { sessionId: string }; result: Empty };
  /**
   * End the session. Its `child` helpers stop with it, unless `helpers: 'detach'`: then its live `child`
   * helpers become `detached` first and carry on (spec §12.6, closing a hive).
   */
  'session.stop': { params: { sessionId: string; helpers?: 'stop' | 'detach' }; result: Empty };
  /**
   * Reopen an ended session: it is `idle` again, keeps its history, and the next message starts the
   * agent, resuming the conversation when the agent can. Helpers stopped with it stay ended. A no-op
   * on a session that isn't ended.
   */
  'session.reopen': { params: { sessionId: string }; result: { session: SessionInfo } };
  /**
   * Start a fresh conversation in the same session (`/clear`): the agent process is stopped and the
   * next one starts without resuming, so the agent forgets everything so far. The timeline, budget
   * and settings stay. Emits `context.cleared`. `conflict` while a turn runs; `unsupported` for
   * terminal sessions (type the agent's own command there).
   */
  'session.clear': { params: { sessionId: string }; result: Empty };
  /**
   * A helper's permission mode can't be loosened beyond its parent's (`conflict`). `budget` replaces
   * the session's budget (`{}` clears it); a session held for budget accepts sends again once within it.
   */
  /**
   * Change a session's settings. `title` renames it (also on an ended session; '' clears it); a title set
   * here is kept over titles the agent reports later.
   */
  'session.set': {
    params: { sessionId: string; model?: string; permissionMode?: string; effort?: string; budget?: SessionBudget; title?: string };
    result: { session: SessionInfo };
  };
  'approval.respond': { params: { sessionId: string; approvalId: string } & ApprovalDecision; result: Empty };
  /** Answer a `question.asked`; `cancel` declines it. */
  'question.respond': {
    params: { sessionId: string; questionId: string; answers?: QuestionAnswers; cancel?: boolean };
    result: Empty;
  };

  /** Terminal-mode sessions only. */
  'term.input': { params: { sessionId: string; dataBase64: string }; result: Empty };
  'term.resize': { params: { sessionId: string; cols: number; rows: number }; result: Empty };
  /** Recent terminal output (scrollback) as of `seq`; subscribe with `since: seq` to continue live. */
  'term.snapshot': { params: { sessionId: string }; result: { dataBase64: string; seq: number } };

  'fs.list': { params: { workspaceId: string; path?: string }; result: { entries: FsEntry[] } };
  'fs.read': {
    params: { workspaceId: string; path: string; maxBytes?: number };
    result: { content: string; encoding: 'utf8' | 'base64'; truncated: boolean };
  };
  /**
   * Workspace picker (spec §5.2, §10): list the directories in `path` on the machine (default: the node
   * user's home; `~` and `~/…` are expanded). Unlike fs.list this is not confined to a workspace: it runs
   * as the node's OS user, the same trust as a terminal session. Directories and symlinks to directories
   * only; file contents are never read. `truncated` when the listing hit the node's entry cap.
   */
  'fs.browse': {
    params: MachineTarget & { path?: string; showHidden?: boolean };
    result: { path: string; parent?: string; home: string; entries: BrowseEntry[]; truncated: boolean };
  };
  /**
   * Shell-like directory completion of a partially typed absolute path (`~/re` → `repo`). `base` is the
   * typed directory part (`~/`), so a completion's full text is `base + name + '/'`. Matches that keep
   * the typed case come first; matching ignores case on case-insensitive filesystems (macOS, Windows).
   * Hidden directories only when `showHidden` or the typed name starts with '.'. `limit` default 50.
   */
  'fs.complete': {
    params: MachineTarget & { prefix: string; limit?: number; showHidden?: boolean };
    result: { completions: BrowseEntry[]; base: string };
  };
  /**
   * Starting points for the picker: home, common source roots that exist (~/src, ~/repo, ~/code, …),
   * parents of existing workspaces, and git repositories one level under those that aren't workspaces yet.
   */
  'fs.suggest': { params: MachineTarget; result: { entries: BrowseEntry[] } };
  'git.status': {
    params: { workspaceId: string };
    result: { isRepo: boolean; branch?: string; ahead?: number; behind?: number; files: GitFileStatus[] };
  };
  'git.diff': { params: { workspaceId: string; path?: string; staged?: boolean }; result: { diff: string } };

  // ---- provisioning (docs/spec.md §7)
  /** Preview the steps for installing / updating / uninstalling an agent. */
  'agent.plan': {
    /** `remedy`: an `AgentRemedy.id` from the listing; plans that remedy's steps (spec §7). */
    params: MachineTarget & { agent: AgentKind; action: InstallAction; method?: string; version?: string; remedy?: string };
    result: { plan: InstallPlan };
  };
  /** Run a plan; progress streams as `install.progress` (global channel) with this jobId. */
  'agent.install': {
    params: MachineTarget & { agent: AgentKind; action: InstallAction; method?: string; version?: string; remedy?: string; dryRun?: boolean };
    result: { jobId: string; plan: InstallPlan };
  };
  /** Start a login flow as a terminal-mode session; it emits `login.prompt` / `login.completed`. */
  'agent.login': {
    params: MachineTarget & { agent: AgentKind; mode?: LoginMode; workspaceId?: string };
    result: { session: SessionInfo };
  };
  /** Store a secret (e.g. an API key) on the machine; injected into that agent's environment. */
  'agent.setSecret': { params: MachineTarget & { agent: AgentKind; name: string; value: string }; result: Empty };
  'agent.deleteSecret': { params: MachineTarget & { agent: AgentKind; name: string }; result: Empty };
  'agent.secrets': { params: MachineTarget & { agent?: AgentKind }; result: { secrets: SecretInfo[] } };
  /**
   * Switch an adopted install to the recipe's preferred method (spec §7): install with the preferred
   * method, check PATH order, re-probe login, remove the old install once no session uses it.
   */
  'agent.migrate': {
    params: MachineTarget & { agent: AgentKind; toMethod?: string; dryRun?: boolean };
    result: { jobId: string; plan: InstallPlan };
  };
  'agent.policy.set': {
    params: MachineTarget & { agent: AgentKind; update?: UpdatePolicy; restart?: RestartPolicy };
    result: { agent: AgentListing };
  };

  // ---- usage and widgets (docs/usage.md)
  /** Per-login usage; on a hub, merged across machines per account. */
  'usage.list': { params: Empty; result: { accounts: AccountUsage[] } };
  /** On a hub without machineId: every online machine's widgets. */
  'widgets.list': { params: MachineTarget; result: { widgets: WidgetValue[] } };
  'widget.refresh': { params: MachineTarget & { widgetId: string }; result: { widget: WidgetValue } };
  // ---- voice input (spec §11.6)
  'voice.status': { params: MachineTarget; result: { voice: VoiceStatus } };
  /** Start downloading the speech model; returns at once, `voice.status` has the progress. */
  'voice.install': { params: MachineTarget; result: { voice: VoiceStatus } };
  /** Stop a download, or delete the model. */
  'voice.uninstall': { params: MachineTarget; result: { voice: VoiceStatus } };
  /**
   * Turn a recording into text: 16-bit little-endian mono PCM at 16 kHz, 5 minutes at most. `workspaceId`
   * brings in that workspace's names (files, packages, scripts), so they come out as they're written.
   */
  'voice.transcribe': { params: MachineTarget & { pcmBase64: string; workspaceId?: string }; result: { text: string } };
  /**
   * Learned starting context per agent, model and workspace (usage.md §2). `workspaceId` narrows to one
   * workspace; on a hub without machineId or workspaceId: every online machine's baselines.
   */
  'baselines.list': { params: MachineTarget & { workspaceId?: string }; result: { baselines: ContextBaseline[] } };

  // ---- orchestration (spec §12)
  'orchestration.settings.get': {
    params: MachineTarget & { workspaceId?: string };
    result: { settings: OrchestrationSettings };
  };
  'orchestration.settings.set': {
    params: MachineTarget & { workspaceId?: string; settings: Partial<OrchestrationSettings> };
    result: { settings: OrchestrationSettings };
  };

  // ---- knowledge (docs/knowledge.md)
  'knowledge.list': {
    params: MachineTarget & {
      type?: 'rule' | 'memory';
      status?: KnowledgeItemInfo['status'];
      scopeLevel?: KnowledgeScopeLevel;
      workspaceId?: string;
      projectId?: string;
      query?: string;
      limit?: number;
    };
    result: { items: KnowledgeItemInfo[] };
  };
  'knowledge.add': {
    params: MachineTarget & {
      type: 'rule' | 'memory';
      title: string;
      body: string;
      scope: KnowledgeScope;
      kind?: string;
      appliesTo?: AgentKind[];
      tags?: string[];
    };
    result: { item: KnowledgeItemInfo };
  };
  'knowledge.update': {
    params: MachineTarget & {
      id: string;
      title?: string;
      body?: string;
      scope?: KnowledgeScope;
      appliesTo?: AgentKind[];
      tags?: string[];
    };
    result: { item: KnowledgeItemInfo };
  };
  'knowledge.forget': { params: MachineTarget & { id: string }; result: Empty };
  'knowledge.inbox': { params: MachineTarget; result: { cards: KnowledgeInboxCard[] } };
  /** Agents' live changes, newest first: every one not seen yet, and the seen ones of the last 30 days. `knowledge.reject` undoes either. */
  'knowledge.changes': { params: MachineTarget; result: { changes: KnowledgeChange[] } };
  'knowledge.accept': { params: MachineTarget & { ids: string[]; scope?: KnowledgeScope }; result: Empty };
  'knowledge.reject': { params: MachineTarget & { ids: string[] }; result: Empty };
  'knowledge.settings.get': { params: MachineTarget; result: { settings: KnowledgeSettings } };
  'knowledge.settings.set': {
    params: MachineTarget & { settings: Partial<KnowledgeSettings> };
    result: { settings: KnowledgeSettings };
  };
  /**
   * Replication (knowledge.md §9.4), called by the hub over the node link. `pull` returns the items
   * changed after `since` (exclusive, by HLC), oldest first, tombstones included. `storeId` names the
   * node's knowledge database; a new one means it was replaced and the hub syncs everything again.
   */
  'knowledge.sync.pull': {
    params: MachineTarget & { since?: string; limit?: number };
    result: { items: KnowledgeRecord[]; more: boolean; storeId: string };
  };
  /** Merge items from other machines: last writer by HLC wins. `applied` counts the ones that were newer. */
  'knowledge.sync.push': { params: MachineTarget & { items: KnowledgeRecord[] }; result: { applied: number } };

  // ---- knowledge: Add to AGENTS.md (knowledge.md §8)
  /**
   * What "Add to AGENTS.md…" would append to the workspace's root AGENTS.md: the picked items under a
   * `## heading` section, as a unified diff. Reads only. Items already tagged `promoted`, inactive or
   * outside the workspace's scope are listed in `skipped`.
   */
  'knowledge.promote.preview': {
    params: MachineTarget & { workspaceId: string; ids: string[]; heading?: string };
    result: { preview: KnowledgePromotePreview };
  };
  /**
   * Append the picked items to the workspace's AGENTS.md (creating it if missing) and tag them
   * `promoted`. With the preview's `baseHash`, fails with `conflict` if the file changed since. Never commits.
   */
  'knowledge.promote': {
    params: MachineTarget & { workspaceId: string; ids: string[]; heading?: string; baseHash?: string };
    result: { path: string; created: boolean; promoted: string[] };
  };

  // ---- routing (spec §11.2)
  /**
   * Where should this prompt run? On a hub: across every online machine. On a node: its own workspaces.
   * Explicit `@machine`, `#workspace` and `/agent` tokens win; otherwise the configured logprob classifier
   * scores the targets. Read-only: nothing is started.
   */
  'route.suggest': { params: { text: string }; result: { suggestion: RouteSuggestion } };
  /**
   * One option-logit readout through this machine's classifier (`MachineInfo.routing`). A hub without a
   * classifier of its own borrows a machine's this way: the model only has to be reachable from that
   * machine, not run on it. `probabilities` has one entry per option, normalized over the letters.
   */
  'route.score': {
    params: MachineTarget & { text: string; options: string[] };
    result: { probabilities: number[]; letterMass: number; ms: number; model: string };
  };
  // ---- one-pane mode (spec §11.2 steps 2–3, override recording). Stored where `route.suggest` answers:
  // on the hub across machines, on a node in local mode. Never relayed.
  /** Record a routed prompt (the labeled eval set). Returns it with its id and time. */
  'route.record': { params: { decision: RouteDecisionInput }; result: { decision: RouteDecision } };
  /** Recorded decisions, newest first; `overridden` filters; `before` (an id) pages. `total` counts the filter's matches. */
  'route.decisions': {
    params: { limit?: number; before?: string; overridden?: boolean };
    result: { decisions: RouteDecision[]; total: number };
  };
  /** Routing rules (knowledge.md §9.3), tried in order; the first that matches applies. `set` replaces the list. */
  'route.rules.get': { params: Empty; result: { rules: RoutingRule[] } };
  'route.rules.set': { params: { rules: RoutingRule[] }; result: { rules: RoutingRule[] } };

  // ---- pipelines (docs/pipelines.md, spec §12.4); one machine: every stage runs on the workspace's node
  /** Newest first; `workspaceId` narrows to pipelines started there. */
  'pipelines.list': { params: MachineTarget & { workspaceId?: string }; result: { pipelines: PipelineInfo[] } };
  /** Validate the definition and start stage 1 (or wait at its gate). `title` defaults to the task's first line. */
  'pipeline.start': { params: { workspaceId: string; spec: PipelineSpec; task: string; title?: string }; result: { pipeline: PipelineInfo } };
  'pipeline.get': { params: MachineTarget & { pipelineId: string }; result: { pipeline: PipelineInfo } };
  /** Answer the pending gate: approve starts the stage (`message` becomes `{{gate.message}}`), reject cancels the run. */
  'pipeline.gate': {
    params: MachineTarget & { pipelineId: string; decision: 'approve' | 'reject'; message?: string };
    result: { pipeline: PipelineInfo };
  };
  /** Stop the running stage's session and end the run as canceled. */
  'pipeline.cancel': { params: MachineTarget & { pipelineId: string }; result: { pipeline: PipelineInfo } };
  /** Forget a run that isn't running or waiting; its sessions and worktree are kept. */
  'pipeline.delete': { params: MachineTarget & { pipelineId: string }; result: Empty };

  // ---- container workspaces (topology.md §7)
  /**
   * A workspace of kind 'container' around a directory on the machine (adopted, or created with
   * `create`). Nothing starts yet: the container is created and started by the first session. The image
   * is `image`, else the repo's devcontainer.json, else bizzi's workspace image. `notes` lists
   * devcontainer.json settings that were ignored.
   */
  'container.create': {
    params: MachineTarget & {
      path: string;
      name?: string;
      create?: boolean;
      image?: string;
      /** `bridge` (default), `none`, or a Docker network name. */
      network?: string;
      mounts?: ContainerMount[];
      /** Replaces the default list of forwarded credential variables. */
      passEnv?: string[];
      user?: string;
      lifecycle?: ContainerLifecycle;
      idleMinutes?: number;
    };
    result: { workspace: WorkspaceInfo; notes?: string[] };
  };
  'container.status': { params: { workspaceId: string }; result: { container: ContainerStatus } };
  /** Stop the container now. Refuses while sessions are live unless `force` (which ends their agents). */
  'container.stop': { params: { workspaceId: string; force?: boolean }; result: { container: ContainerStatus } };

  // ---- cross-machine work (spec §12.4, topology.md §6; node → hub requests, hub.ts)
  /**
   * Fork a session onto another machine: push the workspace state (git branch plus uncommitted changes,
   * or a shadow-git snapshot of a plain directory) to `toMachineId` and start a new session there seeded
   * with a brief from this session's timeline. Served by the session's node; needs its hub link. Without
   * a target, a git workspace lands in the target's workspace linked to this one (same project or
   * `origin`) as a worktree on `branch` (default `fork/<source branch>-<id>`).
   */
  'session.forkTo': {
    params: ForkTarget & {
      sessionId: string;
      toMachineId: string;
      /** Default: the source session's agent. */
      agent?: AgentKind;
      title?: string;
      /** Appended to the brief as the next instruction. */
      prompt?: string;
      branch?: string;
    };
    result: { session: SessionInfo; workspace: WorkspaceInfo; transfer: ForkTransfer };
  };
  /**
   * Node-to-node, through the hub (`caller` stamped by the hub): start a helper whose parent runs on the
   * caller's machine. Same guardrails as a local helper, applied with this machine's settings.
   */
  'helper.start': {
    params: MachineTarget & { caller?: NodeCaller; parent: HelperParent; request: HelperStartRequest };
    result: HelperStartResult;
  };
  /**
   * Node-to-node, through the hub: a session on the caller's machine registers a folder here as a
   * workspace (the `workspace_add` tool), e.g. to start a helper in it. Same guardrails as locally.
   */
  'helper.workspace': {
    params: MachineTarget & { caller?: NodeCaller; parent: HelperParent; request: HelperWorkspaceRequest };
    result: HelperWorkspaceResult;
  };
  /** Node-to-node, through the hub: the models and effort levels an agent takes here (the `agent_models` tool). */
  'helper.models': {
    params: MachineTarget & { caller?: NodeCaller; agent: AgentKind };
    result: HelperModels;
  };
  /** The other helper tools for a cross-machine helper; only its parent (`parentId` on `caller`) may use them. */
  'helper.send': {
    params: MachineTarget & { caller?: NodeCaller; sessionId: string; parentId: string; input: InputBlock[] };
    result: HelperSendResult;
  };
  'helper.interrupt': { params: MachineTarget & { caller?: NodeCaller; sessionId: string; parentId: string }; result: Empty };
  'helper.stop': { params: MachineTarget & { caller?: NodeCaller; sessionId: string; parentId: string }; result: Empty };
  'helper.wait': {
    params: MachineTarget & { caller?: NodeCaller; sessionId: string; parentId: string; until?: HelperWaitUntil; timeoutMs?: number };
    result: HelperWaitResult;
  };
  'helper.read': {
    params: MachineTarget & {
      caller?: NodeCaller;
      sessionId: string;
      parentId: string;
      since?: number;
      maxTokens?: number;
      detail?: 'summary' | 'full' | 'diff';
      path?: string;
    };
    result: HelperReadResult;
  };
  /**
   * Fork step 1 on the target: resolve where the fork lands and what the source may leave out of the
   * bundle (`heads`: commits the target repository already has).
   */
  'fork.prepare': {
    params: MachineTarget & ForkTarget & { caller?: NodeCaller; source: ForkSource; agent: AgentKind };
    result: { workspaceId?: string; path?: string; heads: string[] };
  };
  /** Fork step 2 on the target: apply the bundle, create the workspace or worktree, start the session with `brief`. */
  'fork.receive': {
    params: MachineTarget &
      ForkTarget & {
        caller?: NodeCaller;
        source: ForkSource;
        transfer: ForkTransfer;
        /** The git bundle (base64), absent when the target already has `transfer.commit`. */
        bundleBase64?: string;
        /** The ref inside the bundle that points at `transfer.commit`. */
        bundleRef?: string;
        session: ForkSessionSpec;
        brief: string;
      };
    result: { session: SessionInfo; workspace: WorkspaceInfo };
  };

  // ---- identity color and icon (spec §11.1 "Identity color")
  /**
   * Set a workspace's user-owned fields: `name` renames it (bizzi's registry only, the directory is
   * untouched), `color` and `icon` set its identity (`''` clears either). Emits `workspace.updated`.
   */
  'workspace.set': {
    params: { workspaceId: string; name?: string; color?: LabelColor | ''; icon?: string };
    result: { workspace: WorkspaceInfo };
  };

  // ---- this machine's own hub link: local connections only, never relayed (NODE_LOCAL_METHODS in hub.ts)
  /** The hub this machine is paired with (null: none) and whether it is connected. */
  'hub.status': { params: Empty; result: { link: NodeHubLink | null } };
  /**
   * Pair this machine with a hub using a one-time machine code, save the credential and connect. Already
   * paired with that hub: answers its link. Paired with another hub: `conflict`.
   */
  'hub.join': { params: { hubUrl: string; code: string }; result: { link: NodeHubLink } };

  // ---- hub only (see hub.ts for the HTTP pairing/auth API)
  /** Create a one-time pairing code for a new device or node. */
  'pairing.create': {
    params: { kind: DeviceKind; name?: string };
    result: { code: string; expiresAt: string; pairUrl: string };
  };
  'devices.list': { params: Empty; result: { devices: DeviceInfo[] } };
  'device.revoke': { params: { deviceId: string }; result: Empty };
  /** Custom themes (theming.md §5). Hub-stored so every device sees them; a node stores them locally. */
  'themes.list': { params: Empty; result: { themes: ThemeFile[] } };
  'theme.save': { params: { id?: string; name: string; data: unknown }; result: { theme: ThemeFile } };
  'theme.delete': { params: { id: string }; result: Empty };
  /** User-wide preferences (theme choice, density); hub-local like themes.*. `prefs.set` merges and emits `prefs.updated`. */
  'prefs.get': { params: Empty; result: { prefs: UserPrefs } };
  'prefs.set': { params: { prefs: Partial<UserPrefs> }; result: { prefs: UserPrefs } };

  // ---- fleet updates (docs/fleet-updates.md, types in fleet.ts). Hub only; blobs go over HTTP (fleet.ts).
  /** The builds the hub holds, each track's target, and recent rollouts. */
  'updates.list': {
    params: Empty;
    /**
     * `targets`: track → version. `previous`: track → the target before it (what `updates.rollback` goes back to).
     * `publishers`: machine ids whose node credential may publish fast builds (`updates.publishers.set`).
     * `hubKey`: the key the hub signs mirrored CI builds with.
     */
    result: {
      builds: FleetBuildInfo[];
      targets: Record<string, string>;
      rollouts: RolloutInfo[];
      previous?: Record<string, string>;
      publishers?: string[];
      hubKey?: FleetSigningKey;
    };
  };
  /**
   * Owner devices only: the machines whose node credential may publish fast builds (`npm run fleet:publish`
   * there). Such a credential may use exactly `machines.list`, `updates.publish`, `updates.rollout` (track
   * `dev-fast`) and `PUT /api/updates/blob/<hex>` on the hub; nothing else. Replaces the whole list.
   */
  'updates.publishers.set': { params: { machineIds: string[] }; result: { publishers: string[] } };
  /**
   * Offer a build (owner devices only). The hub checks the signature and, for fast builds, that `commit` is
   * on `origin/dev`. `missing`: layer hashes to upload (`PUT /api/updates/blob/<hex>`) before a rollout.
   */
  'updates.publish': { params: { manifest: UpdateManifest }; result: { build: FleetBuildInfo; missing: string[] } };
  /**
   * Make `version` the target of `track` (default: its source's track) and roll it out; `machineIds` limits it.
   * `canary`: the machine that goes first (default: the publisher's machine for fast builds, else the first
   * online machine on the track).
   */
  'updates.rollout': {
    params: { version: string; track?: UpdateTrack; machineIds?: string[]; canary?: string };
    result: { rollout: RolloutInfo };
  };
  /** Pause or resume a running rollout: machines mid-update finish, no new ones start. */
  'updates.pause': { params: { rolloutId: string; paused: boolean }; result: { rollout: RolloutInfo } };
  /** Make the previous target of `track` the target again and roll it out. */
  'updates.rollback': { params: { track: UpdateTrack }; result: { rollout: RolloutInfo } };
  /** A machine in mode `ask`: go ahead with the waiting update (`approve: false` skips this version). */
  'updates.approve': { params: MachineTarget & { version: string; approve: boolean }; result: Empty };

  // ---- applying an update on a machine (UPDATE_NODE_METHODS: from the hub over the node link, or locally)
  /**
   * Apply `manifest`: download the machine's layers from the hub, stage them, drain at a safe point, restart
   * onto them, report `update.progress`. Answers once accepted (not when done).
   */
  /** `signer`: the key `manifest.signature` verifies with (the hub vouches for it, fleet-updates.md §7). */
  'update.apply': { params: { manifest: UpdateManifest; signer?: FleetSigningKey }; result: { state: MachineUpdateState } };
  /** The machine's current or last update, if any. */
  'update.status': { params: Empty; result: { state: MachineUpdateState | null } };

  // ---- Web Push (tech-choices.md D9; hub only, paired devices)
  /** The hub's VAPID public key (base64url), the `applicationServerKey` for `pushManager.subscribe`. */
  'push.config': { params: Empty; result: { webPush: { publicKey: string } } };
  /** Register (or move to this device) a browser push subscription; replaces any row with the same endpoint. */
  'push.register': { params: { subscription: WebPushSubscription; name?: string }; result: Empty };
  'push.unregister': { params: { endpoint: string }; result: Empty };
  /** Send a test notification to this device's subscriptions. */
  'push.test': { params: Empty; result: { sent: number; failed: number } };
}

export type MethodName = keyof Methods;
export type MethodParams<M extends MethodName> = Methods[M]['params'];
export type MethodResult<M extends MethodName> = Methods[M]['result'];
