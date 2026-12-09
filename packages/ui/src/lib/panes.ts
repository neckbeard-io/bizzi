// Split panes on desktop (spec §11.1 Panes): the main area is a row of columns, each a stack of panes, and
// every pane shows one page. Pure state and moves; the store that follows the URL hash is app/panes.ts.
//
// A page is open in at most one pane (`pageKey`): opening it again focuses the pane that has it. Closing a
// pane only takes the page off the screen; a session in it keeps running.
import { parseHash, routeHref } from './router.ts';

export interface Pane {
  id: string;
  /** The page, as a hash route (`#/s/…`). */
  href: string;
  /** Share of its column's height; a column's panes add up to 1. */
  size: number;
}

export interface Column {
  id: string;
  /** Share of the main area's width; the columns add up to 1. */
  size: number;
  panes: Pane[];
}

export interface PanesState {
  columns: Column[];
  /** The pane keys and links act on; the URL hash is its page. */
  focused: string;
}

export type OpenDirection = 'right' | 'down';
export type FocusDirection = 'left' | 'right' | 'up' | 'down';

/** At most this many columns, and panes in one column; past that a page opens in place of the focused one. */
export const MAX_COLUMNS = 4;
export const MAX_STACK = 3;
/** No column or pane gets smaller than this share in a drag. */
export const MIN_SHARE = 0.15;

let seq = 0;
/** Ids only need to be unique within one state; time + counter keeps them unique across reloads too. */
export function newPaneId(): string {
  seq = (seq + 1) % 1_000_000;
  return `p${Date.now().toString(36)}${seq.toString(36)}`;
}

/** One pane showing `href`. */
export function singlePane(href: string, id: string = newPaneId()): PanesState {
  return { columns: [{ id: `c${id}`, size: 1, panes: [{ id, href, size: 1 }] }], focused: id };
}

/** What makes two pages the same page: a session is one page whichever side tab it shows. */
export function pageKey(href: string): string {
  const r = parseHash(href);
  if (r.name === 'session') return `s:${r.sessionId}`;
  return routeHref(r);
}

export function allPanes(s: PanesState): Pane[] {
  return s.columns.flatMap((c) => c.panes);
}

export function paneCount(s: PanesState): number {
  return s.columns.reduce((n, c) => n + c.panes.length, 0);
}

export function focusedPane(s: PanesState): Pane | null {
  return findPane(s, s.focused)?.pane ?? null;
}

export function findPane(s: PanesState, id: string): { col: number; row: number; pane: Pane } | null {
  for (let col = 0; col < s.columns.length; col++) {
    const panes = s.columns[col]!.panes;
    for (let row = 0; row < panes.length; row++) if (panes[row]!.id === id) return { col, row, pane: panes[row]! };
  }
  return null;
}

/** The pane showing this page, if any. */
export function paneShowing(s: PanesState, href: string): Pane | null {
  const key = pageKey(href);
  return allPanes(s).find((p) => pageKey(p.href) === key) ?? null;
}

function mapPanes(s: PanesState, fn: (p: Pane) => Pane): PanesState {
  let changed = false;
  const columns = s.columns.map((c) => {
    const panes = c.panes.map((p) => {
      const n = fn(p);
      if (n !== p) changed = true;
      return n;
    });
    return panes.some((p, i) => p !== c.panes[i]) ? { ...c, panes } : c;
  });
  return changed ? { ...s, columns } : s;
}

function setHref(s: PanesState, id: string, href: string): PanesState {
  return mapPanes(s, (p) => (p.id === id && p.href !== href ? { ...p, href } : p));
}

export function focusPane(s: PanesState, id: string): PanesState {
  if (s.focused === id || !findPane(s, id)) return s;
  return { ...s, focused: id };
}

/**
 * A page opened the usual way (a link, the sidebar, back/forward): it shows in the focused pane, unless
 * another pane already has it, which then takes focus (and the side tab asked for).
 */
export function showPage(s: PanesState, href: string): PanesState {
  const there = paneShowing(s, href);
  if (there && there.id !== s.focused) return setHref(focusPane(s, there.id), there.id, href);
  return setHref(s, s.focused, href);
}

/** Even shares that add up to 1. */
function even(n: number): number[] {
  return Array.from({ length: n }, () => 1 / n);
}

/** Make room for one more share at `index`, taking it evenly from the others. */
function insertShare(sizes: number[], index: number): number[] {
  const n = sizes.length + 1;
  const scaled = sizes.map((x) => (x * (n - 1)) / n);
  scaled.splice(index, 0, 1 / n);
  return scaled;
}

/** Give a removed share to its neighbours, in proportion. */
function removeShare(sizes: number[], index: number): number[] {
  const rest = sizes.filter((_, i) => i !== index);
  const total = rest.reduce((a, b) => a + b, 0);
  return total > 0 ? rest.map((x) => x / total) : even(rest.length);
}

