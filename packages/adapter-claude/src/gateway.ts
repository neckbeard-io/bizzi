// Which models a login can really use. Claude Code lists the models it knows, and its aliases ("opus") move
// to new ones when it updates itself; a gateway (ANTHROPIC_BASE_URL, e.g. LiteLLM) may not offer those yet.
// The gateway says what it offers at GET /v1/models, so an alias can stand for the newest one that works.

import type { ModelOption } from '@bizzi/protocol';
import { loginSettings } from './complete.ts';

const TTL_MS = 5 * 60_000;
/** After a failure: ask again soon, but not for every message. */
const RETRY_MS = 30_000;
const TIMEOUT_MS = 4_000;

type Env = Record<string, string | undefined>;

interface ClaudeId {
  family: string;
  /** [major, minor] */
  version: [number, number];
  /** "[1m]" or "" */
  suffix: string;
}

/** A plain Claude model id ("claude-opus-5-5", dated or not, "[1m]" or not); undefined for anything else. */
export function parseClaudeId(id: string): ClaudeId | undefined {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  return m ? { family: m[1]!, version: [Number(m[2]), Number(m[3] ?? 0)], suffix: m[4] ?? '' } : undefined;
}

/** "claude-opus-5-5" → "Opus 5.5"; undefined for an id that isn't a plain Claude one. */
export function claudeName(id: string): string | undefined {
  const c = parseClaudeId(id);
  if (!c) return undefined;
  const [major, minor] = c.version;
  return `${c.family[0]!.toUpperCase()}${c.family.slice(1)} ${major}${minor ? `.${minor}` : ''}${c.suffix ? ' (1M context)' : ''}`;
}

export const bareId = (id: string): string => id.replace(/\[1m\]$/, '');
const newestFirst = (a: string, b: string): number => {
  const [x, y] = [parseClaudeId(a)!.version, parseClaudeId(b)!.version];
  return y[0] - x[0] || y[1] - x[1] || a.length - b.length;
};

/**
 * The model to use for `id` when only `offered` work: itself when offered (or when nothing is known), else the
 * newest of its family that isn't newer, else the family's newest. Undefined when the family isn't offered.
 */
export function usableModel(id: string, offered: ReadonlySet<string> | undefined): string | undefined {
  const want = parseClaudeId(id);
  if (!offered || !want || offered.has(id) || offered.has(bareId(id))) return id;
  const family = [...offered].filter((o) => parseClaudeId(o)?.family === want.family).sort(newestFirst);
  const older = family.find((o) => {
    const [major, minor] = parseClaudeId(o)!.version;
    return major < want.version[0] || (major === want.version[0] && minor <= want.version[1]);
  });
  const pick = older ?? family[0];
  return pick && bareId(pick) + want.suffix;
}

/** Claude Code's rows, corrected to what the login offers and what it runs by default (`applied`). */
export function accurateModels(rows: readonly ModelOption[], applied: string | undefined, offered: ReadonlySet<string> | undefined): ModelOption[] {
  const out: ModelOption[] = [];
  const shown = new Set<string>();
  const byId = new Map(rows.filter((r) => r.id !== 'default').flatMap((r) => [[r.id, r], [r.resolvesTo ?? r.id, r]] as const));
  for (const r of rows) {
    if (r.id === 'default') continue;
    const full = r.resolvesTo ?? r.id;
    const use = usableModel(full, offered);
    // An exact id that isn't offered is dropped; an alias moves to the model it can stand for.
    if (use === undefined || (use !== full && (r.resolvesTo === undefined || parseClaudeId(r.id)))) continue;
    shown.add(bareId(use));
    if (use === full) out.push(withName(r));
    else {
      const { description: _was, efforts: _old, ...rest } = r;
      const same = byId.get(use);
      out.push({ ...rest, resolvesTo: use, label: claudeName(use) ?? use, ...(same?.description ? { description: same.description } : {}), ...(same?.efforts ? { efforts: same.efforts } : {}) });
    }
  }
  // What the gateway offers beyond Claude Code's own list, one row per model.
  const names = new Set([...shown].map((id) => claudeName(id)));
  for (const id of [...(offered ?? [])].sort((a, b) => parseClaudeId(a)!.family.localeCompare(parseClaudeId(b)!.family) || newestFirst(a, b))) {
    const label = claudeName(id)!;
    if (names.has(label)) continue;
    names.add(label);
    out.push({ id, label });
  }
  const def = rows.find((r) => r.id === 'default');
  const runs = applied ?? def?.resolvesTo;
  const real = runs === undefined ? undefined : (usableModel(runs, offered) ?? runs);
  if (!real) return def ? [def, ...out] : out;
  const same = out.find((m) => bareId(m.resolvesTo ?? m.id) === bareId(real));
  const { efforts: defEfforts, ...base } = def ?? { id: 'default', label: 'Default' };
  const efforts = same?.efforts ?? (def?.resolvesTo === real ? defEfforts : undefined);
  // The description starts with the name: older windows read it from there.
  const name = claudeName(real) ?? same?.label ?? real;
  return [{ ...base, resolvesTo: real, description: name, isDefault: true, ...(efforts ? { efforts } : {}) }, ...out];
}

