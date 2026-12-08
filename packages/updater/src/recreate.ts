// Recreating a container from a new image with the same config, the way `docker compose up` would: same
// name, labels (with compose's image label moved to the new image), env, command, volumes, networks and
// host config. What the old image itself provided (its env, labels, entrypoint, workdir, healthcheck, …)
// is left out, so the new image's values apply: a container created from image level 1 must not carry
// BIZZI_IMAGE_LEVEL=1 into image level 2.

import type { ContainerConfig, ContainerInspect, EndpointSettings, ImageInspect } from './docker.ts';

/**
 * compose's label for the image it created the container from; `docker compose up` recreates the container when
 * it differs from what the service's image resolves to. It's the image id on the classic image store and the
 * platform manifest's digest on the containerd store, so the updater passes in the matching value (updater.ts).
 */
export const COMPOSE_IMAGE_LABEL = 'com.docker.compose.image';

export interface CreateSpec {
  body: Record<string, unknown>;
  warnings: string[];
  /** Networks to connect after create (the create call takes one endpoint on older engines). */
  extraNetworks: Array<[string, EndpointSettings]>;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function withoutImageEntries<T>(own: Record<string, T> | null | undefined, image: Record<string, T> | null | undefined): Record<string, T> | undefined {
  if (!own) return undefined;
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(own)) if (!image || !(k in image) || !same(image[k], v)) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

function endpointConfig(ep: EndpointSettings, shortId: string): EndpointSettings {
  const out: EndpointSettings = {};
  const aliases = (ep.Aliases ?? []).filter((a) => a !== shortId);
  if (aliases.length) out.Aliases = aliases;
  if (ep.Links?.length) out.Links = ep.Links;
  if (ep.IPAMConfig && Object.values(ep.IPAMConfig).some((v) => v !== null && v !== '' && !(Array.isArray(v) && !v.length))) out.IPAMConfig = ep.IPAMConfig;
  if (ep.DriverOpts && Object.keys(ep.DriverOpts).length) out.DriverOpts = ep.DriverOpts;
  if (typeof ep.GwPriority === 'number' && ep.GwPriority !== 0) out.GwPriority = ep.GwPriority;
  return out;
}

function bindTarget(bind: string): string | undefined {
  // src:dst[:opts]; Windows paths aren't a concern on a Linux daemon.
  return bind.split(':')[1];
}

/**
 * `oldImage` undefined: the old image is gone (on the containerd store an image whose tag moved can disappear
 * while its container runs). Then the new image stands in for it: env vars and labels it defines are taken
 * from it, so a value set in compose for a variable the image also sets is lost (`warnings` says so).
 */
export function buildCreateSpec(old: ContainerInspect, oldImage: ImageInspect | undefined, newImage: ImageInspect, ref: string, composeImage: string = newImage.Id): CreateSpec {
  const shortId = old.Id.slice(0, 12);
  const img: ContainerConfig = (oldImage ?? newImage).Config ?? { Image: '' };
  const warnings: string[] = [];
  const config: ContainerConfig = { ...old.Config, Image: ref };

  if (config.Hostname === shortId) delete config.Hostname;
  delete config.MacAddress; // deprecated here; and a copied MAC would be the old container's
  const imgEnv = new Set(img.Env ?? []);
  const imgEnvKeys = new Set((img.Env ?? []).map((e) => e.split('=')[0]));
  const env = (old.Config.Env ?? []).filter((e) => (oldImage ? !imgEnv.has(e) : !imgEnvKeys.has(e.split('=')[0])));
  if (!oldImage) warnings.push(`the old image is gone; env vars and labels ${ref} defines are taken from it`);
  if (env.length) config.Env = env;
  else delete config.Env;

  const labels = oldImage
    ? (withoutImageEntries(old.Config.Labels, img.Labels) ?? {})
    : Object.fromEntries(Object.entries(old.Config.Labels ?? {}).filter(([k]) => !(k in (img.Labels ?? {}))));
  if (old.Config.Labels && COMPOSE_IMAGE_LABEL in old.Config.Labels) labels[COMPOSE_IMAGE_LABEL] = composeImage;
  if (Object.keys(labels).length) config.Labels = labels;
  else delete config.Labels;

  for (const k of ['Cmd', 'Entrypoint', 'WorkingDir', 'User', 'StopSignal', 'Healthcheck', 'OnBuild', 'Shell', 'ArgsEscaped'] as const) {
    if (k in config && same(config[k], img[k])) delete config[k];
  }
  for (const k of ['ExposedPorts', 'Volumes'] as const) {
    const rest = withoutImageEntries(old.Config[k] as Record<string, unknown> | null | undefined, img[k] as Record<string, unknown> | null | undefined);
    if (rest) config[k] = rest;
    else delete config[k];
  }

  const hostConfig: Record<string, unknown> = structuredClone(old.HostConfig);
  // Anonymous volumes (an image's VOLUME without a named volume or bind) would come back empty; keep them,
  // as compose does.
  const mounts = [...((hostConfig.Mounts as Array<Record<string, unknown>> | null | undefined) ?? [])];
  const covered = new Set<string>([
    ...mounts.map((m) => String(m.Target ?? '')),
    ...((hostConfig.Binds as string[] | null | undefined) ?? []).map(bindTarget).filter((t): t is string => !!t),
  ]);
  for (const m of old.Mounts ?? []) {
    if (m.Type === 'volume' && m.Name && !covered.has(m.Destination)) {
      mounts.push({ Type: 'volume', Source: m.Name, Target: m.Destination, ReadOnly: m.RW === false });
      covered.add(m.Destination);
    }
  }
  if (mounts.length) hostConfig.Mounts = mounts;

  const networks = Object.entries(old.NetworkSettings.Networks ?? {});
  const mode = String(hostConfig.NetworkMode ?? '');
  const primaryName = networks.find(([n]) => n === mode)?.[0] ?? (mode === 'default' ? networks.find(([n]) => n === 'bridge')?.[0] : undefined) ?? networks[0]?.[0];
  const ownStack = mode === 'host' || mode === 'none' || mode.startsWith('container:');
  const body: Record<string, unknown> = { ...config, HostConfig: hostConfig };
  const extraNetworks: Array<[string, EndpointSettings]> = [];
  if (!ownStack && primaryName) {
    body.NetworkingConfig = { EndpointsConfig: { [primaryName]: endpointConfig(old.NetworkSettings.Networks![primaryName]!, shortId) } };
    for (const [n, ep] of networks) if (n !== primaryName) extraNetworks.push([n, endpointConfig(ep, shortId)]);
  }
  return { body, extraNetworks, warnings };
}
