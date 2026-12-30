// The hub's routing core: machines and their links, the workspace/session → machine index, ingestion
// of replicated node events, and client request handling (hub-only methods + forwarding).

import os from 'node:os';
import { mergeAccountUsage, normalizeAccountUsage, sortAccountUsage, usageKey } from '@bizzi/core';
import {
  type AccountUsage,
  BizziError,
  GLOBAL_CHANNEL,
  NODE_HUB_METHODS,
  NODE_LOCAL_METHODS,
  NODE_RELAYED_METHODS,
  NO_CAPABILITIES,
  UPDATE_NODE_METHODS,
  PROTOCOL_VERSION,
  knowledgeReach,
  newId,
  sessionChannel,
  type AgentCapabilities,
  type ChannelEvent,
  type ContextBaseline,
  type DeviceInfo,
  type GlobalEvent,
  type GlobalEventBody,
  type Logger,
  type MachineBuild,
  type MachineInfo,
  type SessionInfo,
  type UserPrefs,
  type WidgetValue,
  type WorkspaceInfo,
} from '@bizzi/protocol';
import { Router, remoteScorers } from '@bizzi/routing';
import type { Auth } from './auth.ts';
import type { HubBus } from './bus.ts';
import { KnowledgeSync } from './knowledge-sync.ts';
import { publicDevice, type DeviceRow, type HubStore } from './store.ts';

/** What the relay needs from a hub-side node link. */
export interface LinkHandle {
  readonly machineId: string;
  readonly deviceId: string;
  /** `timeoutMs` overrides the hub's request timeout (long waits, forks). */
  request(method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
  /** Subscribe a session channel over the link if not already subscribed. */
  watch(ch: string): void;
  /** Forget a channel (session removed). */
  forget(ch: string): void;
  close(code: number, reason: string): void;
}

/** What the relay needs from a client connection. */
export interface ClientHandle {
  readonly device: DeviceRow;
  close(code: number, reason: string): void;
}

export const CLOSE_REVOKED = 4403;

const HUB_ONLY = new Set(['pairing.create', 'devices.list', 'device.revoke', 'push.config', 'push.register', 'push.unregister', 'push.test']);

/** Web Push methods (webpush-service.ts); absent when Web Push is off. */
export interface WebPushHandler {
  handle(device: DeviceRow, method: string, params: Record<string, unknown>, ctx: { baseUrl?: string }): Promise<unknown>;
}

// ---- node → hub requests (spec §5.4, §12.4)
const NODE_HUB = new Set<string>(NODE_HUB_METHODS);
const NODE_RELAYED = new Set<string>(NODE_RELAYED_METHODS);
const NODE_LOCAL = new Set<string>(NODE_LOCAL_METHODS);
const UPDATE_NODE = new Set<string>(UPDATE_NODE_METHODS);

/** Fleet updates (fleet.ts); absent until the server sets it. */
export interface FleetHandler {
  handle(device: DeviceRow, method: string, params: Record<string, unknown>): Promise<unknown>;
  /** A node's `update.progress`. */
  progress(machineId: string, state: unknown): void;
  machineOnline(machineId: string): void;
  machineChanged(machineId: string): void;
  /** A node credential of a machine on the publishers list (may use PUBLISHER_METHODS on /ws). */
  isPublisher(device: DeviceRow): boolean;
}
/** Hub-side forwarding timeouts for node-to-node work that can take a while. */
const RELAY_TIMEOUT_MS: Record<string, number> = { 'helper.start': 120_000, 'helper.models': 45_000, 'fork.prepare': 60_000, 'fork.receive': 300_000 };
/** Device requests that take a while: a macOS prompt is answered by a person at the machine (spec §8.2), a long recording is transcribed. */
const DEVICE_RELAY_TIMEOUT_MS: Record<string, number> = { 'machine.permission.request': 200_000, 'voice.transcribe': 120_000 };
/** helper.wait: the wait itself plus this margin. */
const WAIT_MARGIN_MS = 20_000;

export interface RelayOptions {
  store: HubStore;
  bus: HubBus;
  auth: Auth;
  logger: Logger;
  version: string;
  /** What the hub runs (fleet-updates.md §4). Default: just the version. */
  build?: MachineBuild;
  /** Public base URL (https://bizzi.example.com), used for pairUrl / clientUrl. */
  publicUrl?: string;
  /** One-pane routing (spec §11.2); default: explicit tokens only. */
  router?: Router;
}

export class Relay {
  readonly store: HubStore;
  readonly bus: HubBus;
  readonly auth: Auth;
  readonly logger: Logger;
  readonly version: string;
  readonly machine: MachineInfo;
  /** Knowledge replication between the linked nodes (knowledge.md §9.4). */
  readonly knowledge: KnowledgeSync;
  /** Routes prompts across every online machine (`route.suggest`). */
  readonly router: Router;
  publicUrl?: string;
  /** Web Push (`push.*`), set by the server when enabled. */
  webPush?: WebPushHandler;
  /** Fleet updates (`updates.*`, update.progress), set by the server. */
  fleet?: FleetHandler;
  readonly #links = new Map<string, LinkHandle>();
  readonly #clients = new Set<ClientHandle>();
  readonly #nodeCursors = new Map<string, number>();

