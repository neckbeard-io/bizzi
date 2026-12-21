// Fleet updates on the hub (docs/fleet-updates.md §4, §5, §7): the update server and the rollout engine.
//
// - Blobs: `<dataDir>/updates/blobs/<hex>` (fleet-blobs.ts), served at GET /api/updates/blob/<hex> to any paired
//   device or node, uploaded with PUT by publishers, pruned to a disk cap.
// - Builds, track targets, rollouts and the publishers list live in hub.db (fleet-store.ts).
// - `updates.*` methods. Publishers are owner devices, plus the node credentials of machines on the publishers
//   list (owner devices manage it); such a credential may use exactly machines.list, updates.publish,
//   updates.rollout (track dev-fast) and the blob PUT (client-conn.ts lets it onto /ws for that).
// - Rollouts: the canary first; once it reports `healthy` and its MachineInfo.build.version matches, the rest a
//   few at a time, honouring each machine's track and mode. Offline machines catch up when they next link. The
//   hub's own step is recorded, not performed. `update.apply` goes to nodes over the node link; nodes report
//   `update.progress` on their global channel, which the relay folds in here.
// - The CI mirror (optional): polls GitHub releases, verifies assets against SHA256SUMS.txt (Node archives
//   against nodejs.org's SHASUMS256.txt), signs the manifest with the hub's key and rolls it out.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  BizziError,
  DEFAULT_UPDATE_PREFS,
  effectiveTrack,
  isNewerBuild,
  UPDATE_TRACKS,
  blobHex,
  ulid,
  type FleetBuildInfo,
  type GlobalEventBody,
  type FleetSigningKey,
  type Logger,
  type MachineInfo,
  type MachineUpdateState,
  type RolloutInfo,
  type RolloutState,
  type UpdateManifest,
  type UpdateStage,
  type UpdateTrack,
} from '@bizzi/protocol';
import type { Auth } from './auth.ts';
import { BLOB_HEX, BlobStore, BlobTooLargeError } from './fleet-blobs.ts';
import { GitHub, NODE_DIST_BASE, nodeDistFile, parseSums, type GitHubOptions, type Release } from './fleet-github.ts';
import { loadOrCreateHubKey, manifestBlobs, signManifest, validateManifest, verifyManifest, type HubSigningKey } from './fleet-manifest.ts';
import type { BuildRow, RolloutRecord } from './fleet-store.ts';
import type { HubStore, DeviceRow } from './store.ts';

/** What the engine needs from the relay. */
export interface FleetRelay {
  readonly machine: MachineInfo;
  listMachines(): MachineInfo[];
  machineView(machineId: string): MachineInfo | undefined;
  linkFor(machineId: string): { request(method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<unknown> } | undefined;
  readonly bus: { appendGlobal(body: GlobalEventBody): unknown };
}

export interface FleetOptions {
  /** Disk cap for blobs (default 10 GiB). Builds that are a track's target or previous target, or pinned, are never pruned. */
  maxBytes?: number;
  /** Largest single blob (default 2 GiB). */
  maxBlobBytes?: number;
  /** Machines updating at once after the canary (default 2). */
  concurrency?: number;
  /** A machine that got `update.apply` must report healthy within this (default 15 min), or it counts as failed. */
  stepTimeoutMs?: number;
  /** How often timeouts are checked (default 5 s). */
  tickMs?: number;
  /** GitHub access (commit checks, the mirror). */
  github?: GitHubOptions;
  /** Override the "is this commit on origin/dev" check (tests). */
  commitOnDev?: (commit: string) => Promise<boolean>;
  /** Override "is `head` the same commit as `base` or after it" (tests). */
  commitAtOrAfter?: (base: string, head: string) => Promise<boolean>;
  /** Base for official Node archives (default https://nodejs.org/dist). */
  nodeDistBase?: string;
  /** The CI release mirror: off unless given. */
  mirror?: { intervalMs?: number; /** Shell layers to mirror: those the fleet's desktop apps run (default), all, or none. */ shells?: 'fleet' | 'all' | 'none' };
}

/** The methods a listed publisher machine's node credential may call on /ws. */
export const PUBLISHER_METHODS: ReadonlySet<string> = new Set(['machines.list', 'updates.publish', 'updates.rollout']);

export const FLEET_MANIFEST_ASSETS = ['fleet-manifest.json', 'manifest.json'] as const;

const TERMINAL: ReadonlySet<UpdateStage> = new Set<UpdateStage>(['healthy', 'rolled-back', 'failed', 'needs-shell', 'needs-image', 'skipped']);
const STAGES: ReadonlySet<string> = new Set([
  'queued',
  'downloading',
  'staged',
  'waiting',
  'draining',
  'restarting',
  'healthy',
  'rolled-back',
  'failed',
  'needs-shell',
  'needs-image',
  'skipped',
]);
const HOUR = 60 * 60_000;
const APPLY_TIMEOUT_MS = 30_000;
const MIRRORED_META = 'fleet.mirrored';

export class Fleet {
  readonly blobs: BlobStore;
  readonly key: HubSigningKey;
  readonly github: GitHub;
  readonly #store: HubStore;
  readonly #relay: FleetRelay;
  readonly #auth: Auth;
  readonly #log: Logger;
  readonly #o: FleetOptions;
  readonly #maxBytes: number;
  readonly #concurrency: number;
  readonly #stepTimeoutMs: number;
  readonly #nodeBase: string;
  readonly #timers: NodeJS.Timeout[] = [];
  readonly #softEmit = new Map<string, NodeJS.Timeout>();
  readonly #fetching = new Map<string, Promise<void>>();
  #mirroring: Promise<string[]> | undefined;
  #closed = false;

