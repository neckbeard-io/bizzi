// The desktop main area's panes (spec §11.1 Panes), per device and connection. The URL hash is the focused
// pane's page: a hash change from a link, the sidebar, a menu or back/forward shows that page in the focused
// pane (or focuses the pane that has it), and focusing another pane puts its page in the hash without a
// history entry. ⌘-click (Ctrl-click) or a middle click opens a page in a new pane instead; with ⇧ it goes
// below rather than to the right. Closing a pane leaves whatever it showed running.
import { createContext, useContext, useSyncExternalStore } from 'react';
import {
  closeOtherPanes,
  closePane,
  equalize,
  focusPane,
  focusedPane,
  neighbour,
  openPane,
  paneCount,
  paneShowing,
  readPanesState,
  replaceSession,
  resizeColumns,
  resizePanes,
  showPage,
  shownSessions,
  singlePane,
} from '../lib/panes.ts';
import type { FocusDirection, OpenDirection, PanesState } from '../lib/panes.ts';
import { parseHash, routeHref } from '../lib/router.ts';
import type { Route } from '../lib/router.ts';
import { loadJson, saveJson } from '../lib/storage.ts';

let state: PanesState | null = null;
let storageKey: string | null = null;
const listeners = new Set<() => void>();

function commit(next: PanesState): void {
  if (next === state) return;
  state = next;
  if (storageKey) saveJson(storageKey, state);
  for (const l of listeners) l();
}

/** A page a pane can show, from a hash; null for pairing links and one-off requests (`?add=1`). */
export function paneHref(hash: string): string | null {
  const h = hash.replace(/^#\/?/, '');
  if (!h || h.includes('?') || h.startsWith('pair')) return null;
  return routeHref(parseHash(hash));
}

/** Show the focused pane's page: the hash follows without a history entry. */
function showFocused(): void {
  const href = state ? focusedPane(state)?.href : undefined;
  if (!href || paneHref(window.location.hash) === href) return;
  const url = new URL(window.location.href);
  url.hash = href;
  window.history.replaceState(null, '', url);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

// A ⌘-click (Ctrl-click) on something that then navigates: that navigation opens a new pane. Armed for the
// click's own dispatch only.
let openRequest: OpenDirection | null = null;
let openTimer: ReturnType<typeof setTimeout> | null = null;

function armOpen(dir: OpenDirection): void {
  openRequest = dir;
  if (openTimer) clearTimeout(openTimer);
  openTimer = setTimeout(() => {
    openRequest = null;
    openTimer = null;
  }, 0);
}

/** For `navigate`: the new-pane request of the click being handled, used up. */
export function takeOpenRequest(): OpenDirection | null {
  const dir = openRequest;
  openRequest = null;
  return dir;
}

function onHashChange(): void {
  const href = paneHref(window.location.hash);
  if (!href) return;
  if (!state) {
    commit(singlePane(href));
    return;
  }
  const dir = takeOpenRequest();
  if (dir) commit(openPane(state, href, dir));
  else if (href !== focusedPane(state)?.href) commit(showPage(state, href));
  showFocused();
}

export const panesStore = {
  get: (): PanesState | null => state,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  /**
   * Start tracking for one connection: its saved panes (none for a demo), then the page the window opened on
   * in the focused pane. Returns the cleanup.
   */
  start(key: string | null): () => void {
    storageKey = key;
    const href = paneHref(window.location.hash);
    const saved = key ? readPanesState(loadJson(key)) : null;
    if (saved) state = href ? showPage(saved, href) : saved;
    else state = href ? singlePane(href) : null;
    for (const l of listeners) l();
    if (saved && !href) showFocused();
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      storageKey = null;
      state = null;
      for (const l of listeners) l();
    };
  },
  /** Open `href` in a new pane beside the focused one (or focus the pane that has it). */
  open(href: string, dir: OpenDirection): void {
    if (!state) return;
    commit(openPane(state, href, dir));
    showFocused();
  },
  focus(id: string): void {
    if (!state) return;
    commit(focusPane(state, id));
    showFocused();
  },
  /** Focus the pane next to the focused one; false when there's none that way. */
  focusToward(dir: FocusDirection): boolean {
    if (!state) return false;
    const id = neighbour(state, state.focused, dir);
    if (!id) return false;
    panesStore.focus(id);
    return true;
  },
  /** Close a pane (the focused one by default); what it showed keeps running. False when it's the last one. */
  close(id?: string): boolean {
    if (!state) return false;
    const next = closePane(state, id ?? state.focused);
    if (next === state) return false;
    commit(next);
    showFocused();
    return true;
  },
  closeOthers(id: string): void {
    if (!state) return;
    commit(closeOtherPanes(state, id));
    showFocused();
  },
  resizeColumns(index: number, delta: number): void {
    if (state) commit(resizeColumns(state, index, delta));
  },
  resizePanes(col: number, row: number, delta: number): void {
    if (state) commit(resizePanes(state, col, row, delta));
  },
  equalize(col?: number): void {
    if (state) commit(equalize(state, col));
  },
  /** A session was ended or deleted: the pane showing it shows `href` instead. True when a pane had it. */
  replaceSession(sessionId: string, href: string): boolean {
    if (!state) return false;
    const next = replaceSession(state, sessionId, href);
    if (next === state) return false;
    commit(next);
    showFocused();
    return true;
  },
  /** Whether some pane other than the focused one shows this session. */
  showsElsewhere(sessionId: string): boolean {
    if (!state) return false;
    const p = paneShowing(state, routeHref({ name: 'session', sessionId, tab: 'chat' }));
    return p !== null && p.id !== state.focused;
  },
  shownSessions(): Set<string> {
    return state ? shownSessions(state) : new Set();
  },
  count(): number {
    return state ? paneCount(state) : 0;
  },
};

/** Panes are a desktop layout: a wide window, connected. */
export function canOpenPanes(): boolean {
  return state !== null && typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 768px)').matches;
}

