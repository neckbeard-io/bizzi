// Electron main process. Deliberately thin: window, tray/menu bar, menus, single-instance lock,
// `bizzi://` deep links, and the core supervisor (which runs the core as a separate process).
// No product logic lives here; the renderer talks to the core directly over WebSocket.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
} from 'electron';
import type { LogLevel } from '@bizzi/protocol';
import { createLogger, fileSink, stderrSink } from '../core/log.ts';
import { readBundleStamp, writeDesktopBuild } from '../core/build-info.ts';
import { ensureCoreCopy, pruneCoreCopies, readCoreId } from '../core/copy.ts';
import { CoreManager, type CoreStatus } from '../core/manager.ts';
import { CORE_SWITCH_LEVEL, CoreSwitch } from '../core/switch.ts';
import { coreNodeArgs, resolveCoreEntry, resolveCoreRuntime, resolveDataDir, testBuildFor } from '../core/runtime.ts';
import { DEFAULT_CHROME, overlayFor, parseChrome, titleBarFor, windowChromeOptions, type ChromeColors } from '../shared/chrome.ts';
import { IPC_BOOTSTRAP, IPC_CHROME, IPC_COMMAND, IPC_CONNECTION, IPC_FULLSCREEN, IPC_HUB_ALLOW, IPC_HUB_FORGET, IPC_LOG, IPC_MENU, IPC_NAVIGATE, SHELL_API, connectionChanged, isMenuRoute, parseUiLog, uiLogLimiter, type BizziConnection, type Bootstrap } from '../shared/ipc.ts';
import { isCommandId, parseUiMenu, type UiMenu } from '../shared/menu.ts';
import { initialBounds, parseWindowState, type WindowState } from '../shared/window-state.ts';
import { IPC_UPDATE_ACTION, IPC_UPDATE_STATE, parseUpdateAction } from '../shared/update.ts';
import { filePrefs, FLEET_POLICY_FILE, readFleetPolicy, UpdateController } from '../update/controller.ts';
import { detectInstall, installUpdate, relaunchEnv } from '../update/install.ts';
import { hubConnectSources, hubOrigin, parseHubOrigins, withHub } from '../shared/hubs.ts';
import { IPC_HTML_FILE } from '../shared/html-file.ts';
import { buildCsp } from './csp.ts';
import { HtmlFiles } from './html-file.ts';
import { appMenu, shellAccelerators } from './menu.ts';
import { presenceFor, smokeOptions, smokePassed, withRoute, type CheckResult, type SmokeOptions } from './presence.ts';
import { RENDERER_RELOAD_DELAY_MS, ReloadBudget } from './recover.ts';
import { trayIcon } from './tray.ts';
import { APP_ORIGIN, handleAppProtocol, registerAppScheme, resolveUiSource, uiEntryUrl } from './ui.ts';
import { UiLayerHost } from '../ui-layer/host.ts';
import { UI_REQUEST_FILE, UiLayerStore } from '../ui-layer/store.ts';

const DEEP_LINK_SCHEME = 'bizzi';
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'notifications', 'fullscreen']);
const isMac = process.platform === 'darwin';
const env = process.env;

// A build run from a bizzi checkout keeps apart from the installed app (runtime.ts, TestBuild).
const testBuild = testBuildFor(app.getAppPath(), env);
// Headless runs (smoke checks) and background runs stay off your screen and never take focus (presence.ts).
const presence = presenceFor(env);
const headless = presence === 'headless';
const smoke = smokeOptions(env);
/**
 * A headless run gets a throwaway Electron profile, so it never meets the single-instance lock of a
 * test build that's open (which would bring that one's window forward) or of another headless run.
 * `npm run dev` hands it one (BIZZI_USER_DATA_DIR) and removes it after exit; otherwise we make it.
 */
const scratchUserData = headless && !env['BIZZI_USER_DATA_DIR'] ? mkdtempSync(join(tmpdir(), 'bizzi-headless-')) : null;
if (env['BIZZI_USER_DATA_DIR']) app.setPath('userData', env['BIZZI_USER_DATA_DIR']);
else if (scratchUserData) app.setPath('userData', scratchUserData);
else if (testBuild) app.setPath('userData', testBuild.userDataDir);
// Before launch finishes, so macOS never makes the app active or gives it a Dock icon.
if (isMac && presence !== 'foreground') app.setActivationPolicy(headless ? 'prohibited' : 'accessory');
// Chromium still writes to the profile while it shuts down, so it goes only at the very end.
if (scratchUserData) process.on('exit', () => rmSync(scratchUserData, { recursive: true, force: true }));
/** Set when a smoke check fails: the process exits with it. */
let exitCode = 0;
const appName = testBuild ? 'bizzi (test build)' : 'bizzi';

