// What the core is made of, shared by the desktop staging (apps/desktop/scripts/stage.ts) and the fleet
// bundle (scripts/release/bundle.ts), so both ship the same files:
//
//   sources       root package files, packages/* (minus ui), apps/cli, without tests and build output
//   dependencies  `npm ci --omit=dev --workspace @bizzi/cli`, without workspace links, .bin shims and the
//                 Claude Agent SDK's bundled binaries
//   Node          the official nodejs.org build, checked against SHASUMS256.txt and cached
//

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nodeDistFile, platformKey, type PlatformKey } from '@bizzi/protocol';

/** Root files the core needs (package files for the workspace hook and npm, licenses). */
export const CORE_ROOT_FILES = ['package.json', 'package-lock.json', 'tsconfig.base.json', 'LICENSE', 'NOTICE'] as const;

/** The workspace whose production dependencies the core installs. */
export const CORE_WORKSPACE = '@bizzi/cli';

/** Directories left out of the core's sources wherever they appear. */
const SKIPPED_DIR = /(^|\/)(node_modules|test|dist|out|coverage)(\/|$)/;
const SKIPPED_FILE = /(^|\/)\.DS_Store$/;

/** The core's package directories, relative to the repo: packages/* minus ui, and apps/cli. */
export function corePackageDirs(repo: string): string[] {
  const pkgs = readdirSync(join(repo, 'packages'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== 'ui' && existsSync(join(repo, 'packages', e.name, 'package.json')))
    .map((e) => `packages/${e.name}`);
  return [...pkgs.sort(), 'apps/cli'];
}

/** Whether a repo-relative posix path belongs to the core's sources. */
export function isCoreSource(rel: string, packageDirs: readonly string[]): boolean {
  if ((CORE_ROOT_FILES as readonly string[]).includes(rel)) return true;
  if (!packageDirs.some((d) => rel.startsWith(`${d}/`))) return false;
  return !SKIPPED_DIR.test(rel) && !SKIPPED_FILE.test(rel);
}

/**
 * The core's source files, as sorted repo-relative posix paths. With `tracked`, only files git tracks
 * (a release or fast build then can't pick up stray local files); otherwise whatever is on disk.
 */
export function coreSourceFiles(repo: string, opts: { tracked?: boolean } = {}): string[] {
  const dirs = corePackageDirs(repo);
  let files: string[];
  if (opts.tracked) {
    files = execFileSync('git', ['ls-files', '-z', '--', ...CORE_ROOT_FILES, ...dirs], { cwd: repo, encoding: 'utf8' })
      .split('\0')
      .filter((f) => f && existsSync(join(repo, f)));
  } else {
    files = CORE_ROOT_FILES.filter((f) => existsSync(join(repo, f)));
    const walk = (rel: string): void => {
      for (const e of readdirSync(join(repo, rel), { withFileTypes: true })) {
        const r = `${rel}/${e.name}`;
        if (e.isDirectory()) {
          if (!SKIPPED_DIR.test(r)) walk(r);
        } else files.push(r);
      }
    };
    for (const d of dirs) walk(d);
  }
  return files.filter((f) => isCoreSource(f, dirs)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** `npm ci` arguments for the core's production dependencies; `target` installs another platform's. */
export function coreInstallArgs(target?: { os: string; cpu: string }): string[] {
  const args = ['ci', '--omit=dev', '--no-audit', '--no-fund', '--workspace', CORE_WORKSPACE];
  if (target) {
    // Every native dependency is a prebuilt optional package without install scripts, so another
    // platform's tree is just a different choice of optional packages. Linux builds are glibc.
    args.push(`--os=${target.os}`, `--cpu=${target.cpu}`, '--ignore-scripts');
    if (target.os === 'linux') args.push('--libc=glibc');
  }
  return args;
}

/**
 * Removes what the core doesn't run from an installed tree: the workspace links in node_modules/@bizzi
 * (apps/cli/src/workspaces-hook.ts resolves those imports; installers copy links as directories, and
 * Node won't strip types under node_modules), .bin shims, and unless `keepClaudeBinary` the Claude
 * Agent SDK's bundled `claude` (~300 MB per platform; the adapter runs the one bizzi provisions).
 */
export function pruneCoreDeps(coreDir: string, opts: { keepClaudeBinary?: boolean; log?: (msg: string) => void } = {}): void {
  const modules = join(coreDir, 'node_modules');
  rmSync(join(modules, '@bizzi'), { recursive: true, force: true });
  rmSync(join(modules, '.bin'), { recursive: true, force: true });
  for (const group of ['packages', 'apps']) {
    const base = join(coreDir, group);
    for (const pkg of existsSync(base) ? readdirSync(base) : []) rmSync(join(base, pkg, 'node_modules', '.bin'), { recursive: true, force: true });
  }
  if (!opts.keepClaudeBinary) {
    const scope = join(modules, '@anthropic-ai');
    for (const name of existsSync(scope) ? readdirSync(scope) : []) {
      if (!name.startsWith('claude-agent-sdk-')) continue;
      rmSync(join(scope, name), { recursive: true, force: true });
      opts.log?.(`dropped @anthropic-ai/${name} (the installed claude runs instead)`);
    }
  }
}

// --- the official Node build ------------------------------------------------------------------

export interface NodeDist {
  /** e.g. node-v26.0.0-darwin-arm64.tar.gz */
  file: string;
  /** The verified archive on disk. */
  path: string;
  /** sha256 hex, as listed in SHASUMS256.txt. */
  sha256: string;
  size: number;
}

interface NodeDistQuery {
  version: string;
  platform: PlatformKey;
  cacheDir: string;
  /** A local mirror laid out like nodejs.org/dist/<version>/ (default: `BIZZI_NODE_DIST_DIR`), for offline builds and tests. */
  distDir?: string;
}

/** Where the archive lives (mirror or nodejs.org), where it is cached, and its SHASUMS256.txt hash. */
async function lookupNodeDist(o: NodeDistQuery): Promise<{ file: string; sha256: string; cached: string; mirror?: string; url: string }> {
  const v = o.version.startsWith('v') ? o.version : `v${o.version}`;
  const file = nodeDistFile(v, o.platform);
  const mirror = (o.distDir ?? process.env['BIZZI_NODE_DIST_DIR']) || undefined;
  const url = `https://nodejs.org/dist/${v}`;
  const dir = join(o.cacheDir, v);
  mkdirSync(dir, { recursive: true });
  const sumsPath = join(dir, 'SHASUMS256.txt');
  if (!existsSync(sumsPath) || !readFileSync(sumsPath, 'utf8').includes(`  ${file}\n`)) {
    writeFileSync(sumsPath, mirror ? readFileSync(join(mirror, 'SHASUMS256.txt'), 'utf8') : await (await fetchOk(`${url}/SHASUMS256.txt`)).text());
  }
  const sha = readFileSync(sumsPath, 'utf8')
    .split('\n')
    .find((l) => l.endsWith(`  ${file}`))
    ?.split(' ')[0];
  if (!sha) throw new Error(`${file} is not listed in ${mirror ?? url}/SHASUMS256.txt`);
  return { file, sha256: sha, cached: join(dir, file), url: `${url}/${file}`, ...(mirror ? { mirror } : {}) };
}

/** The official Node archive for a platform, downloaded once into `cacheDir` and checked against SHASUMS256.txt. */
export async function fetchNodeDist(o: NodeDistQuery): Promise<NodeDist> {
  const d = await lookupNodeDist(o);
  if (existsSync(d.cached)) {
    const data = readFileSync(d.cached);
    if (sha256(data) === d.sha256) return { file: d.file, path: d.cached, sha256: d.sha256, size: data.length };
    rmSync(d.cached);
  }
  const data = d.mirror ? readFileSync(join(d.mirror, d.file)) : Buffer.from(await (await fetchOk(d.url)).arrayBuffer());
  const actual = sha256(data);
  if (actual !== d.sha256) throw new Error(`checksum mismatch for ${d.file}: ${actual} != ${d.sha256}`);
  writeFileSync(`${d.cached}.tmp`, data);
  renameSync(`${d.cached}.tmp`, d.cached);
  return { file: d.file, path: d.cached, sha256: d.sha256, size: data.length };
}

/**
 * The archive's hash and size without downloading it: the hash from SHASUMS256.txt, the size from a
 * cached copy, the mirror, or a HEAD request. For builds that only reference the archives (CI
 * releases: the hub fetches them from nodejs.org).
 */
export async function nodeDistRef(o: NodeDistQuery): Promise<Omit<NodeDist, 'path'>> {
  const d = await lookupNodeDist(o);
  let size: number;
  if (existsSync(d.cached)) size = statSync(d.cached).size;
  else if (d.mirror) size = statSync(join(d.mirror, d.file)).size;
  else {
    size = Number((await fetchOk(d.url, 'HEAD')).headers.get('content-length'));
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`no size for ${d.file} from nodejs.org`);
  }
  return { file: d.file, sha256: d.sha256, size };
}

// --- the fleet toolchain ----------------------------------------------------------------------

/**
 * The Node release fleet bundles are built with and ship (`layers.core.node`). zlib and npm come with
 * it, and both shape the layers' bytes (gzip output changes between Node releases, npm writes the
 * hidden lockfile), so the bundle compresses and installs with this exact build, whatever Node the
 * machine runs: the same commit then hashes the same everywhere. Bump it on purpose; every deps and
 * node layer changes with it.
 */
export const FLEET_NODE_VERSION = '26.13.1';

export interface Toolchain {
  version: string;
  /** The official node binary for this machine. */
  node: string;
  /** npm's CLI script from the same dist (run it with `node`). */
  npmCli: string;
}

/** The official Node build of `version` for this machine, downloaded, checked and extracted once into `cacheDir`. */
export async function nodeToolchain(version: string, cacheDir: string): Promise<Toolchain> {
  const v = version.startsWith('v') ? version : `v${version}`;
  const key = platformKey(process.platform, process.arch);
  if (!key) throw new Error(`no official Node build for ${process.platform}-${process.arch}`);
  const isWin = process.platform === 'win32';
  const dir = join(cacheDir, v, nodeDistFile(v, key).replace(/\.(tar\.gz|zip)$/, ''));
  const tool = {
    version: v.slice(1),
    node: join(dir, isWin ? 'node.exe' : join('bin', 'node')),
    npmCli: join(dir, isWin ? '' : 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  };
  if (existsSync(tool.node) && existsSync(tool.npmCli)) return tool;
  const dist = await fetchNodeDist({ version: v, platform: key, cacheDir });
  rmSync(dir, { recursive: true, force: true });
  // As stage.ts: System32's bsdtar on Windows reads the .zip; GNU and bsd tar read .tar.gz.
  const tar = isWin ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', dist.path, '-C', join(cacheDir, v)], { stdio: 'inherit' });
  if (!existsSync(tool.node) || !existsSync(tool.npmCli)) throw new Error(`${dist.file} has no node or npm where expected (${dir})`);
  return tool;
}

/** gzip (level 9) with the toolchain's Node, so the bytes don't depend on the Node running the build. */
export function toolchainGzip(tool: Toolchain): (data: Buffer) => Buffer {
  const script = "const z=require('node:zlib');const c=[];process.stdin.on('data',d=>c.push(d)).on('end',()=>process.stdout.write(z.gzipSync(Buffer.concat(c),{level:9})))";
  return (data) => execFileSync(tool.node, ['-e', script], { input: data, maxBuffer: 1 << 30 });
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

async function fetchOk(url: string, method = 'GET'): Promise<Response> {
  const res = await fetch(url, { method });
  if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status}`);
  return res;
}
