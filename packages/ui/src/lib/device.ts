// What the device can do, apart from how wide its screen is. Width picks the layout (phone column vs.
// sidebar and panes, `useIsWide`); these pick the input: a tablet is wide but touch, a phone with a
// Bluetooth keyboard is narrow but has one. Pure logic; app/device.ts wires it to the browser.

export type DeviceInput = {
  /** The primary pointer is a finger (`pointer: coarse`): no hover, bigger targets, long-press menus. */
  touch: boolean;
  /**
   * A hardware keyboard is (likely) there: a mouse or trackpad is attached (`any-pointer: fine`), or a key
   * only a real keyboard sends has been pressed on this device. Gates hotkeys, key hints, Enter-to-send and
   * focusing a composer on open (which on touch-only devices pops up the on-screen keyboard).
   */
  keyboard: boolean;
};

export type KeyEventLike = {
  key: string;
  keyCode?: number;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
};

// Keys on-screen keyboards don't have (Enter and Backspace they do).
const HARDWARE_ONLY = new Set(['Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12']);

/**
 * Whether a keydown can only have come from a hardware keyboard. On-screen keyboards mostly send
 * `Unidentified` / keyCode 229 while composing, and never ⌘/Ctrl/Alt chords or Tab, Esc and arrows.
 */
export function isHardwareKey(e: KeyEventLike): boolean {
  if (e.isComposing || e.keyCode === 229 || e.key === 'Unidentified' || e.key === 'Process') return false;
  if ((e.metaKey || e.ctrlKey || e.altKey) && e.key.length === 1) return true;
  return HARDWARE_ONLY.has(e.key);
}

export function deviceInput(media: { coarse: boolean; anyFine: boolean }, hardwareKeySeen: boolean): DeviceInput {
  return { touch: media.coarse, keyboard: media.anyFine || hardwareKeySeen };
}

/**
 * Whether the visible height dropped the way it does when an on-screen keyboard opens: by at least a
 * quarter, and by more than a toolbar or banner could (120 px).
 */
export function softKeyboardShown(baseline: number, current: number): boolean {
  return baseline > 0 && current < baseline * 0.75 && baseline - current > 120;
}
