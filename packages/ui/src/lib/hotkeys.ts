// App-wide keyboard shortcuts (Settings › Hotkeys): what each one does, how it reads on this platform,
// and which keydown matches it. Pure; the listener and the per-device on/off switches are app/hotkeys.ts.

export type HotkeyId =
  | 'newWorkspace'
  | 'newSession'
  | 'openHive'
  | 'closeSession'
  | 'reopenSession'
  | 'renameSession'
  | 'groupByState'
  | 'findInSession'
  | 'quickSwitch'
  | 'closePane'
  | 'focusPane';

export interface HotkeyDef {
  id: HotkeyId;
  /** The letter pressed with ⌘ (macOS) or Ctrl (Windows, Linux); `arrows` for any of the four arrow keys. */
  key: string;
  /** With ⌥ (Alt) too. */
  alt?: boolean;
  /** With ⇧ (Shift) too. */
  shift?: boolean;
  label: string;
  description: string;
}

export const HOTKEYS: readonly HotkeyDef[] = [
  { id: 'newWorkspace', key: 'n', label: 'New workspace', description: 'Add a workspace on the machine you are on (the open page’s machine, else the selected one).' },
  { id: 'newSession', key: 't', label: 'New session', description: 'Start a session in the open workspace with the agent’s default profile (★), and open it.' },
  {
    id: 'openHive',
    key: 'j',
    label: 'Open hive',
    description: 'Open the open workspace’s hive, the session you send every request to and that hands them to helpers; starts one when the workspace has none.',
  },
  { id: 'closeSession', key: 'w', label: 'Close session', description: 'End the open session and go to the next one: the agent and its helpers stop, the history is kept, and it moves to Ended in the sidebar, where you can reopen it. Elsewhere in the desktop app it closes the window.' },
  {
    id: 'reopenSession',
    key: 't',
    shift: true,
    label: 'Reopen closed session',
    description: 'Reopen the session you last ended with Close session, like a browser’s closed tabs: press again to go further back.',
  },
  { id: 'renameSession', key: 'e', label: 'Rename session', description: 'Rename the open session. The agent won’t rename it after this.' },
  { id: 'groupByState', key: 'g', label: 'Toggle sidebar by state', description: 'Switch the sidebar between sessions by workspace and sessions by state (Needs you, Failed, Working, Done, Idle).' },
  { id: 'findInSession', key: 'f', label: 'Find in session', description: 'Search the open session’s conversation (or terminal) for text: Enter for the next match, ⇧Enter for the previous one, Esc to close.' },
  { id: 'quickSwitch', key: 'k', label: 'Go to…', description: 'Jump to a session, workspace or machine by name, or find a session by what was said in it, on every machine.' },
  {
    id: 'closePane',
    key: 'w',
    alt: true,
    label: 'Close pane',
    description: 'Close the focused pane when several are open. What it shows keeps running: a session in it isn’t ended. ⌘-click (Ctrl-click) a session, workspace or machine to open it in a new pane.',
  },
  { id: 'focusPane', key: 'arrows', alt: true, label: 'Move between panes', description: 'Focus the pane to the left, right, above or below the focused one.' },
];

/** The arrow keys `focusPane` takes, and where each goes. */
export const PANE_ARROWS: Readonly<Record<string, 'left' | 'right' | 'up' | 'down'>> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };

export type HotkeyPrefs = Record<HotkeyId, boolean>;

/** Every hotkey is on until switched off on this device. */
export function readHotkeyPrefs(raw: unknown): HotkeyPrefs {
  const out = Object.fromEntries(HOTKEYS.map((h) => [h.id, true])) as HotkeyPrefs;
  if (!raw || typeof raw !== 'object') return out;
  for (const h of HOTKEYS) {
    const v = (raw as Record<string, unknown>)[h.id];
    if (typeof v === 'boolean') out[h.id] = v;
  }
  return out;
}

/** macOS (and iPadOS with a keyboard) use ⌘; everything else Ctrl. */
export function isMacPlatform(platform: string | undefined): boolean {
  return /^(darwin|mac|iphone|ipad|ios)/i.test(platform ?? '');
}

/** `⌘N` on macOS, `Ctrl+N` elsewhere; `⌥⌘W` / `Ctrl+Alt+W` with ⌥. */
export function hotkeyLabel(def: Pick<HotkeyDef, 'key' | 'alt' | 'shift'>, mac: boolean): string {
  const k = def.key === 'arrows' ? (mac ? '←→↑↓' : 'Arrows') : def.key.toUpperCase();
  if (mac) return `${def.alt ? '⌥' : ''}${def.shift ? '⇧' : ''}⌘${k}`;
  return `Ctrl+${def.alt ? 'Alt+' : ''}${def.shift ? 'Shift+' : ''}${k}`;
}

export interface KeyLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
}

/**
 * The hotkey a keydown triggers, or null. Exactly the platform modifier (plus ⌥ or ⇧ for the ones that take
 * them) and the key: the rest must be up (⌘⇧N is not ⌘N, ⌥⌘W is not ⌘W, ⇧⌘T is not ⌘T). Matches by physical
 * key too, so non-Latin layouts (and ⌥, which changes the character on a Mac) work. On Windows and Linux,
 * Ctrl+letter inside a terminal belongs to the shell (Ctrl+T, Ctrl+N, Ctrl+W, Ctrl+E, Ctrl+F, Ctrl+K, Ctrl+J), so it is left alone there.
 */
export function matchHotkey(e: KeyLike, opts: { mac: boolean; prefs: HotkeyPrefs; inTerminal?: boolean }): HotkeyId | null {
  if (e.repeat) return null;
  if (opts.mac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return null;
  if (!opts.mac && opts.inTerminal) return null;
  const key = e.key.toLowerCase();
  for (const h of HOTKEYS) {
    if (!opts.prefs[h.id] || e.altKey !== (h.alt ?? false) || e.shiftKey !== (h.shift ?? false)) continue;
    if (h.key === 'arrows' ? e.key in PANE_ARROWS : key === h.key || e.code === `Key${h.key.toUpperCase()}`) return h.id;
  }
  return null;
}

/**
 * Esc stops the agent's turn, as in the agents' own terminals: a bare Esc press (no modifiers, not held, not
 * ending an IME composition) that nothing else has claimed. The session view also checks where focus is.
 */
export function isStopKey(e: KeyLike & { isComposing?: boolean; defaultPrevented?: boolean }): boolean {
  if (e.key !== 'Escape' || e.repeat || e.isComposing || e.defaultPrevented) return false;
  return !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
}

/**
 * Commands the desktop app's menu sends (preload → `bizzi:command` window event): those in lib/appMenu.ts,
 * including the first six, which shells that show their own built-in entries send, so keep handling them.
 */
export const MENU_COMMANDS: Readonly<Record<string, HotkeyId>> = {
  'new-workspace': 'newWorkspace',
  'new-session': 'newSession',
  'close-session': 'closeSession',
  'group-by-state': 'groupByState',
  find: 'findInSession',
  'quick-switch': 'quickSwitch',
  'close-pane': 'closePane',
  'open-hive': 'openHive',
  'reopen-session': 'reopenSession',
  'rename-session': 'renameSession',
};

/** Menu commands that focus the pane in a direction (the Go menu; the keys are `focusPane`). */
export const PANE_COMMANDS: Readonly<Record<string, 'left' | 'right' | 'up' | 'down'>> = {
  'focus-pane-left': 'left',
  'focus-pane-right': 'right',
  'focus-pane-up': 'up',
  'focus-pane-down': 'down',
};
