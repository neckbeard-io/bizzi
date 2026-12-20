import { splitCards } from '@bizzi/protocol';
import type {
  AgentKind,
  ApprovalResolution,
  ContextUsage,
  ApprovalRequest,
  InputBlock,
  PlanItem,
  QuestionAnswers,
  QuestionItem as QuestionSpec,
  ReplyCard,
  SessionEvent,
  SessionEventMap,
  SessionStatus,
  StopReason,
  ToolKind,
  Usage,
} from '@bizzi/protocol';

interface ItemBase {
  /** Unique within the timeline (prefixed by kind). */
  id: string;
  /** seq of the event that created the item. */
  seq: number;
  ts: string;
  turnId: string | null;
}

export interface TurnItem extends ItemBase {
  kind: 'turn';
  input: InputBlock[];
  /** The agent started this turn on its own (`turn.started.agent`); there is no prompt. */
  agent?: true;
  /** bizzi sent this input itself (`turn.started.auto`: continuing after a restart), not the user. */
  auto?: true;
}

/** Input steered into the in-flight turn (`turn.steered`). */
export interface SteerItem extends ItemBase {
  kind: 'steer';
  input: InputBlock[];
  steerId?: string;
  /** When the agent's model took it in (`turn.steer.delivered`), on agents with `steerReceipts`. */
  deliveredAt?: string;
}

/**
 * Whether the agent has read a steered message:
 * 'read' — the model took it in; 'waiting' — its turn still runs and it hasn't yet;
 * 'unread' — the turn ended before the agent took it in; 'sent' — the agent doesn't report it.
 */
export type SteerState = 'read' | 'waiting' | 'unread' | 'sent';

export function steerState(item: SteerItem, tl: Pick<Timeline, 'activeTurnId'>, receipts: boolean): SteerState {
  if (item.deliveredAt) return 'read';
  if (!receipts || !item.steerId) return 'sent';
  return tl.activeTurnId === item.turnId ? 'waiting' : 'unread';
}

/**
 * The running turn was started with this input. A send the client gave up on (the request timed out while the
 * machine slept, or a retry was refused because a turn is already running) can still have reached the agent:
 * when this holds, the message went through after all. Images are compared by count, text exactly.
 */
export function activeTurnHasInput(tl: Timeline | undefined, input: readonly InputBlock[]): boolean {
  const item = tl?.activeTurnId ? tl.items[`turn:${tl.activeTurnId}`] : undefined;
  if (!item || item.kind !== 'turn' || item.agent || item.auto) return false;
  const shape = (blocks: readonly InputBlock[]): string =>
    JSON.stringify(blocks.map((b) => (b.type === 'image' ? 'image' : b.type === 'text' ? b.text : `file:${b.path}`)));
  return shape(item.input) === shape(input);
}

/** Steered messages of the running turn the agent hasn't read yet (item ids, oldest first). */
export function waitingSteers(tl: Timeline | undefined): string[] {
  if (!tl?.activeTurnId) return [];
  const out: string[] = [];
  for (let i = tl.order.length - 1; i >= 0; i--) {
    const item = tl.items[tl.order[i]!];
    if (!item) continue;
    if (item.kind === 'turn' && item.turnId === tl.activeTurnId) break;
    if (item.kind === 'steer' && item.turnId === tl.activeTurnId && item.steerId && !item.deliveredAt) out.unshift(item.id);
  }
  return out;
}

export interface TurnEndItem extends ItemBase {
  kind: 'turn-end';
  stopReason: StopReason;
  usage?: Usage;
  error?: string;
  /** ms between turn.started and turn.completed, when both were seen. */
  durationMs?: number;
}

export interface MessageItem extends ItemBase {
  kind: 'message';
  messageId: string;
  role: 'assistant' | 'user' | 'system';
  text: string;
  streaming: boolean;
  /** Set when a subagent started by that tool call sent or received this message (a `user` one is its prompt). */
  parentToolId?: string;
  /** The cards the agent marked in this reply (spec §11.4). */
  cards?: ReplyCard[];
}

export interface ReasoningItem extends ItemBase {
  kind: 'reasoning';
  messageId: string;
  text: string;
  streaming: boolean;
  summary: boolean;
  /** Set when the reasoning is a subagent's, started by that tool call. */
  parentToolId?: string;
}

export type ToolStatus = 'running' | 'ok' | 'error' | 'denied' | 'cancelled';

