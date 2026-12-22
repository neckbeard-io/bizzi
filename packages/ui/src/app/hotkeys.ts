// App-wide hotkeys (Settings › Hotkeys): the per-device on/off switches, the window keydown listener the
// shell installs, and the actions. In the desktop app the UI also sends its menu entries (lib/appMenu.ts),
// which show the same shortcuts without registering them, so the keys land here; clicking a menu entry
// arrives as a `bizzi:command` window event (preload).
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { selectMachineOnline, selectTargetMachineId } from '@bizzi/client';
import type { BizziStore } from '@bizzi/client';
import { preferredProfile } from '@bizzi/protocol';
import { APP_MENU } from '../lib/appMenu.ts';
import { MENU_COMMANDS, PANE_ARROWS, PANE_COMMANDS, isMacPlatform, matchHotkey, readHotkeyPrefs } from '../lib/hotkeys.ts';
import type { HotkeyId, HotkeyPrefs } from '../lib/hotkeys.ts';
import { findHive, hiveSessionParams } from '../lib/hive.ts';
import { defaultAgent, profileSessionParams } from '../lib/newSession.ts';
import type { Route } from '../lib/router.ts';
import { loadJson, saveJson } from '../lib/storage.ts';
import { openAddWorkspace } from './addWorkspace.ts';
import { openDialog, showToast } from './contextMenu.ts';
import { navigate } from './hooks.ts';
import { quickSwitchStore, requestFind } from './find.ts';
import { panesStore } from './panes.ts';
import { closeSessionFlow, reopenLastClosedFlow } from './sessionActions.ts';
import { sidebarGroupStore } from './sidebar.ts';

const KEY = 'bizzi.hotkeys';

let prefs: HotkeyPrefs = readHotkeyPrefs(loadJson(KEY));
const listeners = new Set<() => void>();

export const hotkeyStore = {
  get: (): HotkeyPrefs => prefs,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  setEnabled(id: HotkeyId, on: boolean): void {
    if (prefs[id] === on) return;
    prefs = { ...prefs, [id]: on };
    saveJson(KEY, prefs);
    for (const l of listeners) l();
  },
  reset(): void {
    prefs = readHotkeyPrefs(null);
    saveJson(KEY, prefs);
    for (const l of listeners) l();
  },
};

export function useHotkeyPrefs(): HotkeyPrefs {
  return useSyncExternalStore(hotkeyStore.subscribe, hotkeyStore.get, hotkeyStore.get);
}

/** ⌘ on macOS and iPadOS, Ctrl elsewhere: the desktop app says which OS; browsers are asked. */
export function isMac(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return isMacPlatform(window.bizzi?.platform ?? nav.userAgentData?.platform ?? navigator.platform);
}

/** Where the open page is: its workspace (workspace page, or a session's) and machine. */
export function routeContext(store: BizziStore, route: Route): { workspaceId: string | null; machineId: string | null } {
  const s = store.getState();
  const workspaceId = route.name === 'workspace' ? route.workspaceId : route.name === 'session' ? (s.sessions[route.sessionId]?.workspaceId ?? null) : null;
  const ws = workspaceId ? s.workspaces?.[workspaceId] : undefined;
  const machineId = route.name === 'machine' && route.machineId ? route.machineId : (ws?.machineId ?? (route.name === 'session' ? s.sessions[route.sessionId]?.machineId : undefined) ?? selectTargetMachineId(s));
  return { workspaceId: ws ? ws.id : null, machineId: machineId ?? null };
}

function machineName(store: BizziStore, machineId: string): string {
  const s = store.getState();
  return s.machines[machineId]?.name ?? (s.machine?.id === machineId ? s.machine.name : 'That machine');
}

/** ⌘N: the add-workspace dialog for the machine you are on. */
export function newWorkspaceHere(store: BizziStore, route: Route): void {
  const { machineId } = routeContext(store, route);
  if (!machineId) {
    showToast('No machine to add a workspace to yet', 'err');
    return;
  }
  if (!selectMachineOnline(store.getState(), machineId)) {
    showToast(`${machineName(store, machineId)} is offline`, 'err');
    return;
  }
  store.selectMachine(machineId);
  openAddWorkspace(machineId);
}

let starting = false;