  constructor(o: FleetOptions & { dataDir: string; store: HubStore; relay: FleetRelay; auth: Auth; logger: Logger }) {
    this.#store = o.store;
    this.#relay = o.relay;
    this.#auth = o.auth;
    this.#log = o.logger.child({ component: 'fleet' });
    this.#o = o;
    this.#maxBytes = o.maxBytes ?? 10 * 1024 ** 3;
    this.#concurrency = Math.max(1, o.concurrency ?? 2);
    this.#stepTimeoutMs = o.stepTimeoutMs ?? 15 * 60_000;
    this.#nodeBase = (o.nodeDistBase ?? NODE_DIST_BASE).replace(/\/+$/, '');
    this.blobs = new BlobStore(join(o.dataDir, 'updates', 'blobs'), o.maxBlobBytes !== undefined ? { maxBlobBytes: o.maxBlobBytes } : {});
    this.key = loadOrCreateHubKey(join(o.dataDir, 'updates', 'hub-key.json'), o.relay.machine.id);
    this.github = new GitHub(o.github);
    const tick = setInterval(() => this.tick(), o.tickMs ?? 5000);
    tick.unref();
    this.#timers.push(tick);
    if (o.mirror) {
      const every = o.mirror.intervalMs ?? 10 * 60_000;
      const run = () => void this.mirrorOnce().catch((err: unknown) => this.#log.log('warn', 'release mirror failed', { err }));
      const first = setTimeout(run, 5_000);
      first.unref();
      const poll = setInterval(run, every);
      poll.unref();
      this.#timers.push(first, poll);
    }
  }

  close(): void {
    this.#closed = true;
    for (const t of this.#timers) clearTimeout(t);
    for (const t of this.#softEmit.values()) clearTimeout(t);
    this.#softEmit.clear();
  }

  get hubKey(): FleetSigningKey {
    return { keyId: this.key.keyId, publicKey: this.key.publicKey };
  }

  // --- who may publish ---------------------------------------------------------------------------

  /** A node credential of a machine on the publishers list. */
  isPublisher(device: DeviceRow): boolean {
    return device.kind === 'node' && !device.revoked && !!device.machineId && this.#store.fleet.isPublisher(device.machineId);
  }

  canPublish(device: DeviceRow): boolean {
    if (device.revoked) return false;
    return (device.kind === 'device' && !!device.owner) || this.isPublisher(device);
  }

  // --- methods -----------------------------------------------------------------------------------

  async handle(device: DeviceRow, method: string, p: Record<string, unknown>): Promise<unknown> {
    // A machine credential reaches this only for publish and rollout (client-conn.ts); refuse the rest anyway.
    if (device.kind !== 'device' && !(device.kind === 'node' && (method === 'updates.publish' || method === 'updates.rollout'))) {
      throw new BizziError('unauthorized', `${method} is only available to paired devices`);
    }
    switch (method) {
      case 'updates.list':
        return this.list();
      case 'updates.publish':
        return this.#publish(device, p);
      case 'updates.rollout':
        return this.#rollout(device, p);
      case 'updates.pause':
        return this.#pause(p);
      case 'updates.rollback':
        return this.#rollback(p);
      case 'updates.approve':
        return this.#approve(p);
      case 'updates.publishers.set':
        return this.#setPublishers(device, p);
      default:
        throw new BizziError('unsupported', `unknown method ${method}`);
    }
  }

  list(): {
    builds: FleetBuildInfo[];
    targets: Record<string, string>;
    previous: Record<string, string>;
    rollouts: RolloutInfo[];
    publishers: string[];
    hubKey: FleetSigningKey;
  } {
    const targets: Record<string, string> = {};
    const previous: Record<string, string> = {};
    for (const [track, t] of Object.entries(this.#store.fleet.targets())) {
      targets[track] = t.version;
      if (t.previous) previous[track] = t.previous;
    }
    return {
      builds: this.#store.fleet.listBuilds().map(publicBuild),
      targets,
      previous,
      rollouts: this.#store.fleet.listRollouts(20).map((r) => r.info),
      publishers: this.#store.fleet.publishers(),
      hubKey: this.hubKey,
    };
  }

  async #publish(device: DeviceRow, p: Record<string, unknown>): Promise<{ build: FleetBuildInfo; missing: string[] }> {
    if (!this.canPublish(device)) {
      throw new BizziError('unauthorized', 'only owner devices and machines on the publishers list may publish builds');
    }
    const manifest = validateManifest(p.manifest);
    if (manifest.provenance.source !== 'fast') {
      throw new BizziError('bad_request', "only fast builds are published; CI builds come from the hub's release mirror");
    }
    const sig = manifest.signature;
    if (!sig) throw new BizziError('unauthorized', 'the manifest is not signed');
    if (sig.keyId !== device.id) throw new BizziError('unauthorized', `the manifest is signed by ${sig.keyId}, not by the publishing device ${device.id}`);
    if (!verifyManifest(manifest, device.publicKey)) throw new BizziError('unauthorized', "the manifest's signature does not verify with this device's key");

    const same = (b: BuildRow) => {
      if (b.commit !== manifest.commit || b.source !== 'fast') {
        throw new BizziError('conflict', `the hub already has a different build ${b.version}`);
      }
      return { build: publicBuild(b), missing: this.#missing(b.manifest) };
    };
    const existing = this.#store.fleet.getBuild(manifest.version);
    if (existing) return same(existing);

    let onDev: boolean;
    try {
      onDev = await (this.#o.commitOnDev ?? ((c: string) => this.github.commitOnDev(c)))(manifest.commit);
    } catch (err) {
      throw new BizziError('unsupported', `could not check that ${manifest.commit.slice(0, 10)} is on origin/dev: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!onDev) throw new BizziError('bad_request', `commit ${manifest.commit.slice(0, 10)} is not on origin/dev; only merged code is published`);
    const again = this.#store.fleet.getBuild(manifest.version);
    if (again) return same(again);

    const build: BuildRow = {
      version: manifest.version,
      commit: manifest.commit,
      source: 'fast',
      publishedAt: new Date().toISOString(),
      publishedBy: device.id,
      manifest,
    };
    const machineId = device.machineId ?? (manifest.provenance.machineId && this.#relay.machineView(manifest.provenance.machineId) ? manifest.provenance.machineId : undefined);
    if (machineId) build.machineId = machineId;
    this.#store.fleet.putBuild(build);
    this.#log.log('info', 'fast build published', { version: build.version, commit: build.commit, by: device.id, machineId });
    this.#emitChanged();
    this.prune();
    return { build: publicBuild(build), missing: this.#missing(manifest) };
  }

  #missing(m: UpdateManifest): string[] {
    return manifestBlobs(m)
      .filter((b) => !this.blobs.has(b.hex))
      .map((b) => b.hash);
  }

  #rollout(device: DeviceRow, p: Record<string, unknown>): { rollout: RolloutInfo } {
    if (typeof p.version !== 'string' || !p.version) throw new BizziError('bad_request', 'version is required');
    const build = this.#store.fleet.getBuild(p.version);
    if (!build) throw new BizziError('not_found', `the hub has no build ${p.version}`);
    const track = p.track === undefined ? defaultTrack(build) : p.track;
    if (!UPDATE_TRACKS.includes(track as UpdateTrack)) throw new BizziError('bad_request', `track must be one of ${UPDATE_TRACKS.join(', ')}`);
    if (build.source === 'fast' && track !== 'dev-fast') throw new BizziError('bad_request', 'fast builds only go to the dev-fast track');
    if (device.kind === 'node' && (!this.isPublisher(device) || track !== 'dev-fast' || build.source !== 'fast')) {
      throw new BizziError('unauthorized', 'a publisher machine may only roll out fast builds on dev-fast');
    }
    let machineIds: string[] | undefined;
    if (p.machineIds !== undefined) {
      if (!Array.isArray(p.machineIds) || !p.machineIds.every((m) => typeof m === 'string')) throw new BizziError('bad_request', 'machineIds must be a list of machine ids');
      machineIds = p.machineIds as string[];
      for (const id of machineIds) if (!this.#relay.machineView(id)) throw new BizziError('not_found', `machine ${id} not found`);
    }
    if (p.canary !== undefined && (typeof p.canary !== 'string' || !this.#relay.machineView(p.canary))) {
      throw new BizziError('bad_request', 'canary must be a known machine id');
    }
    const m = build.manifest;
    const core = [m.layers.ui, m.layers.core.src, ...Object.values(m.layers.core.deps)].filter((r) => !this.blobs.has(blobHex(r.hash)));
    if (core.length) {
      throw new BizziError('conflict', `upload the build's layers first (${core.length} missing)`, { missing: core.map((r) => r.hash) });
    }
    // A person picking a build on purpose may pick an older one; a publisher's fast build never moves a machine back.
    const opts: { machineIds?: string[]; canary?: string; downgrade?: boolean } = { downgrade: device.kind === 'device' };
    if (machineIds) opts.machineIds = machineIds;
    if (typeof p.canary === 'string') opts.canary = p.canary;
    return { rollout: this.startRollout(build, track as UpdateTrack, opts).info };
  }

  #pause(p: Record<string, unknown>): { rollout: RolloutInfo } {
    if (typeof p.rolloutId !== 'string' || typeof p.paused !== 'boolean') throw new BizziError('bad_request', 'rolloutId and paused are required');
    const rec = this.#store.fleet.getRollout(p.rolloutId);
    if (!rec) throw new BizziError('not_found', `rollout ${p.rolloutId} not found`);
    if (rec.info.state !== 'running' && rec.info.state !== 'paused') throw new BizziError('conflict', `rollout ${p.rolloutId} is ${rec.info.state}`);
    rec.info.state = p.paused ? 'paused' : 'running';
    this.#save(rec);
    if (!p.paused) this.#advance(rec.info.id);
    return { rollout: this.#store.fleet.getRollout(rec.info.id)!.info };
  }

  #rollback(p: Record<string, unknown>): { rollout: RolloutInfo } {
    const track = p.track;
    if (!UPDATE_TRACKS.includes(track as UpdateTrack)) throw new BizziError('bad_request', `track must be one of ${UPDATE_TRACKS.join(', ')}`);
    const t = this.#store.fleet.targets()[track as string];
    if (!t?.previous) throw new BizziError('not_found', `track ${String(track)} has no previous build to go back to`);
    const build = this.#store.fleet.getBuild(t.previous);
    if (!build) throw new BizziError('not_found', `the previous build ${t.previous} is no longer on the hub`);
    this.#log.log('info', 'rolling back', { track, from: t.version, to: build.version });
    return { rollout: this.startRollout(build, track as UpdateTrack, { downgrade: true }).info };
  }

  #approve(p: Record<string, unknown>): Record<string, never> {
    if (typeof p.machineId !== 'string' || typeof p.version !== 'string' || typeof p.approve !== 'boolean') {
      throw new BizziError('bad_request', 'machineId, version and approve are required');
    }
    const rec = this.#store.fleet
      .listRollouts(50)
      .find((r) => r.info.version === p.version && r.info.machines.some((e) => e.machineId === p.machineId && e.stage === 'waiting'));
    const e = rec?.info.machines.find((x) => x.machineId === p.machineId);
    if (!rec || !e) throw new BizziError('not_found', `machine ${p.machineId} is not waiting for ${p.version}`);
    const at = new Date().toISOString();
    if (p.approve) {
      rec.approved.push(p.machineId);
      setStage(e, 'queued', 'approved', at);
      if (rec.info.state !== 'running') this.#send(rec, e);
    } else {
      setStage(e, 'skipped', 'declined', at);
    }
    this.#save(rec);
    this.#advance(rec.info.id);
    return {};
  }

  #setPublishers(device: DeviceRow, p: Record<string, unknown>): { publishers: string[] } {
    if (device.kind !== 'device' || !device.owner) throw new BizziError('unauthorized', 'only owner devices may change who publishes builds');
    if (!Array.isArray(p.machineIds) || !p.machineIds.every((m) => typeof m === 'string')) throw new BizziError('bad_request', 'machineIds must be a list of machine ids');
    const ids = [...new Set(p.machineIds as string[])];
    for (const id of ids) if (!this.#relay.machineView(id)) throw new BizziError('not_found', `machine ${id} not found`);
    this.#store.tx(() => this.#store.fleet.setPublishers(ids, device.id, new Date().toISOString()));
    this.#log.log('info', 'publishers set', { publishers: ids, by: device.id });
    return { publishers: this.#store.fleet.publishers() };
  }

  // --- rollouts ----------------------------------------------------------------------------------

  /** Make `build` the target of `track` and roll it out (supersedes a rollout still running on the track). */
  startRollout(build: BuildRow, track: UpdateTrack, opts: { machineIds?: string[]; canary?: string; downgrade?: boolean }): RolloutRecord {
    const now = new Date().toISOString();
    for (const r of this.#store.fleet.activeRollouts()) {
      if (r.info.track !== track) continue;
      this.#finish(r, 'failed', `superseded by ${build.version}`);
    }
    this.#store.fleet.setTarget(track, build.version, now);
    this.#emitChanged();
    const machines = this.#relay
      .listMachines()
      .filter((m) => inTrack(m, track) && (!opts.machineIds || opts.machineIds.includes(m.id)));
    const info: RolloutInfo = {
      id: `ro_${ulid()}`,
      version: build.version,
      track,
      state: 'running',
      machines: machines.map((m) => initialState(m, build.version, now, !!opts.downgrade)),
      startedAt: now,
    };
    if (opts.downgrade) info.downgrade = true;
    if (track !== 'dev-fast') info.hub = { machineId: this.#relay.machine.id, version: build.version, stage: 'queued', message: 'the hub updates last', at: now };
    const rec: RolloutRecord = { info, sent: {}, approved: [] };
    const canary = this.#pickCanary(rec, opts.canary ?? (build.source === 'fast' ? build.machineId : undefined));
    if (canary) info.canary = canary;
    this.#log.log('info', 'rollout started', { rolloutId: info.id, version: info.version, track, machines: info.machines.length, canary });
    this.#save(rec);
    this.#advance(info.id);
    return this.#store.fleet.getRollout(info.id)!;
  }

  /** A machine that can go first: queued, not sent, online; mode `now` before `ask`. */
  #pickCanary(rec: RolloutRecord, preferred?: string): string | undefined {
    const ok = (e: MachineUpdateState) => e.stage === 'queued' && !rec.sent[e.machineId] && !!this.#relay.linkFor(e.machineId);
    if (preferred) {
      const e = rec.info.machines.find((x) => x.machineId === preferred);
      if (e && ok(e)) return preferred;
    }
    const candidates = rec.info.machines.filter(ok);
    return (candidates.find((e) => modeOf(this.#relay.machineView(e.machineId)) === 'now') ?? candidates[0])?.machineId;
  }

  #confirmed(rec: RolloutRecord, e: MachineUpdateState): boolean {
    return e.stage === 'healthy' && this.#relay.machineView(e.machineId)?.build?.version === rec.info.version;
  }

  /** Move a running rollout on: the canary until it is confirmed healthy, then the rest a few at a time. */
  #advance(id: string): void {
    if (this.#closed || !this.#store.isOpen) return;
    const rec = this.#store.fleet.getRollout(id);
    if (!rec || rec.info.state !== 'running') return;
    const info = rec.info;
    const online = (machineId: string) => !!this.#relay.linkFor(machineId);

    while (info.canary) {
      const e = info.machines.find((x) => x.machineId === info.canary);
      if (!e) {
        delete info.canary;
        break;
      }
      if (e.stage === 'failed' || e.stage === 'rolled-back') {
        const name = this.#relay.machineView(e.machineId)?.name ?? e.machineId;
        return this.#finish(rec, 'failed', `the canary ${name} ${e.stage === 'failed' ? 'failed' : 'rolled back'}${e.message ? `: ${e.message}` : ''}`);
      }
      if (this.#confirmed(rec, e)) break;
      const unusable = e.stage === 'skipped' || e.stage === 'needs-shell' || e.stage === 'needs-image' || (e.stage === 'queued' && !rec.sent[e.machineId] && !online(e.machineId));
      if (unusable) {
        const next = this.#pickCanary(rec);
        if (next) info.canary = next;
        else delete info.canary;
        continue;
      }
      if (e.stage === 'queued' && !rec.sent[e.machineId]) this.#send(rec, e);
      this.#save(rec);
      return;
    }

    let slots = this.#concurrency - info.machines.filter((e) => rec.sent[e.machineId] && !TERMINAL.has(e.stage) && e.stage !== 'waiting').length;
    for (const e of info.machines) {
      if (slots <= 0) break;
      if (e.stage === 'queued' && !rec.sent[e.machineId] && online(e.machineId) && this.#send(rec, e)) slots--;
    }
    const open = info.machines.some((e) => !TERMINAL.has(e.stage) && !(e.stage === 'queued' && !rec.sent[e.machineId] && !online(e.machineId)));
    if (open) return this.#save(rec);
    const failed = info.machines.filter((e) => e.stage === 'failed' || e.stage === 'rolled-back').length;
    this.#finish(rec, 'done', failed ? `${failed} machine${failed === 1 ? '' : 's'} did not take it` : undefined);
  }

  #finish(rec: RolloutRecord, state: RolloutState, reason?: string): void {
    const now = new Date().toISOString();
    rec.info.state = state;
    rec.info.finishedAt = now;
    if (reason) rec.info.reason = reason;
    else delete rec.info.reason;
    if (rec.info.hub) {
      if (state === 'done') rec.info.hub = { ...rec.info.hub, stage: 'queued', message: "pending: the hub doesn't update itself yet", at: now };
      else rec.info.hub = { ...rec.info.hub, stage: 'skipped', message: 'the rollout stopped', at: now };
    }
    this.#log.log(state === 'failed' ? 'warn' : 'info', 'rollout finished', { rolloutId: rec.info.id, version: rec.info.version, state, reason });
    this.#save(rec);
  }

  /** Ask one machine to apply the build. False when it didn't go out (offline, waiting for approval, layers missing). */
  #send(rec: RolloutRecord, e: MachineUpdateState): boolean {
    const id = e.machineId;
    const at = new Date().toISOString();
    const m = this.#relay.machineView(id);
    if (modeOf(m) === 'ask' && !rec.approved.includes(id)) {
      setStage(e, 'waiting', 'waiting for approval', at);
      return false;
    }
    const link = this.#relay.linkFor(id);
    if (!link) return false;
    // An older rollout still going must not take a machine back from where its track has moved on to.
    const followed = m ? this.#followed(m) : undefined;
    if (!rec.info.downgrade && followed && followed.version !== rec.info.version) {
      setStage(e, 'skipped', `its track moved on to ${followed.version}`, at);
      return false;
    }
    const build = this.#store.fleet.getBuild(rec.info.version);
    if (!build) {
      setStage(e, 'failed', 'the build is no longer on the hub', at);
      return false;
    }
    const signer = this.#signerFor(build.manifest);
    if (!signer) {
      setStage(e, 'failed', "the build's publisher is no longer trusted", at);
      return false;
    }
    const platform = m?.build?.platform;
    if (platform) {
      const deps = build.manifest.layers.core.deps[platform];
      if (!deps || !this.blobs.has(blobHex(deps.hash))) {
        setStage(e, 'failed', `the build has no ${platform} dependencies`, at);
        return false;
      }
      const node = build.manifest.layers.core.node.dists[platform];
      if (!node) {
        setStage(e, 'failed', `the build has no Node for ${platform}`, at);
        return false;
      }
      if (!this.blobs.has(blobHex(node.hash))) {
        const rolloutId = rec.info.id;
        e.message = `fetching Node ${build.manifest.layers.core.node.version} for ${platform}`;
        this.#fetchNode(build.manifest, platform).then(
          () => this.#advanceOrCatchUp(rolloutId, id),
          (err: unknown) => this.#update(rolloutId, id, (x) => setStage(x, 'failed', `could not fetch Node for ${platform}: ${errText(err)}`, new Date().toISOString())),
        );
        return false;
      }
    }
    rec.sent[id] = Date.now();
    setStage(e, 'queued', 'sent to the machine', at);
    const rolloutId = rec.info.id;
    const version = rec.info.version;
    link.request('update.apply', { manifest: build.manifest, signer }, { timeoutMs: APPLY_TIMEOUT_MS }).then(
      (res) => {
        const state = parseState((res as { state?: unknown } | undefined)?.state, id);
        this.#update(rolloutId, id, (x) => {
          // Progress events may already have moved it on; the answer only says "accepted".
          if (state && state.version === version && x.stage === 'queued') Object.assign(x, state, { machineId: id });
          else if (x.stage === 'queued') x.message = 'accepted';
        });
      },
      (err: unknown) => {
        const code = err instanceof BizziError ? err.code : undefined;
        this.#update(rolloutId, id, (x, r) => {
          const now = new Date().toISOString();
          if (code === 'unsupported') setStage(x, 'skipped', "this machine can't take fleet updates yet; update it by hand once", now);
          else if (code === 'machine_offline' && x.stage === 'queued') {
            delete r.sent[id];
            setStage(x, 'queued', 'offline: updates when it next links', now);
          } else setStage(x, 'failed', errText(err), now);
        });
      },
    );
    return true;
  }

  /** The key a node verifies the manifest with: the hub's, or the publishing device's while it is trusted. */
  #signerFor(m: UpdateManifest): FleetSigningKey | undefined {
    const keyId = m.signature?.keyId;
    if (!keyId) return undefined;
    if (keyId === this.key.keyId) return this.hubKey;
    const d = this.#store.getDevice(keyId);
    if (!d || d.revoked) return undefined;
    return { keyId, publicKey: d.publicKey };
  }

  /** Change one machine's entry in a rollout, save, and move the rollout on. */
  #update(rolloutId: string, machineId: string, fn: (e: MachineUpdateState, rec: RolloutRecord) => void): void {
    if (this.#closed || !this.#store.isOpen) return;
    const rec = this.#store.fleet.getRollout(rolloutId);
    const e = rec?.info.machines.find((x) => x.machineId === machineId);
    if (!rec || !e) return;
    const before = e.stage;
    fn(e, rec);
    this.#save(rec, e.stage === before && e.stage === 'downloading');
    if (rec.info.state === 'running') this.#advance(rolloutId);
  }

  #advanceOrCatchUp(rolloutId: string, machineId: string): void {
    const rec = this.#store.fleet.getRollout(rolloutId);
    if (!rec) return;
    if (rec.info.state === 'running') return this.#advance(rolloutId);
    const e = rec.info.machines.find((x) => x.machineId === machineId);
    if (rec.info.state === 'done' && e && e.stage === 'queued' && !rec.sent[machineId]) {
      this.#send(rec, e);
      this.#save(rec);
    }
  }