export interface ToolItem extends ItemBase {
  kind: 'tool';
  toolId: string;
  toolKind: ToolKind;
  name: string;
  title: string;
  input?: unknown;
  parentToolId?: string;
  output: string;
  progress?: string;
  status: ToolStatus;
  error?: string;
  /** Pending approval for this tool, if any. */
  approvalId?: string;
}

export interface ApprovalItem extends ItemBase {
  kind: 'approval';
  approvalId: string;
  request: ApprovalRequest;
  status: 'pending' | 'resolved' | 'expired';
  decision?: ApprovalResolution;
  by?: string;
  /** by 'parent': the parent session that answered (spec §12.5). */
  bySessionId?: string;
}

export interface QuestionItem extends ItemBase {
  kind: 'question';
  questionId: string;
  /** Summary of the first question (simple clients). */
  text: string;
  options?: string[];
  /** The full form, when the agent sent one. Use `questionSpecs()` to always get a form. */
  questions?: QuestionSpec[];
  status: 'pending' | 'answered' | 'cancelled';
  answers?: QuestionAnswers;
  /** 'user' or 'parent' on helpers whose parent may answer (spec §12.5). */
  by?: string;
  bySessionId?: string;
}

export interface FileChangeItem extends ItemBase {
  kind: 'file';
  path: string;
  change: 'created' | 'modified' | 'deleted';
  diff?: string;
}

export interface ErrorItem extends ItemBase {
  kind: 'error';
  message: string;
  code?: string;
  fatal: boolean;
}

export interface StatusItem extends ItemBase {
  kind: 'status';
  status: SessionStatus;
  reason?: string;
}

export interface SubagentItem extends ItemBase {
  kind: 'subagent';
  subagentId: string;
  name?: string;
  description?: string;
  parentToolId?: string;
  status: 'running' | 'ok' | 'error' | 'cancelled';
}

/** The agent process was replaced at a safe point (updates.md §5); rendered as a divider "restarted on <version>". */
export interface RestartItem extends ItemBase {
  kind: 'restart';
  state: 'restarting' | 'ok' | 'failed';
  fromVersion?: string;
  toVersion?: string;
  reason?: string;
  error?: string;
  /** `failed`: the new version didn't start and the session resumed on this previous version. */
  fallbackVersion?: string;
}

/**
 * The agent compacting its context (usage.md §1.2): `compacting` while it runs (`context.compacting`),
 * `done` once compacted (`context.compacted`), `failed` / `cancelled` when it stopped without finishing.
 */
export interface CompactItem extends ItemBase {
  kind: 'compact';
  state: 'compacting' | 'done' | 'failed' | 'cancelled';
  before?: number;
  after?: number;
  error?: string;
}

/** `/clear`: the agent starts a fresh conversation from here (`context.cleared`). */
export interface ClearedItem extends ItemBase {
  kind: 'cleared';
}

/**
 * Where a resumed conversation's earlier history (`history.imported`) begins and ends. The entries in
 * between are ordinary turn, message and tool items with ids starting `hist:`.
 */
export interface ImportedItem extends ItemBase {
  kind: 'imported';
  edge: 'start' | 'end';
  agent: AgentKind;
  /** start only: earlier entries left out of the import. */
  omitted?: number;
}

export interface RawItem extends ItemBase {
  kind: 'raw';
  agent: AgentKind;
  payload: unknown;
}

export type TimelineItem =
  | TurnItem
  | SteerItem
  | TurnEndItem
  | MessageItem
  | ReasoningItem
  | ToolItem
  | ApprovalItem
  | QuestionItem
  | FileChangeItem
  | ErrorItem
  | StatusItem
  | SubagentItem
  | RestartItem
  | CompactItem
  | ClearedItem
  | ImportedItem
  | RawItem;

export type TimelineItemKind = TimelineItem['kind'];

export interface FileChange {
  path: string;
  change: 'created' | 'modified' | 'deleted';
  diff?: string;
  seq: number;
}

export type SessionInfoPatch = SessionEventMap['session.info'];

export type SessionPrompt = NonNullable<SessionEventMap['session.status']['prompt']>;

/** Login flow state of an `agent.login` session (from `login.prompt` / `login.completed`). */
export interface LoginState {
  urls: readonly string[];
  codes: readonly string[];
  callbackPort?: number;
  awaitingCodeInput?: boolean;
  result: { ok: boolean; account?: string; message?: string } | null;
}

