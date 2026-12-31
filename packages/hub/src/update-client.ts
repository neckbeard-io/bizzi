// The node side of fleet updates (docs/fleet-updates.md §5, §6): what a machine does with `update.apply` from
// its hub.
//
// 1. Accept: check the manifest's shape and its Ed25519 signature with the key the hub sends (`signer`), check
//    the build fits this machine (platform, container image level, desktop shell API level), answer at once
//    with `{ state }`. `unsupported` (an install that can't switch cores) makes the hub skip the machine.
// 2. Download the machine's layers from the hub (`GET /api/updates/blob/<hex>`, the node's bearer token),
//    each checked against its sha256 and size, into `<dataDir>/updates/blobs/` (layers already there are
//    reused: deps while the lockfile is unchanged, Node while its version is).
// 3. Stage the core (`installer.stage` + assembleCore), wait for a moment with no turn running (up to
//    `idleWaitMs`), make the new core the next one to start (`installer.switchTo`), drain, and restart: the
//    usual shutdown, so cut-off turns continue on the new core.
// 4. On the next start (`start()`): the new core waits up to 60 s from its start for the hub link (which
//    carries its MachineInfo.build) and reports `healthy`; otherwise it reports `rolled-back` and goes back
//    (`installer.rollback`). A previous core that comes back after a fallback reports `rolled-back` with the
//    failed core's output.
//
// Progress goes out as `update.progress` on the node's global channel (the hub folds it into the rollout);
// the last state is kept in `<dataDir>/updates/client.json` for `update.status` and across the restart.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { BizziNode, CoreInstaller, UiLayerTarget } from '@bizzi/core';
import { assembleCore, BUILD_STAMP_FILE, fleetCoreId } from '@bizzi/core';
import {
  BizziError,
  DEFAULT_UPDATE_PREFS,
  FLEET_POLICY_FILE,
  GLOBAL_CHANNEL,
  type FleetPolicy,
  blobHex,
  type BlobRef,
  type FleetSigningKey,
  type Logger,
  type MachineUpdateState,
  type PlatformKey,
  type UpdateManifest,
  type UpdateStage,
} from '@bizzi/protocol';
import { validateManifest, verifyManifest } from './fleet-manifest.ts';
import { nullLogger } from './util.ts';

/** Where to download from: the hub's HTTP base and a fresh node token. */
export interface UpdateHubAccess {
  base: string;
  token(): Promise<string>;
}

export interface UpdateClientOptions {
  node: BizziNode;
  dataDir: string;
  /** How this install switches cores, or why it can't. */
  installer: CoreInstaller | { unsupported: string };
  /** The hub to download from; undefined while there is none. */
  hub: () => UpdateHubAccess | undefined;
  /** Resolves once the hub link is up (the hub then has this core's MachineInfo.build). */
  waitLinked: (timeoutMs: number) => Promise<void>;
  /** Stop this process (shutdown as usual) and exit with `code`. Called after draining. */
  restart: (code: number) => Promise<void> | void;
  logger?: Logger;
  fetch?: typeof fetch;
  /**
   * Wait this long for a moment with no turn running before draining anyway (default 7 min). Messages are
   * still accepted meanwhile. Turns waiting for the user's answer don't count.
   */
  idleWaitMs?: number;
  /**
   * How long the drain lets running turns finish; the rest are cut off and continue (default 5 s). No message
   * is accepted while draining, so it is short: the time for turns to finish is `idleWaitMs`.
   */
  drainMs?: number;
  /** A new core must be linked within this long of its start (default 60 s, §5.1). */
  healthTimeoutMs?: number;
  /** How long this process has run (default process.uptime()). */
  uptimeMs?: () => number;
  /**
   * Containers update by image only (§6.3): the core is never swapped inside one, so the image tag and the
   * running version always match. Set, every CI build is handed to this (bizzi-updater pulls the release's
   * image and recreates the containers) and answered `needs-image` with its message; fast builds are skipped.
   */
  requestImageUpdate?: (m: UpdateManifest) => Promise<string | undefined>;
  /** Desktop: the app's ui layers. The build's ui is staged with the core and switched to once the new core is linked. */
  uiLayer?: UiLayerTarget;
  /** How long to wait for the app to switch to the new ui and keep it (default 30 s; its own trial is 20 s). */
  uiActivateMs?: number;
}

