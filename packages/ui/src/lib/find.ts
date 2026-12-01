// Find in session (⌘F): which timeline items hold the text and how often. Pure; the find bar and the
// in-page highlighting live in views/session/FindBar.tsx. The timeline is virtualized, so matches come
// from the items' data, not the DOM: a match in a row that isn't mounted still counts and can be jumped to.
import type { TimelineItem } from '@bizzi/client';
import type { InputBlock } from '@bizzi/protocol';

/** Longest tool input / output / diff searched per item, so one huge log doesn't stall typing. */
const FIELD_LIMIT = 200_000;

function clip(s: string): string {
  return s.length > FIELD_LIMIT ? s.slice(-FIELD_LIMIT) : s;
}

function inputText(input: readonly InputBlock[]): string {
  return input.map((b) => (b.type === 'text' ? b.text : b.type === 'file' ? `@${b.path}` : '')).join('\n');
}

/** String values of a tool input (command, file path, pattern, …), one level of nesting deep. */
function valuesText(v: unknown, depth = 0): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (!v || typeof v !== 'object' || depth > 2) return '';
  const vals = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
  return vals
    .map((x) => valuesText(x, depth + 1))
    .filter(Boolean)
    .join('\n');
}

/** The text a row shows (or shows once expanded) that find searches. Empty for rows with nothing to find. */
export function itemSearchText(item: TimelineItem): string {
  switch (item.kind) {
    case 'turn':
    case 'steer':
      return inputText(item.input);
    case 'message':
    case 'reasoning':
      return item.text;
    case 'tool':
      return [item.name, item.title, clip(valuesText(item.input)), clip(item.output), item.error ?? ''].filter(Boolean).join('\n');
    case 'approval':
      return [item.request.title, item.request.description ?? '', clip(valuesText(item.request.input))].filter(Boolean).join('\n');
    case 'question':
      return [item.text, ...(item.questions ?? []).flatMap((q) => [q.header ?? '', q.text, ...(q.options ?? []).map((o) => o.label)]), ...(item.options ?? [])].filter(Boolean).join('\n');
    case 'file':
      return [item.path, clip(item.diff ?? '')].filter(Boolean).join('\n');
    case 'error':
      return item.message;
    case 'subagent':
      return [item.name ?? '', item.description ?? ''].filter(Boolean).join('\n');
    case 'turn-end':
      return item.error ?? '';
    default:
      return '';
  }
}

/** Case-insensitive, non-overlapping occurrences of `needle` (already lower-cased) in `text`. */
export function countMatches(text: string, needle: string): number {
  return countIn(text.toLowerCase(), needle);
}

function countIn(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

// Items are immutable (a change makes a new object), so their lower-cased text is kept per object: while a
// reply streams, only the item that changed is read again.
const lowerCache = new WeakMap<TimelineItem, string>();

function lowerText(item: TimelineItem): string {
  let t = lowerCache.get(item);
  if (t === undefined) {
    t = itemSearchText(item).toLowerCase();
    lowerCache.set(item, t);
  }
  return t;
}

export interface FindHit {
  itemId: string;
  /** Row index in the timeline's order. */
  index: number;
  /** Occurrences in this item. */
  count: number;
}

export interface FindResult {
  hits: FindHit[];
  total: number;
}

/** Every item holding `query` (trimmed, case-insensitive), in timeline order. */
export function findInTimeline(order: readonly string[], items: Readonly<Record<string, TimelineItem>>, query: string): FindResult {
  const needle = query.trim().toLowerCase();
  const hits: FindHit[] = [];
  let total = 0;
  if (!needle) return { hits, total };
  order.forEach((id, index) => {
    const item = items[id];
    if (!item) return;
    const count = countIn(lowerText(item), needle);
    if (count === 0) return;
    hits.push({ itemId: id, index, count });
    total += count;
  });
  return { hits, total };
}

export interface FindPosition {
  itemId: string;
  index: number;
  /** Which occurrence within the item (0-based). */
  occurrence: number;
}

/** The `n`th match overall (0-based, wrapping both ways). */
export function matchAt(result: FindResult, n: number): FindPosition | null {
  if (result.total === 0) return null;
  let k = ((n % result.total) + result.total) % result.total;
  for (const h of result.hits) {
    if (k < h.count) return { itemId: h.itemId, index: h.index, occurrence: k };
    k -= h.count;
  }
  return null;
}

/**
 * Where a new query starts, so it lands near what you're reading: the first match at or below row `index`
 * (the top of the view), else the last match above it.
 */
export function firstMatchFrom(result: FindResult, index: number): number {
  let n = 0;
  for (const h of result.hits) {
    if (h.index >= index) return n;
    n += h.count;
  }
  return Math.max(0, result.total - 1);
}