const appDir = app.getAppPath();
/** The bee icons (scripts/icons.ts); inside app.asar when packaged. */
const assetsDir = join(appDir, 'assets');
const appIcon = join(assetsDir, testBuild ? 'icon-test.png' : 'icon.png');
const dataDir = resolveDataDir(env, testBuild);
const logFile = join(dataDir, 'logs', 'core.log');
// Desktop log lines go to our stderr and into the core's log file (its stderr channel).
const log = createLogger([stderrSink, fileSink(logFile)], { proc: 'desktop' }, (env['BIZZI_LOG_LEVEL'] as LogLevel) || 'info');

const ui = resolveUiSource(env, app.isPackaged, process.resourcesPath, appDir);
/**
 * Downloaded ui layers (ui-layer/, docs/fleet-updates.md §6.1): `app://bizzi` serves the active one from
 * `<dataDir>/ui/<id>/`, else the bundled ui. Not with BIZZI_UI_URL (the Vite dev server) or BIZZI_UI_DIR
 * (an explicit dir wins). Test builds keep theirs in their own data dir.
 *
 * `uiHost` (UiLayerApi: stageUi, activateUi, revertUi, pruneUis, activeUiId, state) serves this process;
 * the core's update client stages a build's ui in the same layout and asks through `<dataDir>/ui/request.json`
 * (watchUiRequests; packages/core/src/fleet/ui-layer.ts).
 * The active layer's id goes into `desktop-build.json` as `uiId` (writeBuildInfo), so the core reports it
 * in `MachineInfo.build.uiId`; with none, the bundle's stamp stays.
 */
const uiHost: UiLayerHost | null =
  ui.kind === 'dir' && !env['BIZZI_UI_DIR']
    ? new UiLayerHost({
        store: new UiLayerStore({ dataDir, shellApi: SHELL_API, appVersion: app.getVersion() }),
        bundledDir: ui.dir,
        reloadWindow: () => reloadWindow(),
        appUpdateTo: () => updates.appUpdateTo(),
        log: (level, msg, fields) => log.log(level, msg, { component: 'ui-layer', ...fields }),
        onChange: (active) => {
          log.log('info', 'active ui', { uiId: active?.id ?? 'bundled' });
          writeBuildInfo();
        },
        ...(Number(env['BIZZI_UI_READY_TIMEOUT_MS']) > 0 ? { readyTimeoutMs: Number(env['BIZZI_UI_READY_TIMEOUT_MS']) } : {}),
      })
    : null;
let uiRequestWatcher: FSWatcher | null = null;
let policyWatcher: FSWatcher | null = null;
const uiOrigin = ui.kind === 'dev' ? new URL(ui.url).origin : APP_ORIGIN;
/** Hubs the user paired with (by origin): the only sites besides the local core the window may connect to. */
const hubsFile = join(app.getPath('userData'), 'hubs.json');
let hubOrigins: string[] = loadHubOrigins();
const csp = (): string => buildCsp({ ...(ui.kind === 'dev' ? { devOrigin: uiOrigin } : {}), connect: hubConnectSources(hubOrigins) });

const titleBar = titleBarFor(process.platform, env);
/** The theme's last chrome colors, kept so the next launch's first frame already matches. */
const chromeFile = join(app.getPath('userData'), 'chrome.json');
let chrome: ChromeColors = loadChrome();
/** The main window's last size, position and maximized/full-screen state, restored on the next launch. */
const windowStateFile = join(app.getPath('userData'), 'window.json');
let windowStateTimer: NodeJS.Timeout | null = null;

let win: BrowserWindow | null = null;
/** This computer's machine id, from its core; kept while the core restarts. */
let ownMachineId: string | null = null;
let tray: Tray | null = null;
/** The page's menu entries (IPC_MENU); null: the built-in ones, until it sends some. */
let uiMenu: UiMenu | null = null;
/** JSON of the entries the menu was last built with ('' built-in); undefined before the first build. */
let uiMenuJson: string | undefined;
let quitting = false;
/** Reloads of a window whose renderer died (render-process-gone), capped so a crash loop stops. */
const rendererReloads = new ReloadBudget();
let stopped = false;
/** Set by "Quit and Stop Sessions": stop the core on quit instead of leaving it running. */
let stopCoreOnQuit = false;
/**
 * The packaged core's id (core/copy.ts). With one, the core runs from its own copy and outlives the
 * app; without (dev runs, BIZZI_CORE_ENTRY, older bundles) quitting stops it as before.
 */
const bundledCoreId = app.isPackaged && !env['BIZZI_CORE_ENTRY'] ? readCoreId(process.resourcesPath) : null;
/**
 * The connection the current page was last given (at bootstrap or over `IPC_CONNECTION`); a different
 * one is sent to it. Undefined while a load is under way and the page hasn't asked yet: it will pick
 * up the current one.
 */
let loadedConn: BizziConnection | null | undefined;
/** Smoke runs: the page changed (it moved onto a new core connection); wait for it to settle again. */
let smokeSettle: (() => void) | null = null;

