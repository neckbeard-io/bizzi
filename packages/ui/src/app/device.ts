// The device's input (touch, hardware keyboard) as a store; see lib/device.ts. Width stays `useIsWide`.
import { useSyncExternalStore } from 'react';
import { deviceInput, isHardwareKey, softKeyboardShown } from '../lib/device.ts';
import type { DeviceInput } from '../lib/device.ts';
import { loadString, saveString } from '../lib/storage.ts';

const SEEN_KEY = 'bizzi.device.hardwareKeyboard';

const hasWindow = typeof window !== 'undefined' && typeof window.matchMedia === 'function';
const coarseQuery = hasWindow ? window.matchMedia('(pointer: coarse)') : null;
const anyFineQuery = hasWindow ? window.matchMedia('(any-pointer: fine)') : null;

let seen = loadString(SEEN_KEY) === '1';
let state: DeviceInput = compute();
const listeners = new Set<() => void>();

function compute(): DeviceInput {
  // Without matchMedia (tests, odd hosts) assume a desktop: mouse and keyboard.
  return deviceInput({ coarse: coarseQuery?.matches ?? false, anyFine: anyFineQuery?.matches ?? true }, seen);
}

function update(): void {
  const next = compute();
  if (next.touch === state.touch && next.keyboard === state.keyboard) return;
  state = next;
  for (const l of listeners) l();
}

if (hasWindow) {
  coarseQuery?.addEventListener('change', update);
  anyFineQuery?.addEventListener('change', update);
  // Remembered per device: a phone or tablet that has a keyboard attached keeps hotkeys on offer...
  window.addEventListener(
    'keydown',
    (e) => {
      if (seen || !isHardwareKey(e)) return;
      seen = true;
      saveString(SEEN_KEY, '1');
      update();
    },
    { capture: true },
  );
  // ...until the on-screen keyboard opens, which it only does with no hardware keyboard attached: then Enter
  // goes back to adding a line, and the next hardware key brings hotkeys back.
  let baseline = viewportHeight();
  let width = window.innerWidth;
  const onResize = (): void => {
    const h = viewportHeight();
    // Rotation or a resized window: a new baseline, not a keyboard.
    if (window.innerWidth !== width) {
      width = window.innerWidth;
      baseline = h;
      return;
    }
    if (!editing()) {
      baseline = Math.max(baseline, h);
      return;
    }
    if (seen && state.touch && softKeyboardShown(baseline, h)) {
      seen = false;
      saveString(SEEN_KEY, '0');
      update();
    }
  };
  window.addEventListener('resize', onResize);
  window.visualViewport?.addEventListener('resize', onResize);
}

/** The visible height: the visual viewport where there is one (it shrinks for the on-screen keyboard), else the window's. */
function viewportHeight(): number {
  return Math.min(window.innerHeight, window.visualViewport?.height ?? window.innerHeight);
}

function editing(): boolean {
  const el = document.activeElement;
  return el instanceof HTMLElement && (el.matches('input, textarea, [contenteditable]:not([contenteditable="false"])') || el.closest('.xterm') !== null);
}

export const deviceStore = {
  get: (): DeviceInput => state,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export function useDevice(): DeviceInput {
  return useSyncExternalStore(deviceStore.subscribe, deviceStore.get, deviceStore.get);
}

/** A hardware keyboard is likely there (hotkeys, key hints, Enter sends). */
export function useHasKeyboard(): boolean {
  return useDevice().keyboard;
}
