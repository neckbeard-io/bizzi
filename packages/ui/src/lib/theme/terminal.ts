// Resolved terminal palette → xterm.js ITheme (theming.md §8). Used by terminal-mode sessions and login PTYs.
import type { ITheme } from '@xterm/xterm';
import type { ResolvedTerminal } from './types.ts';

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;
const BRIGHT = ['brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'] as const;

export function xtermTheme(t: ResolvedTerminal): ITheme {
  const theme: ITheme = {
    background: t.background,
    foreground: t.foreground,
    cursor: t.cursor,
    cursorAccent: t.cursorAccent,
    selectionBackground: t.selection,
    selectionInactiveBackground: t.selection,
  };
  NAMES.forEach((n, i) => (theme[n] = t.ansi[i]));
  BRIGHT.forEach((n, i) => (theme[n] = t.ansi[i + 8]));
  return theme;
}

const HEX6 = /^#[0-9a-f]{6}$/i;

function mixHex(a: string, b: string, t: number): string {
  const ch = (h: string, i: number): number => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2].map((i) => Math.round(ch(a, i) * t + ch(b, i) * (1 - t)).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Find-in-terminal match colors (@xterm/addon-search wants #RRGGBB): the palette's yellow, faint for every
 * match and full for the current one, like find in the chat timeline.
 */
export function searchDecorations(t: ResolvedTerminal): { matchBackground: string; activeMatchBackground: string; matchOverviewRuler: string; activeMatchColorOverviewRuler: string } {
  const yellow = [t.ansi[11], t.ansi[3]].find((c): c is string => typeof c === 'string' && HEX6.test(c)) ?? '#e5c07b';
  const bg = HEX6.test(t.background) ? t.background : '#1e1e1e';
  return { matchBackground: mixHex(yellow, bg, 0.35), activeMatchBackground: yellow, matchOverviewRuler: yellow, activeMatchColorOverviewRuler: yellow };
}