/** Fleet updates switch the core onto staged ones (core/switch.ts); only for cores that run from copies. */
const switcher = bundledCoreId ? new CoreSwitch({ dataDir, bundledCoreId, logFile, build: readBundleStamp(process.resourcesPath) }) : undefined;
const manager = new CoreManager({
  dataDir,
  logFile,
  logger: log,
  coreId: bundledCoreId,
  ...(switcher ? { switcher } : {}),
  resolveLaunch: async (pick) => {
    // Run the core from its copy, so replacing the app later doesn't pull files from under it. A fleet core
    // (another id) is already staged in its own dir next to the copies.
    const resourcesPath = !bundledCoreId
      ? process.resourcesPath
      : pick && pick.id !== bundledCoreId
        ? join(dataDir, 'core', pick.id)
        : await ensureCoreCopy(process.resourcesPath, dataDir, bundledCoreId);
    const runtime = await resolveCoreRuntime({
      env,
      platform: process.platform,
      isPackaged: app.isPackaged,
      resourcesPath,
      execPath: process.execPath,
      electronNodeVersion: process.versions.node,
    });
    const entry = resolveCoreEntry({ env, isPackaged: app.isPackaged, resourcesPath, appDir });
    if (!existsSync(entry)) throw new Error(`core entry not found: ${entry}`);
    log.log('info', 'core runtime', { kind: runtime.kind, command: runtime.command, nodeVersion: runtime.nodeVersion, entry });
    // A test build's core gets its data dir, secrets and widgets apart from the installed app's.
    const isolated: Record<string, string> = testBuild ? { BIZZI_DATA_DIR: dataDir, ...testBuild.coreEnv } : {};
    const coreEnv = Object.fromEntries(Object.entries(isolated).filter(([k]) => !env[k]));
    return { command: runtime.command, args: [...coreNodeArgs(entry), entry], env: { ...coreEnv, ...runtime.env } };
  },
  onStatus: (status) => onCoreStatus(status),
});

// Self-update from GitHub Releases (src/update/). Downloads go to a temp dir; prefs live in userData.
const updateTarget = detectInstall({ isPackaged: app.isPackaged, platform: process.platform, execPath: process.execPath, env, testBuild: testBuild?.checkout ?? null });
const updates = new UpdateController({
  currentVersion: app.getVersion(),
  arch: process.arch,
  target: updateTarget,
  fetch: (url, init) => fetch(url, init),
  prefs: filePrefs(join(app.getPath('userData'), 'update.json')),
  downloadDir: join(app.getPath('temp'), 'bizzi-updates'),
  install: (file) =>
    installUpdate({
      target: updateTarget,
      file,
      pid: process.pid,
      quit: () => app.quit(),
      openPath: (f) => shell.openPath(f),
      logFile: join(dataDir, 'logs', 'update.log'),
      env: relaunchEnv(env),
    }),
  onState: (s) => {
    if (win && !win.isDestroyed()) win.webContents.send(IPC_UPDATE_STATE, s);
  },
  log: (level, msg, fields) => log.log(level, msg, { component: 'update', ...fields }),
  // On a hub that runs fleet updates the core says which version to catch up to (§6.1 of fleet-updates.md).
  policy: () => readFleetPolicy(join(dataDir, FLEET_POLICY_FILE)),
  onGiveUp: () => uiHost?.releaseHeld(),
});

registerAppScheme();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  setup();
}

function setup(): void {
  app.on('second-instance', (_e, argv) => {
    const link = argv.find((a) => a.startsWith(`${DEEP_LINK_SCHEME}://`));
    if (link) handleDeepLink(link);
    else showWindow();
  });
  app.on('open-url', (e, url) => {
    e.preventDefault();
    handleDeepLink(url);
  });
  registerDeepLinks();

  app.on('web-contents-created', (_e, wc) => {
    wc.setWindowOpenHandler(({ url }) => {
      openExternalIfHttp(url);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => {
      if (originOf(url) !== uiOrigin) {
        e.preventDefault();
        openExternalIfHttp(url);
      }
    });
    wc.on('will-attach-webview', (e) => e.preventDefault());
  });

  app.on('before-quit', (e) => {
    if (stopped) return;
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    saveWindowState();
    // The core keeps running (and its sessions with it) unless it runs from inside the bundle or
    // the user chose to stop it; the next launch re-adopts it.
    const keepCore = bundledCoreId !== null && !stopCoreOnQuit;
    log.log('info', 'quitting', { keepCore });
    updates.stop();
    uiRequestWatcher?.close();
    policyWatcher?.close();
    (keepCore ? manager.detach() : manager.stop())
      .catch((err: unknown) => log.log('error', 'core stop failed', { error: String(err) }))
      .finally(() => {
        stopped = true;
        tray?.destroy();
        // Next tick: detach() settles within the same turn as this before-quit, and Electron drops
        // an app.quit() made while it is still unwinding the quit this handler just cancelled.
        setImmediate(() => (exitCode ? app.exit(exitCode) : app.quit()));
      });
  });
  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });
  app.on('activate', () => showWindow());

  void app.whenReady().then(onReady);
}

