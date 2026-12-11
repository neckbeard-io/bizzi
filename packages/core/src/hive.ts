// The hive (spec §12.6): wake a workspace's hive when one of its helpers finishes, starts waiting on the
// user, or fails, so it can report without being asked. Changes are batched, and a helper the hive
// already waited on or read since is left out.
import { GLOBAL_CHANNEL, sessionChannel, type ChannelEvent, type Logger, type SessionInfo, type SessionStatus } from '@bizzi/protocol';
import type { EventBus } from './bus.ts';
import type { Sessions } from './sessions.ts';

/** How long changes are collected after the first one before the hive is woken. */
export const HIVE_BATCH_MS = 3_000;
/** Automatic turns in a row with no message from the user before bizzi stops waking the hive. */
export const HIVE_MAX_WAKES = 20;
/** How much of a helper's last reply goes into the wake message. */
const REPLY_CHARS = 300;
/** Retry while the hive is busy, in case no status change comes to trigger it. */
const BUSY_RETRY_MS = 1_000;

export type HiveChange = 'done' | 'waiting' | 'failed';

/** What a helper's status change means for its hive, if anything. */
export function hiveChange(prev: SessionStatus | undefined, next: SessionStatus): HiveChange | undefined {
  if (prev === next) return undefined;
  if (next === 'failed') return 'failed';
  if (next === 'waiting_input' || next === 'waiting_approval') return 'waiting';
  if (next === 'idle' && prev === 'running') return 'done';
  return undefined;
}

export interface HiveWakerDeps {
  sessions: Sessions;
  bus: EventBus;
  logger: Logger;
  batchMs?: number;
  maxWakes?: number;
}

interface Pending {
  kind: HiveChange;
  /** Order of the change, compared with when the hive last looked at the helper. */
  tick: number;
}

export class HiveWaker {
  readonly #d: HiveWakerDeps;
  readonly #log: Logger;
  readonly #batchMs: number;
  readonly #maxWakes: number;
  readonly #off: () => void;
  #tick = 0;
  /** Last status seen per session. */
  readonly #status = new Map<string, SessionStatus>();
  /** Per hive: helper → its latest change not yet reported. */
  readonly #pending = new Map<string, Map<string, Pending>>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  /** Hives whose batch is due, waiting for the hive to be free. */
  readonly #due = new Set<string>();
  /** Helper → tick when its parent last waited on or read it. */
  readonly #seen = new Map<string, number>();
  /** Per hive: wakes since the user's last message, and how many messages the user had sent then. */
  readonly #wakes = new Map<string, { count: number; userSends: number; stopped: boolean }>();
  #closed = false;

