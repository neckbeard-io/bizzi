// Fleet updates through the hub (docs/fleet-updates.md): builds as content-addressed layers, update tracks
// per machine, rollouts the hub runs. Wire types plus a few helpers shared by the hub, nodes and clients.
//
// Blobs (layer tarballs) move over HTTP on the hub, with the usual bearer token (device or node):
//   PUT /api/updates/blob/<sha256 hex>   upload one layer (owner devices; body = the bytes, checked against the hash)
//   GET /api/updates/blob/<sha256 hex>   download one layer (any paired device or node)
// Manifests, rollouts and progress move over the protocol (`updates.*`, `update.*`, `update.progress`).

import type { Ed25519PublicJwk } from './hub.ts';

/**
 * Which builds a machine takes (§5): `stable` or `dev`, set per machine. `dev-fast` is the hub's rollout track
 * for fast builds (`npm run fleet:publish`): a machine is on it when it is on `dev` with mode `now` ("Fast",
 * `effectiveTrack`). Prefs that still say `dev-fast` (older clients) read as dev + now.
 */
export type UpdateTrack = 'stable' | 'dev' | 'dev-fast';
/**
 * When a machine applies an update. `ask` (the default): the clients show an update pill and it waits until
 * someone says go (`updates.approve`). `now` ("Fast"): at the next safe point, no prompt; on `dev` that
 * includes every fast build. `pinned`: never.
 */
export type UpdateMode = 'now' | 'ask' | 'pinned';

export const UPDATE_TRACKS: readonly UpdateTrack[] = ['stable', 'dev', 'dev-fast'];

/** A core platform: `<os>-<arch>` as Node names them. Linux means glibc. */
export type PlatformKey = 'darwin-arm64' | 'darwin-x64' | 'linux-arm64' | 'linux-x64' | 'win32-arm64' | 'win32-x64';
/** A shell (app) build: a desktop platform, or the Android APK. */
export type ShellKey = PlatformKey | 'android';

export const PLATFORM_KEYS: readonly PlatformKey[] = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'];

/** A layer artifact, addressed by content. `hash` is `sha256:<64 hex>`. */
export interface BlobRef {
  hash: string;
  size: number;
}

/** Where a build came from: a CI release (mirrored by the hub) or `fleet:publish` from a clean `origin/dev`. */
export type BuildSource = 'ci' | 'fast';

export interface BuildProvenance {
  source: BuildSource;
  /** Fast builds: the machine and device that published it. */
  machineId?: string;
  deviceId?: string;
  /** CI builds: the GitHub release tag. */
  release?: string;
  builtAt: string;
}

/** A build: manifest plus layers (§3.1). Signed over `manifestSigningBytes`. */
export interface UpdateManifest {
  format: 1;
  /** CI: `X.Y.Z` / `X.Y.Z-dev.N`. Fast: `X.Y.Z-fast.<commit>`. */
  version: string;
  /** Always a commit on `origin/dev` (or `main` for stable releases). Full sha. */
  commit: string;
  provenance: BuildProvenance;
  /** Wire protocol version the core speaks (`PROTOCOL_VERSION`). */
  protocol: string;
  /** The shell API level the ui and core need at least (§6.1). */
  shellApi: number;
  /** The container image level the core needs at least (§6.3). */
  image: number;
  /**
   * The phone app's native API level the ui needs at least (`NATIVE_API` in apps/mobile, §6.4). Absent on
   * builds from before phones took ui layers: their ui has no phone updater, so phones never switch to it.
   */
  nativeApi?: number;
  layers: {
    ui: BlobRef;
    core: {
      /** Platform-independent sources (packages/* minus ui, apps/cli, root package files). */
      src: BlobRef;
      /** Production `node_modules` per platform (keys: `PlatformKey`); reused while `lockHash` is unchanged. */
      deps: Record<string, BlobRef>;
      /** sha256 of package-lock.json, so a machine knows whether its deps still fit. */
      lockHash: string;
      /** The Node runtime per platform (keys: `PlatformKey`). */
      node: { version: string; dists: Record<string, BlobRef> };
    };
    /** CI builds only: the app per platform (keys: `ShellKey`; `file` is the release asset name, e.g. `bizzi-0.2.1-macos-arm64.zip`). */
    shell?: Record<string, BlobRef & { file: string }>;
  };
  /** Ed25519 over `manifestSigningBytes(manifest)`: a publishing device's key, or the hub's for CI builds. */
  signature?: { keyId: string; sig: string };
}

