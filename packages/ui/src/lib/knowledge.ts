// Pure helpers for the knowledge screens (docs/knowledge.md): scope labels, retargeting, filters.
import { AGENT_KINDS } from '@bizzi/protocol';
import type { MachineInboxCard } from '@bizzi/client';
import type {
  AgentKind,
  KnowledgeInboxCard,
  KnowledgeItemInfo,
  KnowledgePreset,
  KnowledgeScope,
  KnowledgeScopeLevel,
  MachineInfo,
  SessionInfo,
  UserPrefs,
  WorkspaceInfo,
} from '@bizzi/protocol';

/** Scope levels a person picks from (session is ephemeral, team is later). */
export const SCOPE_LEVELS: readonly KnowledgeScopeLevel[] = ['global', 'tag', 'machine', 'project', 'workspace'];

/** Scope levels agents can save at: their own machine is the widest (knowledge.md §3.3). Wider is yours to decide. */
export const AGENT_SCOPE_LEVELS: readonly KnowledgeScopeLevel[] = ['machine', 'project', 'workspace'];

/** Agents knowledge can be limited to (plain shells don't read knowledge). */
export const KNOWLEDGE_AGENTS: readonly AgentKind[] = AGENT_KINDS.filter((a) => a !== 'shell');

export const MEMORY_KINDS: readonly string[] = ['fact', 'preference', 'decision', 'gotcha', 'procedure', 'reference', 'todo'];

export const SCOPE_HELP: Record<KnowledgeScopeLevel, string> = {
  global: 'You, every project (other machines only through a group or sharing)',
  tag: 'Every machine with this tag, every project',
  machine: 'One machine, every project on it',
  project: 'One project, in every workspace it is checked out in',
  workspace: 'Only this directory on this machine',
  session: 'This session only',
  team: 'Shared with your team',
};

export const PRESETS: readonly { value: KnowledgePreset; label: string; description: string }[] = [
  { value: 'trusting', label: 'Trusting', description: 'Everything agents write goes live immediately; prune later.' },
  { value: 'balanced', label: 'Balanced', description: 'Memories and the rules you ask for go live, with an undo. Rules an agent comes up with wait for your OK.' },
  { value: 'strict', label: 'Strict', description: 'Only what you write goes live. Everything agents save waits for your OK, even what you asked for.' },
];

/** What the scope labels and retargeting need from the store. */
export interface ScopeContext {
  machines: Readonly<Record<string, MachineInfo>>;
  workspaces: Readonly<Record<string, WorkspaceInfo>> | null;
  sessions: Readonly<Record<string, SessionInfo>>;
}

/** Display name of a project id: the workspaces linked to it, else the id without its prefix. */
export function projectName(projectId: string, ctx: ScopeContext): string {
  const names = [...new Set(Object.values(ctx.workspaces ?? {}).filter((w) => w.projectId === projectId).map((w) => w.name))];
  if (names.length) return names.join(', ');
  return projectId.replace(/^p_/, '');
}

/** "global", "machine · server-a", "workspace · acme-shop", "project · acme". */
export function scopeLabel(scope: KnowledgeScope, ctx: ScopeContext): string {
  switch (scope.level) {
    case 'tag':
      return scope.tag ? `tag · ${scope.tag}` : 'tag';
    case 'machine': {
      const id = scope.machineId;
      return id ? `machine · ${ctx.machines[id]?.name ?? id}` : 'machine';
    }
    case 'workspace': {
      const id = scope.workspaceId;
      return id ? `workspace · ${ctx.workspaces?.[id]?.name ?? id}` : 'workspace';
    }
    case 'project':
      return scope.projectId ? `project · ${projectName(scope.projectId, ctx)}` : 'project';
    case 'session': {
      const id = scope.sessionId;
      return id ? `session · ${ctx.sessions[id]?.title ?? id}` : 'session';
    }
    default:
      return scope.level;
  }
}

/**
 * How far a global item saved on `machineId` really applies, in words: with knowledge kept apart that is the
 * machine itself and its group, not everywhere.
 */
export function globalReach(machineId: string, machines: ScopeContext['machines'], prefs: Pick<UserPrefs, 'knowledgeIsolation' | 'machineGroups'> | null | undefined): string {
  if (prefs?.knowledgeIsolation === false) return 'every project, on every machine';
  const name = machines[machineId]?.name ?? machineId;
  const group = prefs?.machineGroups?.find((g) => g.machineIds.includes(machineId));
  return group && group.machineIds.length > 1 ? `every project, on ${name} and the rest of “${group.name}”` : `every project, on ${name} only`;
}

