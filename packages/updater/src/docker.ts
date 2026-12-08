// A small Docker Engine API client over the unix socket (or tcp://, for tests), with only what the updater
// uses. No API version prefix: the daemon answers with its own current version, and the fields used here
// have been stable for years.

import { request } from 'node:http';

export class DockerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'DockerError';
    this.status = status;
  }
}

export interface DockerEndpoint {
  socketPath?: string;
  host?: string;
  port?: number;
}

/** `unix:///var/run/docker.sock`, `/var/run/docker.sock` or `tcp://host:port`. */
export function parseDockerHost(value: string | undefined): DockerEndpoint {
  const v = (value ?? '').trim() || 'unix:///var/run/docker.sock';
  if (v.startsWith('unix://')) return { socketPath: v.slice('unix://'.length) };
  if (v.startsWith('/')) return { socketPath: v };
  const m = /^(?:tcp|http):\/\/([^:/]+)(?::(\d+))?\/?$/.exec(v);
  if (m) return { host: m[1]!, port: Number(m[2] ?? 2375) };
  throw new Error(`unsupported DOCKER_HOST: ${v}`);
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Labels: Record<string, string> | null;
}

export interface EndpointSettings {
  Aliases?: string[] | null;
  Links?: string[] | null;
  IPAMConfig?: Record<string, unknown> | null;
  DriverOpts?: Record<string, string> | null;
  GwPriority?: number;
  NetworkID?: string;
  [k: string]: unknown;
}

export interface ContainerConfig {
  Hostname?: string;
  Image: string;
  Env?: string[] | null;
  Labels?: Record<string, string> | null;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  WorkingDir?: string;
  User?: string;
  StopSignal?: string;
  StopTimeout?: number;
  Healthcheck?: Record<string, unknown> | null;
  ExposedPorts?: Record<string, unknown> | null;
  Volumes?: Record<string, unknown> | null;
  [k: string]: unknown;
}

export interface MountPoint {
  Type: string;
  Name?: string;
  Source?: string;
  Destination: string;
  RW?: boolean;
}

export interface ContainerInspect {
  Id: string;
  Name: string;
  Image: string;
  /** API 1.48+: the platform manifest the container was created from (containerd image store). */
  ImageManifestDescriptor?: { digest?: string; platform?: { os?: string; architecture?: string; variant?: string } } | null;
  State: {
    Status: string;
    Running: boolean;
    Restarting?: boolean;
    ExitCode?: number;
    Error?: string;
    Health?: { Status: string } | null;
  };
  RestartCount?: number;
  Config: ContainerConfig;
  HostConfig: Record<string, unknown> & { NetworkMode?: string; Binds?: string[] | null; Mounts?: Array<Record<string, unknown>> | null };
  Mounts?: MountPoint[];
  NetworkSettings: { Networks?: Record<string, EndpointSettings> | null };
}

export interface ImageInspect {
  Id: string;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Os?: string;
  Architecture?: string;
  Variant?: string;
  Config?: ContainerConfig | null;
}

export interface DockerOptions extends DockerEndpoint {
  /** Default per-request timeout (ms); long calls (stop, pull) pass their own. */
  timeoutMs?: number;
}

interface RawResponse {
  status: number;
  body: Buffer;
}

export class Docker {
  readonly #endpoint: DockerEndpoint;
  readonly #timeoutMs: number;

  constructor(o: DockerOptions) {
    this.#endpoint = { ...(o.socketPath ? { socketPath: o.socketPath } : { host: o.host ?? '127.0.0.1', port: o.port ?? 2375 }) };
    this.#timeoutMs = o.timeoutMs ?? 30_000;
  }