/** What survives a restart (`<dataDir>/updates/client.json`). */
interface Persisted {
  state: MachineUpdateState;
  manifest?: UpdateManifest;
  coreId?: string;
  fromVersion?: string;
  /** The switch was requested: the next start is the new core, or the old one after a fallback. */
  switched?: boolean;
  /** The ui needs a newer shell: the core updated, the ui stays (§6.1). */
  coreOnly?: boolean;
}

interface Job {
  version: string;
  abort: AbortController;
  phase: UpdateStage;
}

const ACTIVE: ReadonlySet<UpdateStage> = new Set<UpdateStage>(['queued', 'downloading', 'staged', 'draining', 'restarting']);

export class UpdateClient {
  readonly #o: UpdateClientOptions;
  readonly #log: Logger;
  readonly #dir: string;
  readonly #file: string;
  #job: Job | undefined;
  #persisted: Persisted | undefined;
  #lastSoft = 0;
  #closed = false;
  #onFleetHub = false;
  #unwatch: (() => void) | undefined;

  constructor(o: UpdateClientOptions) {
    this.#o = o;
    this.#log = (o.logger ?? o.node.logger ?? nullLogger).child({ component: 'update-client' });
    this.#dir = join(o.dataDir, 'updates');
    this.#file = join(this.#dir, 'client.json');
    this.#persisted = this.#load();
  }

