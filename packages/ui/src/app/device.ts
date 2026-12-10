// The device's input (touch, hardware keyboard) as a store; see lib/device.ts. Width stays `useIsWide`.
import { useSyncExternalStore } from 'react';
import { deviceInput, isHardwareKey } from '../lib/device.ts';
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
  // Remembered per device: a tablet that once had its keyboard attached keeps hotkeys on offer.
  if (!seen) {
    const onKey = (e: KeyboardEvent): void => {
      if (!isHardwareKey(e)) return;
      seen = true;
      saveString(SEEN_KEY, '1');
      window.removeEventListener('keydown', onKey, { capture: true });
      update();
    };
    window.addEventListener('keydown', onKey, { capture: true });
  }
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
