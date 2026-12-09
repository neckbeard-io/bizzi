import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_COLUMNS,
  MAX_STACK,
  MIN_SHARE,
  closeOtherPanes,
  closePane,
  equalize,
  focusPane,
  focusedPane,
  neighbour,
  openPane,
  pageKey,
  paneCount,
  readPanesState,
  replaceSession,
  resizeColumns,
  shiftBorder,
  showPage,
  shownSessions,
  singlePane,
} from '../src/lib/panes.ts';
import type { PanesState } from '../src/lib/panes.ts';

const A = '#/s/a';
const B = '#/s/b';
const C = '#/s/c';
const W = '#/w/ws1';

function hrefs(s: PanesState): string[][] {
  return s.columns.map((c) => c.panes.map((p) => p.href));
}

function close(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-9;
}

test('panes: a page is open once; a session is one page whatever side tab it shows', () => {
  assert.equal(pageKey('#/s/a/plan'), pageKey('#/s/a'));
  assert.notEqual(pageKey('#/s/a'), pageKey('#/s/b'));
  let s = singlePane(A, 'p1');
  s = openPane(s, B, 'right', 'p2');
  assert.deepEqual(hrefs(s), [[A], [B]]);
  assert.equal(s.focused, 'p2');
  // Opening A again (in a new pane or in place) focuses its pane, with the side tab asked for.
  const again = openPane(s, '#/s/a/plan', 'right', 'p3');
  assert.deepEqual(hrefs(again), [['#/s/a/plan'], [B]]);
  assert.equal(again.focused, 'p1');
  const shown = showPage(s, A);
  assert.equal(shown.focused, 'p1');
  assert.deepEqual(hrefs(shown), [[A], [B]]);
  // A new page shows in the focused pane.
  assert.deepEqual(hrefs(showPage(s, C)), [[A], [C]]);
});

test('panes: open right adds a column after the focused one, down stacks below it; shares stay even', () => {
  let s = singlePane(A, 'p1');
  s = openPane(s, B, 'right', 'p2');
  s = focusPane(s, 'p1');
  s = openPane(s, C, 'right', 'p3');
  assert.deepEqual(hrefs(s), [[A], [C], [B]]);
  for (const c of s.columns) assert.ok(close(c.size, 1 / 3));
  s = openPane(s, W, 'down', 'p4');
  assert.deepEqual(hrefs(s), [[A], [C, W], [B]]);
  assert.deepEqual(
    s.columns[1]!.panes.map((p) => p.size),
    [0.5, 0.5],
  );
  assert.equal(focusedPane(s)?.href, W);
});

test('panes: past the limits a page goes the other way, then in place', () => {
  let s = singlePane('#/s/0', 'p0');
  for (let i = 1; i < MAX_COLUMNS; i++) s = openPane(s, `#/s/${i}`, 'right', `p${i}`);
  assert.equal(s.columns.length, MAX_COLUMNS);
  s = openPane(s, '#/s/x', 'right', 'px');
  assert.equal(s.columns.length, MAX_COLUMNS);
  assert.equal(s.columns.at(-1)!.panes.length, 2, 'no room right: below');
  while (s.columns.at(-1)!.panes.length < MAX_STACK) s = openPane(s, `#/s/y${paneCount(s)}`, 'down');
  const before = paneCount(s);
  s = openPane(s, '#/s/z', 'down', 'pz');
  assert.equal(paneCount(s), before, 'no room anywhere: in place');
  assert.equal(focusedPane(s)?.href, '#/s/z');
});

