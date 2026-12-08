// `MachineInfo.build` for `bizzi serve` and `bizzi hub serve` (fleet-updates.md §4; stamps in @bizzi/core build.ts).

import { unwatchFile, watchFile } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_BUILD_FILE, detectInstall, machineBuild, readDesktopBuild, type MachineBuildOptions } from '@bizzi/core';
import type { MachineBuild } from '@bizzi/protocol';

/** The core's root: the checkout, the staged core (desktop, host install) or /app (images). */
export const CORE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** This process's build; `uiDir` is the ui it serves itself (the hub). */
export function cliBuild(version: string, extra: Pick<MachineBuildOptions, 'uiDir' | 'desktop'> = {}): MachineBuild {
  return machineBuild({ version, coreRoot: CORE_ROOT, ...extra });
}

/**
 * A node's build. Under the desktop app the app's own word (`<dataDir>/desktop-build.json`, rewritten on
 * every launch) wins, and is watched: the core outlives app updates that leave it unchanged.
 * Returns the build and a function that stops watching.
 */
export function nodeBuild(version: string, dataDir: string, onChange: (build: MachineBuild) => void): { build: MachineBuild; stop: () => void } {
  if (detectInstall() !== 'desktop') return { build: cliBuild(version), stop: () => {} };
  const file = join(dataDir, DESKTOP_BUILD_FILE);
  const read = (): MachineBuild => {
    const desktop = readDesktopBuild(file);
    return cliBuild(version, desktop ? { desktop } : {});
  };
  let last = JSON.stringify(read());
  const listener = (): void => {
    const next = read();
    const json = JSON.stringify(next);
    if (json === last) return;
    last = json;
    onChange(next);
  };
  watchFile(file, { interval: 5000, persistent: false }, listener);
  return { build: JSON.parse(last) as MachineBuild, stop: () => unwatchFile(file, listener) };
}
