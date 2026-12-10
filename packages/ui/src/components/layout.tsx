import { useSyncExternalStore } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { useIsWide } from '../app/hooks.ts';
import { panesStore, usePane } from '../app/panes.ts';
import { HOTKEYS, hotkeyLabel, isMacPlatform } from '../lib/hotkeys.ts';
import { IconButton, cx } from './ui.tsx';

/**
 * Desktop with the native title bar hidden: a themed, draggable strip the height of the title bar
 * (theming.md §8). The window controls (Windows/Linux) sit over it. On macOS (`inset`) the app's
 * columns draw no strip, their headers take it in (`useInsetTitleBar`); only the connect screens use it.
 */
export function TitleBarStrip(props: { className?: string }): ReactNode {
  const bar = window.bizzi?.titleBar;
  if (!bar) return null;
  return <div aria-hidden className={cx('app-drag shrink-0', props.className)} style={{ height: bar.height }} data-titlebar />;
}

function subscribeFullScreen(cb: () => void): () => void {
  window.addEventListener('bizzi:fullscreen', cb);
  return () => window.removeEventListener('bizzi:fullscreen', cb);
}

/**
 * macOS desktop: the traffic lights sit in the app's top row (the sidebar header, beside the page header)
 * rather than in a strip above it, or in the page header when there's no sidebar. That row is `height` tall, drags
 * the window and keeps `leading` px free at its left end; 0 in full screen, where macOS hides the lights.
 * Null everywhere else.
 */
export function useInsetTitleBar(): { height: number; leading: number } | null {
  const bar = window.bizzi?.titleBar;
  const fullScreen = useSyncExternalStore(subscribeFullScreen, () => window.bizzi?.isFullScreen?.() ?? false);
  if (bar?.style !== 'inset') return null;
  return { height: bar.height, leading: fullScreen ? 0 : (bar.leading ?? 0) };
}

export function PageHeader(props: { title: ReactNode; subtitle?: ReactNode; back?: () => void; actions?: ReactNode; className?: string; style?: CSSProperties }): ReactNode {
  const wide = useIsWide();
  // macOS: the main column's top row, so it drags the window; without the sidebar (narrow window) the
  // traffic lights sit at its left end too.
  const inset = useInsetTitleBar();
  // A pane below another isn't in the title bar row.
  const pane = usePane();
  const top = inset !== null && (pane?.top ?? true);
  const style = top && !wide && inset.leading ? { paddingLeft: inset.leading, ...props.style } : props.style;
  return (
    <header className={cx('flex min-h-14 shrink-0 items-center gap-2 border-b border-border bg-panel px-3 py-2 md:px-5', top && 'app-drag', props.className)} style={style}>
      {props.back && !wide ? <IconButton icon="back" label="Back" onClick={props.back} className="-ml-1" /> : null}
      <div className="min-w-0 flex-1">
        <div className="truncate text-base font-semibold">{props.title}</div>
        {props.subtitle ? <div className="truncate text-xs text-muted">{props.subtitle}</div> : null}
      </div>
      {props.actions ? <div className="flex shrink-0 items-center gap-1.5">{props.actions}</div> : null}
      {pane && pane.count > 1 ? <ClosePaneButton id={pane.id} /> : null}
    </header>
  );
}

/** Closes the pane, not what it shows: a session in it keeps running (spec §11.1 Panes). */
function ClosePaneButton(props: { id: string }): ReactNode {
  const key = hotkeyLabel(HOTKEYS.find((h) => h.id === 'closePane')!, isMacPlatform(window.bizzi?.platform ?? navigator.platform));
  // Set apart from the page's own actions (a session's red delete sits right before it).
  return (
    <div className="-mr-1 flex shrink-0 items-center border-l border-border pl-1.5">
      <IconButton icon="x" label={`Close pane (${key}); what it shows keeps running`} onClick={() => panesStore.close(props.id)} />
    </div>
  );
}

export function Page(props: { header: ReactNode; children: ReactNode }): ReactNode {
  return (
    <div className="flex h-full flex-col">
      {props.header}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl p-3 md:p-5">{props.children}</div>
      </div>
    </div>
  );
}

export function SectionTitle(props: { children: ReactNode; actions?: ReactNode }): ReactNode {
  return (
    <div className="mt-6 mb-2 flex items-center gap-2 first:mt-0">
      <h2 className="flex-1 text-xs font-semibold tracking-wide text-muted uppercase">{props.children}</h2>
      {props.actions}
    </div>
  );
}