/**
 * Per-session view model built from session events. Immutable: every reduction returns a new object,
 * and only the items that changed get new identities (so a delta re-renders one row).
 */
export interface Timeline {
  sessionId: string;
  /** Item ids in display order. Replaced only when items are added. */
  order: readonly string[];
  items: Readonly<Record<string, TimelineItem>>;
  lastSeq: number;
  /** Seq of the latest `turn.completed` seen on the channel (0 before one). */
  doneSeq: number;
  /** Status derived from the session's own events (null until one is seen). */
  status: SessionStatus | null;
  statusReason?: string;
  /** What produced the current status (`session.status.source`, e.g. 'osc7501', 'detector:claude-permission'). */
  statusSource?: string;
  /** What the session waits on (approval / input / login), null when it doesn't wait. */
  prompt: SessionPrompt | null;
  info: SessionInfoPatch;
  activeTurnId: string | null;
  plan: readonly PlanItem[] | null;
  /** Latest usage snapshot (usage.updated or the last turn's usage). */
  usage: Usage | null;
  pendingApprovals: readonly string[];
  pendingQuestions: readonly string[];
  /** Latest change per path. */
  files: Readonly<Record<string, FileChange>>;
  terminalExit: { exitCode: number | null; signal?: string } | null;
  login: LoginState | null;
  /** Latest context-window occupancy (`context.updated`); null = "context unknown". */
  context: ContextUsage | null;
  /** Version the agent process runs on after the last successful restart (`session.restarted`). */
  agentVersion?: string;
  /** Item id of a restart still in progress. */
  restartItemId: string | null;
  /** Item id of a context compaction still in progress. */
  compactItemId: string | null;
}

export function emptyTimeline(sessionId: string): Timeline {
  return {
    sessionId,
    order: [],
    items: {},
    lastSeq: 0,
    doneSeq: 0,
    status: null,
    prompt: null,
    info: {},
    activeTurnId: null,
    plan: null,
    usage: null,
    pendingApprovals: [],
    pendingQuestions: [],
    files: {},
    terminalExit: null,
    login: null,
    context: null,
    restartItemId: null,
    compactItemId: null,
  };
}

function union(a: readonly string[], b: readonly string[]): readonly string[] {
  if (b.every((x) => a.includes(x))) return a;
  return [...a, ...b.filter((x) => !a.includes(x))];
}

/** Copy-on-write draft used for one batch of events. */
class Draft {
  tl: Timeline;
  private order: string[] | null = null;
  private items: Record<string, TimelineItem> | null = null;
  private files: Record<string, FileChange> | null = null;
  private turnStarts = new Map<string, number>();

  constructor(tl: Timeline) {
    this.tl = { ...tl };
  }

  ids(): readonly string[] {
    return this.order ?? this.tl.order;
  }

  get(id: string): TimelineItem | undefined {
    return (this.items ?? this.tl.items)[id];
  }

  put(item: TimelineItem): void {
    if (!this.items) this.items = { ...this.tl.items };
    if (!(item.id in this.items)) {
      if (!this.order) this.order = [...this.tl.order];
      this.order.push(item.id);
    }
    this.items[item.id] = item;
  }

  setFile(fc: FileChange): void {
    if (!this.files) this.files = { ...this.tl.files };
    this.files[fc.path] = fc;
  }

  turnStarted(turnId: string, ts: string): void {
    const t = Date.parse(ts);
    if (!Number.isNaN(t)) this.turnStarts.set(turnId, t);
  }

  turnStart(turnId: string): number | undefined {
    const known = this.turnStarts.get(turnId);
    if (known !== undefined) return known;
    const item = this.get(`turn:${turnId}`);
    if (!item) return undefined;
    const t = Date.parse(item.ts);
    return Number.isNaN(t) ? undefined : t;
  }

  finish(): Timeline {
    if (this.order) this.tl.order = this.order;
    if (this.items) this.tl.items = this.items;
    if (this.files) this.tl.files = this.files;
    return this.tl;
  }
}

function without(list: readonly string[], id: string): readonly string[] {
  const i = list.indexOf(id);
  if (i < 0) return list;
  return [...list.slice(0, i), ...list.slice(i + 1)];
}

function withItem(list: readonly string[], id: string): readonly string[] {
  return list.includes(id) ? list : [...list, id];
}

