// One bizzi session = one ACP agent process (`agy acp`) with one ACP session.

import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  BizziError,
  newId,
  type AdapterSession,
  type ApprovalDecision,
  type ApprovalDecisionKind,
  type EmitFn,
  type InputBlock,
  type Logger,
  type ModelOption,
  type QuestionAnswers,
  type StartSessionOptions,
  type StopReason,
  type ToolKind,
  type Usage,
} from '@bizzi/protocol';
import {
  addUsage,
  approvalKindFor,
  approvalOptions,
  configOption,
  contentText,
  currentValue,
  formContent,
  formQuestions,
  modelsFromConfig,
  optionFor,
  planItems,
  selectValues,
  stopReasonFor,
  toAcpMcpServers,
  toContentBlocks,
  toolDiffs,
  toolInput,
  toolKindFor,
  toolOutputText,
  toolTitle,
  toUsage,
  unifiedDiff,
  type ConfigCategory,
  type FieldPlan,
} from './map.ts';
import type { AcpAgentPreset } from './presets.ts';
import { AcpProcess, type SpawnSpec } from './process.ts';

export interface AcpSessionConfig {
  spawn: SpawnSpec;
  preset: AcpAgentPreset;
  clientVersion: string;
  /** Timeout for handshake, session and config requests (not prompts). */
  requestTimeoutMs: number;
  /** How long to wait for the agent to end a canceled turn before completing it locally. */
  interruptTimeoutMs: number;
  /** Quiet time after which a turn the agent started on its own counts as done (default 3 s). */
  agentTurnQuietMs?: number;
  /** Called with the agent's model list whenever its config options change. */
  onModels?: (models: ModelOption[]) => void;
}

interface ActiveTurn {
  turnId: string;
  /** The prompt whose answer ends this turn (a steer sends a newer one). -1: the agent started the turn. */
  promptSeq: number;
  agent: boolean;
  interruptRequested: boolean;
  interruptTimer?: ReturnType<typeof setTimeout>;
  quietTimer?: ReturnType<typeof setTimeout>;
  usage?: Usage;
}

interface Segment {
  id: string;
  /** The agent's own message id, when it sends one. */
  acpId?: string;
  text: string;
}

interface ToolState {
  kind?: acp.ToolKind | null;
  locations?: acp.ToolCallLocation[] | null;
  name?: string | null;
  title?: string;
  rawInput?: unknown;
  done: boolean;
  denied: boolean;
}

interface PendingApproval {
  toolCallId: string;
  options: acp.PermissionOption[];
  resolve(r: acp.RequestPermissionResponse): void;
}

interface PendingQuestion {
  fields: FieldPlan[];
  resolve(r: acp.CreateElicitationResponse): void;
}

const ACTIVITY = new Set<string>(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'plan_update']);

