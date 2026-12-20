// Pure selectors for the sidebar (spec §11.1), session lists with helpers nested under their parent
// (spec §12.1) and the helper tree (usage.md §2). Everything here derives from BizziState only.
import { contextFraction } from '@bizzi/protocol';
import type { AgentKind, AgentListing, SessionContext, SessionInfo, SessionMode, SessionNeed, WorkspaceInfo } from '@bizzi/protocol';
import type { BizziState } from './store.ts';
import { selectKnowledgeSuggestionCount, selectSessionPrompt, selectSessionStatus } from './store.ts';
import type { SessionPrompt } from './timeline.ts';

/**
 * Sidebar state of one live session: ⚠ waiting · ✗ failed · ◐ working · ∿ background (between turns, with
 * background work still running) · ✓ done, not yet seen · △ set aside (waits on you, but you put it off,
 * spec §11.4) · ● idle.
 */
export type MarkState = 'waiting' | 'failed' | 'working' | 'background' | 'done' | 'aside' | 'idle';

/** Display order of marks and urgency (lower first). */
export const MARK_ORDER: Readonly<Record<MarkState, number>> = { waiting: 0, failed: 1, working: 2, background: 3, done: 4, aside: 5, idle: 6 };

export const MARK_STATES: readonly MarkState[] = ['waiting', 'failed', 'working', 'background', 'done', 'aside', 'idle'];

// ---------------------------------------------------------------- indexes (memoized per sessions identity)

interface SessionIndex {
  byWorkspace: Map<string, SessionInfo[]>;
  byParent: Map<string, SessionInfo[]>;
}

const indexCache = new WeakMap<object, SessionIndex>();

function sessionIndex(s: BizziState): SessionIndex {
  let idx = indexCache.get(s.sessions);
  if (idx) return idx;
  idx = { byWorkspace: new Map(), byParent: new Map() };
  for (const x of Object.values(s.sessions)) {
    push(idx.byWorkspace, x.workspaceId, x);
    if (x.spawnedBy) push(idx.byParent, x.spawnedBy, x);
  }
  for (const list of idx.byWorkspace.values()) list.sort(byUpdatedDesc);
  for (const list of idx.byParent.values()) list.sort(byCreatedAsc);
  indexCache.set(s.sessions, idx);
  return idx;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}

function byUpdatedDesc(a: SessionInfo, b: SessionInfo): number {
  return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
}

function byCreatedAsc(a: SessionInfo, b: SessionInfo): number {
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
}

// ---------------------------------------------------------------- per session

/** Highest seq known for a session: its own channel when watched, else the list's `lastSeq`. */
export function sessionLastSeq(s: BizziState, sessionId: string): number {
  return Math.max(s.sessions[sessionId]?.lastSeq ?? 0, s.timelines[sessionId]?.lastSeq ?? 0);
}

/**
 * Seq of a session's latest finished turn: its own channel when watched, else the list's `doneSeq`. Older
 * servers don't send `doneSeq`; for them any event counts, as before.
 */
export function sessionDoneSeq(s: BizziState, session: SessionInfo): number {
  if (session.doneSeq === undefined) return sessionLastSeq(s, session.id);
  return Math.max(session.doneSeq, s.timelines[session.id]?.doneSeq ?? 0);
}

/**
 * "Done, not yet seen" (spec §4): idle with a turn finished past `seenThrough`. Events between turns (an agent
 * restart, status or context reports) don't count. Sessions without a `seenThrough` (older servers) never
 * count, so the sidebar doesn't light up every idle session.
 */
export function isDoneUnseen(s: BizziState, session: SessionInfo): boolean {
  if (session.seenThrough === undefined) return false;
  const st = selectSessionStatus(s, session.id);
  if (st !== 'idle') return false;
  return sessionDoneSeq(s, session) > session.seenThrough;
}

/**
 * Context occupancy 0..1 of `usable` (or `window`): the open timeline's latest report, else what the
 * session list carries (`SessionInfo.context`), so sessions nobody has open show it too.
 */
export function sessionContext(s: BizziState, session: SessionInfo): number | undefined {
  const c = sessionContextUsage(s, session);
  return c ? contextFraction(c) : undefined;
}

/** The latest context report itself (open timeline first, else the session list), for context bars. */
export function sessionContextUsage(s: BizziState, session: SessionInfo): SessionContext | undefined {
  const c = s.timelines[session.id]?.context ?? session.context;
  return c && c.window > 0 ? c : undefined;
}

/**
 * Handed off (spec §12.1): another session started it as `detached`, so it stands on its own. Lists show it as
 * a top-level row of its own workspace, never under the session that started it.
 */
function isDetached(session: SessionInfo): boolean {
  return session.scope === 'detached';
}

/** A `child` helper started by another session (spec §12.1) whose parent is known. */
export function isNestedHelper(s: BizziState, session: SessionInfo): boolean {
  return session.spawnedBy !== undefined && !isDetached(session) && session.spawnedBy in s.sessions;
}

/**
 * The parent a helper nests under in the sidebar: the session that started it, when that session is known,
 * still live (not ended) and on the same machine. Otherwise, or when it was started detached, it is a top-level
 * row of its own workspace.
 */
export function liveParent(s: BizziState, session: SessionInfo): SessionInfo | null {
  const p = session.spawnedBy !== undefined && !isDetached(session) ? s.sessions[session.spawnedBy] : undefined;
  if (!p || p.id === session.id || p.machineId !== session.machineId || !sessionMarkState(s, p)) return null;
  return p;
}