/** ⌘T (and the sidebar's +): a session in this workspace with the default agent's default profile, opened. */
export async function startDefaultSession(store: BizziStore, workspaceId: string): Promise<void> {
  if (starting) return;
  const ws = store.getState().workspaces?.[workspaceId];
  if (!ws) return;
  if (!selectMachineOnline(store.getState(), ws.machineId)) {
    showToast(`${machineName(store, ws.machineId)} is offline`, 'err');
    return;
  }
  starting = true;
  try {
    if (!store.getState().agents[ws.machineId]) await store.loadAgents(ws.machineId);
    const s = store.getState();
    const listing = defaultAgent(s.agents[ws.machineId]);
    if (!listing) {
      showToast(`No agents are installed on ${machineName(store, ws.machineId)}`, 'err');
      navigate({ name: 'machine', machineId: ws.machineId });
      return;
    }
    const profile = preferredProfile(s.prefs ?? undefined, listing.agent);
    const session = await store.createSession(profileSessionParams(ws.id, listing, profile));
    navigate({ name: 'session', sessionId: session.id, tab: 'chat' });
  } catch (err) {
    showToast(`Could not start a session: ${err instanceof Error ? err.message : String(err)}`, 'err');
  } finally {
    starting = false;
  }
}

/** ⌘T where there is no workspace open: say how to get one. */
export function newSessionHere(store: BizziStore, route: Route): void {
  const { workspaceId } = routeContext(store, route);
  if (!workspaceId) {
    showToast('Open a workspace (or one of its sessions) first', 'err');
    return;
  }
  void startDefaultSession(store, workspaceId);
}

/**
 * ⌘J: the open workspace's hive (spec §12.6), started with the default agent when the workspace has none.
 * One per workspace, so it never starts a second.
 */
export async function openHiveHere(store: BizziStore, route: Route): Promise<void> {
  const { workspaceId } = routeContext(store, route);
  if (!workspaceId) {
    showToast('Open a workspace (or one of its sessions) first', 'err');
    return;
  }
  const existing = findHive(store.getState().sessions, workspaceId);
  if (existing) {
    navigate({ name: 'session', sessionId: existing.id, tab: 'chat' });
    return;
  }
  const ws = store.getState().workspaces?.[workspaceId];
  if (!ws || starting) return;
  if (!selectMachineOnline(store.getState(), ws.machineId)) {
    showToast(`${machineName(store, ws.machineId)} is offline`, 'err');
    return;
  }
  starting = true;
  try {
    if (!store.getState().agents[ws.machineId]) await store.loadAgents(ws.machineId);
    const s = store.getState();
    const listing = defaultAgent(s.agents[ws.machineId]?.filter((a) => a.capabilities?.modes.includes('structured') ?? true));
    if (!listing) {
      showToast(`No agent on ${machineName(store, ws.machineId)} can run a hive`, 'err');
      return;
    }
    const session = await store.createSession(hiveSessionParams(ws.id, listing, preferredProfile(s.prefs ?? undefined, listing.agent)));
    navigate({ name: 'session', sessionId: session.id, tab: 'chat' });
  } catch (err) {
    // Another device started one meanwhile: open it.
    const hiveId = (err as { data?: { hiveId?: unknown } } | null)?.data?.hiveId;
    if (typeof hiveId === 'string') navigate({ name: 'session', sessionId: hiveId, tab: 'chat' });
    else showToast(`Could not start the hive: ${err instanceof Error ? err.message : String(err)}`, 'err');
  } finally {
    starting = false;
  }
}

/** The desktop app (its preload sets `window.bizzi`); in a browser tab the browser owns ⌘W. */
function inDesktop(): boolean {
  return typeof window !== 'undefined' && window.bizzi !== undefined;
}

let closing = false;

/**
 * ⌘W: end the open session (it leaves the sidebar's live list; Undo or the Ended group reopens it) and move on
 * to the next one in its workspace; on any other page of the desktop app, close the window.
 */
export async function closeSessionHere(store: BizziStore, route: Route): Promise<void> {
  if (route.name !== 'session') {
    if (inDesktop()) window.close();
    return;
  }
  const session = store.getState().sessions[route.sessionId];
  if (!session || closing) return;
  const ended = (store.getState().timelines[session.id]?.status ?? session.status) === 'ended';
  if (!ended && !selectMachineOnline(store.getState(), session.machineId)) {
    showToast(`${machineName(store, session.machineId)} is offline`, 'err');
    return;
  }
  closing = true;
  try {
    await closeSessionFlow(store, session);
  } catch (err) {
    showToast(`Could not end the session: ${err instanceof Error ? err.message : String(err)}`, 'err');
  } finally {
    closing = false;
  }
}

