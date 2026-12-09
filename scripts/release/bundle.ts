// Builds a fleet bundle (docs/fleet-updates.md §3): an UpdateManifest plus its layers, content-addressed.
//
//   dist/fleet/<version>/manifest.json      the UpdateManifest, unsigned (fleet:publish signs; for CI
//                                            builds the hub signs after checking SHA256SUMS.txt)
//   dist/fleet/<version>/blobs/<sha256 hex>  one file per layer:
//     ui                packages/ui/dist, as a deterministic .tar.gz (paths relative to dist)
//     core src          the core's sources (core-layout.ts), platform-independent, version not stamped
//     core deps <plat>  the production node_modules for one platform (node_modules/, and any
//                       packages/*/node_modules or apps/cli/node_modules), to extract over src
//     core node <plat>  the official nodejs.org archive, unchanged (its SHASUMS256.txt hash)
//
//   node scripts/release/bundle.ts --version 0.2.1-dev.7 [--platforms darwin-arm64,linux-x64]
//          [--source ci|fast] [--release v0.2.1-dev.7] [--out dist/fleet] [--skip-ui] [--node-refs | --no-node]
//
// Deterministic: the same commit gives the same hashes on any machine (tar.ts: sorted entries, fixed
// mtimes, owners and modes). gzip and npm both depend on the Node release, so the layers are
// compressed and installed with the official build of FLEET_NODE_VERSION (core-layout.ts), whatever
// Node runs this; that release is also the `node` layer. Deps are installed with
// `npm ci --omit=dev --os --cpu [--libc=glibc] --ignore-scripts` into a staging dir, and reused from
// .cache/fleet while package-lock.json, the platform and the Node release stay the same. Node builds
// are cached in .cache/node. `BIZZI_NODE_DIST_DIR` points at a local mirror of nodejs.org/dist/<version>/.
//
// The applier lays a platform's core out as: extract src, then deps, into `core/`; the node binary
// (bin/node, or node.exe) from the archive into `node/`; and stamps `version` into
// core/apps/cli/package.json, which src leaves alone so a version-only build reuses it.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  blobHex,
  PLATFORM_KEYS,
  PROTOCOL_VERSION,
  type BlobRef,
  type BuildProvenance,
  type PlatformKey,
  type UpdateManifest,
} from '@bizzi/protocol';
import {
  corePackageDirs,
  coreInstallArgs,
  coreSourceFiles,
  fetchNodeDist,
  FLEET_NODE_VERSION,
  nodeDistRef,
  nodeToolchain,
  pruneCoreDeps,
  toolchainGzip,
  type Toolchain,
} from './core-layout.ts';
import { entriesFromDir, fileEntry, gzipHere, packLayer, type Gzip } from './tar.ts';

export type LayerName = 'ui' | 'src' | 'deps' | 'node';

export interface BundleBlob extends BlobRef {
  layer: LayerName;
  platform?: PlatformKey;
  /** The blob in the bundle dir. */
  path: string;
}

export interface BundleOptions {
  repo: string;
  version: string;
  /** Full commit sha; default `git rev-parse HEAD`. */
  commit?: string;
  /** Default: every PlatformKey. */
  platforms?: readonly PlatformKey[];
  /** Default `<repo>/dist/fleet`; the bundle goes to `<outDir>/<version>/`. */
  outDir?: string;
  /** Default `<repo>/.cache`; deps index and blobs in `fleet/`, Node archives in `node/`. */
  cacheDir?: string;
  /** Default `{ source: 'ci' }`; `builtAt` defaults to now. */
  provenance?: Omit<BuildProvenance, 'builtAt'> & { builtAt?: string };
  /** The Node release the layers are built with and the `node` layer ships; default FLEET_NODE_VERSION. */
  nodeVersion?: string;
  /**
   * 'pinned' (default): compress and run npm with the official build of `nodeVersion` (core-layout.ts
   * nodeToolchain), so hashes don't depend on the Node this machine runs. 'host': this process's zlib
   * and the npm on PATH (tests, and machines nodejs.org has no build for).
   */
  toolchain?: 'pinned' | 'host';
  /**
   * The official Node archives: true (default) adds them as blobs; 'refs' only references them (hash from
   * SHASUMS256.txt, no download; CI releases, whose hub fetches them from nodejs.org); false leaves them out.
   */
  node?: boolean | 'refs';
  /** Default `<repo>/packages/ui/dist` (must hold index.html). */
  uiDir?: string;
  /** Only git-tracked core sources (default: true when `<repo>/.git` exists). */
  tracked?: boolean;
  /** Keep the Claude Agent SDK's bundled binaries in deps (default false, as stage.ts). */
  keepClaudeBinary?: boolean;
  shellApi?: number;
  image?: number;
  nativeApi?: number;
  /** Installs the production deps for `platform` into `dir` (which holds the package files); default `npm ci`. */
  installDeps?: (dir: string, platform: PlatformKey) => void;
  log?: (msg: string) => void;
}