  constructor(deps: HiveWakerDeps) {
    this.#d = deps;
    this.#log = deps.logger.child({ component: 'hive' });
    this.#batchMs = deps.batchMs ?? HIVE_BATCH_MS;
    this.#maxWakes = deps.maxWakes ?? HIVE_MAX_WAKES;
    for (const s of deps.sessions.list()) this.#status.set(s.id, s.status);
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

  #onUpdate(s: SessionInfo): void {
    const prev = this.#status.get(s.id);
    this.#status.set(s.id, s.status);
    if (s.role === 'hive') {
      if (s.status === 'ended') this.#drop(s.id);
      else if (this.#due.has(s.id)) setImmediate(() => this.#flush(s.id));
      return;
    }
    // Only helpers whose hive runs here: a parent on another machine (spawnedByMachineId) isn't ours.
    if (!s.spawnedBy || s.spawnedByMachineId) return;
    const kind = hiveChange(prev, s.status);
    if (!kind) return;
    const sessions = this.#d.sessions;
    if (!sessions.has(s.spawnedBy)) return;
    const parent = sessions.get(s.spawnedBy).session;
    if (parent.role !== 'hive' || parent.status === 'ended') return;
    let batch = this.#pending.get(parent.id);
    if (!batch) this.#pending.set(parent.id, (batch = new Map()));
    batch.set(s.id, { kind, tick: ++this.#tick });
    if (this.#timers.has(parent.id) || this.#due.has(parent.id)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(parent.id);
      this.#due.add(parent.id);
      this.#flush(parent.id);
    }, this.#batchMs);
    timer.unref();
    this.#timers.set(parent.id, timer);
  }

  #flush(hiveId: string): void {
    if (this.#closed || !this.#due.has(hiveId)) return;
    const sessions = this.#d.sessions;
    if (!sessions.has(hiveId)) return this.#drop(hiveId);
    const hive = sessions.get(hiveId).session;
    if (hive.status === 'ended' || hive.role !== 'hive') return this.#drop(hiveId);
    if (sessions.isBusy(hiveId)) {
      // Its turn ends with a status change, which flushes; retry anyway in case none comes.
      if (!this.#timers.has(hiveId)) {
        const t = setTimeout(() => {
          this.#timers.delete(hiveId);
          this.#flush(hiveId);
        }, BUSY_RETRY_MS);
        t.unref();
        this.#timers.set(hiveId, t);
      }
      return;
    }
    const batch = this.#pending.get(hiveId);
    this.#due.delete(hiveId);
    this.#pending.delete(hiveId);
    if (!batch) return;
    const items = [...batch].filter(([helperId, p]) => (this.#seen.get(helperId) ?? 0) < p.tick && sessions.has(helperId));
    if (items.length === 0) return;

    const sends = sessions.userSends(hiveId);
    let w = this.#wakes.get(hiveId);
    if (!w || w.userSends !== sends) this.#wakes.set(hiveId, (w = { count: 0, userSends: sends, stopped: false }));
    if (w.count >= this.#maxWakes) {
      if (!w.stopped) {
        w.stopped = true;
        sessions.note(hiveId, `bizzi stopped waking the hive: ${w.count} updates in a row with no message from you. Send a message to carry on.`, 'hive_wakes_paused');
      }
      return;
    }
    w.count++;
    const text = this.#message(items.map(([id, p]) => [id, p.kind]));
    sessions.sendAuto(hiveId, text).then(
      () => this.#log.log('debug', 'woke the hive', { sessionId: hiveId, helpers: items.length }),
      (err: unknown) => {
        // Someone started a turn first: keep the changes for when it ends.
        if (this.#closed) return;
        w.count--;
        let again = this.#pending.get(hiveId);
        if (!again) this.#pending.set(hiveId, (again = new Map()));
        for (const [id, p] of items) if (!again.has(id)) again.set(id, p);
        this.#due.add(hiveId);
        this.#log.log('debug', 'could not wake the hive yet', { sessionId: hiveId, err });
      },
    );
  }

  /** `[bizzi] 2 helpers changed: "Fix CI" (h_1) is done: "…"; …` */
  #message(items: [string, HiveChange][]): string {
    const sessions = this.#d.sessions;
    const lines = items.map(([id, kind]) => {
      const info = sessions.get(id).session;
      const name = `"${info.title || 'Untitled'}" (${id})`;
      if (kind === 'failed') {
        const why = this.#lastError(id);
        return `${name} failed${why ? `: ${clip(why)}` : ''}`;
      }
      if (kind === 'waiting') return `${name} is waiting on the user: ${this.#waitingOn(id, info)}`;
      const reply = this.#lastReply(id);
      return `${name} is done${reply ? `: "${clip(reply)}"` : ''}`;
    });
    const head = items.length === 1 ? '[bizzi] A helper changed:' : `[bizzi] ${items.length} helpers changed:`;
    return `${head}\n${lines.map((l) => `- ${l}`).join('\n')}\nRead them with session_read before reporting.`;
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

  #drop(hiveId: string): void {
    const t = this.#timers.get(hiveId);
    if (t) clearTimeout(t);
    this.#timers.delete(hiveId);
    this.#pending.delete(hiveId);
    this.#due.delete(hiveId);
  }

  #forget(id: string): void {
    this.#drop(id);
    this.#status.delete(id);
    this.#seen.delete(id);
    this.#wakes.delete(id);
    for (const batch of this.#pending.values()) batch.delete(id);
  }
}

function clip(text: string, max = REPLY_CHARS): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
