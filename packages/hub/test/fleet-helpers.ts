// Fake nodes, builds and GitHub for the fleet update tests.

import { createHash, randomBytes } from 'node:crypto';
import {
  GLOBAL_CHANNEL,
  PROTOCOL_VERSION,
  type MachineBuild,
  type MachineInfo,
  type MachineUpdatePrefs,
  type MachineUpdateState,
  type UpdateManifest,
  type UpdateStage,
} from '@bizzi/protocol';
import WebSocket from 'ws';
import { pairWithHub, requestToken, signManifest, type BizziHub, type HubCredential, type HubOptions } from '../src/index.ts';
import { makeHub, pairDevice, setupCode, tempDir, TestClient, tokenFor, waitFor } from './helpers.ts';

export const COMMIT = 'a'.repeat(40);
export const OTHER_COMMIT = 'b'.repeat(40);

export function sha(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

export interface Layer {
  hash: string;
  hex: string;
  size: number;
  data: Buffer;
}

export function layer(data: Buffer = randomBytes(64)): Layer {
  const hex = sha(data);
  return { hash: `sha256:${hex}`, hex, size: data.length, data };
}

export interface TestBuild {
  manifest: UpdateManifest;
  layers: Layer[];
  node: Layer;
}

/** An unsigned build with one ui, src, darwin-arm64 deps and node layer (node shared when given). */
export function makeBuild(version: string, o: { commit?: string; source?: 'fast' | 'ci'; node?: Layer; platform?: string; nodeVersion?: string } = {}): TestBuild {
  const platform = o.platform ?? 'darwin-arm64';
  const ui = layer();
  const src = layer();
  const deps = layer();
  const node = o.node ?? layer();
  const manifest: UpdateManifest = {
    format: 1,
    version,
    commit: o.commit ?? COMMIT,
    provenance: { source: o.source ?? 'fast', builtAt: new Date().toISOString() },
    protocol: PROTOCOL_VERSION,
    shellApi: 1,
    image: 1,
    layers: {
      ui: { hash: ui.hash, size: ui.size },
      core: {
        src: { hash: src.hash, size: src.size },
        deps: { [platform]: { hash: deps.hash, size: deps.size } },
        lockHash: 'x',
        node: { version: o.nodeVersion ?? '26.0.0', dists: { [platform]: { hash: node.hash, size: node.size } } },
      },
    },
  };
  return { manifest, layers: [ui, src, deps, node], node };
}

export function signWith(m: UpdateManifest, cred: HubCredential): UpdateManifest {
  return signManifest(m, cred.deviceId, cred.privateKey);
}

export async function putBlob(hub: BizziHub, token: string | undefined, l: { hex: string; data: Buffer }): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${hub.url}/api/updates/blob/${l.hex}`, { method: 'PUT', headers, body: new Uint8Array(l.data) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

export async function getBlob(hub: BizziHub, token: string | undefined, hex: string): Promise<{ status: number; data: Buffer }> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${hub.url}/api/updates/blob/${hex}`, { headers });
  return { status: res.status, data: Buffer.from(await res.arrayBuffer()) };
}

export type ApplyHandler = (node: FakeNode, manifest: UpdateManifest, params: Record<string, unknown>) => unknown;

/** A node that speaks just enough of the node link: hello, subscribe, lists, update.apply, global events. */
export class FakeNode {
  readonly cred: HubCredential;
  readonly hub: BizziHub;
  info: MachineInfo;
  ws?: WebSocket;
  seq = 0;
  readonly applied: { manifest: UpdateManifest; params: Record<string, unknown> }[] = [];
  onApply: ApplyHandler = (node, m) => ({ state: node.state(m.version, 'queued') });

  constructor(hub: BizziHub, cred: HubCredential, info: MachineInfo) {
    this.hub = hub;
    this.cred = cred;
    this.info = info;
  }

  static async pair(hub: BizziHub, owner: TestClient, name: string, o: { build?: MachineBuild; update?: MachineUpdatePrefs } = {}): Promise<FakeNode> {
    const { code } = await owner.call<{ code: string }>('pairing.create', { kind: 'node', name });
    const machineId = `m_${name.replace(/[^0-9A-Za-z]/g, '')}${randomBytes(4).toString('hex')}`;
    const { credential } = await pairWithHub({ hubUrl: hub.url, code, kind: 'node', name, machineId });
    const info: MachineInfo = {
      id: machineId,
      name,
      hostname: name,
      os: 'darwin',
      arch: 'arm64',
      headful: false,
      alwaysOn: true,
      tags: [],
      online: true,
      roles: ['node'],
      bizziVersion: o.build?.version ?? '0.1.0',
      build: o.build ?? { version: '0.1.0', platform: 'darwin-arm64' },
    };
    if (o.update) info.update = o.update;
    return new FakeNode(hub, credential, info);
  }

