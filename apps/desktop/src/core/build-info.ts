// The app tells its core what it is (MachineInfo.build, fleet-updates.md §4): `<dataDir>/desktop-build.json`
// with the bundle's build stamp (version, commit, source, ui id; staged by scripts/stage.ts into
// `<resources>/core/build.json`) and the shell's own version and API level. Written on every launch, since
// the core outlives app updates that don't change it; the core watches the file (apps/cli/src/build.ts).
//
// Electron-free, so it is testable under plain Node.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DESKTOP_BUILD_FILE = 'desktop-build.json';

export interface DesktopBuildInfo {
  version?: string;
  commit?: string;
  source?: string;
  uiId?: string;
  shellVersion: string;
  shellApi?: number;
  /** The bundle's core id, so a fleet core (another id) reports its own build (switch.ts). */
  coreId?: string;
  /** The core-switch handshake this app speaks (switch.ts CORE_SWITCH_LEVEL). */
  coreSwitch?: number;
  /** This app's pid: the core restarts onto an update only while the app is there to start it. */
  appPid?: number;
}

/** The bundle's stamp (`<resources>/core/build.json`), or {} (dev runs, older bundles). */
export function readBundleStamp(resourcesPath: string | null): Omit<DesktopBuildInfo, 'shellVersion'> {
  if (!resourcesPath) return {};
  try {
    const raw = JSON.parse(readFileSync(join(resourcesPath, 'core', 'build.json'), 'utf8')) as Record<string, unknown>;
    const out: Omit<DesktopBuildInfo, 'shellVersion'> = {};
    for (const k of ['version', 'commit', 'source', 'uiId'] as const) if (typeof raw[k] === 'string') out[k] = raw[k];
    return out;
  } catch {
    return {};
  }
}

/** Write `desktop-build.json` atomically (the core may read it at any moment). */
export function writeDesktopBuild(dataDir: string, info: DesktopBuildInfo): void {
  const file = join(dataDir, DESKTOP_BUILD_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}
