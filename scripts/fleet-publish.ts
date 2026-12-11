// npm run fleet:publish: a fast build of the current origin/dev for the fleet (docs/fleet-updates.md §3.2).
//
//   npm run fleet:publish [-- --dry-run] [--force] [--platforms darwin-arm64,linux-x64|all] [--hub <url>] [--data-dir <dir>]
//
// 1. Refuses unless the tree is clean and HEAD is the freshly fetched origin/dev: only merged code goes out.
//    Skips (exit 0) in a helper session and when nothing the app runs changed since the last build this
//    machine published (<data dir>/fleet-publish.json), as install:local does; --force publishes anyway.
// 2. Version `<next X.Y.Z>-fast.<short commit>` (next X.Y.Z: the patch after the last closed CHANGELOG
//    version, as dev releases count).
// 3. Authenticates to the hub with this machine's hub credential (<data dir>/hub-credential.json, the
//    one the core links with; data dir ~/.bizzi unless BIZZI_DATA_DIR or --data-dir) and asks
//    `machines.list` which platforms the fleet runs (`build.platform`; all when none says). The hub
//    takes a machine credential on /ws only from machines an owner device put on its publishers list
//    (`updates.publishers.set`), and only for machines.list, updates.publish, updates.rollout and the
//    blob PUT.
// 4. Builds the bundle (scripts/release/bundle.ts), signs the manifest with the credential's Ed25519 key
//    over manifestSigningBytes (keyId = the device id), `updates.publish`es it, uploads the layers the
//    hub reports `missing` (PUT /api/updates/blob/<hex>), and rolls it out on track `dev-fast`.
//
// --dry-run builds only (no hub; every platform unless --platforms).

import { execFileSync } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { credentialPath, hubHttpBase, loadCredential, requestToken, type HubCredential } from '@bizzi/hub';
import {
  blobHex,
  BizziError,
  manifestSigningBytes,
  PLATFORM_KEYS,
  PROTOCOL_VERSION,
  type ErrorObject,
  type FleetBuildInfo,
  type MachineInfo,
  type PlatformKey,
  type RolloutInfo,
  type UpdateManifest,
} from '@bizzi/protocol';
import { affectsApp } from './release/app-paths.ts';
import { buildBundle, parsePlatforms, type Bundle, type BundleOptions } from './release/bundle.ts';
import { bumpPatch, closedVersion } from './release/changelog.ts';

export const FAST_TRACK = 'dev-fast';

export interface PublishOptions {
  repo: string;
  dataDir: string;
  /** Overrides the credential's hub URL. */
  hub?: string;
  platforms?: PlatformKey[];
  dryRun?: boolean;
  /** Skip `git fetch` (tests). */
  noFetch?: boolean;
  fetch?: typeof fetch;
  /** Passed through to buildBundle (tests: installDeps, node, uiDir, cacheDir, outDir); version, commit and provenance are publish's own. */
  bundle?: Partial<BundleOptions>;
  log?: (msg: string) => void;
}

export interface PublishResult {
  version: string;
  bundle: Bundle;
  platforms: PlatformKey[];
  uploaded: string[];
  build?: FleetBuildInfo;
  rollout?: RolloutInfo;
}

/** Throws unless the tree is clean and HEAD is origin/dev; returns the full commit sha. */
export function checkTree(repo: string, opts: { noFetch?: boolean } = {}): string {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (!opts.noFetch) git('fetch', '--quiet', 'origin', 'dev');
  const dirty = git('status', '--porcelain');
  if (dirty) throw new Error(`fleet:publish only publishes merged code; this tree has changes:\n${dirty}\nCommit them through a PR, or run from a clean checkout of origin/dev.`);
  const head = git('rev-parse', 'HEAD');
  const dev = git('rev-parse', 'origin/dev');
  if (head !== dev) {
    throw new Error(`fleet:publish only publishes origin/dev; HEAD is ${head.slice(0, 10)}, origin/dev is ${dev.slice(0, 10)}.\nRun \`git checkout --detach origin/dev\` first.`);
  }
  return head;
}

