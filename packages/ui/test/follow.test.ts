import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FOLLOW_THRESHOLD, followAfterScroll } from '../src/lib/follow.ts';

const view = { scrollHeight: 5000, clientHeight: 800 };
const bottom = view.scrollHeight - view.clientHeight;

test('a small scroll up near the bottom stops following', () => {
  assert.equal(followAfterScroll({ ...view, prevTop: bottom, top: bottom - 3, following: true }), false);
  assert.equal(followAfterScroll({ ...view, prevTop: bottom, top: bottom - 40, following: true }), false);
});

test('a clamp at the very bottom keeps following', () => {
  // The scroller grew (composer shrank), so the browser pulled scrollTop up while staying at the bottom.
  assert.equal(followAfterScroll({ ...view, prevTop: bottom + 60, top: bottom, following: true }), true);
  assert.equal(followAfterScroll({ ...view, prevTop: bottom + 60, top: bottom, following: false }), false);
});

test('scrolling down near the bottom resumes following', () => {
  assert.equal(followAfterScroll({ ...view, prevTop: bottom - 300, top: bottom - FOLLOW_THRESHOLD + 1, following: false }), true);
  assert.equal(followAfterScroll({ ...view, prevTop: bottom - 300, top: bottom - 200, following: false }), false);
});

test('a programmatic scroll to the bottom keeps following', () => {
  assert.equal(followAfterScroll({ ...view, prevTop: bottom - 120, top: bottom, following: true }), true);
});
