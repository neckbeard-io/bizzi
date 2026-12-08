// What this machine runs (`MachineInfo.build`, fleet-updates.md §4): the version, commit and source a build
// stamped in, the platform, the core and ui ids, the desktop shell's version and API level, and the
// container image level. Every field but `version` is optional and left out when unknown.
//
// Stamps, written at build time:
//   <core root>/build.json   { version, commit, source, uiId? }: apps/desktop/scripts/stage.ts (desktop and
//                            host installs, which unpack the same staged core), the Docker images
//   <core root>/core-id      the staged core's content hash (stage.ts; the desktop's core copies are keyed by it)
// At run time:
//   <data dir>/desktop-build.json   written by the desktop app on every launch: the app's own version,
//                                   commit, source and ui id, and its shell version and API level. The core
//                                   outlives app updates that leave it unchanged, so the app's word wins,
//                                   except over a core a fleet update switched to (its core id differs
//                                   from the app's `coreId`): that core's own stamp names the build.
//   BIZZI_IMAGE_LEVEL               containers: the image level baked into the image.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { platformKey } from '@bizzi/protocol';
import type { MachineBuild } from '@bizzi/protocol';

export const BUILD_STAMP_FILE = 'build.json';
export const CORE_ID_FILE = 'core-id';
export const DESKTOP_BUILD_FILE = 'desktop-build.json';

/** What a build stamps into `build.json`. */
export interface BuildStamp {
  version?: string;
  commit?: string;
  source?: MachineBuild['source'];
  /** The ui staged next to this core (the desktop app serves it; the core itself doesn't). */
  uiId?: string;
}

/** What the desktop app tells its core (`desktop-build.json`). */
export interface DesktopBuild extends BuildStamp {
  shellVersion?: string;
  shellApi?: number;
  /** The id of the core inside the app bundle (copied to `<dataDir>/core/<id>/`). */
  coreId?: string;
  /** 1: the app switches its core onto a staged one (`<dataDir>/core/candidate.json`, exit 75; fleet updates). */
  coreSwitch?: number;
  /** The app's process id, so the core can tell whether the app is there to restart it. */
  appPid?: number;
}

const SOURCES: readonly NonNullable<MachineBuild['source']>[] = ['ci', 'fast', 'local', 'unknown'];
const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8,64}$/.test(v);
const isCommit = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{7,40}$/.test(v);
const isVersion = (v: unknown): v is string => typeof v === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(v);
const isLevel = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1_000_000;

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Read a `build.json` stamp; bad or missing fields are dropped. */
export function readBuildStamp(file: string): BuildStamp {
  const raw = readJson(file);
  if (!raw) return {};
  const out: BuildStamp = {};
  if (isVersion(raw.version)) out.version = raw.version;
  if (isCommit(raw.commit)) out.commit = raw.commit;
  if (SOURCES.includes(raw.source as never)) out.source = raw.source as BuildStamp['source'];
  if (isId(raw.uiId)) out.uiId = raw.uiId;
  return out;
}

/** Read the desktop app's `desktop-build.json`; bad or missing fields are dropped. */
export function readDesktopBuild(file: string): DesktopBuild | undefined {
  const raw = readJson(file);
  if (!raw) return undefined;
  const out: DesktopBuild = readBuildStamp(file);
  if (isVersion(raw.shellVersion)) out.shellVersion = raw.shellVersion;
  if (isLevel(raw.shellApi)) out.shellApi = raw.shellApi;
  if (isId(raw.coreId)) out.coreId = raw.coreId;
  if (isLevel(raw.coreSwitch)) out.coreSwitch = raw.coreSwitch;
  if (typeof raw.appPid === 'number' && Number.isInteger(raw.appPid) && raw.appPid > 0) out.appPid = raw.appPid;
  return out;
}

/** The staged core's id (`core-id`), or undefined (dev checkouts, Docker images). */
export function readCoreId(coreRoot: string): string | undefined {
  try {
    const id = readFileSync(join(coreRoot, CORE_ID_FILE), 'utf8').trim();
    return isId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A content hash of a directory tree (relative paths and bytes, in a fixed order), 16 hex characters like
 * the core id. Used for the ui id: stage.ts stamps it for the desktop, the hub hashes the ui it serves.
 */
export function hashTree(dir: string): string | undefined {
  const h = createHash('sha256');
  let files = 0;
  const walk = (rel: string): void => {
    const entries = readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        h.update(p).update('\0').update(readFileSync(join(dir, p))).update('\0');
        files++;
      }
    }
  };
  try {
    walk('');
  } catch {
    return undefined;
  }
  return files > 0 ? h.digest('hex').slice(0, 16) : undefined;
}

export interface MachineBuildOptions {
  /** The version the core reports (apps/cli's package version). */
  version: string;
  /** The core's root (where `build.json` and `core-id` sit). */
  coreRoot?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  /** The ui this process serves itself (the hub); hashed for `uiId`. */
  uiDir?: string;
  /** The desktop app's word, which wins over the core's own stamp. */
  desktop?: DesktopBuild;
}

/** Put together `MachineInfo.build` for this process. */
export function machineBuild(o: MachineBuildOptions): MachineBuild {
  const env = o.env ?? process.env;
  const stamp = o.coreRoot ? readBuildStamp(join(o.coreRoot, BUILD_STAMP_FILE)) : {};
  const coreId = o.coreRoot ? readCoreId(o.coreRoot) : undefined;
  const app = o.desktop ?? {};
  // A core a fleet update switched to (not the app's own) names the build itself; the app still adds its shell.
  const overlay = !!(app.coreId && coreId && app.coreId !== coreId);
  const d: DesktopBuild = overlay ? { ...(app.shellVersion ? { shellVersion: app.shellVersion } : {}), ...(app.shellApi !== undefined ? { shellApi: app.shellApi } : {}), ...(app.uiId ? { uiId: app.uiId } : {}) } : app;
  const build: MachineBuild = { version: d.version ?? stamp.version ?? o.version };
  const commit = d.commit ?? stamp.commit;
  if (commit) build.commit = commit;
  build.source = d.source ?? stamp.source ?? 'unknown';
  const platform = platformKey(o.platform ?? process.platform, o.arch ?? process.arch);
  if (platform) build.platform = platform;
  if (coreId) build.coreId = coreId;
  const uiId = d.uiId ?? (o.uiDir ? hashTree(o.uiDir) : undefined);
  if (uiId) build.uiId = uiId;
  if (d.shellApi !== undefined) build.shellApi = d.shellApi;
  if (d.shellVersion) build.shellVersion = d.shellVersion;
  const image = env.BIZZI_IMAGE_LEVEL?.trim();
  if (image && /^\d{1,6}$/.test(image)) build.image = Number(image);
  return build;
}