  get id(): string {
    return this.info.id;
  }

  state(version: string, stage: UpdateStage, extra: Partial<MachineUpdateState> = {}): MachineUpdateState {
    return { machineId: this.id, version, stage, at: new Date().toISOString(), ...extra };
  }

  async connect(): Promise<void> {
    const { token } = await requestToken({ hubUrl: this.hub.url, deviceId: this.cred.deviceId, privateKey: this.cred.privateKey });
    const ws = new WebSocket(this.hub.nodeUrl);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const welcomed = new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string; id?: string; method?: string; params?: Record<string, unknown> };
        if (msg.type === 'node.welcome') return resolve();
        if (msg.id && msg.method) void this.#answer(ws, msg.id, msg.method, msg.params ?? {});
      });
    });
    ws.send(JSON.stringify({ type: 'node.hello', protocol: PROTOCOL_VERSION, token, machine: this.info }));
    await welcomed;
    await waitFor(() => this.hub.relay.isOnline(this.id), 5000, `${this.info.name} online`);
  }

  async #answer(ws: WebSocket, id: string, method: string, params: Record<string, unknown>): Promise<void> {
    let reply: unknown;
    try {
      let result: unknown;
      switch (method) {
        case 'subscribe':
          result = { ch: params.ch, lastSeq: params.ch === GLOBAL_CHANNEL ? this.seq : 0 };
          break;
        case 'workspaces.list':
          result = { workspaces: [] };
          break;
        case 'sessions.list':
          result = { sessions: [] };
          break;
        case 'update.apply': {
          const manifest = params.manifest as UpdateManifest;
          this.applied.push({ manifest, params });
          result = await this.onApply(this, manifest, params);
          break;
        }
        default:
          result = {};
      }
      reply = { id, result };
    } catch (err) {
      const e = err as { code?: string; message?: string };
      reply = { id, error: { code: e.code ?? 'internal', message: e.message ?? String(err) } };
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
  }

  /** Emit an event on this node's global channel (the hub replicates it). */
  emit(type: string, data: unknown): void {
    this.seq++;
    this.ws?.send(JSON.stringify({ ch: GLOBAL_CHANNEL, seq: this.seq, ts: new Date().toISOString(), type, data }));
  }

  progress(version: string, stage: UpdateStage, extra: Partial<MachineUpdateState> = {}): void {
    this.emit('update.progress', { state: this.state(version, stage, extra) });
  }

  async disconnect(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    this.ws = undefined;
    const closed = new Promise((r) => ws.once('close', r));
    ws.close();
    await closed;
    await waitFor(() => !this.hub.relay.isOnline(this.id), 5000, `${this.info.name} offline`);
  }

  /** Come back on `version`, as a node does after applying an update. */
  async restartOn(version: string): Promise<void> {
    await this.disconnect();
    this.info = { ...this.info, bizziVersion: version, build: { ...this.info.build, version } };
    await this.connect();
  }
}

export interface FleetEnv {
  hub: BizziHub;
  owner: TestClient;
  ownerCred: HubCredential;
  ownerToken: string;
  onDev: Set<string>;
  cleanup: () => Promise<void>;
}

export async function fleetEnv(extra: Partial<HubOptions> = {}, fleet: Record<string, unknown> = {}): Promise<FleetEnv> {
  const dir = tempDir('bizzi-fleet-');
  const onDev = new Set<string>([COMMIT]);
  const hub = await makeHub(dir.path, {
    requestTimeoutMs: 5000,
    ...extra,
    fleet: { tickMs: 20, commitOnDev: async (c: string) => onDev.has(c), ...fleet },
  });
  const ownerCred = await pairDevice(hub, setupCode(hub), 'owner');
  const ownerToken = await tokenFor(hub, ownerCred);
  const owner = await TestClient.connect(hub.clientUrl, ownerToken);
  await owner.call('subscribe', { ch: GLOBAL_CHANNEL });
  return {
    hub,
    owner,
    ownerCred,
    ownerToken,
    onDev,
    cleanup: async () => {
      owner.close();
      await hub.close();
      dir.cleanup();
    },
  };
}

/** Publish (as the owner) and upload every layer. */
export async function publishAll(env: FleetEnv, b: TestBuild): Promise<void> {
  const manifest = signWith(b.manifest, env.ownerCred);
  b.manifest = manifest;
  const { missing } = await env.owner.call<{ missing: string[] }>('updates.publish', { manifest });
  for (const hash of missing) {
    const l = b.layers.find((x) => x.hash === hash)!;
    const r = await putBlob(env.hub, env.ownerToken, l);
    if (r.status !== 200) throw new Error(`upload failed: ${r.status} ${JSON.stringify(r.body)}`);
  }
}

export { makeHub, pairDevice, setupCode, tempDir, TestClient, tokenFor, waitFor };
