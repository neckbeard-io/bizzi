// The bizzi-agents MCP tools (spec §12.1), bound to one calling session. Every decision (limits,
// permissions, budgets, ownership) is the core Orchestrator's; this file only maps tool calls onto it.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { BizziNode } from '@bizzi/core';
import { DEFAULT_READ_TOKENS, DEFAULT_WAIT_MS, MAX_READ_TOKENS, MAX_WAIT_MS, WAIT_UNTIL, type WaitUntil } from '@bizzi/core';
import { OVERVIEW_DEFAULT_LIMIT, OVERVIEW_MAX_LIMIT, type OverviewResult } from '@bizzi/core';
import { AGENT_KINDS, BizziError, type AgentKind, type HelperModels, type HelperStartResult, type SessionInfo, type SessionStatus } from '@bizzi/protocol';

/** machines_list: how bizzi runs on each machine (MachineInfo.install). */
const INSTALL_LABEL = { desktop: 'desktop app', host: 'host install', container: 'container' } as const;

const SESSION_STATUSES: [SessionStatus, ...SessionStatus[]] = ['starting', 'running', 'waiting_input', 'waiting_approval', 'idle', 'paused', 'ended', 'failed'];

/** Longest session_wait without a progress token: under the 300 s a silent MCP call may last in Claude Code. */
export const SILENT_WAIT_MAX_MS = 240_000;
/** Keep-alive interval for session_wait when the client sent a progress token. */
export const PROGRESS_EVERY_MS = 30_000;

export const MCP_SERVER_NAME = 'bizzi-agents';
export const MCP_SERVER_VERSION = '0.0.1';

export const SERVER_INSTRUCTIONS = [
  'bizzi-agents lets you start helper sessions: full coding-agent sessions (Claude, Codex, OpenCode, agy) on this ' +
    'machine, or on another of the user\'s machines, that the user can watch, steer and stop. Use one to get a second ' +
    'opinion (e.g. ask Codex to review your change), to run independent work in parallel, ideally in its own worktree, ' +
    'or to use another machine (machines_list shows them: a Mac for Xcode builds and screenshots, a server for long runs).',
  'Typical flow: session_start with a self-contained prompt (the helper does not see your conversation), carry on or end ' +
    'your turn, and bizzi messages you when the helper finishes, fails or needs the user → session_read for a structured summary (final message, changed files, tool counts, ' +
    'stop reason). Ask session_read for detail "diff" (one file) or "full" only when the summary is not enough.',
  'bizzi cannot message you about a helper on another machine, or when you are a pipeline stage: use session_wait for ' +
    'those (session_start says which it is). If you are a helper yourself, session_wait too: ending your turn tells ' +
    'whoever started you that you are done. You are not messaged about a helper you already waited on, read or stopped.',
  'To pick a model or effort for a helper, take the names from agent_models; leave them out for the agent\'s default.',
  'Helpers count against limits (depth, concurrency, budget). Stop helpers you no longer need with session_stop. ' +
    "A helper's approvals and questions go to the user; session_wait tells you when it is waiting on them. If the user " +
    'opted in (parentAnswersApprovals), session_wait also lists them with what you may do, and session_answer answers ' +
    'them: allow only what you could do yourself without asking, inside the helper\'s workspace; deny anything. The user ' +
    'can still answer first; then session_answer says it was already answered.',
  'To see the other sessions on this machine (not only your helpers): sessions_overview lists every session with its ' +
    'last prompt, last reply and whether it waits on the user; session_peek reads any one of them like session_read. ' +
    'Both are read-only: you can only drive (send, answer, stop) helpers you started.',
  "To pick up an earlier conversation, including one started outside bizzi: native_sessions_list finds the agents' own " +
    'conversations in a workspace, and session_start `resume: <ref>` continues one, with its earlier messages shown.',
  'Sessions run only in registered workspaces. To start one in a folder that is not one yet (a new repo, another ' +
    'project), register it with workspace_add (`create: true` makes the folder too), then pass its path or id to ' +
    'session_start `workspace`. The user sees it in their sidebar like one they added.',
  'When the user asks you to hand work off, or to start a new session for them to carry on in, use `scope: "detached"`: ' +
    'it becomes a session of its own in its workspace and keeps going without you. Don\'t wait on it.',
].join('\n');