/** Live helpers nested under a session in the sidebar (helpers of helpers too), depth-first in start order. */
function liveHelperTree(s: BizziState, rootId: string): { session: SessionInfo; depth: number; parent: SessionInfo }[] {
  const { byParent } = sessionIndex(s);
  const out: { session: SessionInfo; depth: number; parent: SessionInfo }[] = [];
  const seen = new Set<string>([rootId]);
  const walk = (parent: SessionInfo, depth: number): void => {
    for (const c of byParent.get(parent.id) ?? []) {
      if (seen.has(c.id) || isDetached(c) || c.machineId !== parent.machineId || !sessionMarkState(s, c)) continue;
      seen.add(c.id);
      out.push({ session: c, depth, parent });
      walk(c, depth + 1);
    }
  };
  const root = s.sessions[rootId];
  if (root) walk(root, 1);
  return out;
}

/** The session's own mark state; null for sessions that aren't live (ended). */
export function sessionMarkState(s: BizziState, session: SessionInfo): MarkState | null {
  const st = selectSessionStatus(s, session.id) ?? session.status;
  if (st === 'ended') return null;
  // Waiting until the user answers, sets it aside or clears it, whether or not they have looked at it.
  if (agentWaits(s, session, st) || (st === 'idle' && replyNeeds(session).length > 0)) return session.setAside ? 'aside' : 'waiting';
  if (st === 'failed') return 'failed';
  if (st === 'running' || st === 'starting') return 'working';
  // The turn is over but the agent left work running (a shell command, a subagent): still active.
  if (session.background?.length) return 'background';
  return isDoneUnseen(s, session) ? 'done' : 'idle';
}

/** The agent itself is stopped until the user acts: an approval, a login, a budget stop or its question tool. */
function agentWaits(s: BizziState, session: SessionInfo, st: SessionInfo['status']): boolean {
  if (st === 'waiting_approval' || st === 'waiting_input') return true;
  const tl = s.timelines[session.id];
  return tl !== undefined && (tl.pendingApprovals.length > 0 || tl.pendingQuestions.length > 0 || (tl.prompt !== null && st !== 'idle'));
}

/** What the last reply needs from the user. Older nodes send only the summary (`asks`), which counts as one question. */
function replyNeeds(session: SessionInfo): readonly SessionNeed[] {
  if (session.needs?.length) return session.needs;
  return session.asks ? [{ kind: 'question', title: session.asks }] : [];
}

/** Kinds of feedback a session waits for (spec §11.4), in display order. */
export type SessionNeedKind = 'approve' | 'login' | 'budget' | 'decision' | 'question';

export interface SessionNeedGroup {
  kind: SessionNeedKind;
  count: number;
  /** The first one, to show after a pill that names the kind: the command to approve, the card's title, the question. */
  text: string;
}

/**
 * What a session needs from the user, one entry per kind in the order approve, login, budget, decision,
 * question (spec §11.4); empty when it needs nothing. A set-aside session still lists what it was set aside
 * with. Sessions nobody has open are known only by their status, so their text is generic.
 */
export function selectSessionNeeds(s: BizziState, session: SessionInfo): SessionNeedGroup[] {
  const st = selectSessionStatus(s, session.id) ?? session.status;
  if (st === 'ended') return [];
  const tl = s.timelines[session.id];
  const out: SessionNeedGroup[] = [];
  const add = (kind: SessionNeedKind, texts: readonly string[]): void => {
    if (texts.length > 0) out.push({ kind, count: texts.length, text: texts[0]! });
  };
  const prompt = st === 'idle' ? null : selectSessionPrompt(s, session.id);
  const approvals = (tl?.pendingApprovals ?? []).map((id) => {
    const it = tl?.items[`ap:${id}`];
    return it?.kind === 'approval' ? (commandOf(it.request.input) ?? it.request.title) : 'waiting for your approval';
  });
  // One form of the question tool can ask several things.
  const questions = (tl?.pendingQuestions ?? []).flatMap((id) => {
    const it = tl?.items[`q:${id}`];
    if (it?.kind !== 'question') return ['waiting for your answer'];
    return it.questions?.length ? it.questions.map((q, i) => (i === 0 ? it.text : q.text)) : [it.text];
  });
  const cards = st === 'idle' ? replyNeeds(session) : [];
  const titles = (kind: SessionNeed['kind']): string[] => cards.filter((c) => c.kind === kind).map((c) => c.title);
  if (approvals.length === 0 && (prompt === 'approval' || st === 'waiting_approval')) approvals.push(tl?.statusReason ?? 'waiting for your approval');
  add('approve', approvals);
  if (prompt === 'login') add('login', [tl?.statusReason ?? 'sign in to continue']);
  if (prompt === 'budget') add('budget', [tl?.statusReason ?? 'budget reached']);
  add('decision', titles('decision'));
  add('question', [...questions, ...titles('question')]);
  // Waiting for input, and nothing says what kind.
  if (out.length === 0 && agentWaits(s, session, st)) add('question', [tl?.statusReason ?? 'waiting for input']);
  return out;
}

/**
 * Whether the user can clear what the session waits on (spec §11.4): only when all of it comes from its last
 * reply. An approval, login, budget stop or question tool has to be answered, since the agent is still waiting.
 */
export function canClearNeeds(s: BizziState, session: SessionInfo): boolean {
  const st = selectSessionStatus(s, session.id) ?? session.status;
  return st === 'idle' && !agentWaits(s, session, st) && replyNeeds(session).length > 0;
}

