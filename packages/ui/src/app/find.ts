// ⌘F and ⌘K requests from the hotkey listener and the desktop menu to whichever view handles them: the open
// session's find bar (timeline or terminal) and the Go to… dialog. A find request made while the session's
// chat isn't mounted yet (a side tab was showing on a narrow window) waits until it is.
import { useEffect, useSyncExternalStore } from 'react';

type FindListener = (query?: string) => void;
interface FindRequest {
  sessionId: string;
  query?: string;
}
const findListeners = new Map<FindListener, string>();
let pendingFind: FindRequest | null = null;

/**
 * Open (or focus) the find bar of session `sessionId`, searching for `query` when given. False: that session's
 * find bar isn't mounted yet; it opens with the request when it mounts (Go to… opens a session found by its
 * text this way, and ⌘F on a narrow window's side tab switches to the chat first).
 */
export function requestFind(req: FindRequest): boolean {
  let delivered = false;
  for (const [l, sessionId] of findListeners) {
    if (sessionId !== req.sessionId) continue;
    l(req.query);
    delivered = true;
  }
  pendingFind = delivered ? null : req;
  return delivered;
}

/** A session view with a find bar: `onOpen` runs on ⌘F, and right away when one was asked for before it mounted. */
export function useFindRequests(sessionId: string, onOpen: FindListener): void {
  useEffect(() => {
    findListeners.set(onOpen, sessionId);
    if (pendingFind?.sessionId === sessionId) {
      const { query } = pendingFind;
      pendingFind = null;
      onOpen(query);
    }
    return () => {
      findListeners.delete(onOpen);
    };
  }, [sessionId, onOpen]);
}

let switcherOpen = false;
const switcherListeners = new Set<() => void>();

function setSwitcher(open: boolean): void {
  if (switcherOpen === open) return;
  switcherOpen = open;
  for (const l of switcherListeners) l();
}

export const quickSwitchStore = {
  get: (): boolean => switcherOpen,
  subscribe(l: () => void): () => void {
    switcherListeners.add(l);
    return () => switcherListeners.delete(l);
  },
  open: (): void => setSwitcher(true),
  close: (): void => setSwitcher(false),
  toggle: (): void => setSwitcher(!switcherOpen),
};

export function useQuickSwitchOpen(): boolean {
  return useSyncExternalStore(quickSwitchStore.subscribe, quickSwitchStore.get, quickSwitchStore.get);
}
