// The updater itself: which containers it manages (the compose project's hub and node services), their
// status, and image updates: pull every image first, then recreate service by service (node before hub),
// wait until healthy, and put the old container back if the new one isn't.

import { randomBytes } from 'node:crypto';
import {
  DEFAULT_SERVICES,
  IMAGE_LEVEL_LABEL,
  IMAGE_VERSION_LABEL,
  TAG_PATTERN,
  type AvailableImages,
  type ContainerHealth,
  type ImageInfo,
  type ManagedContainer,
  type ServiceUpdate,
  type UpdateOperation,
  type UpdateRequest,
  type UpdaterStatus,
} from './api.ts';
import { DockerError, type ContainerInspect, type ContainerSummary, type Docker, type ImageInspect } from './docker.ts';
import { COMPOSE_IMAGE_LABEL, buildCreateSpec } from './recreate.ts';
import { compareVersions, newerVersionTags, parseImageRef, parseLevel, type Registry } from './registry.ts';

/**
 * Tag that keeps the image a container ran before an update (one per repository). Pulling moves the track tag,
 * and on the containerd store an image without a tag can disappear even while a container still uses it. A
 * rollback points the track tag back at it, so a later `docker compose up -d` doesn't start the failed image.
 */
export const KEEP_TAG = 'bizzi-previous';
/** Name an old container gets while its replacement starts; renamed back on rollback, removed on success. */
export const PREVIOUS_SUFFIX = '_bizzi-previous';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
const ONEOFF_LABEL = 'com.docker.compose.oneoff';
const KEEP_OPERATIONS = 20;

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
/** Structurally the `Logger` of @bizzi/protocol, so the sidecar needs no other package. */
export interface UpdaterLogger {
  log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void;
}

export class RequestError extends Error {
  readonly code: 'bad-request' | 'busy';
  constructor(code: 'bad-request' | 'busy', message: string) {
    super(message);
    this.code = code;
  }
}