/** The helpers that end with a session, recursively (helpers of helpers too), depth-first in start order. Detached ones carry on. */
export function selectDescendants(s: BizziState, sessionId: string): SessionInfo[] {
  const { byParent } = sessionIndex(s);
  const out: SessionInfo[] = [];
  const seen = new Set<string>([sessionId]);
  const walk = (id: string): void => {
    for (const c of byParent.get(id) ?? []) {
      if (seen.has(c.id) || isDetached(c)) continue;
      seen.add(c.id);
      out.push(c);
      walk(c.id);
    }
  };
  walk(sessionId);
  return out;
}

function moreUrgent(a: MarkState, b: MarkState): MarkState {
  return MARK_ORDER[a] <= MARK_ORDER[b] ? a : b;
}

// ---------------------------------------------------------------- workspace row

export interface SessionMark {
  sessionId: string;
  agent: AgentKind;
  /** The most urgent state of the session and its live helpers. */
  state: MarkState;
  /** Live helpers counted inside this mark (spec §11.1). */
  helpers: number;
}

export interface UrgentItem {
  sessionId: string;
  agent: AgentKind;
  state: 'waiting' | 'failed' | 'done';
  /** One line: the waiting reason, the failure, or the reply's answer or first line. */
  text: string;
  /** What a waiting session needs, by kind. */
  needs?: SessionNeedGroup[];
}

export interface WorkspaceRowModel {
  workspaceId: string;
  /** Every mark in display order (the UI shows four, then `+n`). */
  marks: SessionMark[];
  /** Live sessions per state, helpers included. */
  counts: Record<MarkState, number>;
  /** Row 2: the single most urgent item, or null when nothing needs you. */
  urgent: UrgentItem | null;
}

function emptyCounts(): Record<MarkState, number> {
  return { waiting: 0, failed: 0, working: 0, background: 0, done: 0, aside: 0, idle: 0 };
}

/** Rows 1–2 of a workspace in the sidebar. */
export function selectWorkspaceRow(s: BizziState, workspaceId: string): WorkspaceRowModel {
  const { byWorkspace } = sessionIndex(s);
  const marks: SessionMark[] = [];
  const counts = emptyCounts();
  const candidates: { session: SessionInfo; state: MarkState }[] = [];
  for (const session of byWorkspace.get(workspaceId) ?? []) {
    // Helpers count inside their parent's mark (wherever they run), not as marks of their own.
    if (liveParent(s, session)) continue;
    const own = sessionMarkState(s, session);
    if (!own) continue;
    let state = own;
    let helpers = 0;
    for (const { session: h } of liveHelperTree(s, session.id)) {
      const hs = sessionMarkState(s, h);
      if (!hs) continue;
      helpers++;
      counts[hs]++;
      candidates.push({ session: h, state: hs });
      state = state ? moreUrgent(state, hs) : hs;
    }
    counts[own]++;
    candidates.push({ session, state: own });
    marks.push({ sessionId: session.id, agent: session.agent, state, helpers });
  }
  marks.sort((a, b) => MARK_ORDER[a.state] - MARK_ORDER[b.state]);
  return { workspaceId, marks, counts, urgent: pickUrgent(s, candidates) };
}

function pickUrgent(s: BizziState, list: { session: SessionInfo; state: MarkState }[]): UrgentItem | null {
  let best: { session: SessionInfo; state: 'waiting' | 'failed' | 'done' } | null = null;
  for (const c of list) {
    if (c.state !== 'waiting' && c.state !== 'failed' && c.state !== 'done') continue;
    if (!best || MARK_ORDER[c.state] < MARK_ORDER[best.state]) {
      best = { session: c.session, state: c.state };
      continue;
    }
    if (MARK_ORDER[c.state] > MARK_ORDER[best.state]) continue;
    // Same state: the longest-waiting one first; otherwise the most recent.
    const better = c.state === 'waiting' ? c.session.updatedAt < best.session.updatedAt : c.session.updatedAt > best.session.updatedAt;
    if (better) best = { session: c.session, state: c.state };
  }
  if (!best) return null;
  const { session, state } = best;
  const text = state === 'waiting' ? waitingText(s, session.id) : state === 'failed' ? failedText(s, session) : doneText(s, session);
  const item: UrgentItem = { sessionId: session.id, agent: session.agent, state, text };
  if (state === 'waiting') item.needs = selectSessionNeeds(s, session);
  return item;
}

/** "Wait for CI" · "Wait for CI · +2 more" for a session's background work. */
export function backgroundText(session: SessionInfo): string {
  const tasks = session.background ?? [];
  const first = tasks[0]?.description ?? 'background work';
  return tasks.length > 1 ? `${first} · +${tasks.length - 1} more` : first;
}

