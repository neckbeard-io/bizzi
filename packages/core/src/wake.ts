// Tells a session when one of its helpers finishes, starts waiting on the user, or fails, so it doesn't have
// to sit in session_wait (spec §12.5; the hive, §12.6, is built on it). No agent takes a notice from an MCP
// server while it is idle, but every structured one takes a message: bizzi starts an automatic turn, once the
// session's own turn is over. Changes are batched, and a helper the parent waited on, read or stopped since
// is left out.
import { GLOBAL_CHANNEL, PIPELINE_ID_PREFIX, sessionChannel, type ChannelEvent, type Logger, type SessionInfo, type SessionStatus } from '@bizzi/protocol';
import type { EventBus } from './bus.ts';
import type { Sessions } from './sessions.ts';
import type { Store } from './store.ts';

const PENDING_KEY = 'orchestration.wakes';

/** How long changes are collected after the first one before the parent is woken. */
export const WAKE_BATCH_MS = 3_000;
/** Automatic turns in a row with no message from the user before bizzi stops waking a session. */
export const MAX_WAKES = 20;
/** How much of a helper's last reply goes into the wake message. */
const REPLY_CHARS = 300;
/** Retry while the parent is busy, in case no status change comes to trigger it. */
const BUSY_RETRY_MS = 1_000;

export type HelperChange = 'done' | 'waiting' | 'failed';

/** What a helper's status change means for its parent, if anything. `turnEnded`: a turn completed with it. */
export function helperChange(prev: SessionStatus | undefined, next: SessionStatus, turnEnded = false): HelperChange | undefined {
  if (prev === next) return undefined;
  if (next === 'failed') return 'failed';
  if (next === 'waiting_input' || next === 'waiting_approval') return 'waiting';
  if (next === 'idle' && (prev === 'running' || turnEnded)) return 'done';
  return undefined;
}

/**
 * Whether bizzi messages `parent` about `helper`. A hive hears of every helper; any other session of its
 * children, not of work it handed off. Not a pipeline stage: the next stage starts when its turn ends, so it
 * must not carry on afterwards. Nor a parent on another machine: its bizzi only sees the helper's state when
 * it waits on it or reads it.
 */
export function isWoken(parent: SessionInfo, helper: SessionInfo): boolean {
  if (helper.spawnedByMachineId || parent.mode !== 'structured') return false;
  if (parent.role === 'hive') return true;
  return helper.scope === 'child' && !parent.group?.startsWith(PIPELINE_ID_PREFIX);
}

export interface HelperWakerDeps {
  sessions: Sessions;
  bus: EventBus;
  logger: Logger;
  /** Keeps notices not given yet over a restart. */
  store?: Store;
  /** A message is waiting for this helper: it has another turn to come. */
  held?: (helperId: string) => boolean;
  batchMs?: number;
  maxWakes?: number;
}

interface Pending {
  kind: HelperChange;
  /** Order of the change, compared with when the parent last looked at the helper. */
  tick: number;
}

export class HelperWaker {
  readonly #d: HelperWakerDeps;
  readonly #log: Logger;
  readonly #batchMs: number;
  readonly #maxWakes: number;
  readonly #off: () => void;
  #tick = 0;
  /** Last status seen per session. */
  readonly #status = new Map<string, SessionStatus>();
  /** Last finished turn seen per session (SessionInfo.doneSeq). */
  readonly #doneSeq = new Map<string, number>();
  /** Helpers whose parent is interrupting them: that turn's end is no news. */
  readonly #interrupting = new Set<string>();
  /** Per parent: helper → its latest change not yet reported. */
  readonly #pending = new Map<string, Map<string, Pending>>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  /** Parents whose batch is due, waiting for their turn to end. */
  readonly #due = new Set<string>();
  /** Helper → tick when its parent last waited on or read it. */
  readonly #seen = new Map<string, number>();
  /** Per parent: wakes since the user's last message, and how many messages the user had sent then. */
  readonly #wakes = new Map<string, { count: number; userSends: number; stopped: boolean }>();
  #closed = false;