/** "Open in new pane" for a right-click menu, or nothing where there are no panes. */
export function newPaneItems(r: Route): { label: string; icon: 'columns'; onSelect: () => void }[] {
  if (!canOpenPanes()) return [];
  return [{ label: 'Open in new pane', icon: 'columns', onSelect: () => panesStore.open(routeHref(r), 'right') }];
}

export function usePanes(): PanesState | null {
  return useSyncExternalStore(panesStore.subscribe, panesStore.get, panesStore.get);
}

/** Where the new-pane gesture is: ⌘ (macOS) or Ctrl, held on a primary click. */
function newPaneDirection(e: MouseEvent, mac: boolean): OpenDirection | null {
  if (e.type === 'auxclick') return e.button === 1 ? 'right' : null;
  if (e.button !== 0 || e.altKey || !(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return null;
  return e.shiftKey ? 'down' : 'right';
}

/**
 * ⌘-click / Ctrl-click / middle click → a new pane (desktop layout only). A link to a page opens there right
 * away (and the browser's own new-tab or new-window is stopped); anything else that navigates in the same
 * click does through `takeOpenRequest`. Returns the cleanup.
 */
export function listenForNewPaneClicks(mac: boolean): () => void {
  const onClick = (e: MouseEvent): void => {
    const dir = newPaneDirection(e, mac);
    if (!dir) return;
    const link = e.target instanceof Element ? e.target.closest('a[href^="#/"]') : null;
    if (link) {
      const href = paneHref(link.getAttribute('href') ?? '');
      e.preventDefault();
      if (href) panesStore.open(href, dir);
      return;
    }
    if (e.type === 'click') armOpen(dir);
  };
  document.addEventListener('click', onClick, { capture: true });
  document.addEventListener('auxclick', onClick, { capture: true });
  return () => {
    document.removeEventListener('click', onClick, { capture: true });
    document.removeEventListener('auxclick', onClick, { capture: true });
  };
}

/** The pane a view is in. Views outside the pane layout (phones, the single-page fallback) get null. */
export interface PaneInfo {
  id: string;
  focused: boolean;
  /** How many panes are open: a close button only makes sense with more than one. */
  count: number;
  /** In the top row: on macOS its header is part of the window's title bar. */
  top: boolean;
  /** The pane's width in px, in 40 px steps (0 until measured). */
  width: number;
}

export const PaneContext = createContext<PaneInfo | null>(null);

export function usePane(): PaneInfo | null {
  return useContext(PaneContext);
}

/** Whether the main area (the pane, else the window less the sidebar) is at least `px` wide. */
export function usePaneAtLeast(px: number, windowQuery: boolean): boolean {
  const pane = usePane();
  if (!pane || pane.width === 0) return windowQuery;
  return pane.width >= px;
}