/** The last build this machine published: `<data dir>/fleet-publish.json`. */
export interface LastPublished {
  commit: string;
  version: string;
  at: string;
}

export function lastPublishedPath(dataDir: string): string {
  return join(dataDir, 'fleet-publish.json');
}

export function readLastPublished(dataDir: string): LastPublished | undefined {
  try {
    const v = JSON.parse(readFileSync(lastPublishedPath(dataDir), 'utf8')) as Partial<LastPublished>;
    return typeof v.commit === 'string' && typeof v.version === 'string' ? { commit: v.commit, version: v.version, at: String(v.at ?? '') } : undefined;
  } catch {
    return undefined;
  }
}

export function writeLastPublished(dataDir: string, v: LastPublished): void {
  mkdirSync(dirname(lastPublishedPath(dataDir)), { recursive: true });
  writeFileSync(lastPublishedPath(dataDir), JSON.stringify(v, null, 2) + '\n');
}

/**
 * Why this publish should be skipped, like install:local's checks: every publish restarts the cores of the
 * machines on Dev, fast, cutting off their running turns. Skipped in a helper session (the session that
 * started the fan-out publishes once at a checkpoint) and when nothing the app runs changed since the last
 * build this machine published. Undefined: go ahead. `--force` skips this check.
 */
export function skipReason(o: { repo: string; dataDir: string; commit: string; env?: NodeJS.ProcessEnv }): string | undefined {
  const parent = (o.env ?? process.env)['BIZZI_PARENT_SESSION_ID'];
  if (parent) return `this runs in a helper session (started by ${parent}). The session that started the fan-out publishes once its work is merged`;
  const last = readLastPublished(o.dataDir);
  if (!last) return undefined;
  if (last.commit === o.commit) return `${o.commit.slice(0, 7)} is already published (${last.version})`;
  let changed: string[];
  try {
    changed = execFileSync('git', ['diff', '--name-only', last.commit, o.commit], { cwd: o.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')
      .filter(Boolean);
  } catch {
    return undefined; // the last commit isn't in this clone: publish
  }
  if (changed.every((f) => !affectsApp(f))) {
    return `nothing the app runs changed since the last publish (${last.version}${changed.length ? `; only ${changed.length} file(s) in docs, tests, CI or scripts` : ''})`;
  }
  return undefined;
}

/** `<next X.Y.Z>-fast.<short commit>`; a short sha that is all digits with a leading 0 gets a `g` (SemVer). */
export function fastVersion(changelog: string, commit: string): string {
  const closed = closedVersion(changelog);
  const base = closed ? bumpPatch(closed) : '0.1.0';
  let id = commit.slice(0, 7);
  if (/^0\d*$/.test(id)) id = `g${id}`;
  return `${base}-fast.${id}`;
}

/** Ed25519 over manifestSigningBytes with the credential's key; keyId is its device id. */
export function signManifest(manifest: UpdateManifest, cred: Pick<HubCredential, 'deviceId' | 'privateKey'>): UpdateManifest {
  const key = createPrivateKey({ key: { ...cred.privateKey }, format: 'jwk' });
  const sig = sign(null, manifestSigningBytes(manifest), key).toString('base64url');
  return { ...manifest, signature: { keyId: cred.deviceId, sig } };
}

/** The fleet's platforms from `machines.list` (sorted, unique); undefined when no machine reports one. */
export function fleetPlatforms(machines: readonly MachineInfo[]): PlatformKey[] | undefined {
  const set = new Set<PlatformKey>();
  for (const m of machines) {
    const p = m.build?.platform;
    if (p && PLATFORM_KEYS.includes(p)) set.add(p);
  }
  return set.size ? [...set].sort() : undefined;
}

export async function publish(o: PublishOptions): Promise<PublishResult> {
  const log = o.log ?? ((msg: string) => process.stderr.write(`fleet:publish: ${msg}\n`));
  const commit = checkTree(o.repo, o.noFetch ? { noFetch: true } : {});
  const version = fastVersion(readFileSync(join(o.repo, 'CHANGELOG.md'), 'utf8'), commit);
  log(`${version} (${commit.slice(0, 10)})`);

  let cred: HubCredential | undefined;
  let hub: HubConnection | undefined;
  let platforms = o.platforms;
  try {
    if (!o.dryRun) {
      cred = loadCredential(o.dataDir);
      if (!cred) throw new Error(`this machine isn't paired with a hub (no ${credentialPath(o.dataDir)}); pair it first, or pass --data-dir`);
      const hubUrl = o.hub ?? cred.hubUrl;
      log(`hub ${hubHttpBase(hubUrl)} as ${cred.deviceId}`);
      hub = await HubConnection.open(hubUrl, cred, o.fetch);
      if (!platforms) {
        const { machines } = await hub.request<{ machines: MachineInfo[] }>('machines.list', {});
        platforms = fleetPlatforms(machines);
        log(platforms ? `fleet platforms: ${platforms.join(', ')}` : 'no machine reports its platform; building all');
      }
    }

    const provenance: BundleOptions['provenance'] = { source: 'fast' };
    if (cred?.machineId) provenance.machineId = cred.machineId;
    if (cred) provenance.deviceId = cred.deviceId;
    const bundle = await buildBundle({ ...o.bundle, repo: o.repo, version, commit, provenance, ...(platforms ? { platforms } : {}) });
    const built = Object.keys(bundle.manifest.layers.core.deps) as PlatformKey[];
    if (o.dryRun || !hub || !cred) {
      log(`dry run: ${bundle.dir}`);
      return { version, bundle, platforms: built, uploaded: [] };
    }

    const manifest = signManifest(bundle.manifest, cred);
    const { build, missing } = await hub.request<{ build: FleetBuildInfo; missing: string[] }>('updates.publish', { manifest });
    const uploaded: string[] = [];
    for (const hash of missing) {
      const blob = bundle.blobs.find((b) => blobHex(b.hash) === blobHex(hash));
      if (!blob) throw new Error(`the hub asked for ${hash}, which isn't a layer of this build`);
      await hub.putBlob(blob.hash, readFileSync(blob.path));
      uploaded.push(blob.hash);
      log(`uploaded ${blob.layer}${blob.platform ? ` ${blob.platform}` : ''} (${(blob.size / 1024 / 1024).toFixed(1)} MB)`);
    }
    if (!missing.length) log('the hub already had every layer');
    const { rollout } = await hub.request<{ rollout: RolloutInfo }>('updates.rollout', { version, track: FAST_TRACK });
    log(`rollout ${rollout.id} on ${FAST_TRACK}: ${rollout.state}${rollout.canary ? `, canary ${rollout.canary}` : ''}`);
    writeLastPublished(o.dataDir, { commit, version, at: new Date().toISOString() });
    return { version, bundle, platforms: built, uploaded, build, rollout };
  } finally {
    hub?.close();
  }
}

/** A minimal client of the hub's /ws endpoint and blob routes, authenticated with a machine credential. */
export class HubConnection {
  readonly #ws: WebSocket;
  readonly #http: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>();
  #next = 0;
  #closedWith: Error | undefined;

  private constructor(ws: WebSocket, http: string, token: string, f: typeof fetch) {
    this.#ws = ws;
    this.#http = http;
    this.#token = token;
    this.#fetch = f;
    ws.addEventListener('message', (ev) => this.#onMessage(String(ev.data)));
    ws.addEventListener('close', () => {
      this.#closedWith ??= new Error('the hub closed the connection');
      for (const p of this.#pending.values()) p.reject(this.#closedWith);
      this.#pending.clear();
    });
  }

  static async open(hubUrl: string, cred: Pick<HubCredential, 'deviceId' | 'privateKey'>, f: typeof fetch = fetch): Promise<HubConnection> {
    const http = hubHttpBase(hubUrl);
    const { token } = await requestToken({ hubUrl: http, deviceId: cred.deviceId, privateKey: cred.privateKey, fetch: f });
    const ws = new WebSocket(`${http.replace(/^http/, 'ws')}/ws`);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', () => rej(new Error(`cannot open ${http}/ws`)), { once: true });
    });
    const conn = new HubConnection(ws, http, token, f);
    try {
      await conn.request('hello', { protocol: PROTOCOL_VERSION, client: { name: 'fleet-publish', version: '1' }, token });
    } catch (err) {
      conn.close();
      const msg = (err as Error).message;
      if (/belongs to a machine|only available to paired devices/.test(msg)) {
        throw new Error(
          `the hub at ${http} doesn't let this machine publish builds (it said: ${msg}). An owner device has to put this machine on the hub's ` +
            `publishers list first (updates.publishers.set), on a hub with fleet updates.`,
        );
      }
      throw err;
    }
    return conn;
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.#closedWith) return Promise.reject(this.#closedWith);
    const id = `p${++this.#next}`;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async putBlob(hash: string, data: Buffer): Promise<void> {
    const url = `${this.#http}/api/updates/blob/${blobHex(hash)}`;
    const res = await this.#fetch(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/octet-stream' },
      body: data,
    });
    if (res.ok) return;
    let error: ErrorObject | undefined;
    try {
      error = ((await res.json()) as { error?: ErrorObject }).error;
    } catch {
      // not JSON
    }
    if (res.status === 404 && !error) throw unsupported(this.#http, 'PUT /api/updates/blob');
    throw new BizziError(error?.code ?? 'internal', `uploading ${blobHex(hash).slice(0, 12)}: ${error?.message ?? `HTTP ${res.status}`}`);
  }

  close(): void {
    this.#closedWith ??= new Error('closed');
    try {
      this.#ws.close();
    } catch {
      // already closed
    }
  }

  #onMessage(raw: string): void {
    let msg: { id?: string; result?: unknown; error?: ErrorObject };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    const p = msg.id !== undefined ? this.#pending.get(msg.id) : undefined;
    if (!p) return; // events, or an answer nobody waits for
    this.#pending.delete(msg.id!);
    if (!msg.error) return p.resolve(msg.result);
    const e = msg.error;
    if (p.method.startsWith('updates.') && (e.code === 'unsupported' || /unknown method|not (supported|implemented)/i.test(e.message))) {
      return p.reject(unsupported(this.#http, p.method, e.message));
    }
    p.reject(new BizziError(e.code, `${p.method}: ${e.message}`, e.data));
  }
}

function unsupported(hub: string, what: string, said?: string): BizziError {
  return new BizziError('unsupported', `the hub at ${hub} doesn't support fleet updates yet (${what}${said ? `: ${said}` : ''}). Update the hub first.`);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean' },
      platforms: { type: 'string' },
      hub: { type: 'string' },
      'data-dir': { type: 'string' },
      force: { type: 'boolean' },
    },
  });
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const opts: PublishOptions = {
    repo,
    dataDir: resolve(values['data-dir'] ?? process.env['BIZZI_DATA_DIR'] ?? join(homedir(), '.bizzi')),
    dryRun: Boolean(values['dry-run']),
  };
  const platforms = parsePlatforms(values.platforms);
  if (platforms) opts.platforms = platforms;
  if (values.hub) opts.hub = values.hub;
  try {
    const commit = checkTree(repo); // before spending a ui build on a tree that can't be published
    opts.noFetch = true;
    const skip = opts.dryRun || values.force ? undefined : skipReason({ repo, dataDir: opts.dataDir, commit });
    if (skip) {
      process.stderr.write(`fleet:publish: skipped: ${skip}. Pass --force to publish anyway.\n`);
      process.exit(0);
    }
    // The ui layer is the production build of this very commit.
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:ui'], { cwd: repo, stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
    const r = await publish(opts);
    process.stderr.write(`fleet:publish: ${r.version} ${opts.dryRun ? 'built' : 'published'} for ${r.platforms.join(', ')}\n`);
  } catch (err) {
    process.stderr.write(`fleet:publish: ${(err as Error).message}\n`);
    process.exit(1);
  }
}
