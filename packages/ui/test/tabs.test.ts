import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_TABS, closeOtherTabs, closeTab, closeTabsToRight, cycleTab, moveTab, openTab, readTabsState, tabHref, tabKey } from '../src/lib/tabs.ts';
import type { TabsState } from '../src/lib/tabs.ts';

const st = (tabs: string[], active: number): TabsState => ({ tabs, active });

test('tabs: one tab per page, whichever side tab or section it shows', () => {
  assert.equal(tabKey('#/s/a'), tabKey('#/s/a/plan'));
  assert.notEqual(tabKey('#/s/a'), tabKey('#/s/b'));
  assert.equal(tabKey('#/settings'), tabKey('#/settings/hotkeys'));
  assert.notEqual(tabKey('#/w/a'), tabKey('#/machine/a'));
  assert.equal(tabHref('#/s/a?x=1'), '#/s/a');
  assert.equal(tabHref('#/w/a%20b'), '#/w/a%20b');
  assert.equal(tabHref(''), null);
  assert.equal(tabHref('#/'), null);
});

test('tabs: opening a page adds a tab after the open one, or focuses the tab it has', () => {
  let s = openTab(NO_TABS, '#/s/a');
  assert.deepEqual(s, st(['#/s/a'], 0));
  s = openTab(s, '#/s/b');
  assert.deepEqual(s, st(['#/s/a', '#/s/b'], 1));
  s = openTab({ ...s, active: 0 }, '#/inbox');
  assert.deepEqual(s, st(['#/s/a', '#/inbox', '#/s/b'], 1), 'right after the open tab');
  s = openTab(s, '#/s/b/plan');
  assert.deepEqual(s, st(['#/s/a', '#/inbox', '#/s/b/plan'], 2), 'focused and brought up to date');
});

test('tabs: replacing puts the page in the open tab; onto a page another tab has, that tab', () => {
  const s = st(['#/s/a', '#/w/x', '#/inbox'], 0);
  assert.deepEqual(openTab(s, '#/knowledge', { replace: true }), st(['#/knowledge', '#/w/x', '#/inbox'], 0));
  assert.deepEqual(openTab(s, '#/s/a/files', { replace: true }), st(['#/s/a/files', '#/w/x', '#/inbox'], 0));
  assert.deepEqual(openTab(s, '#/w/x', { replace: true }), st(['#/w/x', '#/inbox'], 0), 'a deleted session gives way to its open workspace');
  assert.deepEqual(openTab(st(['#/w/x', '#/inbox', '#/s/a'], 2), '#/w/x', { replace: true }), st(['#/w/x', '#/inbox'], 0));
});

test('tabs: closing focuses the right neighbour, else the left; the others keep their place', () => {
  const s = st(['a', 'b', 'c'].map((x) => `#/s/${x}`), 1);
  assert.deepEqual(closeTab(s, 1), st(['#/s/a', '#/s/c'], 1));
  assert.deepEqual(closeTab({ ...s, active: 2 }, 2), st(['#/s/a', '#/s/b'], 1));
  assert.deepEqual(closeTab(s, 0), st(['#/s/b', '#/s/c'], 0), 'the open tab stays open');
  assert.deepEqual(closeTab(s, 2), st(['#/s/a', '#/s/b'], 1));
  assert.deepEqual(closeTab(st(['#/s/a'], 0), 0), NO_TABS);
  assert.equal(closeTab(s, 7), s);
  assert.deepEqual(closeOtherTabs(s, 2), st(['#/s/c'], 0));
  assert.deepEqual(closeTabsToRight(s, 0), st(['#/s/a'], 0));
  assert.deepEqual(closeTabsToRight(s, 1), st(['#/s/a', '#/s/b'], 1));
});

test('tabs: dragging keeps the open tab; cycling wraps around', () => {
  const s = st(['#/s/a', '#/s/b', '#/s/c'], 0);
  assert.deepEqual(moveTab(s, 0, 2), st(['#/s/b', '#/s/c', '#/s/a'], 2));
  assert.deepEqual(moveTab(s, 2, 1), st(['#/s/a', '#/s/c', '#/s/b'], 0));
  assert.equal(moveTab(s, 1, 1), s);
  assert.equal(cycleTab(s, -1).active, 2);
  assert.equal(cycleTab({ ...s, active: 2 }, 1).active, 0);
  assert.equal(cycleTab(st(['#/s/a'], 0), 1).active, 0);
});

test('tabs: saved tabs are checked', () => {
  assert.deepEqual(readTabsState({ tabs: ['#/s/a', '#/s/a/plan', '#/login/z', 7, '#/w/x'], active: 4 }), st(['#/s/a', '#/w/x'], 1), 'duplicates and pages not worth keeping dropped, the open one followed');
  assert.deepEqual(readTabsState({ tabs: ['#/s/a', '#/w/x'], active: 9 }), st(['#/s/a', '#/w/x'], 1));
  assert.deepEqual(readTabsState({ tabs: ['#/s/a', '#/w/x'], active: 0 }), st(['#/s/a', '#/w/x'], 0));
  assert.deepEqual(readTabsState({ tabs: [] }), NO_TABS);
  assert.deepEqual(readTabsState('nope'), NO_TABS);
  assert.deepEqual(readTabsState(null), NO_TABS);
});
