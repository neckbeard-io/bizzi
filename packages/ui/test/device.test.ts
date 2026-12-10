import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceInput, isHardwareKey, softKeyboardShown } from '../src/lib/device.ts';
import type { KeyEventLike } from '../src/lib/device.ts';

const key = (k: string, mods: Partial<KeyEventLike> = {}): KeyEventLike => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, ...mods });

test('device: chords, Tab, Esc and arrows come from a hardware keyboard', () => {
  assert.equal(isHardwareKey(key('k', { metaKey: true })), true);
  assert.equal(isHardwareKey(key('n', { ctrlKey: true })), true);
  assert.equal(isHardwareKey(key('Tab')), true);
  assert.equal(isHardwareKey(key('Escape')), true);
  assert.equal(isHardwareKey(key('ArrowDown')), true);
});

test('device: typing, Enter and Backspace could be an on-screen keyboard', () => {
  assert.equal(isHardwareKey(key('a')), false);
  assert.equal(isHardwareKey(key('Enter')), false);
  assert.equal(isHardwareKey(key('Backspace')), false);
  assert.equal(isHardwareKey(key('Unidentified', { keyCode: 229 })), false);
  assert.equal(isHardwareKey(key('Tab', { isComposing: true })), false);
  // A modifier alone isn't a chord.
  assert.equal(isHardwareKey(key('Control', { ctrlKey: true })), false);
});

test('device: touch and keyboard are independent of each other', () => {
  // Phone or tablet, touch only.
  assert.deepEqual(deviceInput({ coarse: true, anyFine: false }, false), { touch: true, keyboard: false });
  // Tablet with a trackpad keyboard, or a phone that has had a Bluetooth keyboard.
  assert.deepEqual(deviceInput({ coarse: true, anyFine: true }, false), { touch: true, keyboard: true });
  assert.deepEqual(deviceInput({ coarse: true, anyFine: false }, true), { touch: true, keyboard: true });
  // Desktop.
  assert.deepEqual(deviceInput({ coarse: false, anyFine: true }, false), { touch: false, keyboard: true });
});

test('device: the on-screen keyboard is a big drop in visible height, not a banner', () => {
  // Phone portrait: 844 px, keyboard takes ~330.
  assert.equal(softKeyboardShown(844, 510), true);
  // Tablet landscape: 768 px, keyboard takes ~300.
  assert.equal(softKeyboardShown(768, 460), true);
  // A banner or toolbar appearing.
  assert.equal(softKeyboardShown(844, 780), false);
  assert.equal(softKeyboardShown(0, 0), false);
});