  /** A machine's `update.progress` (from its global channel, or the answer to `update.apply`). */
  progress(machineId: string, raw: unknown): void {
    const state = parseState(raw, machineId);
    if (!state) return;
    const rec = this.#store.fleet.listRollouts(50).find((r) => r.info.version === state.version && r.info.machines.some((e) => e.machineId === machineId));
    if (!rec) return;
    this.#update(rec.info.id, machineId, (e) => {
      e.stage = state.stage;
      e.at = state.at;
      if (state.message !== undefined) e.message = state.message;
      else delete e.message;
      if (state.progress) e.progress = state.progress;
      else delete e.progress;
      if (state.log !== undefined) e.log = state.log;
    });
  }

  /** A machine's info changed (its build after a restart): a canary may now be confirmed. */
  machineChanged(machineId: string): void {
    const runs = this.#relay.machineView(machineId)?.build?.version;
    for (const r of this.#store.fleet.listRollouts(50)) {
      const e = r.info.machines.find((x) => x.machineId === machineId);
      if (!e) continue;
      // It got there another way (an app update, a new container image): the rollout's part is done.
      if (runs === r.info.version && e.stage !== 'healthy' && (!r.sent[machineId] || e.stage === 'needs-image' || e.stage === 'needs-shell' || e.stage === 'waiting')) {
        setStage(e, 'healthy', 'runs it', new Date().toISOString());
        this.#save(r);
      }
      if (r.info.state === 'running') this.#advance(r.info.id);
    }
  }

  /** A machine linked: running rollouts may send to it, and a machine behind its track's target catches up. */
  machineOnline(machineId: string): void {
    if (this.#closed || !this.#store.isOpen) return;
    this.machineChanged(machineId);
    const m = this.#relay.machineView(machineId);
    if (!m) return;
    const t = this.#followed(m);
    if (!t || m.build?.version === t.version || modeOf(m) === 'pinned') return;
    // A Fast machine can follow a dev build through dev-fast's target, but the rollout that brings it is dev's.
    const rec = this.#store.fleet.latestRollout(t.track, t.version) ?? (t.track === 'dev-fast' ? this.#store.fleet.latestRollout('dev', t.version) : undefined);
    if (!rec || rec.info.state === 'failed') return;
    if (!rec.info.downgrade && m.build?.version && isNewerBuild(m.build.version, t.version)) return;
    let e = rec.info.machines.find((x) => x.machineId === machineId);
    if (!e) {
      e = initialState(m, t.version, new Date().toISOString());
      rec.info.machines.push(e);
    } else if (e.stage === 'healthy' && !this.#store.fleet.activeRollouts().some((r) => r.info.id !== rec.info.id && r.sent[machineId])) {
      // It took this build once and runs something else now (moved back by hand, or by an older build): again.
      delete rec.sent[machineId];
      setStage(e, 'queued', 'runs another build now; updating again', new Date().toISOString());
    }
    if (e.stage !== 'queued' || rec.sent[machineId]) return;
    if (rec.info.state === 'done') this.#send(rec, e);
    this.#save(rec);
    if (rec.info.state === 'running') this.#advance(rec.info.id);
  }

  /**
   * The track target a machine follows: its track's. A Fast machine follows whichever of dev-fast and dev was
   * set last (a fast build, a hand-started dev rollout, or the mirror's CI build, which also becomes
   * dev-fast's target when it is the newer one).
   */
  #followed(m: MachineInfo): { track: UpdateTrack; version: string } | undefined {
    const targets = this.#store.fleet.targets();
    const own = trackOf(m);
    const options = (own === 'dev-fast' ? (['dev-fast', 'dev'] as const) : [own]).filter((k) => targets[k]);
    const track = options.sort((x, y) => targets[y]!.updatedAt.localeCompare(targets[x]!.updatedAt))[0];
    return track ? { track, version: targets[track]!.version } : undefined;
  }

  /** Time out machines that were sent an update and never came back healthy. */
  tick(now = Date.now()): void {
    if (this.#closed || !this.#store.isOpen) return;
    for (const rec of this.#store.fleet.activeRollouts()) {
      let changed = false;
      for (const e of rec.info.machines) {
        const sent = rec.sent[e.machineId];
        if (!sent || now - sent < this.#stepTimeoutMs || e.stage === 'waiting') continue;
        const secs = Math.round(this.#stepTimeoutMs / 1000);
        if (!TERMINAL.has(e.stage)) {
          setStage(e, 'failed', `no healthy report within ${secs} s`, new Date(now).toISOString());
          changed = true;
        } else if (e.machineId === rec.info.canary && e.stage === 'healthy' && !this.#confirmed(rec, e)) {
          const runs = this.#relay.machineView(e.machineId)?.build?.version ?? 'an unknown build';
          setStage(e, 'failed', `reported healthy but runs ${runs}`, new Date(now).toISOString());
          changed = true;
        }
      }
      if (changed) this.#save(rec);
      if (rec.info.state === 'running') this.#advance(rec.info.id);
    }
  }

  #save(rec: RolloutRecord, soft = false): void {
    this.#store.fleet.putRollout(rec);
    const id = rec.info.id;
    const pending = this.#softEmit.get(id);
    if (soft) {
      // Download progress: at most one rollout.updated a second (the global log is kept and replayed).
      if (pending) return;
      const t = setTimeout(() => {
        this.#softEmit.delete(id);
        const cur = this.#store.isOpen ? this.#store.fleet.getRollout(id) : undefined;
        if (cur) this.#relay.bus.appendGlobal({ type: 'rollout.updated', data: { rollout: cur.info } });
      }, 1000);
      t.unref();
      this.#softEmit.set(id, t);
      return;
    }
    if (pending) {
      clearTimeout(pending);
      this.#softEmit.delete(id);
    }
    this.#relay.bus.appendGlobal({ type: 'rollout.updated', data: { rollout: rec.info } });
  }

  #emitChanged(): void {
    const targets: Record<string, string> = {};
    for (const [track, t] of Object.entries(this.#store.fleet.targets())) targets[track] = t.version;
    this.#relay.bus.appendGlobal({ type: 'updates.changed', data: { targets } });
  }

  // --- disk cap ----------------------------------------------------------------------------------

  /**
   * Keep blobs under the cap. Never dropped: builds that are a track's target or previous target, the build
   * of a rollout still running, a pinned machine's version, and builds younger than an hour (uploads may be
   * under way). Orphan blobs older than an hour go first, then the oldest other builds.
   */
  prune(now = Date.now()): { removedBuilds: string[]; removedBlobs: number } {
    this.blobs.sweepTemp(now, HOUR);
    const keep = new Set<string>();
    for (const t of Object.values(this.#store.fleet.targets())) {
      keep.add(t.version);
      if (t.previous) keep.add(t.previous);
    }
    for (const r of this.#store.fleet.activeRollouts()) keep.add(r.info.version);
    for (const m of this.#relay.listMachines()) {
      if (m.update?.mode !== 'pinned') continue;
      const v = m.update.pinnedVersion ?? m.build?.version;
      if (v) keep.add(v);
    }
    let builds = this.#store.fleet.listBuilds();
    for (const b of builds) if (now - Date.parse(b.publishedAt) < HOUR) keep.add(b.version);
    const refs = (bs: BuildRow[]) => new Set(bs.flatMap((b) => manifestBlobs(b.manifest).map((x) => x.hex)));
    let referenced = refs(builds);
    const sizes = new Map<string, number>();
    let removedBlobs = 0;
    for (const b of this.blobs.list()) {
      if (!referenced.has(b.hex) && now - b.mtimeMs > HOUR) {
        this.blobs.delete(b.hex);
        removedBlobs++;
      } else sizes.set(b.hex, b.size);
    }
    let total = [...sizes.values()].reduce((a, b) => a + b, 0);
    const removedBuilds: string[] = [];
    const candidates = builds.filter((b) => !keep.has(b.version)).sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
    for (const c of candidates) {
      if (total <= this.#maxBytes) break;
      this.#store.fleet.deleteBuild(c.version);
      removedBuilds.push(c.version);
      builds = builds.filter((b) => b.version !== c.version);
      referenced = refs(builds);
      for (const x of manifestBlobs(c.manifest)) {
        const size = sizes.get(x.hex);
        if (size === undefined || referenced.has(x.hex)) continue;
        this.blobs.delete(x.hex);
        sizes.delete(x.hex);
        total -= size;
        removedBlobs++;
      }
    }
    if (removedBuilds.length || removedBlobs) this.#log.log('info', 'pruned update blobs', { removedBuilds, removedBlobs, bytes: total });
    return { removedBuilds, removedBlobs };
  }

  // --- HTTP: /api/updates/blob/<hex> --------------------------------------------------------------

  async serveBlob(req: IncomingMessage, res: ServerResponse, hex: string): Promise<void> {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD' && method !== 'PUT') return send(res, 405, { error: { code: 'bad_request', message: 'use GET or PUT' } });
    if (!BLOB_HEX.test(hex)) return send(res, 400, { error: { code: 'bad_request', message: 'not a sha256 hex digest' } });
    const header = req.headers.authorization;
    const token = typeof header === 'string' && /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : undefined;
    let device: DeviceRow;
    try {
      device = this.#auth.authenticate(token);
    } catch (err) {
      req.resume();
      return send(res, 401, { error: { code: 'unauthorized', message: errText(err) } });
    }
    if (method !== 'PUT') {
      const size = this.blobs.size(hex);
      if (size === undefined) return send(res, 404, { error: { code: 'not_found', message: `no blob sha256:${hex}` } });
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': size,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      });
      if (method === 'HEAD') return void res.end();
      const stream = createReadStream(this.blobs.path(hex));
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    }
    const fail = (status: number, code: string, message: string) => {
      req.resume();
      send(res, status, { error: { code, message } });
    };
    if (!this.canPublish(device)) return fail(403, 'unauthorized', 'only owner devices and machines on the publishers list may upload builds');
    const ref = this.#store.fleet
      .listBuilds()
      .flatMap((b) => manifestBlobs(b.manifest))
      .find((b) => b.hex === hex);
    if (!ref) return fail(404, 'not_found', `sha256:${hex} is not a layer of a published build; call updates.publish first`);
    if (this.blobs.has(hex)) {
      req.resume();
      return send(res, 200, { hash: ref.hash, size: ref.size, existed: true });
    }
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > Math.min(ref.size, this.blobs.maxBlobBytes)) return fail(413, 'bad_request', `the layer is ${ref.size} bytes`);
    try {
      const size = await this.blobs.put(hex, req, ref.size);
      this.#log.log('info', 'blob uploaded', { hash: ref.hash, size, layer: ref.layer, platform: ref.platform, by: device.id });
      send(res, 200, { hash: ref.hash, size });
    } catch (err) {
      const status = err instanceof BlobTooLargeError ? 413 : err instanceof BizziError ? 400 : 500;
      if (status === 500) this.#log.log('error', 'blob upload failed', { hash: ref.hash, err });
      return fail(status, err instanceof BizziError ? err.code : 'internal', errText(err));
    }
    this.prune();
  }

  // --- the CI mirror -----------------------------------------------------------------------------

  /** One poll: mirror the newest pre-release (track dev) and release (stable) that carry a fleet manifest. */
  mirrorOnce(): Promise<string[]> {
    this.#mirroring ??= this.#mirror().finally(() => {
      this.#mirroring = undefined;
    });
    return this.#mirroring;
  }

  async #mirror(): Promise<string[]> {
    const releases = await this.github.releases();
    const done = new Set<string>(JSON.parse(this.#store.getMeta(MIRRORED_META) ?? '[]') as string[]);
    const hasManifest = (r: Release) => r.assets.some((a) => (FLEET_MANIFEST_ASSETS as readonly string[]).includes(a.name));
    const out: string[] = [];
    const picks: [Release | undefined, UpdateTrack][] = [
      [releases.find((r) => r.prerelease && hasManifest(r)), 'dev'],
      [releases.find((r) => !r.prerelease && hasManifest(r)), 'stable'],
    ];
    for (const [release, track] of picks) {
      if (!release || done.has(release.tag_name) || this.#closed) continue;
      try {
        out.push(await this.#mirrorRelease(release, track));
        done.add(release.tag_name);
        this.#store.setMeta(MIRRORED_META, JSON.stringify([...done].slice(-200)));
      } catch (err) {
        this.#log.log('warn', 'could not mirror a release', { tag: release.tag_name, err: errText(err) });
      }
    }
    return out;
  }

  async #mirrorRelease(release: Release, track: UpdateTrack): Promise<string> {
    const asset = (name: string) => release.assets.find((a) => a.name === name);
    const sumsAsset = asset('SHA256SUMS.txt');
    if (!sumsAsset) throw new Error('the release has no SHA256SUMS.txt');
    const sums = parseSums(await this.github.text(sumsAsset.browser_download_url));
    const mAsset = FLEET_MANIFEST_ASSETS.map(asset).find((a) => a !== undefined)!;
    const raw = Buffer.from(await (await this.github.download(mAsset.browser_download_url, 4 * 1024 * 1024)).arrayBuffer());
    if (createHash('sha256').update(raw).digest('hex') !== sums.get(mAsset.name)) throw new Error(`${mAsset.name} doesn't match SHA256SUMS.txt`);
    const manifest = validateManifest(JSON.parse(raw.toString('utf8')));
    if (manifest.provenance.source !== 'ci') throw new Error(`${mAsset.name} is not a CI build`);
    if (release.tag_name.replace(/^v/, '') !== manifest.version) throw new Error(`${mAsset.name} is ${manifest.version}, the release is ${release.tag_name}`);

    const machines = this.#relay.listMachines();
    const platforms = new Set(machines.map((m) => m.build?.platform).filter((p): p is NonNullable<typeof p> => !!p));
    const shells = this.#o.mirror?.shells ?? 'fleet';
    const shellPlatforms = new Set(machines.filter((m) => m.build?.shellVersion !== undefined && m.build.platform).map((m) => m.build!.platform!));
    for (const b of manifestBlobs(manifest)) {
      if (this.blobs.has(b.hex)) continue;
      if (b.layer === 'node') {
        if (b.platform && platforms.has(b.platform as never)) await this.#fetchNode(manifest, b.platform, { release, sums });
        continue;
      }
      if (b.layer === 'shell' && (shells === 'none' || (shells === 'fleet' && !shellPlatforms.has(b.platform as never)))) continue;
      const name = b.layer === 'shell' ? b.file! : `fleet-${b.hex}`;
      const a = asset(name);
      if (!a) throw new Error(`the release has no ${name}`);
      if (sums.get(name) !== b.hex) throw new Error(`${name} doesn't match SHA256SUMS.txt`);
      const res = await this.github.download(a.browser_download_url, b.size);
      await this.blobs.put(b.hex, res.body as unknown as AsyncIterable<Uint8Array>, b.size);
    }

    const stored: UpdateManifest = { ...manifest, provenance: { ...manifest.provenance, release: manifest.provenance.release ?? release.tag_name } };
    const signed = signManifest(stored, this.key.keyId, this.key.privateKey);
    const build: BuildRow = {
      version: signed.version,
      commit: signed.commit,
      source: 'ci',
      publishedAt: new Date().toISOString(),
      publishedBy: this.key.keyId,
      manifest: signed,
    };
    this.#store.fleet.putBuild(build);
    this.#log.log('info', 'mirrored a release', { tag: release.tag_name, track });
    if (track !== 'dev') {
      this.startRollout(build, track, {});
    } else if (await this.#ciBuildIsNewer(build)) {
      // Dev + Fast machines take it too: the same commit as their fast build brings them the shell (§3.2), a
      // later one everything merged since (a merge nobody published). It is dev-fast's target from now on.
      this.startRollout(build, 'dev', {});
      this.#store.fleet.setTarget('dev-fast', build.version, new Date().toISOString());
      this.#emitChanged();
    } else {
      // Their fast build is newer than this CI build: leave them on it.
      const plain = this.#relay.listMachines().filter((m) => trackOf(m) === 'dev').map((m) => m.id);
      this.startRollout(build, 'dev', { machineIds: plain });
    }
    this.prune();
    return build.version;
  }

  /** Whether a CI dev build should become the `dev-fast` target: it is at or after that target's commit. */
  async #ciBuildIsNewer(build: BuildRow): Promise<boolean> {
    const fast = this.#store.fleet.targets()['dev-fast'];
    const fb = fast ? this.#store.fleet.getBuild(fast.version) : undefined;
    if (!fb || fb.source !== 'fast' || fb.commit === build.commit) return true;
    try {
      return await (this.#o.commitAtOrAfter ?? ((base: string, head: string) => this.github.commitAtOrAfter(base, head)))(fb.commit, build.commit);
    } catch (err) {
      this.#log.log('warn', 'could not compare commits; dev-fast keeps its build', { fast: fb.version, ci: build.version, err: errText(err) });
      return false;
    }
  }

  /** The official Node archive for `platform`: from the release when it carries it, else nodejs.org; hash-checked both ways. */
  #fetchNode(m: UpdateManifest, platform: string, from?: { release: Release; sums: Map<string, string> }): Promise<void> {
    const ref = m.layers.core.node.dists[platform];
    if (!ref) return Promise.reject(new Error(`the build has no Node for ${platform}`));
    const hex = blobHex(ref.hash);
    if (this.blobs.has(hex)) return Promise.resolve();
    const running = this.#fetching.get(hex);
    if (running) return running;
    const job = (async () => {
      const version = m.layers.core.node.version.replace(/^v/, '');
      const file = nodeDistFile(version, platform);
      const asset = from?.release.assets.find((a) => a.name === file);
      let url: string;
      if (asset && from?.sums.get(file) === hex) url = asset.browser_download_url;
      else {
        const shas = parseSums(await this.github.text(`${this.#nodeBase}/v${version}/SHASUMS256.txt`));
        if (shas.get(file) !== hex) throw new Error(`${file} in the build doesn't match nodejs.org's SHASUMS256.txt`);
        url = `${this.#nodeBase}/v${version}/${file}`;
      }
      const res = await this.github.download(url, ref.size);
      await this.blobs.put(hex, res.body as unknown as AsyncIterable<Uint8Array>, ref.size);
      this.#log.log('info', 'fetched a Node archive', { file, size: ref.size });
    })().finally(() => this.#fetching.delete(hex));
    this.#fetching.set(hex, job);
    return job;
  }
}

function publicBuild(b: BuildRow): FleetBuildInfo {
  const { machineId: _m, ...info } = b;
  return info;
}

function defaultTrack(b: BuildRow): UpdateTrack {
  if (b.source === 'fast') return 'dev-fast';
  return b.version.includes('-') ? 'dev' : 'stable';
}

/** The rollout track a machine is on: dev + Fast (mode `now`) takes the fast builds (`dev-fast`). */
function trackOf(m: MachineInfo | undefined): UpdateTrack {
  return effectiveTrack(m?.update);
}

/**
 * Whether a rollout on `track` includes the machine: dev rollouts reach every dev machine, Fast ones too (the
 * mirror leaves those out when their fast build is newer); dev-fast ones only dev + Fast; stable ones stable.
 */
function inTrack(m: MachineInfo, track: UpdateTrack): boolean {
  const t = trackOf(m);
  return track === 'dev' ? t === 'dev' || t === 'dev-fast' : t === track;
}

function modeOf(m: MachineInfo | undefined): 'now' | 'ask' | 'pinned' {
  return m?.update?.mode ?? DEFAULT_UPDATE_PREFS.mode;
}

function initialState(m: MachineInfo, version: string, at: string, downgrade = false): MachineUpdateState {
  const s: MachineUpdateState = { machineId: m.id, version, stage: 'queued', at };
  if (modeOf(m) === 'pinned') return { ...s, stage: 'skipped', message: 'pinned' };
  if (m.build?.version === version) return { ...s, stage: 'skipped', message: 'already runs it' };
  if (!downgrade && m.build?.version && isNewerBuild(m.build.version, version)) return { ...s, stage: 'skipped', message: `runs a newer build (${m.build.version})` };
  if (!m.online) s.message = 'offline: updates when it next links';
  return s;
}

function setStage(e: MachineUpdateState, stage: UpdateStage, message: string | undefined, at: string): void {
  e.stage = stage;
  e.at = at;
  if (message) e.message = message;
  else delete e.message;
  delete e.progress;
}

/** A MachineUpdateState from a node, with `machineId` forced to the machine it came from. */
export function parseState(v: unknown, machineId: string): MachineUpdateState | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const s = v as Partial<MachineUpdateState>;
  if (typeof s.version !== 'string' || typeof s.stage !== 'string' || !STAGES.has(s.stage)) return undefined;
  const out: MachineUpdateState = { machineId, version: s.version, stage: s.stage, at: typeof s.at === 'string' ? s.at : new Date().toISOString() };
  if (typeof s.message === 'string') out.message = s.message.slice(0, 2000);
  if (s.progress && typeof s.progress.done === 'number' && typeof s.progress.total === 'number') out.progress = { done: s.progress.done, total: s.progress.total };
  if (typeof s.log === 'string') out.log = s.log.slice(-20_000);
  return out;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}
