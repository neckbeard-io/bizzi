import { hubHttpBase } from '@bizzi/client';
import type { HubCredentials } from '@bizzi/client';
import type { MachineRole } from '@bizzi/protocol';
import { loadJson, loadString, remove, saveJson, saveString } from './storage.ts';
import type { DesktopMenu } from './appMenu.ts';
import type { UpdateBridge } from './updates.ts';
import type { HtmlFilesBridge } from './htmlFiles.ts';

export interface ConnectionTarget {
  /** WebSocket URL of the client endpoint (node or hub). */
  url: string;
  /** Static token (local / manual node connections). */
  token?: string;
  source: 'electron' | 'saved' | 'manual' | 'mock' | 'hub';
  /** Hub connections: the pairing this device holds (token comes from challenge/response). */
  hub?: HubCredentials;
  /** Mock server settings (`?mock=1`, or a hub paired at `mock://…`). */
  mock?: { role: MachineRole; demo: string[] };
}

/** Colors for the desktop window chrome (themed title bar strip, window background). */
export interface ChromeColors {
  background: string;
  card: string;
  sidebar: string;
  foreground: string;
  dark: boolean;
}

/**
 * Exposed by the desktop preload script. Shells differ in age (the UI can update without the app), so
 * every member is optional: feature-detect it (`window.bizzi?.setMenu?.(…)`) and work without it.
 */
export interface BizziBridge {
  /**
   * The desktop shell's API level (apps/desktop/src/shared/ipc.ts `SHELL_API`); absent on shells before 1.
   * For what feature detection can't see, such as a payload a method accepts. 1: `setMenu`.
   */
  shellApi?: number;
  /** The desktop's core as the page loaded. It changes when the core restarts: use `desktopConnection()`. */
  connection?: { url: string; token?: string };
  /** Desktop app: the core's current connection. */
  getConnection?: () => { url: string; token?: string } | undefined;
  /** Desktop app: the core came up or was replaced (new port and token). Returns an unsubscribe. */
  onConnection?: (cb: (c: { url: string; token?: string }) => void) => () => void;
  /** Desktop app: no connection yet, but its core is starting; `onConnection` fires once it's up. */
  coreStarting?: boolean;
  /** Desktop app: write a line to core.log (proc "ui"). */
  log?: (level: string, msg: string, fields?: Record<string, unknown>) => void;
  platform?: string;
  /**
   * The desktop hid the native title bar (theming.md §8). `overlay`: the UI reserves a themed strip of this
   * height. `inset` (macOS): no strip; the top row is `height` tall and keeps `leading` px free at its left
   * end for the traffic lights.
   */
  titleBar?: { style: 'inset' | 'overlay'; height: number; leading?: number };
  /** Desktop: the window is in full screen (macOS hides the traffic lights); `bizzi:fullscreen` fires on change. */
  isFullScreen?: () => boolean;
  /** Send the theme's chrome colors to the desktop shell after each theme change. */
  setChrome?: (c: ChromeColors) => void;
  /** Desktop app (shell API 1+): the UI's entries in the menu bar (lib/appMenu.ts). Older shells show their own. */
  setMenu?: (menu: DesktopMenu) => void;
  /** System accent color (`rrggbbaa`, macOS/Windows) for the Device theme. */
  accentColor?: string;
  /** The desktop app's self-updater (Settings › Updates). */
  updates?: UpdateBridge;
  /**
   * Desktop app: the window may only connect to hubs it was told about (its CSP). `allow` answers 'allowed'
   * when the hub already was, 'reload' when it was just added (reload the page to use it), null when invalid.
   */
  hubs?: {
    allow(url: string): Promise<'allowed' | 'reload' | null>;
    forget(url: string): Promise<void>;
  };
  /** Desktop app: open HTML files an agent names in a reply (spec §11.5). */
  htmlFiles?: HtmlFilesBridge;
}

/**
 * Desktop app: make sure the window may connect to this hub. Resolves true when it can go ahead; false when
 * the page is about to reload (to `resumeHash`, if given) so the new CSP applies. Browsers and phones: true.
 */
export async function allowHubInDesktop(hubUrl: string, resumeHash?: string): Promise<boolean> {
  const hubs = typeof window === 'undefined' ? undefined : window.bizzi?.hubs;
  if (!hubs || isMockHub(hubUrl)) return true;
  const r = await hubs.allow(hubUrl);
  if (r === null) throw new Error(`Not a hub URL: ${hubUrl}`);
  if (r === 'allowed') return true;
  if (resumeHash) window.location.hash = resumeHash;
  window.location.reload();
  return false;
}

