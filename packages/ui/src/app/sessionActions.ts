// Ending, reopening and deleting a session, and setting aside or clearing what it needs, shared by the session's
// "⋯" / right-click menu, its page, the lists and ⌘W (Settings › Hotkeys).
import { nextSessionAfterClose } from '@bizzi/client';
import type { BizziStore } from '@bizzi/client';
import { BizziError } from '@bizzi/protocol';
import type { SessionInfo } from '@bizzi/protocol';
import { isBusy } from '../lib/format.ts';
import { liveChildHelpers, pushClosed, takeClosed } from '../lib/hive.ts';
import { loadJson, saveJson } from '../lib/storage.ts';
import { openDialog, showToast } from './contextMenu.ts';
import { routeHref } from '../lib/router.ts';
import type { Route } from '../lib/router.ts';
import { navigate } from './hooks.ts';
import { panesStore } from './panes.ts';

function sessionLabel(s: SessionInfo): string {
  return s.title ? `"${s.title}"` : 'this session';
}

function isOpenHere(s: SessionInfo): boolean {
  return window.location.hash.includes(s.id);
}

/**
 * The pane showing session `s` (focused or not) shows `to` instead; when another pane already shows that,
 * the session's pane closes and that one takes focus (app/panes.ts).
 */
function giveWay(s: SessionInfo, to: Route): void {
  if (panesStore.replaceSession(s.id, routeHref(to))) return;
  if (isOpenHere(s)) navigate(to, { replace: true });
}

/** Leave a session's page for the next live session in its workspace, else the workspace page. */
function leave(store: BizziStore, s: SessionInfo, next: string | null): void {
  giveWay(s, next ? { name: 'session', sessionId: next, tab: 'chat' } : { name: 'workspace', workspaceId: s.workspaceId });
}

/**
 * ⌘W: end the session (the agent and its helpers stop, the history stays) and move on to the next session in
 * its workspace. Asks only when a turn is in progress, since that work can't be undone; otherwise a toast
 * offers Undo, which reopens it. An already ended session is just left. False when you said no.
 */
export async function closeSessionFlow(store: BizziStore, s: SessionInfo): Promise<boolean> {
  const status = store.getState().timelines[s.id]?.status ?? s.status;
  const next = nextSessionAfterClose(store.getState(), s.id);
  if (status === 'ended') {
    leave(store, s, next);
    return true;
  }
  const helpers = await askHiveHelpers(store, s, 'end');
  if (helpers === null) return false;
  if (!confirmIfWorking(store, s)) return false;
  await store.stop(s.id, helpers ? { helpers } : {});
  rememberClosed(s.id);
  leave(store, s, next);
  showToast(`Ended ${sessionLabel(s)}. Find it under Ended in the sidebar.`, 'ok', {
    label: 'Undo',
    run: () => void reopenSessionFlow(store, s, { open: true }),
  });
  return true;
}

/** End from a menu: like ⌘W, but stays on the page, which then offers Reopen. False when you said no. */
export async function endSessionFlow(store: BizziStore, s: SessionInfo): Promise<boolean> {
  const helpers = await askHiveHelpers(store, s, 'end');
  if (helpers === null) return false;
  if (!confirmIfWorking(store, s)) return false;
  await store.stop(s.id, helpers ? { helpers } : {});
  return true;
}

/**
 * Closing a hive that still has live helpers asks each time (spec §12.6): stop them too, or let them finish.
 * undefined: nothing to ask (not a hive, or no live helpers) · null: you cancelled.
 */
async function askHiveHelpers(store: BizziStore, s: SessionInfo, action: 'end' | 'delete'): Promise<'stop' | 'detach' | null | undefined> {
  if (s.role !== 'hive') return undefined;
  const count = liveChildHelpers(store.getState().sessions, s.id).length;
  if (count === 0) return undefined;
  return new Promise((resolve) => openDialog({ kind: 'hiveHelpers', sessionId: s.id, action, count, resolve }));
}

const CLOSED_KEY = 'bizzi.closedSessions';

function rememberClosed(id: string): void {
  const list = loadJson(CLOSED_KEY);
  saveJson(CLOSED_KEY, pushClosed(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [], id));
}

/** ⇧⌘T: reopen the session last ended with ⌘W on this device, going further back with each press. */
export async function reopenLastClosedFlow(store: BizziStore): Promise<void> {
  const list = loadJson(CLOSED_KEY);
  const { id, rest } = takeClosed(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [], store.getState().sessions);
  saveJson(CLOSED_KEY, rest);
  const s = id ? store.getState().sessions[id] : undefined;
  if (!s) {
    showToast('No closed session to reopen', 'err');
    return;
  }
  await reopenSessionFlow(store, s, { open: true });
}

/** Ending is undone by reopening, except for a turn in progress: ask only then. */
function confirmIfWorking(store: BizziStore, s: SessionInfo): boolean {
  const status = store.getState().timelines[s.id]?.status ?? s.status;
  return !isBusy(status) || window.confirm(`End ${sessionLabel(s)}? The agent is working and its turn will be stopped. The history is kept, and you can reopen it.`);
}

/** Reopen an ended session so it takes messages again; with `open`, go to it. */
export async function reopenSessionFlow(store: BizziStore, s: SessionInfo, opts: { open?: boolean } = {}): Promise<void> {
  try {
    await store.reopenSession(s.id);
    if (opts.open) navigate({ name: 'session', sessionId: s.id, tab: 'chat' });
  } catch (err) {
    showToast(`Could not reopen the session: ${err instanceof Error ? err.message : String(err)}`, 'err');
  }
}

/** Ask, delete for good, and leave the session's page for its workspace if it was open. False when you said no. */
export async function deleteSessionFlow(store: BizziStore, s: SessionInfo): Promise<boolean> {
  const helpers = await askHiveHelpers(store, s, 'delete');
  if (helpers === null) return false;
  if (!window.confirm(`Delete ${sessionLabel(s)}? The agent is stopped and the session and its history are removed. This cannot be undone.`)) return false;
  // Letting a hive's helpers finish: they're let go before it is deleted, so they don't stop with it.
  if (helpers === 'detach') await store.stop(s.id, { helpers });
  await store.deleteSession(s.id);
  giveWay(s, { name: 'workspace', workspaceId: s.workspaceId });
  return true;
}

function failed(what: string, err: unknown): void {
  showToast(`Could not ${what}: ${err instanceof Error ? err.message : String(err)}`, 'err');
}

/** Put off what a session needs from you, or bring it back (spec §11.4). */
export async function setAsideFlow(store: BizziStore, sessionId: string, on: boolean): Promise<void> {
  try {
    await store.setAside(sessionId, on);
  } catch (err) {
    const old = err instanceof BizziError && err.code === 'unsupported';
    failed(on ? 'set the session aside' : 'bring the session back', old ? new Error('its machine runs an older bizzi; update it first') : err);
  }
}

/**
 * Clear what a session's last reply needs from you (spec §11.4); a toast offers Undo. You've dealt with that
 * reply, so it counts as seen too, and the session goes idle rather than "done, not yet seen".
 */
export async function clearNeedsFlow(store: BizziStore, sessionId: string): Promise<void> {
  const s = store.getState().sessions[sessionId];
  if (!s) return;
  try {
    await store.dismissAsks(sessionId);
  } catch (err) {
    failed('clear it', err);
    return;
  }
  store.markSeen(sessionId);
  showToast(`Cleared what ${sessionLabel(s)} needed`, 'ok', {
    label: 'Undo',
    run: () => void store.undoDismissAsks(sessionId).catch((err: unknown) => failed('bring it back', err)),
  });
}