export interface Bundle {
  dir: string;
  manifest: UpdateManifest;
  blobs: BundleBlob[];
}

export async function buildBundle(o: BundleOptions): Promise<Bundle> {
  const repo = resolve(o.repo);
  const log = o.log ?? ((msg: string) => process.stderr.write(`bundle: ${msg}\n`));
  const platforms = [...new Set(o.platforms ?? PLATFORM_KEYS)].sort() as PlatformKey[];
  for (const p of platforms) if (!PLATFORM_KEYS.includes(p)) throw new Error(`bundle: unknown platform ${p} (one of ${PLATFORM_KEYS.join(', ')})`);
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(o.version)) throw new Error(`bundle: ${o.version} is not a version`);
  const cache = o.cacheDir ?? join(repo, '.cache');
  const nodeVersion = (o.nodeVersion ?? FLEET_NODE_VERSION).replace(/^v/, '');
  const tool = o.toolchain === 'host' ? undefined : await nodeToolchain(nodeVersion, join(cache, 'node'));
  const gzip = tool ? toolchainGzip(tool) : gzipHere;
  if (tool) log(`toolchain: node ${tool.version} (zlib, npm)`);
  const dir = join(o.outDir ?? join(repo, 'dist', 'fleet'), o.version);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'blobs'), { recursive: true });
  const blobs: BundleBlob[] = [];

  const put = (layer: LayerName, bytes: Buffer, hash: string, platform?: PlatformKey): BlobRef => {
    const path = join(dir, 'blobs', blobHex(hash));
    if (!existsSync(path)) writeFileSync(path, bytes);
    blobs.push({ hash, size: bytes.length, layer, path, ...(platform ? { platform } : {}) });
    return { hash, size: bytes.length };
  };
  /** A blob that already exists on disk (cache): hard-linked into the bundle, copied if that fails. */
  const putFile = (layer: LayerName, src: string, hash: string, size: number, platform?: PlatformKey): BlobRef => {
    const path = join(dir, 'blobs', blobHex(hash));
    if (!existsSync(path)) {
      try {
        linkSync(src, path);
      } catch {
        copyFileSync(src, path);
      }
    }
    blobs.push({ hash, size, layer, path, ...(platform ? { platform } : {}) });
    return { hash, size };
  };

  // --- ui ------------------------------------------------------------------------------------
  const uiDir = o.uiDir ?? join(repo, 'packages', 'ui', 'dist');
  if (!existsSync(join(uiDir, 'index.html'))) throw new Error(`bundle: ${uiDir} has no index.html (run \`npm run build:ui\` first)`);
  const ui = packLayer(entriesFromDir(uiDir), gzip);
  const uiRef = put('ui', ui.bytes, ui.hash);
  log(`ui   ${short(ui.hash)} ${mb(ui.bytes.length)}`);

  // --- core sources --------------------------------------------------------------------------
  const tracked = o.tracked ?? existsSync(join(repo, '.git'));
  const srcFiles = coreSourceFiles(repo, { tracked });
  const src = packLayer(srcFiles.map((f) => fileEntry(join(repo, f), f)), gzip);
  const srcRef = put('src', src.bytes, src.hash);
  log(`src  ${short(src.hash)} ${mb(src.bytes.length)} (${srcFiles.length} files)`);

  // --- core deps per platform ----------------------------------------------------------------
  const lock = readFileSync(join(repo, 'package-lock.json'));
  const lockHash = `sha256:${sha256(lock)}`;
  const install = o.installDeps ?? ((dir: string, platform: PlatformKey) => npmInstall(dir, platform, tool));
  const depsKeyBase = `${lockHash}|${o.installDeps ? 'custom' : tool ? `node ${tool.version}` : `npm ${npmVersion()}`}|claude=${o.keepClaudeBinary ? 1 : 0}`;
  const fleetCache = join(cache, 'fleet');
  const indexPath = join(fleetCache, 'deps-index.json');
  const index = readIndex(indexPath);
  const deps: Record<string, BlobRef> = {};
  for (const platform of platforms) {
    const key = `${platform}|${depsKeyBase}`;
    const cached = index[key];
    const cachedPath = cached && join(fleetCache, 'blobs', blobHex(cached.hash));
    if (cached && cachedPath && existsSync(cachedPath)) {
      deps[platform] = putFile('deps', cachedPath, cached.hash, cached.size, platform);
      log(`deps ${platform} ${short(cached.hash)} ${mb(cached.size)} (cached)`);
      continue;
    }
    const layer = packDeps(repo, platform, install, Boolean(o.keepClaudeBinary), gzip, log);
    deps[platform] = put('deps', layer.bytes, layer.hash, platform);
    if (!o.installDeps) {
      mkdirSync(join(fleetCache, 'blobs'), { recursive: true });
      const blobPath = join(fleetCache, 'blobs', blobHex(layer.hash));
      if (!existsSync(blobPath)) writeFileSync(blobPath, layer.bytes);
      index[key] = { hash: layer.hash, size: layer.bytes.length };
      writeIndex(indexPath, index);
    }
    log(`deps ${platform} ${short(layer.hash)} ${mb(layer.bytes.length)}`);
  }

  // --- Node runtime per platform -------------------------------------------------------------
  const dists: Record<string, BlobRef> = {};
  if (o.node !== false) {
    for (const platform of platforms) {
      const q = { version: nodeVersion, platform, cacheDir: join(cache, 'node') };
      if (o.node === 'refs') {
        const d = await nodeDistRef(q);
        dists[platform] = { hash: `sha256:${d.sha256}`, size: d.size };
        log(`node ${platform} ${d.file} ${mb(d.size)} (referenced)`);
        continue;
      }
      const d = await fetchNodeDist(q);
      dists[platform] = putFile('node', d.path, `sha256:${d.sha256}`, d.size, platform);
      log(`node ${platform} ${d.file} ${mb(d.size)}`);
    }
  }

  const levels = readLevels(repo);
  const provenance: BuildProvenance = { source: 'ci', ...o.provenance, builtAt: o.provenance?.builtAt ?? new Date().toISOString() };
  const manifest: UpdateManifest = {
    format: 1,
    version: o.version,
    commit: o.commit ?? git(repo, ['rev-parse', 'HEAD']),
    provenance,
    protocol: PROTOCOL_VERSION,
    shellApi: o.shellApi ?? levels.shellApi,
    image: o.image ?? levels.image,
    nativeApi: o.nativeApi ?? levels.nativeApi,
    layers: {
      ui: uiRef,
      core: { src: srcRef, deps, lockHash, node: { version: nodeVersion, dists } },
    },
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { dir, manifest, blobs };
}

