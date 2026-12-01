// The application menu. Items that open a part of the UI send a hash route to the renderer
// (`MenuActions.navigate`, applied by the preload), so the menu needs no knowledge of the UI's state.

import type { MenuItemConstructorOptions } from 'electron';
import type { MenuCommand } from '../shared/ipc.ts';

export interface MenuActions {
  /** Show the window and open this UI route (`#/…`). */
  navigate(hash: string): void;
  /** Show the window and run a UI command where the page is (`bizzi:command`). */
  command(name: MenuCommand): void;
  back(): void;
  forward(): void;
  showCoreLog(): void;
  openDataDir(): void;
  /** Open Settings › Updates and check GitHub Releases now. */
  checkForUpdates(): void;
}

/** Hash routes the menu opens; the preload accepts only this shape (`isMenuRoute`, shared/ipc.ts). */
export const MENU_ROUTES = {
  ask: '#/ask',
  addWorkspace: '#/workspaces?add=1',
  devices: '#/settings/devices',
  settings: '#/settings',
  updates: '#/settings/updates',
  machines: '#/machines',
  inbox: '#/inbox',
  knowledge: '#/knowledge',
} as const;

export function appMenu(platform: NodeJS.Platform, a: MenuActions): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  const sep: MenuItemConstructorOptions = { type: 'separator' };
  const settings: MenuItemConstructorOptions = { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => a.navigate(MENU_ROUTES.settings) };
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
        // ⌘N / ⌘T / ⌘W are the UI's hotkeys (Settings › Hotkeys, switchable per device): shown here, not
        // registered, so the keys reach the page and the UI decides; a click runs the command regardless.
        { label: 'New Workspace…', accelerator: 'CmdOrCtrl+N', registerAccelerator: false, click: () => a.command('new-workspace') },
        { label: 'New Session', accelerator: 'CmdOrCtrl+T', registerAccelerator: false, click: () => a.command('new-session') },
        { label: 'New Prompt…', accelerator: 'CmdOrCtrl+Shift+N', click: () => a.navigate(MENU_ROUTES.ask) },
        { label: 'Pair a Device…', click: () => a.navigate(MENU_ROUTES.devices) },
        sep,
        ...(mac ? [] : [settings, sep]),
        // ⌘W closes the open tab (a session in it keeps running), and the window when only the machine page is
        // left; the window itself closes with ⇧⌘W. ⇧⌘⌫ ends the open session (reopenable from the sidebar's
        // Ended group) and closes its tab.
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', registerAccelerator: false, click: () => a.command('close-tab') },
        { label: 'End Session', accelerator: 'CmdOrCtrl+Shift+Backspace', registerAccelerator: false, click: () => a.command('end-session') },
        { role: 'close', label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W' },
        ...(mac ? [] : [{ role: 'quit', label: 'Quit bizzi' } satisfies MenuItemConstructorOptions]),
      ],
    },
    // The stock Edit menu plus Find in Session (⌘F, a UI hotkey: shown, not registered, so the page decides).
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
        sep,
        { label: 'Find in Session', accelerator: 'CmdOrCtrl+F', registerAccelerator: false, click: () => a.command('find') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Machines', accelerator: 'CmdOrCtrl+1', click: () => a.navigate(MENU_ROUTES.machines) },
        { label: 'Inbox', accelerator: 'CmdOrCtrl+2', click: () => a.navigate(MENU_ROUTES.inbox) },
        { label: 'Knowledge', accelerator: 'CmdOrCtrl+3', click: () => a.navigate(MENU_ROUTES.knowledge) },
        sep,
        // A UI hotkey like ⌘T: shown, not registered, so the page decides (it can be switched off there).
        { label: 'Toggle Sidebar by State', accelerator: 'CmdOrCtrl+G', registerAccelerator: false, click: () => a.command('group-by-state') },
        sep,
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
        { label: 'Go to…', accelerator: 'CmdOrCtrl+K', registerAccelerator: false, click: () => a.command('quick-switch') },
        sep,
        // UI hotkeys (Ctrl on every platform, as in browsers): shown, not registered.
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', registerAccelerator: false, click: () => a.command('next-tab') },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', registerAccelerator: false, click: () => a.command('prev-tab') },
        sep,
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
        { label: 'Show Core Log', click: () => a.showCoreLog() },
        { label: 'Open Data Folder', click: () => a.openDataDir() },
        ...(mac ? [] : [sep, updates, { role: 'about', label: 'About bizzi' } satisfies MenuItemConstructorOptions]),
      ],
    },
  ];
}