/** Apply a batch of session events (in seq order). Events at or below `lastSeq` are ignored. */
export function reduceTimeline(tl: Timeline, events: readonly SessionEvent[]): Timeline {
  if (!events.some((ev) => ev.seq > tl.lastSeq)) return tl;
  const d = new Draft(tl);
  for (const ev of events) {
    if (ev.seq <= d.tl.lastSeq) continue;
    applyEvent(d, ev);
    d.tl.lastSeq = ev.seq;
  }
  return d.finish();
}

function base(d: Draft, id: string, ev: SessionEvent): ItemBase {
  return { id, seq: ev.seq, ts: ev.ts, turnId: d.tl.activeTurnId };
}

function applyEvent(d: Draft, ev: SessionEvent): void {
  const tl = d.tl;
  switch (ev.type) {
    case 'session.status': {
      tl.status = ev.data.status;
      tl.statusReason = ev.data.reason;
      tl.statusSource = ev.data.source;
      tl.prompt =
        ev.data.prompt ?? (ev.data.status === 'waiting_approval' ? 'approval' : ev.data.status === 'waiting_input' ? 'input' : null);
      if (ev.data.status === 'failed' || ev.data.status === 'ended' || ev.data.status === 'paused') {
        const item: StatusItem = { ...base(d, `status:${ev.seq}`, ev), kind: 'status', status: ev.data.status };
        if (ev.data.reason !== undefined) item.reason = ev.data.reason;
        d.put(item);
      }
      return;
    }
    case 'session.info': {
      tl.info = { ...tl.info, ...ev.data };
      return;
    }
    case 'turn.started': {
      // One turn runs at a time: a tool still marked running belongs to work that ended unrecorded.
      // (Subagents can outlive their turn in the background; they end with the agent process.)
      cancelRunning(d, false);
      tl.activeTurnId = ev.data.turnId;
      tl.status = 'running';
      tl.prompt = null;
      d.turnStarted(ev.data.turnId, ev.ts);
      const turn: TurnItem = { ...base(d, `turn:${ev.data.turnId}`, ev), turnId: ev.data.turnId, kind: 'turn', input: ev.data.input };
      if (ev.data.agent) turn.agent = true;
      if (ev.data.auto) turn.auto = true;
      d.put(turn);
      // A new turn answers any open question (agents without question.respond take answers as input).
      for (const qid of tl.pendingQuestions) {
        const q = d.get(`q:${qid}`);
        if (q && q.kind === 'question') d.put({ ...q, status: 'answered' });
      }
      tl.pendingQuestions = [];
      return;
    }
    case 'turn.steered': {
      const { steerId } = ev.data;
      const item: SteerItem = { ...base(d, steerId ? `steer:${steerId}` : `steer:${ev.seq}`, ev), turnId: ev.data.turnId, kind: 'steer', input: ev.data.input };
      if (steerId) item.steerId = steerId;
      d.put(item);
      return;
    }
    case 'turn.steer.delivered': {
      const item = d.get(`steer:${ev.data.steerId}`);
      if (item?.kind === 'steer' && !item.deliveredAt) d.put({ ...item, deliveredAt: ev.ts });
      return;
    }
    case 'turn.completed': {
      const { turnId, stopReason } = ev.data;
      const start = d.turnStart(turnId);
      const end = Date.parse(ev.ts);
      const item: TurnEndItem = { ...base(d, `end:${turnId}`, ev), turnId, kind: 'turn-end', stopReason };
      if (ev.data.usage) item.usage = ev.data.usage;
      if (ev.data.error !== undefined) item.error = ev.data.error;
      if (start !== undefined && !Number.isNaN(end)) item.durationMs = Math.max(0, end - start);
      d.put(item);
      if (ev.data.usage) tl.usage = { ...tl.usage, ...ev.data.usage };
      finalizeTurn(d, turnId, stopReason);
      if (tl.activeTurnId === turnId) tl.activeTurnId = null;
      tl.doneSeq = ev.seq;
      tl.status = 'idle';
      tl.prompt = null;
      return;
    }
    case 'message.delta': {
      const id = `msg:${ev.data.messageId}`;
      const prev = d.get(id);
      if (prev && prev.kind === 'message') {
        if (!prev.streaming) return; // late delta after completion
        d.put({ ...prev, text: prev.text + ev.data.text });
      } else {
        const item: MessageItem = { ...base(d, id, ev), kind: 'message', messageId: ev.data.messageId, role: 'assistant', text: ev.data.text, streaming: true };
        if (ev.data.parentToolId !== undefined) item.parentToolId = ev.data.parentToolId;
        d.put(item);
      }
      return;
    }
    case 'message.completed': {
      const id = `msg:${ev.data.messageId}`;
      const prev = d.get(id);
      const item: MessageItem =
        prev && prev.kind === 'message'
          ? { ...prev, role: ev.data.role, text: ev.data.text, streaming: false }
          : { ...base(d, id, ev), kind: 'message', messageId: ev.data.messageId, role: ev.data.role, text: ev.data.text, streaming: false };
      if (ev.data.parentToolId !== undefined) item.parentToolId = ev.data.parentToolId;
      if (ev.data.cards) item.cards = ev.data.cards;
      d.put(item);
      return;
    }
    case 'reasoning.delta': {
      const id = `rsn:${ev.data.messageId}`;
      const prev = d.get(id);
      if (prev && prev.kind === 'reasoning') {
        if (!prev.streaming) return;
        d.put({ ...prev, text: prev.text + ev.data.text });
      } else {
        const item: ReasoningItem = { ...base(d, id, ev), kind: 'reasoning', messageId: ev.data.messageId, text: ev.data.text, streaming: true, summary: false };
        if (ev.data.parentToolId !== undefined) item.parentToolId = ev.data.parentToolId;
        d.put(item);
      }
      return;
    }
    case 'reasoning.completed': {
      const id = `rsn:${ev.data.messageId}`;
      const prev = d.get(id);
      const summary = ev.data.summary ?? false;
      const item: ReasoningItem =
        prev && prev.kind === 'reasoning'
          ? { ...prev, text: ev.data.text, streaming: false, summary }
          : { ...base(d, id, ev), kind: 'reasoning', messageId: ev.data.messageId, text: ev.data.text, streaming: false, summary };
      if (ev.data.parentToolId !== undefined) item.parentToolId = ev.data.parentToolId;
      d.put(item);
      return;
    }
    case 'tool.started': {
      const id = `tool:${ev.data.toolId}`;
      const prev = d.get(id);
      const item: ToolItem = {
        ...(prev && prev.kind === 'tool' ? prev : base(d, id, ev)),
        kind: 'tool',
        toolId: ev.data.toolId,
        toolKind: ev.data.kind,
        name: ev.data.name,
        title: ev.data.title,
        output: prev && prev.kind === 'tool' ? prev.output : '',
        status: prev && prev.kind === 'tool' ? prev.status : 'running',
      };
      if (ev.data.input !== undefined) item.input = ev.data.input;
      if (ev.data.parentToolId !== undefined) item.parentToolId = ev.data.parentToolId;
      d.put(item);
      return;
    }
    case 'tool.updated': {
      const prev = toolOrPlaceholder(d, ev.data.toolId, ev);
      const next: ToolItem = { ...prev };
      // `output` on tool.updated is an incremental chunk.
      if (ev.data.output !== undefined) next.output = prev.output + ev.data.output;
      if (ev.data.progress !== undefined) next.progress = ev.data.progress;
      d.put(next);
      return;
    }
    case 'tool.completed': {
      const prev = toolOrPlaceholder(d, ev.data.toolId, ev);
      const next: ToolItem = { ...prev, status: ev.data.status };
      // `output` on tool.completed is the final, full output when present.
      if (ev.data.output !== undefined) next.output = ev.data.output;
      if (ev.data.error !== undefined) next.error = ev.data.error;
      delete next.progress;
      delete next.approvalId;
      d.put(next);
      return;
    }
    case 'file.changed': {
      const item: FileChangeItem = { ...base(d, `file:${ev.seq}`, ev), kind: 'file', path: ev.data.path, change: ev.data.change };
      if (ev.data.diff !== undefined) item.diff = ev.data.diff;
      d.put(item);
      const fc: FileChange = { path: ev.data.path, change: ev.data.change, seq: ev.seq };
      if (ev.data.diff !== undefined) fc.diff = ev.data.diff;
      d.setFile(fc);
      return;
    }
    case 'plan.updated': {
      tl.plan = ev.data.items;
      return;
    }
    case 'approval.requested': {
      const id = `ap:${ev.data.approvalId}`;
      d.put({ ...base(d, id, ev), kind: 'approval', approvalId: ev.data.approvalId, request: ev.data, status: 'pending' });
      tl.pendingApprovals = withItem(tl.pendingApprovals, ev.data.approvalId);
      tl.status = 'waiting_approval';
      tl.prompt = 'approval';
      if (ev.data.toolId) {
        const tool = d.get(`tool:${ev.data.toolId}`);
        if (tool && tool.kind === 'tool') d.put({ ...tool, approvalId: ev.data.approvalId });
      }
      return;
    }
    case 'approval.resolved': {
      const id = `ap:${ev.data.approvalId}`;
      const prev = d.get(id);
      if (prev && prev.kind === 'approval') {
        const next: ApprovalItem = { ...prev, status: 'resolved', decision: ev.data.decision };
        if (ev.data.by !== undefined) next.by = ev.data.by;
        if (ev.data.bySessionId !== undefined) next.bySessionId = ev.data.bySessionId;
        d.put(next);
        if (prev.request.toolId) {
          const tool = d.get(`tool:${prev.request.toolId}`);
          if (tool && tool.kind === 'tool' && tool.approvalId === ev.data.approvalId) {
            const t: ToolItem = { ...tool };
            delete t.approvalId;
            d.put(t);
          }
        }
      }
      tl.pendingApprovals = without(tl.pendingApprovals, ev.data.approvalId);
      if (tl.pendingApprovals.length === 0 && tl.status === 'waiting_approval') {
        tl.status = 'running';
        if (tl.prompt === 'approval') tl.prompt = null;
      }
      return;
    }
    case 'question.asked': {
      const item: QuestionItem = { ...base(d, `q:${ev.data.questionId}`, ev), kind: 'question', questionId: ev.data.questionId, text: ev.data.text, status: 'pending' };
      if (ev.data.options) item.options = ev.data.options;
      if (ev.data.questions?.length) item.questions = ev.data.questions;
      d.put(item);
      tl.pendingQuestions = withItem(tl.pendingQuestions, ev.data.questionId);
      return;
    }
    case 'question.resolved': {
      const prev = d.get(`q:${ev.data.questionId}`);
      if (prev && prev.kind === 'question') {
        const next: QuestionItem = { ...prev, status: ev.data.cancelled ? 'cancelled' : 'answered' };
        if (ev.data.answers !== undefined) next.answers = ev.data.answers;
        if (ev.data.by !== undefined) next.by = ev.data.by;
        if (ev.data.bySessionId !== undefined) next.bySessionId = ev.data.bySessionId;
        d.put(next);
      }
      tl.pendingQuestions = without(tl.pendingQuestions, ev.data.questionId);
      if (tl.pendingQuestions.length === 0 && tl.prompt === 'input' && tl.status !== 'waiting_input') tl.prompt = null;
      return;
    }
    case 'usage.updated': {
      tl.usage = { ...tl.usage, ...ev.data };
      return;
    }
    case 'subagent.started': {
      const item: SubagentItem = { ...base(d, `sub:${ev.data.subagentId}`, ev), kind: 'subagent', subagentId: ev.data.subagentId, status: 'running' };
      if (ev.data.name !== undefined) item.name = ev.data.name;
      if (ev.data.description !== undefined) item.description = ev.data.description;
      if (ev.data.parentToolId !== undefined) item.parentToolId = ev.data.parentToolId;
      d.put(item);
      return;
    }
    case 'subagent.completed': {
      const prev = d.get(`sub:${ev.data.subagentId}`);
      if (prev && prev.kind === 'subagent') d.put({ ...prev, status: ev.data.status });
      return;
    }
    case 'term.output':
      // Terminal bytes never enter the store (see TerminalStreams). Output after an exit means the
      // process was started again.
      if (tl.terminalExit) tl.terminalExit = null;
      return;
    case 'term.exited': {
      tl.terminalExit = ev.data.signal === undefined ? { exitCode: ev.data.exitCode } : { exitCode: ev.data.exitCode, signal: ev.data.signal };
      return;
    }
    case 'agent.raw': {
      d.put({ ...base(d, `raw:${ev.seq}`, ev), kind: 'raw', agent: ev.data.agent, payload: ev.data.payload });
      return;
    }
    case 'error': {
      const item: ErrorItem = { ...base(d, `err:${ev.seq}`, ev), kind: 'error', message: ev.data.message, fatal: ev.data.fatal ?? false };
      if (ev.data.code !== undefined) item.code = ev.data.code;
      d.put(item);
      return;
    }
    case 'login.prompt': {
      const prev = tl.login ?? { urls: [], codes: [], result: null };
      const next: LoginState = { ...prev, urls: union(prev.urls, ev.data.urls), codes: union(prev.codes, ev.data.codes) };
      if (ev.data.callbackPort !== undefined) next.callbackPort = ev.data.callbackPort;
      if (ev.data.awaitingCodeInput !== undefined) next.awaitingCodeInput = ev.data.awaitingCodeInput;
      tl.login = next;
      if (tl.prompt === null) tl.prompt = 'login';
      return;
    }
    case 'login.completed': {
      const result: LoginState['result'] = { ok: ev.data.ok };
      if (ev.data.account !== undefined) result.account = ev.data.account;
      if (ev.data.message !== undefined) result.message = ev.data.message;
      tl.login = { ...(tl.login ?? { urls: [], codes: [] }), result, awaitingCodeInput: false };
      if (tl.prompt === 'login') tl.prompt = null;
      return;
    }
    case 'context.updated': {
      tl.context = ev.data;
      return;
    }
    case 'context.compacting': {
      const prev = runningCompaction(d);
      if (ev.data.state === 'started') {
        if (!prev) {
          d.put({ ...base(d, `compact:${ev.seq}`, ev), kind: 'compact', state: 'compacting' });
          tl.compactItemId = `compact:${ev.seq}`;
        }
        return;
      }
      const item: CompactItem = prev ? { ...prev } : { ...base(d, `compact:${ev.seq}`, ev), kind: 'compact', state: 'compacting' };
      item.state = ev.data.state;
      if (ev.data.error !== undefined) item.error = ev.data.error;
      d.put(item);
      tl.compactItemId = null;
      return;
    }
    case 'context.compacted': {
      const prev = runningCompaction(d);
      const item: CompactItem = prev ? { ...prev, state: 'done' } : { ...base(d, `compact:${ev.seq}`, ev), kind: 'compact', state: 'done' };
      if (ev.data.before !== undefined) item.before = ev.data.before;
      if (ev.data.after !== undefined) item.after = ev.data.after;
      d.put(item);
      tl.compactItemId = null;
      if (tl.context && ev.data.after !== undefined) tl.context = { ...tl.context, used: ev.data.after };
      return;
    }
    case 'history.imported': {
      const { agent, items, omitted } = ev.data;
      const at = (i: { at?: string }): string => i.at ?? ev.ts;
      d.put({ ...base(d, `hist:${ev.seq}:start`, ev), turnId: null, kind: 'imported', edge: 'start', agent, ...(omitted ? { omitted } : {}) });
      items.forEach((h, i) => {
        const id = `hist:${ev.seq}:${i}`;
        const b = { id, seq: ev.seq, ts: at(h), turnId: null };
        if (h.kind === 'user') d.put({ ...b, kind: 'turn', input: [{ type: 'text', text: h.text }] });
        else if (h.kind === 'assistant') d.put({ ...b, kind: 'message', messageId: id, role: 'assistant', text: splitCards(h.text).text, streaming: false });
        else d.put({ ...b, kind: 'tool', toolId: id, toolKind: h.toolKind ?? 'other', name: h.name ?? 'tool', title: h.text, output: '', status: 'ok' });
      });
      d.put({ ...base(d, `hist:${ev.seq}:end`, ev), turnId: null, kind: 'imported', edge: 'end', agent });
      return;
    }
    case 'context.cleared': {
      d.put({ ...base(d, `cleared:${ev.seq}`, ev), kind: 'cleared' });
      // The new conversation reports its own context once it starts.
      tl.context = null;
      return;
    }
    case 'account.usage':
      // Per-login usage; the store keeps it globally (and the core republishes it on the global channel).
      return;
    case 'background.updated':
      // Lists read it from the session info (`SessionInfo.background`), which the core keeps current.
      return;
    case 'session.restarting': {
      // Nothing the old agent process was running survives it.
      cancelRunning(d, true);
      const item: RestartItem = { ...base(d, `restart:${ev.seq}`, ev), kind: 'restart', state: 'restarting' };
      if (ev.data.fromVersion !== undefined) item.fromVersion = ev.data.fromVersion;
      if (ev.data.toVersion !== undefined) item.toVersion = ev.data.toVersion;
      if (ev.data.reason !== undefined) item.reason = ev.data.reason;
      d.put(item);
      tl.restartItemId = item.id;
      return;
    }
    case 'session.restarted': {
      const prev = tl.restartItemId ? d.get(tl.restartItemId) : undefined;
      const item: RestartItem = prev && prev.kind === 'restart' ? { ...prev } : { ...base(d, `restart:${ev.seq}`, ev), kind: 'restart', state: 'restarting' };
      item.state = ev.data.ok ? 'ok' : 'failed';
      if (ev.data.fromVersion !== undefined) item.fromVersion = ev.data.fromVersion;
      if (ev.data.toVersion !== undefined) item.toVersion = ev.data.toVersion;
      if (ev.data.error !== undefined) item.error = ev.data.error;
      if (ev.data.fallbackVersion !== undefined) item.fallbackVersion = ev.data.fallbackVersion;
      d.put(item);
      tl.restartItemId = null;
      if (ev.data.ok && ev.data.toVersion !== undefined) tl.agentVersion = ev.data.toVersion;
      else if (ev.data.fallbackVersion !== undefined) tl.agentVersion = ev.data.fallbackVersion;
      return;
    }
    default: {
      const unknown: never = ev;
      void unknown;
    }
  }
}

