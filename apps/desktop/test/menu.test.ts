import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MenuItemConstructorOptions } from 'electron';
import { appMenu, SHELL_ROUTES, shellAccelerators } from '../src/main/menu.ts';
import { isMenuRoute, SHELL_API } from '../src/shared/ipc.ts';
import { acceleratorKey, DEFAULT_UI_MENU, isAccelerator, isCommandId, LEGACY_MENU_COMMANDS, MENU_MAX_ITEMS, parseUiMenu, type UiMenu } from '../src/shared/menu.ts';
import { APP_MENU } from '../../../packages/ui/src/lib/appMenu.ts';

function actions() {
  const calls: string[] = [];
  return {
    calls,
    a: {
      navigate: (h: string) => calls.push(`nav ${h}`),
      command: (c: string) => calls.push(`cmd ${c}`),
      back: () => calls.push('back'),
      forward: () => calls.push('forward'),
      showCoreLog: () => calls.push('log'),
      openDataDir: () => calls.push('data'),
      checkForUpdates: () => calls.push('updates'),
      closeWindow: () => calls.push('close'),
    },
  };
}

function items(menu: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return menu.flatMap((m) => [m, ...(Array.isArray(m.submenu) ? items(m.submenu) : [])]);
}

function byLabel(menu: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions {
  const it = items(menu).find((m) => m.label === label);
  assert.ok(it, `menu item ${label}`);
  return it;
}

function click(item: MenuItemConstructorOptions): void {
  (item.click as () => void)();
}

test('macOS: the app menu is named bizzi, with About, Settings, Hide and Quit', () => {
  const { a } = actions();
  const menu = appMenu('darwin', a);
  assert.equal(menu[0]!.label, 'bizzi');
  const labels = items(menu).map((m) => m.label).filter(Boolean);
  for (const l of ['About bizzi', 'Settings…', 'Hide bizzi', 'Quit bizzi']) assert.ok(labels.includes(l), l);
  assert.ok(!items(menu).some((m) => /electron/i.test(String(m.label ?? ''))), 'no Electron in any label');
  assert.deepEqual(
    menu.map((m) => m.label ?? m.role),
    ['bizzi', 'File', 'editMenu', 'View', 'Go', 'windowMenu', 'help'],
  );
});

test('Windows / Linux: no app menu; Settings and Quit live in File, About in Help', () => {
  const { a } = actions();
  const menu = appMenu('linux', a);
  assert.equal(menu[0]!.label, 'File');
  const file = menu[0]!.submenu as MenuItemConstructorOptions[];
  assert.ok(file.some((m) => m.label === 'Settings…'));
  assert.ok(file.some((m) => m.role === 'quit' && m.label === 'Quit bizzi'));
  const help = menu.at(-1)!.submenu as MenuItemConstructorOptions[];
  assert.ok(help.some((m) => m.role === 'about' && m.label === 'About bizzi'));
});

test('items open their UI routes and actions; accelerators are unique', () => {
  const { a, calls } = actions();
  const menu = appMenu('darwin', a);
  click(byLabel(menu, 'New Workspace…'));
  click(byLabel(menu, 'New Session'));
  click(byLabel(menu, 'New Prompt…'));
  click(byLabel(menu, 'Pair a Device…'));
  click(byLabel(menu, 'Settings…'));
  click(byLabel(menu, 'Now'));
  click(byLabel(menu, 'Back'));
  click(byLabel(menu, 'Show Core Log'));
  click(byLabel(menu, 'Open Data Folder'));
  assert.deepEqual(calls, [
    'cmd new-workspace',
    'cmd new-session',
    'nav #/ask',
    'nav #/settings/devices',
    `nav ${SHELL_ROUTES.settings}`,
    'nav #/now',
    'back',
    'log',
    'data',
  ]);
  const accels = items(menu).flatMap((m) => (m.accelerator ? [String(m.accelerator)] : []));
  assert.equal(new Set(accels).size, accels.length, `duplicate accelerator in ${accels.join(', ')}`);
});

test('menu routes pass the preload check; anything else does not', () => {
  const routes = Object.values(DEFAULT_UI_MENU).flatMap((s) => s.flatMap((e) => ('route' in e ? [e.route] : [])));
  for (const r of [...routes, ...Object.values(SHELL_ROUTES)]) assert.ok(isMenuRoute(r), r);
  for (const bad of ['https://x.example', 'javascript:alert(1)', '#/a b', '#x', '/inbox', 42, '#/' + 'a'.repeat(300)]) {
    assert.equal(isMenuRoute(bad), false, String(bad));
  }
});

test('⌘N, ⌘T, ⌘W, ⌘G, ⌘F and ⌘K are shown but left to the page (the UI hotkeys); menu commands pass the preload check', () => {
  const { a, calls } = actions();
  for (const platform of ['darwin', 'linux'] as const) {
    const menu = appMenu(platform, a);
    for (const [label, accel] of [['New Workspace…', 'CmdOrCtrl+N'], ['New Session', 'CmdOrCtrl+T'], ['Close Session', 'CmdOrCtrl+W'], ['Toggle Sidebar by State', 'CmdOrCtrl+G'], ['Find in Session', 'CmdOrCtrl+F'], ['Go to…', 'CmdOrCtrl+K']] as const) {
      const it = byLabel(menu, label);
      assert.equal(it.accelerator, accel);
      assert.equal(it.registerAccelerator, false, `${label} must not swallow the key`);
    }
  }
  click(byLabel(appMenu('darwin', a), 'Close Session'));
  click(byLabel(appMenu('darwin', a), 'Find in Session'));
  click(byLabel(appMenu('linux', a), 'Go to…'));
  assert.deepEqual(calls, ['cmd close-session', 'cmd find', 'cmd quick-switch']);
  for (const c of LEGACY_MENU_COMMANDS) assert.ok(isCommandId(c), c);
  for (const bad of ['rm -rf', 'New', '-x', 'a--b', 'x'.repeat(65), 42, null]) assert.equal(isCommandId(bad), false, String(bad));
});

test('nothing else in the menu takes ⌘W or ⇧⌘W: Close Window has no key, the Window menu has no Close', () => {
  const { a, calls } = actions();
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    const all = items(appMenu(platform, a));
    assert.deepEqual(
      all.filter((m) => m.role === 'close'),
      [],
      `${platform}: the close role would take ⌘W`,
    );
    const close = all.find((m) => m.label === 'Close Window');
    assert.ok(close, platform);
    assert.equal(close.accelerator, undefined, platform);
    (close.click as () => void)();
    assert.equal(calls.at(-1), 'close');
    assert.ok(!shellAccelerators(platform).has(acceleratorKey('CmdOrCtrl+Shift+W', platform === 'darwin')), `${platform}: ⇧⌘W is free for the UI`);
    const win = all.find((m) => m.role === 'windowMenu');
    assert.ok(Array.isArray(win?.submenu), `${platform}: explicit Window menu`);
  }
});

