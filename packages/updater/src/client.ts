// A client for bizzi-updater's API (api.ts), used by the node and hub (@bizzi/core imageUpdates.ts).

import type { UpdateOperation, UpdateRequest, UpdaterErrorBody, UpdaterStatus } from './api.ts';

export class UpdaterClientError extends Error {
  /** HTTP status, or 0 when the updater couldn't be reached. */
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'UpdaterClientError';
    this.status = status;
    this.code = code;
  }
}

export interface UpdaterClientOptions {
  url: string;
  token: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class UpdaterClient {
  readonly #url: string;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(o: UpdaterClientOptions) {
    this.#url = o.url.replace(/\/+$/, '');
    this.#token = o.token;
    this.#timeoutMs = o.timeoutMs ?? 60_000;
    this.#fetch = o.fetch ?? fetch;
  }

  async #call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#url}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.#token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (err) {
      throw new UpdaterClientError(0, 'unreachable', `bizzi-updater at ${this.#url} is unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const e = (json as UpdaterErrorBody | undefined)?.error;
      throw new UpdaterClientError(res.status, e?.code ?? 'http', e?.message ?? `bizzi-updater answered ${res.status}`);
    }
    return json as T;
  }

  status(refresh = false): Promise<UpdaterStatus> {
    return this.#call('GET', `/v1/status${refresh ? '?refresh=1' : ''}`);
  }

  /** Starts the update and returns at once; follow it with `operation(id)` or `status().lastUpdate`. */
  update(request: UpdateRequest = {}): Promise<UpdateOperation> {
    return this.#call('POST', '/v1/update', request);
  }

  operation(id: string): Promise<UpdateOperation> {
    return this.#call('GET', `/v1/updates/${encodeURIComponent(id)}`);
  }
}