async function onReady(): Promise<void> {
  log.log('info', 'desktop starting', {
    version: app.getVersion(),
    ...(testBuild ? { testBuild: testBuild.checkout } : {}),
    electron: process.versions.electron,
    packaged: app.isPackaged,
    dataDir,
    ui: ui.kind === 'dev' ? ui.url : (uiHost?.serveDir() ?? ui.dir),
    ...(uiHost?.activeUiId() ? { uiId: uiHost.activeUiId() } : {}),
    ...(presence !== 'foreground' ? { presence } : {}),
  });

  const ses = session.defaultSession;
  // Voice input records sound; nothing in bizzi uses a camera.
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => {
    const media = permission === 'media' ? ((details as { mediaTypes?: string[] }).mediaTypes ?? []) : [];
    if (media.length === 0 || media.some((t) => t !== 'audio')) return cb(ALLOWED_PERMISSIONS.has(permission));
    // macOS has its own say: ask it here, so a refusal is an error the page can explain instead of a silent wait.
    if (!isMac) return cb(true);
    systemPreferences.askForMediaAccess('microphone').then(cb, () => cb(false));
  });
  ses.setPermissionCheckHandler((_wc, permission, _origin, details) => ALLOWED_PERMISSIONS.has(permission) || (permission === 'media' && details.mediaType === 'audio'));
  ses.webRequest.onHeadersReceived((details, cb) => {
    if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return cb({});
    cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp()] } });
  });
  if (ui.kind === 'dir') handleAppProtocol(uiHost ? () => uiHost.serveDir() : ui.dir, csp);
  watchUiRequests();

  ipcMain.on(IPC_CHROME, (e, raw: unknown) => {
    if (win === null || e.sender !== win.webContents || originOf(e.senderFrame?.url ?? '') !== uiOrigin) return;
    uiHost?.pageReady();
    const c = parseChrome(raw);
    if (c) applyChrome(c);
  });
  // The page's own log lines (connection, sessions shown in the sidebar), into core.log as proc "ui".
  const uiLog = log.child({ proc: 'ui' });
  const uiLimit = uiLogLimiter();
  ipcMain.on(IPC_LOG, (e, raw: unknown) => {
    if (!trustedSender(e)) return;
    uiHost?.pageReady();
    const entry = parseUiLog(raw);
    if (!entry) return;
    const verdict = uiLimit();
    if (typeof verdict === 'object') uiLog.log('warn', 'ui log lines dropped', verdict);
    if (verdict === 'drop') return;
    uiLog.log(entry.level, entry.msg, entry.fields);
  });
  // The page's menu entries: rebuild the menu when they change.
  const taken = shellAccelerators(process.platform);
  ipcMain.on(IPC_MENU, (e, raw: unknown) => {
    if (!trustedSender(e)) return;
    uiHost?.pageReady();
    const menu = parseUiMenu(raw, { mac: isMac, taken });
    if (!menu) {
      log.log('warn', 'ignored an invalid menu from the page');
      return;
    }
    setAppMenu(menu);
  });
  ipcMain.on(IPC_BOOTSTRAP, (e) => {
    const trusted = win !== null && e.sender === win.webContents && originOf(e.senderFrame?.url ?? '') === uiOrigin;
    if (!trusted) log.log('warn', 'refused bootstrap to untrusted frame', { url: e.senderFrame?.url });
    e.returnValue = trusted ? bootstrap() : null;
  });

  ipcMain.handle(IPC_UPDATE_ACTION, async (e, raw: unknown) => {
    if (!trustedSender(e)) return null;
    if (raw !== 'get') {
      const action = parseUpdateAction(raw);
      if (!action) return null;
      await updates.act(action);
    }
    return updates.state;
  });

  ipcMain.handle(IPC_HUB_ALLOW, (e, raw: unknown) => {
    if (!trustedSender(e)) return null;
    const origin = hubOrigin(raw);
    if (!origin) return null;
    if (hubOrigins.includes(origin)) return 'allowed';
    hubOrigins = withHub(hubOrigins, origin);
    saveHubOrigins();
    log.log('info', 'hub allowed in the window CSP', { origin });
    return 'reload';
  });
  ipcMain.handle(IPC_HUB_FORGET, (e, raw: unknown) => {
    if (!trustedSender(e)) return;
    const origin = hubOrigin(raw);
    if (!origin || !hubOrigins.includes(origin)) return;
    hubOrigins = hubOrigins.filter((o) => o !== origin);
    saveHubOrigins();
    log.log('info', 'hub removed from the window CSP', { origin });
  });

  // HTML files an agent names in a reply (spec §11.5). Headless runs do everything but the opening.
  const htmlFiles = new HtmlFiles({
    machineId: () => ownMachineId,
    home: homedir(),
    platform: process.platform,
    copiesDir: join(app.getPath('userData'), 'html-copies'),
    openPath: async (file) => (headless ? '' : shell.openPath(file)),
    showInFolder: (file) => {
      if (!headless) shell.showItemInFolder(file);
    },
    log: (level, msg, fields) => log.log(level, msg, { component: 'html-file', ...fields }),
  });
  ipcMain.handle(IPC_HTML_FILE, (e, raw: unknown) => (trustedSender(e) ? htmlFiles.handle(raw) : null));

  powerMonitor.on('suspend', () => log.log('info', 'system suspend', { component: 'power' }));
  powerMonitor.on('resume', () => log.log('info', 'system resume', { component: 'power' }));

  app.setAboutPanelOptions({
    applicationName: 'bizzi',
    applicationVersion: app.getVersion(),
    version: `Electron ${process.versions.electron}`,
    copyright: 'bizzi contributors',
    ...(isMac ? {} : { iconPath: appIcon }),
  });
  // Packaged builds carry the icon in the bundle; in dev the Dock would show Electron's.
  // A packaged test build would otherwise pass for the installed app.
  if (isMac && !headless && (!app.isPackaged || testBuild)) app.dock?.setIcon(appIcon);
  setAppMenu(null);
  if (!headless) {
    tray = new Tray(trayIcon(process.platform, assetsDir, testBuild !== null));
    tray.setToolTip(appName);
    // The macOS menu bar icon is a monochrome template, so a test build says so in text.
    if (isMac && testBuild) tray.setTitle('test');
    if (!isMac) tray.on('click', () => showWindow());
    updateTray(manager.status);
  }

  // The window comes up right away and shows "starting" until the core is there (replacing an
  // out-of-date core takes a moment); then it moves onto the connection in place (onCoreStatus).
  createWindow();
  if (updateTarget.method !== 'unsupported') {
    updates.start();
    watchFleetPolicy();
  }
  writeBuildInfo();
  const conn = await manager.start();
  if (bundledCoreId) {
    try {
      const removed = pruneCoreCopies(dataDir, [bundledCoreId, manager.runningCoreId, ...(switcher?.keep() ?? [])]);
      if (removed.length) log.log('info', 'removed old core copies', { removed });
    } catch (err) {
      log.log('warn', 'could not prune old core copies', { error: String(err) });
    }
  }
  if (!conn && !quitting && !headless) {
    void dialog.showMessageBox({
      type: 'warning',
      message: 'bizzi could not start its core',
      detail: `${manager.status.lastError ?? 'unknown error'}\n\nRetrying in the background. Log: ${logFile}`,
    });
  }
}

