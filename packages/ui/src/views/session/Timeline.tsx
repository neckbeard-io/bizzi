import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, TouchEvent as ReactTouchEvent, WheelEvent as ReactWheelEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { selectMachineOnline, waitingSteers } from '@bizzi/client';
import type { SteerItem } from '@bizzi/client';
import { useCondensed } from '../../app/condensed.ts';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useAction } from '../../app/hooks.ts';
import { Icon } from '../../components/icons.tsx';
import { Empty, Spinner, cx } from '../../components/ui.tsx';
import { ASK_ATTR, askItemId, askQuestions } from '../../lib/asks.ts';
import { timelineRows } from '../../lib/condense.ts';
import { followAfterScroll } from '../../lib/follow.ts';
import { pinnedPromptIndex, promptText } from '../../lib/pinnedPrompt.ts';
import { AGENT_LABEL } from '../../lib/states.ts';
import { RevealProvider, useTimelineFind } from './FindBar.tsx';
import { ActivityGroup, TimelineRow } from './items.tsx';

const EMPTY: readonly string[] = [];
/** A scroll this soon (ms) after the reader's last wheel, touch or key counts as theirs (covers momentum). */
const USER_SCROLL_MS = 600;
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/**
 * Virtualized session timeline. Only visible rows are mounted; each row subscribes to its own item.
 * Sticks to the bottom while new output arrives until the user scrolls up, by any amount, so a streaming
 * reply can be read from its top while it's still being written. Once the prompt of the turn
 * in view scrolls off the top, it stays pinned above the timeline. In condensed mode each run of tool calls
 * between the agent's messages is one row that opens to show them.
 */
