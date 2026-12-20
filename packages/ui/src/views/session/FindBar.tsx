// Find in session (⌘F): the bar, and for the chat timeline the search over its items, the jump to each
// match and the in-page highlighting. Matches come from the items' data (lib/find.ts), since only the rows
// in view are mounted; the rows that are get their matches painted with the CSS Custom Highlight API, so
// the row components don't change. A match inside a collapsed part (tool input/output, a thought, a long
// prompt) opens that part while it is the current match (`useFindReveal`).
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { useBizzi } from '../../app/context.tsx';
import { useFindRequests } from '../../app/find.ts';
import { Icon } from '../../components/icons.tsx';
import { cx } from '../../components/ui.tsx';
import { findInTimeline, firstMatchFrom, matchAt } from '../../lib/find.ts';
import type { FindPosition, FindResult } from '../../lib/find.ts';

/** True inside the timeline row holding the current match: collapsed parts of it open. */
const RevealContext = createContext(false);
export const RevealProvider = RevealContext.Provider;
export function useFindReveal(): boolean {
  return useContext(RevealContext);
}

/** The bar itself; shared by the chat timeline and the terminal. */
export function FindBar(props: {
  query: string;
  onQuery: (q: string) => void;
  /** "3 of 17", "No results", or nothing while the query is empty. */
  status: string;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}): ReactNode {
  const { onNext, onPrev, onClose } = props;
  const none = props.status === 'No results';
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-border bg-panel px-3 py-1.5 md:px-5" role="search">
      <div className={cx('flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-bg px-2', none ? 'border-err/60' : 'border-border focus-within:border-accent')}>
        <Icon name="search" size={14} className="shrink-0 text-muted" />
        <input
          ref={props.inputRef}
          value={props.query}
          onChange={(e) => props.onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (e.shiftKey) onPrev();
              else onNext();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
          placeholder="Find in session"
          aria-label="Find in session"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted/70"
        />
        <span className={cx('shrink-0 text-xs tabular-nums', none ? 'text-err' : 'text-muted')} aria-live="polite">
          {props.status}
        </span>
      </div>
      <button
        type="button"
        className="rounded-md p-1 text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-40"
        onClick={onPrev}
        disabled={!props.status || none}
        title="Previous match (⇧Enter)"
        aria-label="Previous match"
      >
        <Icon name="chevronDown" size={16} className="rotate-180" />
      </button>
      <button
        type="button"
        className="rounded-md p-1 text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-40"
        onClick={onNext}
        disabled={!props.status || none}
        title="Next match (Enter)"
        aria-label="Next match"
      >
        <Icon name="chevronDown" size={16} />
      </button>
      <button type="button" className="rounded-md p-1 text-muted hover:bg-panel-2 hover:text-fg" onClick={onClose} title="Close (Esc)" aria-label="Close find">
        <Icon name="x" size={16} />
      </button>
    </div>
  );
}