/**
 * Installs one platform's production deps in a scratch dir that holds only the package files (npm
 * needs every workspace's package.json), prunes them as stage.ts does, and packs every path under a
 * node_modules directory.
 */
function packDeps(
  repo: string,
  platform: PlatformKey,
  install: (dir: string, platform: PlatformKey) => void,
  keepClaudeBinary: boolean,
  gzip: Gzip,
  log: (msg: string) => void,
): { bytes: Buffer; hash: string } {
  const stage = mkdtempSync(join(tmpdir(), `bizzi-deps-${platform}-`));
  try {
    for (const f of ['package.json', 'package-lock.json']) copyFileSync(join(repo, f), join(stage, f));
    for (const d of corePackageDirs(repo)) {
      mkdirSync(join(stage, d), { recursive: true });
      copyFileSync(join(repo, d, 'package.json'), join(stage, d, 'package.json'));
    }
    install(stage, platform);
    pruneCoreDeps(stage, { keepClaudeBinary, log: (m) => log(`deps ${platform}: ${m}`) });
    checkOptionalNatives(stage, platform);
    const entries = entriesFromDir(stage, { include: (rel) => rel.endsWith('/') || /(^|\/)node_modules\//.test(rel) });
    return packLayer(entries, gzip);
  } finally {
    rmSync(stage, { recursive: true, force: true, maxRetries: 5 });
  }
}

function npmInstall(dir: string, platform: PlatformKey, tool?: Toolchain): void {
  const [os, cpu] = platform.split('-') as [string, string];
  const stdio: ['ignore', 'ignore', 'inherit'] = ['ignore', 'ignore', 'inherit'];
  if (tool) {
    execFileSync(tool.node, [tool.npmCli, ...coreInstallArgs({ os, cpu })], { cwd: dir, stdio });
    return;
  }
  const isWin = process.platform === 'win32';
  execFileSync(isWin ? 'npm.cmd' : 'npm', coreInstallArgs({ os, cpu }), { cwd: dir, stdio, shell: isWin });
}

/**
 * A platform's tree must hold every lockfile package that is restricted to that platform (the
 * prebuilt natives, e.g. @lydell/node-pty-<os>-<cpu>) and that the core installs; npm skips a
 * mismatched optional package without a word, so a wrong --os/--cpu would ship a core without them.
 */
function checkOptionalNatives(dir: string, platform: PlatformKey): void {
  const [os, cpu] = platform.split('-') as [string, string];
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { os?: string[]; cpu?: string[]; dev?: boolean; libc?: string[] }>;
  };
  const missing: string[] = [];
  let expected = 0;
  for (const [path, p] of Object.entries(lock.packages ?? {})) {
    if (!path.startsWith('node_modules/') || p.dev || !p.os || !p.cpu) continue;
    if (!p.os.includes(os) || !p.cpu.includes(cpu)) continue;
    if (p.libc && !p.libc.includes('glibc')) continue;
    if (/(^|\/)@anthropic-ai\/claude-agent-sdk-/.test(path)) continue;
    // Only packages under a dependency the core actually installed.
    const parent = path.slice(0, path.lastIndexOf('node_modules/'));
    if (parent && !existsSync(join(dir, parent))) continue;
    expected++;
    if (!existsSync(join(dir, path, 'package.json'))) missing.push(path);
  }
  // Packages only some dependency trees pull in are fine to miss when nothing needs them, so only
  // fail when none of the platform's natives arrived: that is a wrong --os/--cpu, not a choice.
  if (expected > 0 && missing.length === expected) throw new Error(`bundle: no ${platform} native packages were installed (missing ${missing.join(', ')})`);
}

/**
 * The shell API level (apps/desktop/src/shared/ipc.ts), container image level (deploy/Dockerfile.node) and
 * phone native API level (apps/mobile/src/bridge/bridge.ts).
 */
export function readLevels(repo: string): { shellApi: number; image: number; nativeApi: number } {
  const read = (rel: string, re: RegExp): number => {
    const p = join(repo, rel);
    const m = existsSync(p) ? re.exec(readFileSync(p, 'utf8')) : null;
    return m ? Number(m[1]) : 0;
  };
  return {
    shellApi: read('apps/desktop/src/shared/ipc.ts', /\bSHELL_API\s*=\s*(\d+)/),
    image: read('deploy/Dockerfile.node', /\bBIZZI_IMAGE_LEVEL=(\d+)/),
    nativeApi: read('apps/mobile/src/bridge/bridge.ts', /\bNATIVE_API\s*=\s*(\d+)/),
  };
}

type DepsIndex = Record<string, { hash: string; size: number }>;

function readIndex(path: string): DepsIndex {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as DepsIndex;
  } catch {
    return {};
  }
}