  constructor(deps: HelperWakerDeps) {
    this.#d = deps;
    this.#log = deps.logger.child({ component: 'helper-wake' });
    this.#batchMs = deps.batchMs ?? WAKE_BATCH_MS;
    this.#maxWakes = deps.maxWakes ?? MAX_WAKES;
    for (const s of deps.sessions.list()) {
      this.#status.set(s.id, s.status);
      this.#doneSeq.set(s.id, s.doneSeq ?? 0);
    }
    this.#load();
    this.#off = deps.bus.on(GLOBAL_CHANNEL, (ev) => {
      if (ev.type === 'session.updated') this.#onUpdate(ev.data.session);
      else if (ev.type === 'session.removed') this.#forget(ev.data.sessionId);
    });
  }

  close(): void {
    this.#closed = true;
    this.#off();
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
    this.#pending.clear();
    this.#due.clear();
  }

  /** The parent waited on or read `helperId`: changes up to now are known to it. */
  seen(helperId: string): void {
    this.#seen.set(helperId, ++this.#tick);
  }

  /** The parent interrupts `helperId` with `interrupt`: don't tell it that the turn ended. */
  async interrupting(helperId: string, interrupt: () => Promise<void>): Promise<void> {
    if (this.#d.sessions.inTurn(helperId) && !this.#d.sessions.isQueued(helperId)) this.#interrupting.add(helperId);
    try {
      await interrupt();
    } catch (err) {
      this.#interrupting.delete(helperId);
      throw err;
    }
  }

  #onUpdate(s: SessionInfo): void {
    const sessions = this.#d.sessions;
    const prev = this.#status.get(s.id);
    const turnEnded = (s.doneSeq ?? 0) > (this.#doneSeq.get(s.id) ?? 0);
    this.#status.set(s.id, s.status);
    this.#doneSeq.set(s.id, s.doneSeq ?? 0);
    // As a parent itself: free for what is due, or gone.
    if (s.status === 'ended') this.#drop(s.id);
    else if (this.#due.has(s.id)) setImmediate(() => this.#flush(s.id));
    // bizzi going down cuts turns off; they carry on after the restart.
    if (!s.spawnedBy || sessions.draining) return;
    const kind = helperChange(prev, s.status, turnEnded);
    if (turnEnded && this.#interrupting.delete(s.id)) return;
    if (!kind || !sessions.has(s.spawnedBy)) return;
    const parent = sessions.get(s.spawnedBy).session;
    if (parent.status === 'ended' || !isWoken(parent, s)) return;
    let batch = this.#pending.get(parent.id);
    if (!batch) this.#pending.set(parent.id, (batch = new Map()));
    batch.set(s.id, { kind, tick: ++this.#tick });
    this.#save();
    this.#schedule(parent.id);
  }

  /** Flush after the batch window, unless that is already coming. */
  #schedule(parentId: string): void {
    if (this.#timers.has(parentId) || this.#due.has(parentId)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(parentId);
      this.#due.add(parentId);
      this.#flush(parentId);
    }, this.#batchMs);
    timer.unref();
    this.#timers.set(parentId, timer);
  }

  /** A change that still holds: not a helper that went back to work, whose next change comes later. */
  #still(helperId: string, kind: HelperChange): boolean {
    const sessions = this.#d.sessions;
    if (!sessions.has(helperId)) return false;
    const status = sessions.get(helperId).session.status;
    if (kind === 'failed') return status === 'failed';
    if (kind === 'waiting') return status === 'waiting_input' || status === 'waiting_approval';
    return !sessions.inTurn(helperId) && !sessions.isInterrupted(helperId) && !this.#d.held?.(helperId);
  }

  #flush(parentId: string): void {
    if (this.#closed || !this.#due.has(parentId)) return;
    const sessions = this.#d.sessions;
    if (!sessions.has(parentId)) return this.#drop(parentId);
    const parent = sessions.get(parentId).session;
    if (parent.status === 'ended') return this.#drop(parentId);
    // A crashed session waits for the user, not for this; it is told when it runs again.
    if (parent.status === 'failed' && parent.role !== 'hive') return;
    if (sessions.isBusy(parentId) || sessions.isInterrupted(parentId) || sessions.draining) {
      // Its turn ends with a status change, which flushes; retry anyway in case none comes.
      if (!this.#timers.has(parentId)) {
        const t = setTimeout(() => {
          this.#timers.delete(parentId);
          this.#flush(parentId);
        }, BUSY_RETRY_MS);
        t.unref();
        this.#timers.set(parentId, t);
      }
      return;
    }
    const batch = this.#pending.get(parentId);
    this.#due.delete(parentId);
    this.#pending.delete(parentId);
    const items = [...(batch ?? [])].filter(([helperId, p]) => (this.#seen.get(helperId) ?? 0) < p.tick && this.#still(helperId, p.kind));
    if (items.length === 0) return this.#save();

    const sends = sessions.userSends(parentId);
    let w = this.#wakes.get(parentId);
    if (!w || w.userSends !== sends) this.#wakes.set(parentId, (w = { count: 0, userSends: sends, stopped: false }));
    if (w.count >= this.#maxWakes) {
      if (!w.stopped) {
        w.stopped = true;
        sessions.note(parentId, `bizzi stopped waking ${parent.role === 'hive' ? 'the hive' : 'this session'} about its helpers: ${w.count} updates in a row with no message from you. Send a message to carry on.`, 'hive_wakes_paused');
      }
      return this.#save();
    }
    w.count++;
    const text = this.#message(items.map(([id, p]) => [id, p.kind]));
    sessions.sendAuto(parentId, text).then(
      () => {
        this.#save();
        this.#log.log('debug', 'told a session about its helpers', { sessionId: parentId, helpers: items.length });
      },
      (err: unknown) => {
        // Someone started a turn first: keep the changes for when it ends.
        if (this.#closed) return;
        w.count--;
        let again = this.#pending.get(parentId);
        if (!again) this.#pending.set(parentId, (again = new Map()));
        for (const [id, p] of items) if (!again.has(id)) again.set(id, p);
        this.#due.add(parentId);
        this.#log.log('debug', 'could not tell a session about its helpers yet', { sessionId: parentId, err });
      },
    );
  }

  /** `[bizzi] 2 helpers changed: "Fix CI" (h_1) is done: "…"; …` */
  #message(items: [string, HelperChange][]): string {
    const sessions = this.#d.sessions;
    const lines = items.map(([id, kind]) => {
      const info = sessions.get(id).session;
      const name = `"${info.title || 'Untitled'}" (${id})`;
      if (kind === 'failed') {
        const why = this.#lastError(id);
        return `${name} failed${why ? `: ${clip(why)}` : ''}`;
      }
      if (kind === 'waiting') return `${name} is waiting on the user: ${this.#waitingOn(id, info)}`;
      const more = this.#stillRunning(id, info);
      const end = this.#lastTurn(id);
      if (end?.stopReason === 'interrupted') return `${name} was ${info.status === 'ended' ? 'stopped' : 'interrupted'} before it finished${more}`;
      if (end?.stopReason === 'error') return `${name} stopped with an error${end.error ? `: ${clip(end.error)}` : ''}${more}`;
      const reply = this.#lastReply(id);
      return `${name} is done${more}${reply ? `: "${clip(reply)}"` : ''}`;
    });
    const head = items.length === 1 ? '[bizzi] A helper changed:' : `[bizzi] ${items.length} helpers changed:`;
    return `${head}\n${lines.map((l) => `- ${l}`).join('\n')}\nRead them with session_read before reporting.`;
  }

  /** " with its turn (2 helpers of its own still running)": more may come. */
  #stillRunning(id: string, info: SessionInfo): string {
    const own = this.#d.sessions.list(undefined, { spawnedBy: id }).filter((h) => h.scope === 'child' && h.status === 'running').length;
    const what = [...(own ? [`${own} helper${own === 1 ? '' : 's'} of its own`] : []), ...(info.background?.length ? ['background work'] : [])];
    return what.length ? ` with its turn (${what.join(' and ')} still running)` : '';
  }

  #lastTurn(id: string): { stopReason: string; error?: string } | undefined {
    const ev = this.#recent(id).findLast((e) => e.type === 'turn.completed');
    return ev?.type === 'turn.completed' ? ev.data : undefined;
  }

  #waitingOn(id: string, info: SessionInfo): string {
    const p = this.#d.sessions.pending(id);
    const a = p.approvals[0];
    if (a) return `an approval, ${a.title}${p.approvals.length > 1 ? ` (+${p.approvals.length - 1} more)` : ''}`;
    const q = p.questions[0];
    if (q) return `a question, ${clip(q.text, 160)}`;
    if (p.budget) return `a budget stop, ${p.budget}`;
    return info.status === 'waiting_approval' ? 'an approval' : 'input';
  }

  #recent(id: string): ChannelEvent[] {
    const ch = sessionChannel(id);
    return this.#d.bus.replay(ch, Math.max(0, this.#d.bus.lastSeq(ch) - 200));
  }

  #lastReply(id: string): string | undefined {
    const events = this.#recent(id);
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.type === 'message.completed' && ev.data.role === 'assistant' && !ev.data.parentToolId && ev.data.text.trim()) return ev.data.text;
    }
    return undefined;
  }

  #lastError(id: string): string | undefined {
    const events = this.#recent(id);
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.type === 'error') return ev.data.message;
      if (ev.type === 'turn.completed' && ev.data.error) return ev.data.error;
      if (ev.type === 'session.status' && ev.data.status === 'failed' && ev.data.reason) return ev.data.reason;
    }
    return undefined;
  }

  /** Notices still to give, from before a restart. */
  #load(): void {
    try {
      const raw = this.#d.store?.getMeta(PENDING_KEY);
      for (const [parentId, items] of raw ? (JSON.parse(raw) as [string, [string, HelperChange][]][]) : []) {
        if (!this.#d.sessions.has(parentId)) continue;
        this.#pending.set(parentId, new Map(items.map(([id, kind]) => [id, { kind, tick: ++this.#tick }])));
        this.#schedule(parentId);
      }
    } catch (err) {
      this.#log.log('warn', 'could not read the helper notices still to give', { err });
    }
  }

  #save(): void {
    const store = this.#d.store;
    if (!store || this.#closed) return;
    try {
      if (this.#pending.size === 0) store.deleteMeta(PENDING_KEY);
      else store.setMeta(PENDING_KEY, JSON.stringify([...this.#pending].map(([id, batch]) => [id, [...batch].map(([h, p]) => [h, p.kind])])));
    } catch (err) {
      // The store is closed during shutdown.
      this.#log.log('debug', 'could not save the helper notices still to give', { err });
    }
  }

  #drop(parentId: string): void {
    const t = this.#timers.get(parentId);
    if (t) clearTimeout(t);
    this.#timers.delete(parentId);
    if (this.#pending.delete(parentId)) this.#save();
    this.#due.delete(parentId);
  }

  #forget(id: string): void {
    this.#drop(id);
    this.#status.delete(id);
    this.#doneSeq.delete(id);
    this.#interrupting.delete(id);
    this.#seen.delete(id);
    this.#wakes.delete(id);
    for (const batch of this.#pending.values()) batch.delete(id);
  }
}

function clip(text: string, max = REPLY_CHARS): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