/** Menu / tray: open Settings › Updates and check now. */
function checkForUpdates(): void {
  openRoute('#/settings/updates');
  void updates.check({ silent: false });
}

function trustedSender(e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return win !== null && e.sender === win.webContents && originOf(e.senderFrame?.url ?? '') === uiOrigin;
}

function bootstrap(): Bootstrap {
  const status = manager.status;
  const c = status.connection;
  loadedConn = c ? { url: c.url, token: c.token } : null;
  return {
    connection: loadedConn,
    // No connection yet but one is on its way: the UI waits instead of offering to configure one.
    coreStarting: !c && status.state !== 'stopping' && status.state !== 'stopped',
    appVersion: app.getVersion(),
    accentColor: accentColor(),
    titleBar,
    fullScreen: win !== null && !win.isDestroyed() && win.isFullScreen(),
  };
}

function loadChrome(): ChromeColors {
  try {
    return parseChrome(JSON.parse(readFileSync(chromeFile, 'utf8'))) ?? DEFAULT_CHROME;
  } catch {
    return DEFAULT_CHROME;
  }
}

/** Theme changed in the UI: window background, the Windows/Linux controls overlay, and the saved copy. */
function applyChrome(c: ChromeColors): void {
  if (JSON.stringify(c) === JSON.stringify(chrome)) return;
  chrome = c;
  if (win) {
    win.setBackgroundColor(c.background);
    if (titleBar.style === 'overlay') win.setTitleBarOverlay(overlayFor(c, titleBar.height));
  }
  try {
    writeFileSync(chromeFile, JSON.stringify(c));
  } catch (err) {
    log.log('warn', 'could not save chrome colors', { error: String(err) });
  }
}

/** The platform accent color (`rrggbbaa`) for the UI's Device theme; macOS and Windows only. */
function accentColor(): string | null {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return null;
  try {
    return systemPreferences.getAccentColor() || null;
  } catch {
    return null;
  }
}

function onCoreStatus(status: CoreStatus): void {
  updateTray(status);
  const c = status.connection;
  if (c) ownMachineId = c.machineId;
  const next = c ? { url: c.url, token: c.token } : null;
  if (!win || win.isDestroyed() || quitting) return;
  if (loadedConn === undefined) return; // still loading; the page bootstraps with this connection
  if (!connectionChanged(loadedConn, next)) return;
  // The page moves onto the new core in place (a reconnect keeps everything on screen); reloading it
  // would redraw the whole window from scratch on every core restart.
  log.log('info', 'core connection changed; telling the window', { url: next.url });
  loadedConn = next;
  win.webContents.send(IPC_CONNECTION, next);
  smokeSettle?.();
}