/**
 * Open a page in a new pane beside the focused one (`right`: a new column; `down`: below it in its column),
 * and focus it. A page already open somewhere is focused there instead. With no room left in that direction
 * it tries the other, and with none at all it shows in the focused pane.
 */
export function openPane(s: PanesState, href: string, dir: OpenDirection, id: string = newPaneId()): PanesState {
  if (paneShowing(s, href)) return showPage(s, href);
  const at = findPane(s, s.focused);
  if (!at) return showPage(s, href);
  const pane: Pane = { id, href, size: 1 };
  const canRight = s.columns.length < MAX_COLUMNS;
  const canDown = s.columns[at.col]!.panes.length < MAX_STACK;
  const where: OpenDirection | null = dir === 'right' ? (canRight ? 'right' : canDown ? 'down' : null) : canDown ? 'down' : canRight ? 'right' : null;
  if (!where) return setHref(s, s.focused, href);
  if (where === 'right') {
    const sizes = insertShare(
      s.columns.map((c) => c.size),
      at.col + 1,
    );
    const columns = [...s.columns];
    columns.splice(at.col + 1, 0, { id: `c${id}`, size: 0, panes: [pane] });
    return { columns: columns.map((c, i) => ({ ...c, size: sizes[i]! })), focused: id };
  }
  const col = s.columns[at.col]!;
  const sizes = insertShare(
    col.panes.map((p) => p.size),
    at.row + 1,
  );
  const panes = [...col.panes];
  panes.splice(at.row + 1, 0, pane);
  const columns = s.columns.map((c, i) => (i === at.col ? { ...c, panes: panes.map((p, j) => ({ ...p, size: sizes[j]! })) } : c));
  return { columns, focused: id };
}

/**
 * Close pane `id`; what it showed keeps running. Focus goes to the pane above it, else below, else the
 * column to its left (right for the first column). The last pane can't be closed: same state back.
 */
export function closePane(s: PanesState, id: string): PanesState {
  const at = findPane(s, id);
  if (!at || paneCount(s) <= 1) return s;
  const col = s.columns[at.col]!;
  let columns: Column[];
  let focused = s.focused;
  if (col.panes.length > 1) {
    const sizes = removeShare(
      col.panes.map((p) => p.size),
      at.row,
    );
    const panes = col.panes.filter((p) => p.id !== id).map((p, j) => ({ ...p, size: sizes[j]! }));
    columns = s.columns.map((c, i) => (i === at.col ? { ...c, panes } : c));
    if (focused === id) focused = panes[Math.max(0, at.row - 1)]!.id;
  } else {
    const sizes = removeShare(
      s.columns.map((c) => c.size),
      at.col,
    );
    columns = s.columns.filter((_, i) => i !== at.col).map((c, i) => ({ ...c, size: sizes[i]! }));
    if (focused === id) {
      const next = columns[Math.max(0, at.col - 1)]!;
      focused = next.panes[Math.min(at.row, next.panes.length - 1)]!.id;
    }
  }
  return { columns, focused };
}

/** Close every pane but `id`, which takes the whole area. */
export function closeOtherPanes(s: PanesState, id: string): PanesState {
  const at = findPane(s, id);
  if (!at || paneCount(s) <= 1) return s;
  return { columns: [{ id: s.columns[at.col]!.id, size: 1, panes: [{ ...at.pane, size: 1 }] }], focused: id };
}

/** The neighbouring pane in a direction (left/right: the nearest row of the next column), or null. */
export function neighbour(s: PanesState, id: string, dir: FocusDirection): string | null {
  const at = findPane(s, id);
  if (!at) return null;
  if (dir === 'up' || dir === 'down') {
    const panes = s.columns[at.col]!.panes;
    return panes[at.row + (dir === 'up' ? -1 : 1)]?.id ?? null;
  }
  const col = s.columns[at.col + (dir === 'left' ? -1 : 1)];
  if (!col) return null;
  // The pane whose middle is nearest this one's, by height share.
  const mid = (panes: Pane[], row: number): number => panes.slice(0, row).reduce((a, p) => a + p.size, 0) + panes[row]!.size / 2;
  const here = mid(s.columns[at.col]!.panes, at.row);
  let best = 0;
  for (let r = 1; r < col.panes.length; r++) if (Math.abs(mid(col.panes, r) - here) < Math.abs(mid(col.panes, best) - here)) best = r;
  return col.panes[best]!.id;
}

/** Move the border after column `index` (or after pane `row` of column `col`) by `delta`, a share of the whole. */
export function resizeColumns(s: PanesState, index: number, delta: number): PanesState {
  const sizes = shiftBorder(
    s.columns.map((c) => c.size),
    index,
    delta,
  );
  if (!sizes) return s;
  return { ...s, columns: s.columns.map((c, i) => ({ ...c, size: sizes[i]! })) };
}

