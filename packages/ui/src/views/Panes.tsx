// The desktop main area as split panes (spec §11.1 Panes): columns side by side, each a stack of panes, with
// drag handles between them. Each pane shows one page and is a full view of it; the focused one (marked when
// there are several) is where links, keys and menu commands go. State and hash sync: app/panes.ts.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { isMac } from '../app/hotkeys.ts';
import { PaneContext, listenForNewPaneClicks, panesStore, usePanes } from '../app/panes.ts';
import type { PaneInfo } from '../app/panes.ts';
import { cx } from '../components/ui.tsx';
import { MIN_SHARE, paneCount } from '../lib/panes.ts';
import type { Column, Pane } from '../lib/panes.ts';
import { parseHash } from '../lib/router.ts';
import type { Route } from '../lib/router.ts';

/** Below this width per column, only the focused pane is shown (the layout is kept for a wider window). */
const MIN_COLUMN_PX = 360;
/** Below this height per pane, a column shows only its focused pane (else its first). */
const MIN_PANE_PX = 220;

export function PanesArea(props: {
  /** The focused pane's page as the shell resolved it (redirects applied). */
  focusedRoute: Route;
  /** A page that should show as another (the list pages on desktop). */
  redirect: (r: Route) => Route | null;
  render: (r: Route) => ReactNode;
}): ReactNode {
  const state = usePanes();
  const [ref, size] = useElementSize();
  useEffect(() => listenForNewPaneClicks(isMac()), []);

  if (!state) return <div className="h-full min-h-0">{props.render(props.focusedRoute)}</div>;

  const roomy = size.width === 0 || size.width / state.columns.length >= MIN_COLUMN_PX;
  const columns = roomy ? state.columns : state.columns.filter((c) => c.panes.some((p) => p.id === state.focused));
  const count = paneCount(state);
  const routeOf = (p: Pane): Route => {
    if (p.id === state.focused) return props.focusedRoute;
    const r = parseHash(p.href);
    return props.redirect(r) ?? r;
  };

  return (
    <div ref={ref} className="flex h-full min-h-0 min-w-0">
      {columns.map((c, ci) => (
        <ColumnView
          key={c.id}
          column={c}
          index={state.columns.indexOf(c)}
          last={ci === columns.length - 1}
          resizable={roomy}
          height={size.height}
          focused={state.focused}
          count={count}
          routeOf={routeOf}
          render={props.render}
        />
      ))}
    </div>
  );
}

function ColumnView(props: {
  column: Column;
  index: number;
  last: boolean;
  resizable: boolean;
  height: number;
  focused: string;
  count: number;
  routeOf: (p: Pane) => Route;
  render: (r: Route) => ReactNode;
}): ReactNode {
  const { column: c } = props;
  const roomy = props.height === 0 || props.height / c.panes.length >= MIN_PANE_PX;
  const panes = roomy ? c.panes : [c.panes.find((p) => p.id === props.focused) ?? c.panes[0]!];
  return (
    <div className="relative flex min-h-0 min-w-0 flex-col" style={{ flex: `${props.resizable ? c.size : 1} 1 0px` }} data-pane-column={props.index}>
      {panes.map((p, ri) => (
        <PaneFrame key={p.id} pane={p} size={roomy ? p.size : 1} top={ri === 0} focused={p.id === props.focused} count={props.count}>
          {props.render(props.routeOf(p))}
          {roomy && ri < panes.length - 1 ? <Divider orientation="horizontal" col={props.index} row={ri} /> : null}
        </PaneFrame>
      ))}
      {props.resizable && !props.last ? <Divider orientation="vertical" col={props.index} row={0} /> : null}
    </div>
  );
}