function firstLine(text: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return (line ?? '').replace(/^[#>*\-\s]+/, '');
}

/** What a waiting session waits on, as one line: "approve `bun run build`?", the question, "login needed". */
export function waitingText(s: BizziState, sessionId: string): string {
  const tl = s.timelines[sessionId];
  const prompt: SessionPrompt | null = selectSessionPrompt(s, sessionId);
  if (tl) {
    const apId = tl.pendingApprovals[0];
    const ap = apId ? tl.items[`ap:${apId}`] : undefined;
    if (ap && ap.kind === 'approval') {
      const cmd = commandOf(ap.request.input);
      return cmd ? `approve \`${cmd}\`?` : `approve: ${ap.request.title}`;
    }
    const qId = tl.pendingQuestions[0];
    const q = qId ? tl.items[`q:${qId}`] : undefined;
    if (q && q.kind === 'question') return q.text;
  }
  const session = s.sessions[sessionId];
  const asks = session?.asks ?? session?.needs?.[0]?.title;
  if (asks && prompt === null) return asks;
  if (prompt === 'login') return 'login needed';
  if (prompt === 'budget') return tl?.statusReason ? `budget: ${tl.statusReason}` : 'budget reached';
  if (tl?.statusReason) return tl.statusReason;
  if (prompt === 'approval') return 'needs approval';
  if (prompt === 'question') return 'has a question';
  return 'waiting for input';
}

function commandOf(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const c = (input as { command?: unknown }).command;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((x) => typeof x === 'string')) return c.join(' ');
  return null;
}

function failedText(s: BizziState, session: SessionInfo): string {
  return s.timelines[session.id]?.statusReason ?? 'failed';
}

function doneText(s: BizziState, session: SessionInfo): string {
  if (session.answer) return session.answer;
  const tl = s.timelines[session.id];
  if (tl) {
    for (let i = tl.order.length - 1; i >= 0; i--) {
      const id = tl.order[i];
      const it = id ? tl.items[id] : undefined;
      if (it && it.kind === 'message' && it.role === 'assistant' && it.text.trim()) return firstLine(it.text);
    }
  }
  return session.title ? `finished: ${session.title}` : 'finished';
}

/** Equality for `selectWorkspaceRow` results, so a row re-renders only when what it shows changes. */
export function workspaceRowEqual(a: WorkspaceRowModel, b: WorkspaceRowModel): boolean {
  if (a === b) return true;
  if (a.workspaceId !== b.workspaceId || a.marks.length !== b.marks.length) return false;
  for (let i = 0; i < a.marks.length; i++) {
    const x = a.marks[i];
    const y = b.marks[i];
    if (!x || !y || x.sessionId !== y.sessionId || x.state !== y.state || x.helpers !== y.helpers || x.agent !== y.agent) return false;
  }
  for (const k of MARK_STATES) if (a.counts[k] !== b.counts[k]) return false;
  const u = a.urgent;
  const v = b.urgent;
  if (!u || !v) return u === v;
  return u.sessionId === v.sessionId && u.state === v.state && u.text === v.text && needsEqual(u.needs, v.needs);
}

function needsEqual(a: readonly SessionNeedGroup[] = [], b: readonly SessionNeedGroup[] = []): boolean {
  return a.length === b.length && a.every((x, i) => x.kind === b[i]!.kind && x.count === b[i]!.count && x.text === b[i]!.text);
}

// ---------------------------------------------------------------- hover breakdown

export interface SessionBreakdownLine {
  sessionId: string;
  agent: AgentKind;
  mode: SessionMode;
  title: string;
  state: MarkState;
  /** Waiting reason (also once set aside) / failure, what runs in the background, or a finished session's answer. */
  reason?: string;
  /** Waiting sessions: what they need, by kind. */
  needs?: SessionNeedGroup[];
  /** Waiting or set aside, and all of it can be cleared (`canClearNeeds`). */
  clearable?: true;
  updatedAt: string;
  /** Context occupancy 0..1 of `usable` (or `window`), when the session reported it. */
  context?: number;
  /** The report behind `context` (for `contextView`: the same bar and label as the session header). */
  contextUsage?: SessionContext;
  /** Nesting under the parent session (0 for sessions you started). */
  depth: number;
  /** The session that started it, for helpers nested under it. */
  parentId?: string;
  /** Live helpers nested under it (helpers of helpers too). */
  helpers?: number;
  /** Its own helpers that have ended (they're listed on its page, not in the sidebar). */
  endedHelpers?: number;
  /** A helper working in another workspace than its parent (a worktree, usually): that workspace and its branch. */
  elsewhere?: { workspaceId: string; label: string };
  /** The workspace's hive (spec §12.6): listed first, with its own mark. */
  hive?: true;
}

/**
 * One line per live session of a workspace, for the sidebar tree's session rows and the long-press breakdown.
 * Top-level rows are the workspace's sessions without a live parent, most recent first; each is followed by
 * its live helpers (recursively, in start order) wherever they run, so a helper in a worktree sits under the
 * session that started it rather than under the worktree. Ended helpers aren't lines; their parent counts them.
 */
export function selectWorkspaceBreakdown(s: BizziState, workspaceId: string): SessionBreakdownLine[] {
  const out: SessionBreakdownLine[] = [];
  const { byParent } = sessionIndex(s);
  const list = sessionIndex(s).byWorkspace.get(workspaceId) ?? [];
  // The hive comes first (spec §12.6); the rest stay most recent first.
  const roots = [...list.filter((x) => x.role === 'hive'), ...list.filter((x) => x.role !== 'hive')];
  for (const root of roots) {
    if (liveParent(s, root) || !sessionMarkState(s, root)) continue;
    const tree = liveHelperTree(s, root.id);
    const rows: { session: SessionInfo; depth: number; parent?: SessionInfo }[] = [{ session: root, depth: 0 }, ...tree];
    for (const { session, depth, parent } of rows) {
      const line = breakdownLine(s, session, depth);
      if (parent) {
        line.parentId = parent.id;
        if (session.workspaceId !== parent.workspaceId) {
          const w = s.workspaces?.[session.workspaceId];
          line.elsewhere = { workspaceId: session.workspaceId, label: w ? (w.branch ?? w.name) : session.workspaceId };
        }
      }
      const helpers = depth === 0 ? tree.length : countBelow(rows, session.id);
      if (helpers > 0) line.helpers = helpers;
      const ended = (byParent.get(session.id) ?? []).filter((c) => !isDetached(c) && c.machineId === session.machineId && !sessionMarkState(s, c)).length;
      if (ended > 0) line.endedHelpers = ended;
      out.push(line);
    }
  }
  return out;
}

/** Live helpers below `id` in a root's rows (its descendants: the rows after it that sit deeper). */
function countBelow(rows: readonly { session: SessionInfo; depth: number }[], id: string): number {
  const at = rows.findIndex((r) => r.session.id === id);
  if (at < 0) return 0;
  let n = 0;
  for (let i = at + 1; i < rows.length && rows[i]!.depth > rows[at]!.depth; i++) n++;
  return n;
}

/** A live session's breakdown line (state, reason, context) at `depth`. */
function breakdownLine(s: BizziState, session: SessionInfo, depth: number): SessionBreakdownLine {
  const state = sessionMarkState(s, session)!;
  const line: SessionBreakdownLine = { sessionId: session.id, agent: session.agent, mode: session.mode, title: session.title || 'Untitled session', state, updatedAt: session.updatedAt, depth };
  if (session.role === 'hive') line.hive = true;
  if (state === 'waiting') line.needs = selectSessionNeeds(s, session);
  if (state === 'waiting' || state === 'aside') {
    line.reason = waitingText(s, session.id);
    if (canClearNeeds(s, session)) line.clearable = true;
  }
  else if (state === 'failed') line.reason = failedText(s, session);
  else if (state === 'background') line.reason = backgroundText(session);
  else if (state === 'done' && session.answer) line.reason = session.answer;
  const usage = sessionContextUsage(s, session);
  if (usage) {
    line.context = contextFraction(usage);
    line.contextUsage = usage;
  }
  return line;
}

/**
 * A workspace's ended (closed) sessions, most recently changed first: the sidebar's "Ended (n)" group, from
 * which they can be read and reopened. Helpers whose parent is known are left out (their parent's page lists them).
 */
export function selectEndedSessions(s: BizziState, workspaceId: string): SessionInfo[] {
  const list = sessionIndex(s).byWorkspace.get(workspaceId) ?? [];
  return list.filter((x) => (selectSessionStatus(s, x.id) ?? x.status) === 'ended' && !isNestedHelper(s, x));
}

/**
 * Where to go after closing `sessionId` (⌘W): the live session after it in its workspace's sidebar list, else
 * the one before it, else null (its workspace page). Its own helpers don't count, since they end with it, and
 * other sessions' helpers only when closing a helper.
 */
export function nextSessionAfterClose(s: BizziState, sessionId: string): string | null {
  const session = s.sessions[sessionId];
  if (!session) return null;
  const gone = new Set([sessionId, ...selectDescendants(s, sessionId).map((h) => h.id)]);
  // A helper's line is in the tree of the session at the top of its chain of live parents.
  let root = session;
  for (let p = liveParent(s, root), hops = 0; p && hops < 64; p = liveParent(s, p), hops++) root = p;
  const lines = selectWorkspaceBreakdown(s, root.workspaceId);
  const at = lines.findIndex((l) => l.sessionId === sessionId);
  const depth = at < 0 ? 0 : lines[at]!.depth;
  const ok = (l: SessionBreakdownLine): boolean => !gone.has(l.sessionId) && l.depth <= depth;
  if (at < 0) return lines.find(ok)?.sessionId ?? null;
  return lines.slice(at + 1).find(ok)?.sessionId ?? lines.slice(0, at).reverse().find(ok)?.sessionId ?? null;
}

/** Equality for `selectWorkspaceBreakdown` results (lines are flat, so field by field). */
export function breakdownEqual(a: readonly SessionBreakdownLine[], b: readonly SessionBreakdownLine[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.sessionId !== y.sessionId || x.state !== y.state || x.title !== y.title || x.reason !== y.reason || x.context !== y.context || x.depth !== y.depth) return false;
    if (x.updatedAt !== y.updatedAt || x.agent !== y.agent || x.mode !== y.mode || x.hive !== y.hive) return false;
    if (x.contextUsage?.window !== y.contextUsage?.window || x.contextUsage?.compactAt !== y.contextUsage?.compactAt) return false;
    if (x.clearable !== y.clearable || !needsEqual(x.needs, y.needs)) return false;
    if (x.parentId !== y.parentId || x.helpers !== y.helpers || x.endedHelpers !== y.endedHelpers) return false;
    if (x.elsewhere?.workspaceId !== y.elsewhere?.workspaceId || x.elsewhere?.label !== y.elsewhere?.label) return false;
  }
  return true;
}

