import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { useBizzi, useStore } from '../../app/context.tsx';
import { usePane } from '../../app/panes.ts';
import { themeStore, useThemeState } from '../../app/theme.ts';
import { codeFontStack } from '../../lib/fonts.ts';
import { searchDecorations, xtermTheme } from '../../lib/theme/terminal.ts';
import { FindBar, statusText, useFindBarState } from './FindBar.tsx';

function wantsWebgl(): boolean {
  if (new URLSearchParams(location.search).get('term') === 'webgl') return true;
  try {
    return localStorage.getItem('bizzi.term.renderer') === 'webgl';
  } catch {
    return false;
  }
}

/** Load the stack's first family (a web font loads lazily, on first use), then wait for every pending font. */
function loadFont(family: string): Promise<unknown> {
  const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
  if (!fonts) return Promise.resolve();
  const first = family.split(',')[0]?.trim();
  const load = first ? fonts.load(`13px ${first}`).catch(() => []) : Promise.resolve([]);
  return load.then(() => fonts.ready);
}

/** xterm measures cells when `fontFamily` changes; set it again so a font that just loaded is measured. */
function remeasure(term: Terminal): void {
  const f = term.options.fontFamily ?? '';
  term.options.fontFamily = `${f} `;
  term.options.fontFamily = f;
  term.clearTextureAtlas();
}

/**
 * Terminal-mode session (and login PTYs): xterm.js, colored with the theme's terminal palette
 * (derived from its UI colors when it has none). Output comes straight from the client's
 * TerminalStreams (never through the React store); keystrokes go out as term.input, size as term.resize.
 */
