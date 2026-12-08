// The core's side of the overlay contract (contract.ts): stage a new core on the data volume and ask
// the image's supervisor to switch to it. Not wired into an update flow yet; the update client calls
// it: `stageCore` → `requestCoreSwitch` → drain → `process.exit(CORE_SWITCH_EXIT_CODE)`.

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BizziError } from '@bizzi/protocol';
import {
  CANDIDATE_FILE,
  COMPLETE_FILE,
  CORE_ENTRY,
  CORE_SWITCH_EXIT_CODE,
  CORE_TREE,
  ENV_CORE_ROOT,
  ENV_SUPERVISED,
  coreDir,
  isCoreId,
  isStagedCore,
  writeJsonAtomic,
  type CoreCandidate,
} from './contract.ts';

/**
 * The overlay root when this process runs under the image supervisor (so it can switch cores), else
 * null: desktop and host installs, or a container started with BIZZI_SUPERVISOR=0.
 */
export function supervisedCoreRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  return env[ENV_SUPERVISED] === '1' && env[ENV_CORE_ROOT] ? env[ENV_CORE_ROOT] : null;
}

function invalidId(id: string): BizziError {
  return new BizziError('bad_request', `not a core id: ${JSON.stringify(id)}`);
}

/**
 * Stages core `id` under `<coreRoot>/<id>/`. `fill` writes `core/` (and optionally `node/`) into the
 * dir it is given; it is a temp dir renamed into place once `core/apps/cli/src/main.ts` is there, so a
 * crash mid-way never leaves a dir that looks staged. Returns the core dir. Already staged: no-op.
 */
export async function stageCore(coreRoot: string, id: string, fill: (dir: string) => void | Promise<void>): Promise<string> {
  if (!isCoreId(id)) throw invalidId(id);
  const target = coreDir(coreRoot, id);
  if (isStagedCore(coreRoot, id)) return target;
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  mkdirSync(tmp, { recursive: true });
  try {
    await fill(tmp);
    if (!existsSync(join(tmp, CORE_TREE, CORE_ENTRY))) {
      throw new BizziError('bad_request', `staged core ${id} has no ${CORE_TREE}/${CORE_ENTRY}`);
    }
    writeFileSync(join(tmp, COMPLETE_FILE), new Date().toISOString() + '\n');
    rmSync(target, { recursive: true, force: true });
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return target;
}

/**
 * Names staged core `id` as the candidate and returns the exit code to leave with. The caller drains
 * first (or after), then exits with it; the supervisor starts the candidate and falls back if it
 * isn't healthy within 60 s. The outcome shows up in `readCoreState(coreRoot)` after the restart.
 */
export function requestCoreSwitch(coreRoot: string, id: string, reason?: string): number {
  if (!isCoreId(id)) throw invalidId(id);
  if (!isStagedCore(coreRoot, id)) throw new BizziError('not_found', `core ${id} is not staged in ${coreRoot}`);
  const candidate: CoreCandidate = { core: id, requestedAt: new Date().toISOString(), ...(reason ? { reason } : {}) };
  writeJsonAtomic(join(coreRoot, CANDIDATE_FILE), candidate);
  return CORE_SWITCH_EXIT_CODE;
}

/** Withdraws a pending switch request (e.g. the drain was cancelled). */
export function cancelCoreSwitch(coreRoot: string): void {
  rmSync(join(coreRoot, CANDIDATE_FILE), { force: true });
}