function toolOrPlaceholder(d: Draft, toolId: string, ev: SessionEvent): ToolItem {
  const prev = d.get(`tool:${toolId}`);
  if (prev && prev.kind === 'tool') return prev;
  return { ...base(d, `tool:${toolId}`, ev), kind: 'tool', toolId, toolKind: 'other', name: 'tool', title: toolId, output: '', status: 'running' };
}

/** Close everything still open in a finished turn. */
/**
 * Mark tools (and with `subagents`, subagents and a compaction) still shown as running as cancelled. Their end was never
 * recorded: the node was killed while they ran, or they ran outside any tracked turn (older nodes
 * didn't track turns the agent started on its own), and they would otherwise spin forever.
 */
function cancelRunning(d: Draft, subagents: boolean): void {
  // A compaction ends with the agent process (`subagents`), not with a turn: one can run between turns.
  const compaction = subagents ? runningCompaction(d) : undefined;
  if (compaction) {
    d.put({ ...compaction, state: 'cancelled' });
    d.tl.compactItemId = null;
  }
  for (const id of d.ids()) {
    const item = d.get(id);
    if (!item || (item.kind !== 'tool' && !(subagents && item.kind === 'subagent'))) continue;
    if (item.status === 'running') d.put({ ...item, status: 'cancelled' });
  }
}

