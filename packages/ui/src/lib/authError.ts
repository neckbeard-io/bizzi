// An agent turn that failed because its login no longer works: how to tell, and what to send again after signing in.
import type { ErrorItem, Timeline } from '@bizzi/client';
import type { AgentListing, InputBlock } from '@bizzi/protocol';

/** Error codes the agents use for a login that doesn't work: Claude's, then Codex's. */
const AUTH_CODES = new Set(['authentication_failed', 'unauthorized']);

export function isAuthError(e: Pick<ErrorItem, 'code' | 'message'>): boolean {
  if (e.code) return AUTH_CODES.has(e.code);
  return /^failed to authenticate\b|please run \/login\b/i.test(e.message);
}

/** Whether nothing was sent after this item, so acting on it still makes sense. */
export function isLatestTurn(tl: Timeline | undefined, itemId: string): boolean {
  if (!tl) return false;
  for (let i = tl.order.length - 1; i >= 0; i--) {
    const id = tl.order[i]!;
    if (id === itemId) return true;
    if (tl.items[id]?.kind === 'turn') return false;
  }
  return false;
}

/**
 * The message to send again: the input of the last turn, when that turn failed on the login. Null while a turn
 * runs, when the last turn went fine, or when it had no input of the user's.
 */
export function failedInput(tl: Timeline | undefined): InputBlock[] | null {
  if (!tl || tl.activeTurnId) return null;
  let auth = false;
  let failed = false;
  for (let i = tl.order.length - 1; i >= 0; i--) {
    const item = tl.items[tl.order[i]!];
    if (item?.kind === 'error' && isAuthError(item)) auth = true;
    if (item?.kind === 'turn-end') failed = item.stopReason === 'error';
    if (item?.kind !== 'turn') continue;
    return auth && failed && !item.agent && item.input.length > 0 ? item.input : null;
  }
  return null;
}

/** How long before a login ends to start saying so. */
export const LOGIN_WARN_MS = 5 * 24 * 60 * 60 * 1000;

/** "in 2 days", "in 3 hours", "soon"; null when the login isn't about to end (or its end isn't known). */
export function loginEnds(agent: Pick<AgentListing, 'authExpiresAt'> | undefined, now: number): string | null {
  const at = agent?.authExpiresAt ? Date.parse(agent.authExpiresAt) : NaN;
  const left = at - now;
  if (!Number.isFinite(left) || left <= 0 || left > LOGIN_WARN_MS) return null;
  const hours = Math.floor(left / 3_600_000);
  if (hours < 1) return 'in less than an hour';
  if (hours < 48) return `in ${hours} hour${hours === 1 ? '' : 's'}`;
  return `in ${Math.floor(hours / 24)} days`;
}
