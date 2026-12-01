// Go to… (⌘K): sessions, workspaces and machines by name, ranked. Pure; the dialog is
// views/QuickSwitch.tsx, which adds matches from conversation text (`history.search`).
import type { BizziState } from '@bizzi/client';
import type { AgentKind, SessionInfo, SessionStatus } from '@bizzi/protocol';
import { AGENT_LABEL } from './states.ts';

export type SwitchKind = 'session' | 'workspace' | 'machine';

export interface SwitchEntry {
  kind: SwitchKind;
  id: string;
  title: string;
  /** Lower-cased text the query is matched against: the title and what identifies it (agent, workspace, machine, …). */
  haystack: string;
  machineId?: string;
  workspaceId?: string;
  agent?: AgentKind;
  status?: SessionStatus;
  /** Live (not ended) session, or an online machine; ranks first among equals. */
  live: boolean;
  updatedAt: string;
}

/** Query words, lower-cased. Every one must match. */
export function queryTokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * How well `tokens` match (lower is better), or null when one doesn't. Per word: the title starts with it (0),
 * a word of the title does (1), the title holds it (2), only the rest of the haystack does (4).
 */
export function matchScore(title: string, haystack: string, tokens: readonly string[]): number | null {
  const t = title.toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    if (t.startsWith(tok)) continue;
    const at = t.indexOf(tok);
    if (at > 0) score += /[\s\-_/.:#([]/.test(t[at - 1] ?? '') ? 1 : 2;
    else if (haystack.includes(tok)) score += 4;
    else return null;
  }
  return score;
}

function machineNames(s: BizziState): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of Object.values(s.machines)) out.set(m.id, m.name);
  if (s.machine) out.set(s.machine.id, s.machine.name);
  return out;
}

/** Everything Go to… can jump to. Sessions read their live status from an open timeline when there is one. */
export function switchEntries(s: BizziState): SwitchEntry[] {
  const names = machineNames(s);
  const out: SwitchEntry[] = [];
  for (const m of Object.values(s.machines)) {
    if (s.role === 'hub' && m.roles.includes('hub') && !m.roles.includes('node')) continue;
    out.push({
      kind: 'machine',
      id: m.id,
      title: m.name,
      haystack: m.name.toLowerCase(),
      machineId: m.id,
      live: m.online,
      updatedAt: '',
    });
  }
  if (s.machine && !s.machines[s.machine.id] && s.role !== 'hub') {
    out.push({
      kind: 'machine',
      id: s.machine.id,
      title: s.machine.name,
      haystack: s.machine.name.toLowerCase(),
      machineId: s.machine.id,
      live: true,
      updatedAt: '',
    });
  }
  const workspaces = s.workspaces ?? {};
  // A workspace is as recent as its latest session, so the ones you work in come first.
  const active = new Map<string, string>();
  for (const x of Object.values(s.sessions)) if ((active.get(x.workspaceId) ?? '') < x.updatedAt) active.set(x.workspaceId, x.updatedAt);
  for (const w of Object.values(workspaces)) {
    const hay = [w.name, w.path, w.branch ?? '', names.get(w.machineId) ?? ''].join(' ').toLowerCase();
    out.push({
      kind: 'workspace',
      id: w.id,
      title: w.name,
      haystack: hay,
      machineId: w.machineId,
      workspaceId: w.id,
      live: true,
      updatedAt: active.get(w.id) ?? w.createdAt,
    });
  }
  for (const x of Object.values(s.sessions)) {
    const status = s.timelines[x.id]?.status ?? x.status;
    const w = workspaces[x.workspaceId];
    const title = x.title || 'Untitled session';
    const hay = [title, AGENT_LABEL[x.agent] ?? x.agent, x.agent, x.model ?? '', w?.name ?? '', w?.branch ?? '', names.get(x.machineId) ?? ''].join(' ').toLowerCase();
    out.push({
      kind: 'session',
      id: x.id,
      title,
      haystack: hay,
      machineId: x.machineId,
      workspaceId: x.workspaceId,
      agent: x.agent,
      status,
      live: status !== 'ended',
      updatedAt: x.updatedAt,
    });
  }
  return out;
}

export interface SwitchGroup {
  kind: SwitchKind;
  entries: SwitchEntry[];
}

