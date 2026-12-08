// The core overlay contract for the container images (docs/fleet-updates.md §6.3).
//
// The node and hub images start the core through a supervisor (supervisor.ts) instead of running it
// directly. The supervisor runs either the core baked into the image (/app) or a newer core that a
// fleet update installed on the data volume, under `<coreRoot>` (`/data/core`):
//
//   <coreRoot>/<core id>/core/          the core tree, laid out like /app (apps/, packages/, node_modules/)
//   <coreRoot>/<core id>/node/bin/node  optional Node runtime; without it the image's `node` runs the core
//   <coreRoot>/<core id>/.complete      written last when staging; a dir without it is ignored
//   <coreRoot>/candidate.json           the core asks to switch: { "core": "<id>", "requestedAt", "reason"? }
//   <coreRoot>/state.json               written by the supervisor only: current, previous, last failure
//   <coreRoot>/current                  symlink to the current core dir (informational; state.json wins)
//
// Switching: the running core stages `<core id>/`, writes candidate.json, drains, and exits with
// CORE_SWITCH_EXIT_CODE. The supervisor starts the candidate; once it is healthy (alive and its
// /healthz answering within HEALTH_TIMEOUT_MS) it becomes `current`, the old one `previous`, and older
// dirs are pruned. Otherwise the candidate is stopped, the previous core starts again, and state.json
// records why (lastFailure, with the tail of the candidate's output). switch.ts is the core's side.
//
// Only node:* imports: the supervisor runs this file straight from the image, before any dependency
// is known to work. Changing the contract means bumping BIZZI_IMAGE_LEVEL in deploy/Dockerfile.node.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Exit code a core uses to ask the supervisor for a restart, onto candidate.json's core if there is one. */
export const CORE_SWITCH_EXIT_CODE = 75;
/** How long a core gets to become healthy before the supervisor gives up on it. */
export const HEALTH_TIMEOUT_MS = 60_000;

export const CANDIDATE_FILE = 'candidate.json';
export const STATE_FILE = 'state.json';
export const CURRENT_LINK = 'current';
export const COMPLETE_FILE = '.complete';
/** The core tree inside a core dir. */
export const CORE_TREE = 'core';
/** The CLI entry every core tree must have (both `serve` and `hub serve` start from it). */
export const CORE_ENTRY = 'apps/cli/src/main.ts';

/** Environment the supervisor gives the core it runs. */
export const ENV_SUPERVISED = 'BIZZI_SUPERVISED';
export const ENV_CORE_ROOT = 'BIZZI_CORE_ROOT';
export const ENV_CORE_ID = 'BIZZI_CORE_ID';
/** BIZZI_CORE_ID of the core baked into the image. */
export const IMAGE_CORE_ID = 'image';

/** Same shape as the desktop's core ids (apps/desktop/src/core/copy.ts): a content hash. */
const CORE_ID = /^[0-9a-f]{8,64}$/;

export function isCoreId(id: unknown): id is string {
  return typeof id === 'string' && CORE_ID.test(id);
}

export interface CoreCandidate {
  core: string;
  requestedAt: string;
  reason?: string;
}

export interface CoreFailure {
  core: string;
  at: string;
  /** e.g. "exited with code 1 before it was healthy", "not healthy within 60 s". */
  reason: string;
  exitCode: number | null;
  signal: string | null;
  /** The last lines the core printed (stdout and stderr). */
  output: string;
}

export interface CoreState {
  /** The overlay core in use, or null for the image's core. */
  current: string | null;
  /** The core `current` replaced, kept for a rollback; null for the image's core. */
  previous: string | null;
  /** A switch in progress; still set at start-up means the container stopped mid-trial. */
  trial: { core: string; startedAt: string } | null;
  lastFailure: CoreFailure | null;
  lastSwitch: { from: string | null; to: string; at: string } | null;
  updatedAt: string;
}

export function emptyState(): CoreState {
  return { current: null, previous: null, trial: null, lastFailure: null, lastSwitch: null, updatedAt: new Date(0).toISOString() };
}

export function coreDir(coreRoot: string, id: string): string {
  return join(coreRoot, id);
}

/** A staged core dir that is complete and has the CLI entry. */
export function isStagedCore(coreRoot: string, id: string): boolean {
  if (!isCoreId(id)) return false;
  const dir = coreDir(coreRoot, id);
  return existsSync(join(dir, COMPLETE_FILE)) && existsSync(join(dir, CORE_TREE, CORE_ENTRY));
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Write-then-rename, so a reader never sees half a file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
}

const idOrNull = (v: unknown): string | null => (isCoreId(v) ? v : null);

/** state.json, or an empty state when it is missing or unreadable. Never throws. */
export function readCoreState(coreRoot: string): CoreState {
  const raw = readJson(join(coreRoot, STATE_FILE));
  if (!raw || typeof raw !== 'object') return emptyState();
  const r = raw as Partial<Record<keyof CoreState, unknown>>;
  const trial = r.trial as CoreState['trial'] | undefined;
  return {
    current: idOrNull(r.current),
    previous: idOrNull(r.previous),
    trial: trial && isCoreId(trial.core) ? { core: trial.core, startedAt: String(trial.startedAt ?? '') } : null,
    lastFailure: r.lastFailure && typeof r.lastFailure === 'object' ? (r.lastFailure as CoreFailure) : null,
    lastSwitch: r.lastSwitch && typeof r.lastSwitch === 'object' ? (r.lastSwitch as CoreState['lastSwitch']) : null,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : emptyState().updatedAt,
  };
}

export function writeCoreState(coreRoot: string, state: CoreState): void {
  mkdirSync(coreRoot, { recursive: true });
  writeJsonAtomic(join(coreRoot, STATE_FILE), { ...state, updatedAt: new Date().toISOString() });
}

/** candidate.json when it names a valid id, else null. */
export function readCandidate(coreRoot: string): CoreCandidate | null {
  const raw = readJson(join(coreRoot, CANDIDATE_FILE)) as Partial<CoreCandidate> | undefined;
  if (!raw || !isCoreId(raw.core)) return null;
  return { core: raw.core, requestedAt: String(raw.requestedAt ?? ''), ...(raw.reason ? { reason: String(raw.reason) } : {}) };
}