test('the default UI entries send only the commands every UI handles, and parse as they are', () => {
  const commands = Object.values(DEFAULT_UI_MENU).flatMap((s) => s.flatMap((e) => ('command' in e ? [e.command] : [])));
  assert.deepEqual([...commands].sort(), [...LEGACY_MENU_COMMANDS].sort());
  for (const platform of ['darwin', 'linux'] as const) {
    const mac = platform === 'darwin';
    assert.deepEqual(parseUiMenu(DEFAULT_UI_MENU, { mac, taken: shellAccelerators(platform) }), DEFAULT_UI_MENU, platform);
  }
});

test('the UI’s own menu passes the shell’s checks unchanged and keeps every command older shells sent', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    assert.deepEqual(parseUiMenu(APP_MENU, { mac: platform === 'darwin', taken: shellAccelerators(platform) }), APP_MENU, platform);
  }
  const commands = new Set(Object.values(APP_MENU).flatMap((s) => (s ?? []).flatMap((e) => ('command' in e && e.command ? [e.command] : []))));
  for (const c of LEGACY_MENU_COMMANDS) assert.ok(commands.has(c), c);
});

test('a page’s menu replaces the built-in entries in the shell’s frame; clicks send its command ids back', () => {
  const { a, calls } = actions();
  const ui: UiMenu = {
    file: [{ label: 'New Thing', command: 'thing.new', accelerator: 'CmdOrCtrl+Shift+T' }],
    view: [
      { label: 'Compact', command: 'compact', checked: true },
      { label: 'Later', command: 'later', enabled: false },
    ],
    go: [{ label: 'Tabs', route: '#/tabs' }],
  };
  const menu = appMenu('darwin', a, ui);
  const labels = items(menu).map((m) => m.label);
  assert.ok(!labels.includes('New Session'), 'built-in entries are replaced');
  for (const l of ['About bizzi', 'Settings…', 'Close Window', 'Back', 'Show Core Log']) assert.ok(labels.includes(l), `shell keeps ${l}`);
  const file = menu[1]!.submenu as MenuItemConstructorOptions[];
  assert.deepEqual(file.map((m) => m.label ?? m.type), ['New Thing', 'Close Window']);
  assert.equal(byLabel(menu, 'Compact').type, 'checkbox');
  assert.equal(byLabel(menu, 'Compact').checked, true);
  assert.equal(byLabel(menu, 'Later').enabled, false);
  assert.equal(byLabel(menu, 'New Thing').registerAccelerator, undefined, 'registered: works with focus in the page');
  click(byLabel(menu, 'New Thing'));
  click(byLabel(menu, 'Tabs'));
  assert.deepEqual(calls, ['cmd thing.new', 'nav #/tabs']);
  // No UI entries in a section: the shell's items alone, without a stray separator.
  const edit = menu.find((m) => m.role === 'editMenu')!.submenu as MenuItemConstructorOptions[];
  assert.notEqual(edit.at(-1)!.type, 'separator');
  const help = menu.find((m) => m.role === 'help')!.submenu as MenuItemConstructorOptions[];
  assert.equal(help[0]!.label, 'Show Core Log');
});

