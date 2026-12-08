// A fake Docker Engine API on a unix socket: just enough state (containers, images, a "remote" for pulls)
// for the updater's calls, and a log of what it was asked to do.

import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContainerInspect, ImageInspect } from '../src/docker.ts';

/** How a container from this image behaves once started. */
export type Behaviour = 'healthy' | 'unhealthy' | 'starting' | 'exit' | 'no-healthcheck';

export interface FakeImage extends ImageInspect {
  behaviour?: Behaviour;
  /** containerd image store: the platform manifest's digest, answered when inspected with ?platform=. */
  manifestId?: string;
}

export interface FakeContainer extends ContainerInspect {
  createBody?: Record<string, unknown>;
}

let seq = 0;
const hex = (n: number) => n.toString(16).padStart(64, '0');

export class FakeDocker {
  readonly socketPath: string;
  readonly server: Server;
  readonly containers = new Map<string, FakeContainer>();
  /** Local images by id. */
  readonly images = new Map<string, FakeImage>();
  /** Local tags: ref → image id. */
  readonly tags = new Map<string, string>();
  /** What a pull of `repo:tag` gets (image id), or an error message. */
  readonly remote = new Map<string, string | { error: string }>();
  readonly calls: string[] = [];
  /** Connect calls: [network, container id]. */
  readonly connects: Array<[string, string]> = [];