export function TerminalView(props: { sessionId: string }): ReactNode {
  const { sessionId } = props;
  const store = useStore();
  const themeState = useThemeState();
  const theme = themeState.resolved.terminal;
  const fontFamily = codeFontStack(themeState.codeFont);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const exited = useBizzi((s) => s.timelines[sessionId]?.terminalExit ?? null);
  const status = useBizzi((s) => s.timelines[sessionId]?.status ?? s.sessions[sessionId]?.status);
  const [renderer, setRenderer] = useState<'webgl' | 'dom'>('dom');
  const searchRef = useRef<SearchAddon | null>(null);
  const find = useFindBarState(sessionId);
  const [found, setFound] = useState<{ index: number; count: number }>({ index: -1, count: 0 });
  // A terminal opened in a pane beside the focused one doesn't take the keyboard (and with it, the focus).
  const background = useRef(false);
  background.current = usePane()?.focused === false;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      // The code font pref (lib/fonts.ts); its stack has no CSS-only generic keywords (ui-monospace), which
      // canvas `ctx.font` rejects. Re-applied once web fonts load (below) so cells are measured with it.
      fontFamily: codeFontStack(themeStore.get().codeFont),
      fontSize: 13,
      cursorBlink: true,
      scrollback: 10_000,
      // Find in the terminal (@xterm/addon-search) paints its matches with decorations, still a proposed API.
      allowProposedApi: true,
      theme: xtermTheme(themeStore.get().resolved.terminal),
      // OSC 8 hyperlinks (e.g. a CLI's sign-in URL). xterm's default handler confirms, then calls
      // window.open() with no URL and sets the location afterwards; the desktop shell only hands
      // http(s) URLs to the system browser, so it sees about:blank and nothing opens.
      linkHandler: {
        activate: (_event, uri) => {
          if (/^https?:\/\//i.test(uri)) window.open(uri, '_blank', 'noopener,noreferrer');
        },
      },
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon();
    term.loadAddon(search);
    searchRef.current = search;
    const onFound = search.onDidChangeResults(({ resultIndex, resultCount }) => setFound({ index: resultIndex, count: resultCount }));
    term.open(host);
    // Renderer: DOM by default. With @xterm/xterm 6.0.0 + @xterm/addon-webgl 0.19.0 in Electron 45 /
    // Chromium 156 (2x display) the WebGL glyph atlas rasterizes glyphs at roughly the canvas default
    // font size: cell metrics are right but glyphs are tiny, so text looks widely spaced. Font stack,
    // fonts-ready and fit ordering were ruled out. Opt in with `?term=webgl` or
    // localStorage `bizzi.term.renderer = 'webgl'` to re-test after upgrading xterm.
    const forceDom = !wantsWebgl();
    let disposed = false;
    let webgl: WebglAddon | undefined;
    const attachWebgl = () => {
      if (disposed || forceDom) return;
      try {
        webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          webgl?.dispose();
          webgl = undefined;
          setRenderer('dom');
        });
        term.loadAddon(webgl);
        setRenderer('webgl');
      } catch {
        webgl = undefined;
        setRenderer('dom');
      }
    };
    const fontsReady: Promise<unknown> = loadFont(term.options.fontFamily ?? '');
    void fontsReady.then(() => {
      if (disposed) return;
      remeasure(term);
      fitRef.current?.();
      requestAnimationFrame(attachWebgl);
    });
    const dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const onDprChange = () => webgl && term.clearTextureAtlas();
    dprQuery.addEventListener('change', onDprChange);

    const unsubOut = store.terminal.subscribe(sessionId, (chunk) => term.write(chunk));
    const onData = term.onData((d) => {
      store.termInput(sessionId, d).catch(() => {});
    });
    let lastSize = '';
    const onResize = term.onResize(({ cols, rows }) => {
      const key = `${cols}x${rows}`;
      if (key === lastSize) return;
      lastSize = key;
      store.termResize(sessionId, cols, rows).catch(() => {});
    });
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        try {
          fit.fit();
        } catch {
          // host not visible
        }
      });
    });
    ro.observe(host);
    fitRef.current = () => {
      try {
        fit.fit();
      } catch {
        // host not visible
      }
    };
    try {
      fit.fit();
    } catch {
      // ignore
    }
    store.termResize(sessionId, term.cols, term.rows).catch(() => {});
    lastSize = `${term.cols}x${term.rows}`;
    if (!background.current) term.focus();

    return () => {
      disposed = true;
      dprQuery.removeEventListener('change', onDprChange);
      cancelAnimationFrame(raf);
      ro.disconnect();
      unsubOut();
      onData.dispose();
      onResize.dispose();
      onFound.dispose();
      term.dispose();
      termRef.current = null;
      searchRef.current = null;
      fitRef.current = null;
    };
  }, [store, sessionId]);

  useEffect(() => {
    const t = termRef.current;
    if (t) t.options.theme = xtermTheme(theme);
  }, [theme]);

  useEffect(() => {
    const t = termRef.current;
    if (!t || t.options.fontFamily === fontFamily) return;
    t.options.fontFamily = fontFamily;
    let live = true;
    void loadFont(fontFamily).then(() => {
      if (!live || termRef.current !== t) return;
      remeasure(t);
      fitRef.current?.();
    });
    return () => {
      live = false;
    };
  }, [fontFamily]);

  // ⌘F: find in the scrollback. Typing searches from the current match on (incremental); Enter / ⇧Enter step.
  const { open: findOpen, query: findQuery } = find;
  const decorations = searchDecorations(theme);
  const searchOpts = { decorations, incremental: false };
  useEffect(() => {
    const search = searchRef.current;
    if (!search) return;
    if (!findOpen || !findQuery) {
      search.clearDecorations();
      setFound({ index: -1, count: 0 });
      return;
    }
    search.findNext(findQuery, { ...searchOpts, incremental: true });
  }, [findOpen, findQuery, decorations.activeMatchBackground, decorations.matchBackground]);
  const closeFind = (): void => {
    find.close();
    find.setQuery('');
    termRef.current?.focus();
  };

  return (
    <div className="flex h-full flex-col bg-panel">
      {findOpen ? (
        <FindBar
          query={findQuery}
          onQuery={find.setQuery}
          status={found.count > 0 && found.index < 0 ? `${found.count}+ matches` : statusText(found.index, found.count, findQuery)}
          onNext={() => findQuery && searchRef.current?.findNext(findQuery, searchOpts)}
          onPrev={() => findQuery && searchRef.current?.findPrevious(findQuery, searchOpts)}
          onClose={closeFind}
          inputRef={find.inputRef}
        />
      ) : null}
      <div ref={hostRef} className="term-host min-h-0 flex-1 overflow-hidden" style={{ background: theme.background }} />
      <div className="flex h-6 shrink-0 items-center gap-3 border-t border-border px-3 text-[11px] text-muted">
        <span>{renderer === 'webgl' ? 'WebGL renderer' : 'DOM renderer'}</span>
        {exited ? (
          <span className="text-warn">
            Process exited{exited.exitCode !== null ? ` with code ${exited.exitCode}` : ''}
            {exited.signal ? ` (${exited.signal})` : ''}
            {status !== 'ended' ? ' · press a key to start it again' : ''}
          </span>
        ) : null}
      </div>
    </div>
  );
}
