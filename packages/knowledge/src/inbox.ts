// Review inbox (§3.2): suggested items and "live + notice" items, batched one card per session.
// Accept (optionally re-scoped) / reject; for notice items, accept means dismiss and reject means undo.
// A notice for a version that a later edit replaced is folded into the newest version's notice.

import { BizziError } from '@bizzi/protocol';
import type { AgentKind } from '@bizzi/protocol';
import { applyActivation } from './pipeline.ts';
import { isScopeLevel, normalizeScope, scopeForLevel } from './scope.ts';
import type { KnowledgeStore } from './store.ts';
import type { KnowledgeItem, KnowledgeScope, ScopeLevel } from './types.ts';
import { FORGET_TAG } from './types.ts';

export interface InboxGroup {
  /** Session that produced the items; null for items without one (harvest, UI). */
  sessionId: string | null;
  agent?: AgentKind;
  /** Waiting for a decision. */
  suggested: KnowledgeItem[];
  /** Already live (or already forgotten) with an undo. */
  notices: KnowledgeItem[];
  counts: { memories: number; rules: number; forgets: number };
  /** Newest change in the group (ISO). Groups are sorted newest first. */
  latestAt: string;
}

export interface InboxFilter {
  projectId?: string;
  sessionId?: string;
}

export function isForgetRequest(item: KnowledgeItem): boolean {
  return item.tags.includes(FORGET_TAG);
}

export function listInbox(store: KnowledgeStore, filter: InboxFilter = {}): InboxGroup[] {
  const pending = store.list({ status: 'suggested' });
  // A replaced version is not shown on its own: the edit that replaced it carries the notice.
  const notices = store.list({ noticePending: true }).filter((i) => i.status !== 'superseded');
  const groups = new Map<string, InboxGroup>();
  const keep = (i: KnowledgeItem) =>
    (filter.sessionId === undefined || i.source.sessionId === filter.sessionId) &&
    (filter.projectId === undefined || i.scope.projectId === filter.projectId || i.source.projectId === filter.projectId);
  const groupFor = (i: KnowledgeItem): InboxGroup => {
    const key = i.source.sessionId ?? '';
    let g = groups.get(key);
    if (!g) {
      g = {
        sessionId: i.source.sessionId ?? null,
        ...(i.source.agent !== undefined ? { agent: i.source.agent } : {}),
        suggested: [],
        notices: [],
        counts: { memories: 0, rules: 0, forgets: 0 },
        latestAt: i.updatedAt,
      };
      groups.set(key, g);
    }
    if (i.updatedAt > g.latestAt) g.latestAt = i.updatedAt;
    if (isForgetRequest(i)) g.counts.forgets++;
    else if (i.type === 'rule') g.counts.rules++;
    else g.counts.memories++;
    return g;
  };
  for (const i of pending) if (keep(i)) groupFor(i).suggested.push(i);
  for (const i of notices) if (keep(i)) groupFor(i).notices.push(i);
  return [...groups.values()].sort((a, b) => (a.latestAt < b.latestAt ? 1 : a.latestAt > b.latestAt ? -1 : 0));
}

/** How long a change stays listed (and undoable) after you mark it as seen. */
export const SEEN_CHANGES_DAYS = 30;

export interface LiveChange {
  item: KnowledgeItem;
  action: 'added' | 'updated' | 'forgot';
  /** When it went live. */
  at: string;
  seenAt?: string;
  /** `updated`: the version it replaced. */
  previous?: KnowledgeItem;
}

/**
 * Changes that went live with a notice, newest first: all the unseen ones, and seen ones for
 * SEEN_CHANGES_DAYS after they were made. A replaced version is covered by the edit that replaced it.
 */