  constructor() {
    this.socketPath = join(mkdtempSync(join(tmpdir(), 'bizzi-fake-docker-')), 'docker.sock');
    this.server = createServer((req, res) => {
      void this.#handle(req).then(
        ({ status, body, raw }) => {
          res.writeHead(status, { 'content-type': raw ? 'application/vnd.docker.raw-stream' : 'application/json' });
          res.end(raw ?? (body === undefined ? '' : JSON.stringify(body)));
        },
        (err: Error) => {
          res.writeHead(500);
          res.end(JSON.stringify({ message: err.message }));
        },
      );
    });
  }

  listen(): Promise<void> {
    return new Promise((r) => this.server.listen(this.socketPath, r));
  }

  close(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }

  addImage(ref: string | null, img: Partial<FakeImage> & { level?: number; env?: string[]; labels?: Record<string, string> }): FakeImage {
    const id = `sha256:${hex(++seq)}`;
    const image: FakeImage = {
      Id: id,
      RepoTags: ref ? [ref] : [],
      RepoDigests: img.RepoDigests ?? [],
      Os: 'linux',
      Architecture: 'arm64',
      behaviour: img.behaviour ?? 'healthy',
      Config: {
        Image: '',
        Env: img.env ?? ['PATH=/usr/local/bin:/usr/bin', ...(img.level !== undefined ? [`BIZZI_IMAGE_LEVEL=${img.level}`] : [])],
        Labels: { ...(img.level !== undefined ? { 'io.github.neckbeard-io.bizzi.image-level': String(img.level) } : {}), ...img.labels },
        Cmd: ['node', 'apps/cli/src/main.ts', 'serve'],
        Entrypoint: ['tini', '--', 'bizzi-entrypoint'],
        WorkingDir: '/app',
        Volumes: { '/data': {}, '/home/bizzi': {} },
        ExposedPorts: { '7777/tcp': {} },
        Healthcheck: { Test: ['CMD-SHELL', 'curl -fsS http://127.0.0.1:7777/healthz'] },
      },
    };
    this.images.set(id, image);
    if (ref) this.tags.set(ref, id);
    return image;
  }

  /** A compose-made container of `service` in `project`, running `ref`. */
  addContainer(o: { project: string; service: string; ref: string; env?: string[]; oneoff?: boolean; name?: string; networks?: string[] }): FakeContainer {
    const imageId = this.tags.get(o.ref)!;
    const image = this.images.get(imageId)!;
    const id = hex(++seq + 1000).slice(0, 64).replace(/^0+/, (z) => 'c'.repeat(z.length));
    const name = o.name ?? `${o.project}-${o.service}-1`;
    const networks = o.networks ?? [`${o.project}_internal`];
    const c: FakeContainer = {
      Id: id,
      Name: `/${name}`,
      Image: imageId,
      State: { Status: 'running', Running: true, Health: { Status: 'healthy' } },
      RestartCount: 0,
      Config: {
        Hostname: id.slice(0, 12),
        Image: o.ref,
        Env: [...(o.env ?? []), ...(image.Config!.Env ?? [])],
        Labels: {
          ...image.Config!.Labels,
          'com.docker.compose.project': o.project,
          'com.docker.compose.service': o.service,
          'com.docker.compose.oneoff': o.oneoff ? 'True' : 'False',
          'com.docker.compose.config-hash': 'abc123',
          'com.docker.compose.image': imageId,
        },
        Cmd: ['node', 'apps/cli/src/main.ts', o.service === 'hub' ? 'hub' : 'serve', '--port', '7777'],
        Entrypoint: image.Config!.Entrypoint ?? null,
        WorkingDir: '/app',
        Volumes: image.Config!.Volumes ?? null,
        ExposedPorts: image.Config!.ExposedPorts ?? null,
        Healthcheck: image.Config!.Healthcheck ?? null,
        StopTimeout: 120,
      },
      HostConfig: {
        NetworkMode: networks[0],
        RestartPolicy: { Name: 'unless-stopped' },
        Init: true,
        Binds: ['/srv/bizzi/workspaces:/workspaces:rw'],
        Mounts: [{ Type: 'volume', Source: `${o.project}_${o.service}-data`, Target: '/data' }],
      },
      Mounts: [
        { Type: 'volume', Name: `${o.project}_${o.service}-data`, Destination: '/data', RW: true },
        { Type: 'volume', Name: 'f'.repeat(64), Destination: '/home/bizzi', RW: true },
        { Type: 'bind', Source: '/srv/bizzi/workspaces', Destination: '/workspaces', RW: true },
      ],
      NetworkSettings: {
        Networks: Object.fromEntries(networks.map((n) => [n, { Aliases: [name, o.service, id.slice(0, 12)], NetworkID: `net-${n}`, IPAddress: '172.20.0.5' }])),
      },
    };
    this.containers.set(id, c);
    return c;
  }

  find(idOrName: string): FakeContainer | undefined {
    const n = idOrName.replace(/^\//, '');
    return this.containers.get(n) ?? [...this.containers.values()].find((c) => c.Name === `/${n}` || c.Id.startsWith(n));
  }

  byName(name: string): FakeContainer | undefined {
    return [...this.containers.values()].find((c) => c.Name === `/${name}`);
  }

  async #handle(req: IncomingMessage): Promise<{ status: number; body?: unknown; raw?: Buffer }> {
    const url = new URL(req.url ?? '/', 'http://docker');
    const p = url.pathname;
    const body = await new Promise<unknown>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const t = Buffer.concat(chunks).toString();
        resolve(t ? JSON.parse(t) : undefined);
      });
    });
    this.calls.push(`${req.method} ${p}`);
    const notFound = { status: 404, body: { message: 'No such object' } };
    let m: RegExpExecArray | null;

    if (req.method === 'GET' && p === '/containers/json') {
      const labels = (JSON.parse(url.searchParams.get('filters') ?? '{}') as { label?: string[] }).label ?? [];
      const list = [...this.containers.values()].filter((c) =>
        labels.every((l) => {
          const [k, v] = l.split('=');
          return c.Config.Labels?.[k!] === v;
        }),
      );
      return { status: 200, body: list.map((c) => ({ Id: c.Id, Names: [c.Name], Image: c.Config.Image, State: c.State.Status, Labels: c.Config.Labels })) };
    }
    if ((m = /^\/containers\/([^/]+)\/json$/.exec(p)) && req.method === 'GET') {
      const c = this.find(decodeURIComponent(m[1]!));
      if (!c) return notFound;
      const { createBody: _drop, ...rest } = c;
      return { status: 200, body: rest };
    }
    if ((m = /^\/images\/(.+)\/json$/.exec(p)) && req.method === 'GET') {
      const ref = decodeURIComponent(m[1]!);
      const img = this.images.get(ref) ?? this.images.get(this.tags.get(ref) ?? '');
      if (!img) return notFound;
      const { behaviour: _b, manifestId, ...rest } = img;
      return { status: 200, body: url.searchParams.get('platform') && manifestId ? { ...rest, Id: manifestId } : rest };
    }
    if ((m = /^\/images\/(.+)\/tag$/.exec(p)) && req.method === 'POST') {
      const src = decodeURIComponent(m[1]!);
      const id = this.images.has(src) ? src : this.tags.get(src);
      if (!id || !this.images.has(id)) return notFound;
      this.tags.set(`${url.searchParams.get('repo')}:${url.searchParams.get('tag')}`, id);
      return { status: 201 };
    }
    if (p === '/images/create' && req.method === 'POST') {
      const ref = `${url.searchParams.get('fromImage')}:${url.searchParams.get('tag')}`;
      const r = this.remote.get(ref);
      if (!r) return { status: 404, body: { message: `manifest for ${ref} not found` } };
      if (typeof r !== 'string') return { status: 200, raw: Buffer.from(`{"status":"Pulling"}\n{"errorDetail":{"message":"${r.error}"},"error":"${r.error}"}\n`) };
      this.tags.set(ref, r);
      return { status: 200, raw: Buffer.from('{"status":"Pulling"}\n{"status":"Downloaded newer image"}\n') };
    }
    if (p === '/containers/create' && req.method === 'POST') {
      const name = url.searchParams.get('name')!;
      if (this.byName(name)) return { status: 409, body: { message: `Conflict. The container name "/${name}" is already in use` } };
      const b = body as Record<string, unknown> & { Image: string; HostConfig: Record<string, unknown>; NetworkingConfig?: { EndpointsConfig?: Record<string, unknown> } };
      const imageId = this.tags.get(b.Image);
      if (!imageId) return { status: 404, body: { message: `No such image: ${b.Image}` } };
      const id = hex(++seq + 5000).replace(/^0+/, (z) => 'd'.repeat(z.length));
      const { HostConfig, NetworkingConfig, ...config } = b;
      const c: FakeContainer = {
        Id: id,
        Name: `/${name}`,
        Image: imageId,
        State: { Status: 'created', Running: false },
        RestartCount: 0,
        Config: config as FakeContainer['Config'],
        HostConfig: HostConfig as FakeContainer['HostConfig'],
        Mounts: [],
        NetworkSettings: { Networks: { ...(NetworkingConfig?.EndpointsConfig ?? {}) } as never },
        createBody: b,
      };
      this.containers.set(id, c);
      return { status: 201, body: { Id: id, Warnings: [] } };
    }
    if ((m = /^\/networks\/([^/]+)\/connect$/.exec(p)) && req.method === 'POST') {
      const b = body as { Container: string; EndpointConfig: unknown };
      const c = this.find(b.Container);
      if (!c) return notFound;
      c.NetworkSettings.Networks![decodeURIComponent(m[1]!)] = b.EndpointConfig as never;
      this.connects.push([decodeURIComponent(m[1]!), c.Id]);
      return { status: 200 };
    }
    if ((m = /^\/containers\/([^/]+)\/(stop|start|rename|logs)$/.exec(p))) {
      const c = this.find(decodeURIComponent(m[1]!));
      if (!c) return notFound;
      const action = m[2];
      if (action === 'stop') {
        if (!c.State.Running) return { status: 304 };
        c.State = { Status: 'exited', Running: false, ExitCode: 0 };
        return { status: 204 };
      }
      if (action === 'start') {
        const behaviour = this.images.get(c.Image)?.behaviour ?? 'healthy';
        if (behaviour === 'exit') c.State = { Status: 'exited', Running: false, ExitCode: 1 };
        else if (behaviour === 'no-healthcheck') c.State = { Status: 'running', Running: true };
        else c.State = { Status: 'running', Running: true, Health: { Status: behaviour } };
        return { status: 204 };
      }
      if (action === 'rename') {
        const name = url.searchParams.get('name')!;
        if (this.byName(name)) return { status: 409, body: { message: 'name in use' } };
        c.Name = `/${name}`;
        return { status: 204 };
      }
      const text = Buffer.from('core: starting\ncore: boom, missing tool\n');
      const head = Buffer.alloc(8);
      head[0] = 2;
      head.writeUInt32BE(text.length, 4);
      return { status: 200, raw: Buffer.concat([head, text]) };
    }
    if ((m = /^\/containers\/([^/]+)$/.exec(p)) && req.method === 'DELETE') {
      const c = this.find(decodeURIComponent(m[1]!));
      if (!c) return notFound;
      this.containers.delete(c.Id);
      return { status: 204 };
    }
    return { status: 404, body: { message: `fake docker: ${req.method} ${p}` } };
  }
}