export function Timeline(props: { sessionId: string }): ReactNode {
  const { sessionId } = props;
  const order = useBizzi((s) => s.timelines[sessionId]?.order ?? EMPTY);
  const loaded = useBizzi((s) => (s.timelines[sessionId]?.lastSeq ?? 0) > 0);
  const gap = useBizzi((s) => s.gaps[`session:${sessionId}`]?.state === 'skipped');
  const parentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  // scrollTop after the last scroll event or programmatic scroll, to tell which way the reader moved.
  const lastTop = useRef(0);
  const touchY = useRef<number | null>(null);
  // When the reader last scrolled by hand, and whether they hold the scrollbar: only their moves up stop following.
  const lastInput = useRef(0);
  const pointerDown = useRef(false);
  const [showJump, setShowJump] = useState(false);
  const [pinnedIndex, setPinnedIndex] = useState(-1);
  const store = useStore();
  const condensed = useCondensed();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  // `order` changes only when items are added, and an item's kind never changes.
  const rows = useMemo(() => {
    const items = store.getState().timelines[sessionId]?.items ?? {};
    return timelineRows(order, (id) => items[id]?.kind, condensed);
  }, [store, sessionId, order, condensed]);
  // Prompt rows, in order. A prompt's input never changes.
  const prompts = useMemo(() => {
    const items = store.getState().timelines[sessionId]?.items ?? {};
    const out: number[] = [];
    rows.forEach((r, i) => {
      if (!r.group && promptText(items[r.ids[0] ?? '']) !== null) out.push(i);
    });
    return out;
  }, [store, sessionId, rows]);

  const toggleGroup = useCallback((key: string) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  // Row holding each item: find and steer jumps work on items, the virtualizer on rows.
  const rowOf = useMemo(() => {
    const m = new Map<string, number>();
    rows.forEach((r, i) => {
      for (const id of r.ids) m.set(id, i);
    });
    return m;
  }, [rows]);

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64,
    overscan: 6,
    getItemKey: (i) => rows[i]?.key ?? i,
    paddingStart: 16,
    paddingEnd: 16,
  });

  const total = v.getTotalSize();

  // ⌘F: find in this conversation.
  const find = useTimelineFind({
    sessionId,
    order,
    scrollRef: parentRef,
    // Find counts in items; a match inside a folded group opens it.
    scrollToIndex: (index) => {
      const id = order[index];
      const ri = id === undefined ? undefined : rowOf.get(id);
      if (ri === undefined) return;
      const row = rows[ri];
      if (row?.group) setOpen((prev) => (prev.has(row.key) ? prev : new Set(prev).add(row.key)));
      v.scrollToIndex(ri, { align: 'center' });
    },
    topIndex: () => {
      const top = parentRef.current?.scrollTop ?? 0;
      const ri = v.getVirtualItems().find((vi) => vi.end > top)?.index ?? 0;
      const first = rows[ri]?.ids[0];
      return first === undefined ? 0 : Math.max(0, order.indexOf(first));
    },
    unpin: () => {
      pinned.current = false;
      setShowJump(true);
    },
  });

  const updatePinned = useCallback(() => {
    const el = parentRef.current;
    if (!el) return;
    const cache = v.measurementsCache;
    setPinnedIndex(pinnedPromptIndex(prompts, (i) => cache[i], el.scrollTop));
  }, [v, prompts]);

  useLayoutEffect(() => {
    const el = parentRef.current;
    if (el && pinned.current) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
    updatePinned();
  }, [total, rows.length, updatePinned]);

  // When the scroller itself changes size (the message box grows as you type), stay at the bottom if pinned.
  const hasRows = order.length > 0;
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (!pinned.current) return;
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasRows]);

  const onScroll = useCallback(() => {
    const el = parentRef.current;
    if (!el) return;
    const user = pointerDown.current || performance.now() - lastInput.current < USER_SCROLL_MS;
    const following = followAfterScroll({ prevTop: lastTop.current, top: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, following: pinned.current, user });
    lastTop.current = el.scrollTop;
    pinned.current = following;
    setShowJump(!following);
    updatePinned();
  }, [updatePinned]);

  // A wheel or drag upward stops following at once: its scroll event can land after the next chunk of
  // output has already pulled the view back to the bottom.
  const stopFollowing = (): void => {
    const el = parentRef.current;
    if (!pinned.current || !el || el.scrollHeight <= el.clientHeight) return;
    pinned.current = false;
    setShowJump(true);
  };
  const onWheel = (e: ReactWheelEvent): void => {
    lastInput.current = performance.now();
    if (e.deltaY < 0) stopFollowing();
  };
  const onKeyDown = (e: ReactKeyboardEvent): void => {
    if (SCROLL_KEYS.has(e.key)) lastInput.current = performance.now();
  };
  const onPointerDown = (): void => {
    pointerDown.current = true;
    const up = (): void => {
      pointerDown.current = false;
      lastInput.current = performance.now();
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };
  const onTouchMove = (e: ReactTouchEvent): void => {
    lastInput.current = performance.now();
    const y = e.touches[0]?.clientY;
    if (y === undefined) return;
    if (touchY.current !== null && y > touchY.current + 2) stopFollowing();
    touchY.current = y;
  };

  const jumpToPrompt = (index: number): void => {
    pinned.current = false;
    v.scrollToIndex(index, { align: 'start' });
  };

  const jumpToItem = (id: string): void => {
    const index = rowOf.get(id);
    if (index === undefined) return;
    pinned.current = false;
    v.scrollToIndex(index, { align: 'center' });
  };

  // The ask bar: scroll the reply into view, then the question itself to the middle once its row renders.
  const jumpToAsk = (id: string, ask: number): void => {
    jumpToItem(id);
    let frames = 0;
    const seek = (): void => {
      const root = parentRef.current;
      const marks = root?.querySelectorAll<HTMLElement>(`[data-find-item="${CSS.escape(id)}"] mark[${ASK_ATTR}="${ask}"]`);
      const first = marks?.[0];
      // A few frames more after it appears, so the virtualizer has measured the rows above it.
      if (!root || !first || ++frames < 3) {
        if (frames < 30) requestAnimationFrame(seek);
        return;
      }
      const box = first.getBoundingClientRect();
      const view = root.getBoundingClientRect();
      root.scrollTop += box.top - view.top - view.height / 2 + box.height / 2;
      lastTop.current = root.scrollTop;
      for (const m of marks) {
        m.classList.remove('ask-flash');
        void m.offsetWidth; // restart the animation
        m.classList.add('ask-flash');
      }
    };
    requestAnimationFrame(seek);
  };

  const jump = (): void => {
    pinned.current = true;
    setShowJump(false);
    if (rows.length > 0) v.scrollToIndex(rows.length - 1, { align: 'end' });
    const el = parentRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  if (order.length === 0) {
    return (
      <div className="flex h-full flex-col">
        {find.bar}
        <div className="flex min-h-0 flex-1 items-center justify-center">
          {loaded ? (
            <Empty icon="chat" title="No messages yet">
              Send a message to start.
            </Empty>
          ) : (
            <Spinner className="text-muted" />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {find.bar}
      <div className="relative min-h-0 flex-1">
        <div
          ref={parentRef}
          onScroll={onScroll}
          onWheel={onWheel}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onTouchStart={(e) => {
            touchY.current = e.touches[0]?.clientY ?? null;
          }}
          onTouchMove={onTouchMove}
          onTouchEnd={() => {
            touchY.current = null;
          }}
          className="scrollbar-thin h-full overflow-y-auto"
          style={{ overflowAnchor: 'none' }}
        >
          {gap ? <div className="mx-auto max-w-3xl px-4 pt-2 text-xs text-warn">Some events could not be loaded; the timeline may be incomplete.</div> : null}
          <div style={{ height: total, position: 'relative' }}>
            {v.getVirtualItems().map((vi) => {
              const row = rows[vi.index];
              if (!row) return null;
              const id = row.ids[0] ?? '';
              return (
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={v.measureElement}
                  style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vi.start}px)` }}
                >
                  {row.group ? (
                    <div className="mx-auto max-w-3xl px-3 py-1.5 md:px-5">
                      <ActivityGroup sessionId={sessionId} ids={row.ids} open={open.has(row.key)} onToggle={() => toggleGroup(row.key)} revealId={find.currentItemId} />
                    </div>
                  ) : (
                    <div className="mx-auto max-w-3xl px-3 py-1.5 md:px-5" data-find-item={id}>
                      <RevealProvider value={find.currentItemId === id}>
                        <TimelineRow sessionId={sessionId} itemId={id} />
                      </RevealProvider>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        {pinnedIndex >= 0 && rows[pinnedIndex]?.ids[0] ? (
          <PinnedPrompt key={rows[pinnedIndex].key} sessionId={sessionId} itemId={rows[pinnedIndex].ids[0]} onJump={() => jumpToPrompt(pinnedIndex)} />
        ) : null}
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex flex-col items-center gap-2 px-3">
          <SteerStrip sessionId={sessionId} onJump={jumpToItem} />
          {showJump ? (
            <button
              type="button"
              onClick={jump}
              className="pointer-events-auto flex items-center gap-1 rounded-full border border-border bg-panel px-3 py-1 text-xs shadow-md"
            >
              <Icon name="chevronDown" size={14} /> Latest
            </button>
          ) : null}
        </div>
      </div>
      <AskBar sessionId={sessionId} onJump={jumpToAsk} />
    </div>
  );
}

/**
 * Kept above the composer while the session's last reply asks you something (`SessionInfo.asks`): the
 * questions, wherever they stand in the reply, each a link to it there, and a way to dismiss them.
 */
function AskBar(props: { sessionId: string; onJump: (itemId: string, ask: number) => void }): ReactNode {
  const { sessionId } = props;
  const store = useStore();
  const itemId = useBizzi((s) => askItemId(s, sessionId));
  const text = useBizzi((s) => {
    const it = itemId ? s.timelines[sessionId]?.items[itemId] : undefined;
    return it?.kind === 'message' ? it.text : '';
  });
  const asks = useBizzi((s) => s.sessions[sessionId]?.asks);
  const agent = useBizzi((s) => s.sessions[sessionId]?.agent);
  const online = useBizzi((s) => selectMachineOnline(s, s.sessions[sessionId]?.machineId));
  const questions = useMemo(() => (itemId ? askQuestions(text, asks) : []), [itemId, text, asks]);
  const dismiss = useAction(() => store.dismissAsks(sessionId));
  if (!itemId || questions.length === 0) return null;
  const who = agent ? AGENT_LABEL[agent] : 'the agent';
  return (
    <div className="shrink-0 border-t border-state-waiting/50 bg-state-waiting/10 px-3 py-1.5 md:px-5" role="status" data-ask-bar="">
      <div className="mx-auto flex max-w-3xl items-start gap-2">
        <Icon name="question" size={15} className="mt-0.5 shrink-0 text-state-waiting" />
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-semibold text-state-waiting">
            {who.charAt(0).toUpperCase() + who.slice(1)} asks you{questions.length > 1 ? ` ${questions.length} things` : ''}
          </div>
          {questions.map((q, i) => (
            <button
              key={`${i}:${q}`}
              type="button"
              onClick={() => props.onJump(itemId, i)}
              className="line-clamp-2 block w-full text-left text-sm text-fg hover:underline"
              title="Show it in the reply"
            >
              {questions.length > 1 ? <span className="mr-1 text-muted">{i + 1}.</span> : null}
              {q}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="shrink-0 rounded-md p-1 text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-50"
          onClick={() => void dismiss.run()}
          disabled={!online || dismiss.busy}
          title={online ? 'Dismiss: nothing to answer here' : 'The machine is offline'}
          aria-label="Dismiss question"
        >
          <Icon name="x" size={14} />
        </button>
      </div>
    </div>
  );
}

function steerPreview(item: SteerItem | undefined): string {
  if (!item) return '';
  const text = item.input.map((b) => (b.type === 'text' ? b.text : '')).join(' ').replace(/\s+/g, ' ').trim();
  if (text) return text;
  return item.input.some((b) => b.type === 'image') ? '(image)' : '';
}

/**
 * Kept above the composer while a message steered into the running turn hasn't been read by the
 * agent yet, so it can't scroll away unnoticed; then says briefly whether the agent read it.
 */
function SteerStrip(props: { sessionId: string; onJump: (itemId: string) => void }): ReactNode {
  const { sessionId } = props;
  const store = useStore();
  const receipts = useBizzi((s) => s.capabilities[sessionId]?.steerReceipts ?? false);
  const key = useBizzi((s) => (receipts ? waitingSteers(s.timelines[sessionId]).join('\n') : ''));
  const agent = useBizzi((s) => s.sessions[sessionId]?.agent);
  const who = agent ? AGENT_LABEL[agent] : 'the agent';
  const Who = who.charAt(0).toUpperCase() + who.slice(1);
  const waiting = useMemo(() => (key ? key.split('\n') : []), [key]);
  const prev = useRef<string[]>(waiting);
  const [outcome, setOutcome] = useState<{ id: string; read: boolean } | null>(null);

  useEffect(() => {
    const gone = prev.current.filter((id) => !waiting.includes(id));
    prev.current = waiting;
    const last = gone[gone.length - 1];
    if (!last) return;
    const item = store.getState().timelines[sessionId]?.items[last];
    if (item?.kind !== 'steer') return;
    setOutcome({ id: last, read: Boolean(item.deliveredAt) });
  }, [waiting, store, sessionId]);

  useEffect(() => {
    if (!outcome || waiting.length > 0) return;
    const t = setTimeout(() => setOutcome(null), outcome.read ? 4000 : 10000);
    return () => clearTimeout(t);
  }, [outcome, waiting.length]);

  const first = waiting[0];
  const firstItem = useBizzi((s) => (first ? s.timelines[sessionId]?.items[first] : undefined));
  const shell = 'pointer-events-auto flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-xs shadow-md';

  if (first) {
    const preview = steerPreview(firstItem?.kind === 'steer' ? firstItem : undefined);
    return (
      <button type="button" onClick={() => props.onJump(first)} className={cx(shell, 'border-warn/60 bg-panel text-fg')} title="Show the message" role="status">
        <Spinner size={12} className="shrink-0 text-warn" />
        <span className="shrink-0">
          {waiting.length > 1 ? `${waiting.length} steered messages` : 'Steered message'} waiting for {who} to read
        </span>
        {preview ? <span className="min-w-0 truncate text-muted">“{preview}”</span> : null}
      </button>
    );
  }
  if (!outcome) return null;
  return (
    <button
      type="button"
      onClick={() => {
        props.onJump(outcome.id);
        setOutcome(null);
      }}
      className={cx(shell, 'bg-panel', outcome.read ? 'border-ok/60 text-ok' : 'border-warn/60 text-warn')}
      title="Show the message"
      role="status"
    >
      <Icon name={outcome.read ? 'check' : 'alert'} size={12} className="shrink-0" />
      {outcome.read ? `${Who} read your steered message` : `The turn ended before ${who} read your steered message`}
    </button>
  );
}

/** The prompt of the turn in view, kept above the timeline once its bubble scrolls off the top. Its text can be selected, and the copy button copies all of it. */
function PinnedPrompt(props: { sessionId: string; itemId: string; onJump: () => void }): ReactNode {
  const text = useBizzi((s) => promptText(s.timelines[props.sessionId]?.items[props.itemId]));
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  if (!text) return null;
  const iconButton = 'shrink-0 rounded-md p-1 text-muted hover:bg-panel-2 hover:text-fg';
  return (
    <div className="absolute inset-x-0 top-0 z-10 border-b border-border bg-bg/90 px-3 py-1.5 shadow-sm backdrop-blur md:px-5">
      <div className="mx-auto flex max-w-3xl items-start gap-1 rounded-xl bg-accent-soft py-1 pr-1 pl-3 text-sm">
        <div
          role="button"
          tabIndex={0}
          className={cx('min-w-0 flex-1 cursor-pointer py-0.5 text-left break-words whitespace-pre-wrap text-fg select-text', open ? 'scrollbar-thin max-h-[40vh] overflow-y-auto' : 'line-clamp-2')}
          onClick={() => {
            // Selecting text to copy it shouldn't also fold or unfold the prompt.
            if (window.getSelection()?.toString()) return;
            setOpen((o) => !o);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            setOpen((o) => !o);
          }}
          aria-expanded={open}
          title={open ? 'Collapse' : 'Show the whole prompt'}
        >
          {text}
        </div>
        <button
          type="button"
          className={cx(iconButton, copied && 'text-ok hover:text-ok')}
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
          title={copied ? 'Copied' : 'Copy the prompt'}
          aria-label={copied ? 'Copied' : 'Copy the prompt'}
        >
          <Icon name={copied ? 'check' : 'copy'} size={14} />
        </button>
        <button type="button" className={iconButton} onClick={props.onJump} title="Scroll to this prompt" aria-label="Scroll to this prompt">
          <Icon name="chevronDown" size={14} className="rotate-180" />
        </button>
      </div>
    </div>
  );
}
