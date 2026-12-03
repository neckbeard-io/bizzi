// IPC between renderer (preload) and main: a one-shot synchronous read of the bootstrap data the
// preload exposes as `window.bizzi`, the core's connection whenever it changes, the theme's chrome
// colors after each theme change, and menu navigation. The renderer talks to the core directly over ws.

import type { TitleBar } from './chrome.ts';

export const IPC_BOOTSTRAP = 'bizzi:bootstrap';
/**
 * Main → renderer: the core's connection changed (it came up, or was replaced and listens on a new
 * port). The preload keeps it for `window.bizzi.getConnection()` and tells `onConnection` listeners, so
 * the page moves onto the new core in place instead of reloading.
 */
export const IPC_CONNECTION = 'bizzi:connection';
/** Renderer → main, fire and forget: `ChromeColors` (validated in main with `parseChrome`). */
export const IPC_CHROME = 'bizzi:chrome';
/** Main → renderer: a UI hash route (`#/inbox`) picked from the application menu; the preload sets it. */
export const IPC_NAVIGATE = 'bizzi:navigate';
/**
 * Main → renderer: a menu command the UI runs where it is (`MENU_COMMANDS`); the preload re-dispatches it
 * as a `bizzi:command` window event. Same actions as the UI's hotkeys (Settings › Hotkeys).
 */
export const IPC_COMMAND = 'bizzi:command';
/**
 * Main → renderer: the window entered (`true`) or left (`false`) full screen. The preload keeps it for
 * `window.bizzi.isFullScreen()` and re-dispatches a `bizzi:fullscreen` window event, so the UI can drop
 * the room it keeps for the (then hidden) traffic lights.
 */
export const IPC_FULLSCREEN = 'bizzi:fullscreen';
/**
 * Renderer → main, invoke: allow a hub URL in the window's CSP (shared/hubs.ts). Returns 'allowed' when it
 * already was, 'reload' when it was just added (the page must reload for the new CSP), null when invalid.
 */
export const IPC_HUB_ALLOW = 'bizzi:hub-allow';
/** Renderer → main, invoke: drop a hub URL from the window's CSP (after "Forget this hub"). */
export const IPC_HUB_FORGET = 'bizzi:hub-forget';
export type HubAllowResult = 'allowed' | 'reload' | null;

export const MENU_COMMANDS = ['new-workspace', 'new-session', 'close-session', 'group-by-state', 'find', 'quick-switch'] as const;
export type MenuCommand = (typeof MENU_COMMANDS)[number];

export function isMenuCommand(v: unknown): v is MenuCommand {
  return typeof v === 'string' && (MENU_COMMANDS as readonly string[]).includes(v);
}

/** A route the renderer may be sent to from the menu: a UI hash route (`#/…`), no scheme or host. */
export function isMenuRoute(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 200 && /^#\/[A-Za-z0-9/_.?=&%-]*$/.test(v);
}

export interface BizziConnection {
  url: string;
  token: string;
}

export function isConnection(v: unknown): v is BizziConnection {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  return typeof c['url'] === 'string' && /^wss?:\/\//.test(c['url']) && typeof c['token'] === 'string';
}

/** Whether the page must be told about `next`, given the connection it was last given (`null`: none yet). */
export function connectionChanged(given: BizziConnection | null, next: BizziConnection | null): next is BizziConnection {
  return next !== null && (given === null || given.url !== next.url || given.token !== next.token);
}

export interface Bootstrap {
  connection: BizziConnection | null;
  /** No connection yet, but the core is starting (or being replaced): `IPC_CONNECTION` follows once it's up. */
  coreStarting?: boolean;
  appVersion: string;
  /** System accent color as `rrggbbaa` (macOS, Windows), for the UI's Device theme; null elsewhere. */
  accentColor?: string | null;
  /** How the window draws its title bar, so the UI can reserve its themed strip. */
  titleBar?: TitleBar;
  /** The window is in full screen as the page loads (reloads; restored full-screen windows report later). */
  fullScreen?: boolean;
}