test('panes: closing keeps the others, hands focus on, and never closes the last pane', () => {
  let s = singlePane(A, 'p1');
  assert.equal(closePane(s, 'p1'), s);
  s = openPane(s, B, 'right', 'p2');
  s = openPane(s, C, 'down', 'p3');
  // Closing the focused bottom pane focuses the one above.
  let t = closePane(s, 'p3');
  assert.deepEqual(hrefs(t), [[A], [B]]);
  assert.equal(t.focused, 'p2');
  assert.equal(t.columns[1]!.panes[0]!.size, 1);
  // Closing a whole column focuses the column to its left; the widths fill the room.
  t = closePane(t, 'p2');
  assert.deepEqual(hrefs(t), [[A]]);
  assert.equal(t.focused, 'p1');
  assert.equal(t.columns[0]!.size, 1);
  // Closing an unfocused pane leaves focus alone.
  t = closePane(s, 'p1');
  assert.equal(t.focused, 'p3');
  assert.deepEqual(hrefs(t), [[B, C]]);
  // Close others.
  t = closeOtherPanes(s, 'p2');
  assert.deepEqual(hrefs(t), [[B]]);
  assert.equal(t.focused, 'p2');
});

test('panes: neighbours by direction', () => {
  let s = singlePane(A, 'p1');
  s = openPane(s, B, 'right', 'p2');
  s = openPane(s, C, 'down', 'p3');
  assert.equal(neighbour(s, 'p1', 'right'), 'p2');
  assert.equal(neighbour(s, 'p3', 'left'), 'p1');
  assert.equal(neighbour(s, 'p3', 'up'), 'p2');
  assert.equal(neighbour(s, 'p2', 'down'), 'p3');
  assert.equal(neighbour(s, 'p1', 'left'), null);
  assert.equal(neighbour(s, 'p1', 'up'), null);
});

test('panes: resizing keeps every share at the minimum or more; equalize evens them out', () => {
  const moved = shiftBorder([0.5, 0.5], 0, 0.1)!;
  assert.ok(close(moved[0]!, 0.6) && close(moved[1]!, 0.4));
  const clamped = shiftBorder([0.5, 0.5], 0, 0.9)!;
  assert.ok(close(clamped[0]!, 1 - MIN_SHARE) && close(clamped[1]!, MIN_SHARE));
  assert.equal(shiftBorder([0.5, 0.5], 1, 0.1), null);
  let s = openPane(singlePane(A, 'p1'), B, 'right', 'p2');
  s = resizeColumns(s, 0, 0.2);
  assert.ok(close(s.columns[0]!.size, 0.7));
  s = equalize(s);
  assert.equal(s.columns[0]!.size, 0.5);
});

test('panes: an ended or deleted session gives way in every pane showing it', () => {
  let s = openPane(singlePane('#/s/a/changes', 'p1'), B, 'right', 'p2');
  s = replaceSession(s, 'a', W);
  assert.deepEqual(hrefs(s), [[W], [B]]);
  assert.deepEqual([...shownSessions(s)], ['b']);
  // The page it gives way to is open already: the session's pane closes, focus goes there.
  s = replaceSession(s, 'b', W);
  assert.deepEqual(hrefs(s), [[W]]);
  assert.equal(s.focused, 'p1');
});

test('panes: saved state is checked', () => {
  let s = openPane(singlePane(A, 'p1'), B, 'right', 'p2');
  s = openPane(s, C, 'down', 'p3');
  assert.deepEqual(readPanesState(JSON.parse(JSON.stringify(s))), s);
  assert.equal(readPanesState(null), null);
  assert.equal(readPanesState({ columns: [] }), null);
  const messy = readPanesState({
    focused: 'gone',
    columns: [
      { id: 'c1', size: 3, panes: [{ id: 'x', href: A, size: 1 }, { id: 'y', href: '#/s/a/plan' }, { id: 'z', href: 'nope' }] },
      { id: 'c2', size: 1, panes: [] },
      { id: 'c3', size: 1, panes: [{ id: 'q', href: B, size: -1 }] },
      'junk',
    ],
  });
  assert.ok(messy);
  assert.deepEqual(hrefs(messy), [[A], [B]], 'repeated pages, bad links and empty columns dropped');
  assert.equal(messy.focused, 'x');
  assert.equal(messy.columns[0]!.size, 0.75);
  assert.equal(messy.columns[1]!.panes[0]!.size, 1);
});