  constructor(o: RelayOptions) {
    this.store = o.store;
    this.bus = o.bus;
    this.auth = o.auth;
    this.logger = o.logger;
    this.version = o.version;
    this.knowledge = new KnowledgeSync({ store: o.store, logger: o.logger, reach: (machineId) => knowledgeReach(this.store.prefs.get(), machineId) });
    this.router = o.router ?? new Router({ logger: o.logger });
    if (o.publicUrl) this.publicUrl = o.publicUrl.replace(/\/+$/, '');
    let hubId = this.store.getMeta('hubId');
    if (!hubId) {
      hubId = newId('m');
      this.store.setMeta('hubId', hubId);
    }
    const hostname = os.hostname();
    const platform = process.platform;
    this.machine = {
      id: hubId,
      name: hostname,
      hostname,
      os: platform === 'darwin' || platform === 'linux' || platform === 'win32' ? platform : 'other',
      arch: process.arch,
      headful: false,
      alwaysOn: true,
      tags: [],
      online: true,
      roles: ['hub'],
      bizziVersion: o.version,
      build: o.build ? { ...o.build } : { version: o.version },
    };
    // Machines can't be online before any node has linked to this process. Record that in the global log
    // too, or clients replaying it would see the last "online" from before the restart.
    for (const m of this.store.listMachines()) {
      if (!m.info.online) continue;
      this.store.putMachine({ ...m, info: { ...m.info, online: false } });
      this.#emitMachine(m.info.id);
    }
  }

  helloResult(): { protocol: string; serverVersion: string; machine: MachineInfo; role: 'hub' } {
    return { protocol: PROTOCOL_VERSION, serverVersion: this.version, machine: this.machine, role: 'hub' };
  }

  // --- machines ---------------------------------------------------------------------------------

  isOnline(machineId: string): boolean {
    return this.#links.has(machineId);
  }

  machineView(machineId: string): MachineInfo | undefined {
    const row = this.store.getMachine(machineId);
    if (!row) return undefined;
    const info: MachineInfo = { ...row.info, online: this.isOnline(machineId) };
    if (row.lastSeenAt) info.lastSeenAt = row.lastSeenAt;
    return info;
  }

  listMachines(): MachineInfo[] {
    return this.store
      .listMachines()
      .map((m) => this.machineView(m.info.id))
      .filter((m): m is MachineInfo => m !== undefined);
  }

  #emitMachine(machineId: string): void {
    const machine = this.machineView(machineId);
    if (machine) this.bus.appendGlobal({ type: 'machine.updated', data: { machine } }, { machineId });
  }