function errMessage(e: unknown): string {
  if (e instanceof acp.RequestError) {
    const data = e.data as { details?: unknown } | undefined;
    return typeof data?.details === 'string' && data.details ? `${e.message}: ${data.details}` : e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

/** Nested `_meta` object holding `value` at `path` (e.g. antigravity.systemPrompt.append). */
function metaAt(path: readonly string[], value: unknown): Record<string, unknown> {
  let out: unknown = value;
  for (let i = path.length - 1; i >= 0; i--) out = { [path[i]!]: out };
  return out as Record<string, unknown>;
}

function hasMetaFlag(meta: unknown, path: readonly string[]): boolean {
  let cur: unknown = meta;
  for (const k of path) {
    if (!cur || typeof cur !== 'object') return false;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur === true || (!!cur && typeof cur === 'object');
}

export class AcpSession implements AdapterSession {
  readonly #cfg: AcpSessionConfig;
  readonly #emit: EmitFn;
  readonly #logger: Logger;
  readonly #label: string;
  #proc!: AcpProcess;
  #agentSessionId: string | undefined;
  #init: acp.InitializeResponse | undefined;
  #configOptions: acp.SessionConfigOption[] = [];
  #modes: acp.SessionModeState | undefined;
  #reported: { model?: string; effort?: string; permissionMode?: string } = {};
  #turn: ActiveTurn | undefined;
  #promptSeq = 0;
  #message: Segment | undefined;
  #reasoning: Segment | undefined;
  readonly #tools = new Map<string, ToolState>();
  readonly #approvals = new Map<string, PendingApproval>();
  readonly #questions = new Map<string, PendingQuestion>();
  #total: Usage | undefined;
  #contextWindow: number | undefined;
  /** `session/load` replays history as updates; they aren't new activity. */
  #replaying = false;
  /** Last command list sent, so repeats of the same list aren't re-emitted. */
  #commandsKey = '';
  #cwd: string | undefined;
  #ready = false;
  #stopped = false;
  #failed: string | undefined;

  private constructor(cfg: AcpSessionConfig, emit: EmitFn, logger: Logger) {
    this.#cfg = cfg;
    this.#emit = emit;
    this.#logger = logger;
    this.#label = cfg.preset.label;
  }

  static async start(cfg: AcpSessionConfig, opts: StartSessionOptions, emit: EmitFn, logger: Logger): Promise<AcpSession> {
    const s = new AcpSession(cfg, emit, logger);
    try {
      await s.#start(opts);
    } catch (e) {
      s.#stopped = true;
      await s.#proc?.kill(500);
      if (e instanceof BizziError) throw e;
      throw new BizziError('agent_unavailable', `${cfg.preset.label}: ${s.#proc?.exitInfo ? s.#proc.describeExit() : errMessage(e)}`);
    }
    return s;
  }

  /** Resolves once the agent process has exited (stopped or died). */
  get exited(): Promise<void> {
    return this.#proc.exited.then(() => undefined);
  }

  agentSessionRef(): string | undefined {
    return this.#agentSessionId;
  }

  agentVersion(): string | undefined {
    return this.#init?.agentInfo?.version ?? undefined;
  }

  // ---- start

  async #start(opts: StartSessionOptions): Promise<void> {
    this.#cwd = opts.cwd;
    const app = acp
      .client({ name: 'bizzi' })
      .onNotification('session/update', ({ params }) => this.#onUpdate(params))
      .onRequest('session/request_permission', ({ params, signal }) => this.#onPermission(params, signal))
      .onRequest('elicitation/create', ({ params, signal }) => this.#onElicitation(params, signal));
    this.#proc = new AcpProcess(this.#cfg.spawn, app, this.#logger, this.#label);
    void this.#proc.exited.then(() => this.#onExit());
    const agent = this.#proc.connection.agent;

    this.#init = await agent.request(
      'initialize',
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
        clientInfo: { name: 'bizzi', title: 'bizzi', version: this.#cfg.clientVersion },
      },
      this.#timeout(),
    );
    const caps = this.#init.agentCapabilities ?? {};

    const mcpCaps = this.#cfg.preset.httpMcp ? { ...caps.mcpCapabilities, http: true } : caps.mcpCapabilities;
    const mcp = toAcpMcpServers(opts.mcpServers, mcpCaps);
    if (mcp.skipped.length) this.#logger.log('warn', 'agent takes no HTTP MCP servers; skipped', { servers: mcp.skipped });
    const extra = this.#systemPrompt(opts.systemPromptAppend, caps);

    if (opts.resumeRef) {
      this.#agentSessionId = opts.resumeRef;
      const sc = caps.sessionCapabilities;
      let res: acp.ResumeSessionResponse | acp.LoadSessionResponse;
      try {
        if (sc?.resume) {
          res = await agent.request('session/resume', { sessionId: opts.resumeRef, cwd: opts.cwd, mcpServers: mcp.servers, ...extra }, this.#timeout());
        } else if (caps.loadSession) {
          this.#replaying = true;
          try {
            res = await agent.request('session/load', { sessionId: opts.resumeRef, cwd: opts.cwd, mcpServers: mcp.servers, ...extra }, this.#timeout());
          } finally {
            this.#replaying = false;
          }
        } else {
          throw new BizziError('unsupported', `${this.#label} can't resume sessions`);
        }
      } catch (e) {
        if (e instanceof acp.RequestError && e.code === -32002) {
          throw new BizziError('not_found', `${this.#label} has no conversation ${opts.resumeRef}`);
        }
        throw e;
      }
      this.#adoptState(res);
    } else {
      const res = await agent.request('session/new', { cwd: opts.cwd, mcpServers: mcp.servers, ...extra }, this.#timeout());
      this.#agentSessionId = res.sessionId;
      this.#adoptState(res);
    }
    this.#ready = true;
    this.#emit({ type: 'session.info', data: { agentSessionRef: this.#agentSessionId, ...this.#settingsInfo(true) } });

    // Settings asked for at start. A value the agent refuses doesn't stop the session.
    for (const [category, value] of [
      ['model', opts.model],
      ['thought_level', opts.effort],
      ['mode', opts.permissionMode],
    ] as const) {
      if (value === undefined || value === '') continue;
      try {
        await this.#setSetting(category, value);
      } catch (e) {
        const message = `${this.#label}: could not set ${category === 'thought_level' ? 'effort' : category === 'mode' ? 'permission mode' : 'model'} to ${value}: ${errMessage(e)}`;
        this.#logger.log('warn', message);
        this.#emit({ type: 'error', data: { message } });
      }
    }
    const info = this.#settingsInfo(false);
    if (Object.keys(info).length) this.#emit({ type: 'session.info', data: info });
  }

  #systemPrompt(text: string | undefined, caps: acp.AgentCapabilities): Partial<acp.NewSessionRequest> {
    if (!text) return {};
    if (caps.sessionCapabilities?.systemPrompt) return { systemPrompt: { mode: 'append', content: [{ type: 'text', text }] } };
    const path = this.#cfg.preset.systemPromptMeta;
    if (path && hasMetaFlag(caps._meta, path)) return { _meta: metaAt(path, text) };
    this.#logger.log('warn', 'agent takes no system prompt text; bizzi instructions not injected');
    return {};
  }

  #adoptState(res: { modes?: acp.SessionModeState | null; configOptions?: acp.SessionConfigOption[] | null }): void {
    if (res.modes) this.#modes = res.modes;
    if (res.configOptions) this.#setConfigOptions(res.configOptions);
  }

  #setConfigOptions(options: acp.SessionConfigOption[]): void {
    this.#configOptions = options;
    this.#cfg.onModels?.(modelsFromConfig(options));
  }

  /** Model, effort and permission mode as the agent reports them; only changes unless `all`. */
  #settingsInfo(all: boolean): { model?: string; effort?: string; permissionMode?: string } {
    const now = {
      model: currentValue(this.#configOptions, 'model'),
      effort: currentValue(this.#configOptions, 'thought_level'),
      permissionMode: currentValue(this.#configOptions, 'mode') ?? this.#modes?.currentModeId,
    };
    const out: { model?: string; effort?: string; permissionMode?: string } = {};
    for (const k of ['model', 'effort', 'permissionMode'] as const) {
      const v = now[k];
      if (v !== undefined && (all || v !== this.#reported[k])) out[k] = v;
      if (v !== undefined) this.#reported[k] = v;
    }
    return out;
  }

  async #setSetting(category: ConfigCategory, value: string): Promise<void> {
    const agent = this.#proc.connection.agent;
    const sessionId = this.#agentSessionId!;
    const opt = configOption(this.#configOptions, category);
    if (opt) {
      const allowed = selectValues(opt).map((v) => String(v.value));
      if (!allowed.includes(value)) {
        throw new BizziError('bad_request', `unknown ${opt.name.toLowerCase()} '${value}' (${allowed.join(', ')})`);
      }
      const res = await agent.request('session/set_config_option', { sessionId, configId: opt.id, value }, this.#timeout());
      if (res.configOptions) this.#setConfigOptions(res.configOptions);
      return;
    }
    if (category === 'mode' && this.#modes) {
      if (!this.#modes.availableModes.some((m) => m.id === value)) {
        throw new BizziError('bad_request', `unknown permission mode '${value}' (${this.#modes.availableModes.map((m) => m.id).join(', ')})`);
      }
      await agent.request('session/set_mode', { sessionId, modeId: value }, this.#timeout());
      this.#modes = { ...this.#modes, currentModeId: value };
      return;
    }
    throw new BizziError('unsupported', `${this.#label} has no ${category === 'thought_level' ? 'effort' : category} setting`);
  }

  #timeout(): acp.SendRequestOptions {
    return { cancellationSignal: AbortSignal.timeout(this.#cfg.requestTimeoutMs) };
  }

  // ---- AdapterSession

  async send(turnId: string, input: InputBlock[]): Promise<void> {
    this.#assertAlive();
    const prompt = toContentBlocks(input);
    if (prompt.length === 0) throw new BizziError('bad_request', 'empty input');
    // The core only sends between turns; a turn the agent started on its own ends here.
    if (this.#turn) this.#finishTurn('end_turn');
    const seq = ++this.#promptSeq;
    this.#turn = { turnId, promptSeq: seq, agent: false, interruptRequested: false };
    this.#prompt(prompt, seq);
  }

  async steer(input: InputBlock[]): Promise<void> {
    this.#assertAlive();
    const turn = this.#turn;
    if (!turn || turn.interruptRequested) throw new BizziError('conflict', 'no turn in flight to steer');
    const prompt = toContentBlocks(input);
    if (prompt.length === 0) throw new BizziError('bad_request', 'empty input');
    // A new prompt mid-turn steers it: the agent answers the earlier prompt right away and carries on
    // under the new one, whose answer now ends the turn.
    this.#flushText();
    const seq = ++this.#promptSeq;
    turn.promptSeq = seq;
    turn.agent = false;
    this.#clearQuiet(turn);
    this.#prompt(prompt, seq);
  }

  async interrupt(): Promise<void> {
    const turn = this.#turn;
    if (!turn || this.#stopped || this.#failed) return;
    if (turn.agent) {
      // Nothing to answer: ask the agent to stop and end the turn here.
      void this.#proc.connection.agent.notify('session/cancel', { sessionId: this.#agentSessionId! }).catch(() => {});
      this.#finishTurn('interrupted');
      return;
    }
    if (turn.interruptRequested) return;
    turn.interruptRequested = true;
    // ACP: after session/cancel the client answers its open permission requests with `cancelled`.
    this.#cancelApprovals('interrupted');
    this.#cancelQuestions();
    try {
      await this.#proc.connection.agent.notify('session/cancel', { sessionId: this.#agentSessionId! });
    } catch (e) {
      this.#logger.log('warn', 'session/cancel failed', { err: errMessage(e) });
    }
    turn.interruptTimer = setTimeout(() => {
      if (this.#turn === turn) {
        this.#logger.log('warn', 'agent did not end the canceled turn in time; completing it');
        this.#finishTurn('interrupted');
      }
    }, this.#cfg.interruptTimeoutMs);
  }

  async respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
    const p = this.#approvals.get(approvalId);
    if (!p) throw new BizziError('not_found', `no pending approval ${approvalId}`);
    const option = optionFor(decision.decision, p.options);
    if (!option) throw new BizziError('bad_request', `this request doesn't offer '${decision.decision}'`);
    this.#approvals.delete(approvalId);
    if (decision.decision === 'deny') {
      const t = this.#tools.get(p.toolCallId);
      if (t) t.denied = true;
    }
    p.resolve({ outcome: { outcome: 'selected', optionId: option.optionId } });
    this.#emit({ type: 'approval.resolved', data: { approvalId, decision: decision.decision } });
  }

  async respondQuestion(questionId: string, answers: QuestionAnswers | undefined): Promise<void> {
    const q = this.#questions.get(questionId);
    if (!q) throw new BizziError('not_found', `no pending question ${questionId}`);
    let response: acp.CreateElicitationResponse;
    if (answers === undefined) response = { action: 'decline' };
    else {
      try {
        response = { action: 'accept', content: formContent(q.fields, answers) };
      } catch (e) {
        throw new BizziError('bad_request', errMessage(e));
      }
    }
    this.#questions.delete(questionId);
    q.resolve(response);
    this.#emit({ type: 'question.resolved', data: answers === undefined ? { questionId, cancelled: true } : { questionId, answers } });
  }

  async set(opts: { model?: string; permissionMode?: string; effort?: string }): Promise<void> {
    this.#assertAlive();
    try {
      if (opts.model !== undefined) await this.#setSetting('model', opts.model);
      if (opts.effort !== undefined) await this.#setSetting('thought_level', opts.effort);
      if (opts.permissionMode !== undefined) await this.#setSetting('mode', opts.permissionMode);
    } catch (e) {
      if (e instanceof BizziError) throw e;
      throw new BizziError('internal', `${this.#label}: ${errMessage(e)}`);
    } finally {
      const info = this.#settingsInfo(false);
      if (Object.keys(info).length) this.#emit({ type: 'session.info', data: info });
    }
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#turn) this.#finishTurn('interrupted');
    this.#cancelApprovals('session stopped');
    this.#cancelQuestions();
    if (!this.#failed && this.#agentSessionId && this.#init?.agentCapabilities?.sessionCapabilities?.close) {
      // Lets the agent save the conversation and stop its background work before the process goes.
      await this.#proc.connection.agent
        .request('session/close', { sessionId: this.#agentSessionId }, { cancellationSignal: AbortSignal.timeout(3000) })
        .catch((e: unknown) => this.#logger.log('debug', 'session/close failed', { err: errMessage(e) }));
    }
    await this.#proc.kill();
    if (!this.#failed) this.#emit({ type: 'session.status', data: { status: 'ended' } });
  }

  // ---- turns

  #prompt(prompt: acp.ContentBlock[], seq: number): void {
    this.#proc.connection.agent.request('session/prompt', { sessionId: this.#agentSessionId!, prompt }).then(
      (res) => this.#onPromptDone(seq, res),
      (err: unknown) => this.#onPromptFailed(seq, err),
    );
  }

  #onPromptDone(seq: number, res: acp.PromptResponse): void {
    const turn = this.#turn;
    if (!turn || turn.agent) return;
    if (res.usage) turn.usage = addUsage(turn.usage, toUsage(res.usage));
    // An earlier prompt answered because a steer superseded it: the turn goes on.
    if (seq !== turn.promptSeq) return;
    this.#finishTurn(stopReasonFor(res.stopReason, turn.interruptRequested));
  }

  #onPromptFailed(seq: number, err: unknown): void {
    const turn = this.#turn;
    if (!turn || turn.agent || seq !== turn.promptSeq) return;
    if (this.#stopped) return;
    if (turn.interruptRequested) return this.#finishTurn('interrupted');
    if (this.#proc.exitInfo) return; // #onExit reports it, with the exit details
    if (this.#proc.connection.signal.aborted) {
      // The connection closed first; the process exit follows and #onExit reports it.
      void Promise.race([this.#proc.exited, new Promise((r) => setTimeout(r, 2000))]).then(() => {
        if (this.#turn === turn) this.#finishTurn('error', errMessage(err));
      });
      return;
    }
    this.#finishTurn('error', errMessage(err));
  }

  /** A turn the agent started on its own (a background task or subagent woke it up). */
  #ensureTurn(): ActiveTurn {
    if (this.#turn) return this.#turn;
    const turn: ActiveTurn = { turnId: newId('t'), promptSeq: -1, agent: true, interruptRequested: false };
    this.#turn = turn;
    this.#emit({ type: 'turn.started', data: { turnId: turn.turnId, input: [], agent: true } });
    return turn;
  }

  /** Agent-started turns end after a quiet spell with nothing left open. */
  #armQuiet(turn: ActiveTurn): void {
    if (!turn.agent) return;
    this.#clearQuiet(turn);
    turn.quietTimer = setTimeout(() => {
      if (this.#turn !== turn) return;
      const openTools = [...this.#tools.values()].some((t) => !t.done);
      if (openTools || this.#approvals.size > 0 || this.#questions.size > 0) return this.#armQuiet(turn);
      this.#finishTurn('end_turn');
    }, this.#cfg.agentTurnQuietMs ?? 3000);
  }

  #clearQuiet(turn: ActiveTurn): void {
    if (turn.quietTimer) clearTimeout(turn.quietTimer);
    turn.quietTimer = undefined;
  }

  #finishTurn(stopReason: StopReason, error?: string): void {
    const turn = this.#turn;
    if (!turn) return;
    this.#turn = undefined;
    if (turn.interruptTimer) clearTimeout(turn.interruptTimer);
    this.#clearQuiet(turn);
    this.#flushText();
    for (const [toolId, t] of this.#tools) {
      if (t.done) continue;
      t.done = true;
      this.#emit({ type: 'tool.completed', data: { toolId, status: t.denied ? 'denied' : 'cancelled' } });
    }
    this.#tools.clear();
    this.#cancelApprovals(stopReason === 'interrupted' ? 'interrupted' : 'turn ended');
    this.#cancelQuestions();
    let usage = turn.usage;
    if (usage && this.#contextWindow) usage = { ...usage, contextWindow: this.#contextWindow };
    if (usage) {
      this.#total = addUsage(this.#total, usage);
      this.#emit({ type: 'usage.updated', data: this.#total });
    }
    this.#emit({
      type: 'turn.completed',
      data: { turnId: turn.turnId, stopReason, ...(usage ? { usage } : {}), ...(error ? { error } : {}) },
    });
  }

  // ---- agent → client

  #onUpdate(n: acp.SessionNotification): void {
    if (this.#stopped || this.#failed) return;
    if (this.#agentSessionId && n.sessionId !== this.#agentSessionId) {
      this.#logger.log('debug', 'ignoring update for another session', { sessionId: n.sessionId });
      return;
    }
    const u = n.update;
    if (this.#replaying) return;
    if (ACTIVITY.has(u.sessionUpdate)) {
      if (!this.#ready) return;
      this.#armQuiet(this.#ensureTurn());
    }
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        return this.#onText('message', contentText(u.content), u.messageId ?? undefined);
      case 'agent_thought_chunk':
        return this.#onText('reasoning', contentText(u.content), u.messageId ?? undefined);
      case 'user_message_chunk':
        // The agent echoing bizzi's own prompt.
        return;
      case 'tool_call':
        return this.#onToolCall(u);
      case 'tool_call_update':
        return this.#onToolCallUpdate(u);
      case 'plan':
        this.#emit({ type: 'plan.updated', data: { items: planItems(u.entries) } });
        return;
      case 'plan_update':
        if (u.plan.type === 'items') this.#emit({ type: 'plan.updated', data: { items: planItems(u.plan.entries) } });
        else this.#raw(u);
        return;
      case 'plan_removed':
        this.#emit({ type: 'plan.updated', data: { items: [] } });
        return;
      case 'available_commands_update': {
        const commands = u.availableCommands.map((c) => (c.description ? { name: c.name, description: c.description } : { name: c.name }));
        const key = JSON.stringify(commands);
        if (key === this.#commandsKey) return;
        this.#commandsKey = key;
        this.#emit({ type: 'session.info', data: { commands } });
        return;
      }
      case 'current_mode_update':
        if (this.#modes) this.#modes = { ...this.#modes, currentModeId: u.currentModeId };
        this.#emitSettings();
        return;
      case 'config_option_update':
        this.#setConfigOptions(u.configOptions);
        this.#emitSettings();
        return;
      case 'session_info_update':
        if (u.title) this.#emit({ type: 'session.info', data: { title: u.title } });
        return;
      case 'usage_update':
        this.#contextWindow = u.size;
        if (u.size > 0) this.#emit({ type: 'context.updated', data: { used: u.used, window: u.size } });
        return;
      case 'compaction_update':
        if (u.status === 'completed') this.#emit({ type: 'context.compacted', data: {} });
        else if (u.status === 'in_progress') this.#emit({ type: 'context.compacting', data: { state: 'started' } });
        else if (u.status === 'failed') this.#emit({ type: 'context.compacting', data: { state: 'failed', ...(u.error ? { error: u.error } : {}) } });
        else if (u.status === 'cancelled') this.#emit({ type: 'context.compacting', data: { state: 'cancelled' } });
        return;
      case 'notice':
        if (u.severity === 'error' || u.severity === 'warning') {
          this.#emit({ type: 'error', data: { message: u.description ? `${u.title}: ${u.description}` : u.title } });
        } else this.#raw(u);
        return;
      default:
        this.#raw(u);
    }
  }

  #raw(payload: unknown): void {
    this.#emit({ type: 'agent.raw', data: { agent: this.#cfg.preset.agent, payload } });
  }

  #emitSettings(): void {
    if (!this.#ready) return;
    const info = this.#settingsInfo(false);
    if (Object.keys(info).length) this.#emit({ type: 'session.info', data: info });
  }

  #onText(kind: 'message' | 'reasoning', text: string, acpId: string | undefined): void {
    if (!text) return;
    if (kind === 'message') this.#flushReasoning();
    else this.#flushMessage();
    let seg = kind === 'message' ? this.#message : this.#reasoning;
    if (seg && acpId && seg.acpId && seg.acpId !== acpId) {
      if (kind === 'message') this.#flushMessage();
      else this.#flushReasoning();
      seg = undefined;
    }
    if (!seg) {
      seg = { id: newId('msg'), text: '', ...(acpId ? { acpId } : {}) };
      if (kind === 'message') this.#message = seg;
      else this.#reasoning = seg;
    }
    seg.text += text;
    if (kind === 'message') this.#emit({ type: 'message.delta', data: { messageId: seg.id, role: 'assistant', text } });
    else this.#emit({ type: 'reasoning.delta', data: { messageId: seg.id, text } });
  }

  #flushMessage(): void {
    const m = this.#message;
    this.#message = undefined;
    if (m?.text) this.#emit({ type: 'message.completed', data: { messageId: m.id, role: 'assistant', text: m.text } });
  }

  #flushReasoning(): void {
    const r = this.#reasoning;
    this.#reasoning = undefined;
    if (r?.text) this.#emit({ type: 'reasoning.completed', data: { messageId: r.id, text: r.text } });
  }

  #flushText(): void {
    this.#flushReasoning();
    this.#flushMessage();
  }

  #startTool(
    toolCallId: string,
    f: { kind?: acp.ToolKind | null; name?: string | null; title?: string | null; rawInput?: unknown; locations?: acp.ToolCallLocation[] | null },
  ): ToolState {
    this.#flushText();
    const title = toolTitle(f, this.#cwd);
    const t: ToolState = { kind: f.kind, name: f.name, title, rawInput: f.rawInput, locations: f.locations, done: false, denied: false };
    this.#tools.set(toolCallId, t);
    const kind: ToolKind = toolKindFor(f.kind, f.name);
    const input = toolInput(f.kind, f.rawInput, f.title ?? undefined, f.locations);
    this.#emit({
      type: 'tool.started',
      data: { toolId: toolCallId, kind, name: f.name || f.kind || 'tool', title, ...(input !== undefined ? { input } : {}) },
    });
    return t;
  }

  #onToolCall(u: acp.ToolCall): void {
    const existing = this.#tools.get(u.toolCallId);
    const t = existing ?? this.#startTool(u.toolCallId, u);
    if (u.status === 'completed' || u.status === 'failed') this.#completeTool(u.toolCallId, t, u.status, u.content, u.rawOutput);
  }

  #onToolCallUpdate(u: acp.ToolCallUpdate): void {
    let t = this.#tools.get(u.toolCallId);
    if (!t) t = this.#startTool(u.toolCallId, u);
    if (u.kind) t.kind = u.kind;
    if (u.title) t.title = toolTitle({ ...u, kind: u.kind ?? t.kind }, this.#cwd);
    if (u.rawInput !== undefined) t.rawInput = u.rawInput;
    if (u.locations) t.locations = u.locations;
    if (u.status === 'completed' || u.status === 'failed') this.#completeTool(u.toolCallId, t, u.status, u.content, u.rawOutput);
  }

  #completeTool(toolId: string, t: ToolState, status: 'completed' | 'failed', content: acp.ToolCallContent[] | null | undefined, rawOutput: unknown): void {
    if (t.done) return;
    t.done = true;
    for (const d of toolDiffs(content)) {
      this.#emit({ type: 'file.changed', data: { path: d.path, change: d.oldText == null ? 'created' : 'modified', diff: unifiedDiff(d) } });
    }
    const output = toolOutputText(content, rawOutput);
    if (status === 'completed') {
      this.#emit({ type: 'tool.completed', data: { toolId, status: 'ok', ...(output ? { output } : {}) } });
    } else {
      this.#emit({
        type: 'tool.completed',
        data: { toolId, status: t.denied ? 'denied' : 'error', ...(output ? { output } : {}), error: output?.split('\n')[0]?.slice(0, 300) || 'tool call failed' },
      });
    }
  }

  #onPermission(params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    if (this.#stopped || this.#failed || !this.#ready) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    const turn = this.#ensureTurn();
    if (turn.interruptRequested) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    this.#armQuiet(turn);
    const tc = params.toolCall;
    if (!this.#tools.has(tc.toolCallId)) this.#startTool(tc.toolCallId, tc);
    else this.#flushText();
    const known = this.#tools.get(tc.toolCallId)!;
    const kind = tc.kind ?? known.kind;
    const title = tc.title ? toolTitle({ ...tc, kind }, this.#cwd) : known.title || tc.name || 'tool';
    const approvalId = newId('ap');
    const options: ApprovalDecisionKind[] = approvalOptions(params.options);
    return new Promise<acp.RequestPermissionResponse>((resolve) => {
      this.#approvals.set(approvalId, { toolCallId: tc.toolCallId, options: params.options, resolve });
      signal.addEventListener(
        'abort',
        () => {
          // The agent withdrew it (answered elsewhere, or its prompt ended).
          if (!this.#approvals.delete(approvalId)) return;
          resolve({ outcome: { outcome: 'cancelled' } });
          this.#emit({ type: 'approval.resolved', data: { approvalId, decision: 'cancelled', by: 'agent' } });
        },
        { once: true },
      );
      const input = toolInput(kind, tc.rawInput ?? known.rawInput, title, tc.locations ?? known.locations);
      this.#emit({
        type: 'approval.requested',
        data: {
          approvalId,
          toolId: tc.toolCallId,
          kind: approvalKindFor(kind, tc.name ?? known.name),
          title,
          description: params.options.map((o) => o.name).join(' · '),
          ...(input !== undefined ? { input } : {}),
          editable: false,
          options,
        },
      });
    });
  }

  #onElicitation(params: acp.CreateElicitationRequest, signal: AbortSignal): Promise<acp.CreateElicitationResponse> {
    if (this.#stopped || this.#failed || !this.#ready) return Promise.resolve({ action: 'cancel' });
    const scoped = (params as { sessionId?: unknown }).sessionId;
    if (typeof scoped === 'string' && scoped !== this.#agentSessionId) return Promise.resolve({ action: 'cancel' });
    if (params.mode !== 'form') {
      this.#logger.log('info', 'declining a non-form elicitation', { mode: params.mode });
      return Promise.resolve({ action: 'decline' });
    }
    const turn = this.#ensureTurn();
    if (turn.interruptRequested) return Promise.resolve({ action: 'cancel' });
    this.#armQuiet(turn);
    this.#flushText();
    const { questions, fields } = formQuestions((params as { requestedSchema: acp.ElicitationSchema }).requestedSchema);
    const questionId = newId('q');
    return new Promise<acp.CreateElicitationResponse>((resolve) => {
      this.#questions.set(questionId, { fields, resolve });
      signal.addEventListener(
        'abort',
        () => {
          if (!this.#questions.delete(questionId)) return;
          resolve({ action: 'cancel' });
          this.#emit({ type: 'question.resolved', data: { questionId, cancelled: true, by: 'agent' } });
        },
        { once: true },
      );
      const first = questions[0];
      const text = params.message || first?.text || 'The agent has a question';
      this.#emit({
        type: 'question.asked',
        data: { questionId, text, ...(first?.options ? { options: first.options.map((o) => o.label) } : {}), questions },
      });
    });
  }

  #cancelApprovals(why: string): void {
    for (const [approvalId, p] of this.#approvals) {
      this.#approvals.delete(approvalId);
      p.resolve({ outcome: { outcome: 'cancelled' } });
      this.#emit({ type: 'approval.resolved', data: { approvalId, decision: 'cancelled', by: 'bizzi' } });
      this.#logger.log('debug', 'approval cancelled', { approvalId, why });
    }
  }

  #cancelQuestions(): void {
    for (const [questionId, q] of this.#questions) {
      this.#questions.delete(questionId);
      q.resolve({ action: 'cancel' });
      this.#emit({ type: 'question.resolved', data: { questionId, cancelled: true, by: 'bizzi' } });
    }
  }

  // ---- lifecycle

  #assertAlive(): void {
    if (this.#failed) throw new BizziError('agent_unavailable', this.#failed);
    if (this.#stopped || !this.#ready) throw new BizziError('agent_unavailable', `${this.#label} session is not running`);
  }

  #onExit(): void {
    if (this.#stopped || !this.#ready) return;
    const msg = this.#proc.describeExit();
    this.#failed = msg;
    this.#emit({ type: 'error', data: { message: msg, code: 'process_exited', fatal: true } });
    if (this.#turn) this.#finishTurn('error', msg);
    this.#cancelApprovals('agent exited');
    this.#cancelQuestions();
    this.#emit({ type: 'session.status', data: { status: 'failed', reason: msg } });
  }
}