function loadHubOrigins(): string[] {
  try {
    return parseHubOrigins(JSON.parse(readFileSync(hubsFile, 'utf8')));
  } catch {
    return [];
  }
}

function saveHubOrigins(): void {
  try {
    writeFileSync(hubsFile, JSON.stringify({ hubs: hubOrigins }));
  } catch (err) {
    log.log('warn', 'could not save hubs', { error: String(err) });
  }
}

function loadWindowState(): WindowState | null {
  try {
    return parseWindowState(JSON.parse(readFileSync(windowStateFile, 'utf8')));
  } catch {
    return null;
  }
}

function saveWindowState(): void {
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = null;
  if (!win || win.isDestroyed() || headless) return;
  const state: WindowState = { bounds: win.getNormalBounds(), maximized: win.isMaximized(), fullScreen: win.isFullScreen() };
  try {
    writeFileSync(windowStateFile, JSON.stringify(state));
  } catch (err) {
    log.log('warn', 'could not save window state', { error: String(err) });
  }
}

/** Moves and resizes fire continuously while dragging; write once things settle. */
function saveWindowStateSoon(): void {
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(saveWindowState, 500);
}

function createWindow(): void {
  // One main window: a second one (say, the Dock clicked while the core starts) would be refused
  // its bootstrap and show the connect screen.
  if (win && !win.isDestroyed()) {
    showWindow();
    return;
  }
  const saved = headless ? null : loadWindowState();
  const primary = screen.getPrimaryDisplay();
  const workAreas = [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)].map((d) => d.workArea);
  const min = { width: 720, height: 480 };
  win = new BrowserWindow({
    ...initialBounds(saved, workAreas, smoke?.size ?? { width: 1280, height: 820 }, min),
    minWidth: min.width,
    minHeight: min.height,
    show: false,
    title: appName,
    ...(isMac ? {} : { icon: appIcon }),
    ...windowChromeOptions(titleBar, chrome),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      // Headless: the page renders in memory and never reaches the screen; capturePage still works.
      offscreen: headless,
      // A smoke check screenshots a window that may sit behind other apps; keep it painting.
      ...(smoke ? { backgroundThrottling: false } : {}),
    },
  });
  win.once('ready-to-show', () => {
    if (!win || headless) return;
    // A test build or a background run opens behind whatever you're working in rather than taking
    // focus; the Dock or the tray brings it forward.
    const behind = testBuild !== null || presence === 'background';
    if (behind) win.showInactive();
    if (saved?.maximized) win.maximize();
    if (!behind) win.show();
    if (saved?.fullScreen) win.setFullScreen(true);
  });
  win.on('resize', saveWindowStateSoon);
  win.on('move', saveWindowStateSoon);
  win.on('maximize', saveWindowStateSoon);
  win.on('unmaximize', saveWindowStateSoon);
  win.on('enter-full-screen', () => {
    saveWindowStateSoon();
    win?.webContents.send(IPC_FULLSCREEN, true);
  });
  win.on('leave-full-screen', () => {
    saveWindowStateSoon();
    win?.webContents.send(IPC_FULLSCREEN, false);
  });
  win.on('close', (e) => {
    saveWindowState();
    // macOS: closing the window keeps bizzi in the menu bar; Quit exits.
    if (isMac && !quitting) {
      e.preventDefault();
      win?.hide();
      app.dock?.hide();
    }
  });
  win.on('closed', () => {
    win = null;
  });
  // A new page (reload, a newer or older UI) sends its own entries, or none: back to the built-in ones.
  win.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    setAppMenu(null);
    uiHost?.pageLoadStarted();
  });
  // A downloaded ui that doesn't load falls back to the bundled one (ui-layer/host.ts). -3 is ERR_ABORTED:
  // a load replaced by another (a reload), not a failure.
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3) uiHost?.pageFailed(`load failed: ${desc} (${code}) ${url}`);
  });
  // The page's process died (a crash, or something killed it): reload it rather than leave a blank window.
  // A downloaded ui still on trial falls back to the bundled one instead, which reloads too.
  win.webContents.on('render-process-gone', (_e, details) => {
    log.log('warn', 'renderer gone', { reason: details.reason, exitCode: details.exitCode });
    if (uiHost?.pageFailed(`renderer ${details.reason} (exit ${details.exitCode})`)) return;
    if (quitting) return;
    if (!rendererReloads.take(Date.now())) {
      log.log('error', 'renderer keeps dying; not reloading again for now', { reason: details.reason });
      return;
    }
    setTimeout(() => {
      if (!win || win.isDestroyed() || quitting) return;
      log.log('info', 'reloading the window after its renderer died');
      reloadWindow();
    }, RENDERER_RELOAD_DELAY_MS);
  });
  if (smoke) smokeTest(win, smoke);
  loadedConn = undefined;
  void win.loadURL(withRoute(uiEntryUrl(ui), smoke?.route ?? null));
}

/**
 * What this app is, for its core's MachineInfo.build (a core kept from an earlier launch picks it up too):
 * written at launch and whenever the active ui layer changes. A downloaded ui's id replaces the bundle's.
 */
