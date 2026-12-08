// What the registry has: the image a tag points at now (digest, image level, version) and the version tags
// above the running one. OCI Distribution API with anonymous bearer tokens (ghcr.io, Docker Hub); private
// registries aren't supported yet.

import { IMAGE_LEVEL_LABEL, IMAGE_VERSION_LABEL } from './api.ts';

export interface ImageRepository {
  /** Registry host as Docker names it (`docker.io` for Docker Hub). */
  registry: string;
  /** Repository path in that registry (`library/node`, `acme/bizzi-node`). */
  path: string;
}

/** Split `ghcr.io/acme/bizzi-node` (no tag) into registry and path, as Docker does. */
export function parseRepository(repository: string): ImageRepository {
  const parts = repository.split('/');
  const first = parts[0] ?? '';
  if (parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    return { registry: first, path: parts.slice(1).join('/') };
  }
  return { registry: 'docker.io', path: parts.length === 1 ? `library/${repository}` : repository };
}

/** Split an image reference into repository and tag (`latest` when it has none). Digest references → undefined. */
export function parseImageRef(ref: string): { repository: string; tag: string } | undefined {
  if (!ref || ref.includes('@') || ref.startsWith('sha256:')) return undefined;
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  if (colon > slash) return { repository: ref.slice(0, colon), tag: ref.slice(colon + 1) };
  return { repository: ref, tag: 'latest' };
}

type Semver = { core: [number, number, number]; pre: string[] };

export function parseVersion(v: string): Semver | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
  if (!m) return undefined;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

/** Semver precedence; undefined when either isn't a version. */
export function compareVersions(a: string, b: string): number | undefined {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return undefined;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
  if (!x.pre.length || !y.pre.length) return (x.pre.length ? -1 : 0) + (y.pre.length ? 1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** Version tags above `current`, oldest first. A stable `current` only sees stable versions. */
export function newerVersionTags(tags: string[], current: string | null, max = 20): string[] {
  if (!current || !parseVersion(current)) return [];
  const stableOnly = parseVersion(current)!.pre.length === 0;
  return tags
    .filter((t) => {
      const v = parseVersion(t);
      if (!v || (stableOnly && v.pre.length)) return false;
      return (compareVersions(t, current) ?? 0) > 0;
    })
    .sort((a, b) => compareVersions(a, b) ?? 0)
    .slice(-max);
}

export interface RemoteImage {
  digest: string | null;
  level: number | null;
  version: string | null;
}

export interface Platform {
  os?: string;
  architecture?: string;
  variant?: string;
}

export interface RegistryOptions {
  fetch?: typeof fetch;
  /** Hosts reached over plain http (tests, a local registry). */
  insecure?: string[];
  timeoutMs?: number;
}

const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export class Registry {
  readonly #fetch: typeof fetch;
  readonly #insecure: Set<string>;
  readonly #timeoutMs: number;
  readonly #tokens = new Map<string, string>();

  constructor(o: RegistryOptions = {}) {
    this.#fetch = o.fetch ?? fetch;
    this.#insecure = new Set(o.insecure ?? []);
    this.#timeoutMs = o.timeoutMs ?? 15_000;
  }

  #base(r: ImageRepository): string {
    const host = r.registry === 'docker.io' ? 'registry-1.docker.io' : r.registry;
    return `${this.#insecure.has(r.registry) ? 'http' : 'https'}://${host}/v2/${r.path}`;
  }

  async #get(r: ImageRepository, url: string, accept?: string): Promise<Response> {
    const key = `${r.registry}/${r.path}`;
    const send = (token?: string) =>
      this.#fetch(url, {
        headers: { ...(accept ? { accept } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    let res = await send(this.#tokens.get(key));
    if (res.status === 401) {
      const token = await this.#token(res.headers.get('www-authenticate'));
      if (token) {
        this.#tokens.set(key, token);
        res = await send(token);
      }
    }
    if (!res.ok) throw new Error(`registry ${r.registry}: ${res.status} for ${new URL(url).pathname}`);
    return res;
  }

  async #token(challenge: string | null): Promise<string | undefined> {
    if (!challenge || !/^bearer /i.test(challenge)) return undefined;
    const params = new Map<string, string>();
    for (const m of challenge.slice(7).matchAll(/(\w+)="([^"]*)"/g)) params.set(m[1]!.toLowerCase(), m[2]!);
    const realm = params.get('realm');
    if (!realm) return undefined;
    const url = new URL(realm);
    for (const k of ['service', 'scope']) if (params.get(k)) url.searchParams.set(k, params.get(k)!);
    const res = await this.#fetch(url, { signal: AbortSignal.timeout(this.#timeoutMs) });
    if (!res.ok) throw new Error(`registry token: ${res.status}`);
    const body = (await res.json()) as { token?: string; access_token?: string };
    return body.token ?? body.access_token;
  }

  async tags(repository: string): Promise<string[]> {
    const r = parseRepository(repository);
    const res = await this.#get(r, `${this.#base(r)}/tags/list?n=1000`);
    const body = (await res.json()) as { tags?: string[] | null };
    return body.tags ?? [];
  }

  /** The image `tag` points at: its digest (as `RepoDigests` shows it) and, for `platform`, its labels. */
  async resolve(repository: string, tag: string, platform: Platform = {}): Promise<RemoteImage> {
    const r = parseRepository(repository);
    const res = await this.#get(r, `${this.#base(r)}/manifests/${encodeURIComponent(tag)}`, MANIFEST_TYPES);
    const digest = res.headers.get('docker-content-digest');
    let manifest = (await res.json()) as {
      manifests?: Array<{ digest: string; platform?: { os?: string; architecture?: string; variant?: string } }>;
      config?: { digest: string };
    };
    if (manifest.manifests) {
      const pick =
        manifest.manifests.find(
          (m) =>
            m.platform?.os === (platform.os ?? 'linux') &&
            m.platform?.architecture === (platform.architecture ?? 'amd64') &&
            (!platform.variant || !m.platform?.variant || m.platform.variant === platform.variant),
        ) ?? manifest.manifests.find((m) => m.platform?.os !== 'unknown');
      if (!pick) return { digest, level: null, version: null };
      manifest = (await (await this.#get(r, `${this.#base(r)}/manifests/${pick.digest}`, MANIFEST_TYPES)).json()) as typeof manifest;
    }
    if (!manifest.config?.digest) return { digest, level: null, version: null };
    const config = (await (await this.#get(r, `${this.#base(r)}/blobs/${manifest.config.digest}`)).json()) as {
      config?: { Labels?: Record<string, string> | null };
    };
    const labels = config.config?.Labels ?? {};
    return { digest, level: parseLevel(labels[IMAGE_LEVEL_LABEL]), version: labels[IMAGE_VERSION_LABEL] ?? null };
  }
}

export function parseLevel(v: string | undefined | null): number | null {
  return v && /^\d{1,6}$/.test(v.trim()) ? Number(v.trim()) : null;
}
