// Hub link for `bizzi serve`: load (or, with BIZZI_PAIR_CODE, create) the hub credential and keep the node
// linked to the hub. Runs in the background; the local server works regardless of the link. `hub.status`
// and `hub.join` (local connections only) let the desktop app see the link and join a hub at runtime.

import { BizziError, type Logger, type NodeHubLink } from '@bizzi/protocol';
import type { BizziNode, NodeExtension } from '@bizzi/core';
import { connectToHub, hubHttpBase, hubNodeUrl, loadCredential, type HubCredential, type HubLink, type HubLinkState } from '@bizzi/hub';
import { pairNode } from './pair.ts';

export interface HubLinkConfig {
  dataDir: string;
  /** --connect / $BIZZI_HUB_URL. When unset, the saved credential's URL is used (if any). */
  url?: string;
  /** $BIZZI_PAIR_CODE: pair on first start when there is no credential yet. */
  pairCode?: string;
  logger: Logger;
  /** Tests: how long `hub.join` waits for the new link to come up before answering (default 10 s). */
  joinWaitMs?: number;
}

const LINK_STATE: Record<HubLinkState, NodeHubLink['state']> = {
  connecting: 'connecting',
  connected: 'connected',
  disconnected: 'disconnected',
  closed: 'disconnected',
};

/** Owns this node's hub link: started with the node, joinable later through `hub.join`. */
export class HubControl {
  readonly #cfg: HubLinkConfig;
  readonly #log: Logger;
  #node: BizziNode | undefined;
  #cred: HubCredential | undefined;
  #link: HubLink | undefined;
  #state: NodeHubLink['state'] = 'off';
  #error: string | undefined;
  #closed = false;
  /** Auto-pairing (BIZZI_PAIR_CODE) or a `hub.join` in progress. */
  #pairing = false;
  #run: Promise<void> | undefined;
  #wake: (() => void) | undefined;
  /** Fleet updates from the hub (set before `start`). */
  updates: { handle(method: string, params: unknown): Promise<unknown>; hubLinked?(fleet: boolean): void } | undefined;

  constructor(cfg: HubLinkConfig) {
    this.#cfg = cfg;
    this.#log = cfg.logger.child({ component: 'hub-link' });
  }

  /** The node extension with `hub.status` and `hub.join` (the hub link itself refuses both). */
  extension(): NodeExtension {
    return {
      methods: {
        'hub.status': () => ({ link: this.status() }),
        'hub.join': (p: unknown) => this.join(p),
      },
    };
  }

  get link(): HubLink | undefined {
    return this.#link;
  }

