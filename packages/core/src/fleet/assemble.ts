// Putting a fleet build's core together on a machine (docs/fleet-updates.md §3.3, "the applier"):
//
//   <dir>/core/            src extracted, then deps over it; the version stamped into apps/cli/package.json;
//                          build.json and core-id written; node_modules/@bizzi linked to the workspace packages
//   <dir>/node/bin/node    from the official Node archive (node/node.exe on Windows)
//
// The same layout as the desktop's core copies (`<dataDir>/core/<id>/`), a host install's version dirs and
// the container overlay (overlay/contract.ts), so every install kind runs it the way it runs its own core.

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { BizziError, type BuildSource, type PlatformKey, type UpdateManifest } from '@bizzi/protocol';
import { BUILD_STAMP_FILE, CORE_ID_FILE, type BuildStamp } from '../build.ts';
import { extractTarGz, readZipEntry } from './archive.ts';

/**
 * The core id of a build on a platform: a hash of its src, deps and node layers (§3.1), 16 hex like the
 * desktop's ids. Undefined when the build has no deps or node for the platform.
 */
export function fleetCoreId(m: UpdateManifest, platform: PlatformKey): string | undefined {
  const deps = m.layers.core.deps[platform];
  const node = m.layers.core.node.dists[platform];
  if (!deps || !node) return undefined;
  return createHash('sha256').update(`${m.layers.core.src.hash}\n${deps.hash}\n${node.hash}`).digest('hex').slice(0, 16);
}

export interface AssembleInput {
  /** The downloaded, verified layer files. */
  src: string;
  deps: string;
  node: string;
  platform: PlatformKey;
  version: string;
  commit: string;
  source: BuildSource;
  coreId: string;
}

/** Fill `dir` with the build's core and Node (see the file comment). */
export async function assembleCore(dir: string, i: AssembleInput): Promise<void> {
  const core = join(dir, 'core');
  await extractTarGz(i.src, core);
  await extractTarGz(i.deps, core);
  const win = i.platform.startsWith('win32');
  if (win) {
    const exe = readZipEntry(i.node, (n) => /^[^/]+\/node\.exe$/.test(n));
    if (!exe) throw new BizziError('bad_request', 'the Node archive has no node.exe');
    mkdirSync(join(dir, 'node'), { recursive: true });
    writeFileSync(join(dir, 'node', 'node.exe'), exe);
  } else {
    const n = await extractTarGz(i.node, join(dir, 'node'), { map: (p) => (/^[^/]+\/bin\/node$/.test(p) ? 'bin/node' : null) });
    if (n !== 1) throw new BizziError('bad_request', 'the Node archive has no bin/node');
    chmodSync(join(dir, 'node', 'bin', 'node'), 0o755);
  }
  const cliPkg = join(core, 'apps', 'cli', 'package.json');
  if (!existsSync(cliPkg)) throw new BizziError('bad_request', 'the src layer has no apps/cli/package.json');
  const pkg = JSON.parse(readFileSync(cliPkg, 'utf8')) as Record<string, unknown>;
  pkg.version = i.version;
  writeFileSync(cliPkg, JSON.stringify(pkg, null, 2) + '\n');
  const stamp: BuildStamp = { version: i.version, commit: i.commit, source: i.source };
  writeFileSync(join(core, BUILD_STAMP_FILE), JSON.stringify(stamp, null, 2) + '\n');
  writeFileSync(join(core, CORE_ID_FILE), i.coreId + '\n');
  linkWorkspaces(core, win);
}

/**
 * `node_modules/@bizzi/<name>` → the workspace package, as `npm ci` links them in a checkout. The deps layer
 * leaves them out (installers copy links as directories); real links let every launcher run
 * `apps/cli/src/main.ts` directly, with or without the workspaces hook.
 */
export function linkWorkspaces(core: string, win = process.platform === 'win32'): void {
  const scope = join(core, 'node_modules', '@bizzi');
  mkdirSync(scope, { recursive: true });
  const dirs = [
    ...(existsSync(join(core, 'packages')) ? readdirSync(join(core, 'packages')).map((d) => join(core, 'packages', d)) : []),
    join(core, 'apps', 'cli'),
  ];
  for (const d of dirs) {
    let name: unknown;
    try {
      name = (JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')) as { name?: unknown }).name;
    } catch {
      continue;
    }
    if (typeof name !== 'string' || !/^@bizzi\/[a-z0-9-]+$/.test(name)) continue;
    const link = join(scope, name.slice('@bizzi/'.length));
    if (existsSync(link)) continue;
    // Junctions need no privileges on Windows (and take absolute targets).
    if (win) symlinkSync(d, link, 'junction');
    else symlinkSync(relative(scope, d), link, 'dir');
  }
}
