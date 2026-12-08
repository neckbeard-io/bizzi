// bizzi-updater's HTTP API (docs/fleet-updates.md §6.3, deploy/README.md "Image updates"): the types the
// sidecar answers with and the fleet's client (client.ts, @bizzi/core imageUpdates.ts) reads.
//
//   GET  /healthz              "ok", no auth (compose healthcheck)
//   GET  /v1/status            managed containers, their images and image levels, what the registry has
//        ?refresh=1            skip the registry cache (10 min)
//   POST /v1/update            start an image update; 202 with the operation, 409 while another runs
//   GET  /v1/updates/<id>      one operation (the last 20 are kept, in memory)
//
// Every /v1 request needs `Authorization: Bearer <BIZZI_UPDATER_TOKEN>`.

/** OCI label carrying the image level (deploy/Dockerfile.node). */
export const IMAGE_LEVEL_LABEL = 'io.github.neckbeard-io.bizzi.image-level';
/** OCI label carrying the release version (release.yml). */
export const IMAGE_VERSION_LABEL = 'org.opencontainers.image.version';
/** The port the sidecar listens on inside the compose network. */
export const UPDATER_PORT = 7780;
/** Services the updater manages unless BIZZI_UPDATER_SERVICES says otherwise, in update order (hub last). */
export const DEFAULT_SERVICES: readonly string[] = ['node', 'hub'];
/** What to run by hand when there is no updater. */
export const MANUAL_IMAGE_UPDATE_COMMAND = 'docker compose pull && docker compose up -d';
/** Image tags the updater accepts: a Docker tag, nothing else (no digests, no other repositories). */
export const TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export type ContainerHealth = 'healthy' | 'unhealthy' | 'starting' | 'none';

export interface ImageInfo {
  /** The reference the container was created from, e.g. `ghcr.io/acme/bizzi-node:dev`. */
  ref: string;
  /** `ref` without the tag. */
  repository: string;
  tag: string;
  /** Local image id (`sha256:…`). */
  id: string;
  /** `io.github.neckbeard-io.bizzi.image-level`, null when the image has none. */
  level: number | null;
  /** `org.opencontainers.image.version`, null when the image has none (local builds). */
  version: string | null;
}

/** What the registry has for this repository. */
export interface AvailableImages {
  /** The container's own tag (normally the track tag, `latest` or `dev`) as the registry has it now. */
  tag: string;
  digest: string | null;
  level: number | null;
  version: string | null;
  /** The registry's `tag` is a different image from the one the container runs. */
  newer: boolean;
  /** Version tags above the running version, oldest first (at most 20). */
  newerTags: string[];
  checkedAt: string;
}

export interface ManagedContainer {
  service: string;
  name: string;
  id: string;
  /** Docker's state: running, exited, restarting, … */
  state: string;
  health: ContainerHealth;
  image: ImageInfo;
  available?: AvailableImages;
  /** Why `available` is missing (not in a registry, registry unreachable, …). */
  availableError?: string;
}

export interface UpdaterStatus {
  updater: { version: string; project: string; services: string[]; busy: boolean };
  containers: ManagedContainer[];
  /** Services the updater should manage but found no container for. */
  missing: string[];
  /** Old containers an interrupted update left behind (`<name>_bizzi-previous`). */
  leftovers: string[];
  lastUpdate: UpdateOperation | null;
}

export interface UpdateRequest {
  /** Image tag to pull for every service; default each container's current tag (its track). */
  tag?: string;
  /** Which services; default every managed one. */
  services?: string[];
  /** Refuse (before touching any container) when a pulled image's level is below this. */
  minImageLevel?: number;
  /** How long a recreated container gets to become healthy (default 300 s). */
  healthTimeoutSec?: number;
  /** Recreate even when the pulled image is the one already running. */
  force?: boolean;
}

export type ServiceUpdateState =
  | 'pending'
  | 'pulling'
  | 'pulled'
  | 'unchanged'
  | 'stopping'
  | 'starting'
  | 'healthy'
  | 'rolling-back'
  | 'rolled-back'
  | 'failed'
  | 'skipped';

export interface ServiceUpdate {
  service: string;
  container: string;
  state: ServiceUpdateState;
  from: { ref: string; id: string; level: number | null; version: string | null };
  to?: { ref: string; id: string; level: number | null; version: string | null };
  /** The new container's id once created. */
  containerId?: string;
  error?: string;
  /** Last lines the failed container printed. */
  output?: string;
  warnings?: string[];
}

export type UpdateOperationState = 'running' | 'succeeded' | 'unchanged' | 'rolled-back' | 'failed';

export interface UpdateOperation {
  id: string;
  state: UpdateOperationState;
  request: UpdateRequest;
  startedAt: string;
  finishedAt?: string;
  services: ServiceUpdate[];
  /** Why the whole operation stopped (pull failed, image level too low, …). */
  error?: string;
}

export interface UpdaterErrorBody {
  error: { code: 'unauthorized' | 'bad-request' | 'busy' | 'not-found' | 'internal'; message: string };
}