// ---------------------------------------------------------------- grouped by state

/** Sections of the sidebar's "By state" view, in urgency order. */
export type StateSectionKey = 'waiting' | 'failed' | 'working' | 'done' | 'aside' | 'idle';

export const STATE_SECTIONS: readonly { key: StateSectionKey; label: string; states: readonly MarkState[] }[] = [
  { key: 'waiting', label: 'Needs you', states: ['waiting'] },
  { key: 'failed', label: 'Failed', states: ['failed'] },
  { key: 'working', label: 'Working', states: ['working', 'background'] },
  { key: 'done', label: 'Done', states: ['done'] },
  { key: 'aside', label: 'Set aside', states: ['aside'] },
  { key: 'idle', label: 'Idle', states: ['idle'] },
];

export interface StateSessionLine {
  /** The session's own line (its own state, not its helpers'), as in the tree. */
  line: SessionBreakdownLine;
  /** Where the session itself runs (a helper's worktree, not its parent's workspace). */
  workspaceId: string;
  machineId: string;
  /** Helpers: the title of the session that started them (they're rows of their own here, not nested). */
  parentTitle?: string;
}

export interface StateSection {
  key: StateSectionKey;
  label: string;
  lines: StateSessionLine[];
}

/**
 * Every live session on every machine, grouped by its own state: Needs you, Failed, Working (working and
 * background), Done (finished, not yet seen), Set aside, Idle. Empty sections are left out. Helpers are rows of their own
 * under their own state, so a helper waiting on you is in Needs you even when its parent is idle; their line
 * keeps `parentId` and gets `parentTitle`. Waiting sessions are longest-waiting first; everything else most
 * recent first (working before background in Working).
 */
