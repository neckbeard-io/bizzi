import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentListing } from '@bizzi/protocol';
import { APP_MENU, menuCommands } from '../src/lib/appMenu.ts';
import { HOTKEYS, MENU_COMMANDS, PANE_COMMANDS, hotkeyLabel, isMacPlatform, isStopKey, matchHotkey, readHotkeyPrefs } from '../src/lib/hotkeys.ts';
import type { KeyLike } from '../src/lib/hotkeys.ts';
import { defaultAgent, profileSessionParams, resolveMode } from '../src/lib/newSession.ts';
import { groupWorkspaces, readCollapsed } from '../src/lib/sidebarTree.ts';

const on = readHotkeyPrefs(null);
const key = (k: string, mods: Partial<KeyLike> = {}): KeyLike => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

test('hotkeys: ⌘ on macOS, Ctrl elsewhere, exactly that modifier', () => {
  assert.equal(matchHotkey(key('n', { metaKey: true }), { mac: true, prefs: on }), 'newWorkspace');
  assert.equal(matchHotkey(key('t', { metaKey: true }), { mac: true, prefs: on }), 'newSession');
  assert.equal(matchHotkey(key('w', { metaKey: true }), { mac: true, prefs: on }), 'closeSession');
  assert.equal(matchHotkey(key('w', { ctrlKey: true }), { mac: false, prefs: on }), 'closeSession');
  assert.equal(matchHotkey(key('g', { metaKey: true }), { mac: true, prefs: on }), 'groupByState');
  assert.equal(matchHotkey(key('G', { metaKey: true, shiftKey: true }), { mac: true, prefs: on }), null, '⇧⌘G is the browser’s find previous');
  assert.equal(matchHotkey(key('W', { metaKey: true, shiftKey: true }), { mac: true, prefs: on }), null, '⇧⌘W closes the window');
  assert.equal(matchHotkey(key('n', { ctrlKey: true }), { mac: true, prefs: on }), null, 'Ctrl+N on a Mac is the shell’s');
  assert.equal(matchHotkey(key('N', { metaKey: true, shiftKey: true }), { mac: true, prefs: on }), null, '⌘⇧N is New Prompt');
  assert.equal(matchHotkey(key('n', { ctrlKey: true }), { mac: false, prefs: on }), 'newWorkspace');
  assert.equal(matchHotkey(key('t', { ctrlKey: true, altKey: true }), { mac: false, prefs: on }), null);
  assert.equal(matchHotkey(key('t', { metaKey: true }), { mac: false, prefs: on }), null);
  assert.equal(matchHotkey(key('t', { metaKey: true, repeat: true }), { mac: true, prefs: on }), null, 'held keys don’t repeat');
  // Physical key, for non-Latin layouts.
  assert.equal(matchHotkey(key('е', { code: 'KeyT', ctrlKey: true }), { mac: false, prefs: on }), 'newSession');
});

test('hotkeys: ⌘J opens the hive, ⇧⌘T reopens the last closed session; ⇧ is part of the match', () => {
  assert.equal(matchHotkey(key('j', { metaKey: true }), { mac: true, prefs: on }), 'openHive');
  assert.equal(matchHotkey(key('j', { ctrlKey: true }), { mac: false, prefs: on }), 'openHive');
  assert.equal(matchHotkey(key('j', { ctrlKey: true }), { mac: false, prefs: on, inTerminal: true }), null, 'Ctrl+J is a newline in the shell');
  assert.equal(matchHotkey(key('T', { metaKey: true, shiftKey: true }), { mac: true, prefs: on }), 'reopenSession');
  assert.equal(matchHotkey(key('T', { ctrlKey: true, shiftKey: true }), { mac: false, prefs: on }), 'reopenSession');
  assert.equal(matchHotkey(key('t', { metaKey: true }), { mac: true, prefs: on }), 'newSession', '⌘T is still a new session');
  assert.equal(matchHotkey(key('J', { metaKey: true, shiftKey: true }), { mac: true, prefs: on }), null);
  const reopen = HOTKEYS.find((h) => h.id === 'reopenSession')!;
  assert.equal(hotkeyLabel(reopen, true), '⇧⌘T');
  assert.equal(hotkeyLabel(reopen, false), 'Ctrl+Shift+T');
  assert.equal(MENU_COMMANDS['open-hive'], 'openHive');
  assert.equal(MENU_COMMANDS['reopen-session'], 'reopenSession');
});