/** Open state, query and focus handling shared by both find bars. ⌘F opens the bar, or selects its text when open. */
export function useFindBarState(sessionId: string): {
  open: boolean;
  query: string;
  setQuery: (q: string) => void;
  close: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
} {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const onOpen = useCallback((q?: string) => {
    setOpen(true);
    if (q !== undefined) setQuery(q);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, []);
  useFindRequests(sessionId, onOpen);
  const close = useCallback(() => setOpen(false), []);
  return { open, query, setQuery, close, inputRef };
}

/** Debounced so typing in a long session doesn't search on every keystroke. */
function useDebounced(value: string, ms: number): string {
  const [v, setV] = useState(value);
  useEffect(() => {
    if (value === v) return;
    const t = setTimeout(() => setV(value), value ? ms : 0);
    return () => clearTimeout(t);
  }, [value, ms, v]);
  return v;
}

export function statusText(n: number, total: number, query: string): string {
  if (!query.trim()) return '';
  if (total === 0) return 'No results';
  return `${n + 1} of ${total}`;
}

export interface TimelineFind {
  bar: ReactNode;
  /** Item holding the current match, while the bar is open. */
  currentItemId: string | null;
}

/**
 * Find over a virtualized timeline. `scrollToIndex` brings a row into view (the virtualizer's), `topIndex` is
 * the first row in view (where a new query starts), `unpin` stops it sticking to the bottom.
 */
export function useTimelineFind(opts: {
  sessionId: string;
  order: readonly string[];
  scrollRef: RefObject<HTMLDivElement | null>;
  scrollToIndex: (index: number) => void;
  topIndex: () => number;
  unpin: () => void;
}): TimelineFind {
  const { sessionId, order, scrollRef } = opts;
  const { open, query, setQuery, close, inputRef } = useFindBarState(sessionId);
  const q = useDebounced(query, 120);
  const active = open && q.trim() !== '';
  // Subscribed only while searching: a streaming reply re-runs the search, which is cheap per item (cached).
  const items = useBizzi((s) => (active ? s.timelines[sessionId]?.items : undefined));
  const result = useMemo<FindResult>(() => (active && items ? findInTimeline(order, items, q) : { hits: [], total: 0 }), [active, items, order, q]);
  const [n, setN] = useState(0);
  // Bumped on every jump (new query, next, previous); output streaming in doesn't move the view.
  const [jump, setJump] = useState(0);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const resultRef = useRef(result);
  resultRef.current = result;

  // A new query starts at the match nearest the view.
  useEffect(() => {
    if (!active) return;
    setN(firstMatchFrom(resultRef.current, optsRef.current.topIndex()));
    setJump((j) => j + 1);
  }, [active, q]);

  const total = result.total;
  const cur = total > 0 ? Math.min(n, total - 1) : 0;
  const pos = active ? matchAt(result, cur) : null;
  const step = (d: number): void => {
    if (total === 0) return;
    setN((cur + d + total) % total);
    setJump((j) => j + 1);
  };

  const scrollToRange = useRef(false);
  useEffect(() => {
    if (!pos || jump === 0) return;
    optsRef.current.unpin();
    optsRef.current.scrollToIndex(pos.index);
    scrollToRange.current = true;
    // pos is read from this render; only a jump moves the view.
  }, [jump]);

  useHighlights(scrollRef, active ? q : '', pos, scrollToRange);

  const doClose = (): void => {
    close();
    setQuery('');
  };

  const bar = open ? <FindBar query={query} onQuery={setQuery} status={statusText(cur, total, q)} onNext={() => step(1)} onPrev={() => step(-1)} onClose={doClose} inputRef={inputRef} /> : null;
  return { bar, currentItemId: pos?.itemId ?? null };
}

// ---------------------------------------------------------------- highlighting

const HL_ALL = 'bizzi-find';
const HL_CUR = 'bizzi-find-current';

interface HighlightRegistry {
  set(name: string, h: unknown): void;
  delete(name: string): void;
}

function registry(): {
  reg: HighlightRegistry;
  Highlight: new (...r: Range[]) => unknown;
} | null {
  const reg = (globalThis.CSS as unknown as { highlights?: HighlightRegistry } | undefined)?.highlights;
  const H = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  return reg && H ? { reg, Highlight: H } : null;
}

/** Ranges of `needle` (lower-cased) in an element's text, including matches spanning several text nodes. */
function rangesIn(el: Element, needle: string): Range[] {
  const nodes: { node: Text; start: number }[] = [];
  let text = '';
  // Find counts the reply's own text; its cards repeat it.
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, (n) => (n.parentElement?.closest('[data-reply-cards]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT));
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const t = node as Text;
    if (!t.data) continue;
    nodes.push({ node: t, start: text.length });
    text += t.data;
  }
  const hay = text.toLowerCase();
  const out: Range[] = [];
  let k = 0;
  const locate = (offset: number, end: boolean): { node: Text; offset: number } | null => {
    // Advance from the last node used: matches come in order.
    while (k < nodes.length - 1) {
      const next = nodes[k + 1];
      if (!next || (end ? next.start >= offset : next.start > offset)) break;
      k++;
    }
    const n = nodes[k];
    return n ? { node: n.node, offset: offset - n.start } : null;
  };
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
    const a = locate(i, false);
    const b = locate(i + needle.length, true);
    if (!a || !b) continue;
    const r = document.createRange();
    r.setStart(a.node, a.offset);
    r.setEnd(b.node, b.offset);
    out.push(r);
  }
  return out;
}

/**
 * Paints every match in the mounted rows and the current one in its own color; re-paints as rows mount,
 * unmount and stream. After a jump, scrolls the current match into the middle of the view once it renders.
 */
function useHighlights(scrollRef: RefObject<HTMLDivElement | null>, query: string, pos: FindPosition | null, scrollToRange: RefObject<boolean>): void {
  const itemId = pos?.itemId ?? null;
  const occurrence = pos?.occurrence ?? 0;
  useLayoutEffect(() => {
    const root = scrollRef.current;
    const hl = registry();
    const needle = query.trim().toLowerCase();
    if (!root || !needle) return;
    let raf = 0;
    const paint = (): void => {
      raf = 0;
      const all: Range[] = [];
      let current: Range | null = null;
      let currentRow: HTMLElement | null = null;
      for (const row of root.querySelectorAll<HTMLElement>('[data-find-item]')) {
        const ranges = rangesIn(row, needle);
        const isCur = row.dataset.findItem === itemId;
        if (isCur) {
          currentRow = row;
          current = ranges[Math.min(occurrence, ranges.length - 1)] ?? null;
        }
        for (const r of ranges) if (r !== current) all.push(r);
      }
      for (const row of root.querySelectorAll<HTMLElement>('[data-find-current]')) if (row !== currentRow || current) delete row.dataset.findCurrent;
      // The match is in this row but not on screen as text (e.g. inside a tool input shown as JSON): mark the row.
      if (currentRow && !current) currentRow.dataset.findCurrent = '';
      if (hl) {
        hl.reg.set(HL_ALL, new hl.Highlight(...all));
        if (current) hl.reg.set(HL_CUR, new hl.Highlight(current));
        else hl.reg.delete(HL_CUR);
      }
      if (scrollToRange.current && (current || currentRow)) {
        scrollToRange.current = false;
        const box = (current ?? currentRow)?.getBoundingClientRect();
        const view = root.getBoundingClientRect();
        if (box && (box.top < view.top + 48 || box.bottom > view.bottom - 48)) root.scrollTop += box.top - view.top - view.height / 2 + box.height / 2;
      }
    };
    const schedule = (): void => {
      if (!raf) raf = requestAnimationFrame(paint);
    };
    paint();
    const mo = new MutationObserver(schedule);
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      mo.disconnect();
      if (raf) cancelAnimationFrame(raf);
      hl?.reg.delete(HL_ALL);
      hl?.reg.delete(HL_CUR);
      for (const row of root.querySelectorAll<HTMLElement>('[data-find-current]')) delete row.dataset.findCurrent;
    };
  }, [scrollRef, query, itemId, occurrence, scrollToRange]);
}
