// What the hub asks GitHub and nodejs.org for fleet updates (fleet-updates.md §3.2, §7): whether a fast build's
// commit is on origin/dev, the releases to mirror, and checksum files.

import { BizziError, NODE_DIST_BASE_URL, nodeDistFile } from '@bizzi/protocol';

export const DEFAULT_REPO = 'neckbeard-io/bizzi';
export const GITHUB_API = 'https://api.github.com';
export const NODE_DIST_BASE = NODE_DIST_BASE_URL;
/** The official Node archive names live in @bizzi/protocol (the bundle builder uses them too). */
export { nodeDistFile };

export interface GitHubOptions {
  /** `owner/name` (default neckbeard-io/bizzi). */
  repo?: string;
  /** API base (default https://api.github.com). */
  apiUrl?: string;
  /** Optional token, for rate limits. */
  token?: string;
  fetch?: typeof fetch;
}

export interface ReleaseAsset {
  name: string;
  size: number;
  browser_download_url: string;
}

export interface Release {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  created_at?: string;
  published_at?: string;
  assets: ReleaseAsset[];
}

export class GitHub {
  readonly repo: string;
  readonly #api: string;
  readonly #token: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #onDev = new Set<string>();

  constructor(o: GitHubOptions = {}) {
    this.repo = o.repo ?? DEFAULT_REPO;
    this.#api = (o.apiUrl ?? GITHUB_API).replace(/\/+$/, '');
    this.#token = o.token;
    this.#fetch = o.fetch ?? fetch;
  }

  get fetch(): typeof fetch {
    return this.#fetch;
  }

  #headers(): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/vnd.github+json', 'user-agent': 'bizzi-hub', 'x-github-api-version': '2022-11-28' };
    if (this.#token) h.authorization = `Bearer ${this.#token}`;
    return h;
  }

  async #json(path: string): Promise<{ status: number; body: unknown }> {
    const res = await this.#fetch(`${this.#api}${path}`, { headers: this.#headers() });
    const body: unknown = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    return { status: res.status, body };
  }

  /**
   * Whether `commit` is on the `dev` branch (an ancestor of it, or its head). Positive answers are cached: a
   * commit stays on dev. Throws when GitHub can't be asked.
   */
  async commitOnDev(commit: string): Promise<boolean> {
    if (this.#onDev.has(commit)) return true;
    const { status, body } = await this.#json(`/repos/${this.repo}/compare/${commit}...dev`);
    if (status === 404) return false;
    if (status !== 200) throw new BizziError('unsupported', `GitHub answered ${status} when asked whether ${commit.slice(0, 10)} is on dev`);
    const state = (body as { status?: unknown }).status;
    const ok = state === 'ahead' || state === 'identical';
    if (ok) this.#onDev.add(commit);
    return ok;
  }

  /** Whether `head` is `base` or a descendant of it (`base` is an ancestor). Throws when GitHub can't be asked. */
  async commitAtOrAfter(base: string, head: string): Promise<boolean> {
    if (base === head) return true;
    const { status, body } = await this.#json(`/repos/${this.repo}/compare/${base}...${head}`);
    if (status === 404) return false;
    if (status !== 200) throw new BizziError('unsupported', `GitHub answered ${status} comparing ${base.slice(0, 10)} with ${head.slice(0, 10)}`);
    const state = (body as { status?: unknown }).status;
    return state === 'ahead' || state === 'identical';
  }

  /** The newest releases (drafts left out). */
  async releases(perPage = 20): Promise<Release[]> {
    const { status, body } = await this.#json(`/repos/${this.repo}/releases?per_page=${perPage}`);
    if (status !== 200 || !Array.isArray(body)) throw new Error(`GitHub answered ${status} for the release list`);
    return (body as Release[]).filter((r) => r && typeof r.tag_name === 'string' && !r.draft && Array.isArray(r.assets));
  }

  /** GET a URL (assets, nodejs.org); throws unless 200. */
  async download(url: string, maxBytes?: number): Promise<Response> {
    const res = await this.#fetch(url, { headers: { 'user-agent': 'bizzi-hub', accept: 'application/octet-stream' }, redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`GET ${url}: HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length'));
    if (maxBytes !== undefined && Number.isFinite(len) && len > maxBytes) {
      await res.body.cancel();
      throw new Error(`GET ${url}: ${len} bytes is more than ${maxBytes}`);
    }
    return res;
  }

  async text(url: string, maxBytes = 1024 * 1024): Promise<string> {
    const res = await this.download(url, maxBytes);
    const text = await res.text();
    if (text.length > maxBytes) throw new Error(`GET ${url}: too large`);
    return text;
  }
}

/** `<hex>  <name>` lines (sha256sum / SHASUMS256.txt format) → name → hex. */
export function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
    if (m) out.set(m[2]!.replace(/^\.\//, ''), m[1]!);
  }
  return out;
}