test('hotkeys: ⌘E renames the open session; Ctrl+E in a terminal stays with the shell', () => {
  assert.equal(matchHotkey(key('e', { metaKey: true }), { mac: true, prefs: on }), 'renameSession');
  assert.equal(matchHotkey(key('e', { ctrlKey: true }), { mac: false, prefs: on }), 'renameSession');
  assert.equal(matchHotkey(key('e', { ctrlKey: true }), { mac: false, prefs: on, inTerminal: true }), null, 'Ctrl+E is end of line in the shell');
  assert.equal(matchHotkey(key('E', { metaKey: true, shiftKey: true }), { mac: true, prefs: on }), null);
  const rename = HOTKEYS.find((h) => h.id === 'renameSession')!;
  assert.equal(hotkeyLabel(rename, true), '⌘E');
  assert.equal(hotkeyLabel(rename, false), 'Ctrl+E');
  assert.equal(MENU_COMMANDS['rename-session'], 'renameSession');
});

test('hotkeys: switched off per device; Ctrl+letter in a terminal stays with the shell (not ⌘)', () => {
  const prefs = readHotkeyPrefs({ newSession: false, junk: 1 });
  assert.deepEqual(prefs, {
    newWorkspace: true,
    newSession: false,
    openHive: true,
    closeSession: true,
    reopenSession: true,
    renameSession: true,
    groupByState: true,
    findInSession: true,
    quickSwitch: true,
    closePane: true,
    focusPane: true,
  });
  assert.equal(matchHotkey(key('t', { metaKey: true }), { mac: true, prefs }), null);
  assert.equal(matchHotkey(key('t', { ctrlKey: true }), { mac: false, prefs: on, inTerminal: true }), null);
  assert.equal(matchHotkey(key('w', { ctrlKey: true }), { mac: false, prefs: on, inTerminal: true }), null, 'Ctrl+W deletes a word in the shell');
  assert.equal(matchHotkey(key('t', { metaKey: true }), { mac: true, prefs: on, inTerminal: true }), 'newSession');
  assert.deepEqual(readHotkeyPrefs('nope'), on);
});

test('hotkeys: pane keys take ⌥ as well; arrows move between panes', () => {
  assert.equal(matchHotkey(key('∑', { code: 'KeyW', metaKey: true, altKey: true }), { mac: true, prefs: on }), 'closePane', '⌥ changes the character on a Mac');
  assert.equal(matchHotkey(key('w', { ctrlKey: true, altKey: true }), { mac: false, prefs: on }), 'closePane');
  assert.equal(matchHotkey(key('w', { metaKey: true }), { mac: true, prefs: on }), 'closeSession', '⌘W still ends the session');
  assert.equal(matchHotkey(key('ArrowLeft', { metaKey: true, altKey: true }), { mac: true, prefs: on }), 'focusPane');
  assert.equal(matchHotkey(key('ArrowLeft', { metaKey: true }), { mac: true, prefs: on }), null, '⌘← moves the caret');
  assert.equal(matchHotkey(key('ArrowUp', { ctrlKey: true, altKey: true }), { mac: false, prefs: on, inTerminal: true }), null);
  assert.equal(matchHotkey(key('n', { metaKey: true, altKey: true }), { mac: true, prefs: on }), null);
  const pane = HOTKEYS.find((h) => h.id === 'closePane')!;
  assert.equal(hotkeyLabel(pane, true), '⌥⌘W');
  assert.equal(hotkeyLabel(pane, false), 'Ctrl+Alt+W');
  assert.equal(hotkeyLabel(HOTKEYS.find((h) => h.id === 'focusPane')!, true), '⌥⌘←→↑↓');
});

test('hotkeys: labels and platforms', () => {
  const n = HOTKEYS.find((h) => h.id === 'newWorkspace')!;
  assert.equal(hotkeyLabel(n, true), '⌘N');
  assert.equal(hotkeyLabel(n, false), 'Ctrl+N');
  for (const p of ['darwin', 'MacIntel', 'macOS', 'iPad']) assert.ok(isMacPlatform(p), p);
  for (const p of ['win32', 'Win32', 'linux', 'Linux x86_64', undefined]) assert.equal(isMacPlatform(p), false, String(p));
});

