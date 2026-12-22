// The UI's entries in the desktop app's menu bar. The desktop shell keeps the menu's frame (its app menu,
// Edit roles, reload and zoom, Back/Forward, Window, Help); the UI fills the File, Edit, View, Go and Help
// sections with entries for its own features and sends them with `window.bizzi.setMenu` (shell API 1+).
// Adding a menu entry for a UI feature is a change here, not a new desktop app: give it a `route` to open,
// or a `command` id and handle that id where `bizzi:command` events arrive (app/hotkeys.ts).
//
// Older shells ignore this and show their own built-in copy of these entries; their commands are the
// first six `MENU_COMMANDS` (lib/hotkeys.ts), which the UI must keep handling.
// Pure data, no DOM: the desktop's tests check it against the shell's own validation.

/** Where an entry goes in the shell's menu. */
export type DesktopMenuSection = 'file' | 'edit' | 'view' | 'go' | 'help';

export interface DesktopMenuItem {
  label: string;
  /** Sent back as a `bizzi:command` window event when clicked. Exactly one of `command` and `route`. */
  command?: string;
  /** A hash route (`#/now`) the shell opens when clicked. */
  route?: string;
  /** Electron accelerator syntax (`CmdOrCtrl+K`); the shell's own keys (⌘C, ⇧⌘W, ⌘, …) are dropped. */
  accelerator?: string;
  /** false: shown only; the key reaches the page (for the UI's switchable hotkeys). Default true. */
  registerAccelerator?: boolean;
  enabled?: boolean;
  /** Present: a checkbox. */
  checked?: boolean;
}

export type DesktopMenuEntry = DesktopMenuItem | { type: 'separator' };
export type DesktopMenu = Partial<Record<DesktopMenuSection, DesktopMenuEntry[]>>;

export const APP_MENU: DesktopMenu = {
  file: [
    // ⌘N / ⌘T / ⌘W are hotkeys (Settings › Hotkeys, switchable per device): shown, not registered, so the
    // keys reach the page and the hotkey listener decides; a click runs the command regardless.
    { label: 'New Workspace…', command: 'new-workspace', accelerator: 'CmdOrCtrl+N', registerAccelerator: false },
    { label: 'New Session', command: 'new-session', accelerator: 'CmdOrCtrl+T', registerAccelerator: false },
    // The workspace's hive: opened, or started when it has none (spec §12.6).
    { label: 'Open Hive', command: 'open-hive', accelerator: 'CmdOrCtrl+J', registerAccelerator: false },
    { label: 'New Prompt…', route: '#/ask', accelerator: 'CmdOrCtrl+Shift+N' },
    { label: 'Pair a Device…', route: '#/settings/devices' },
    { type: 'separator' },
    // Ends the open session (reopenable from the sidebar's Ended group); elsewhere it closes the window.
    { label: 'Close Session', command: 'close-session', accelerator: 'CmdOrCtrl+W', registerAccelerator: false },
    // The session last ended with Close Session, like a browser's closed tabs.
    { label: 'Rename Session…', command: 'rename-session', accelerator: 'CmdOrCtrl+E', registerAccelerator: false },
    { label: 'Reopen Closed Session', command: 'reopen-session', accelerator: 'CmdOrCtrl+Shift+T', registerAccelerator: false },
    // Closes the focused pane only; what it shows keeps running.
    { label: 'Close Pane', command: 'close-pane', accelerator: 'CmdOrCtrl+Alt+W', registerAccelerator: false },
  ],
  edit: [{ label: 'Find in Session', command: 'find', accelerator: 'CmdOrCtrl+F', registerAccelerator: false }],
  view: [
    { label: 'Machines', route: '#/machines', accelerator: 'CmdOrCtrl+1' },
    { label: 'Now', route: '#/now', accelerator: 'CmdOrCtrl+2' },
    { label: 'Knowledge', route: '#/knowledge', accelerator: 'CmdOrCtrl+3' },
    { type: 'separator' },
    { label: 'Toggle Sidebar by State', command: 'group-by-state', accelerator: 'CmdOrCtrl+G', registerAccelerator: false },
  ],
  go: [
    { label: 'Go to…', command: 'quick-switch', accelerator: 'CmdOrCtrl+K', registerAccelerator: false },
    { type: 'separator' },
    { label: 'Pane on the Left', command: 'focus-pane-left', accelerator: 'CmdOrCtrl+Alt+Left', registerAccelerator: false },
    { label: 'Pane on the Right', command: 'focus-pane-right', accelerator: 'CmdOrCtrl+Alt+Right', registerAccelerator: false },
    { label: 'Pane Above', command: 'focus-pane-up', accelerator: 'CmdOrCtrl+Alt+Up', registerAccelerator: false },
    { label: 'Pane Below', command: 'focus-pane-down', accelerator: 'CmdOrCtrl+Alt+Down', registerAccelerator: false },
  ],
};

/** The commands in `menu`, to check each has a handler. */
export function menuCommands(menu: DesktopMenu): string[] {
  return Object.values(menu).flatMap((entries) => (entries ?? []).flatMap((e) => ('command' in e && e.command ? [e.command] : [])));
}
