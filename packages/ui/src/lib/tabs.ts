// Tabs in the desktop main area (spec §11.1 Tabs). Each tab holds one page as its route's href; the URL hash is
// always the active tab's. Pure: the store, the hash listener and persistence are app/tabs.ts.
import { parseHash, restorableHash, routeHref } from './router.ts';

export interface TabsState {
  /** One href per tab (`#/s/<id>`, `#/w/<id>`, …), at most one tab per page (see `tabKey`). */
  tabs: string[];
  /** Index into `tabs`; -1 only while there are none. */
  active: number;
}

export const NO_TABS: TabsState = { tabs: [], active: -1 };

/**
 * What a tab shows, so the same thing never gets two tabs: a session whichever of its side tabs is up, a
 * workspace, a machine, settings whichever section is open. A second open of it focuses the tab it has.
 */
export function tabKey(href: string): string {
  const r = parseHash(href);
  switch (r.name) {
    case 'session':
      return `s:${r.sessionId}`;
    case 'login':
      return `login:${r.sessionId}`;
    case 'workspace':
      return `w:${r.workspaceId}`;
    case 'machine':
      return `m:${r.machineId ?? ''}`;
    case 'fanout':
      return `fanout:${r.group}`;
    case 'pipeline':
      return `pipeline:${r.pipelineId}`;
    default:
      // settings (any section), ask (one composer, whichever session it continues), inbox, knowledge, the list pages
      return r.name;
  }
}

/** The page a hash shows, as a tab href (query dropped); null for an empty hash. */
export function tabHref(hash: string): string | null {
  if (!hash.replace(/^#\/?/, '')) return null;
  return routeHref(parseHash(hash));
}

/**
 * Open `href`. A page that already has a tab: that tab, brought up to date (e.g. the session's side tab) and
 * focused. Otherwise a new tab right after the active one, or, with `replace`, in place of the active one
 * (redirects, a deleted session's page giving way to its workspace). Replacing onto a page another tab
 * already shows closes the active tab and focuses that one.
 */
export function openTab(st: TabsState, href: string, opts: { replace?: boolean } = {}): TabsState {
  if (st.tabs.length === 0 || st.active < 0) return { tabs: [href], active: 0 };
  const key = tabKey(href);
  const existing = st.tabs.findIndex((t) => tabKey(t) === key);
  const tabs = [...st.tabs];
  if (opts.replace) {
    if (existing >= 0 && existing !== st.active) {
      tabs[existing] = href;
      tabs.splice(st.active, 1);
      return { tabs, active: existing > st.active ? existing - 1 : existing };
    }
    tabs[st.active] = href;
    return { tabs, active: st.active };
  }
  if (existing >= 0) {
    tabs[existing] = href;
    return { tabs, active: existing };
  }
  tabs.splice(st.active + 1, 0, href);
  return { tabs, active: st.active + 1 };
}

/** Close tab `index`. Closing the active tab focuses the one to its right, else the one to its left. */
export function closeTab(st: TabsState, index: number): TabsState {
  if (index < 0 || index >= st.tabs.length) return st;
  const tabs = st.tabs.filter((_, i) => i !== index);
  if (tabs.length === 0) return NO_TABS;
  const active = index < st.active ? st.active - 1 : index === st.active ? Math.min(index, tabs.length - 1) : st.active;
  return { tabs, active };
}

/** Keep only tab `index`, focused. */
export function closeOtherTabs(st: TabsState, index: number): TabsState {
  const t = st.tabs[index];
  return t === undefined ? st : { tabs: [t], active: 0 };
}

/** Close the tabs right of `index`; the active tab moves to `index` if it was among them. */
export function closeTabsToRight(st: TabsState, index: number): TabsState {
  if (index < 0 || index >= st.tabs.length) return st;
  return { tabs: st.tabs.slice(0, index + 1), active: Math.min(st.active, index) };
}

/** Drag a tab from `from` to `to`; the active tab stays the same page. */
export function moveTab(st: TabsState, from: number, to: number): TabsState {
  const n = st.tabs.length;
  if (from === to || from < 0 || from >= n || to < 0 || to >= n) return st;
  const tabs = [...st.tabs];
  const [moved] = tabs.splice(from, 1);
  tabs.splice(to, 0, moved!);
  const activeHref = st.tabs[st.active];
  return { tabs, active: activeHref === undefined ? st.active : tabs.indexOf(activeHref) };
}

/** The tab `delta` steps from the active one, wrapping around (⌃Tab / ⌃⇧Tab). */
export function cycleTab(st: TabsState, delta: number): TabsState {
  const n = st.tabs.length;
  if (n < 2) return st;
  return { tabs: st.tabs, active: (((st.active + delta) % n) + n) % n };
}

/**
 * Saved tabs, checked: hrefs only of pages worth coming back to (`restorableHash`), one tab per page, the
 * active index within range. Anything else reads as no tabs.
 */
export function readTabsState(raw: unknown): TabsState {
  if (!raw || typeof raw !== 'object') return NO_TABS;
  const r = raw as { tabs?: unknown; active?: unknown };
  if (!Array.isArray(r.tabs)) return NO_TABS;
  const activeRaw = typeof r.active === 'number' && Number.isInteger(r.active) ? r.active : 0;
  const tabs: string[] = [];
  const keys = new Set<string>();
  let active = 0;
  r.tabs.forEach((t, i) => {
    const href = typeof t === 'string' ? restorableHash(t) : null;
    if (!href || keys.has(tabKey(href))) return;
    keys.add(tabKey(href));
    if (i <= activeRaw) active = tabs.length;
    tabs.push(href);
  });
  return tabs.length ? { tabs, active } : NO_TABS;
}
