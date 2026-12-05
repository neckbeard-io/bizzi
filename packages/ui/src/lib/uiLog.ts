// The page's log: in the desktop app, lines go to core.log (proc "ui") through the preload bridge,
// interleaved with the core's and the desktop's own; elsewhere (browser, phone) they go nowhere.
import type { Logger, LogLevel } from '@bizzi/protocol';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Fields as plain JSON: errors become their message, anything that can't be serialized becomes a string. */
function plain(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v instanceof Error) out[k] = v.message;
    else if (v === undefined) continue;
    else {
      try {
        JSON.stringify(v);
        out[k] = v;
      } catch {
        out[k] = String(v);
      }
    }
  }
  return out;
}

export function createUiLogger(fields: Record<string, unknown> = {}, minLevel: LogLevel = 'info'): Logger {
  return {
    log(level, msg, extra) {
      if (LEVELS[level] < LEVELS[minLevel]) return;
      const send = typeof window === 'undefined' ? undefined : window.bizzi?.log;
      if (!send) return;
      try {
        send(level, msg, plain({ ...fields, ...extra }));
      } catch {
        // logging never breaks the page
      }
    },
    child(more) {
      return createUiLogger({ ...fields, ...more }, minLevel);
    },
  };
}