test('a page’s menu is checked: bad entries dropped, separators tidied, the shell’s keys kept', () => {
  const mac = true;
  const taken = shellAccelerators('darwin');
  const ok = parseUiMenu(
    {
      file: [
        { type: 'separator' },
        { label: 'Ok', command: 'ok', accelerator: 'Cmd+K', registerAccelerator: false },
        { type: 'separator' },
        { type: 'separator' },
        { label: 'Both', command: 'x', route: '#/x' },
        { label: 'Neither' },
        { label: '', command: 'empty' },
        { label: 'Bad id', command: 'rm -rf /' },
        { label: 'Bad route', route: 'https://evil.example' },
        { label: 'Steals copy', command: 'copy2', accelerator: 'CmdOrCtrl+C' },
        { label: 'Steals settings', command: 'cw', accelerator: 'Cmd+,' },
        { label: 'Same key again', command: 'again', accelerator: 'CmdOrCtrl+k' },
        { label: 'Bad accel', command: 'bad', accelerator: 'K' },
        { type: 'separator' },
      ],
      unknownSection: [{ label: 'x', command: 'x' }],
    },
    { mac, taken },
  );
  assert.equal(parseUiMenu({ go: 'not a list' }, { mac }), null, 'a section that is not a list rejects the menu');
  assert.deepEqual(ok, {
    file: [
      { label: 'Ok', command: 'ok', accelerator: 'Cmd+K', registerAccelerator: false },
      { type: 'separator' },
      { label: 'Steals copy', command: 'copy2' },
      { label: 'Steals settings', command: 'cw' },
      { label: 'Same key again', command: 'again' },
      { label: 'Bad accel', command: 'bad' },
    ],
  });
  for (const bad of [null, 'x', 42, [1]]) assert.equal(parseUiMenu(bad, { mac }), null, String(bad));
  const long = parseUiMenu({ view: Array.from({ length: MENU_MAX_ITEMS + 10 }, (_, i) => ({ label: `i${i}`, command: `i${i}` })) }, { mac });
  assert.equal(long?.view?.length, MENU_MAX_ITEMS);
});

test('accelerators: Electron syntax with a modifier; spellings of the same keys compare equal', () => {
  for (const ok of ['CmdOrCtrl+K', 'Cmd+Shift+[', 'Ctrl+Alt+F5', 'F11', 'CommandOrControl+Plus', 'Cmd++']) assert.ok(isAccelerator(ok), ok);
  for (const bad of ['K', 'Cmd+', 'Hyper+K', 'Cmd+KK', '', 42]) assert.equal(isAccelerator(bad), false, String(bad));
  assert.equal(acceleratorKey('CmdOrCtrl+Shift+k', true), acceleratorKey('Shift+Command+K', true));
  assert.equal(acceleratorKey('CmdOrCtrl+K', false), acceleratorKey('Ctrl+K', false));
  assert.notEqual(acceleratorKey('CmdOrCtrl+K', true), acceleratorKey('Ctrl+K', true));
  assert.equal(acceleratorKey('Cmd++', true), acceleratorKey('Cmd+Plus', true));
});

test('the shell API level is a positive integer', () => {
  assert.ok(Number.isInteger(SHELL_API) && SHELL_API >= 1);
});