function PaneFrame(props: { pane: Pane; size: number; top: boolean; focused: boolean; count: number; children: ReactNode }): ReactNode {
  const [ref, { width }] = useElementSize(40);
  const { id } = props.pane;
  const info = useMemo<PaneInfo>(() => ({ id, focused: props.focused, count: props.count, top: props.top, width }), [id, props.focused, props.count, props.top, width]);
  const focus = (): void => {
    if (!props.focused) panesStore.focus(id);
  };
  return (
    <PaneContext.Provider value={info}>
      <section
        ref={ref}
        aria-label={props.focused ? 'Focused pane' : 'Pane'}
        data-pane={id}
        data-focused={props.focused ? '' : undefined}
        // Clicking or tabbing into a pane makes it the one keys, links and menu commands act on.
        onPointerDownCapture={focus}
        onFocusCapture={focus}
        className={cx('relative flex min-h-0 min-w-0 flex-col border-border', !props.top && 'border-t')}
        style={{ flex: `${props.size} 1 0px` }}
      >
        <div className="min-h-0 flex-1">{props.children}</div>
        {props.focused && props.count > 1 ? (
          <div aria-hidden className="pointer-events-none absolute inset-0 z-30 border-t-2 border-accent ring-1 ring-accent/40 ring-inset" />
        ) : null}
      </section>
    </PaneContext.Provider>
  );
}

/**
 * The border after column `col` (vertical) or after pane `row` of column `col` (horizontal). Drag to
 * resize; double-click evens out the column widths (or the pane heights in that column). During a drag the
 * sizes are written to the DOM and committed once on release, so the panes don't re-render per move.
 */
function Divider(props: { orientation: 'vertical' | 'horizontal'; col: number; row: number }): ReactNode {
  const vertical = props.orientation === 'vertical';
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; start: number; total: number; a: HTMLElement; b: HTMLElement; ga: number; gb: number; delta: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const siblings = (): [HTMLElement, HTMLElement, number] | null => {
    const el = ref.current;
    if (!el) return null;
    if (vertical) {
      const a = el.closest<HTMLElement>('[data-pane-column]');
      const b = a?.nextElementSibling as HTMLElement | null;
      const row = a?.parentElement;
      return a && b && row ? [a, b, row.getBoundingClientRect().width] : null;
    }
    const a = el.closest<HTMLElement>('[data-pane]');
    const b = a?.nextElementSibling as HTMLElement | null;
    const col = a?.parentElement;
    return a && b && col ? [a, b, col.getBoundingClientRect().height] : null;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    const s = siblings();
    if (!s) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const [a, b, total] = s;
    const grow = (el: HTMLElement): number => Number.parseFloat(el.style.flexGrow || getComputedStyle(el).flexGrow) || 0;
    drag.current = { id: e.pointerId, start: vertical ? e.clientX : e.clientY, total, a, b, ga: grow(a), gb: grow(b), delta: 0 };
    setDragging(true);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId || d.total <= 0) return;
    // Shares of the whole; the two neighbours trade, each kept at MIN_SHARE or more.
    const raw = ((vertical ? e.clientX : e.clientY) - d.start) / d.total;
    const delta = Math.max(MIN_SHARE - d.ga, Math.min(d.gb - MIN_SHARE, raw));
    d.delta = delta;
    d.a.style.flexGrow = String(d.ga + delta);
    d.b.style.flexGrow = String(d.gb - delta);
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (d.delta === 0) return;
    if (vertical) panesStore.resizeColumns(props.col, d.delta);
    else panesStore.resizePanes(props.col, props.row, d.delta);
  };

  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={vertical ? 'Resize columns' : 'Resize panes'}
      title="Drag to resize · double-click to even out"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => panesStore.equalize(vertical ? undefined : props.col)}
      className={cx(
        'app-no-drag group absolute z-40 touch-none',
        vertical ? 'top-0 -right-1.5 bottom-0 w-3 cursor-col-resize' : 'inset-x-0 -bottom-1.5 h-3 cursor-row-resize',
      )}
    >
      <span
        className={cx(
          'absolute transition-colors',
          vertical ? 'top-0 bottom-0 left-1/2 w-px -translate-x-1/2' : 'inset-x-0 top-1/2 h-px -translate-y-1/2',
          dragging ? 'bg-accent' : 'bg-border group-hover:bg-accent/60',
        )}
      />
    </div>
  );
}

/** An element's size, rounded down to `step` px, updated when it changes: [ref callback, size]. */
function useElementSize(step = 1): [(el: HTMLElement | null) => void, { width: number; height: number }] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = (): void => {
      const r = el.getBoundingClientRect();
      const width = Math.floor(r.width / step) * step;
      const height = Math.floor(r.height / step) * step;
      setSize((s) => (s.width === width && s.height === height ? s : { width, height }));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [el, step]);
  return [setEl, size];
}
