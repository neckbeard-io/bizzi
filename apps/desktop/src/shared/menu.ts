// The UI's part of the application menu (IPC_MENU). The shell owns the menu's frame: the macOS app menu
// (About, Settings, Hide, Quit), the Edit roles, reload/zoom/full screen, Back/Forward, the Window menu and
// Help's own items. The UI fills sections of it with entries for its features, so a new feature's menu
// entry is a UI change, not a new app. Until the UI sends its menu (or when an older UI never does), the
// shell shows `DEFAULT_UI_MENU`. Electron-free: the preload, main and tests share it.

import { isMenuRoute } from './ipc.ts';

/** Where in the shell's menu a section goes; each lists the UI's entries in order. */
export const MENU_SECTIONS = ['file', 'edit', 'view', 'go', 'help'] as const;
export type MenuSection = (typeof MENU_SECTIONS)[number];

export interface UiMenuItem {
  label: string;
  /**
   * A command id: clicked, the shell shows the window and sends it back (IPC_COMMAND), and the preload
   * re-dispatches it as a `bizzi:command` window event. Set exactly one of `command` and `route`.
   */
  command?: string;
  /** A UI hash route (`#/now`): clicked, the shell shows the window and opens it (IPC_NAVIGATE). */
  route?: string;
  /** Electron accelerator syntax (`CmdOrCtrl+K`). */
  accelerator?: string;
  /**
   * false: the shortcut is shown but the key goes to the page, which handles it itself (the UI's hotkeys,
   * which can be switched off per device). Default true: the menu takes the key, even with focus in the page.
   */
  registerAccelerator?: boolean;
  /** Default true. */
  enabled?: boolean;
  /** Present: a checkbox item, checked or not. */
  checked?: boolean;
}

export type UiMenuEntry = UiMenuItem | { type: 'separator' };
export type UiMenu = Partial<Record<MenuSection, UiMenuEntry[]>>;

/** Limits on what a page may send. */
export const MENU_MAX_ITEMS = 40;
export const MENU_MAX_LABEL = 80;

/** A command id: lowercase words joined by `-`, `.` or `:`, as the `bizzi:command` event's detail. */
export function isCommandId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 64 && /^[a-z0-9]+(?:[-.:][a-z0-9]+)*$/.test(v);
}

const MODIFIERS = 'Command|Cmd|Control|Ctrl|CommandOrControl|CmdOrCtrl|Alt|Option|AltGr|Shift|Super|Meta';
const KEYS = String.raw`[A-Za-z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|[)!@#$%^&*(:;+=<,_.>?/~\x60{\]\[|\\}"'-]|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc`;
const ACCELERATOR = new RegExp(`^(?:(?:${MODIFIERS})\\+)+(?:${KEYS})$|^(?:F(?:[1-9]|1[0-9]|2[0-4]))$`);

/** An Electron accelerator with at least one modifier (or a bare function key). */
export function isAccelerator(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 40 && ACCELERATOR.test(v);
}

/** One spelling per accelerator, to spot two items on the same keys (`Cmd+K` = `CmdOrCtrl+k` on a Mac). */
export function acceleratorKey(accel: string, mac: boolean): string {
  const parts = accel.split('+');
  let key = parts.pop()!.toLowerCase();
  // `Cmd++`: the key is `+`, split into two empty parts.
  if (key === '') {
    parts.pop();
    key = 'plus';
  }
  const mods = new Set<string>();
  for (const p of parts) {
    if (!p) continue;
    const m = p.toLowerCase();
    if (m === 'commandorcontrol' || m === 'cmdorctrl') mods.add(mac ? 'cmd' : 'ctrl');
    else if (m === 'command' || m === 'cmd') mods.add('cmd');
    else if (m === 'control' || m === 'ctrl') mods.add('ctrl');
    else if (m === 'option') mods.add('alt');
    else if (m === 'super' || m === 'meta') mods.add('super');
    else mods.add(m);
  }
  return [...[...mods].sort(), key].join('+');
}