  /** Where fleet updates download from: the hub's HTTP base and the node's token. Undefined without a link. */
  access(): { base: string; token: () => Promise<string> } | undefined {
    const link = this.#link;
    const cred = this.#cred;
    if (!link || !cred) return undefined;
    return { base: hubHttpBase(this.#cfg.url ?? cred.hubUrl), token: () => link.token() };
  }

  /** Resolves once the hub link is connected; rejects after `timeoutMs`. */
  async waitLinked(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.#link) {
      if (this.#closed) throw new Error('the hub link is closed');
      if (Date.now() >= deadline) throw new Error(this.#cred ? 'the hub link did not start' : 'this machine is not paired with a hub');
      await new Promise((r) => setTimeout(r, 100));
    }
    await this.#link.waitConnected(Math.max(1, deadline - Date.now()));
  }

  status(): NodeHubLink | null {
    if (!this.#cred) return null;
    const out: NodeHubLink = { hubUrl: hubHttpBase(this.#cfg.url ?? this.#cred.hubUrl), deviceId: this.#cred.deviceId, state: this.#state };
    if (this.#error) out.error = this.#error;
    return out;
  }

  /** Start linking (call once, after the node is up). Nothing configured: waits for `hub.join`. */
  start(node: BizziNode): void {
    this.#node = node;
    const cfg = this.#cfg;
    const log = this.#log;
    try {
      this.#cred = loadCredential(cfg.dataDir);
    } catch (err) {
      log.log('error', 'cannot read the hub credential; not connecting', { err: (err as Error).message });
      return;
    }
    // Not on a hub (any more): the desktop app goes back to updating itself from GitHub.
    if (!this.#cred) this.updates?.hubLinked?.(false);
    if (!this.#cred && !cfg.url) return;
    if (!this.#cred && !cfg.pairCode) {
      log.log('warn', 'not paired with a hub; run "bizzi pair <hub-url> <code>" or set BIZZI_PAIR_CODE', { hub: cfg.url });
      return;
    }
    if (this.#cred && this.#cred.machineId && this.#cred.machineId !== node.machine.id) {
      this.#error = 'the saved hub credential belongs to a different machine; pair again';
      log.log('error', 'hub credential belongs to a different machine; re-pair with "bizzi pair --force"', {
        credentialMachineId: this.#cred.machineId,
        machineId: node.machine.id,
      });
      return;
    }
    if (this.#cred) {
      this.#connect(this.#cred);
      return;
    }
    this.#pairing = true;
    this.#run = this.#autoPair(node).finally(() => (this.#pairing = false));
  }

  /** `hub.join`: pair with a one-time machine code, save the credential, connect. */
  async join(params: unknown): Promise<{ link: NodeHubLink }> {
    const p = (params ?? {}) as { hubUrl?: unknown; code?: unknown };
    if (typeof p.hubUrl !== 'string' || !p.hubUrl.trim()) throw new BizziError('bad_request', 'hubUrl is required');
    if (typeof p.code !== 'string' || !p.code.trim()) throw new BizziError('bad_request', 'code is required');
    const node = this.#node;
    if (!node || this.#closed) throw new BizziError('unsupported', 'this node is not ready to join a hub');
    const base = hubHttpBase(p.hubUrl.trim());
    const cur = this.status();
    if (cur && !cur.error) {
      if (cur.hubUrl === base) return { link: cur };
      throw new BizziError('conflict', `this machine is already on the hub at ${cur.hubUrl}`);
    }
    if (this.#pairing) throw new BizziError('conflict', 'this machine is already pairing with a hub');
    this.#pairing = true;
    try {
      const { credential, file } = await pairNode({ dataDir: this.#cfg.dataDir, hubUrl: base, code: p.code.trim(), name: node.machine.name, machineId: node.machine.id });
      this.#log.log('info', 'joined hub', { hub: base, deviceId: credential.deviceId, file });
      // A new pairing replaces a stale credential (one that belonged to another machine).
      this.#cfg.url = undefined;
      this.#cred = credential;
      this.#error = undefined;
      this.#connect(credential);
    } finally {
      this.#pairing = false;
    }
    await this.#link?.waitConnected(this.#cfg.joinWaitMs ?? 10_000).catch(() => {});
    return { link: this.status()! };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#wake?.();
    await this.#run;
    await this.#link?.close();
  }

  #connect(cred: HubCredential): void {
    if (this.#closed || !this.#node) return;
    const url = this.#cfg.url ? hubNodeUrl(this.#cfg.url) : cred.hubUrl;
    this.#state = 'connecting';
    this.#link = connectToHub(this.#node, {
      url,
      credentials: cred,
      logger: this.#cfg.logger,
      ...(this.updates ? { updates: this.updates } : {}),
      onStateChange: (s) => {
        this.#state = LINK_STATE[s];
      },
    });
  }

  async #autoPair(node: BizziNode): Promise<void> {
    const cfg = this.#cfg;
    let attempt = 0;
    while (!this.#cred && !this.#closed) {
      try {
        const res = await pairNode({ dataDir: cfg.dataDir, hubUrl: cfg.url!, code: cfg.pairCode!, name: node.machine.name, machineId: node.machine.id });
        this.#cred = res.credential;
        this.#log.log('info', 'paired with hub', { deviceId: res.credential.deviceId, file: res.file });
      } catch (err) {
        if (err instanceof BizziError && err.code !== 'machine_offline' && err.code !== 'internal') {
          this.#log.log('error', 'auto-pairing failed; check BIZZI_PAIR_CODE (codes are single use and expire)', { err: err.message });
          return;
        }
        attempt++;
        this.#log.log('info', 'hub not reachable for pairing yet; retrying', { err: (err as Error).message, attempt });
        await this.#sleep(Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)) * (0.5 + Math.random() / 2));
      }
    }
    if (this.#closed || !this.#cred) return;
    this.#connect(this.#cred);
  }

  #sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      this.#wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }
}