export function listChanges(store: KnowledgeStore): LiveChange[] {
  const cutoff = new Date(store.nowMs() - SEEN_CHANGES_DAYS * 86_400_000).toISOString();
  return store
    .list({ noticed: true, status: ['active', 'deleted'] })
    .map((item): LiveChange => {
      const previous = item.supersedes?.map((id) => store.get(id)).find((p) => p !== undefined);
      return {
        item,
        action: item.status === 'deleted' ? 'forgot' : item.supersedes?.length ? 'updated' : 'added',
        at: item.noticeAt ?? item.createdAt,
        ...(item.noticePending ? {} : { seenAt: item.seenAt ?? item.updatedAt }),
        ...(previous && item.status !== 'deleted' ? { previous } : {}),
      };
    })
    .filter((c) => c.seenAt === undefined || c.at >= cutoff)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

function rescope(item: KnowledgeItem, scope: ScopeLevel | KnowledgeScope): KnowledgeScope {
  if (typeof scope !== 'string') return normalizeScope(scope);
  if (!isScopeLevel(scope)) throw new BizziError('bad_request', `unknown scope level: ${scope}`);
  const ids = {
    machineId: item.scope.machineId ?? item.source.machineId,
    ...(item.scope.projectId ?? item.source.projectId ? { projectId: item.scope.projectId ?? item.source.projectId } : {}),
    ...(item.scope.workspaceId ?? item.source.workspaceId ? { workspaceId: item.scope.workspaceId ?? item.source.workspaceId } : {}),
    ...(item.scope.sessionId ?? item.source.sessionId ? { sessionId: item.scope.sessionId ?? item.source.sessionId } : {}),
    ...(item.scope.teamId ? { teamId: item.scope.teamId } : {}),
  };
  return scopeForLevel(scope, ids);
}

export interface AcceptOptions {
  /** Edit the scope while accepting: a level (ids taken from the item's origin) or a full scope. */
  scope?: ScopeLevel | KnowledgeScope;
}

/** The live versions that replaced `id` since (following edits of edits), oldest first. */
export function currentVersions(store: KnowledgeStore, id: string): KnowledgeItem[] {
  const out: KnowledgeItem[] = [];
  const seen = new Set<string>([id]);
  const queue = [id];
  while (queue.length > 0) {
    for (const next of store.supersededBy(queue.shift()!)) {
      if (seen.has(next.id) || next.tags.includes(FORGET_TAG)) continue;
      seen.add(next.id);
      if (next.status === 'active') out.push(next);
      else if (next.status === 'superseded') queue.push(next.id);
    }
  }
  return out;
}

/**
 * A suggested edit (or forget request) whose target another edit has replaced since it was made.
 * Accepting it would leave both versions live, so it is refused, naming the current version.
 */
function assertNotOutdated(store: KnowledgeStore, item: KnowledgeItem): void {
  for (const target of item.supersedes ?? []) {
    const prev = store.get(target);
    if (!prev || prev.status !== 'superseded') continue;
    const now = currentVersions(store, target).filter((v) => v.id !== item.id);
    if (now.length === 0) continue;
    const ids = now.map((v) => `[${v.id}]`).join(', ');
    throw new BizziError(
      'conflict',
      `this ${item.tags.includes(FORGET_TAG) ? 'forget request' : 'edit'} is outdated: ${ids} replaced [${target}] after it was suggested. ` +
        'Reject it, then make the change on the current version.',
      { outdated: true, current: now.map((v) => v.id) },
    );
  }
}

/** Accept a suggestion (it goes live) or acknowledge a notice. */
export function acceptItem(store: KnowledgeStore, id: string, opts: AcceptOptions = {}): KnowledgeItem {
  return store.transaction(() => {
    const item = store.require(id);
    const scope = opts.scope !== undefined ? rescope(item, opts.scope) : undefined;
    if (item.status === 'suggested') {
      assertNotOutdated(store, item);
      const live = store.patch(id, { status: 'active', noticePending: false, ...(scope ? { scope } : {}) });
      applyActivation(store, live);
      return store.require(id);
    }
    if (item.noticePending) {
      clearReplacedNotices(store, item);
      return store.patch(id, { noticePending: false, seenAt: store.nowIso(), ...(scope ? { scope } : {}) });
    }
    throw new BizziError('conflict', `knowledge item ${id} is not in the inbox (status ${item.status})`);
  });
}

/** Dismissing an edit's notice also dismisses the notices of the versions it replaced. */
function clearReplacedNotices(store: KnowledgeStore, item: KnowledgeItem): void {
  const seen = new Set<string>([item.id]);
  const queue = [...(item.supersedes ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const prev = store.get(id);
    if (!prev || prev.status !== 'superseded') continue;
    if (prev.noticePending) store.patch(id, { noticePending: false, seenAt: store.nowIso() });
    queue.push(...(prev.supersedes ?? []));
  }
}

/** Reject a suggestion, or undo a "live + notice" change, seen or not. */
export function rejectItem(store: KnowledgeStore, id: string): KnowledgeItem {
  return store.transaction(() => {
    const item = store.require(id);
    if (item.status === 'suggested') return store.patch(id, { status: 'deleted', noticePending: false });
    if (item.noticeAt !== undefined && item.status === 'active') {
      // Undo: retire it and bring back what it replaced.
      for (const prev of item.supersedes ?? []) {
        const p = store.get(prev);
        if (p && p.status === 'superseded') store.setStatus(prev, 'active');
      }
      return store.patch(id, { status: 'deleted', noticeAt: null });
    }
    if (item.noticeAt !== undefined && item.status === 'deleted') {
      // Undo a forget.
      return store.patch(id, { status: 'active', noticeAt: null });
    }
    throw new BizziError('conflict', `knowledge item ${id} is not in the inbox (status ${item.status})`);
  });
}

export function acceptItems(store: KnowledgeStore, ids: string[], opts: AcceptOptions = {}): KnowledgeItem[] {
  return store.transaction(() => ids.map((id) => acceptItem(store, id, opts)));
}

export function rejectItems(store: KnowledgeStore, ids: string[]): KnowledgeItem[] {
  return store.transaction(() => ids.map((id) => rejectItem(store, id)));
}