function parseItem(v: unknown): UiMenuEntry | null {
  if (typeof v !== 'object' || v === null) return null;
  const e = v as Record<string, unknown>;
  if (e['type'] === 'separator') return { type: 'separator' };
  const label = e['label'];
  if (typeof label !== 'string' || label.trim().length === 0 || label.length > MENU_MAX_LABEL) return null;
  const command = e['command'];
  const route = e['route'];
  const item: UiMenuItem = { label };
  if (command !== undefined && route === undefined && isCommandId(command)) item.command = command;
  else if (route !== undefined && command === undefined && isMenuRoute(route)) item.route = route;
  else return null;
  if (isAccelerator(e['accelerator'])) {
    item.accelerator = e['accelerator'];
    if (e['registerAccelerator'] === false) item.registerAccelerator = false;
  }
  if (e['enabled'] === false) item.enabled = false;
  if (typeof e['checked'] === 'boolean') item.checked = e['checked'];
  return item;
}

/**
 * A page's menu, or null when it isn't one. Entries that aren't valid are dropped, as are separators at a
 * section's ends or next to each other; past `MENU_MAX_ITEMS` a section is cut. Accelerators the shell
 * uses (`taken`, as `acceleratorKey`s) or that an earlier entry already has are dropped from the entry,
 * which stays: the shell's own keys always win.
 */
export function parseUiMenu(v: unknown, opts: { mac: boolean; taken?: ReadonlySet<string> } = { mac: false }): UiMenu | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const raw = v as Record<string, unknown>;
  const used = new Set(opts.taken ?? []);
  const out: UiMenu = {};
  for (const section of MENU_SECTIONS) {
    const list = raw[section];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return null;
    const entries: UiMenuEntry[] = [];
    for (const r of list.slice(0, MENU_MAX_ITEMS)) {
      const entry = parseItem(r);
      if (!entry) continue;
      if ('type' in entry) {
        if (entries.length > 0 && !('type' in entries.at(-1)!)) entries.push(entry);
        continue;
      }
      if (entry.accelerator !== undefined) {
        const k = acceleratorKey(entry.accelerator, opts.mac);
        if (used.has(k)) {
          delete entry.accelerator;
          delete entry.registerAccelerator;
        } else used.add(k);
      }
      entries.push(entry);
    }
    if (entries.length > 0 && 'type' in entries.at(-1)!) entries.pop();
    out[section] = entries;
  }
  return out;
}

/**
 * The UI's entries as of the shell that ships this: what the shell shows until its page sends a menu, so a
 * page that never does (an older UI) still has working menus. Its commands are the ones every UI handles
 * (`LEGACY_MENU_COMMANDS`). Newer UIs send their own (packages/ui/src/lib/appMenu.ts).
 */
export const DEFAULT_UI_MENU = {
  file: [
    // ⌘N / ⌘T / ⌘W are the UI's hotkeys (Settings › Hotkeys, switchable per device): shown, not registered,
    // so the keys reach the page and the UI decides; a click runs the command regardless.
    { label: 'New Workspace…', command: 'new-workspace', accelerator: 'CmdOrCtrl+N', registerAccelerator: false },
    { label: 'New Session', command: 'new-session', accelerator: 'CmdOrCtrl+T', registerAccelerator: false },
    { label: 'New Prompt…', route: '#/ask', accelerator: 'CmdOrCtrl+Shift+N' },
    { label: 'Pair a Device…', route: '#/settings/devices' },
    { type: 'separator' },
    // ⌘W ends the open session (reopenable from the sidebar's Ended group) and closes the window on other
    // pages; File › Close Window (no key) closes it anywhere.
    { label: 'Close Session', command: 'close-session', accelerator: 'CmdOrCtrl+W', registerAccelerator: false },
  ],
  edit: [{ label: 'Find in Session', command: 'find', accelerator: 'CmdOrCtrl+F', registerAccelerator: false }],
  view: [
    { label: 'Machines', route: '#/machines', accelerator: 'CmdOrCtrl+1' },
    { label: 'Now', route: '#/now', accelerator: 'CmdOrCtrl+2' },
    { label: 'Knowledge', route: '#/knowledge', accelerator: 'CmdOrCtrl+3' },
    { type: 'separator' },
    { label: 'Toggle Sidebar by State', command: 'group-by-state', accelerator: 'CmdOrCtrl+G', registerAccelerator: false },
  ],
  go: [{ label: 'Go to…', command: 'quick-switch', accelerator: 'CmdOrCtrl+K', registerAccelerator: false }],
} as const satisfies UiMenu;

/** The commands shells before the UI-driven menu sent, which every UI must keep handling. */
export const LEGACY_MENU_COMMANDS = ['new-workspace', 'new-session', 'close-session', 'group-by-state', 'find', 'quick-switch'] as const;