const GROUP_LIMIT: Record<SwitchKind, number> = {
  session: 8,
  workspace: 6,
  machine: 4,
};
/** Group order among equal best scores: live sessions lead the empty list; with a query, places before sessions. */
const KIND_ORDER_EMPTY: Record<SwitchKind, number> = {
  session: 0,
  workspace: 1,
  machine: 2,
};
const KIND_ORDER_QUERY: Record<SwitchKind, number> = {
  workspace: 0,
  machine: 1,
  session: 2,
};

/**
 * Matches grouped by kind, best first within a group (score, then live, then most recent). With an empty
 * query: the most recent live sessions and every workspace. Groups are ordered by their best match, so
 * typing a machine's name puts the machine above the sessions that merely run on it.
 */
export function rankEntries(entries: readonly SwitchEntry[], query: string): SwitchGroup[] {
  const tokens = queryTokens(query);
  const scored: { e: SwitchEntry; score: number }[] = [];
  for (const e of entries) {
    if (tokens.length === 0) {
      if (e.kind === 'session' && !e.live) continue;
      scored.push({ e, score: 0 });
      continue;
    }
    const score = matchScore(e.title, e.haystack, tokens);
    if (score !== null) scored.push({ e, score });
  }
  const groups = new Map<SwitchKind, { e: SwitchEntry; score: number }[]>();
  for (const x of scored) {
    const g = groups.get(x.e.kind);
    if (g) g.push(x);
    else groups.set(x.e.kind, [x]);
  }
  const out: (SwitchGroup & { best: number })[] = [];
  for (const [kind, list] of groups) {
    list.sort((a, b) => a.score - b.score || Number(b.e.live) - Number(a.e.live) || (a.e.updatedAt < b.e.updatedAt ? 1 : a.e.updatedAt > b.e.updatedAt ? -1 : a.e.title.localeCompare(b.e.title)));
    const entries = list.slice(0, GROUP_LIMIT[kind]).map((x) => x.e);
    out.push({ kind, entries, best: list[0]?.score ?? 0 });
  }
  const order = tokens.length === 0 ? KIND_ORDER_EMPTY : KIND_ORDER_QUERY;
  out.sort((a, b) => a.best - b.best || order[a.kind] - order[b.kind]);
  return out.map(({ kind, entries }) => ({ kind, entries }));
}

/** History search snippets mark matches with [ ]: split into plain and matched parts. */
export function snippetParts(snippet: string): { text: string; hit: boolean }[] {
  const out: { text: string; hit: boolean }[] = [];
  const re = /\[([^\]]*)\]/g;
  let last = 0;
  for (let m = re.exec(snippet); m; m = re.exec(snippet)) {
    if (m.index > last) out.push({ text: snippet.slice(last, m.index), hit: false });
    if (m[1]) out.push({ text: m[1], hit: true });
    last = m.index + m[0].length;
  }
  if (last < snippet.length) out.push({ text: snippet.slice(last), hit: false });
  return out;
}

/** The `history.search` query for what was typed: the last word also as a prefix, since it's still being typed. */
export function textSearchQuery(q: string): string {
  const t = q.trim();
  return /[\p{L}\p{N}]$/u.test(t) && !t.includes('"') ? `${t}*` : t;
}

/** A session's name and what identifies it, lower-cased, for matching by name. */
export function sessionHaystack(s: Pick<SessionInfo, 'title' | 'agent' | 'model'>): string {
  return [s.title || 'Untitled session', AGENT_LABEL[s.agent] ?? s.agent, s.agent, s.model ?? ''].join(' ').toLowerCase();
}

/**
 * Session tree rows (a top-level session, then its helpers one level deeper) whose block has a session
 * `keep` accepts: a matching helper keeps its parent's row, a matching parent keeps its helpers.
 */
export function filterSessionBlocks<R extends { session: SessionInfo; depth: number }>(rows: readonly R[], keep: (s: SessionInfo) => boolean): R[] {
  const out: R[] = [];
  let block: R[] = [];
  const flush = (): void => {
    if (block.some((r) => keep(r.session))) out.push(...block);
    block = [];
  };
  for (const r of rows) {
    if (r.depth === 0) flush();
    block.push(r);
  }
  flush();
  return out;
}
