import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReloadBudget } from '../src/main/recover.ts';

test('a dead renderer is reloaded a few times a minute, then left alone until the window settles', () => {
  const b = new ReloadBudget({ max: 3, windowMs: 60_000 });
  assert.deepEqual([0, 1_000, 2_000, 3_000].map((t) => b.take(t)), [true, true, true, false], 'the fourth in a minute is refused');
  assert.equal(b.take(59_999), false, 'still within a minute of the first');
  assert.equal(b.take(60_000), true, 'the first has aged out');
});

test('one crash now and then is always reloaded', () => {
  const b = new ReloadBudget();
  for (let i = 0; i < 10; i++) assert.equal(b.take(i * 3_600_000), true);
});