/** Short note appended to the system prompt of sessions that get these tools. */
export const TOOLS_NOTE =
  'You can start helper sessions with the bizzi-agents MCP tools (session_start, session_wait, session_read, ' +
  'session_send, session_answer, session_stop, sessions_list, agent_models, machines_list, workspace_add): any installed agent on this ' +
  'machine, optionally in a git worktree (`worktree: "<branch>"`), in another folder you register with workspace_add, or ' +
  'on another online machine (`machine: "<name>"`). Give helpers ' +
  'self-contained prompts, read their structured results instead of asking for transcripts, and stop them when done. bizzi messages you when one ' +
  'finishes, fails or needs the user, so end your turn instead of waiting, unless session_start says otherwise. ' +
  'sessions_overview and session_peek show every other session on this machine (read-only), e.g. to check that nothing ' +
  'is left uncommitted or waiting on the user. native_sessions_list plus session_start `resume` pick up an earlier ' +
  'conversation of an agent, including one started outside bizzi.';

/**
 * Appended to a hive's system prompt (spec §12.6): the workspace's dispatcher, which hands the user's
 * requests to helpers and stays free for the next one.
 */
export const HIVE_NOTE = [
  "## You are this workspace's hive",
  'The user sends you requests quickly and wants each one under way, not done by you. Keep your turns short.',
  '- Answer straight away what you can answer from what you know or a quick read of a few files. Hand off anything that ' +
    'edits files, runs builds or tests, or needs long thought.',
  '- Before starting a helper, check your helpers (sessions_list). If one already covers the request, session_send it ' +
    'there. If it would touch the same files as a running one, say so and start it when that one is done.',
  "- Start a helper with session_start: a self-contained prompt (it doesn't see this conversation), its own worktree " +
    '(`worktree: "<branch>"`) when it edits files, and no model or effort unless the task needs a different one (they ' +
    "default to the user's usual choice). Then reply in one line saying which helper took it, and end your turn. Never " +
    'session_wait on a helper in the same turn.',
  '- A message may hold several requests; handle each one.',
  '- When bizzi tells you helpers finished or need something, read them with session_read and report briefly: what each ' +
    'did, and what it needs from the user. Follow up on your own only where the next step is clear.',
].join('\n');

function text(t: string, structured?: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: t }], ...(structured ? { structuredContent: structured } : {}) };
}

function errorResult(err: unknown): CallToolResult {
  const msg = err instanceof BizziError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: msg }], isError: true };
}

function helperSummary(s: SessionInfo, self?: string): Record<string, unknown> {
  return {
    sessionId: s.id,
    agent: s.agent,
    status: s.status,
    ...(self !== undefined && s.machineId !== self ? { machineId: s.machineId } : {}),
    ...(s.title ? { title: s.title } : {}),
    workspaceId: s.workspaceId,
    ...(s.scope ? { scope: s.scope } : {}),
    ...(s.depth !== undefined ? { depth: s.depth } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.permissionMode ? { permissionMode: s.permissionMode } : {}),
    ...(s.budget ? { budget: s.budget } : {}),
  };
}

const agentSchema = z.enum(AGENT_KINDS as [AgentKind, ...AgentKind[]]);
const sessionIdSchema = z.string().min(1).describe('A helper id returned by session_start.');

/** The MCP server for one calling session. Stateless: build one per HTTP request. */
export interface AgentsMcpOptions {
  /** session_wait keep-alive interval when the client sent a progress token (default PROGRESS_EVERY_MS). */
  progressEveryMs?: number;
  /** Longest session_wait without a progress token (default SILENT_WAIT_MAX_MS). */
  silentWaitMaxMs?: number;
}