/** What a machine runs right now (reported in `MachineInfo.build`). */
export interface MachineBuild {
  version: string;
  commit?: string;
  source?: BuildSource | 'local' | 'unknown';
  platform?: PlatformKey;
  /** Content hash of the running core (src + deps + node). */
  coreId?: string;
  /** Content hash of the ui the machine serves to its own windows. */
  uiId?: string;
  /** Desktop and phone apps: the shell's API level and version. */
  shellApi?: number;
  shellVersion?: string;
  /** Containers: the image level (`BIZZI_IMAGE_LEVEL`). */
  image?: number;
}

/** A machine's update settings (set with `machine.set { update }`, stored by the machine). */
export interface MachineUpdatePrefs {
  track: UpdateTrack;
  mode: UpdateMode;
  /** With mode `pinned`: the version it stays on (absent: whatever it runs now). */
  pinnedVersion?: string;
}

export const DEFAULT_UPDATE_PREFS: MachineUpdatePrefs = { track: 'stable', mode: 'ask' };

/** The tracks a machine chooses from; `dev-fast` follows from dev + Fast. */
export const MACHINE_TRACKS: readonly UpdateTrack[] = ['stable', 'dev'];

/** The rollout track a machine is on: `dev-fast` for dev + `now` (and for prefs that still say `dev-fast`). */
export function effectiveTrack(prefs: MachineUpdatePrefs | undefined): UpdateTrack {
  const p = prefs ?? DEFAULT_UPDATE_PREFS;
  if (p.track === 'dev-fast') return 'dev-fast';
  if (p.track === 'dev' && p.mode === 'now') return 'dev-fast';
  return p.track;
}

/** Prefs as a machine stores them: a `dev-fast` track becomes dev + `now`. */
export function normalizeUpdatePrefs(prefs: MachineUpdatePrefs): MachineUpdatePrefs {
  return prefs.track === 'dev-fast' ? { ...prefs, track: 'dev', mode: 'now' } : prefs;
}

/** `X.Y.Z` and its pre-release identifiers, or undefined when `v` isn't a version. */
/** Pre-release kinds named after a commit or a time, not a release number. */
const UNORDERED: ReadonlySet<string> = new Set(['fast', 'local']);

function versionParts(v: string): { core: number[]; pre: string[] } | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : undefined;
}

/**
 * Whether build `a` is known to be newer than build `b`, by SemVer precedence (`0.2.0 < 0.2.1-dev.3 <
 * 0.2.1-dev.10 < 0.2.1`). A fast build (`X.Y.Z-fast.<commit>`) or a local one (`X.Y.Z-local.<stamp>`) is only
 * ordered by its `X.Y.Z`: against a build of the same `X.Y.Z` the answer is false, because only the commit graph
 * knows. Unparseable: false.
 */
export function isNewerBuild(a: string, b: string): boolean {
  const pa = versionParts(a);
  const pb = versionParts(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i++) if (pa.core[i] !== pb.core[i]) return pa.core[i]! > pb.core[i]!;
  if (UNORDERED.has(pa.pre[0] ?? '') || UNORDERED.has(pb.pre[0] ?? '')) return false;
  if (!pa.pre.length || !pb.pre.length) return !pa.pre.length && pb.pre.length > 0;
  for (let i = 0; i < Math.min(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i]!;
    const y = pb.pre[i]!;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y);
    if (nx !== ny) return ny;
    return x > y;
  }
  return pa.pre.length > pb.pre.length;
}

/**
 * What a desktop app's own updater follows while its core is on a hub that runs fleet updates
 * (`<dataDir>/updates/policy.json`, written by the core, docs/fleet-updates.md §6.1). Absent: not on such a
 * hub, and the app updates from GitHub on its own channel.
 */
export interface FleetPolicy {
  /** The machine's prefs, as set on the Fleet page. */
  track: UpdateTrack;
  mode: UpdateMode;
  pinnedVersion?: string;
  /** What the core runs: the app catches up to a CI version the hub put there, never past it. */
  coreVersion?: string;
  coreSource?: MachineBuild['source'];
  updatedAt: string;
}

/** Where the core writes FleetPolicy, relative to the data dir. */
export const FLEET_POLICY_FILE = 'updates/policy.json';