export function selectSessionsByState(s: BizziState): StateSection[] {
  const per = new Map<MarkState, StateSessionLine[]>();
  for (const workspaceId of sessionIndex(s).byWorkspace.keys()) {
    for (const line of selectWorkspaceBreakdown(s, workspaceId)) {
      const session = s.sessions[line.sessionId];
      if (!session) continue;
      const item: StateSessionLine = { line, workspaceId: session.workspaceId, machineId: session.machineId };
      if (line.parentId) item.parentTitle = s.sessions[line.parentId]?.title || 'Untitled session';
      push(per, line.state, item);
    }
  }
  const out: StateSection[] = [];
  for (const sec of STATE_SECTIONS) {
    const lines: StateSessionLine[] = [];
    for (const st of sec.states) {
      const list = per.get(st) ?? [];
      const dir = st === 'waiting' ? 1 : -1;
      list.sort((a, b) => dir * cmp(a.line.updatedAt, b.line.updatedAt) || cmp(a.line.sessionId, b.line.sessionId));
      lines.push(...list);
    }
    if (lines.length > 0) out.push({ key: sec.key, label: sec.label, lines });
  }
  return out;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** How long a finished session you've already seen stays on the Now page. */
export const NOW_RECENT_MS = 24 * 60 * 60 * 1000;

export interface NowFeed {
  /** Working, then working with background tasks; most recent first. */
  working: StateSessionLine[];
  /** Failed and finished-but-unseen sessions whatever their age, and seen ones from the last 24 hours; most recent first. */
  recent: StateSessionLine[];
  /** What needs you but you put off; most recent first. */
  aside: StateSessionLine[];
}

/**
 * The Now page's lists below "Needs you" (which the inbox cards cover), from `selectSessionsByState`:
 * what's running, what finished recently or that you haven't looked at yet, and what you set aside.
 */
export function nowFeed(sections: readonly StateSection[], nowMs: number): NowFeed {
  const working: StateSessionLine[] = [];
  const recent: StateSessionLine[] = [];
  const aside: StateSessionLine[] = [];
  const since = nowMs - NOW_RECENT_MS;
  for (const sec of sections) {
    if (sec.key === 'working') working.push(...sec.lines);
    else if (sec.key === 'failed' || sec.key === 'done') recent.push(...sec.lines);
    else if (sec.key === 'aside') aside.push(...sec.lines);
    else if (sec.key === 'idle') recent.push(...sec.lines.filter((l) => Date.parse(l.line.updatedAt) >= since));
  }
  recent.sort((a, b) => cmp(b.line.updatedAt, a.line.updatedAt) || cmp(a.line.sessionId, b.line.sessionId));
  return { working, recent, aside };
}

/** Equality for `selectSessionsByState` results, so the view re-renders only when what it shows changes. */
export function stateSectionsEqual(a: readonly StateSection[], b: readonly StateSection[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.key !== y.key || x.lines.length !== y.lines.length) return false;
    for (let j = 0; j < x.lines.length; j++) {
      const p = x.lines[j]!;
      const q = y.lines[j]!;
      if (p.workspaceId !== q.workspaceId || p.machineId !== q.machineId || p.parentTitle !== q.parentTitle) return false;
    }
    const xl = x.lines.map((l) => l.line);
    const yl = y.lines.map((l) => l.line);
    if (!breakdownEqual(xl, yl)) return false;
  }
  return true;
}

/**
 * How a worktree shows in the sidebar: `sessions` when it has sessions of its own (started there, or ended
 * ones, which its page lists), `helpers` when only helpers nested under their parents work in it (so its own row would be
 * empty), `empty` when nothing uses it (a leftover).
 */
export type WorktreeUse = 'sessions' | 'helpers' | 'empty';

export function selectWorktreeUse(s: BizziState, workspaceId: string): WorktreeUse {
  const list = sessionIndex(s).byWorkspace.get(workspaceId) ?? [];
  if (list.length === 0) return 'empty';
  if (selectEndedSessions(s, workspaceId).length > 0) return 'sessions';
  let helpers = false;
  for (const x of list) {
    if (!sessionMarkState(s, x)) continue;
    if (!liveParent(s, x)) return 'sessions';
    helpers = true;
  }
  return helpers ? 'helpers' : 'empty';
}

// ---------------------------------------------------------------- session lists and helper trees

export interface SessionTreeRow {
  session: SessionInfo;
  /** 0 for top-level rows; helpers sit one level under their parent. */
  depth: number;
}

/**
 * Sessions of a workspace with helpers nested under their parent (spec §12.1): parents most recent first,
 * then each one's helpers (recursively) in start order. A detached session, or a helper whose parent is in
 * another workspace (or unknown), is a top-level row here.
 */
