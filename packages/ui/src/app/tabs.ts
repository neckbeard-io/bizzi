// The desktop main area's tabs (spec §11.1 Tabs), per device and connection. The URL hash is the active tab:
// a hash change from a link, the sidebar, a menu or back/forward opens that page in a tab (or focuses the tab
// it has), and `navigate(…, { replace })` puts it in place of the active one. Switching and closing tabs
// replace the hash rather than push it, so history stays a history of pages you opened.
import { useSyncExternalStore } from 'react';
import { NO_TABS, closeOtherTabs, closeTab, closeTabsToRight, cycleTab, moveTab, openTab, readTabsState, tabHref } from '../lib/tabs.ts';
import type { TabsState } from '../lib/tabs.ts';
import { parseHash, routeHref } from '../lib/router.ts';
import { loadJson, saveJson } from '../lib/storage.ts';

let state: TabsState = NO_TABS;
let storageKey: string | null = null;
const listeners = new Set<() => void>();

function commit(next: TabsState): void {
  if (next === state) return;
  state = next;
  if (storageKey) saveJson(storageKey, state);
  for (const l of listeners) l();
}

/** Show the active tab's page: the hash follows without a history entry. */
function showActive(): void {
  const href = state.tabs[state.active];
  if (!href || tabHref(window.location.hash) === href) return;
  const url = new URL(window.location.href);
  url.hash = href;
  window.history.replaceState(null, '', url);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** Phones and narrow windows have no tab strip: there every page takes the place of the one before. */
function single(): boolean {
  return typeof window.matchMedia === 'function' && !window.matchMedia('(min-width: 768px)').matches;
}

function onHashChange(): void {
  const href = tabHref(window.location.hash);
  if (!href || href === state.tabs[state.active]) return;
  commit(openTab(state, href, { replace: single() }));
}

export const tabsStore = {
  get: (): TabsState => state,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  /**
   * Start tracking for one connection: its saved tabs (none for a demo), then the page the window opened on.
   * Returns the cleanup.
   */
  start(key: string | null): () => void {
    storageKey = key;
    state = key ? readTabsState(loadJson(key)) : NO_TABS;
    const href = tabHref(window.location.hash);
    if (href) state = openTab(state, href);
    else showActive();
    for (const l of listeners) l();
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      storageKey = null;
      state = NO_TABS;
    };
  },
  /** `navigate(…, { replace: true })`: the page takes the active tab's place. Before the hash changes. */
  replaceActive(href: string): void {
    commit(openTab(state, href, { replace: true }));
  },
  activate(index: number): void {
    if (index < 0 || index >= state.tabs.length) return;
    commit({ tabs: state.tabs, active: index });
    showActive();
  },
  cycle(delta: number): void {
    commit(cycleTab(state, delta));
    showActive();
  },
  move(from: number, to: number): void {
    commit(moveTab(state, from, to));
  },
  /**
   * Close tab `index` (the session in it keeps running). The last tab gives way to a session's workspace, or
   * to the machine page; false when there was nothing to close (the last tab is a machine page).
   */
  close(index: number): boolean {
    const closing = state.tabs[index];
    if (closing === undefined) return false;
    let next = closeTab(state, index);
    if (next.tabs.length === 0) {
      const fallback = lastTabFallback(closing);
      if (!fallback) return false;
      next = { tabs: [fallback], active: 0 };
    }
    commit(next);
    showActive();
    return true;
  },
  closeOthers(index: number): void {
    commit(closeOtherTabs(state, index));
    showActive();
  },
  closeToRight(index: number): void {
    commit(closeTabsToRight(state, index));
    showActive();
  },
  /** The tab showing this page (any of a session's side tabs), or -1. */
  indexOfSession(sessionId: string): number {
    return state.tabs.findIndex((t) => {
      const r = parseHash(t);
      return r.name === 'session' && r.sessionId === sessionId;
    });
  },
};

let workspaceOf: (sessionId: string) => string | null = () => null;

/** How closing the last tab finds a session's workspace (set by the shell, which has the store). */
export function setWorkspaceLookup(fn: (sessionId: string) => string | null): void {
  workspaceOf = fn;
}

/** What the last tab gives way to when it closes: a session's workspace, else the machine page; null for a machine page. */
function lastTabFallback(href: string): string | null {
  const r = parseHash(href);
  if (r.name === 'machine') return null;
  if (r.name === 'session' || r.name === 'login') {
    const ws = workspaceOf(r.sessionId);
    if (ws) return routeHref({ name: 'workspace', workspaceId: ws });
  }
  return routeHref({ name: 'machine' });
}

export function useTabs(): TabsState {
  return useSyncExternalStore(tabsStore.subscribe, tabsStore.get, tabsStore.get);
}
