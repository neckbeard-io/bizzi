import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { waitingSteers } from '@bizzi/client';
import type { SteerItem } from '@bizzi/client';
import { useBizzi, useStore } from '../../app/context.tsx';
import { Icon } from '../../components/icons.tsx';
import { Empty, Spinner, cx } from '../../components/ui.tsx';
import { pinnedPromptIndex, promptText } from '../../lib/pinnedPrompt.ts';
import { AGENT_LABEL } from '../../lib/states.ts';
import { RevealProvider, useTimelineFind } from './FindBar.tsx';
import { TimelineRow } from './items.tsx';

const EMPTY: readonly string[] = [];
const PIN_THRESHOLD = 80;

/**
 * Virtualized session timeline. Only visible rows are mounted; each row subscribes to its own item.
 * Sticks to the bottom while new output arrives unless the user scrolled up. Once the prompt of the turn
 * in view scrolls off the top, it stays pinned above the timeline.
 */
export function Timeline(props: { sessionId: string }): ReactNode {
  const { sessionId } = props;
  const order = useBizzi((s) => s.timelines[sessionId]?.order ?? EMPTY);
  const loaded = useBizzi((s) => (s.timelines[sessionId]?.lastSeq ?? 0) > 0);
  const gap = useBizzi((s) => s.gaps[`session:${sessionId}`]?.state === 'skipped');
  const parentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [pinnedIndex, setPinnedIndex] = useState(-1);
  const store = useStore();
  // Prompt rows, in order. `order` changes only when items are added, and a prompt's input never changes.
  const prompts = useMemo(() => {
    const items = store.getState().timelines[sessionId]?.items ?? {};
    const out: number[] = [];
    order.forEach((id, i) => {
      if (promptText(items[id]) !== null) out.push(i);
    });
    return out;
  }, [store, sessionId, order]);

  const v = useVirtualizer({
    count: order.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64,
    overscan: 6,
    getItemKey: (i) => order[i] ?? i,
    paddingStart: 16,
    paddingEnd: 16,
  });

  const total = v.getTotalSize();

  // ⌘F: find in this conversation.
  const find = useTimelineFind({
    sessionId,
    order,
    scrollRef: parentRef,
    scrollToIndex: (index) => v.scrollToIndex(index, { align: 'center' }),
    topIndex: () => {
      const top = parentRef.current?.scrollTop ?? 0;
      return v.getVirtualItems().find((vi) => vi.end > top)?.index ?? 0;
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
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
    updatePinned();
  }, [total, order.length, updatePinned]);

  // When the scroller itself changes size (the message box grows as you type), stay at the bottom if pinned.
  const hasRows = order.length > 0;
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasRows]);

  const onScroll = useCallback(() => {
    const el = parentRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_THRESHOLD;
    pinned.current = atBottom;
    setShowJump(!atBottom);
    updatePinned();
  }, [updatePinned]);

  const jumpToPrompt = (index: number): void => {
    pinned.current = false;
    v.scrollToIndex(index, { align: 'start' });
  };

  const jumpToItem = (id: string): void => {
    const index = order.indexOf(id);
    if (index < 0) return;
    pinned.current = false;
    v.scrollToIndex(index, { align: 'center' });
  };

  const jump = (): void => {
    pinned.current = true;
    setShowJump(false);
    if (order.length > 0) v.scrollToIndex(order.length - 1, { align: 'end' });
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
        <div ref={parentRef} onScroll={onScroll} className="scrollbar-thin h-full overflow-y-auto" style={{ overflowAnchor: 'none' }}>
          {gap ? <div className="mx-auto max-w-3xl px-4 pt-2 text-xs text-warn">Some events could not be loaded; the timeline may be incomplete.</div> : null}
          <div style={{ height: total, position: 'relative' }}>
            {v.getVirtualItems().map((vi) => {
              const id = order[vi.index];
              if (!id) return null;
              return (
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={v.measureElement}
                  style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vi.start}px)` }}
                >
                  <div className="mx-auto max-w-3xl px-3 py-1.5 md:px-5" data-find-item={id}>
                    <RevealProvider value={find.currentItemId === id}>
                      <TimelineRow sessionId={sessionId} itemId={id} />
                    </RevealProvider>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        {pinnedIndex >= 0 && order[pinnedIndex] ? <PinnedPrompt key={order[pinnedIndex]} sessionId={sessionId} itemId={order[pinnedIndex]} onJump={() => jumpToPrompt(pinnedIndex)} /> : null}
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

/** The prompt of the turn in view, kept above the timeline once its bubble scrolls off the top. */
function PinnedPrompt(props: { sessionId: string; itemId: string; onJump: () => void }): ReactNode {
  const text = useBizzi((s) => promptText(s.timelines[props.sessionId]?.items[props.itemId]));
  const [open, setOpen] = useState(false);
  if (!text) return null;
  return (
    <div className="absolute inset-x-0 top-0 z-10 border-b border-border bg-bg/90 px-3 py-1.5 shadow-sm backdrop-blur md:px-5">
      <div className="mx-auto flex max-w-3xl items-start gap-1 rounded-xl bg-accent-soft py-1 pr-1 pl-3 text-sm">
        <button
          type="button"
          className={cx('min-w-0 flex-1 py-0.5 text-left break-words whitespace-pre-wrap text-fg', open ? 'scrollbar-thin max-h-[40vh] overflow-y-auto' : 'line-clamp-2')}
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          title={open ? 'Collapse' : 'Show the whole prompt'}
        >
          {text}
        </button>
        <button type="button" className="shrink-0 rounded-md p-1 text-muted hover:bg-panel-2 hover:text-fg" onClick={props.onJump} title="Scroll to this prompt" aria-label="Scroll to this prompt">
          <Icon name="chevronDown" size={14} className="rotate-180" />
        </button>
      </div>
    </div>
  );
}