  get #installer(): CoreInstaller | undefined {
    const i = this.#o.installer;
    return 'stage' in i ? i : undefined;
  }

  /** `update.status`: the current or last update. */
  status(): { state: MachineUpdateState | null } {
    return { state: this.#persisted?.state ?? null };
  }

  /** `update.apply` / `update.status` from the hub link. */
  async handle(method: string, params: unknown): Promise<unknown> {
    if (method === 'update.status') return this.status();
    if (method === 'update.apply') return this.apply(params);
    throw new BizziError('unsupported', `unknown method ${method}`);
  }

  close(): void {
    this.#closed = true;
    this.#job?.abort.abort();
    this.#unwatch?.();
  }

  // --- the desktop app's policy ------------------------------------------------------------------

  /**
   * The hub link was welcomed (or there is no hub): on a hub that runs fleet updates, keep
   * `<dataDir>/updates/policy.json` current so the desktop app's own updater follows the hub (§6.1); off
   * one, remove it so the app updates from GitHub again.
   */
  hubLinked(fleet: boolean): void {
    this.#onFleetHub = fleet;
    if (fleet && !this.#unwatch) {
      this.#unwatch = this.#o.node.bus.on(GLOBAL_CHANNEL, (ev) => {
        if (ev.type === 'machine.updated' && this.#onFleetHub) this.#writePolicy();
      });
    }
    if (fleet) this.#writePolicy();
    else rmSync(join(this.#o.dataDir, FLEET_POLICY_FILE), { force: true });
  }

  #writePolicy(): void {
    const m = this.#o.node.machine;
    const prefs = m.update ?? DEFAULT_UPDATE_PREFS;
    const policy: FleetPolicy = { track: prefs.track, mode: prefs.mode, updatedAt: new Date().toISOString() };
    if (prefs.pinnedVersion) policy.pinnedVersion = prefs.pinnedVersion;
    if (m.build?.version) policy.coreVersion = m.build.version;
    if (m.build?.source) policy.coreSource = m.build.source;
    const file = join(this.#o.dataDir, FLEET_POLICY_FILE);
    try {
      mkdirSync(join(file, '..'), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(policy, null, 2));
      renameSync(tmp, file);
    } catch (err) {
      this.#log.log('warn', 'could not write the update policy', { err: errText(err) });
    }
  }

  // --- applying ----------------------------------------------------------------------------------

  async apply(params: unknown): Promise<{ state: MachineUpdateState }> {
    const p = (params && typeof params === 'object' ? params : {}) as { manifest?: unknown; signer?: unknown };
    const manifest = validateManifest(p.manifest);
    const version = manifest.version;
    const signer = p.signer as Partial<FleetSigningKey> | undefined;
    const refuse = (msg: string): never => {
      this.#set({ state: this.#state(version, 'failed', msg) });
      throw new BizziError('unauthorized', msg);
    };
    if (!signer || typeof signer.keyId !== 'string' || typeof signer.publicKey?.x !== 'string') refuse('no key to check the build with (signer)');
    if (manifest.signature?.keyId !== signer!.keyId) refuse(`the build is signed by ${manifest.signature?.keyId ?? 'nobody'}, not by ${signer!.keyId}`);
    if (!verifyManifest(manifest, signer!.publicKey!)) refuse("the build's signature doesn't verify");

    const build = this.#o.node.machine.build;
    if (build?.version === version) return this.#answer({ state: this.#state(version, 'healthy', 'already runs it') });

    if (this.#o.requestImageUpdate) {
      if (manifest.provenance.source !== 'ci') {
        return this.#answer({ state: this.#state(version, 'skipped', 'containers update by image; this one takes the next CI build') });
      }
      const fallback = `needs the ${version} image: BIZZI_TAG=${version} docker compose pull && docker compose up -d`;
      const message = (await this.#o.requestImageUpdate(manifest).catch((err: unknown) => `${fallback} (${errText(err)})`)) ?? fallback;
      return this.#answer({ state: this.#state(version, 'needs-image', message) });
    }

    const installer = this.#installer;
    if (!installer) throw new BizziError('unsupported', (this.#o.installer as { unsupported: string }).unsupported);
    const why = installer.unsupported();
    if (why) throw new BizziError('unsupported', why);

    const job = this.#job;
    if (job) {
      if (job.version === version) return { state: this.#persisted!.state };
      if (job.phase === 'draining' || job.phase === 'restarting') throw new BizziError('conflict', `already restarting onto ${job.version}`);
      this.#log.log('info', 'a newer update replaces the one in progress', { from: job.version, to: version });
      job.abort.abort();
      this.#job = undefined;
    }

    const platform = build?.platform;
    const coreId = platform ? fleetCoreId(manifest, platform) : undefined;
    if (!platform || !coreId) return this.#answer({ state: this.#state(version, 'failed', `the build has no core for ${platform ?? 'this platform'}`) });

    const coreOnly = installer.kind === 'desktop' && (build?.shellApi ?? 0) < manifest.shellApi;

    // The same core under another name (the CI release of the commit a fast build already brought, or a
    // release that only changes the ui): no restart. With a new ui too, #run brings that first.
    if (this.#runsCore(installer, coreId) && !this.#newUi(installer, manifest, coreOnly) && this.#renameCore(installer, coreId, manifest)) {
      return this.#answer({ state: this.#state(version, 'healthy', 'already runs this core') });
    }

    const next: Job = { version, abort: new AbortController(), phase: 'queued' };
    this.#job = next;
    const state = this.#state(version, 'queued', coreOnly ? `the ui needs a newer app (shell API ${manifest.shellApi}); updating the core only` : undefined);
    this.#set({ state, manifest, coreId, ...(build?.version ? { fromVersion: build.version } : {}), ...(coreOnly ? { coreOnly } : {}) });
    void this.#run(next, installer, manifest, platform, coreId, coreOnly);
    return { state };
  }

  #runsCore(installer: CoreInstaller, coreId: string): boolean {
    return installer.runningCoreId() === coreId && installer.isStaged(coreId);
  }

  /** The app's ui layers, when the build has a ui the app can show and doesn't already. */
  #newUi(installer: CoreInstaller, m: UpdateManifest, coreOnly: boolean): UiLayerTarget | undefined {
    const uiLayer = installer.kind === 'desktop' && !coreOnly ? this.#o.uiLayer : undefined;
    return uiLayer && !uiLayer.isActive(blobHex(m.layers.ui.hash)) ? uiLayer : undefined;
  }

  /** Give the running core the build's name, so the hub and the app see that version. False when it can't. */
  #renameCore(installer: CoreInstaller, coreId: string, m: UpdateManifest): boolean {
    const build = this.#o.node.machine.build;
    if (!build) return false;
    const stampFile = join(installer.root, coreId, 'core', BUILD_STAMP_FILE);
    const name = { version: m.version, commit: m.commit, source: m.provenance.source };
    try {
      const stamp = JSON.parse(readFileSync(stampFile, 'utf8')) as Record<string, unknown>;
      writeFileSync(stampFile, JSON.stringify({ ...stamp, ...name }, null, 2) + '\n');
      this.#o.node.setBuild({ ...build, ...name });
      if (this.#onFleetHub) this.#writePolicy();
      return true;
    } catch (err) {
      this.#log.log('warn', 'could not rename the running core; switching as usual', { err: errText(err) });
      return false;
    }
  }

  async #run(job: Job, installer: CoreInstaller, m: UpdateManifest, platform: PlatformKey, coreId: string, coreOnly: boolean): Promise<void> {
    const live = () => this.#job === job && !job.abort.signal.aborted && !this.#closed;
    const stage = (s: UpdateStage, message?: string, extra: Partial<MachineUpdateState> = {}) => {
      if (!live()) return;
      job.phase = s;
      this.#set({ ...this.#persisted!, state: this.#state(m.version, s, message, extra) });
    };
    try {
      // ---- download
      const refs: BlobRef[] = [];
      if (!installer.isStaged(coreId)) refs.push(m.layers.core.src, m.layers.core.deps[platform]!, m.layers.core.node.dists[platform]!);
      const uiLayer = installer.kind === 'desktop' && !coreOnly ? this.#o.uiLayer : undefined;
      const ui = uiLayer && !uiLayer.isStaged(blobHex(m.layers.ui.hash)) ? m.layers.ui : undefined;
      if (ui) refs.push(ui);
      // Deps and Node stay cached when this build doesn't need them unpacked again: the next one may.
      const cached = [m.layers.core.deps[platform], m.layers.core.node.dists[platform]].filter((r) => r !== undefined);
      this.#prune(new Set([...refs, ...cached].map((r) => blobHex(r.hash))));
      const total = refs.reduce((n, r) => n + r.size, 0);
      let done = 0;
      stage('downloading', undefined, { progress: { done, total } });
      const files = new Map<string, string>();
      for (const ref of refs) {
        files.set(ref.hash, await this.#download(ref, job.abort.signal, (n) => {
          done += n;
          if (!live()) return;
          const now = Date.now();
          if (now - this.#lastSoft < 1000 && done < total) return;
          this.#lastSoft = now;
          stage('downloading', undefined, { progress: { done, total } });
        }));
      }
      if (!live()) return;

      // ---- stage
      if (!installer.isStaged(coreId)) {
        await installer.stage(coreId, (dir) =>
          assembleCore(dir, {
            src: files.get(m.layers.core.src.hash)!,
            deps: files.get(m.layers.core.deps[platform]!.hash)!,
            node: files.get(m.layers.core.node.dists[platform]!.hash)!,
            platform,
            version: m.version,
            commit: m.commit,
            source: m.provenance.source,
            coreId,
          }),
        );
      }
      if (ui && uiLayer) await uiLayer.stage(blobHex(ui.hash), files.get(ui.hash)!, m.shellApi);
      if (!live()) return;
      stage('staged');

      // ---- only the ui is new: show it, no restart
      if (this.#runsCore(installer, coreId) && this.#renameCore(installer, coreId, m)) {
        const uiNote = await this.#showUi(installer, m);
        if (!live()) return;
        this.#job = undefined;
        this.#set({ state: this.#state(m.version, 'healthy', uiNote) });
        this.#log.log('info', 'updated without a restart', { version: m.version });
        return;
      }

      // ---- restart at a safe point
      const blocked = installer.restartBlocked();
      if (blocked) {
        installer.switchTo(coreId, `fleet update to ${m.version}`);
        this.#set({ ...this.#persisted!, switched: true, state: this.#state(m.version, 'staged', blocked) });
        this.#job = undefined;
        return;
      }
      const sessions = this.#o.node.sessions;
      const idleUntil = Date.now() + (this.#o.idleWaitMs ?? 7 * 60_000);
      if (sessions.workingTurns() > 0) stage('staged', 'waiting for running turns to finish');
      while (sessions.workingTurns() > 0 && Date.now() < idleUntil && live()) await sleep(250);
      if (!live()) return;
      const code = installer.switchTo(coreId, `fleet update to ${m.version}`);
      job.phase = 'draining';
      this.#set({ ...this.#persisted!, switched: true, state: this.#state(m.version, 'draining') });
      const drained = await this.#o.node.drain(this.#o.drainMs ?? 5_000);
      if (!drained) this.#log.log('warn', 'drain timed out; running turns continue on the new core', { activeTurns: sessions.activeTurns() });
      job.phase = 'restarting';
      this.#set({ ...this.#persisted!, state: this.#state(m.version, 'restarting') });
      this.#log.log('info', 'restarting onto the update', { version: m.version, coreId, exitCode: code });
      this.#job = undefined;
      await this.#o.restart(code);
    } catch (err) {
      if (!live()) return;
      this.#log.log('warn', 'update failed', { version: m.version, err: errText(err) });
      this.#job = undefined;
      this.#set({ ...this.#persisted!, switched: false, state: this.#state(m.version, 'failed', errText(err)) });
    }
  }

  /** Download one layer into the cache (or reuse it), checking size and sha256. Returns its path. */
  async #download(ref: BlobRef, signal: AbortSignal, onBytes: (n: number) => void): Promise<string> {
    const hex = blobHex(ref.hash);
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new BizziError('bad_request', `bad layer hash ${ref.hash}`);
    const blobs = join(this.#dir, 'blobs');
    const path = join(blobs, hex);
    if (existsSync(path) && statSync(path).size === ref.size) {
      onBytes(ref.size);
      return path;
    }
    const hub = this.#o.hub();
    if (!hub) throw new BizziError('machine_offline', 'not linked to a hub');
    const f = this.#o.fetch ?? fetch;
    const res = await f(`${hub.base}/api/updates/blob/${hex}`, { headers: { authorization: `Bearer ${await hub.token()}` }, signal });
    if (!res.ok || !res.body) throw new BizziError('internal', `downloading layer ${hex.slice(0, 12)} failed: HTTP ${res.status}`);
    mkdirSync(blobs, { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    const fd = openSync(tmp, 'w', 0o600);
    const h = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > ref.size) throw new BizziError('bad_request', `layer ${hex.slice(0, 12)} is larger than the build says (${ref.size} bytes)`);
        h.update(chunk);
        let off = 0;
        while (off < chunk.length) off += writeSync(fd, chunk, off);
        onBytes(chunk.length);
      }
    } catch (err) {
      closeSync(fd);
      rmSync(tmp, { force: true });
      throw err;
    }
    closeSync(fd);
    const got = h.digest('hex');
    if (size !== ref.size || got !== hex) {
      rmSync(tmp, { force: true });
      throw new BizziError('bad_request', `layer ${hex.slice(0, 12)} doesn't match its hash (got ${size} bytes, sha256 ${got.slice(0, 12)})`);
    }
    renameSync(tmp, path);
    return path;
  }

  /** Drop cached layers a new build doesn't use. */
  #prune(keep: ReadonlySet<string>): void {
    const blobs = join(this.#dir, 'blobs');
    let names: string[] = [];
    try {
      names = readdirSync(blobs);
    } catch {
      return;
    }
    for (const n of names) if (!keep.has(n.split('.tmp-')[0]!)) rmSync(join(blobs, n), { force: true });
  }

  // --- after the restart ---------------------------------------------------------------------------

  /** Call once the node is up and its hub link started: finishes an update the last process began. */
  async start(): Promise<void> {
    const p = this.#persisted;
    if (!p || !ACTIVE.has(p.state.stage)) return;
    const version = p.state.version;
    if (!p.switched) {
      this.#set({ ...p, state: this.#state(version, 'failed', 'bizzi restarted before the update was staged; it will be sent again') });
      return;
    }
    const installer = this.#installer;
    const running = this.#o.node.machine.build?.version;
    if (running !== version) {
      // The previous core is back: the supervisor, the app or the wrapper fell back from the new one.
      const f = p.coreId ? installer?.failure(p.coreId) : undefined;
      this.#set({
        ...p,
        switched: false,
        state: this.#state(version, 'rolled-back', f?.reason ?? `the new core didn't come up; back on ${running ?? 'the previous build'}`, f?.output ? { log: f.output } : {}),
      });
      return;
    }
    const budget = Math.max(1000, (this.#o.healthTimeoutMs ?? 60_000) - (this.#o.uptimeMs?.() ?? process.uptime() * 1000));
    try {
      await this.#o.waitLinked(budget);
    } catch (err) {
      if (this.#closed) return;
      const msg = `not linked to the hub within ${Math.round((this.#o.healthTimeoutMs ?? 60_000) / 1000)} s (${errText(err)}); going back`;
      this.#log.log('warn', 'the new core is not healthy; rolling back', { version, err: errText(err) });
      this.#set({ ...p, switched: false, state: this.#state(version, 'rolled-back', msg) });
      if (installer && p.coreId) await this.#o.restart(installer.rollback(p.coreId));
      return;
    }
    if (installer && p.coreId) {
      try {
        installer.confirm(p.coreId);
      } catch (err) {
        this.#log.log('warn', 'could not tidy up after the update', { err: errText(err) });
      }
    }
    const done: Persisted = { ...p, switched: false };
    if (p.coreOnly) {
      this.#set({ ...done, state: this.#state(version, 'needs-shell', `core updated to ${version}; its ui needs a newer bizzi app`) });
      return;
    }
    // The core is in; the ui follows. A ui that doesn't load is the app's to fall back from (to its
    // bundled ui), so it doesn't undo the update: it shows in the message.
    const uiNote = installer && p.manifest ? await this.#showUi(installer, p.manifest) : undefined;
    if (this.#closed) return;
    this.#set({ ...done, state: this.#state(version, 'healthy', uiNote) });
    this.#log.log('info', 'updated', { version, from: p.fromVersion });
  }

  /** Have the app switch to the build's staged ui. Returns what to say when it didn't. */
  async #showUi(installer: CoreInstaller, m: UpdateManifest): Promise<string | undefined> {
    const id = blobHex(m.layers.ui.hash);
    const uiLayer = installer.kind === 'desktop' ? this.#o.uiLayer : undefined;
    if (!uiLayer?.isStaged(id)) return undefined;
    try {
      const r = await uiLayer.activate(id, this.#o.uiActivateMs ?? 30_000);
      if (this.#closed) return undefined;
      this.#log.log(r.outcome === 'failed' ? 'warn' : 'info', 'ui layer', { version: m.version, ...r });
      if (r.outcome === 'failed') return `the new ui didn't load (${r.reason}); the app shows its own`;
      if (r.outcome === 'held') return `the app is updating itself to ${r.version}, which brings the new ui`;
      return r.outcome === 'pending' ? 'the new ui shows when the app next opens' : undefined;
    } catch (err) {
      this.#log.log('warn', 'could not activate the ui layer', { err: errText(err) });
      return `could not switch to the new ui: ${errText(err)}`;
    }
  }

  // --- state ---------------------------------------------------------------------------------------

  #state(version: string, stage: UpdateStage, message?: string, extra: Partial<MachineUpdateState> = {}): MachineUpdateState {
    const s: MachineUpdateState = { machineId: this.#o.node.machine.id, version, stage, at: new Date().toISOString(), ...extra };
    if (message) s.message = message;
    return s;
  }

  #answer(p: Persisted): { state: MachineUpdateState } {
    this.#set(p);
    return { state: p.state };
  }

  /** Keep `p` (memory and disk) and report its state on the global channel. */
  #set(p: Persisted): void {
    this.#persisted = p;
    try {
      mkdirSync(this.#dir, { recursive: true });
      const tmp = `${this.#file}.tmp-${process.pid}`;
      const fd = openSync(tmp, 'w', 0o600);
      writeSync(fd, JSON.stringify(p) + '\n');
      closeSync(fd);
      renameSync(tmp, this.#file);
    } catch (err) {
      this.#log.log('warn', 'could not save the update state', { err: errText(err) });
    }
    try {
      this.#o.node.bus.append(GLOBAL_CHANNEL, { type: 'update.progress', data: { state: p.state } });
    } catch {
      // the node is closing
    }
  }

  #load(): Persisted | undefined {
    try {
      const p = JSON.parse(readFileSync(this.#file, 'utf8')) as Persisted;
      return p && p.state && typeof p.state.version === 'string' && typeof p.state.stage === 'string' ? p : undefined;
    } catch {
      return undefined;
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
