// Hubs the window may talk to. The renderer's CSP only allows the local core (127.0.0.1) by default;
// each hub the user pairs with is added here, by origin, so connecting to it isn't blocked while any
// other site stays out of connect-src. Electron-free so it can be unit-tested.

/** Most hubs anyone keeps paired; older entries drop off first. */
export const MAX_HUBS = 20;

/**
 * The http(s) origin of a hub URL (`https://bizzi.example.com`, `wss://host/ws` → `https://host`), or null
 * when it isn't an http(s)/ws(s) URL with a host.
 */
export function hubOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const scheme = { 'http:': 'http:', 'https:': 'https:', 'ws:': 'http:', 'wss:': 'https:' }[url.protocol];
  if (!scheme || !url.hostname) return null;
  url.protocol = scheme;
  return url.origin;
}

/** CSP connect-src entries for these hub origins: the origin itself (pairing, tokens) and its WebSocket twin. */
export function hubConnectSources(origins: readonly string[]): string[] {
  return origins.flatMap((o) => [o, o.replace(/^http/, 'ws')]);
}

/** The saved list, keeping only valid, distinct origins (most recent last). */
export function parseHubOrigins(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { hubs?: unknown }).hubs) ? (raw as { hubs: unknown[] }).hubs : [];
  const out: string[] = [];
  for (const v of list) {
    const o = hubOrigin(v);
    if (o && o === v && !out.includes(o)) out.push(o);
  }
  return out.slice(-MAX_HUBS);
}

/** `origins` with `origin` added (moved to the end if present), capped at MAX_HUBS. */
export function withHub(origins: readonly string[], origin: string): string[] {
  return [...origins.filter((o) => o !== origin), origin].slice(-MAX_HUBS);
}