/** The desktop app's core as it is now (it moves to a new port when it restarts); undefined elsewhere. */
export function desktopConnection(): { url: string; token?: string } | undefined {
  if (typeof window === 'undefined') return undefined;
  const b = window.bizzi;
  return b?.getConnection ? b.getConnection() : b?.connection;
}

/** A connection target for the desktop app's core. */
export function electronTarget(c: { url: string; token?: string }): ConnectionTarget {
  return c.token === undefined ? { url: c.url, source: 'electron' } : { url: c.url, token: c.token, source: 'electron' };
}

declare global {
  interface Window {
    bizzi?: BizziBridge;
  }
}

const KEY = 'bizzi.connection';
const HUB_KEY = 'bizzi.hub';
const MODE_KEY = 'bizzi.mode';

export type ConnectionMode = 'local' | 'hub' | 'manual';

export const MOCK_URL = 'mock://local';
export const MOCK_HUB_URL = 'mock://hub';

/**
 * The storage key for what the UI keeps per connection (cached state, selected machine, last page).
 * The desktop app's own core listens on a new port each time it starts, so it is keyed by being the
 * desktop's core rather than by URL; otherwise every restart or update would start from scratch.
 */
export function connectionKey(t: ConnectionTarget): string {
  if (t.hub) return `hub:${t.hub.hubUrl}`;
  if (t.source === 'electron') return 'node:desktop';
  return `node:${t.url}`;
}

/** Per-connection keys older desktop builds wrote under the core's loopback URL, one set per port. */
export function staleDesktopKeys(all: string[]): string[] {
  return all.filter((k) => /^bizzi\.(cache|machine|route)\.node:ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(k));
}

/**
 * Whether the built-in demo (mock data, `?mock=1`, the `mock://hub` pairing) is offered here: in the desktop
 * and phone apps and on local dev servers, but not when a hub serves the UI at a real address, where it
 * would only get in the way (and look like part of the hub).
 */
export function demoAvailable(loc: { protocol: string; hostname: string }): boolean {
  if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return true;
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(loc.hostname);
}

export function isMockQuery(search: string): boolean {
  const q = new URLSearchParams(search);
  const v = q.get('mock');
  return v !== null && v !== '0' && v !== 'false';
}

