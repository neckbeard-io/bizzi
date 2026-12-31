import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';
import { parseHash, routeHref } from '../lib/router.ts';
import { panesStore, paneHref, takeOpenRequest, usePane } from './panes.ts';
import type { Route } from '../lib/router.ts';
import type { ModePref } from '../lib/theme/types.ts';
import { useThemeMode } from './theme.ts';
import { useHasKeyboard } from './device.ts';

function subscribeHash(cb: () => void): () => void {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash, () => '');
  return parseHash(hash);
}

/**
 * Open a page: in the focused pane (desktop), or a new one when the click that led here was a ⌘-click
 * (app/panes.ts). `replace` swaps the page without a history entry.
 */
export function navigate(r: Route, opts: { replace?: boolean } = {}): void {
  const href = routeHref(r);
  const dir = opts.replace ? null : takeOpenRequest();
  if (dir && paneHref(href) && panesStore.get()) {
    panesStore.open(href, dir);
    return;
  }
  if (opts.replace) {
    const url = new URL(window.location.href);
    url.hash = href;
    window.history.replaceState(null, '', url);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    window.location.hash = href;
  }
}

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (cb: () => void) => {
      const mq = window.matchMedia(query);
      mq.addEventListener('change', cb);
      return () => mq.removeEventListener('change', cb);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}

/**
 * Whether `active` has held for `ms` without a break. For notices about something that usually passes in a
 * moment (a dropped connection, a machine restarting onto an update), so they don't flash in and out.
 */
export function useLasting(active: boolean, ms: number): boolean {
  const [lasted, setLasted] = useState(false);
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => setLasted(true), ms);
    return () => {
      clearTimeout(t);
      setLasted(false);
    };
  }, [active, ms]);
  return active && lasted;
}

/** Desktop layout (multi-pane) vs. phone layout (single column + bottom nav). */
export function useIsWide(): boolean {
  return useMediaQuery('(min-width: 768px)');
}

/**
 * Puts the caret (at the end of any draft) in `ref` once, the first time `enabled` is true, so a freshly
 * opened session is ready to type into. Only with a hardware keyboard: on touch-only phones and tablets focus
 * pops up the on-screen keyboard over what you opened. Leaves
 * focus alone when you're already typing somewhere else or a dialog is open, and on the sidebar tree's row
 * you opened it from with the keyboard, so the arrow keys keep walking the tree (typing a character there
 * moves into `ref`: `data-message-box`, MachineTree's `onTreeKey`). A row clicked with the mouse also takes
 * focus, but there the caret still goes to `ref`.
 */
/**
 * Focus on a sidebar tree row that came from the keyboard. Clicking a row's link focuses it too, but only
 * keyboard focus (Tab, the tree's arrow keys, Enter) matches `:focus-visible`.
 */
function keyboardOnTreeRow(active: Element): boolean {
  const row = active.closest('[data-tree-item]');
  return row !== null && row.matches(':focus-visible');
}

export function useFocusOnOpen(ref: RefObject<HTMLTextAreaElement | HTMLInputElement | null>, enabled: boolean): void {
  const keyboard = useHasKeyboard();
  // A pane that isn't focused (restored beside others) leaves the caret where it is: focusing into it
  // would make it the focused pane.
  const background = usePane()?.focused === false;
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (done.current || !enabled || !keyboard || !el || el.disabled) return;
    done.current = true;
    if (background) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== el && (active.matches('input, textarea, select, [contenteditable]') || active.closest('[role="dialog"]') || keyboardOnTreeRow(active))) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [ref, enabled, keyboard]);
}

export type ThemePref = ModePref;

/** Mode (system / light / dark) as [pref, set, isDark]; the theme itself is in ./theme.ts. */
export function useTheme(): [ThemePref, (p: ThemePref) => void, boolean] {
  return useThemeMode();
}

/** Current theme as seen in the DOM (for canvas renderers like xterm). */
export function useDomTheme(): 'light' | 'dark' {
  const subscribe = useCallback((cb: () => void) => {
    const mo = new MutationObserver(cb);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, []);
  return useSyncExternalStore(subscribe, () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'), () => 'light');
}

/** The current time, re-rendering every `intervalMs` while mounted (countdowns, "last seen" labels). */
export function useNow(intervalMs = 1000, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, enabled]);
  return now;
}

// One clock for every age label (sidebar rows): a single interval while any is mounted, and each label
// re-renders only when its own text changes.
const AGE_TICK_MS = 20_000;
let ageNow = Date.now();
let ageTimer: ReturnType<typeof setInterval> | null = null;
const ageListeners = new Set<() => void>();

function subscribeAge(cb: () => void): () => void {
  ageListeners.add(cb);
  if (!ageTimer) {
    ageNow = Date.now();
    ageTimer = setInterval(() => {
      ageNow = Date.now();
      for (const l of ageListeners) l();
    }, AGE_TICK_MS);
  }
  return () => {
    ageListeners.delete(cb);
    if (ageListeners.size === 0 && ageTimer) {
      clearInterval(ageTimer);
      ageTimer = null;
    }
  };
}

/** `format(iso, now)` kept current by the shared clock ("4m", "2h"). */
export function useAge(iso: string | undefined, format: (iso: string | undefined, now: number) => string): string {
  return useSyncExternalStore(
    subscribeAge,
    () => format(iso, ageNow),
    () => format(iso, Date.now()),
  );
}

/** Run an async action with busy/error state. */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>): { run: (...args: A) => Promise<R | undefined>; busy: boolean; error: unknown; reset: () => void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = useCallback(
    async (...args: A) => {
      setBusy(true);
      setError(null);
      try {
        return await fn(...args);
      } catch (e) {
        setError(e);
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [fn],
  );
  return { run, busy, error, reset: () => setError(null) };
}

/**
 * Long-press (phone) handlers: `onLongPress` after `ms` without moving; the click that follows is swallowed,
 * and the context menu is suppressed so a long-press doesn't also open it.
 */
export function useLongPress(onLongPress: () => void, ms = 500): {
  onPointerDown: (e: { clientX: number; clientY: number }) => void;
  onPointerUp: () => void;
  onPointerLeave: () => void;
  onPointerMove: (e: { clientX: number; clientY: number }) => void;
  onClickCapture: (e: { preventDefault: () => void; stopPropagation: () => void }) => void;
  onContextMenu: (e: { preventDefault: () => void }) => void;
} {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fired = useRef(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);
  return {
    onPointerDown: (e) => {
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      cancel();
      timer.current = setTimeout(() => {
        fired.current = true;
        onLongPress();
      }, ms);
    },
    onPointerUp: cancel,
    onPointerLeave: cancel,
    onPointerMove: (e) => {
      const s = start.current;
      if (s && Math.abs(e.clientX - s.x) + Math.abs(e.clientY - s.y) > 10) cancel();
    },
    onClickCapture: (e) => {
      if (!fired.current) return;
      fired.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
    onContextMenu: (e) => e.preventDefault(),
  };
}