function writeBuildInfo(): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    const layer = uiHost?.activeUiId();
    writeDesktopBuild(dataDir, {
      ...readBundleStamp(app.isPackaged ? process.resourcesPath : null),
      ...(layer ? { uiId: layer } : {}),
      shellVersion: app.getVersion(),
      shellApi: SHELL_API,
      ...(bundledCoreId ? { coreId: bundledCoreId, coreSwitch: CORE_SWITCH_LEVEL, appPid: process.pid } : {}),
    });
  } catch (err) {
    log.log('warn', 'could not write desktop-build.json', { error: String(err) });
  }
}

/** Reload the page in place (same URL, so the route stays), e.g. onto another ui layer. */
function reloadWindow(): void {
  if (!win || win.isDestroyed()) return;
  loadedConn = undefined;
  win.webContents.reloadIgnoringCache();
}

/**
 * `<dataDir>/ui/request.json`: another process (a core-side update client) asks to activate or revert a
 * staged ui. Read once at start and whenever the ui dir changes.
 */
function watchUiRequests(): void {
  if (!uiHost) return;
  const root = uiHost.root;
  try {
    mkdirSync(root, { recursive: true });
    uiHost.checkRequest();
    uiRequestWatcher = watch(root, (_event, name) => {
      if (name === null || name === UI_REQUEST_FILE) uiHost.checkRequest();
    });
    uiRequestWatcher.on('error', (err) => log.log('warn', 'ui request watcher failed', { error: String(err) }));
  } catch (err) {
    log.log('warn', 'could not watch for ui requests', { error: String(err) });
  }
}

/**
 * `<dataDir>/updates/policy.json`: the core rewrites it when the machine's hub prefs or its version change
 * (a fleet update). Check again then, so the app follows its core without waiting for the next poll.
 */
function watchFleetPolicy(): void {
  const dir = join(dataDir, 'updates');
  const name = FLEET_POLICY_FILE.split('/').pop();
  let timer: NodeJS.Timeout | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    policyWatcher = watch(dir, (_event, file) => {
      if (file !== null && file !== name) return;
      clearTimeout(timer);
      timer = setTimeout(() => void updates.check({ silent: true }), 2000);
    });
    policyWatcher.on('error', (err) => log.log('warn', 'update policy watcher failed', { error: String(err) }));
  } catch (err) {
    log.log('warn', 'could not watch the update policy', { error: String(err) });
  }
}

function showWindow(): void {
  // Headless runs never come on screen, whatever asks (a second launch, a deep link, the Dock).
  if (!app.isReady() || headless) return;
  if (!win) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  void app.dock?.show();
}

/** A menu item's UI route: bring the window up, then let the preload set the hash once the page is there. */
function openRoute(hash: string): void {
  if (!isMenuRoute(hash)) return;
  showWindow();
  const wc = win?.webContents;
  if (!wc) return;
  if (wc.isLoading()) wc.once('did-finish-load', () => wc.send(IPC_NAVIGATE, hash));
  else wc.send(IPC_NAVIGATE, hash);
}

function runCommand(name: string): void {
  if (!isCommandId(name)) return;
  showWindow();
  const wc = win?.webContents;
  if (!wc) return;
  if (wc.isLoading()) wc.once('did-finish-load', () => wc.send(IPC_COMMAND, name));
  else wc.send(IPC_COMMAND, name);
}

/** The application menu with `menu` as the UI's entries (null: the built-in ones); rebuilt only on a change. */
function setAppMenu(menu: UiMenu | null): void {
  const json = menu === null ? '' : JSON.stringify(menu);
  if (json === uiMenuJson) return;
  uiMenu = menu;
  uiMenuJson = json;
  log.log('info', 'application menu', { entries: menu === null ? 'built-in' : 'page' });
  const actions = {
    navigate: (hash: string) => openRoute(hash),
    command: (id: string) => runCommand(id),
    back: () => win?.webContents.navigationHistory.goBack(),
    forward: () => win?.webContents.navigationHistory.goForward(),
    showCoreLog: () => shell.showItemInFolder(logFile),
    openDataDir: () => void shell.openPath(dataDir),
    checkForUpdates: () => checkForUpdates(),
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu(process.platform, actions, uiMenu ?? undefined)));
}

function updateTray(status: CoreStatus): void {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show bizzi', click: () => showWindow() },
      { type: 'separator' },
      { label: coreLabel(status), enabled: false },
      { label: 'Show Core Log', click: () => shell.showItemInFolder(logFile) },
      { label: 'Check for Updates…', click: () => checkForUpdates() },
      { type: 'separator' },
      { label: 'Quit bizzi', accelerator: isMac ? 'Command+Q' : undefined, click: () => app.quit() },
      ...(bundledCoreId && status.owned
        ? [
            {
              label: 'Quit and Stop Sessions',
              toolTip: 'Quit and stop the core too; running agents stop. Plain Quit leaves them running.',
              click: () => {
                stopCoreOnQuit = true;
                app.quit();
              },
            },
          ]
        : []),
    ]),
  );
}