export function selectNestedSessions(s: BizziState, workspaceId: string): SessionTreeRow[] {
  const { byWorkspace } = sessionIndex(s);
  const out: SessionTreeRow[] = [];
  const all = byWorkspace.get(workspaceId) ?? [];
  const here = new Set(all.map((x) => x.id));
  // The workspace's hive first (spec §12.6), then the rest most recent first.
  const list = [...all.filter((x) => x.role === 'hive' && x.status !== 'ended'), ...all.filter((x) => x.role !== 'hive' || x.status === 'ended')];
  for (const session of list) {
    if (session.spawnedBy && !isDetached(session) && here.has(session.spawnedBy)) continue;
    out.push({ session, depth: 0 });
    out.push(...helperRows(s, session.id, false));
  }
  return out;
}

/**
 * The workspace page's session lists: `open` holds the trees (session + its helpers) whose top session is
 * still open, `ended` the ones whose top session has ended, which the sidebar leaves out.
 */
export interface WorkspaceSessionSections {
  open: SessionTreeRow[];
  ended: SessionTreeRow[];
}

export function selectWorkspaceSessionSections(s: BizziState, workspaceId: string): WorkspaceSessionSections {
  const out: WorkspaceSessionSections = { open: [], ended: [] };
  let into = out.open;
  for (const row of selectNestedSessions(s, workspaceId)) {
    if (row.depth === 0) into = (selectSessionStatus(s, row.session.id) ?? row.session.status) === 'ended' ? out.ended : out.open;
    into.push(row);
  }
  return out;
}

export function sessionSectionsEqual(a: WorkspaceSessionSections, b: WorkspaceSessionSections): boolean {
  return treeRowsEqual(a.open, b.open) && treeRowsEqual(a.ended, b.ended);
}

/** Everything a session started, as tree rows (depth 1 = direct helper), detached sessions included: its page lists them and what they cost. */
export function selectHelperTree(s: BizziState, rootId: string): SessionTreeRow[] {
  return helperRows(s, rootId, true);
}

function helperRows(s: BizziState, rootId: string, detached: boolean): SessionTreeRow[] {
  const { byParent } = sessionIndex(s);
  const out: SessionTreeRow[] = [];
  const seen = new Set<string>([rootId]);
  const walk = (id: string, depth: number): void => {
    for (const c of byParent.get(id) ?? []) {
      if (seen.has(c.id) || (!detached && isDetached(c))) continue;
      seen.add(c.id);
      out.push({ session: c, depth });
      walk(c.id, depth + 1);
    }
  };
  walk(rootId, 1);
  return out;
}

export function treeRowsEqual(a: SessionTreeRow[], b: SessionTreeRow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i]?.session !== b[i]?.session || a[i]?.depth !== b[i]?.depth) return false;
  return true;
}

export interface HelperTreeNode {
  sessionId: string;
  depth: number;
  agent: AgentKind;
  title: string;
  model?: string;
  billing?: SessionInfo['billing'];
  state: MarkState | 'ended';
  /** 0..1 of usable context, when reported. */
  context?: number;
  /** Input + output tokens, when reported. */
  tokens?: number;
  /** Spend that counts (metered billing only, spec §12.3). */
  meteredUsd?: number;
}

export interface HelperTreeModel {
  nodes: HelperTreeNode[];
  /** Root totals count metered spend only (usage.md §2). */
  meteredUsd: number;
}