function writeIndex(path: string, index: DepsIndex): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(index, null, 2) + '\n');
  renameSync(`${path}.tmp`, path);
}

let npmVersionCache: string | undefined;
function npmVersion(): string {
  npmVersionCache ??= execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
  return npmVersionCache;
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

const short = (hash: string) => blobHex(hash).slice(0, 12);
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

// --- CLI -------------------------------------------------------------------------------------

export function parsePlatforms(s: string | undefined): PlatformKey[] | undefined {
  if (!s || s === 'all') return undefined;
  const list = s.split(',').map((p) => p.trim()).filter(Boolean);
  const bad = list.filter((p) => !(PLATFORM_KEYS as readonly string[]).includes(p));
  if (bad.length) throw new Error(`unknown platform ${bad.join(', ')} (one of ${PLATFORM_KEYS.join(', ')}, or all)`);
  return list as PlatformKey[];
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      platforms: { type: 'string' },
      source: { type: 'string', default: 'ci' },
      release: { type: 'string' },
      out: { type: 'string' },
      'skip-ui': { type: 'boolean' },
      'no-node': { type: 'boolean' },
      'node-refs': { type: 'boolean' },
    },
  });
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  if (!values.version) throw new Error('bundle: --version is required');
  if (values.source !== 'ci' && values.source !== 'fast') throw new Error('bundle: --source is ci or fast');
  if (!values['skip-ui']) execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:ui'], { cwd: repo, stdio: 'inherit', shell: process.platform === 'win32' });
  const provenance: BundleOptions['provenance'] = { source: values.source };
  if (values.release) provenance.release = values.release;
  const opts: BundleOptions = { repo, version: values.version, provenance, node: values['no-node'] ? false : values['node-refs'] ? 'refs' : true };
  const platforms = parsePlatforms(values.platforms);
  if (platforms) opts.platforms = platforms;
  if (values.out) opts.outDir = resolve(values.out);
  const b = await buildBundle(opts);
  process.stderr.write(`bundle: ${b.dir} (${b.blobs.length} layers, ${mb(b.blobs.reduce((n, x) => n + x.size, 0))})\n`);
}