export interface UpdaterOptions {
  docker: Docker;
  /** null: don't ask registries (status then has no `available`). */
  registry: Registry | null;
  project: string;
  services?: readonly string[];
  /** The tag the compose file names, for containers that already run a version tag (see `trackTagOf`). */
  trackTag?: string;
  version?: string;
  logger?: UpdaterLogger;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  /** A container without a healthcheck counts as healthy once it has run this long without restarting. */
  settleMs?: number;
  registryCacheMs?: number;
  now?: () => number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const containerName = (c: { Names?: string[]; Name?: string }) => (c.Name ?? c.Names?.[0] ?? '').replace(/^\//, '');

/** `labels`: where the image is gone, the container's own labels, which include the image's. */
function imageInfo(ref: string, image: ImageInspect | undefined, id: string, fallbackLabels?: Record<string, string> | null): ImageInfo {
  const parsed = parseImageRef(ref);
  const labels = image?.Config?.Labels ?? fallbackLabels ?? {};
  return {
    ref,
    repository: parsed?.repository ?? ref,
    tag: parsed?.tag ?? '',
    id: image?.Id ?? id,
    level: parseLevel(labels[IMAGE_LEVEL_LABEL]),
    version: labels[IMAGE_VERSION_LABEL] ?? null,
  };
}

/** The tag of an image reference when it names a track (`latest`, `dev`); undefined for a version, which never moves. */
export function trackTagOf(ref: string | undefined): string | undefined {
  const tag = ref ? parseImageRef(ref)?.tag : undefined;
  return tag && compareVersions(tag, '0.0.0') === undefined ? tag : undefined;
}

function healthOf(c: ContainerInspect): ContainerHealth {
  const s = c.State.Health?.Status;
  return s === 'healthy' || s === 'unhealthy' || s === 'starting' ? s : 'none';
}

/** Check and normalise a POST /v1/update body. */
export function parseUpdateRequest(raw: unknown, services: readonly string[]): UpdateRequest {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RequestError('bad-request', 'body must be a JSON object');
  const b = raw as Record<string, unknown>;
  const out: UpdateRequest = {};
  if (b.tag !== undefined) {
    if (typeof b.tag !== 'string' || !TAG_PATTERN.test(b.tag)) throw new RequestError('bad-request', 'tag must be an image tag ([A-Za-z0-9_.-], up to 128)');
    out.tag = b.tag;
  }
  if (b.services !== undefined) {
    if (!Array.isArray(b.services) || !b.services.length || b.services.some((s) => typeof s !== 'string' || !services.includes(s))) {
      throw new RequestError('bad-request', `services must be a non-empty list of: ${services.join(', ')}`);
    }
    out.services = [...new Set(b.services as string[])];
  }
  if (b.minImageLevel !== undefined) {
    if (typeof b.minImageLevel !== 'number' || !Number.isInteger(b.minImageLevel) || b.minImageLevel < 0) throw new RequestError('bad-request', 'minImageLevel must be a non-negative integer');
    out.minImageLevel = b.minImageLevel;
  }
  if (b.healthTimeoutSec !== undefined) {
    if (typeof b.healthTimeoutSec !== 'number' || !(b.healthTimeoutSec >= 5 && b.healthTimeoutSec <= 3600)) throw new RequestError('bad-request', 'healthTimeoutSec must be 5..3600');
    out.healthTimeoutSec = b.healthTimeoutSec;
  }
  if (b.force !== undefined) {
    if (typeof b.force !== 'boolean') throw new RequestError('bad-request', 'force must be a boolean');
    out.force = b.force;
  }
  return out;
}

interface Target {
  service: string;
  container: ContainerInspect;
  /** undefined: the image is gone (it can be, on the containerd store, once its tag moved). */
  image: ImageInspect | undefined;
  repository: string;
  /** The old image is tagged KEEP_TAG. */
  kept?: boolean;
  tag: string;
}

export class Updater {
  readonly project: string;
  readonly services: readonly string[];
  readonly #docker: Docker;
  readonly #registry: Registry | null;
  readonly #trackTag: string | undefined;
  readonly #version: string;
  readonly #log: UpdaterLogger;
  readonly #healthTimeoutMs: number;
  readonly #healthIntervalMs: number;
  readonly #settleMs: number;
  readonly #cacheMs: number;
  readonly #now: () => number;
  readonly #operations = new Map<string, UpdateOperation>();
  readonly #cache = new Map<string, { at: number; value: AvailableImages | { error: string } }>();
  #running: Promise<void> | null = null;
  #last: UpdateOperation | null = null;

  constructor(o: UpdaterOptions) {
    this.#docker = o.docker;
    this.#registry = o.registry;
    this.project = o.project;
    this.services = o.services?.length ? o.services : DEFAULT_SERVICES;
    this.#trackTag = o.trackTag;
    this.#version = o.version ?? '0.0.0';
    this.#log = o.logger ?? { log: () => {} };
    this.#healthTimeoutMs = o.healthTimeoutMs ?? 300_000;
    this.#healthIntervalMs = o.healthIntervalMs ?? 1000;
    this.#settleMs = o.settleMs ?? 10_000;
    this.#cacheMs = o.registryCacheMs ?? 10 * 60_000;
    this.#now = o.now ?? Date.now;
  }

  get busy(): boolean {
    return this.#running !== null;
  }

  /** Resolves when the running update (if any) has finished. */
  async idle(): Promise<void> {
    while (this.#running) await this.#running;
  }

  operation(id: string): UpdateOperation | undefined {
    return this.#operations.get(id);
  }

  async #list(): Promise<{ managed: Array<{ service: string; summary: ContainerSummary }>; leftovers: ContainerSummary[] }> {
    const all = await this.#docker.listContainers([`${PROJECT_LABEL}=${this.project}`]);
    const managed: Array<{ service: string; summary: ContainerSummary }> = [];
    const leftovers: ContainerSummary[] = [];
    for (const c of all) {
      const service = c.Labels?.[SERVICE_LABEL];
      if (!service || !this.services.includes(service) || c.Labels?.[ONEOFF_LABEL] === 'True') continue;
      if (containerName(c).endsWith(PREVIOUS_SUFFIX)) leftovers.push(c);
      else managed.push({ service, summary: c });
    }
    const order = (s: string) => this.services.indexOf(s);
    managed.sort((a, b) => order(a.service) - order(b.service) || containerName(a.summary).localeCompare(containerName(b.summary)));
    return { managed, leftovers };
  }

  async status(refresh = false): Promise<UpdaterStatus> {
    const { managed, leftovers } = await this.#list();
    const containers: ManagedContainer[] = [];
    for (const { service, summary } of managed) {
      const c = await this.#docker.inspectContainer(summary.Id);
      const image = await this.#docker.inspectImage(c.Image);
      const entry: ManagedContainer = {
        service,
        name: containerName(c),
        id: c.Id,
        state: c.State.Status,
        health: healthOf(c),
        image: imageInfo(c.Config.Image, image, c.Image, c.Config.Labels),
      };
      const avail = await this.#available(entry.image, image, refresh);
      if ('error' in avail) entry.availableError = avail.error;
      else entry.available = avail;
      containers.push(entry);
    }
    const present = new Set(containers.map((c) => c.service));
    return {
      updater: { version: this.#version, project: this.project, services: [...this.services], busy: this.busy },
      containers,
      missing: this.services.filter((s) => !present.has(s)),
      leftovers: leftovers.map(containerName),
      lastUpdate: this.#last,
    };
  }

  async #available(info: ImageInfo, image: ImageInspect | undefined, refresh: boolean): Promise<AvailableImages | { error: string }> {
    if (!this.#registry) return { error: 'registry checks are off' };
    if (!info.tag) return { error: `can't tell the repository of ${info.ref}` };
    const key = `${info.repository}:${info.tag}@${info.id}`;
    const hit = this.#cache.get(key);
    if (!refresh && hit && this.#now() - hit.at < this.#cacheMs) return hit.value;
    let value: AvailableImages | { error: string };
    try {
      const platform = { os: image?.Os ?? 'linux', architecture: image?.Architecture ?? 'amd64', ...(image?.Variant ? { variant: image.Variant } : {}) };
      const remote = await this.#registry.resolve(info.repository, info.tag, platform);
      const tags = await this.#registry.tags(info.repository).catch(() => [] as string[]);
      const local = image?.RepoDigests ?? [];
      value = {
        tag: info.tag,
        digest: remote.digest,
        level: remote.level,
        version: remote.version,
        newer: remote.digest ? !local.some((d) => d.endsWith(`@${remote.digest}`)) : false,
        newerTags: newerVersionTags(tags, info.version),
        checkedAt: new Date(this.#now()).toISOString(),
      };
    } catch (err) {
      value = { error: msg(err) };
    }
    this.#cache.set(key, { at: this.#now(), value });
    return value;
  }

  /** Start an update; it runs in the background (the caller may be one of the containers it recreates). */
  async startUpdate(raw: unknown): Promise<UpdateOperation> {
    const request = parseUpdateRequest(raw, this.services);
    if (this.#running) throw new RequestError('busy', 'an update is already running');
    const op: UpdateOperation = {
      id: `u_${randomBytes(6).toString('hex')}`,
      state: 'running',
      request,
      startedAt: new Date(this.#now()).toISOString(),
      services: [],
    };
    this.#operations.set(op.id, op);
    while (this.#operations.size > KEEP_OPERATIONS) this.#operations.delete(this.#operations.keys().next().value!);
    this.#last = op;
    this.#running = this.#run(op)
      .catch((err) => {
        op.error = msg(err);
        op.state = 'failed';
      })
      .finally(() => {
        for (const s of op.services) if (s.state === 'pending') s.state = 'skipped';
        op.finishedAt = new Date(this.#now()).toISOString();
        this.#log.log(op.state === 'succeeded' || op.state === 'unchanged' ? 'info' : 'warn', 'image update finished', {
          id: op.id,
          state: op.state,
          ...(op.error ? { error: op.error } : {}),
          services: op.services.map((s) => `${s.service}:${s.state}`),
        });
        this.#running = null;
      });
    // Let the caller see the operation before the first await inside #run changes it.
    return structuredClone(op);
  }

  async #run(op: UpdateOperation): Promise<void> {
    const { request } = op;
    const healthTimeoutMs = request.healthTimeoutSec ? request.healthTimeoutSec * 1000 : this.#healthTimeoutMs;
    const { managed } = await this.#list();
    const wanted = request.services ?? this.services;
    const targets: Target[] = [];
    for (const { service, summary } of managed) {
      if (!wanted.includes(service)) continue;
      const container = await this.#docker.inspectContainer(summary.Id);
      const image = await this.#docker.inspectImage(container.Image);
      const parsed = parseImageRef(container.Config.Image);
      const from = imageInfo(container.Config.Image, image, container.Image, container.Config.Labels);
      const su: ServiceUpdate = { service, container: containerName(container), state: 'pending', from: { ref: from.ref, id: from.id, level: from.level, version: from.version } };
      op.services.push(su);
      if (!parsed) throw new Error(`${su.container} runs ${container.Config.Image}, not a repository:tag the updater can pull`);
      targets.push({ service, container, image, repository: parsed.repository, tag: request.tag ?? parsed.tag });
    }
    if (!targets.length) throw new Error(`no containers for ${wanted.join(', ')} in compose project ${this.project}`);
    this.#log.log('info', 'image update started', { id: op.id, services: targets.map((t) => t.service), ...(request.tag ? { tag: request.tag } : {}) });

    // 1. Keep the running images under KEEP_TAG, then pull everything before touching any container.
    for (const t of targets) {
      if (!t.image || `${t.repository}:${t.tag}` !== t.container.Config.Image) continue;
      t.kept = await this.#docker.tag(t.image.Id, t.repository, KEEP_TAG).then(
        () => true,
        (err) => (this.#log.log('warn', 'could not keep the running image', { service: t.service, err: msg(err) }), false),
      );
    }
    const pulled = new Map<string, ImageInspect>();
    for (const [i, t] of targets.entries()) {
      const su = op.services[i]!;
      const ref = `${t.repository}:${t.tag}`;
      su.state = 'pulling';
      try {
        if (!pulled.has(ref)) {
          await this.#docker.pull(t.repository, t.tag);
          const img = await this.#docker.inspectImage(ref);
          if (!img) throw new Error(`pulled ${ref} but the daemon doesn't have it`);
          pulled.set(ref, img);
        }
        const to = imageInfo(ref, pulled.get(ref), pulled.get(ref)!.Id);
        su.to = { ref, id: to.id, level: to.level, version: to.version };
        su.state = 'pulled';
        if (request.minImageLevel !== undefined && (to.level ?? 0) < request.minImageLevel) {
          throw new Error(`${ref} is image level ${to.level ?? 'unknown'}, below the ${request.minImageLevel} asked for`);
        }
      } catch (err) {
        su.state = 'failed';
        su.error = msg(err);
        for (const other of op.services) if (other !== su) other.state = 'skipped';
        op.error = su.error;
        op.state = 'failed';
        return;
      }
    }

    // 2. Recreate one by one; after a failure the rest stay as they are.
    for (const [i, t] of targets.entries()) {
      const su = op.services[i]!;
      if (op.state !== 'running') {
        su.state = 'skipped';
        continue;
      }
      const newImage = pulled.get(su.to!.ref)!;
      if (newImage.Id === t.container.Image && !request.force) {
        su.state = 'unchanged';
        continue;
      }
      await this.#recreate(t, newImage, su, healthTimeoutMs);
      if (su.state !== 'healthy') {
        op.state = su.state === 'rolled-back' ? 'rolled-back' : 'failed';
        op.error = `${su.service}: ${su.error}`;
      }
    }
    await this.#moveTrackTags(op, targets);
    if (op.state === 'running') op.state = op.services.every((s) => s.state === 'unchanged') ? 'unchanged' : 'succeeded';
  }

  /**
   * After an update to a version tag, point the track tag the compose file names at the image that now runs.
   * Otherwise it keeps naming the image from before, and a `docker compose up -d` would go back to it.
   * Last, because moving the tag can drop the image a container still to be recreated runs.
   */
  async #moveTrackTags(op: UpdateOperation, targets: Target[]): Promise<void> {
    for (const repository of new Set(targets.map((t) => t.repository))) {
      const same = targets.flatMap((t, i) => (t.repository === repository ? [{ t, su: op.services[i]! }] : []));
      const moved = same.find(({ su }) => su.state === 'healthy');
      if (!moved || same.some(({ su }) => su.state !== 'healthy' && su.state !== 'unchanged')) continue;
      const track = trackTagOf(moved.t.container.Config.Image) ?? this.#trackTag;
      if (!track || track === moved.t.tag) continue;
      try {
        await this.#docker.tag(moved.su.to!.ref, repository, track);
      } catch (err) {
        (moved.su.warnings ??= []).push(`could not point ${repository}:${track} at the new image: a \`docker compose up -d\` would go back to the previous one until you pull`);
        this.#log.log('warn', 'could not move the track tag', { service: moved.su.service, tag: track, err: msg(err) });
      }
    }
  }

  async #recreate(t: Target, newImage: ImageInspect, su: ServiceUpdate, healthTimeoutMs: number): Promise<void> {
    const old = t.container;
    const name = containerName(old);
    const previous = `${name}${PREVIOUS_SUFFIX}`;
    const wasRunning = old.State.Running;
    const log = (level: LogLevel, m: string, f: Record<string, unknown> = {}) => this.#log.log(level, m, { service: t.service, container: name, ...f });

    // A leftover from an interrupted update would block the rename; the running container is the one to keep.
    const stale = await this.#docker.inspectContainer(previous).catch((err) => (err instanceof DockerError && err.status === 404 ? undefined : Promise.reject(err)));
    if (stale) {
      log('warn', 'removing a leftover container from an earlier update', { leftover: previous });
      await this.#docker.remove(stale.Id);
    }

    const spec = buildCreateSpec(old, t.image, newImage, su.to!.ref, await this.#composeImage(old, t.image, newImage, su.to!.ref));
    if (spec.warnings.length) {
      su.warnings = spec.warnings;
      log('warn', 'recreating with less certainty', { warnings: spec.warnings });
    }
    su.state = 'stopping';
    log('info', 'stopping', { from: su.from.ref, to: su.to!.ref });
    await this.#docker.stop(old.Id, undefined, old.Config.StopTimeout ?? 10);
    await this.#docker.rename(old.Id, previous);

    let newId: string | undefined;
    try {
      su.state = 'starting';
      const created = await this.#docker.create(name, spec.body);
      newId = created.Id;
      su.containerId = newId;
      for (const [network, endpoint] of spec.extraNetworks) await this.#docker.connect(network, newId, endpoint);
      await this.#docker.start(newId);
      await this.#waitHealthy(newId, healthTimeoutMs);
      su.state = 'healthy';
      log('info', 'healthy on the new image', { image: su.to!.id });
      await this.#docker.remove(old.Id).catch((err) => log('warn', 'could not remove the old container', { err: msg(err) }));
      return;
    } catch (err) {
      su.error = msg(err);
      su.state = 'rolling-back';
      log('warn', 'new container not healthy; rolling back', { err: su.error });
    }

    try {
      if (newId) {
        su.output = (await this.#docker.logs(newId).catch(() => '')).trimEnd().split('\n').slice(-60).join('\n') || undefined;
        await this.#docker.stop(newId, 10).catch(() => {});
        await this.#docker.remove(newId);
      } else {
        // create failed: make sure nothing holds the name
        const squatter = await this.#docker.inspectContainer(name).catch(() => undefined);
        if (squatter && squatter.Id !== old.Id) await this.#docker.remove(squatter.Id);
      }
      await this.#docker.rename(old.Id, name);
      if (wasRunning) {
        await this.#docker.start(old.Id);
        await this.#waitHealthy(old.Id, healthTimeoutMs);
      }
      su.state = 'rolled-back';
      log('info', 'rolled back to the previous image', { image: su.from.id });
    } catch (err) {
      su.state = 'failed';
      su.error = `${su.error}; rollback failed: ${msg(err)}`;
      log('error', 'rollback failed', { err: msg(err) });
    }
    // The pull moved the track tag to the image that failed; point it back so `docker compose up -d` doesn't start it.
    if (su.to!.ref === old.Config.Image) {
      const restored = t.kept && (await this.#docker.tag(`${t.repository}:${KEEP_TAG}`, t.repository, t.tag).then(() => true, () => false));
      if (!restored) {
        (su.warnings ??= []).push(`${su.to!.ref} now names the image that failed, and the previous one is gone: a \`docker compose up -d\` would start the failed image until a fixed one is published`);
      }
    }
  }

  /** What compose would record in COMPOSE_IMAGE_LABEL for the new image, judged by what it recorded for the old one. */
  async #composeImage(old: ContainerInspect, oldImage: ImageInspect | undefined, newImage: ImageInspect, ref: string): Promise<string> {
    const recorded = old.Config.Labels?.[COMPOSE_IMAGE_LABEL];
    if (!recorded || recorded === old.Image) return newImage.Id;
    const desc = old.ImageManifestDescriptor;
    const p = desc?.platform ?? { os: oldImage?.Os, architecture: oldImage?.Architecture, variant: oldImage?.Variant };
    const platform = { os: p.os ?? 'linux', architecture: p.architecture ?? 'amd64', ...(p.variant ? { variant: p.variant } : {}) };
    const recordedManifest = desc?.digest === recorded || (await this.#docker.inspectImage(old.Image, platform).catch(() => undefined))?.Id === recorded;
    if (!recordedManifest) return newImage.Id;
    return (await this.#docker.inspectImage(ref, platform).catch(() => undefined))?.Id ?? newImage.Id;
  }

  async #waitHealthy(id: string, timeoutMs: number): Promise<void> {
    const deadline = this.#now() + timeoutMs;
    let restarts: number | undefined;
    let runningSince: number | undefined;
    for (;;) {
      const c = await this.#docker.inspectContainer(id);
      restarts ??= c.RestartCount ?? 0;
      if ((c.RestartCount ?? 0) > restarts) throw new Error('the container crashed and was restarted');
      const health = c.State.Health?.Status;
      if (health === 'healthy') return;
      if (health === 'unhealthy') throw new Error('the container reports unhealthy');
      if (!c.State.Running && !c.State.Restarting && (c.State.Status === 'exited' || c.State.Status === 'dead')) {
        throw new Error(`the container exited with code ${c.State.ExitCode ?? '?'}${c.State.Error ? ` (${c.State.Error})` : ''}`);
      }
      if (!health || health === 'none') {
        if (c.State.Running && !c.State.Restarting) {
          runningSince ??= this.#now();
          if (this.#now() - runningSince >= this.#settleMs) return;
        } else runningSince = undefined;
      }
      if (this.#now() >= deadline) throw new Error(`not healthy after ${Math.round(timeoutMs / 1000)}s`);
      await sleep(this.#healthIntervalMs);
    }
  }

  /** At start-up: put back an old container whose replacement never got created (the updater died mid-way). */
  async recover(): Promise<string[]> {
    const { managed, leftovers } = await this.#list();
    const names = new Set(managed.map((m) => containerName(m.summary)));
    const restored: string[] = [];
    for (const l of leftovers) {
      const original = containerName(l).slice(0, -PREVIOUS_SUFFIX.length);
      if (names.has(original)) continue; // the replacement exists; the next update of it removes the leftover
      try {
        await this.#docker.rename(l.Id, original);
        await this.#docker.start(l.Id);
        restored.push(original);
        this.#log.log('warn', 'restored a container an interrupted update had set aside', { container: original });
      } catch (err) {
        this.#log.log('error', 'could not restore a container an interrupted update had set aside', { container: original, err: msg(err) });
      }
    }
    return restored;
  }
}