/** The tree view on a parent session: the root and its helpers with what each one costs. */
export function selectHelperTreeModel(s: BizziState, rootId: string): HelperTreeModel | null {
  const root = s.sessions[rootId];
  if (!root) return null;
  const rows: SessionTreeRow[] = [{ session: root, depth: 0 }, ...selectHelperTree(s, rootId)];
  let meteredUsd = 0;
  const nodes = rows.map(({ session, depth }) => {
    const tl = s.timelines[session.id];
    const node: HelperTreeNode = { sessionId: session.id, depth, agent: session.agent, title: session.title || 'Untitled session', state: sessionMarkState(s, session) ?? 'ended' };
    const model = tl?.info.model ?? session.model;
    if (model !== undefined) node.model = model;
    if (session.billing !== undefined) node.billing = session.billing;
    const ctx = sessionContext(s, session);
    if (ctx !== undefined) node.context = ctx;
    const u = tl?.usage;
    if (u && (u.inputTokens !== undefined || u.outputTokens !== undefined)) node.tokens = (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
    if (session.billing === 'metered' && u?.costUsd !== undefined) {
      node.meteredUsd = u.costUsd;
      meteredUsd += u.costUsd;
    }
    return node;
  });
  return { nodes, meteredUsd };
}

// ---------------------------------------------------------------- machines and workspaces

export interface MachineSummary {
  /** Live sessions (helpers included). */
  live: number;
  waiting: number;
  online: boolean;
  /** Counts come from the last known state (machine offline). */
  cached: boolean;
  /** Agents whose installed version bizzi doesn't support (spec §7: warning on the machine header). */
  unsupported: AgentKind[];
  /** Sessions running an older agent version than the installed one ("updates pending: N sessions"). */
  staleSessions: number;
}

export function selectMachineSummary(s: BizziState, machineId: string): MachineSummary {
  let live = 0;
  let waiting = 0;
  for (const x of Object.values(s.sessions)) {
    if (x.machineId !== machineId) continue;
    const st = sessionMarkState(s, x);
    if (!st) continue;
    live++;
    if (st === 'waiting') waiting++;
  }
  const online = s.role === 'hub' ? (s.machines[machineId]?.online ?? false) : s.connection.state === 'open' && s.machine?.id === machineId;
  const agents: readonly AgentListing[] = s.agents[machineId] ?? [];
  const unsupported = agents.filter((a) => a.installed && a.support === 'unsupported').map((a) => a.agent);
  const staleSessions = agents.reduce((n, a) => n + (a.staleSessions ?? 0), 0);
  return { live, waiting, online, cached: !online, unsupported, staleSessions };
}

export function machineSummaryEqual(a: MachineSummary, b: MachineSummary): boolean {
  return (
    a.live === b.live &&
    a.waiting === b.waiting &&
    a.online === b.online &&
    a.cached === b.cached &&
    a.staleSessions === b.staleSessions &&
    a.unsupported.length === b.unsupported.length &&
    a.unsupported.every((x, i) => x === b.unsupported[i])
  );
}

/** "6 · 1 waiting", "2 (cached)", "" when nothing runs. */
export function machineTotalsLabel(m: MachineSummary): string {
  if (m.live === 0) return m.cached ? '0 (cached)' : '';
  const base = m.waiting > 0 ? `${m.live} · ${m.waiting} waiting` : String(m.live);
  return m.cached ? `${base} (cached)` : base;
}

export interface WorkspaceTreeRow {
  workspace: WorkspaceInfo;
  /** 1 for worktrees grouped under their parent repo. */
  depth: number;
}

/** A machine's workspaces by name, worktrees grouped under the repo they came from. */
export function selectMachineWorkspaces(s: BizziState, machineId: string): WorkspaceTreeRow[] {
  const all = Object.values(s.workspaces ?? {})
    .filter((w) => w.machineId === machineId)
    .sort((a, b) => a.name.localeCompare(b.name));
  const ids = new Set(all.map((w) => w.id));
  const children = new Map<string, WorkspaceInfo[]>();
  for (const w of all) if (w.parentWorkspaceId && ids.has(w.parentWorkspaceId)) push(children, w.parentWorkspaceId, w);
  const out: WorkspaceTreeRow[] = [];
  for (const w of all) {
    if (w.parentWorkspaceId && ids.has(w.parentWorkspaceId)) continue;
    out.push({ workspace: w, depth: 0 });
    for (const c of children.get(w.id) ?? []) out.push({ workspace: c, depth: 1 });
  }
  return out;
}

export function workspaceTreeEqual(a: WorkspaceTreeRow[], b: WorkspaceTreeRow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i]?.workspace !== b[i]?.workspace || a[i]?.depth !== b[i]?.depth) return false;
  return true;
}

/** Everything that waits on your answer, across every machine (the Now badge): sessions, plan gates, restart offers, knowledge suggestions. */
export function selectWaitingCount(s: BizziState): number {
  let n = 0;
  for (const x of Object.values(s.sessions)) if (sessionMarkState(s, x) === 'waiting') n++;
  // Pipeline gates wait on you too (docs/pipelines.md).
  for (const p of Object.values(s.pipelines ?? {})) if (p.status === 'waiting' && p.gate) n++;
  return n + selectRestartPrompts(s).length + selectKnowledgeSuggestionCount(s);
}

/** Installed agents bizzi doesn't support, per machine (inbox alerts). */
export function selectUnsupportedAgents(s: BizziState): { machineId: string; agent: AgentListing }[] {
  const out: { machineId: string; agent: AgentListing }[] = [];
  for (const [machineId, list] of Object.entries(s.agents)) for (const a of list) if (a.installed && a.support === 'unsupported') out.push({ machineId, agent: a });
  return out;
}

// ---- restart policy `ask` (updates.md §6)

/** A live session on an older agent process whose machine asks before restarting it (inbox item). */
export interface RestartPrompt {
  session: SessionInfo;
  /** What the session's process runs and what is installed now. */
  running: string;
  installed: string;
}

/**
 * Sessions waiting for you to restart them onto a new agent version: restart policy `ask`, the
 * session's process older than the installed version (the version chip's rule), not ended or failed.
 */
export function selectRestartPrompts(s: BizziState): RestartPrompt[] {
  const out: RestartPrompt[] = [];
  for (const x of Object.values(s.sessions)) {
    const running = x.agentVersion;
    if (!running) continue;
    const listing = s.agents[x.machineId]?.find((a) => a.agent === x.agent);
    if (!listing || listing.restartPolicy !== 'ask' || !listing.installed || !listing.version || listing.version === running) continue;
    const status = selectSessionStatus(s, x.id);
    if (status === 'ended' || status === 'failed') continue;
    out.push({ session: x, running, installed: listing.version });
  }
  out.sort((a, b) => (a.session.updatedAt < b.session.updatedAt ? 1 : a.session.updatedAt > b.session.updatedAt ? -1 : 0));
  return out;
}

export function restartPromptsEqual(a: readonly RestartPrompt[], b: readonly RestartPrompt[]): boolean {
  return a.length === b.length && a.every((x, i) => x.session === b[i]?.session && x.installed === b[i]?.installed && x.running === b[i]?.running);
}

/**
 * Phone layout: more than three marks collapse to counts per state (`⚠1 ◐2 ●3`), in mark order.
 * Returns null when the marks fit.
 */
export function collapsedCounts(row: WorkspaceRowModel, max = 3): { state: MarkState; n: number }[] | null {
  if (row.marks.length <= max) return null;
  const per = emptyCounts();
  for (const m of row.marks) per[m.state]++;
  return MARK_STATES.filter((k) => per[k] > 0).map((state) => ({ state, n: per[state] }));
}
