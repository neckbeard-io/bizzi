import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FOLLOW_THRESHOLD, followAfterScroll } from '../src/lib/follow.ts';

const view = { scrollHeight: 5000, clientHeight: 800 };
const bottom = view.scrollHeight - view.clientHeight;

test('a small scroll up by the reader near the bottom stops following', () => {
  assert.equal(followAfterScroll({ ...view, prevTop: bottom, top: bottom - 3, following: true, user: true }), false);
  assert.equal(followAfterScroll({ ...view, prevTop: bottom, top: bottom - 40, following: true, user: true }), false);
});

test('a move up the reader did not make keeps following', () => {
  // Rows above the view measured smaller than estimated while a long history loads: scrollTop moves up
  // before the scroller shrinks to match.
  assert.equal(followAfterScroll({ ...view, prevTop: bottom, top: bottom - 40, following: true, user: false }), true);
  assert.equal(followAfterScroll({ ...view, prevTop: bottom, top: bottom - 2000, following: true, user: false }), true);
  assert.equal(followAfterScroll({ ...view, prevTop: bottom - 300, top: bottom - 400, following: false, user: false }), false);
});

test('a clamp at the very bottom keeps following', () => {
  // The scroller grew (composer shrank), so the browser pulled scrollTop up while staying at the bottom.
  for (const user of [true, false]) {
    assert.equal(followAfterScroll({ ...view, prevTop: bottom + 60, top: bottom, following: true, user }), true);
    assert.equal(followAfterScroll({ ...view, prevTop: bottom + 60, top: bottom, following: false, user }), false);
  }
});

test('scrolling down near the bottom resumes following', () => {
  assert.equal(followAfterScroll({ ...view, prevTop: bottom - 300, top: bottom - FOLLOW_THRESHOLD + 1, following: false, user: true }), true);
  assert.equal(followAfterScroll({ ...view, prevTop: bottom - 300, top: bottom - 200, following: false, user: true }), false);
});

test('a move down that is not at the bottom yet keeps following', () => {
  // A row above the view grew and shifted scrollTop down before the scroller grew to match.
  assert.equal(followAfterScroll({ ...view, prevTop: bottom - 400, top: bottom - 300, following: true, user: false }), true);
});

test('a programmatic scroll to the bottom keeps following', () => {
  assert.equal(followAfterScroll({ ...view, prevTop: bottom - 120, top: bottom, following: true, user: false }), true);
});