export function createAgentsMcpServer(node: BizziNode, callerId: string, opts: AgentsMcpOptions = {}): McpServer {
  const progressEveryMs = opts.progressEveryMs ?? PROGRESS_EVERY_MS;
  const silentWaitMaxMs = opts.silentWaitMaxMs ?? SILENT_WAIT_MAX_MS;
  const orch = node.orchestration;
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );

  /**
   * Run a call that may take long. MCP clients abort one that stays silent too long (Claude Code: 300 s).
   * With a progress token it sends a keep-alive every PROGRESS_EVERY_MS; without one, `run` gets the longest
   * it may take before it has to return.
   */
  const keepAlive = async <T>(extra: RequestHandlerExtra<ServerRequest, ServerNotification>, message: string, run: (maxMs: number | undefined) => Promise<T>): Promise<T> => {
    const token = extra._meta?.progressToken;
    if (token === undefined) return run(silentWaitMaxMs);
    let beats = 0;
    const timer = setInterval(() => {
      beats += 1;
      extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: beats, message } }).catch(() => {});
    }, progressEveryMs);
    try {
      return await run(undefined);
    } finally {
      clearInterval(timer);
    }
  };

  server.registerTool(
    'session_start',
    {
      title: 'Start a helper session',
      description:
        'Start a helper session with any agent installed on this machine (or on `machine`) and send it `prompt`. Returns ' +
        'its sessionId right away. bizzi messages you when it finishes, fails or needs the user, so you can end your turn ' +
        'meanwhile (`notify` in the result; when false, use session_wait); session_read gives the result. The helper starts fresh: put ' +
        'everything it needs in the prompt. `worktree: "<branch>"` runs it in a git worktree of the workspace (created ' +
        'if needed) so its edits stay separate. `scope: "child"` (default) is a helper of yours: listed under you, and ' +
        'it stops when you stop. "detached" hands the work off: it outlives you and the user finds it as a session of ' +
        'its own in its workspace, not under you; use it when they ask for a new session or a handoff. Its permission mode is never looser than yours. On another machine it works on that machine\'s copy of ' +
        'the files (commit and push anything it should see first); an offline machine fails right away. The user is asked first (unless they turned that off): the call waits for ' +
        'their answer, and tells you when they decline. ' +
        '`resume: "<ref>"` continues one of the agent\'s own earlier conversations (see native_sessions_list) instead ' +
        'of starting fresh; `prompt` is then the next message in it. ' +
        'agent_models lists the valid `model` and `effort` values per agent; `notes` in the result says when the helper runs something else than you asked for.',
      inputSchema: {
        agent: agentSchema.describe('claude, codex, opencode, agy or shell.'),
        prompt: z.string().min(1).describe('The task, self-contained.'),
        machine: z.string().optional().describe('Machine name or id (see machines_list). Default: this machine.'),
        workspace: z
          .string()
          .optional()
          .describe('Workspace id or path registered on the target machine (register a new folder with workspace_add first). Default: yours, or on another machine the one linked to yours (same repository).'),
        worktree: z.string().optional().describe('Branch name: run in a worktree of the workspace on this branch.'),
        model: z.string().optional().describe("A model id from agent_models. The agent's own form with the effort at the end (gemini-4-carbon-high) works too. An unknown name is refused, with the valid ones. Default: the agent's."),
        permissionMode: z.string().optional().describe("Agent permission mode; clamped to be no looser than yours. Omit it to use yours (same agent) or the agent's default."),
        effort: z.string().optional().describe('An effort level the model takes (see agent_models); others are refused.'),
        scope: z.enum(['child', 'detached']).optional().describe('child (default): your helper. detached: a handoff, a session of its own.'),
        title: z.string().optional().describe('Shown in the session list. Default: the start of the prompt.'),
        resume: z
          .string()
          .optional()
          .describe("An agent-native conversation id from native_sessions_list (a Claude session id, a Codex thread id): continue it instead of starting fresh. `agent` must match."),
        budget: z
          .object({
            usd: z.number().nonnegative().optional().describe('Metered spend cap (pay-per-token logins only).'),
            tokens: z.number().int().nonnegative().optional(),
            turns: z.number().int().nonnegative().optional(),
          })
          .optional()
          .describe('Cap for this helper and its own helpers; it pauses at the next turn boundary when reached.'),
      },
    },
    async (args, extra) => {
      try {
        const start = (waitMs: number | undefined) => orch.startHelper(callerId, {
          agent: args.agent,
          prompt: args.prompt,
          ...(args.machine ? { machine: args.machine } : {}),
          ...(args.workspace ? { workspace: args.workspace } : {}),
          ...(args.worktree ? { worktree: args.worktree } : {}),
          ...(args.model ? { model: args.model } : {}),
          ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
          ...(args.effort ? { effort: args.effort } : {}),
          ...(args.scope ? { scope: args.scope } : {}),
          ...(args.title ? { title: args.title } : {}),
          ...(args.budget ? { budget: args.budget } : {}),
          ...(args.resume ? { resumeRef: args.resume } : {}),
        }, { ...(waitMs !== undefined ? { waitMs } : {}), signal: extra.signal });
        // Another machine: this may wait on the user for as long as they take.
        const r = await keepAlive(extra, 'waiting for the user', start);
        const s = r.session;
        const where = r.workspace.kind === 'worktree' ? `worktree ${r.workspace.path} (branch ${r.workspace.branch})` : r.workspace.path;
        const runs = [s.agent, ...(s.model ? [s.effort ? `${s.model} at ${s.effort} effort` : s.model] : []), s.scope].join(', ');
        const lines = [`Started helper ${s.id} (${runs}) in ${where}${r.queued ? ' — queued until a helper slot frees up' : ''}.`];
        for (const n of r.notes) lines.push(`Note: ${n}`);
        lines.push(nextStep(r, node.machine.id));
        return text(lines.join('\n'), {
          ...helperSummary(s),
          workspacePath: r.workspace.path,
          ...(r.workspace.branch ? { branch: r.workspace.branch } : {}),
          queued: r.queued,
          notify: r.notify === true,
          notes: r.notes,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_send',
    {
      title: 'Send a helper a message',
      description:
        'Send one of your helpers a message, at any time. Between turns it starts a new one. Mid-turn it goes into the ' +
        "running turn, so the helper takes it into account as it works (Claude, Codex, OpenCode and agy all do); when an " +
        'agent can\'t take it then, it is queued and sent as soon as the turn ends. `delivery` says which: "started", ' +
        '"steered" or "queued". To make it drop what it is doing, use session_interrupt first.',
      inputSchema: { sessionId: sessionIdSchema, text: z.string().min(1) },
    },
    async (args) => {
      try {
        const r = await orch.send(callerId, args.sessionId, [{ type: 'text', text: args.text }]);
        const said = {
          started: `Sent; turn ${r.turnId} started.`,
          steered: `Sent into the running turn ${r.turnId}; the helper picks it up as it works.`,
          queued: "Queued: the helper can't take a message mid-turn, so it gets this one as soon as its turn ends.",
        }[r.delivery ?? 'started'];
        return text(said, { ...r });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_interrupt',
    {
      title: 'Interrupt a helper',
      description: "Interrupt a helper's current turn. The session stays open.",
      inputSchema: { sessionId: sessionIdSchema },
    },
    async (args) => {
      try {
        await orch.interrupt(callerId, args.sessionId);
        return text('Interrupted.');
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_wait',
    {
      title: 'Wait for a helper',
      description:
        'You rarely need this: bizzi messages you when a helper finishes, fails or needs the user (unless session_start ' +
        'said `notify: false`, as for one on another machine). Use it when you cannot go on without the result, or are a ' +
        'helper yourself. Block until a helper reaches a state, then return only the state and a one-line reason. until: "done" = its ' +
        'turn finished or it ended (keeps waiting while the user answers its approvals); "idle" = it stopped working ' +
        '(finished, or waiting on the user); "waiting" = it needs the user (approval, question, budget); "ended". ' +
        'When you may answer its approvals (parentAnswersApprovals), "done" also returns for a new one you may answer, ' +
        'and `pending` lists them for session_answer. ' +
        `On timeout (default ${DEFAULT_WAIT_MS / 1000}s) reached is false; call again. Long waits send progress ` +
        `keep-alives, or return after ${SILENT_WAIT_MAX_MS / 1000}s when your client can't receive them.`,
      inputSchema: {
        sessionId: sessionIdSchema,
        until: z.enum(WAIT_UNTIL as [WaitUntil, ...WaitUntil[]]).optional().describe('Default "done".'),
        timeout: z.number().positive().max(MAX_WAIT_MS / 1000).optional().describe('Seconds.'),
      },
    },
    async (args, extra) => {
      try {
        const ms = args.timeout !== undefined ? Math.round(args.timeout * 1000) : DEFAULT_WAIT_MS;
        const r = await keepAlive(extra, 'still waiting', (max) => orch.wait(callerId, args.sessionId, args.until ?? 'done', Math.min(ms, max ?? ms), extra.signal));
        const lines = [`${r.state}${r.reached ? '' : ' (not yet)'}: ${r.reason}`];
        for (const p of r.pending ?? []) {
          lines.push(`- ${p.type} ${p.id}: ${p.title} — you may ${p.parentMay.join(' or ')}${p.note ? ` (${p.note})` : ''}`);
        }
        for (const n of r.notes ?? []) lines.push(`Note: ${n}`);
        return text(lines.join('\n'), { ...r });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- parent answers approvals (spec §12.5)
  server.registerTool(
    'session_answer',
    {
      title: "Answer a helper's approval or question",
      description:
        'Only when the user opted in (parentAnswersApprovals): answer one of your helper\'s pending approvals ' +
        '(decision "allow" or "deny") or questions (answers keyed by question id, or cancel). Ids come from ' +
        "session_wait's `pending` or session_read's waitingOn.items. You may allow only what your own permission mode " +
        "does without asking, inside the helper's workspace, while it is within budget; allow_always and edited input " +
        'stay with the user. The user sees every approval too: whoever answers first wins, and a late answer returns ' +
        'answered: false with who answered.',
      inputSchema: {
        sessionId: sessionIdSchema,
        id: z.string().min(1).describe('approvalId or questionId.'),
        decision: z.enum(['allow', 'deny']).optional().describe('Approvals.'),
        message: z.string().optional().describe('Approvals: a note to the helper (e.g. why it was denied).'),
        answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional().describe('Questions: answers keyed by question id.'),
        cancel: z.boolean().optional().describe('Questions: decline to answer.'),
      },
    },
    async (args) => {
      try {
        const r = await orch.answer(callerId, args.sessionId, {
          id: args.id,
          ...(args.decision ? { decision: args.decision } : {}),
          ...(args.message !== undefined ? { message: args.message } : {}),
          ...(args.answers ? { answers: args.answers } : {}),
          ...(args.cancel !== undefined ? { cancel: args.cancel } : {}),
        });
        return text(r.message, { ...r });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_read',
    {
      title: "Read a helper's results",
      description:
        'Structured summary of what a helper did (since `since`, a cursor from an earlier read): final message, changed ' +
        'files (pass one as `path` with detail "diff" for its diff), tool counts, stop reason, what it waits on, usage. ' +
        `Not the transcript unless detail is "full". Capped at about maxTokens (default ${DEFAULT_READ_TOKENS}).`,
      inputSchema: {
        sessionId: sessionIdSchema,
        since: z.number().int().nonnegative().optional(),
        maxTokens: z.number().int().min(100).max(MAX_READ_TOKENS).optional(),
        detail: z.enum(['summary', 'full', 'diff']).optional(),
        path: z.string().optional().describe('With detail "diff": the changed file.'),
      },
    },
    async (args) => {
      try {
        const r = await orch.read(callerId, args.sessionId, {
          ...(args.since !== undefined ? { since: args.since } : {}),
          ...(args.maxTokens !== undefined ? { maxTokens: args.maxTokens } : {}),
          ...(args.detail ? { detail: args.detail } : {}),
          ...(args.path ? { path: args.path } : {}),
        });
        return text(JSON.stringify(r, null, 1), { ...r });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_stop',
    {
      title: 'Stop a helper',
      description: 'End a helper session (and its own child helpers). Its history stays visible to the user.',
      inputSchema: { sessionId: sessionIdSchema },
    },
    async (args) => {
      try {
        await orch.stop(callerId, args.sessionId);
        return text('Stopped.');
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sessions_list',
    {
      title: 'List your helpers',
      description: 'The helpers this session started, with their state. For every session on this machine use sessions_overview.',
      inputSchema: {},
    },
    async () => {
      try {
        const helpers = (await orch.listHelpers(callerId)).map((h) => helperSummary(h, node.machine.id));
        if (helpers.length === 0) return text('No helpers.', { helpers: [] });
        const lines = helpers.map((h) => `${String(h.sessionId)} ${String(h.agent)} ${String(h.status)}${h.title ? ` — ${String(h.title)}` : ''}`);
        return text(lines.join('\n'), { helpers });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'workspace_add',
    {
      title: 'Register a workspace',
      description:
        'Register a folder as a bizzi workspace on this machine (or on `machine`) so sessions can run in it: session_start ' +
        '`workspace: <path or id>` then starts a helper there. `create: true` makes the folder first when it is missing ' +
        '(needs a session that edits without asking). A folder already registered returns its workspace. Files are not ' +
        'touched otherwise; a git repository is detected so worktrees work. The user sees the workspace in their sidebar.',
      inputSchema: {
        path: z.string().min(1).describe('Absolute path on the target machine; `~` is that machine\'s home.'),
        name: z.string().optional().describe('Shown in the sidebar. Default: the folder name.'),
        create: z.boolean().optional().describe('Create the folder (and missing parents) when it does not exist.'),
        machine: z.string().optional().describe('Machine name or id (see machines_list). Default: this machine.'),
      },
    },
    async (args) => {
      try {
        const r = await orch.addWorkspace(callerId, {
          path: args.path,
          ...(args.name ? { name: args.name } : {}),
          ...(args.create ? { create: true } : {}),
          ...(args.machine ? { machine: args.machine } : {}),
        });
        const w = r.workspace;
        const head = r.added ? `Registered workspace ${w.name} (${w.kind}) at ${w.path} on ${r.machine}` : `${w.path} is already the workspace ${w.name} on ${r.machine}`;
        return text(`${head} [${w.id}].\nStart a session in it with session_start { workspace: "${w.id}"${args.machine ? `, machine: "${args.machine}"` : ''}, … }.`, {
          workspaceId: w.id,
          name: w.name,
          path: w.path,
          kind: w.kind,
          machine: r.machine,
          added: r.added,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'native_sessions_list',
    {
      title: 'List resumable conversations',
      description:
        "The agents' own conversations (Claude Code transcripts, Codex threads) recorded in a workspace's folder on this " +
        'machine, newest first, including ones started outside bizzi. Resume one with session_start `resume: <ref>` ' +
        '(same agent); `sessionId` marks those bizzi already has a session for.',
      inputSchema: {
        workspace: z.string().optional().describe('Workspace id or path on this machine. Default: yours.'),
        agent: agentSchema.optional().describe('Only this agent\'s conversations.'),
        limit: z.number().int().min(1).max(200).optional().describe('Default 50.'),
      },
    },
    async (args) => {
      try {
        const r = await orch.nativeSessions(callerId, {
          ...(args.workspace ? { workspace: args.workspace } : {}),
          ...(args.agent ? { agent: args.agent } : {}),
          ...(args.limit ? { limit: args.limit } : {}),
        });
        if (r.sessions.length === 0) return text(`No resumable conversations in ${r.workspace.path}.`, { workspacePath: r.workspace.path, sessions: [] });
        const lines = r.sessions.map(
          (n) => `${n.agent} ${n.ref} · ${n.updatedAt}${n.sessionId ? ` · bizzi session ${n.sessionId}` : ''}\n  ${n.title ?? n.preview ?? ''}${n.title && n.preview ? `\n  first prompt: ${n.preview}` : ''}`,
        );
        return text(lines.join('\n'), { workspacePath: r.workspace.path, sessions: r.sessions });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'machines_list',
    {
      title: 'List machines',
      description:
        "The user's machines a helper can run on (session_start `machine`): online state, OS, GUI, tags, description " +
        'and registered workspaces. Without a hub link only this machine is listed.',
      inputSchema: {},
    },
    async () => {
      try {
        const r = await orch.machines();
        const lines = r.machines.map((m) => {
          const facts = [m.online ? 'online' : `offline${m.lastSeenAt ? ` since ${m.lastSeenAt}` : ''}`, m.os, m.headful ? 'GUI' : 'no GUI', ...(m.install ? [INSTALL_LABEL[m.install]] : m.container ? ['container'] : []), ...m.tags.map((t) => `#${t}`)];
          const ws = m.workspaces.length ? `\n  workspaces: ${m.workspaces.map((w) => `${w.name} (${w.path})`).join(', ')}` : '';
          return `${m.name}${m.self ? ' (this machine)' : ''} [${m.id}]: ${facts.join(', ')}${m.description ? ` — ${m.description}` : ''}${ws}`;
        });
        if (!r.connected) lines.push('(not connected to a hub: other machines are unavailable)');
        return text(lines.join('\n'), { ...r });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'agent_models',
    {
      title: "List an agent's models",
      description:
        'The models an agent offers and the effort levels each one takes: the valid `model` and `effort` values for ' +
        'session_start. Asks the installed agent on this machine, or on `machine` (its list can differ).',
      inputSchema: {
        agent: agentSchema,
        machine: z.string().optional().describe('Machine name or id (see machines_list). Default: this machine.'),
      },
    },
    async (args) => {
      try {
        const r = await orch.modelsOn(args.agent, args.machine);
        return text(modelsText(r), { ...r });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- every session on this node, read-only (not just your helpers)
  server.registerTool(
    'sessions_overview',
    {
      title: 'Overview of every session',
      description:
        'Every session on this machine (not just your helpers), newest first: title, agent, workspace path and ' +
        'branch, status, parent/helper relation, its last user prompt and last reply (trimmed), whether a turn or ' +
        'background work is still running, and `waiting` when it needs the user: pending approvals, questions or a ' +
        'budget stop, or `asks` (a heuristic: its last reply ends by asking the user something). Read-only. Use it ' +
        'to check what other sessions are doing or whether anything is left for the user. `machine` reads another ' +
        "machine from the hub's index (states only, no prompts or replies). Paged with offset/limit.",
      inputSchema: {
        workspace: z.string().optional().describe('Workspace id or path; a repo workspace includes its worktrees.'),
        status: z.array(z.enum(SESSION_STATUSES)).optional().describe('Default: every status except "ended".'),
        agent: agentSchema.optional(),
        updatedSince: z.string().optional().describe('ISO time or a duration back from now: "90m", "6h", "2d".'),
        waitingOnly: z.boolean().optional().describe('Only sessions waiting on the user (including the heuristic).'),
        machine: z.string().optional().describe('Machine name or id (see machines_list). Default: this machine.'),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(OVERVIEW_MAX_LIMIT).optional().describe(`Default ${OVERVIEW_DEFAULT_LIMIT}.`),
      },
    },
    async (args) => {
      try {
        const r = await node.history.overview(callerId, {
          ...(args.workspace ? { workspace: args.workspace } : {}),
          ...(args.status ? { status: args.status } : {}),
          ...(args.agent ? { agent: args.agent } : {}),
          ...(args.updatedSince ? { updatedSince: args.updatedSince } : {}),
          ...(args.waitingOnly !== undefined ? { waitingOnly: args.waitingOnly } : {}),
          ...(args.machine ? { machine: args.machine } : {}),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return text(overviewText(r), { ...r });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'session_peek',
    {
      title: 'Read any session',
      description:
        "session_read's structured summary for any session on this machine, not only your helpers: final message, " +
        'changed files, tool counts, stop reason, what it waits on, plus its title, workspace and last prompt. ' +
        'Read-only: you can only send to, answer for or stop your own helpers.',
      inputSchema: {
        sessionId: z.string().min(1).describe('Any session id on this machine (see sessions_overview).'),
        since: z.number().int().nonnegative().optional(),
        maxTokens: z.number().int().min(100).max(MAX_READ_TOKENS).optional(),
        detail: z.enum(['summary', 'full', 'diff']).optional(),
        path: z.string().optional().describe('With detail "diff": the changed file.'),
      },
    },
    async (args) => {
      try {
        const r = await node.history.peek(args.sessionId, {
          ...(args.since !== undefined ? { since: args.since } : {}),
          ...(args.maxTokens !== undefined ? { maxTokens: args.maxTokens } : {}),
          ...(args.detail ? { detail: args.detail } : {}),
          ...(args.path ? { path: args.path } : {}),
        });
        return text(JSON.stringify(r, null, 1), { ...r });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

/** What the caller does after session_start: carry on and be told, or wait. */
function nextStep(r: HelperStartResult, self: string): string {
  const s = r.session;
  const wait = 'session_wait { sessionId, until: "done" }, then session_read.';
  if (s.scope === 'detached' && !r.notify) return 'It carries on without you, and you are not told how it ends.';
  if (!r.notify) return `Next: ${wait} bizzi can't message you about it${s.machineId !== self ? ' (it runs on another machine)' : ''}.`;
  if ((s.depth ?? 1) > 1) return `Next: ${wait} You are a helper yourself, so don't end your turn before you have its result.`;
  return 'bizzi messages you when it finishes, fails or needs the user: carry on, or end your turn. session_wait only if you need the result before you can go on.';
}

/** One line per model: its id, what an alias stands for, its name and its effort levels. */
export function modelsText(r: HelperModels): string {
  if (r.models.length === 0) return `${r.agent} did not list any models${r.efforts?.length ? `. Effort levels: ${r.efforts.join(', ')}` : ''}.`;
  return r.models
    .map((m) => {
      const efforts = m.efforts ?? r.efforts ?? [];
      const about = [m.resolvesTo && m.resolvesTo !== m.id ? `= ${m.resolvesTo}` : '', m.label ?? '', m.isDefault ? 'default' : ''].filter(Boolean).join(', ');
      return `${m.id}${about ? ` (${about})` : ''}: ${efforts.length ? `effort ${efforts.join(', ')}` : 'no effort setting'}`;
    })
    .join('\n');
}

/** One block per session: the head line, then the prompt, reply and what it waits on. */
export function overviewText(r: OverviewResult): string {
  const lines = [`${r.machine.name}${r.machine.self ? ' (this machine)' : ''}: ${r.total} session${r.total === 1 ? '' : 's'}${r.sessions.length < r.total ? `, showing ${r.sessions.length}` : ''}`];
  for (const s of r.sessions) {
    const where = [s.workspace.path ?? s.workspace.id, s.workspace.branch ? `@${s.workspace.branch}` : ''].join('');
    const rel = [s.self ? 'you' : '', s.parentId ? `helper of ${s.parentId}` : '', s.helpers?.length ? `${s.helpers.length} helper(s)` : ''].filter(Boolean).join(', ');
    const busy = [s.turnOpen ? 'turn open' : '', s.background?.length ? `background: ${s.background.join('; ')}` : ''].filter(Boolean).join(', ');
    lines.push('', `${s.sessionId} ${s.agent} ${s.status} ${s.updatedAt} — ${s.title ?? 'Untitled'} [${where}]${rel ? ` (${rel})` : ''}${busy ? ` {${busy}}` : ''}`);
    if (s.lastPrompt) lines.push(`  asked: ${s.lastPrompt.text}`);
    if (s.lastReply) lines.push(`  replied: ${s.lastReply.text}`);
    const w = s.waiting;
    if (w) {
      const why = [
        ...(w.approvals ?? []).map((a) => `approval: ${a}`),
        ...(w.questions ?? []).map((q) => `question: ${q}`),
        ...(w.budget ? [`budget: ${w.budget}`] : []),
        ...(w.status ? [w.status] : []),
        ...(w.asks ? [`asks (heuristic): ${w.asks.question}`] : []),
      ];
      lines.push(`  WAITING ON THE USER: ${why.join(' | ')}`);
    }
  }
  if (r.nextOffset !== undefined) lines.push('', `More: offset ${r.nextOffset}.`);
  for (const n of r.notes) lines.push(`(${n})`);
  return lines.join('\n');
}