export function resizePanes(s: PanesState, col: number, row: number, delta: number): PanesState {
  const column = s.columns[col];
  if (!column) return s;
  const sizes = shiftBorder(
    column.panes.map((p) => p.size),
    row,
    delta,
  );
  if (!sizes) return s;
  return { ...s, columns: s.columns.map((c, i) => (i === col ? { ...c, panes: c.panes.map((p, j) => ({ ...p, size: sizes[j]! })) } : c)) };
}

/** Shares with the border between `index` and `index + 1` moved by `delta`, each side kept at MIN_SHARE or more. */
export function shiftBorder(sizes: number[], index: number, delta: number): number[] | null {
  const a = sizes[index];
  const b = sizes[index + 1];
  if (a === undefined || b === undefined) return null;
  const d = Math.max(MIN_SHARE - a, Math.min(b - MIN_SHARE, delta));
  if (d === 0) return null;
  const out = [...sizes];
  out[index] = a + d;
  out[index + 1] = b - d;
  return out;
}

/** Even widths for the columns (and heights in column `col`, when given). */
export function equalize(s: PanesState, col?: number): PanesState {
  if (col !== undefined) {
    const c = s.columns[col];
    if (!c) return s;
    const sizes = even(c.panes.length);
    return { ...s, columns: s.columns.map((x, i) => (i === col ? { ...x, panes: x.panes.map((p, j) => ({ ...p, size: sizes[j]! })) } : x)) };
  }
  const sizes = even(s.columns.length);
  return { ...s, columns: s.columns.map((c, i) => ({ ...c, size: sizes[i]! })) };
}

/**
 * The pane showing session `sessionId` shows `href` instead (the session was ended or deleted). When another
 * pane already has that page, the session's pane closes instead (unless it's the last one).
 */
export function replaceSession(s: PanesState, sessionId: string, href: string): PanesState {
  const pane = allPanes(s).find((p) => {
    const r = parseHash(p.href);
    return (r.name === 'session' || r.name === 'login') && r.sessionId === sessionId;
  });
  if (!pane || pane.href === href) return s;
  const other = paneShowing(s, href);
  if (other && other.id !== pane.id && paneCount(s) > 1) {
    const closed = closePane(s, pane.id);
    return s.focused === pane.id ? focusPane(closed, other.id) : closed;
  }
  return setHref(s, pane.id, href);
}

/** The session ids shown in panes. */
export function shownSessions(s: PanesState): Set<string> {
  const out = new Set<string>();
  for (const p of allPanes(s)) {
    const r = parseHash(p.href);
    if (r.name === 'session') out.add(r.sessionId);
  }
  return out;
}

function normalize(sizes: number[]): number[] {
  const ok = sizes.every((x) => Number.isFinite(x) && x > 0);
  const total = sizes.reduce((a, b) => a + b, 0);
  return ok && total > 0 ? sizes.map((x) => x / total) : even(sizes.length);
}

/** Saved state, checked: unknown shapes, empty columns and repeated pages are dropped; null when nothing is left. */
export function readPanesState(raw: unknown): PanesState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { columns?: unknown; focused?: unknown };
  if (!Array.isArray(r.columns)) return null;
  const seen = new Set<string>();
  const ids = new Set<string>();
  const columns: Column[] = [];
  for (const c of r.columns.slice(0, MAX_COLUMNS)) {
    if (!c || typeof c !== 'object') continue;
    const col = c as { id?: unknown; size?: unknown; panes?: unknown };
    if (typeof col.id !== 'string' || !Array.isArray(col.panes)) continue;
    const panes: Pane[] = [];
    for (const p of col.panes.slice(0, MAX_STACK)) {
      if (!p || typeof p !== 'object') continue;
      const pane = p as { id?: unknown; href?: unknown; size?: unknown };
      if (typeof pane.id !== 'string' || typeof pane.href !== 'string' || !pane.href.startsWith('#/') || ids.has(pane.id)) continue;
      const key = pageKey(pane.href);
      if (seen.has(key)) continue;
      seen.add(key);
      ids.add(pane.id);
      panes.push({ id: pane.id, href: pane.href, size: typeof pane.size === 'number' ? pane.size : 0 });
    }
    if (panes.length === 0) continue;
    const sizes = normalize(panes.map((p) => p.size));
    columns.push({ id: col.id, size: typeof col.size === 'number' ? col.size : 0, panes: panes.map((p, i) => ({ ...p, size: sizes[i]! })) });
  }
  if (columns.length === 0) return null;
  const sizes = normalize(columns.map((c) => c.size));
  const out = { columns: columns.map((c, i) => ({ ...c, size: sizes[i]! })), focused: '' };
  out.focused = typeof r.focused === 'string' && ids.has(r.focused) ? r.focused : columns[0]!.panes[0]!.id;
  return out;
}