function coreLabel(s: CoreStatus): string {
  const pid = s.connection ? ` (pid ${s.connection.pid})` : '';
  switch (s.state) {
    case 'attached':
      return `Core: attached${pid}${s.owned ? '' : ', external'}`;
    case 'running':
      return `Core: running${pid}`;
    case 'restarting':
      return `Core: restarting${s.lastError ? ` (${s.lastError.slice(0, 60)})` : ''}`;
    default:
      return `Core: ${s.state}`;
  }
}

function registerDeepLinks(): void {
  // Packaged builds also declare the scheme in Info.plist / .desktop / registry (electron-builder).
  // In dev, registration would point the OS at the bare Electron binary, so it's opt-in. A packaged
  // test build never claims it: bizzi:// links belong to the installed app.
  if (app.isPackaged && !testBuild) app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
  else if (env['BIZZI_REGISTER_PROTOCOL'] === '1' && process.argv[1]) {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [resolve(process.argv[1])]);
  }
  const initial = process.argv.find((a) => a.startsWith(`${DEEP_LINK_SCHEME}://`));
  if (initial) app.whenReady().then(() => handleDeepLink(initial), () => {});
}

function handleDeepLink(url: string): void {
  // Minimal for now: bring the app forward. Routing (pairing codes, session links) comes later.
  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    return;
  }
  log.log('info', 'deep link', { host });
  showWindow();
}

function openExternalIfHttp(url: string): void {
  if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
}

/** scheme://host[:port]. (URL#origin is "null" for non-special schemes like app://.) */
function originOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

/**
 * Smoke check (BIZZI_SMOKE_MS=n, presence.ts): once the page has settled n ms after its last load
 * or core connection change, run the BIZZI_SMOKE_EVAL check, save smoke.png and
 * smoke.json, then quit, with exit code 1 when the check failed.
 */
function smokeTest(w: BrowserWindow, o: SmokeOptions): void {
  const consoleErrors: string[] = [];
  w.webContents.on('console-message', (e) => {
    log.log('info', 'renderer console', { level: e.level, message: e.message });
    if (e.level === 'error' && consoleErrors.length < 50) consoleErrors.push(e.message);
  });
  const outDir = o.outDir ?? dataDir;
  let timer: NodeJS.Timeout | null = null;
  let loaded = false;
  const settle = (): void => {
    if (!loaded) return; // the first load starts the clock
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(), o.delayMs);
  };
  smokeSettle = settle;
  w.webContents.on('did-finish-load', () => {
    loaded = true;
    settle();
  });
  const run = async (): Promise<void> => {
    let page: unknown = null;
    let check: CheckResult | null = null;
    let screenshot = false;
    try {
      mkdirSync(outDir, { recursive: true });
      const seen: unknown = await w.webContents.executeJavaScript(
          `JSON.stringify({ url: location.href, bizzi: window.bizzi && { ...window.bizzi, connection: window.bizzi.connection && { url: window.bizzi.connection.url, token: window.bizzi.connection.token ? '<redacted>' : '' } }, keys: window.bizzi ? Object.keys(window.bizzi) : null, hasRequire: typeof require !== 'undefined', hasProcess: typeof process !== 'undefined', text: document.body.innerText.slice(0, 2000) })`,
      );
      page = JSON.parse(String(seen));
      log.log('info', 'smoke: page state', { seen: page });
      if (o.check) {
        try {
          const out: unknown = await w.webContents.executeJavaScript(`(async () => JSON.stringify((await (${o.check})) ?? null))()`);
          check = { value: JSON.parse(String(out)) };
        } catch (err) {
          check = { error: String(err) };
        }
        log.log('info', 'smoke: check', { check });
      }
      const png = await w.webContents.capturePage();
      if (!png.isEmpty()) {
        writeFileSync(join(outDir, 'smoke.png'), png.toPNG());
        screenshot = true;
        log.log('info', 'smoke: screenshot saved', { file: join(outDir, 'smoke.png') });
      } else log.log('error', 'smoke: screenshot was empty');
    } catch (err) {
      log.log('error', 'smoke: failed', { error: String(err) });
    }
    const ok = smokePassed({ screenshot, check });
    const status = manager.status;
    const report = {
      ok,
      presence,
      route: o.route,
      page,
      check,
      consoleErrors,
      core: { state: status.state, lastError: status.lastError ?? null },
      screenshot: screenshot ? join(outDir, 'smoke.png') : null,
    };
    try {
      writeFileSync(join(outDir, 'smoke.json'), JSON.stringify(report, null, 2) + '\n');
    } catch (err) {
      log.log('error', 'smoke: could not write smoke.json', { error: String(err) });
    }
    log.log(ok ? 'info' : 'error', ok ? 'smoke: passed' : 'smoke: failed', { report: join(outDir, 'smoke.json') });
    if (!ok) exitCode = 1;
    app.quit();
  };
}