  raw(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request(
        {
          ...this.#endpoint,
          method,
          path,
          headers: { host: 'docker', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        },
      );
      const ms = timeoutMs ?? this.#timeoutMs;
      req.setTimeout(ms, () => req.destroy(new Error(`docker ${method} ${path.split('?')[0]} timed out after ${Math.round(ms / 1000)}s`)));
      req.on('error', reject);
      req.end(payload);
    });
  }

  async call<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const res = await this.raw(method, path, body, timeoutMs);
    const text = res.body.toString('utf8');
    if (res.status >= 400) {
      let message = text.trim();
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        /* plain text */
      }
      throw new DockerError(res.status, `docker ${method} ${path.split('?')[0]}: ${res.status} ${message}`);
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  listContainers(labels: string[]): Promise<ContainerSummary[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: labels }));
    return this.call('GET', `/containers/json?all=1&filters=${filters}`);
  }

  inspectContainer(id: string): Promise<ContainerInspect> {
    return this.call('GET', `/containers/${encodeURIComponent(id)}/json`);
  }

  /**
   * With `platform` (API 1.49+, containerd image store) the answer is that platform's manifest, whose id is what
   * compose records in `com.docker.compose.image`; older daemons ignore it.
   */
  async inspectImage(ref: string, platform?: { os?: string; architecture?: string; variant?: string }): Promise<ImageInspect | undefined> {
    const q = platform?.os && platform.architecture ? `?platform=${encodeURIComponent(JSON.stringify(platform))}` : '';
    try {
      return await this.call<ImageInspect>('GET', `/images/${encodeURIComponent(ref)}/json${q}`);
    } catch (err) {
      if (err instanceof DockerError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** Pull `repository:tag`; resolves once the pull is done, throws with the daemon's error. */
  async pull(repository: string, tag: string, timeoutMs = 30 * 60_000): Promise<void> {
    const res = await this.raw('POST', `/images/create?fromImage=${encodeURIComponent(repository)}&tag=${encodeURIComponent(tag)}`, undefined, timeoutMs);
    const text = res.body.toString('utf8');
    if (res.status >= 400) {
      let message = text.trim();
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        /* plain text */
      }
      throw new DockerError(res.status, `pull ${repository}:${tag}: ${message}`);
    }
    // The body is a stream of JSON progress lines; a failure mid-way is a line with `error`.
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as { error?: string; errorDetail?: { message?: string } };
        if (msg.error || msg.errorDetail) throw new DockerError(500, `pull ${repository}:${tag}: ${msg.errorDetail?.message ?? msg.error}`);
      } catch (err) {
        if (err instanceof DockerError) throw err;
      }
    }
  }

  /** Stop; without `seconds` the daemon uses the container's StopTimeout (compose's stop_grace_period). */
  async stop(id: string, seconds?: number, stopTimeoutSec = 10): Promise<void> {
    const q = seconds === undefined ? '' : `?t=${seconds}`;
    const waitMs = ((seconds ?? stopTimeoutSec) + 60) * 1000;
    try {
      await this.call('POST', `/containers/${encodeURIComponent(id)}/stop${q}`, undefined, waitMs);
    } catch (err) {
      if (err instanceof DockerError && err.status === 304) return; // already stopped
      throw err;
    }
  }

  /** Tag `source` (id or reference) as `repository:tag`. */
  tag(source: string, repository: string, tag: string): Promise<void> {
    return this.call('POST', `/images/${encodeURIComponent(source)}/tag?repo=${encodeURIComponent(repository)}&tag=${encodeURIComponent(tag)}`);
  }

  start(id: string): Promise<void> {
    return this.call('POST', `/containers/${encodeURIComponent(id)}/start`);
  }

  rename(id: string, name: string): Promise<void> {
    return this.call('POST', `/containers/${encodeURIComponent(id)}/rename?name=${encodeURIComponent(name)}`);
  }

  /** Remove the container; never its volumes. */
  remove(id: string): Promise<void> {
    return this.call('DELETE', `/containers/${encodeURIComponent(id)}?force=1&v=0`);
  }

  create(name: string, body: unknown): Promise<{ Id: string; Warnings?: string[] }> {
    return this.call('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
  }

  connect(network: string, container: string, endpoint: EndpointSettings): Promise<void> {
    return this.call('POST', `/networks/${encodeURIComponent(network)}/connect`, { Container: container, EndpointConfig: endpoint });
  }

  /** The last `tail` lines of the container's output (stdout and stderr). */
  async logs(id: string, tail = 60): Promise<string> {
    const res = await this.raw('GET', `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&tail=${tail}`);
    if (res.status >= 400) return '';
    return demuxLogs(res.body);
  }
}

/** Container logs without a TTY come as frames: [stream, 0, 0, 0, size (4 bytes BE)] + payload. */
export function demuxLogs(buf: Buffer): string {
  const looksFramed = buf.length >= 8 && buf[0]! <= 2 && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
  if (!looksFramed) return buf.toString('utf8');
  const parts: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const size = buf.readUInt32BE(i + 4);
    parts.push(buf.subarray(i + 8, i + 8 + size));
    i += 8 + size;
  }
  return Buffer.concat(parts).toString('utf8');
}