/** An alias row always says which version it is ("Opus" → "Opus 5.6"). */
function withName(r: ModelOption): ModelOption {
  const name = r.resolvesTo && !/\d/.test(r.label ?? '') ? claudeName(r.resolvesTo) : undefined;
  return name ? { ...r, label: name } : r;
}

/** Asks the gateway a Claude Code login goes through for its models; the answer is kept for 5 minutes. */
export class GatewayModels {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #cache = new Map<string, { until: number; ids: ReadonlySet<string> | undefined }>();
  readonly #inflight = new Map<string, Promise<ReadonlySet<string> | undefined>>();

  constructor(o: { fetch?: typeof fetch; now?: () => number } = {}) {
    this.#fetch = o.fetch ?? fetch;
    this.#now = o.now ?? Date.now;
  }

  /**
   * The plain Claude ids offered, or undefined when that isn't known: no gateway, no key to ask with, no
   * answer, or a list that doesn't name Claude models by their ids. Never throws.
   */
  async offered(processEnv: Env): Promise<ReadonlySet<string> | undefined> {
    // Settings' env goes over the process's, as Claude Code applies it.
    const env: Env = { ...processEnv, ...(loginSettings(processEnv)?.env as Env | undefined) };
    const base = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, '');
    if (!base || isAnthropic(base)) return undefined;
    const headers: Record<string, string> = { accept: 'application/json', 'anthropic-version': '2023-06-01' };
    for (const line of (env.ANTHROPIC_CUSTOM_HEADERS ?? '').split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`;
    else if (env.ANTHROPIC_API_KEY) headers['x-api-key'] = env.ANTHROPIC_API_KEY;
    const key = JSON.stringify([base, headers]);
    const hit = this.#cache.get(key);
    if (hit && this.#now() < hit.until) return hit.ids;
    let p = this.#inflight.get(key);
    if (!p) {
      p = this.#ask(base, headers).then(
        (ids) => {
          this.#cache.set(key, { until: this.#now() + TTL_MS, ids });
          return ids;
        },
        () => {
          // The last answer is still the best one there is.
          this.#cache.set(key, { until: this.#now() + RETRY_MS, ids: hit?.ids });
          return hit?.ids;
        },
      );
      this.#inflight.set(key, p);
      void p.finally(() => this.#inflight.delete(key));
    }
    return p;
  }

  async #ask(base: string, headers: Record<string, string>): Promise<ReadonlySet<string> | undefined> {
    const res = await this.#fetch(`${base}/v1/models?limit=1000`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { data?: { id?: unknown }[] };
    const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
    // A wildcard ("claude-*") lets more through than it names.
    if (ids.some((id) => id.includes('*'))) return undefined;
    const claude = ids.filter((id) => parseClaudeId(id));
    return claude.length ? new Set(claude) : undefined;
  }
}

function isAnthropic(base: string): boolean {
  try {
    return new URL(base).hostname === 'api.anthropic.com';
  } catch {
    return true;
  }
}
