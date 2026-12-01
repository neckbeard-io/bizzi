// App-wide keyboard shortcuts (Settings › Hotkeys): what each one does, how it reads on this platform,
// and which keydown matches it. Pure; the listener and the per-device on/off switches are app/hotkeys.ts.

export type HotkeyId = 'newWorkspace' | 'newSession' | 'closeTab' | 'endSession' | 'nextTab' | 'prevTab' | 'groupByState' | 'findInSession' | 'quickSwitch';

export interface HotkeyDef {
  id: HotkeyId;
  /** The key pressed with ⌘ (macOS) or Ctrl (Windows, Linux): a letter, or a `KeyboardEvent.key` name (`Backspace`, `Tab`). */
  key: string;
  /** With ⇧ as well. */
  shift?: boolean;
  /** With Ctrl (⌃) on every platform, macOS too, instead of ⌘. */
  ctrl?: boolean;
  label: string;
  description: string;
}

export const HOTKEYS: readonly HotkeyDef[] = [
  { id: 'newWorkspace', key: 'n', label: 'New workspace', description: 'Add a workspace on the machine you are on (the open page’s machine, else the selected one).' },
  { id: 'newSession', key: 't', label: 'New session', description: 'Start a session in the open workspace with the agent’s default profile (★), and open it.' },
  { id: 'closeTab', key: 'w', label: 'Close tab', description: 'Close the open tab. A session in it keeps running; open it again from the sidebar. Closing the last tab shows the machine page (or the session’s workspace); on the machine page the desktop app closes the window.' },
  { id: 'endSession', key: 'Backspace', shift: true, label: 'End session', description: 'End the open session and close its tab: the agent and its helpers stop, the history is kept, and it moves to Ended in the sidebar, where you can reopen it.' },
  { id: 'nextTab', key: 'Tab', ctrl: true, label: 'Next tab', description: 'Show the tab to the right of the open one (wrapping around).' },
  { id: 'prevTab', key: 'Tab', ctrl: true, shift: true, label: 'Previous tab', description: 'Show the tab to the left of the open one (wrapping around).' },
  { id: 'groupByState', key: 'g', label: 'Toggle sidebar by state', description: 'Switch the sidebar between sessions by workspace and sessions by state (Needs you, Failed, Working, Done, Idle).' },
  { id: 'findInSession', key: 'f', label: 'Find in session', description: 'Search the open session’s conversation (or terminal) for text: Enter for the next match, ⇧Enter for the previous one, Esc to close.' },
  { id: 'quickSwitch', key: 'k', label: 'Go to…', description: 'Jump to a session, workspace or machine by name, or find a session by what was said in it, on every machine.' },
];

export type HotkeyPrefs = Record<HotkeyId, boolean>;

/** Every hotkey is on until switched off on this device. */
export function readHotkeyPrefs(raw: unknown): HotkeyPrefs {
  const out = Object.fromEntries(HOTKEYS.map((h) => [h.id, true])) as HotkeyPrefs;
  if (!raw || typeof raw !== 'object') return out;
  // ⌘W was "Close session" before tabs: a device that had it off keeps it off.
  const legacy = (raw as Record<string, unknown>).closeSession;
  if (typeof legacy === 'boolean') out.closeTab = legacy;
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

const MAC_KEYS: Readonly<Record<string, string>> = { Backspace: '⌫', Tab: 'Tab' };

/** `⌘N` / `⇧⌘⌫` / `⌃Tab` on macOS, `Ctrl+N` / `Ctrl+Shift+Backspace` / `Ctrl+Tab` elsewhere. */
export function hotkeyLabel(def: Pick<HotkeyDef, 'key' | 'shift' | 'ctrl'>, mac: boolean): string {
  const k = def.key.length === 1 ? def.key.toUpperCase() : def.key;
  if (mac) return `${def.ctrl ? '⌃' : ''}${def.shift ? '⇧' : ''}${def.ctrl ? '' : '⌘'}${MAC_KEYS[k] ?? k}`;
  return `Ctrl+${def.shift ? 'Shift+' : ''}${k}`;
}

function keyMatches(e: KeyLike, def: HotkeyDef): boolean {
  if (def.key.length !== 1) return e.key === def.key;
  return e.key.toLowerCase() === def.key || e.code === `Key${def.key.toUpperCase()}`;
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
 * The hotkey a keydown triggers, or null. Exactly the hotkey's modifiers: ⌥ and any modifier it doesn't use
 * must be up (⌘⇧N is not ⌘N). Letters match by physical key too, so non-Latin layouts work. On Windows
 * and Linux, Ctrl+key inside a terminal belongs to the shell (Ctrl+T, Ctrl+N, Ctrl+W, Ctrl+F, Ctrl+K), so it is left alone there.
 */
export function matchHotkey(e: KeyLike, opts: { mac: boolean; prefs: HotkeyPrefs; inTerminal?: boolean }): HotkeyId | null {
  if (e.repeat || e.altKey) return null;
  if (!opts.mac && opts.inTerminal) return null;
  for (const h of HOTKEYS) {
    if (!opts.prefs[h.id]) continue;
    const ctrl = h.ctrl || !opts.mac;
    if (e.ctrlKey !== ctrl || e.metaKey !== !ctrl || e.shiftKey !== (h.shift ?? false)) continue;
    if (keyMatches(e, h)) return h.id;
  }
  return null;
}

/** Commands the desktop app's menu sends (preload → `bizzi:command` window event). */
export const MENU_COMMANDS: Readonly<Record<string, HotkeyId>> = {
  'new-workspace': 'newWorkspace',
  'new-session': 'newSession',
  'close-tab': 'closeTab',
  'end-session': 'endSession',
  'next-tab': 'nextTab',
  'prev-tab': 'prevTab',
  'group-by-state': 'groupByState',
  find: 'findInSession',
  'quick-switch': 'quickSwitch',
};