export function mockTarget(search: string): ConnectionTarget {
  const q = new URLSearchParams(search);
  const role: MachineRole = q.get('mock') === 'node' ? 'node' : 'hub';
  const demo = (q.get('demo') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return { url: MOCK_URL, source: 'mock', mock: { role, demo } };
}

export function isMockHub(hubUrl: string): boolean {
  return hubUrl.startsWith('mock://');
}

export function hubTarget(hub: HubCredentials): ConnectionTarget {
  const t: ConnectionTarget = { url: hub.clientUrl, source: 'hub', hub };
  if (isMockHub(hub.hubUrl)) t.mock = { role: 'hub', demo: [] };
  return t;
}

export interface StartupEnv {
  search: string;
  bridge?: BizziBridge | undefined;
  savedHub?: HubCredentials | null;
  savedManual?: { url: string; token?: string } | null;
  mode?: string | null;
  /** `demoAvailable` for this page (default true); false ignores `?mock`. */
  demo?: boolean;
}

/**
 * Where to connect at startup: mock (?mock=1), the remembered choice (hub or local), the Electron bridge,
 * a remembered hub pairing or node URL, or nothing (connect screen).
 */
export function resolveInitialTarget(env: StartupEnv): ConnectionTarget | null {
  if (env.demo !== false && isMockQuery(env.search)) return mockTarget(env.search);
  const hub = env.savedHub ?? null;
  if (env.mode === 'hub' && hub) return hubTarget(hub);
  const c = env.bridge?.connection;
  if (c?.url && env.mode !== 'manual') return electronTarget(c);
  if (hub && env.mode !== 'manual' && env.mode !== 'local') return hubTarget(hub);
  const saved = env.savedManual;
  if (saved?.url && env.mode !== 'local') return saved.token === undefined ? { url: saved.url, source: 'saved' } : { url: saved.url, token: saved.token, source: 'saved' };
  return null;
}

/** Startup environment from storage and the page. */
export function loadStartupEnv(): StartupEnv {
  return {
    search: window.location.search,
    bridge: window.bizzi,
    savedHub: savedHub(),
    savedManual: savedTarget(),
    mode: loadString(MODE_KEY),
    demo: demoAvailable(window.location),
  };
}

export function rememberTarget(t: { url: string; token?: string }): void {
  saveJson(KEY, { url: t.url, token: t.token });
  saveString(MODE_KEY, 'manual');
}

export function rememberMode(mode: ConnectionMode): void {
  saveString(MODE_KEY, mode);
}

/**
 * Desktop app: switch the window between this computer and the saved hub. The choice is remembered and the
 * page reloads onto it (startup picks the target from the remembered mode).
 */
export function switchWindowTo(mode: 'local' | 'hub'): void {
  saveString(MODE_KEY, mode);
  window.location.reload();
}

/** Desktop app, after pairing the window with a hub: add this computer to that hub too, once it opens. */
const JOIN_KEY = 'bizzi.joinHub';
export function requestJoinAfterPairing(hubUrl: string): void {
  saveString(JOIN_KEY, hubUrl);
}
/** The hub this window was just paired with, if it should add this computer to it (read once). */
export function takeJoinRequest(): string | null {
  const v = loadString(JOIN_KEY);
  if (v) remove(JOIN_KEY);
  return v;
}

/** Leave the current connection (the hub pairing stays, so it can be resumed). */
export function forgetTarget(): void {
  remove(KEY);
  remove(MODE_KEY);
}

export function savedTarget(): { url: string; token?: string } | null {
  return loadJson<{ url: string; token?: string }>(KEY);
}

export function savedHub(): HubCredentials | null {
  const h = loadJson<HubCredentials>(HUB_KEY);
  return h?.hubUrl && h.deviceId && h.keyId ? h : null;
}

export function rememberHub(h: HubCredentials): void {
  saveJson(HUB_KEY, h);
  saveString(MODE_KEY, 'hub');
}

/** `#/pair?code=…&hub=…&name=…&resume=1`: the pairing form the desktop reloaded to after allowing a hub. */
export function resumedPair(hash: string): { hubUrl: string; name?: string } | null {
  const i = hash.indexOf('?');
  if (!hash.replace(/^#\/?/, '').startsWith('pair') || i < 0) return null;
  const q = new URLSearchParams(hash.slice(i + 1));
  const hub = q.get('hub');
  if (q.get('resume') !== '1' || !hub) return null;
  const name = q.get('name');
  return name ? { hubUrl: hubHttpBase(hub), name } : { hubUrl: hubHttpBase(hub) };
}

export function forgetHub(): void {
  const h = savedHub();
  if (h && typeof window !== 'undefined') void window.bizzi?.hubs?.forget(h.hubUrl).catch(() => {});
  remove(HUB_KEY);
  if (loadString(MODE_KEY) === 'hub') remove(MODE_KEY);
}

/** A sensible default URL when the UI is served by a hub over http(s). */
export function defaultUrl(loc: { protocol: string; host: string }): string {
  if (loc.protocol === 'https:') return `wss://${loc.host}/ws`;
  if (loc.protocol === 'http:' && loc.host && !loc.host.startsWith('localhost:5173')) return `ws://${loc.host}/ws`;
  return 'ws://127.0.0.1:7777/ws';
}

/** The hub URL to suggest: the page's own origin when a hub serves the UI over http(s). */
export function defaultHubUrl(loc: { protocol: string; host: string; pathname: string }): string {
  if ((loc.protocol === 'https:' || loc.protocol === 'http:') && loc.host && !/^(localhost|127\.0\.0\.1):(5173|5288)$/.test(loc.host)) {
    return `${loc.protocol}//${loc.host}${loc.pathname.replace(/\/(index\.html)?$/, '')}`;
  }
  return '';
}

/** Accept "host:port", "http(s)://…" or "ws(s)://…" and return a WebSocket URL. */
export function normalizeUrl(input: string): string {
  let u = input.trim();
  if (!u) return u;
  if (/^https?:\/\//i.test(u)) u = u.replace(/^http/i, 'ws');
  if (!/^wss?:\/\//i.test(u)) u = `ws://${u}`;
  try {
    const parsed = new URL(u);
    if (parsed.pathname === '/' || parsed.pathname === '') parsed.pathname = '/ws';
    return parsed.toString();
  } catch {
    return u;
  }
}

/** A default device name from the platform ("iPhone", "Chrome on macOS", …). */
export function defaultDeviceName(ua: string, nativePlatform?: string): string {
  if (nativePlatform === 'ios') return /iPad/.test(ua) ? 'iPad' : 'iPhone';
  if (nativePlatform === 'android') return 'Android phone';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'this device';
  if (/Electron\//.test(ua)) return `bizzi desktop on ${os}`;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return os === 'iPhone' || os === 'iPad' ? `${browser} on ${os}` : `${browser} on ${os}`;
}