function agent(over: Partial<AgentListing>): AgentListing {
  return {
    agent: 'claude',
    installed: true,
    auth: 'ok',
    capabilities: { modes: ['structured', 'terminal'], permissionModes: ['default', 'plan'], effort: ['low', 'high'] },
    ...over,
  } as AgentListing;
}

test('default session: the form’s agent, the profile’s fields where the agent takes them', () => {
  const codex = agent({ agent: 'codex', auth: 'missing' as AgentListing['auth'] });
  const claude = agent({});
  const broken = agent({ agent: 'opencode', support: 'unsupported' as AgentListing['support'] });
  assert.equal(defaultAgent([codex, broken, claude])?.agent, 'claude', 'signed in and supported first');
  assert.equal(defaultAgent([codex])?.agent, 'codex', 'else the first installed');
  assert.equal(defaultAgent([agent({ installed: false })]), undefined);

  assert.deepEqual(profileSessionParams('w1', claude, { id: 'p', agent: 'claude', name: 'Plan', model: ' opus ', permissionMode: 'plan', effort: 'high' }), {
    workspaceId: 'w1',
    agent: 'claude',
    mode: 'structured',
    model: 'opus',
    permissionMode: 'plan',
    effort: 'high',
  });
  assert.deepEqual(profileSessionParams('w1', claude, { id: 'p', agent: 'claude', name: 'X', permissionMode: 'yolo', effort: 'max' }), { workspaceId: 'w1', agent: 'claude', mode: 'structured' });
  assert.deepEqual(profileSessionParams('w1', claude, { id: 'p', agent: 'claude', name: 'T', mode: 'terminal', model: 'opus' }), { workspaceId: 'w1', agent: 'claude', mode: 'terminal', cols: 100, rows: 30 });
  assert.equal(resolveMode('terminal', ['structured']), 'structured');
  assert.equal(resolveMode('', ['terminal']), 'terminal');
});

test('sidebar tree: worktrees under their repo; folded workspaces', () => {
  const ws = (id: string) => ({ id, machineId: 'm', name: id, path: `/${id}`, kind: 'git', createdAt: '' }) as never;
  const groups = groupWorkspaces([
    { workspace: ws('a'), depth: 0 },
    { workspace: ws('a-wt'), depth: 1 },
    { workspace: ws('b'), depth: 0 },
  ]);
  assert.deepEqual(
    groups.map((g) => [(g.workspace as { id: string }).id, g.worktrees.map((w) => w.id)]),
    [
      ['a', ['a-wt']],
      ['b', []],
    ],
  );
  assert.deepEqual(readCollapsed({ a: true, b: false, c: 'x' }), { a: true });
});

test('hotkeys: a bare Esc stops the turn; with modifiers, held, mid-IME or already handled it does not', () => {
  assert.equal(isStopKey(key('Escape')), true);
  assert.equal(isStopKey(key('Escape', { shiftKey: true })), false);
  assert.equal(isStopKey(key('Escape', { metaKey: true })), false);
  assert.equal(isStopKey(key('Escape', { repeat: true })), false);
  assert.equal(isStopKey({ ...key('Escape'), isComposing: true }), false);
  assert.equal(isStopKey({ ...key('Escape'), defaultPrevented: true }), false, 'a menu or find bar closed on it');
  assert.equal(isStopKey(key('Enter')), false);
});

test('desktop menu: every command the UI’s menu sends has a handler; routes are hash routes', () => {
  for (const c of menuCommands(APP_MENU)) assert.ok(c in MENU_COMMANDS || c in PANE_COMMANDS, `no handler for ${c}`);
  for (const entries of Object.values(APP_MENU)) {
    for (const e of entries ?? []) {
      if ('type' in e) continue;
      assert.ok((e.command === undefined) !== (e.route === undefined), `${e.label}: exactly one of command and route`);
      if (e.route !== undefined) assert.match(e.route, /^#\//);
    }
  }
});