export function sameScope(a: KnowledgeScope | undefined, b: KnowledgeScope | undefined): boolean {
  if (!a || !b) return a === b;
  return a.level === b.level && a.tag === b.tag && a.machineId === b.machineId && a.projectId === b.projectId && a.workspaceId === b.workspaceId && a.sessionId === b.sessionId;
}

/** Stable key for grouping by scope (`knowledge.accept` takes one scope per call). */
export function scopeKey(scope: KnowledgeScope | undefined): string {
  if (!scope) return '';
  return [scope.level, scope.tag ?? '', scope.machineId ?? '', scope.projectId ?? '', scope.workspaceId ?? '', scope.sessionId ?? ''].join('|');
}

/**
 * The item moved to another scope level, filling ids from what it is attached to: its own scope, then
 * its source session → workspace → project / machine. Null when the needed id cannot be found.
 */
export function retargetScope(item: Pick<KnowledgeItemInfo, 'scope' | 'source'>, level: KnowledgeScopeLevel, ctx: ScopeContext): KnowledgeScope | null {
  if (item.scope.level === level) return item.scope;
  const sessionId = item.scope.sessionId ?? item.source.sessionId;
  const session = sessionId ? ctx.sessions[sessionId] : undefined;
  const workspaceId = item.scope.workspaceId ?? session?.workspaceId;
  const workspace = workspaceId ? ctx.workspaces?.[workspaceId] : undefined;
  switch (level) {
    case 'global':
      return { level: 'global' };
    case 'tag': {
      // The first tag of the machine it came from; null when that machine has none.
      const machineId = item.scope.machineId ?? workspace?.machineId ?? session?.machineId ?? item.source.machineId;
      const tag = machineId ? ctx.machines[machineId]?.tags[0] : undefined;
      return tag ? { level: 'tag', tag } : null;
    }
    case 'machine': {
      const machineId = item.scope.machineId ?? workspace?.machineId ?? session?.machineId ?? item.source.machineId;
      return machineId ? { level: 'machine', machineId } : null;
    }
    case 'workspace':
      return workspaceId ? { level: 'workspace', workspaceId } : null;
    case 'project': {
      const projectId = item.scope.projectId ?? workspace?.projectId;
      return projectId ? { level: 'project', projectId } : null;
    }
    case 'session':
      return sessionId ? { level: 'session', sessionId } : null;
    case 'team':
      return { level: 'team' };
  }
}

/** Whether an item applies to an agent (no `appliesTo` = every agent). */
export function matchesAgent(item: Pick<KnowledgeItemInfo, 'appliesTo'>, agent: AgentKind | 'all'): boolean {
  if (agent === 'all') return true;
  return !item.appliesTo?.length || item.appliesTo.includes(agent);
}

export function filterByAgent<T extends Pick<KnowledgeItemInfo, 'appliesTo'>>(items: readonly T[], agent: AgentKind | 'all'): T[] {
  return agent === 'all' ? [...items] : items.filter((i) => matchesAgent(i, agent));
}

/** "2 suggested memories, 1 rule" (the first count carries "suggested"). */
export function cardSummary(card: Pick<KnowledgeInboxCard, 'items'>): string {
  const rules = card.items.filter((i) => i.type === 'rule').length;
  const memories = card.items.length - rules;
  const parts: [number, string][] = [];
  if (memories) parts.push([memories, memories === 1 ? 'memory' : 'memories']);
  if (rules) parts.push([rules, rules === 1 ? 'rule' : 'rules']);
  if (!parts.length) return 'No suggestions';
  return parts.map(([n, word], i) => `${n} ${i === 0 ? 'suggested ' : ''}${word}`).join(', ');
}

/** The cards with only what waits for a decision; changes that are already live are listed under Knowledge › Changes. */
export function suggestionCards(cards: readonly MachineInboxCard[]): MachineInboxCard[] {
  return cards.map((c) => ({ ...c, items: c.items.filter((i) => i.status === 'suggested') })).filter((c) => c.items.length > 0);
}

/** When an item was first saved and, if it was edited since, when this version was written. */
export function itemDates(item: Pick<KnowledgeItemInfo, 'createdAt' | 'firstSavedAt'>): { saved: string; edited?: string } {
  const saved = item.firstSavedAt ?? item.createdAt;
  return item.createdAt > saved ? { saved, edited: item.createdAt } : { saved };
}

export interface TextChange {
  type: 'same' | 'add' | 'del';
  text: string;
}

/** Above this many word pairs, the texts are shown whole instead of compared. */
const MAX_DIFF_CELLS = 2_000_000;

