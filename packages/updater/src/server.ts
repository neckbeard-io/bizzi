// bizzi-updater's HTTP API (api.ts). Meant for the compose project's private network only: no published
// port, and every /v1 call needs the shared secret.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { UpdaterErrorBody } from './api.ts';
import { RequestError, type Updater, type UpdaterLogger } from './updater.ts';

const MAX_BODY = 16 * 1024;

export interface UpdaterServerOptions {
  updater: Updater;
  token: string;
  logger?: UpdaterLogger;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Constant-time check of `Authorization: Bearer <token>`. */
export function authorized(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!m || !token) return false;
  return timingSafeEqual(digest(m[1]!.trim()), digest(token));
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', 'cache-control': 'no-store' });
  res.end(text);
}

function fail(res: ServerResponse, status: number, code: UpdaterErrorBody['error']['code'], message: string): void {
  send(res, status, { error: { code, message } } satisfies UpdaterErrorBody);
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new RequestError('bad-request', 'body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new RequestError('bad-request', 'body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createUpdaterServer(o: UpdaterServerOptions): Server {
  const log = o.logger ?? { log: () => {} };
  return createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      if (err instanceof RequestError) return fail(res, err.code === 'busy' ? 409 : 400, err.code, err.message);
      log.log('error', 'request failed', { method: req.method, path: req.url?.split('?')[0], err: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) fail(res, 500, 'internal', err instanceof Error ? err.message : String(err));
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://updater');
    if (url.pathname === '/healthz') return send(res, 200, 'ok');
    if (!url.pathname.startsWith('/v1/')) return fail(res, 404, 'not-found', 'not found');
    if (!authorized(req.headers.authorization, o.token)) {
      log.log('warn', 'refused a request without the updater token', { method: req.method, path: url.pathname, from: req.socket.remoteAddress });
      return fail(res, 401, 'unauthorized', 'missing or wrong updater token');
    }
    if (req.method === 'GET' && url.pathname === '/v1/status') {
      return send(res, 200, await o.updater.status(url.searchParams.get('refresh') === '1'));
    }
    if (req.method === 'POST' && url.pathname === '/v1/update') {
      const op = await o.updater.startUpdate(await readBody(req));
      log.log('info', 'image update requested', { id: op.id, from: req.socket.remoteAddress, ...op.request });
      return send(res, 202, op);
    }
    const m = /^\/v1\/updates\/([A-Za-z0-9_]{1,40})$/.exec(url.pathname);
    if (req.method === 'GET' && m) {
      const op = o.updater.operation(m[1]!);
      return op ? send(res, 200, op) : fail(res, 404, 'not-found', 'no such update');
    }
    return fail(res, 404, 'not-found', 'not found');
  }
}
