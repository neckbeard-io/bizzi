// What the sidebar shows, logged as it changes: a session appearing or disappearing from the list of
// open sessions, or its shown status changing, with where that status came from. A window's view of
// its sessions otherwise leaves no trace, so a list that briefly showed the wrong sessions (after a
// restart, a reconnect, a cache load) can't be explained afterwards.
import type { Logger, SessionStatus } from '@bizzi/protocol';
import { sessionMarkState } from './sidebar.ts';
import { selectSessionStatus } from './store.ts';
import type { BizziState, BizziStore } from './store.ts';

/** One session as the sidebar last showed it. */
export interface ShownSession {
  /** Listed among the open sessions (the sidebar shows it under its workspace). */
  shown: boolean;
  /** The status the UI uses: the session's timeline when it is watched, else the session list. */
  status: SessionStatus | null;
}

export interface SessionChange {
  sessionId: string;
  workspaceId: string;
  machineId: string;
  change: 'shown' | 'hidden' | 'status' | 'gone';
  from?: SessionStatus | null;
  to?: SessionStatus | null;
  /** The session list's status and the timeline's, when they differ from `to` (which one won). */
  listStatus?: SessionStatus;
  timelineStatus?: SessionStatus;
}

/** Every session's shown state now, and what changed since `prev` (null: the first look, no changes). */
export function diffShownSessions(
  prev: ReadonlyMap<string, ShownSession & { workspaceId: string; machineId: string }> | null,
  s: BizziState,
): { next: Map<string, ShownSession & { workspaceId: string; machineId: string }>; changes: SessionChange[] } {
  const next = new Map<string, ShownSession & { workspaceId: string; machineId: string }>();
  const changes: SessionChange[] = [];
  for (const x of Object.values(s.sessions)) {
    const status = selectSessionStatus(s, x.id);
    const cur = { shown: sessionMarkState(s, x) !== null, status, workspaceId: x.workspaceId, machineId: x.machineId };
    next.set(x.id, cur);
    if (!prev) continue;
    const old = prev.get(x.id);
    const base = { sessionId: x.id, workspaceId: x.workspaceId, machineId: x.machineId };
    const sources: Pick<SessionChange, 'listStatus' | 'timelineStatus'> = {};
    const tl = s.timelines[x.id]?.status;
    if (x.status !== status) sources.listStatus = x.status;
    if (tl && tl !== status) sources.timelineStatus = tl;
    if (!old) {
      if (cur.shown) changes.push({ ...base, change: 'shown', from: null, to: status, ...sources });
    } else if (old.shown !== cur.shown) {
      changes.push({ ...base, change: cur.shown ? 'shown' : 'hidden', from: old.status, to: status, ...sources });
    } else if (old.status !== status && cur.shown) {
      changes.push({ ...base, change: 'status', from: old.status, to: status, ...sources });
    }
  }
  if (prev) {
    for (const [id, old] of prev) {
      if (!next.has(id) && old.shown) changes.push({ sessionId: id, workspaceId: old.workspaceId, machineId: old.machineId, change: 'gone', from: old.status });
    }
  }
  return { next, changes };
}

/** Open sessions per workspace, for the summary lines. */
function shownByWorkspace(m: ReadonlyMap<string, ShownSession & { workspaceId: string }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of m.values()) if (v.shown) out[v.workspaceId] = (out[v.workspaceId] ?? 0) + 1;
  return out;
}

/** More changes than this at once are logged as one summary line. */
const MAX_LINES = 15;

/**
 * Log what the sidebar shows as it changes (see the file comment). Looks at most every `intervalMs`,
 * and only when sessions or timelines changed. Returns a stop function.
 */
export function logShownSessions(store: BizziStore, logger: Logger, opts: { intervalMs?: number } = {}): () => void {
  const intervalMs = opts.intervalMs ?? 250;
  const log = logger.child({ component: 'sidebar' });
  let prev: ReturnType<typeof diffShownSessions>['next'] | null = null;
  let seen: { sessions: unknown; timelines: unknown } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const check = (): void => {
    timer = null;
    const s = store.getState();
    if (seen && seen.sessions === s.sessions && seen.timelines === s.timelines) return;
    seen = { sessions: s.sessions, timelines: s.timelines };
    const first = prev === null;
    const { next, changes } = diffShownSessions(prev, s);
    prev = next;
    const conn = s.connection.state;
    if (first) {
      log.log('info', 'sidebar sessions', { open: [...next.values()].filter((v) => v.shown).length, total: next.size, connection: conn, byWorkspace: shownByWorkspace(next) });
      return;
    }
    if (changes.length === 0) return;
    if (changes.length > MAX_LINES) {
      const count = (c: SessionChange['change']): number => changes.filter((x) => x.change === c).length;
      log.log('info', 'sidebar sessions changed', {
        changes: changes.length,
        shown: count('shown'),
        hidden: count('hidden'),
        gone: count('gone'),
        status: count('status'),
        connection: conn,
        open: [...next.values()].filter((v) => v.shown).length,
        byWorkspace: shownByWorkspace(next),
      });
      return;
    }
    for (const c of changes) log.log('info', `sidebar session ${c.change}`, { ...c, connection: conn });
  };

  const unsub = store.subscribe(() => {
    if (!timer) timer = setTimeout(check, intervalMs);
  });
  check();
  return () => {
    unsub();
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
