import { fileURLToPath } from 'node:url';
import type { AdapterContext, Logger, SessionEventBody, SessionEventMap, SessionEventType, StartSessionOptions } from '@bizzi/protocol';
import { AcpAdapter, agyPreset, type AcpAdapterOptions } from '../src/index.ts';

export const FAKE_AGENT = fileURLToPath(new URL('./fake-agent.ts', import.meta.url));

/** An agy-preset adapter that runs the scripted fake agent instead of `agy`. */
export function fakeAdapter(opts: AcpAdapterOptions = {}): AcpAdapter {
  return new AcpAdapter(agyPreset(), {
    binaryPath: process.execPath,
    argsPrefix: [FAKE_AGENT],
    requestTimeoutMs: 5000,
    interruptTimeoutMs: 1000,
    agentTurnQuietMs: 200,
    probeTimeoutMs: 5000,
    ...opts,
  });
}

export function testLogger(): Logger & { lines: { level: string; msg: string; fields?: Record<string, unknown> }[] } {
  const lines: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const logger = {
    lines,
    log(level: string, msg: string, fields?: Record<string, unknown>) {
      lines.push({ level, msg, ...(fields ? { fields } : {}) });
    },
    child() {
      return logger;
    },
  };
  return logger;
}

export class EventLog {
  readonly events: SessionEventBody[] = [];
  #waiters: { pred: (e: SessionEventBody) => boolean; resolve: (e: SessionEventBody) => void }[] = [];

  readonly emit = (e: SessionEventBody): void => {
    this.events.push(e);
    for (const w of [...this.#waiters]) {
      if (w.pred(e)) {
        this.#waiters.splice(this.#waiters.indexOf(w), 1);
        w.resolve(e);
      }
    }
  };

  ofType<T extends SessionEventType>(type: T): SessionEventMap[T][] {
    return this.events.filter((e) => e.type === type).map((e) => e.data as SessionEventMap[T]);
  }

  types(): string[] {
    return this.events.map((e) => e.type);
  }

  waitFor<T extends SessionEventType>(type: T, pred: (d: SessionEventMap[T]) => boolean = () => true, timeoutMs = 5000): Promise<SessionEventMap[T]> {
    const match = (e: SessionEventBody) => e.type === type && pred(e.data as SessionEventMap[T]);
    const existing = this.events.find(match);
    if (existing) return Promise.resolve(existing.data as SessionEventMap[T]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeoutMs);
      this.#waiters.push({
        pred: match,
        resolve: (e) => {
          clearTimeout(timer);
          resolve(e.data as SessionEventMap[T]);
        },
      });
    });
  }
}

export function ctx(logger: Logger = testLogger()): AdapterContext {
  return { logger };
}

export function startOpts(extra: Partial<StartSessionOptions> = {}): StartSessionOptions {
  return { sessionId: 's_test', mode: 'structured', cwd: process.cwd(), ...extra };
}
