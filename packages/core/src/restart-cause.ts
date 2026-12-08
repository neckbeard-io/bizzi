// Who restarted bizzi, so a turn the restart cut off is counted against the right cap (sessions.ts,
// MAX_PLANNED_RESUMES vs MAX_EXTERNAL_RESUMES). `npm run install:local` writes this file into the data
// dir just before it quits the app, with the session it ran in (BIZZI_SESSION_ID, which bizzi sets for
// every agent). The core reads it once while shutting down.

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const RESTART_CAUSE_FILE = 'restart-cause.json';

/** Older than this, the file is left over from an install that never restarted anything: ignored. */
export const RESTART_CAUSE_MAX_AGE_MS = 10 * 60_000;

export interface RestartCause {
  /** The bizzi session whose agent ran the install, when it ran inside bizzi. */
  sessionId?: string;
  reason: string;
  at: string;
}

/** Read and remove the restart cause; undefined when there is none, it's stale, or it doesn't parse. */
export function takeRestartCause(dataDir: string | undefined, now = Date.now()): RestartCause | undefined {
  if (!dataDir) return undefined;
  const file = join(dataDir, RESTART_CAUSE_FILE);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  rmSync(file, { force: true });
  try {
    const c = JSON.parse(raw) as Partial<RestartCause>;
    const at = typeof c.at === 'string' ? Date.parse(c.at) : NaN;
    if (!Number.isFinite(at) || now - at > RESTART_CAUSE_MAX_AGE_MS || at - now > 60_000) return undefined;
    const out: RestartCause = { reason: typeof c.reason === 'string' ? c.reason : 'unknown', at: c.at as string };
    if (typeof c.sessionId === 'string' && /^s_[0-9A-Za-z]{1,64}$/.test(c.sessionId)) out.sessionId = c.sessionId;
    return out;
  } catch {
    return undefined;
  }
}