export type UpdateStage =
  | 'queued'
  | 'downloading'
  | 'staged'
  /** Mode `ask`: waiting for the user to say go. */
  | 'waiting'
  | 'draining'
  | 'restarting'
  | 'healthy'
  | 'rolled-back'
  | 'failed'
  /** The build needs a newer app (shellApi) than this machine has; the core may still have been updated. */
  | 'needs-shell'
  /** The build needs a newer container image than this machine runs. */
  | 'needs-image'
  /** Pinned, offline or already on it. */
  | 'skipped';

/** One machine's part in an update (emitted as `update.progress`). */
export interface MachineUpdateState {
  machineId: string;
  /** The build being applied. */
  version: string;
  stage: UpdateStage;
  message?: string;
  /** downloading: bytes so far / total. */
  progress?: { done: number; total: number };
  /** failed / rolled-back: the tail of the new core's output. */
  log?: string;
  at: string;
}

export type RolloutState = 'running' | 'paused' | 'done' | 'failed';

/** A rollout of one build to the machines on one track (§5): canary first, the hub last. */
export interface RolloutInfo {
  id: string;
  version: string;
  track: UpdateTrack;
  state: RolloutState;
  /** The machine that goes first; nothing else moves until it is healthy. */
  canary?: string;
  machines: MachineUpdateState[];
  startedAt: string;
  finishedAt?: string;
  /** failed: why (e.g. the canary rolled back). */
  reason?: string;
  /** A rollback or a hand-started rollout: machines on a newer build go back to this one too. Otherwise they are skipped. */
  downgrade?: boolean;
  /**
   * The hub's own step, which comes last (§5). Not automated yet: recorded as `queued` with a message once
   * the nodes are done. Absent on `dev-fast` rollouts (the hub never takes fast builds).
   */
  hub?: MachineUpdateState;
}

/**
 * A key that signs manifests: a publishing device's (keyId = its device id) or the hub's own, which signs the
 * CI builds it mirrors (keyId = the hub's machine id). Nodes verify `UpdateManifest.signature` with it.
 */
export interface FleetSigningKey {
  keyId: string;
  publicKey: Ed25519PublicJwk;
}

/** A build the hub holds. */
export interface FleetBuildInfo {
  version: string;
  commit: string;
  source: BuildSource;
  publishedAt: string;
  /** Fast builds: the device that published it. */
  publishedBy?: string;
  manifest: UpdateManifest;
}

/** The node platform key for `process.platform` / `process.arch`, or undefined for one bizzi doesn't build. */
export function platformKey(os: string, arch: string): PlatformKey | undefined {
  const k = `${os}-${arch}`;
  return (PLATFORM_KEYS as readonly string[]).includes(k) ? (k as PlatformKey) : undefined;
}

/** `sha256:<hex>` → `<hex>` (blob URLs and file names use the bare hex). */
export function blobHex(hash: string): string {
  return hash.startsWith('sha256:') ? hash.slice(7) : hash;
}

export function isBlobHash(hash: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(hash);
}

/** The bytes a manifest's signature covers: canonical JSON (sorted keys) of the manifest without `signature`. */
export function manifestSigningBytes(manifest: UpdateManifest): Uint8Array {
  const { signature: _signature, ...rest } = manifest;
  return new TextEncoder().encode(canonicalJson(rest));
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

/**
 * Where the `node` layer comes from: `layers.core.node.dists` are the official nodejs.org archives,
 * unchanged, so their hashes are the ones in nodejs.org's SHASUMS256.txt and a hub can fetch a missing
 * one from there instead of having it uploaded.
 */
export const NODE_DIST_BASE_URL = 'https://nodejs.org/dist';

/** The official archive for a platform (a `PlatformKey`): `node-v26.0.0-darwin-arm64.tar.gz`, `node-v26.0.0-win-x64.zip`. */
export function nodeDistFile(version: string, platform: PlatformKey | (string & {})): string {
  const v = version.startsWith('v') ? version : `v${version}`;
  const [os, arch] = platform.split('-') as [string, string];
  return os === 'win32' ? `node-${v}-win-${arch}.zip` : `node-${v}-${os}-${arch}.tar.gz`;
}

/** `https://nodejs.org/dist/v26.0.0/node-v26.0.0-linux-x64.tar.gz` */
export function nodeDistUrl(version: string, platform: PlatformKey): string {
  const v = version.startsWith('v') ? version : `v${version}`;
  return `${NODE_DIST_BASE_URL}/${v}/${nodeDistFile(v, platform)}`;
}