  /** A node finished node.hello: replace any previous link for the machine and mark it online. */
  attachLink(link: LinkHandle, machine: MachineInfo): void {
    const previous = this.#links.get(link.machineId);
    // Register the new link first so closing the old one doesn't flap the machine offline.
    this.#links.set(link.machineId, link);
    if (previous && previous !== link) previous.close(4409, 'replaced by a newer connection');
    const now = new Date().toISOString();
    const info: MachineInfo = { ...machine, online: true };
    delete info.lastSeenAt;
    this.store.putMachine({ info, deviceId: link.deviceId, lastSeenAt: now });
    this.store.touchDevice(link.deviceId, now);
    this.#nodeCursors.set(link.machineId, this.store.nodeCursor(link.machineId));
    this.logger.log('info', 'machine online', { machineId: link.machineId, name: machine.name });
    this.#emitMachine(link.machineId);
    const fleet = this.fleet;
    if (fleet) setImmediate(() => this.#links.get(link.machineId) === link && fleet.machineOnline(link.machineId));
  }

  detachLink(link: LinkHandle): void {
    if (this.#links.get(link.machineId) !== link) return;
    this.#links.delete(link.machineId);
    this.knowledge.detach(link);
    if (!this.store.isOpen) return;
    const now = new Date().toISOString();
    const row = this.store.getMachine(link.machineId);
    if (row) this.store.putMachine({ ...row, info: { ...row.info, online: false }, lastSeenAt: now });
    this.store.touchDevice(link.deviceId, now);
    this.logger.log('info', 'machine offline', { machineId: link.machineId });
    this.#emitMachine(link.machineId);
  }

  linkFor(machineId: string): LinkHandle | undefined {
    return this.#links.get(machineId);
  }

  // --- ingestion of replicated node events ------------------------------------------------------

  /** A node's own `global` event: update the index, then append a re-sequenced copy to the hub log. */
  ingestNodeGlobal(link: LinkHandle, ev: GlobalEvent): void {
    const machineId = link.machineId;
    const cursor = this.#nodeCursors.get(machineId) ?? this.store.nodeCursor(machineId);
    if (ev.seq <= cursor) return;
    let body: GlobalEventBody | undefined = { type: ev.type, data: ev.data } as GlobalEventBody;
    let afterCommit: (() => void) | undefined;

    switch (ev.type) {
      case 'machine.updated': {
        if (ev.data.machine.id !== machineId) break;
        const row = this.store.getMachine(machineId);
        const info: MachineInfo = { ...ev.data.machine, online: true };
        delete info.lastSeenAt;
        this.store.putMachine({ info, deviceId: link.deviceId, lastSeenAt: row?.lastSeenAt ?? new Date().toISOString() });
        const view = this.machineView(machineId);
        if (view) body = { type: 'machine.updated', data: { machine: view } };
        if (this.fleet) afterCommit = () => this.fleet?.machineChanged(machineId);
        break;
      }
      case 'update.progress': {
        // Always this machine's own update, whatever the event says.
        const state = ev.data?.state;
        if (!state || typeof state !== 'object') {
          body = undefined;
          break;
        }
        body = { type: 'update.progress', data: { state: { ...state, machineId } } };
        afterCommit = () => this.fleet?.progress(machineId, state);
        break;
      }
      case 'workspace.created':
        if (ev.data.workspace.machineId === machineId) this.store.putWorkspace(ev.data.workspace);
        break;
      case 'workspace.updated':
        // Only a workspace the index already gives this machine (spec §11.1 identity color, renames).
        if (ev.data.workspace.machineId === machineId && this.store.workspaceMachine(ev.data.workspace.id) === machineId) this.store.putWorkspace(ev.data.workspace);
        else body = undefined;
        break;
      case 'workspace.removed':
        if (this.store.workspaceMachine(ev.data.workspaceId) === machineId) this.store.deleteWorkspace(ev.data.workspaceId);
        break;
      case 'session.created':
      case 'session.updated': {
        const s = ev.data.session;
        if (s.machineId !== machineId) break;
        this.store.putSession(s);
        if (ev.type === 'session.created') afterCommit = () => link.watch(sessionChannel(s.id));
        break;
      }
      case 'session.removed': {
        const owner = this.store.getSession(ev.data.sessionId)?.info.machineId;
        if (owner && owner !== machineId) break;
        const ch = sessionChannel(ev.data.sessionId);
        this.store.deleteSession(ev.data.sessionId, ch);
        this.bus.dropChannel(ch);
        link.forget(ch);
        break;
      }
      case 'account.usage': {
        // Store this machine's snapshot; relay the login merged across machines (usage.md §3.1).
        const u = normalizeAccountUsage(ev.data?.usage);
        if (!u) {
          body = undefined;
          break;
        }
        u.machines = [machineId];
        this.store.putUsage(machineId, u);
        const merged = mergeAccountUsage(this.store.listUsage({ agent: u.agent, accountId: u.accountId }));
        body = merged ? { type: 'account.usage', data: { usage: merged } } : undefined;
        break;
      }
      case 'widget.updated': {
        const w = ev.data?.widget;
        if (!isWidgetValue(w)) {
          body = undefined;
          break;
        }
        const widget: WidgetValue = { ...w, machineId };
        this.store.putWidget(widget);
        body = { type: 'widget.updated', data: { widget } };
        break;
      }
      case 'prefs.updated':
        // A node's local-mode preferences; the hub's own are the ones its devices share.
        body = undefined;
        break;
      case 'knowledge.changed':
        afterCommit = () => this.knowledge.nodeChanged(link);
        break;
      case 'widget.removed': {
        if (typeof ev.data?.widgetId !== 'string') {
          body = undefined;
          break;
        }
        this.store.deleteWidget(machineId, ev.data.widgetId);
        body = { type: 'widget.removed', data: { machineId, widgetId: ev.data.widgetId } };
        break;
      }
    }

    if (body) {
      this.bus.appendGlobal(body, {
        ts: ev.ts,
        machineId,
        inTx: () => this.store.setNodeCursor(machineId, ev.seq),
      });
    } else {
      this.logger.log('debug', 'dropping invalid node global event', { machineId, type: ev.type, seq: ev.seq });
      this.store.setNodeCursor(machineId, ev.seq);
    }
    this.#nodeCursors.set(machineId, ev.seq);
    afterCommit?.();
  }

  /** A replicated session-channel event. */
  ingestSessionEvent(link: LinkHandle, ev: ChannelEvent): void {
    const sessionId = ev.ch.slice('session:'.length);
    const owner = this.store.getSession(sessionId)?.info.machineId;
    if (owner && owner !== link.machineId) {
      this.logger.log('warn', 'dropping event for a session owned by another machine', { ch: ev.ch, from: link.machineId });
      return;
    }
    this.bus.appendReplica(ev);
  }

  /** Reconcile the index with a node's current workspaces and sessions (after each link). */
  reconcile(link: LinkHandle, workspaces: WorkspaceInfo[], sessions: SessionInfo[]): void {
    this.store.tx(() => {
      const live = new Set(workspaces.map((w) => w.id));
      for (const w of this.store.listWorkspaces(link.machineId)) if (!live.has(w.id)) this.store.deleteWorkspace(w.id);
      for (const w of workspaces) if (w.machineId === link.machineId) this.store.putWorkspace(w);
      for (const s of sessions) if (s.machineId === link.machineId) this.store.putSession(s);
    });
    for (const s of sessions) if (s.machineId === link.machineId) link.watch(sessionChannel(s.id));
    if (this.#links.get(link.machineId) === link) {
      // Prefs first: the node checks what belongs on it against them before knowledge arrives.
      void this.#pushNodePrefs(link).then(() => {
        if (this.#links.get(link.machineId) === link) this.knowledge.attach(link);
      });
    }
  }

  /**
   * The prefs nodes act on themselves live with the hub's prefs: the everywhere switch for bizzi's
   * additions to agent sessions (`sessionExtras`), asking before cross-machine starts (`askCrossMachine`) and knowledge isolation with its machine groups
   * (knowledge.md §9.6). Each node gets them on link and on every change and keeps them, so they hold
   * while the hub is away. A node without one of these prefs drops the unknown key. Never rejects.
   */
  async #pushNodePrefs(link: LinkHandle): Promise<void> {
    const p = this.store.prefs.get();
    const prefs = { sessionExtras: p.sessionExtras !== false, askCrossMachine: p.askCrossMachine !== false, knowledgeIsolation: p.knowledgeIsolation !== false, machineGroups: p.machineGroups ?? [] };
    try {
      await link.request('prefs.set', { prefs });
    } catch (err) {
      this.logger.log('warn', 'could not send node prefs to a machine', { machineId: link.machineId, err });
    }
  }