/** ⌘F: the open session's find bar; on a narrow window showing a side tab, the chat comes back first. */
export function findHere(route: Route): void {
  if (route.name !== 'session') return;
  if (!requestFind({ sessionId: route.sessionId }) && route.tab !== 'chat') navigate({ name: 'session', sessionId: route.sessionId, tab: 'chat' }, { replace: true });
}

/** ⌘E: the open session's rename dialog (the same one as Rename… in its menu). */
export function renameHere(store: BizziStore, route: Route): void {
  if (route.name !== 'session') return;
  const session = store.getState().sessions[route.sessionId];
  if (!session) return;
  if (!selectMachineOnline(store.getState(), session.machineId)) {
    showToast(`${machineName(store, session.machineId)} is offline`, 'err');
    return;
  }
  openDialog({ kind: 'renameSession', sessionId: session.id });
}

function run(id: HotkeyId, store: BizziStore, route: Route, arrow?: string): void {
  if (id === 'closePane') panesStore.close();
  else if (id === 'focusPane') {
    const dir = arrow ? PANE_ARROWS[arrow] : undefined;
    if (dir) panesStore.focusToward(dir);
  } else if (id === 'newWorkspace') newWorkspaceHere(store, route);
  else if (id === 'newSession') newSessionHere(store, route);
  else if (id === 'openHive') void openHiveHere(store, route);
  else if (id === 'reopenSession') void reopenLastClosedFlow(store);
  else if (id === 'renameSession') renameHere(store, route);
  else if (id === 'groupByState') sidebarGroupStore.toggle();
  else if (id === 'findInSession') findHere(route);
  else if (id === 'quickSwitch') quickSwitchStore.toggle();
  else void closeSessionHere(store, route);
}

/**
 * The shell's listener: hotkeys switched on in Settings › Hotkeys, and desktop menu commands (always). In the
 * desktop app it also hands the menu bar the UI's entries.
 * Capture phase, so editors and terminals that handle keys themselves don't swallow ⌘N / ⌘T / ⌘W / ⌘G / ⌘F / ⌘K first.
 */
export function useGlobalHotkeys(store: BizziStore, route: Route): void {
  const routeRef = useRef(route);
  routeRef.current = route;
  useEffect(() => {
    const mac = isMac();
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target instanceof Element ? e.target : null;
      const id = matchHotkey(e, { mac, prefs: hotkeyStore.get(), inTerminal: target?.closest('.xterm') !== null && target !== null });
      if (!id) return;
      // ⌘W off a session page in a browser tab: the browser's (close tab), not ours.
      if (id === 'closeSession' && routeRef.current.name !== 'session' && !inDesktop()) return;
      // ⌘F off a session page: the browser's own find, where there is one.
      if (id === 'findInSession' && routeRef.current.name !== 'session') return;
      // ⌘E off a session page: nothing to rename, so the key goes on to the page.
      if (id === 'renameSession' && routeRef.current.name !== 'session') return;
      // One pane: the pane keys have nothing to do, so the key goes on to the page.
      if ((id === 'closePane' || id === 'focusPane') && panesStore.count() <= 1) return;
      // A dialog is open: leave it alone rather than stack another one on top.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      run(id, store, routeRef.current, e.key);
    };
    const onCommand = (e: Event): void => {
      const cmd = String((e as CustomEvent<unknown>).detail);
      const dir = PANE_COMMANDS[cmd];
      if (dir) panesStore.focusToward(dir);
      const id = MENU_COMMANDS[cmd];
      if (id) run(id, store, routeRef.current);
    };
    window.addEventListener('keydown', onKey, { capture: true });
    window.addEventListener('bizzi:command', onCommand);
    // The desktop app's menu bar shows these entries (shells before API 1 show their own copy).
    window.bizzi?.setMenu?.(APP_MENU);
    return () => {
      window.removeEventListener('keydown', onKey, { capture: true });
      window.removeEventListener('bizzi:command', onCommand);
    };
  }, [store]);
}

