// Messages a parent sent to a helper that couldn't take them mid-turn (session_send): held here, in order,
// and sent as one turn as soon as the helper's turn ends. Kept in node meta, so a bizzi restart doesn't
// lose them.
import { BizziError, GLOBAL_CHANNEL, type InputBlock, type Logger } from '@bizzi/protocol';
import type { EventBus } from './bus.ts';
import type { Sessions } from './sessions.ts';
import type { Store } from './store.ts';

const OUTBOX_KEY = 'orchestration.outbox';
/** Looks again this often while something is held, in case no status change comes to trigger it. */
const RETRY_MS = 1_000;

export interface OutboxDeps {
  sessions: Sessions;
  bus: EventBus;
  logger: Logger;
  store?: Store;
}

export class HelperOutbox {
  readonly #d: OutboxDeps;
  readonly #held = new Map<string, InputBlock[][]>();
  readonly #sending = new Set<string>();
  readonly #off: () => void;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(deps: OutboxDeps) {
    this.#d = deps;
    this.#load();
    this.#off = deps.bus.on(GLOBAL_CHANNEL, (ev) => {
      if (this.#held.size === 0) return;
      if (ev.type === 'session.removed') this.drop(ev.data.sessionId);
      else if (ev.type === 'session.updated' && this.#held.has(ev.data.session.id)) setImmediate(() => this.#flush(ev.data.session.id));
    });
    this.#arm();
  }

  close(): void {
    this.#closed = true;
    this.#off();
    clearTimeout(this.#timer);
  }

  /** Something is held for (or on its way to) this helper: it isn't done yet. */
  has(helperId: string): boolean {
    return this.#held.has(helperId) || this.#sending.has(helperId);
  }

  hold(helperId: string, input: InputBlock[]): void {
    this.#held.set(helperId, [...(this.#held.get(helperId) ?? []), input]);
    this.#save();
    this.#arm();
    // The turn may have ended meanwhile.
    setImmediate(() => this.#flush(helperId));
  }

  drop(helperId: string): void {
    if (this.#held.delete(helperId)) this.#save();
  }

  #flush(helperId: string): void {
    const messages = this.#held.get(helperId);
    if (!messages || this.#closed || this.#sending.has(helperId)) return;
    const { sessions, logger } = this.#d;
    if (!sessions.has(helperId) || sessions.get(helperId).session.status === 'ended') return this.drop(helperId);
    // A turn a restart cut off continues first (resumeInterrupted).
    if (sessions.draining || sessions.inTurn(helperId) || sessions.isInterrupted(helperId)) return;
    this.#held.delete(helperId);
    this.#sending.add(helperId);
    sessions
      .send(helperId, messages.flat())
      .catch((err: unknown) => {
        // Refused before a turn started (another one came first, the budget is used up): keep them.
        if (err instanceof BizziError && err.code === 'conflict' && sessions.has(helperId)) {
          this.#held.set(helperId, [...messages, ...(this.#held.get(helperId) ?? [])]);
        } else logger.log('warn', 'a held message to a helper failed', { sessionId: helperId, err });
      })
      .finally(() => {
        this.#sending.delete(helperId);
        if (this.#closed) return;
        this.#save();
        this.#arm();
      });
  }

  #arm(): void {
    if (this.#closed || this.#timer || this.#held.size === 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      for (const id of [...this.#held.keys()]) this.#flush(id);
      this.#arm();
    }, RETRY_MS);
    this.#timer.unref();
  }

  #load(): void {
    try {
      const raw = this.#d.store?.getMeta(OUTBOX_KEY);
      for (const [id, messages] of raw ? (JSON.parse(raw) as [string, InputBlock[][]][]) : []) if (this.#d.sessions.has(id)) this.#held.set(id, messages);
    } catch (err) {
      this.#d.logger.log('warn', 'could not read the held helper messages', { err });
    }
  }

  #save(): void {
    const store = this.#d.store;
    if (!store) return;
    try {
      if (this.#held.size === 0) store.deleteMeta(OUTBOX_KEY);
      else store.setMeta(OUTBOX_KEY, JSON.stringify([...this.#held]));
    } catch (err) {
      // The store is closed during shutdown.
      this.#d.logger.log('debug', 'could not save the held helper messages', { err });
    }
  }
}
