// IPC between renderer (preload) and main: a one-shot synchronous read of the bootstrap data the
// preload exposes as `window.bizzi`, the core's connection whenever it changes, the theme's chrome
// colors after each theme change, the UI's menu entries, and menu navigation and commands. The renderer
// talks to the core directly over ws.

import type { TitleBar } from './chrome.ts';

/**
 * The shell's API level, exposed as `window.bizzi.shellApi` (older shells: absent, i.e. 0). Bump it when
 * the preload or IPC changes in a way the UI or core relies on (a new bridge method, a changed payload),
 * so a newer UI on an older shell can tell what it may use (docs/fleet-updates.md §6.1). The UI still
 * feature-detects each bridge method; this is for what detection can't see.
 *
 * 1: `setMenu` (the UI sends its menu entries, IPC_MENU), and `shellApi` itself.
 */
export const SHELL_API = 1;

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
 * Main → renderer: the command id of a menu item the UI runs where it is (`UiMenuItem.command`, a
 * `isCommandId`); the preload re-dispatches it as a `bizzi:command` window event.
 */
export const IPC_COMMAND = 'bizzi:command';
/**
 * Renderer → main, fire and forget: the UI's menu entries (`UiMenu`, shared/menu.ts, validated in main with
 * `parseUiMenu`). Sent on load and whenever they change; replaces the shell's built-in ones until the
 * page navigates away or reloads.
 */
export const IPC_MENU = 'bizzi:menu';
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
/**
 * Renderer → main, fire and forget: a log line from the page (`UiLogEntry`, validated with
 * `parseUiLog`). Main writes it to core.log as `proc: "ui"`, next to the core's and the desktop's
 * lines, so what the window showed during a restart can be read back afterwards.
 */
export const IPC_LOG = 'bizzi:log';

export type UiLogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface UiLogEntry {
  level: UiLogLevel;
  msg: string;
  fields?: Record<string, unknown>;
}

const UI_LOG_LEVELS: readonly UiLogLevel[] = ['debug', 'info', 'warn', 'error'];
/** Longest message, and longest JSON of a line's fields, a page may log. */
export const UI_LOG_MAX_MSG = 200;
export const UI_LOG_MAX_FIELDS = 8_000;

/**
 * A page's log line, or null when it isn't one. Fields must be a plain object that serializes to at most
 * `UI_LOG_MAX_FIELDS` characters; keys that would overwrite the line's own (`ts`, `level`, `msg`,
 * `proc`) are dropped.
 */
export function parseUiLog(v: unknown): UiLogEntry | null {
  if (typeof v !== 'object' || v === null) return null;
  const e = v as Record<string, unknown>;
  const level = e['level'];
  const msg = e['msg'];
  if (typeof level !== 'string' || !(UI_LOG_LEVELS as readonly string[]).includes(level)) return null;
  if (typeof msg !== 'string' || msg.length === 0 || msg.length > UI_LOG_MAX_MSG) return null;
  const raw = e['fields'];
  if (raw === undefined) return { level: level as UiLogLevel, msg };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const fields: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(raw)) if (!['ts', 'level', 'msg', 'proc'].includes(k)) fields[k] = val;
  let json: string;
  try {
    json = JSON.stringify(fields);
  } catch {
    return null;
  }
  if (json.length > UI_LOG_MAX_FIELDS) return null;
  return { level: level as UiLogLevel, msg, fields: JSON.parse(json) as Record<string, unknown> };
}

/** At most `max` lines per `windowMs`; past that, one 'dropped' count per window. */
export function uiLogLimiter(max = 300, windowMs = 10_000, now: () => number = Date.now): (() => 'log' | 'drop' | { dropped: number }) {
  let start = now();
  let count = 0;
  let dropped = 0;
  return () => {
    const t = now();
    if (t - start >= windowMs) {
      const report = dropped;
      start = t;
      count = 0;
      dropped = 0;
      if (report > 0) return { dropped: report };
    }
    if (count >= max) {
      dropped++;
      return 'drop';
    }
    count++;
    return 'log';
  };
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