/** The compaction item still shown as running, if any. */
function runningCompaction(d: Draft): CompactItem | undefined {
  const item = d.tl.compactItemId ? d.get(d.tl.compactItemId) : undefined;
  return item && item.kind === 'compact' && item.state === 'compacting' ? item : undefined;
}

function finalizeTurn(d: Draft, turnId: string, stopReason: StopReason): void {
  const tl = d.tl;
  const aborted = stopReason !== 'end_turn';
  // A compaction the turn started ends with it: whatever didn't report back by now never will.
  const compaction = runningCompaction(d);
  if (compaction && compaction.turnId === turnId) {
    d.put({ ...compaction, state: 'cancelled' });
    tl.compactItemId = null;
  }
  for (const id of d.ids()) {
    const item = d.get(id);
    if (!item || item.turnId !== turnId) continue;
    if ((item.kind === 'message' || item.kind === 'reasoning') && item.streaming) d.put({ ...item, streaming: false });
    else if (item.kind === 'tool' && item.status === 'running' && aborted) d.put({ ...item, status: 'cancelled' });
    else if (item.kind === 'subagent' && item.status === 'running' && aborted) d.put({ ...item, status: 'cancelled' });
    else if (item.kind === 'approval' && item.status === 'pending') {
      d.put({ ...item, status: 'expired' });
      tl.pendingApprovals = without(tl.pendingApprovals, item.approvalId);
    }
  }
}

/**
 * The question form of a question item: the agent's `questions[]`, or one synthesized from the summary
 * (`text` + `options`, free text allowed) keyed by the questionId.
 */
export function questionSpecs(item: QuestionItem): QuestionSpec[] {
  if (item.questions?.length) return item.questions;
  const q: QuestionSpec = { id: item.questionId, text: item.text, allowText: true };
  if (item.options?.length) q.options = item.options.map((label) => ({ label }));
  return [q];
}

/** Items of the timeline in display order (allocates; prefer `order` + `items` in renderers). */
export function timelineItems(tl: Timeline): TimelineItem[] {
  const out: TimelineItem[] = [];
  for (const id of tl.order) {
    const it = tl.items[id];
    if (it) out.push(it);
  }
  return out;
}
