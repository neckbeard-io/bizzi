// Turns a fleet bundle (bundle.ts) into GitHub release assets, next to the desktop builds and the APK:
//
//   fleet-manifest.json   the bundle's manifest plus `layers.shell`: one entry per app build in the
//                         release (hash, size, and `file`, the existing asset name)
//   fleet-<sha256 hex>    the ui, core src and per-platform deps layers
//
// The Node layers are not uploaded: they are the official nodejs.org archives, which the hub fetches
// from nodejs.org (nodeDistUrl in @bizzi/protocol) and checks against the manifest's hash. Existing
// asset names are untouched (they are a contract with installed copies; assetSuffix in
// apps/desktop/src/update/github.ts), and the release job's SHA256SUMS.txt covers the new files too.
//
//   node scripts/release/fleet-release.ts --bundle dist-fleet/<version> --dist dist --version <version>

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { BlobRef, ShellKey, UpdateManifest } from '@bizzi/protocol';
import { assetSuffix } from '../../apps/desktop/src/update/github.ts';

export const FLEET_MANIFEST_ASSET = 'fleet-manifest.json';

// No runtime imports from the workspace: the release job runs this without `npm ci`.
const blobHex = (hash: string) => (hash.startsWith('sha256:') ? hash.slice(7) : hash);

/** The release asset a blob is uploaded as. */
export function fleetBlobAsset(hash: string): string {
  return `fleet-${blobHex(hash)}`;
}

/** The asset each shell updates from (the same ones the desktop updater picks). */
export function shellAssets(version: string): Record<ShellKey, string> {
  const base = `bizzi-${version}`;
  return {
    'darwin-arm64': base + assetSuffix('mac-app', 'arm64'),
    'darwin-x64': base + assetSuffix('mac-app', 'x64'),
    'linux-x64': base + assetSuffix('appimage', 'x64'),
    'linux-arm64': base + assetSuffix('appimage', 'arm64'),
    'win32-x64': base + assetSuffix('nsis', 'x64'),
    'win32-arm64': '', // no Windows arm64 app build
    android: `${base}-android-universal.apk`,
  };
}

/**
 * Writes the release's fleet assets into `dist`; returns the manifest with shell entries. Every app
 * build the release should have must be in `dist`; a missing one is an error, not a silent gap.
 */
export function writeFleetAssets(o: { bundleDir: string; dist: string; version: string }): UpdateManifest {
  const manifest = JSON.parse(readFileSync(join(o.bundleDir, 'manifest.json'), 'utf8')) as UpdateManifest;
  if (manifest.version !== o.version) throw new Error(`fleet-release: bundle is ${manifest.version}, release is ${o.version}`);
  const shell: Record<string, BlobRef & { file: string }> = {};
  const missing: string[] = [];
  for (const [key, file] of Object.entries(shellAssets(o.version))) {
    if (!file) continue;
    const path = join(o.dist, file);
    if (!existsSync(path)) {
      missing.push(file);
      continue;
    }
    const data = readFileSync(path);
    shell[key] = { hash: `sha256:${createHash('sha256').update(data).digest('hex')}`, size: data.length, file };
  }
  if (missing.length) throw new Error(`fleet-release: missing app builds in ${o.dist}: ${missing.join(', ')}`);
  manifest.layers.shell = shell;

  const core = manifest.layers.core;
  const uploaded = [manifest.layers.ui, core.src, ...Object.values(core.deps)];
  for (const ref of uploaded) {
    const src = join(o.bundleDir, 'blobs', blobHex(ref.hash));
    const data = readFileSync(src);
    if (data.length !== ref.size || `sha256:${createHash('sha256').update(data).digest('hex')}` !== ref.hash) {
      throw new Error(`fleet-release: ${src} doesn't match the manifest`);
    }
    copyFileSync(src, join(o.dist, fleetBlobAsset(ref.hash)));
  }
  writeFileSync(join(o.dist, FLEET_MANIFEST_ASSET), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { bundle: { type: 'string' }, dist: { type: 'string', default: 'dist' }, version: { type: 'string' } } });
  if (!values.bundle || !values.version) throw new Error('fleet-release: --bundle and --version are required');
  const m = writeFleetAssets({ bundleDir: resolve(values.bundle), dist: resolve(values.dist!), version: values.version });
  const n = 2 + Object.keys(m.layers.core.deps).length;
  process.stderr.write(`fleet-release: ${FLEET_MANIFEST_ASSET} + ${n} layers, ${Object.keys(m.layers.shell ?? {}).length} shells\n`);
}