  // --- devices ----------------------------------------------------------------------------------

  addClient(c: ClientHandle): void {
    this.#clients.add(c);
  }

  removeClient(c: ClientHandle): void {
    this.#clients.delete(c);
  }

  emitDevice(device: DeviceRow): void {
    this.bus.appendGlobal({ type: 'device.updated', data: { device: publicDevice(device) } });
  }

  revokeDevice(deviceId: string): void {
    const device = this.store.getDevice(deviceId);
    if (!device) throw new BizziError('not_found', `device ${deviceId} not found`);
    if (!device.revoked) {
      this.store.revokeDevice(deviceId);
      this.logger.log('info', 'device revoked', { deviceId, kind: device.kind });
    }
    for (const c of [...this.#clients]) if (c.device.id === deviceId) c.close(CLOSE_REVOKED, 'device revoked');
    for (const l of [...this.#links.values()]) if (l.deviceId === deviceId) l.close(CLOSE_REVOKED, 'device revoked');
    this.emitDevice({ ...device, revoked: true });
  }

  // --- client requests --------------------------------------------------------------------------

  /** Handle a client request other than hello/subscribe/unsubscribe. */
  async handle(device: DeviceRow, method: string, params: unknown, ctx: { baseUrl?: string } = {}): Promise<unknown> {
    const p = (params && typeof params === 'object' && !Array.isArray(params) ? params : {}) as Record<string, unknown>;
    if (HUB_ONLY.has(method) && device.kind !== 'device') {
      throw new BizziError('unauthorized', `${method} is only available to paired devices`);
    }
    if (NODE_RELAYED.has(method)) throw new BizziError('unauthorized', `${method} is node-to-node; it only comes from a linked node`);
    if (NODE_LOCAL.has(method)) throw new BizziError('unauthorized', `${method} only works on the machine itself, not through the hub`);
    if (UPDATE_NODE.has(method)) throw new BizziError('unauthorized', `${method} only comes from the hub's rollouts or the machine itself, never relayed`);
    if (method.startsWith('updates.')) {
      if (!this.fleet) throw new BizziError('unsupported', 'fleet updates are off on this hub');
      return this.fleet.handle(device, method, p);
    }
    switch (method) {
      case 'hello':
        return this.helloResult();
      case 'machines.list':
        return { machines: this.listMachines() };
      case 'pairing.create': {
        const kind = p.kind;
        if (kind !== 'device' && kind !== 'node') throw new BizziError('bad_request', "kind must be 'device' or 'node'");
        const opts: { name?: string; createdBy: string } = { createdBy: device.id };
        if (typeof p.name === 'string' && p.name.trim()) opts.name = p.name.trim().slice(0, 100);
        const { code, expiresAt } = this.auth.createPairingCode(kind, opts);
        // Never the code itself: only who asked for one, for what, and until when.
        this.logger.log('info', 'pairing code created', { kind, name: opts.name, by: device.id, byName: device.name, expiresAt });
        const base = this.publicUrl ?? ctx.baseUrl ?? '';
        return { code, expiresAt, pairUrl: `${base}/#/pair?code=${encodeURIComponent(code)}` };
      }
      case 'devices.list':
        return { devices: this.store.listDevices().map(publicDevice) satisfies DeviceInfo[] };
      case 'device.revoke': {
        if (typeof p.deviceId !== 'string') throw new BizziError('bad_request', 'deviceId is required');
        this.revokeDevice(p.deviceId);
        return {};
      }
      case 'workspaces.list': {
        const machineId = this.#optMachine(p);
        return { workspaces: this.store.listWorkspaces(machineId) };
      }
      case 'sessions.list': {
        const filter: { machineId?: string; workspaceId?: string } = {};
        if (typeof p.workspaceId === 'string') {
          if (!this.store.workspaceMachine(p.workspaceId)) throw new BizziError('not_found', `workspace ${p.workspaceId} not found`);
          filter.workspaceId = p.workspaceId;
        } else {
          const machineId = this.#optMachine(p);
          if (machineId) filter.machineId = machineId;
        }
        if (p.spawnedBy !== undefined && typeof p.spawnedBy !== 'string') throw new BizziError('bad_request', 'spawnedBy must be a string');
        const spawnedBy = p.spawnedBy;
        const rows = this.store.listSessions(filter).filter((s) => spawnedBy === undefined || s.spawnedBy === spawnedBy);
        return { sessions: rows.map((s) => this.#withLastSeq(s)) };
      }
      case 'usage.list':
        return { accounts: this.listUsage() };
      // The hub is the one place that knows every machine, so it routes (spec §11.2); never relayed.
      case 'route.suggest': {
        const machines = this.listMachines();
        // Without a classifier of its own the hub borrows a machine's: the model may be reachable only from there.
        const remote = this.router.backend ? [] : remoteScorers(machines, (machineId, params) => this.#scoreOn(machineId, params), this.router.via);
        const suggestion = await this.router.suggest(
          p.text,
          { machines, workspaces: this.store.listWorkspaces(), sessions: this.store.listSessions({}) },
          { remote, rules: this.store.routes.rules() },
        );
        return { suggestion };
      }
      // ---- one-pane mode (spec §11.2): rules and recorded decisions live where routing happens; never relayed.
      case 'route.record':
        return { decision: this.store.routes.record(p) };
      case 'route.decisions':
        return this.store.routes.list(p);
      case 'route.rules.get':
        return { rules: this.store.routes.rules() };
      case 'route.rules.set':
        return { rules: this.store.routes.setRules(p) };
      case 'widgets.list': {
        const machineId = this.#optMachine(p);
        if (!machineId) return { widgets: this.store.listWidgets() };
        const link = this.#links.get(machineId);
        if (!link) return { widgets: this.store.listWidgets(machineId) };
        const res = (await link.request(method, p)) as { widgets?: WidgetValue[] };
        if (Array.isArray(res?.widgets)) this.store.replaceWidgets(machineId, res.widgets.filter(isWidgetValue));
        return res;
      }
      case 'baselines.list': {
        // With a workspace or machine: routed to that node below. Without: every online machine's.
        if (typeof p.workspaceId === 'string' || p.machineId !== undefined) break;
        return { baselines: await this.listBaselines() };
      }
      // Custom themes live on the hub so every device sees them (theming.md §5); never relayed.
      case 'themes.list':
        return { themes: this.store.themes.list() };
      case 'theme.save':
        return { theme: this.store.themes.save(p) };
      case 'theme.delete':
        this.store.themes.delete(p);
        return {};
      // User-wide preferences: hub-local like themes, pushed to every device on change.
      case 'prefs.get':
        return { prefs: this.store.prefs.get() };
      case 'prefs.set': {
        const before = this.store.prefs.get();
        const prefs = this.store.prefs.set(p);
        this.bus.appendGlobal({ type: 'prefs.updated', data: { prefs } });
        const reachChanged = knowledgeReachKey(prefs) !== knowledgeReachKey(before);
        // Machines offline now catch up when they link (prefs first, then knowledge from the start).
        if (reachChanged) this.knowledge.resetPushes();
        const switched = (['sessionExtras', 'askCrossMachine'] as const).some((k) => (prefs[k] !== false) !== (before[k] !== false));
        if (reachChanged || switched) {
          for (const link of this.#links.values()) {
            void this.#pushNodePrefs(link).then(() => {
              if (reachChanged && this.#links.get(link.machineId) === link) this.knowledge.resend(link.machineId);
            });
          }
        }
        return { prefs };
      }
      // ---- Web Push (tech-choices.md D9): hub-local, never relayed.
      case 'push.config':
      case 'push.register':
      case 'push.unregister':
      case 'push.test':
        if (!this.webPush) throw new BizziError('unsupported', 'Web Push is turned off on this hub');
        return this.webPush.handle(device, method, p, ctx);
      case 'session.get': {
        if (typeof p.sessionId !== 'string') throw new BizziError('bad_request', 'sessionId is required');
        const cached = this.store.getSession(p.sessionId);
        if (!cached) throw new BizziError('not_found', `session ${p.sessionId} not found`);
        const link = this.#links.get(cached.info.machineId);
        if (!link) {
          // Offline: serve the last known state so clients can still open the timeline.
          return { session: this.#withLastSeq(cached.info), capabilities: cached.capabilities ?? { ...NO_CAPABILITIES } };
        }
        const res = (await link.request(method, p)) as { session: SessionInfo; capabilities: AgentCapabilities };
        if (res?.capabilities) this.store.setSessionCapabilities(p.sessionId, res.capabilities);
        return res;
      }
    }
    const machineId = this.route(p);
    const link = this.#links.get(machineId);
    if (!link) throw new BizziError('machine_offline', `machine ${machineId} is offline`, { machineId, lastSeenAt: this.store.getMachine(machineId)?.lastSeenAt });
    // A fork to another machine runs fork.prepare and fork.receive through here before it answers.
    if (method === 'session.forkTo') return link.request(method, p, { timeoutMs: RELAY_TIMEOUT_MS['fork.receive']! + 60_000 });
    const timeoutMs = DEVICE_RELAY_TIMEOUT_MS[method];
    return link.request(method, p, timeoutMs ? { timeoutMs } : {});
  }

  /**
   * A request a node sent over its link (spec §5.4). Hub-index reads are answered as for a device; the
   * node-to-node methods go to `params.machineId` with `caller` stamped from the link, never from params.
   */
  async handleNode(link: LinkHandle, method: string, params: unknown): Promise<unknown> {
    if (!this.#links.has(link.machineId) || this.#links.get(link.machineId) !== link) {
      throw new BizziError('machine_offline', 'this link was replaced');
    }
    const p = (params && typeof params === 'object' && !Array.isArray(params) ? params : {}) as Record<string, unknown>;
    if (NODE_HUB.has(method)) {
      const device = this.store.getDevice(link.deviceId);
      if (!device || device.revoked) throw new BizziError('unauthorized', 'node device not found or revoked');
      return this.handle(device, method, p);
    }
    if (!NODE_RELAYED.has(method)) throw new BizziError('unauthorized', `nodes cannot call ${method} on the hub`);
    if (typeof p.machineId !== 'string' || !p.machineId) throw new BizziError('bad_request', 'machineId is required');
    const target = p.machineId;
    if (!this.store.getMachine(target)) throw new BizziError('not_found', `machine ${target} not found`);
    const to = this.#links.get(target);
    if (!to) {
      throw new BizziError('machine_offline', `machine ${this.store.getMachine(target)?.info.name ?? target} is offline`, {
        machineId: target,
        lastSeenAt: this.store.getMachine(target)?.lastSeenAt,
      });
    }
    const forwarded = { ...p, caller: { machineId: link.machineId } };
    let timeoutMs = RELAY_TIMEOUT_MS[method];
    if (method === 'helper.wait') timeoutMs = (typeof p.timeoutMs === 'number' && p.timeoutMs >= 0 ? Math.min(p.timeoutMs, 600_000) : 45_000) + WAIT_MARGIN_MS;
    this.logger.log('debug', 'relaying node request', { method, from: link.machineId, to: target });
    return to.request(method, forwarded, timeoutMs ? { timeoutMs } : {});
  }

  /** Every login merged across machines; offline machines' last snapshots still count (with their age). */
  listUsage(): AccountUsage[] {
    const groups = new Map<string, AccountUsage[]>();
    for (const u of this.store.listUsage()) {
      const key = usageKey(u);
      const g = groups.get(key);
      if (g) g.push(u);
      else groups.set(key, [u]);
    }
    return sortAccountUsage([...groups.values()].map((g) => mergeAccountUsage(g)).filter((u): u is AccountUsage => u !== undefined));
  }

  /** Context baselines (usage.md §2) of every online machine; a machine that fails to answer is skipped. */
  async listBaselines(): Promise<ContextBaseline[]> {
    const links = [...this.#links.values()];
    const results = await Promise.allSettled(links.map((l) => l.request('baselines.list', { machineId: l.machineId })));
    const out: ContextBaseline[] = [];
    results.forEach((r, i) => {
      const link = links[i]!;
      if (r.status === 'rejected') {
        this.logger.log('debug', 'baselines.list failed on a node', { machineId: link.machineId, err: r.reason });
        return;
      }
      const list = (r.value as { baselines?: unknown } | undefined)?.baselines;
      if (!Array.isArray(list)) return;
      for (const b of list) if (isBaseline(b)) out.push({ ...b, machineId: link.machineId });
    });
    return out;
  }

  /** The machine that owns a request: by sessionId, workspaceId, then machineId. */
  route(p: Record<string, unknown>): string {
    if (typeof p.sessionId === 'string') {
      const s = this.store.getSession(p.sessionId);
      if (!s) throw new BizziError('not_found', `session ${p.sessionId} not found`);
      return s.info.machineId;
    }
    if (typeof p.workspaceId === 'string') {
      const m = this.store.workspaceMachine(p.workspaceId);
      if (!m) throw new BizziError('not_found', `workspace ${p.workspaceId} not found`);
      return m;
    }
    const machineId = this.#optMachine(p);
    if (machineId) return machineId;
    const all = this.store.listMachines();
    if (all.length === 1) return all[0]!.info.id;
    throw new BizziError('bad_request', 'machineId is required when talking to a hub');
  }

  /** One `route.score` on a machine's node, for a borrowed routing classifier. */
  #scoreOn(machineId: string, params: { text: string; options: string[] }): Promise<unknown> {
    const link = this.#links.get(machineId);
    if (!link) return Promise.reject(new BizziError('machine_offline', `machine ${machineId} is offline`));
    return link.request('route.score', { ...params, machineId });
  }

  #optMachine(p: Record<string, unknown>): string | undefined {
    if (p.machineId === undefined) return undefined;
    if (typeof p.machineId !== 'string') throw new BizziError('bad_request', 'machineId must be a string');
    if (!this.store.getMachine(p.machineId)) throw new BizziError('not_found', `machine ${p.machineId} not found`);
    return p.machineId;
  }

  #withLastSeq(s: SessionInfo): SessionInfo {
    const stored = this.bus.lastSeq(sessionChannel(s.id));
    return stored > s.lastSeq ? { ...s, lastSeq: stored } : s;
  }

  /** Throws not_found / bad_request unless `ch` is a channel the hub can serve. */
  assertChannel(ch: unknown): asserts ch is string {
    if (typeof ch !== 'string') throw new BizziError('bad_request', 'ch must be a string');
    if (ch === GLOBAL_CHANNEL) return;
    if (!ch.startsWith('session:') || ch.length <= 'session:'.length) throw new BizziError('bad_request', `invalid channel ${ch}`);
    const sessionId = ch.slice('session:'.length);
    if (!this.store.getSession(sessionId) && this.bus.lastSeq(ch) === 0) {
      throw new BizziError('not_found', `session ${sessionId} not found`);
    }
  }

  /** Close every link and client (hub shutdown). */
  closeAll(): void {
    for (const c of [...this.#clients]) c.close(1001, 'hub shutting down');
    for (const l of [...this.#links.values()]) l.close(1001, 'hub shutting down');
  }
}

const WIDGET_KINDS = new Set(['meter', 'text', 'status']);

function isWidgetValue(w: unknown): w is WidgetValue {
  if (!w || typeof w !== 'object') return false;
  const v = w as Partial<WidgetValue>;
  return typeof v.id === 'string' && v.id.length > 0 && typeof v.label === 'string' && WIDGET_KINDS.has(v.kind as string) && Array.isArray(v.placement);
}

function isBaseline(b: unknown): b is ContextBaseline {
  if (!b || typeof b !== 'object') return false;
  const v = b as Partial<ContextBaseline>;
  return typeof v.agent === 'string' && typeof v.tokens === 'number' && Number.isFinite(v.tokens) && typeof v.samples === 'number';
}

/** Compares what decides where knowledge goes (isolation and groups). */
function knowledgeReachKey(p: UserPrefs): string {
  return JSON.stringify([p.knowledgeIsolation !== false, (p.machineGroups ?? []).map((g) => [g.id, [...g.machineIds].sort()])]);
}
