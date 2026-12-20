// Sandboxed preload: exposes exactly `window.bizzi = { shellApi, connection, getConnection, onConnection,
// coreStarting, platform, versions, accentColor, titleBar, isFullScreen, log, setChrome, setMenu, updates, hubs,
// htmlFiles }`,
// applies menu navigation (a hash route) to the page's location and passes menu commands on as `bizzi:command`
// window events. When this changes in a way the UI relies on, bump SHELL_API (shared/ipc.ts).
// Nothing else from Electron or Node reaches the page.

import { contextBridge, ipcRenderer } from 'electron';
import { IPC_BOOTSTRAP, IPC_CHROME, IPC_COMMAND, IPC_CONNECTION, IPC_FULLSCREEN, IPC_HUB_ALLOW, IPC_HUB_FORGET, IPC_LOG, IPC_MENU, IPC_NAVIGATE, SHELL_API, isConnection, isMenuRoute, type BizziConnection, type Bootstrap, type HubAllowResult } from '../shared/ipc.ts';
import { isCommandId } from '../shared/menu.ts';
import { IPC_HTML_FILE, type HtmlFileRequest, type HtmlFileResult } from '../shared/html-file.ts';
import { IPC_UPDATE_ACTION, IPC_UPDATE_STATE, type UpdateAction, type UpdateState } from '../shared/update.ts';

const boot = (ipcRenderer.sendSync(IPC_BOOTSTRAP) as Bootstrap | null) ?? { connection: null, appVersion: '0.0.0' };
let fullScreen = boot.fullScreen === true;
// The core's connection, kept current: it changes when the core comes up or is replaced (IPC_CONNECTION).
let connection: BizziConnection | null = boot.connection ? { url: boot.connection.url, token: boot.connection.token } : null;
const connectionListeners = new Set<(c: BizziConnection) => void>();

contextBridge.exposeInMainWorld('bizzi', {
  // What this shell's bridge offers (SHELL_API); older shells have none.
  shellApi: SHELL_API,
  // As the page loaded; `getConnection()` is the current one.
  connection: connection ? { ...connection } : undefined,
  getConnection: (): BizziConnection | undefined => (connection ? { ...connection } : undefined),
  onConnection: (cb: (c: BizziConnection) => void): (() => void) => {
    const listener = (c: BizziConnection) => cb({ ...c });
    connectionListeners.add(listener);
    return () => connectionListeners.delete(listener);
  },
  coreStarting: boot.coreStarting === true,
  platform: process.platform,
  accentColor: boot.accentColor ?? undefined,
  titleBar:
    boot.titleBar && boot.titleBar.style !== 'native'
      ? { style: boot.titleBar.style, height: boot.titleBar.height, ...(boot.titleBar.leading ? { leading: boot.titleBar.leading } : {}) }
      : undefined,
  isFullScreen: (): boolean => fullScreen,
  // A log line for core.log (proc "ui"); main validates and rate-limits it.
  log: (level: unknown, msg: unknown, fields?: unknown): void => ipcRenderer.send(IPC_LOG, { level, msg, fields }),
  // Only the color fields go over IPC; main validates them again.
  setChrome: (c: { background?: unknown; card?: unknown; sidebar?: unknown; foreground?: unknown; dark?: unknown }) =>
    ipcRenderer.send(IPC_CHROME, { background: c?.background, card: c?.card, sidebar: c?.sidebar, foreground: c?.foreground, dark: c?.dark }),
  // The UI's menu entries (shared/menu.ts `UiMenu`); main validates them and rebuilds the menu.
  setMenu: (menu: unknown): void => ipcRenderer.send(IPC_MENU, menu),
  // Self-updater (src/update/): main validates every action and returns the new state.
  updates: {
    get: (): Promise<UpdateState | null> => ipcRenderer.invoke(IPC_UPDATE_ACTION, 'get'),
    act: (a: UpdateAction): Promise<UpdateState | null> => ipcRenderer.invoke(IPC_UPDATE_ACTION, a),
    subscribe: (cb: (s: UpdateState) => void): (() => void) => {
      const listener = (_e: unknown, s: UpdateState) => cb(s);
      ipcRenderer.on(IPC_UPDATE_STATE, listener);
      return () => ipcRenderer.removeListener(IPC_UPDATE_STATE, listener);
    },
  },
  // Hubs the window may connect to (main keeps the list and builds the CSP from it).
  hubs: {
    allow: (url: string): Promise<HubAllowResult> => ipcRenderer.invoke(IPC_HUB_ALLOW, String(url)),
    forget: (url: string): Promise<void> => ipcRenderer.invoke(IPC_HUB_FORGET, String(url)),
  },
  // HTML files named in a reply (main/html-file.ts): main validates each request and every path.
  htmlFiles: {
    machineId: (): Promise<string | null> => ipcRenderer.invoke(IPC_HTML_FILE, { op: 'machine' } satisfies HtmlFileRequest),
    open: (f: { machineId: string; path: string }): Promise<HtmlFileResult> =>
      ipcRenderer.invoke(IPC_HTML_FILE, { op: 'open', machineId: f?.machineId, path: f?.path } satisfies HtmlFileRequest),
    reveal: (f: { machineId: string; path: string }): Promise<HtmlFileResult> =>
      ipcRenderer.invoke(IPC_HTML_FILE, { op: 'reveal', machineId: f?.machineId, path: f?.path } satisfies HtmlFileRequest),
    openCopy: (f: { name: string; content: string; encoding: 'utf8' | 'base64' }): Promise<HtmlFileResult> =>
      ipcRenderer.invoke(IPC_HTML_FILE, { op: 'copy', name: f?.name, content: f?.content, encoding: f?.encoding } satisfies HtmlFileRequest),
  },
  versions: {
    app: boot.appVersion,
    electron: process.versions['electron'],
    chrome: process.versions['chrome'],
    node: process.versions['node'],
  },
});

// Application menu → UI route. Only `#/…` hashes: the page can't be sent anywhere else this way.
ipcRenderer.on(IPC_NAVIGATE, (_e, hash: unknown) => {
  // No DOM lib in this tsconfig; the page's location is shared with the isolated world.
  if (isMenuRoute(hash)) (globalThis as unknown as { location: { hash: string } }).location.hash = hash;
});

// Application menu → UI command (a menu entry's command id): the UI runs it for the page it shows.
ipcRenderer.on(IPC_COMMAND, (_e, command: unknown) => {
  if (!isCommandId(command)) return;
  const g = globalThis as unknown as { dispatchEvent(e: unknown): boolean; CustomEvent: new (type: string, init: { detail: string }) => unknown };
  g.dispatchEvent(new g.CustomEvent('bizzi:command', { detail: command }));
});

// Window entered or left full screen: the UI reads `isFullScreen()` when it sees `bizzi:fullscreen`.
ipcRenderer.on(IPC_FULLSCREEN, (_e, on: unknown) => {
  if (typeof on !== 'boolean' || on === fullScreen) return;
  fullScreen = on;
  const g = globalThis as unknown as { dispatchEvent(e: unknown): boolean; Event: new (type: string) => unknown };
  g.dispatchEvent(new g.Event('bizzi:fullscreen'));
});

// The core came up or was replaced (a new port and token): the page moves onto it without reloading.
ipcRenderer.on(IPC_CONNECTION, (_e, c: unknown) => {
  if (!isConnection(c)) return;
  connection = { url: c.url, token: c.token };
  for (const l of connectionListeners) l(connection);
});
