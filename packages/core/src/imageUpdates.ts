// Image updates for container installs (docs/fleet-updates.md §6.3): when a build needs a newer image level
// than `MachineInfo.build.image`, the update client asks bizzi-updater (the optional compose sidecar with
// the Docker socket) to pull the image and recreate the containers. The node and hub learn where it is from
// BIZZI_UPDATER_URL and BIZZI_UPDATER_TOKEN. Without them the answer is `configured: false` with the
// command to run by hand, which the Fleet page shows as "needs a new image".

import {
  MANUAL_IMAGE_UPDATE_COMMAND,
  UpdaterClient,
  UpdaterClientError,
  type UpdateOperation,
  type UpdateRequest,
  type UpdaterStatus,
} from '@bizzi/updater';

export const UPDATER_URL_ENV = 'BIZZI_UPDATER_URL';
export const UPDATER_TOKEN_ENV = 'BIZZI_UPDATER_TOKEN';
export { MANUAL_IMAGE_UPDATE_COMMAND };

export interface ImageUpdatesOptions {
  /** Where to read the updater's URL and token; default what `holdUpdaterEnv()` took, else process.env. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** No updater: the image has to be updated by hand. */
export interface UpdaterNotConfigured {
  configured: false;
  reason: string;
  /** What to run next to docker-compose.yml. */
  command: string;
}

export interface UpdaterFailure {
  configured: true;
  ok: false;
  /** HTTP status, 0 when unreachable. */
  status: number;
  code: string;
  error: string;
  command: string;
}

export type UpdaterStatusResult = UpdaterNotConfigured | UpdaterFailure | { configured: true; ok: true; status: UpdaterStatus };
export type ImageUpdateResult = UpdaterNotConfigured | UpdaterFailure | { configured: true; ok: true; operation: UpdateOperation };

let held: NodeJS.ProcessEnv | undefined;

/**
 * Take BIZZI_UPDATER_URL and BIZZI_UPDATER_TOKEN out of this process's environment (so agents and terminals
 * the core spawns don't inherit the token) and keep them for the helpers below. Call once at start-up,
 * before anything is spawned. Returns whether an updater is configured.
 */
export function holdUpdaterEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  held = { ...held };
  for (const k of [UPDATER_URL_ENV, UPDATER_TOKEN_ENV]) {
    if (env[k] !== undefined) held[k] = env[k];
    delete env[k];
  }
  return !!(held[UPDATER_URL_ENV]?.trim() && held[UPDATER_TOKEN_ENV]?.trim());
}

export function updaterClient(o: ImageUpdatesOptions = {}): UpdaterClient | UpdaterNotConfigured {
  const env = o.env ?? held ?? process.env;
  const url = env[UPDATER_URL_ENV]?.trim();
  const token = env[UPDATER_TOKEN_ENV]?.trim();
  if (!url || !token) {
    return {
      configured: false,
      reason: !url ? `${UPDATER_URL_ENV} is not set (no bizzi-updater sidecar)` : `${UPDATER_TOKEN_ENV} is not set`,
      command: MANUAL_IMAGE_UPDATE_COMMAND,
    };
  }
  return new UpdaterClient({ url, token, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) });
}

function failure(err: unknown): UpdaterFailure {
  const e = err instanceof UpdaterClientError ? err : new UpdaterClientError(0, 'error', err instanceof Error ? err.message : String(err));
  return { configured: true, ok: false, status: e.status, code: e.code, error: e.message, command: MANUAL_IMAGE_UPDATE_COMMAND };
}

/** What bizzi-updater manages: containers, their images and image levels, what the registry has. */
export async function updaterStatus(o: ImageUpdatesOptions & { refresh?: boolean } = {}): Promise<UpdaterStatusResult> {
  const client = updaterClient(o);
  if (!(client instanceof UpdaterClient)) return client;
  try {
    return { configured: true, ok: true, status: await client.status(o.refresh) };
  } catch (err) {
    return failure(err);
  }
}

/**
 * Ask bizzi-updater to pull `tag` (default: each container's track tag) and recreate the containers. It
 * returns once the update has started: the caller may be one of the containers being recreated, so the
 * outcome is read afterwards with `imageUpdateResult(id)` or `updaterStatus()` (`lastUpdate`).
 */
export async function requestImageUpdate(request: UpdateRequest = {}, o: ImageUpdatesOptions = {}): Promise<ImageUpdateResult> {
  const client = updaterClient(o);
  if (!(client instanceof UpdaterClient)) return client;
  try {
    return { configured: true, ok: true, operation: await client.update(request) };
  } catch (err) {
    return failure(err);
  }
}

/** An earlier image update's outcome. */
export async function imageUpdateResult(id: string, o: ImageUpdatesOptions = {}): Promise<ImageUpdateResult> {
  const client = updaterClient(o);
  if (!(client instanceof UpdaterClient)) return client;
  try {
    return { configured: true, ok: true, operation: await client.operation(id) };
  } catch (err) {
    return failure(err);
  }
}