/** What changed between two texts, word by word (rules are often one long line, so lines say too little). */
export function wordDiff(before: string, after: string): TextChange[] {
  const out: TextChange[] = [];
  const push = (type: TextChange['type'], text: string): void => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last?.type === type) last.text += text;
    else out.push({ type, text });
  };
  const a = before.match(/\s+|\S+/g) ?? [];
  const b = after.match(/\s+|\S+/g) ?? [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  push('same', a.slice(0, start).join(''));
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  if (x.length * y.length > MAX_DIFF_CELLS) {
    push('del', x.join(''));
    push('add', y.join(''));
  } else {
    // Longest common subsequence, from the end so it can be walked forwards.
    const w = y.length + 1;
    const len = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        len[i * w + j] = x[i] === y[j] ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        push('same', x[i++]!);
        j++;
      } else if (i < x.length && (j >= y.length || len[(i + 1) * w + j]! >= len[i * w + j + 1]!)) push('del', x[i++]!);
      else push('add', y[j++]!);
    }
  }
  push('same', a.slice(a.length - end).join(''));
  return out;
}

/** "a, b ,, c" → ["a", "b", "c"] (deduplicated, trimmed). */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map((t) => t.trim().replace(/^#/, '')).filter(Boolean))];
}

export interface ProjectOption {
  projectId: string;
  label: string;
}

/** Every tag set on any known machine, plus extra ones (e.g. the item being edited), sorted. */
export function knownTags(ctx: Pick<ScopeContext, 'machines'>, extra: readonly (string | undefined)[] = []): string[] {
  const tags = new Set<string>();
  for (const m of Object.values(ctx.machines)) for (const t of m.tags) tags.add(t);
  for (const e of extra) if (e) tags.add(e);
  return [...tags].sort();
}

/** Projects known from workspace links, plus any extra ids (e.g. the item being edited). */
export function projectOptions(ctx: ScopeContext, extra: readonly (string | undefined)[] = []): ProjectOption[] {
  const ids = new Set<string>();
  for (const w of Object.values(ctx.workspaces ?? {})) if (w.projectId) ids.add(w.projectId);
  for (const e of extra) if (e) ids.add(e);
  return [...ids].map((projectId) => ({ projectId, label: projectName(projectId, ctx) })).sort((a, b) => a.label.localeCompare(b.label));
}

/** Whether a scope names the id its level needs. */
export function scopeComplete(scope: KnowledgeScope): boolean {
  switch (scope.level) {
    case 'tag':
      return !!scope.tag;
    case 'machine':
      return !!scope.machineId;
    case 'project':
      return !!scope.projectId;
    case 'workspace':
      return !!scope.workspaceId;
    case 'session':
      return !!scope.sessionId;
    default:
      return true;
  }
}

/** Split accept decisions into one call per target scope (undefined = keep each item's own scope). */
export function groupByScope(entries: readonly { id: string; scope?: KnowledgeScope | undefined }[]): { scope?: KnowledgeScope; ids: string[] }[] {
  const groups = new Map<string, { scope?: KnowledgeScope; ids: string[] }>();
  for (const e of entries) {
    const key = scopeKey(e.scope);
    let g = groups.get(key);
    if (!g) {
      g = e.scope ? { scope: e.scope, ids: [] } : { ids: [] };
      groups.set(key, g);
    }
    g.ids.push(e.id);
  }
  return [...groups.values()];
}

// ---- Add to AGENTS.md (knowledge.md §8)

/** Tag the node puts on items written into an AGENTS.md; they aren't offered again. */
export const PROMOTED_TAG = 'promoted';

/** Whether an item's scope reaches sessions in `workspace` (the node checks this again). */
export function reachesWorkspace(item: Pick<KnowledgeItemInfo, 'scope'>, workspace: WorkspaceInfo, machine?: Pick<MachineInfo, 'tags'>): boolean {
  const s = item.scope;
  switch (s.level) {
    case 'global':
      return true;
    case 'tag':
      return !!s.tag && (machine?.tags ?? []).includes(s.tag);
    case 'machine':
      return s.machineId === workspace.machineId;
    case 'project':
      return !!workspace.projectId && s.projectId === workspace.projectId;
    case 'workspace':
      return s.workspaceId === workspace.id;
    default:
      return false;
  }
}

/** Memories "Add to AGENTS.md…" offers for a workspace: active, reaching it, not promoted yet; most specific scope first. */
export function promotionCandidates(items: readonly KnowledgeItemInfo[], workspace: WorkspaceInfo, machine?: Pick<MachineInfo, 'tags'>): KnowledgeItemInfo[] {
  const rank: Partial<Record<KnowledgeScopeLevel, number>> = { workspace: 0, project: 1, machine: 2, tag: 3, global: 4 };
  return items
    .filter((i) => i.type === 'memory' && i.status === 'active' && !i.tags.includes(PROMOTED_TAG) && reachesWorkspace(i, workspace, machine))
    .sort((a, b) => (rank[a.scope.level] ?? 9) - (rank[b.scope.level] ?? 9) || a.title.localeCompare(b.title));
}
