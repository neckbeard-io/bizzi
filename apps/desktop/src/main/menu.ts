// The application menu. The shell owns its frame (app menu, Edit roles, reload/zoom, Back/Forward, Window,
// Help's own items); the UI's entries (shared/menu.ts: sent by the page over IPC_MENU, or the built-in
// `DEFAULT_UI_MENU`) fill the File, Edit, View, Go and Help sections. A UI entry either opens a hash route
// (`MenuActions.navigate`, applied by the preload) or sends its command id back to the page
// (`MenuActions.command`), so the menu needs no knowledge of the UI's state.

import type { MenuItemConstructorOptions } from 'electron';
import { acceleratorKey, DEFAULT_UI_MENU, type MenuSection, type UiMenu, type UiMenuEntry } from '../shared/menu.ts';

export interface MenuActions {
  /** Show the window and open this UI route (`#/…`). */
  navigate(hash: string): void;
  /** Show the window and run a UI command where the page is (`bizzi:command`). */
  command(id: string): void;
  back(): void;
  forward(): void;
  showCoreLog(): void;
  openDataDir(): void;
  /** Open Settings › Updates and check GitHub Releases now. */
  checkForUpdates(): void;
  /** Close the window (on macOS bizzi stays in the menu bar). */
  closeWindow(): void;
}

/** The shell's own hash routes. */
export const SHELL_ROUTES = {
  settings: '#/settings',
} as const;

/**
 * Keys the shell's own items and roles take, as `acceleratorKey`s. UI entries can't have them
 * (`parseUiMenu`'s `taken`): ⌘, must stay Settings, ⌘C Copy and so on.
 */
export function shellAccelerators(platform: NodeJS.Platform): Set<string> {
  const mac = platform === 'darwin';
  const own = [
    'CmdOrCtrl+,',
    'CmdOrCtrl+[',
    'CmdOrCtrl+]',
    // Roles' default keys.
    'CmdOrCtrl+Z',
    'CmdOrCtrl+Shift+Z',
    'CmdOrCtrl+X',
    'CmdOrCtrl+C',
    'CmdOrCtrl+V',
    'CmdOrCtrl+A',
    'CmdOrCtrl+R',
    'CmdOrCtrl+Shift+R',
    'CmdOrCtrl+0',
    'CmdOrCtrl+Plus',
    'CmdOrCtrl+=',
    'CmdOrCtrl+-',
    'CmdOrCtrl+M',
    ...(mac
      ? ['Cmd+Q', 'Cmd+H', 'Cmd+Alt+H', 'Cmd+Alt+I', 'Cmd+Ctrl+F', 'Cmd+Shift+Alt+V']
      : ['Ctrl+Y', 'Ctrl+Shift+I', 'F11', 'Alt+F4']),
  ];
  return new Set(own.map((a) => acceleratorKey(a, mac)));
}

function renderEntries(entries: readonly UiMenuEntry[] | undefined, a: MenuActions): MenuItemConstructorOptions[] {
  return (entries ?? []).map((e): MenuItemConstructorOptions => {
    if ('type' in e) return { type: 'separator' };
    const route = e.route;
    const command = e.command;
    return {
      label: e.label,
      ...(e.checked !== undefined ? { type: 'checkbox', checked: e.checked } : {}),
      ...(e.accelerator ? { accelerator: e.accelerator, ...(e.registerAccelerator === false ? { registerAccelerator: false } : {}) } : {}),
      ...(e.enabled === false ? { enabled: false } : {}),
      click: () => (route !== undefined ? a.navigate(route) : command !== undefined ? a.command(command) : undefined),
    };
  });
}

/**
 * The full menu: the shell's frame with `ui`'s entries in it (`DEFAULT_UI_MENU` until the page sends its
 * own). `ui` is expected to have gone through `parseUiMenu`.
 */
export function appMenu(platform: NodeJS.Platform, a: MenuActions, ui: UiMenu = DEFAULT_UI_MENU): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  const sep: MenuItemConstructorOptions = { type: 'separator' };
  const section = (s: MenuSection) => renderEntries(ui[s], a);
  /** `items` with a separator after (`'after'`) or before them, when there are any. */
  const block = (items: MenuItemConstructorOptions[], where: 'before' | 'after'): MenuItemConstructorOptions[] =>
    items.length === 0 ? [] : where === 'after' ? [...items, sep] : [sep, ...items];
  const settings: MenuItemConstructorOptions = { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => a.navigate(SHELL_ROUTES.settings) };
  const updates: MenuItemConstructorOptions = { label: 'Check for Updates…', click: () => a.checkForUpdates() };
  return [
    ...(mac
      ? [
          {
            label: 'bizzi',
            submenu: [
              { role: 'about', label: 'About bizzi' },
              updates,
              sep,
              settings,
              sep,
              { role: 'services' },
              sep,
              { role: 'hide', label: 'Hide bizzi' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              sep,
              { role: 'quit', label: 'Quit bizzi' },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: 'File',
      submenu: [
        // Close Window follows the UI's last group (Close Session in the default entries) on macOS.
        ...(mac ? section('file') : [...block(section('file'), 'after'), settings, sep]),
        // No key: ⌘W is the UI's (Close Session) and ⇧⌘W too (Close Pane). Not the `close` role, which
        // would take ⌘W as its default key.
        { label: 'Close Window', click: () => a.closeWindow() },
        ...(mac ? [] : [{ role: 'quit', label: 'Quit bizzi' } satisfies MenuItemConstructorOptions]),
      ],
    },
    // The stock Edit menu plus the UI's entries (Find in Session).
    {
      role: 'editMenu',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        sep,
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(mac ? ([{ role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' }] satisfies MenuItemConstructorOptions[]) : ([{ role: 'delete' }, sep, { role: 'selectAll' }] satisfies MenuItemConstructorOptions[])),
        ...block(section('edit'), 'before'),
      ],
    },
    {
      label: 'View',
      submenu: [
        ...block(section('view'), 'after'),
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        sep,
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        sep,
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Go',
      submenu: [
        ...block(section('go'), 'after'),
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: () => a.back() },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: () => a.forward() },
      ],
    },
    // Spelled out: the stock Window menu has Close (⌘W / Ctrl+W) on Windows and Linux, which would take ⌘W.
    {
      role: 'windowMenu',
      submenu: mac ? [{ role: 'minimize' }, { role: 'zoom' }, sep, { role: 'front' }] : [{ role: 'minimize' }],
    },
    {
      role: 'help',
      submenu: [
        ...block(section('help'), 'after'),
        { label: 'Show Core Log', click: () => a.showCoreLog() },
        { label: 'Open Data Folder', click: () => a.openDataDir() },
        ...(mac ? [] : [sep, updates, { role: 'about', label: 'About bizzi' } satisfies MenuItemConstructorOptions]),
      ],
    },
  ];
}
