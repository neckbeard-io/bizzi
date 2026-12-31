// AgentAdapter for agents that speak the Agent Client Protocol (ACP) over stdio, such as `agy acp`.

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  BizziError,
  NO_CAPABILITIES,
  type AdapterContext,
  type AdapterSession,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentKind,
  type AgentProbe,
  type EmitFn,
  type ImportedHistoryItem,
  type Logger,
  type ModelOption,
  type NativeSession,
  type SessionMode,
  type StartSessionOptions,
} from '@bizzi/protocol';
import { binaryVersion, findBinary } from './locate.ts';
import { configOption, currentValue, HistoryCollector, mergeModels, modelsFromConfig } from './map.ts';
import { ACP_BASE_CAPABILITIES, agyPreset, type AcpAgentPreset } from './presets.ts';
import { AcpProcess, type SpawnSpec } from './process.ts';
import { AcpSession } from './session.ts';

export const ADAPTER_VERSION = '0.0.1';

export interface AcpAdapterOptions {
  /** Path to the agent's executable. Default: discovered (PATH, ~/.local/bin, /opt/homebrew/bin, /usr/local/bin). */
  binaryPath?: string;
  /** Arguments inserted before the ACP arguments (and before `--version`), for wrappers such as `node fake-agent.ts`. Mostly for tests. */
  argsPrefix?: string[];
  /** Extra environment for every agent process (over process.env, under StartSessionOptions.env). */
  env?: Record<string, string>;
  /** Timeout for handshake, session and config requests. Default 60 s. */
  requestTimeoutMs?: number;
  /** How long to wait for the agent to end a canceled turn. Default 15 s. */
  interruptTimeoutMs?: number;
  /** Quiet time that ends a turn the agent started on its own. Default 3 s. */
  agentTurnQuietMs?: number;
  /** Timeout for the short-lived processes behind listModels / listNativeSessions / readNativeHistory. Default 20 s. */
  probeTimeoutMs?: number;
  /** Logger for probes and listings (sessions use the AdapterContext logger). */
  logger?: Logger;
}

const NOOP_LOGGER: Logger = {
  log() {},
  child() {
    return NOOP_LOGGER;
  },
};

const PREVIEW_CHARS = 200;
const MAX_LIST_PAGES = 20;

export class AcpAdapter implements AgentAdapter {
  readonly agent: AgentKind;
  /** StartSessionOptions.executable is honored (restart fallback onto the previous version, updates.md §5). */
  readonly acceptsExecutable = true;
  readonly preset: AcpAgentPreset;
  readonly #opts: AcpAdapterOptions;
  readonly #caps: AgentCapabilities;
  readonly #sessions = new Set<AcpSession>();
  #resolvedPath: string | undefined;
  /** The model list once asked for, kept current by what live sessions report. */
  #seenModels: ModelOption[] | undefined;

  constructor(preset: AcpAgentPreset, opts: AcpAdapterOptions = {}) {
    this.preset = preset;
    this.agent = preset.agent;
    this.#opts = opts;
    this.#caps = { ...ACP_BASE_CAPABILITIES, ...preset.capabilities, modes: ['structured'], terminal: false };
  }

  capabilities(mode: SessionMode): AgentCapabilities {
    return mode === 'structured' ? { ...this.#caps } : { ...NO_CAPABILITIES };
  }

  #env(extra?: Record<string, string>): Record<string, string | undefined> {
    return { NO_COLOR: '1', ...process.env, ...this.#opts.env, ...extra };
  }

  async #binaryPath(): Promise<string | undefined> {
    if (this.#resolvedPath) return this.#resolvedPath;
    const found = await findBinary(this.preset.binaryName, {
      path: this.#opts.binaryPath,
      env: this.#env() as NodeJS.ProcessEnv,
      extraDirs: this.preset.extraDirs,
    });
    if (found) this.#resolvedPath = found;
    return found;
  }

  async probe(): Promise<AgentProbe> {
    const agent = this.agent;
    try {
      this.#resolvedPath = undefined;
      const path = await this.#binaryPath();
      if (!path) return { agent, installed: false, auth: 'unknown', notes: [`${this.preset.binaryName} not found`] };
      const version = await binaryVersion(path, [...(this.#opts.argsPrefix ?? []), ...this.preset.versionArgs], this.#env() as NodeJS.ProcessEnv);
      if (!version) {
        return { agent, installed: false, path, auth: 'unknown', notes: [`found ${path}, but \`${this.preset.binaryName} --version\` failed`] };
      }
      return { agent, installed: true, path, version, auth: 'unknown', notes: [...(this.preset.notes ?? [])] };
    } catch (e) {
      return { agent, installed: false, auth: 'unknown', notes: [`probe failed: ${(e as Error).message}`] };
    }
  }

  async start(opts: StartSessionOptions, emit: EmitFn, ctx: AdapterContext): Promise<AdapterSession> {
    if (opts.mode !== 'structured') {
      throw new BizziError('unsupported', `the ${this.preset.label} adapter only supports structured mode (got '${opts.mode}')`);
    }
    const logger = ctx.logger.child({ agent: this.agent, sessionId: opts.sessionId });
    let spawn: SpawnSpec;
    if (opts.launcher) {
      // Container workspaces (topology.md §7): the agent installed inside the target.
      spawn = opts.launcher.wrap({ command: this.preset.binaryName, args: [...this.preset.acpArgs], cwd: opts.cwd, env: this.#env(opts.env) });
      logger.log('info', 'starting the agent through a launcher', { launcher: opts.launcher.label });
    } else {
      const path = opts.executable ?? (await this.#binaryPath());
      if (!path) throw new BizziError('agent_unavailable', `${this.preset.binaryName} executable not found`);
      if (opts.executable) logger.log('info', 'starting a pinned executable', { path });
      spawn = { command: path, args: [...(this.#opts.argsPrefix ?? []), ...this.preset.acpArgs], cwd: opts.cwd, env: this.#env(opts.env) };
    }
    const session = await AcpSession.start(
      {
        spawn,
        preset: this.preset,
        clientVersion: ADAPTER_VERSION,
        requestTimeoutMs: this.#opts.requestTimeoutMs ?? 60_000,
        interruptTimeoutMs: this.#opts.interruptTimeoutMs ?? 15_000,
        ...(this.#opts.agentTurnQuietMs !== undefined ? { agentTurnQuietMs: this.#opts.agentTurnQuietMs } : {}),
        onModels: (models) => {
          if (models.length && this.#seenModels) this.#seenModels = mergeModels(this.#seenModels, models);
        },
      },
      opts,
      emit,
      logger,
    );
    this.#sessions.add(session);
    void session.exited.then(() => this.#sessions.delete(session));
    return session;
  }

  /**
   * Starts a throwaway agent process in an empty scratch directory (so conversations without a
   * recorded folder, which report the process's own directory, never match a workspace), runs `fn`
   * against an initialized connection, then stops it.
   */
  async #withProbe<T>(what: string, env: Record<string, string> | undefined, fn: (agent: acp.ClientContext, init: acp.InitializeResponse, scratch: string, timeout: () => acp.SendRequestOptions) => Promise<T>, onUpdate?: (n: acp.SessionNotification) => void): Promise<T> {
    const path = await this.#binaryPath();
    if (!path) throw new BizziError('agent_unavailable', `${this.preset.binaryName} executable not found`);
    const logger = this.#opts.logger ?? NOOP_LOGGER;
    const ms = this.#opts.probeTimeoutMs ?? 20_000;
    const timeout = (): acp.SendRequestOptions => ({ cancellationSignal: AbortSignal.timeout(ms) });
    const scratch = await realpath(await mkdtemp(join(tmpdir(), 'bizzi-acp-')));
    const app = acp
      .client({ name: 'bizzi' })
      .onNotification('session/update', ({ params }) => onUpdate?.(params))
      .onRequest('session/request_permission', () => ({ outcome: { outcome: 'cancelled' as const } }));
    const proc = new AcpProcess(
      { command: path, args: [...(this.#opts.argsPrefix ?? []), ...this.preset.acpArgs], cwd: scratch, env: this.#env(env) },
      app,
      logger,
      this.preset.label,
    );
    try {
      const init = await proc.connection.agent.request(
        'initialize',
        { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'bizzi', version: ADAPTER_VERSION } },
        timeout(),
      );
      return await fn(proc.connection.agent, init, scratch, timeout);
    } catch (e) {
      if (e instanceof BizziError) throw e;
      const why = proc.exitInfo ? proc.describeExit() : e instanceof Error ? e.message : String(e);
      throw new Error(`could not ${what}: ${why}`);
    } finally {
      await proc.kill(1000);
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * The agent's model picker (its `model` config option), with the thinking levels each model takes. The
   * agent only says those for the current model, so a session that never gets a prompt goes through them all.
   */
  async listModels(ctx?: { env?: Record<string, string> }): Promise<ModelOption[]> {
    if (this.#seenModels?.length) return this.#seenModels.map((m) => ({ ...m }));
    return this.#withProbe('list models', ctx?.env, async (agent, init, scratch, timeout) => {
      const res = await agent.request('session/new', { cwd: scratch, mcpServers: [] }, timeout());
      const models = modelsFromConfig(res.configOptions);
      const configId = configOption(res.configOptions, 'model')?.id;
      try {
        for (const m of models) {
          if (m.isDefault || !configId) continue;
          const set = await agent.request('session/set_config_option', { sessionId: res.sessionId, configId, value: m.id }, timeout());
          if (currentValue(set.configOptions, 'model') !== m.id) continue;
          // No levels option while this model is on: it takes none.
          m.efforts = modelsFromConfig(set.configOptions).find((x) => x.id === m.id)?.efforts ?? [];
        }
      } catch (err) {
        // The names are what matters; a model without levels here is checked against the agent's.
        this.#opts.logger?.log('debug', 'could not read every model\'s thinking levels', { err });
      }
      if (init.agentCapabilities?.sessionCapabilities?.close) await agent.request('session/close', { sessionId: res.sessionId }, timeout()).catch(() => {});
      if (models.length) this.#seenModels = models;
      return models.map((m) => ({ ...m }));
    });
  }

  /** The agent's saved conversations recorded in `cwd` (`session/list`), newest first. */
  async listNativeSessions(cwd: string, opts: { limit: number; env?: Record<string, string> }): Promise<Omit<NativeSession, 'sessionId'>[]> {
    const want = new Set([cwd, await realpath(cwd).catch(() => cwd)]);
    return this.#withProbe('list conversations', opts.env, async (agent, init) => {
      if (!init.agentCapabilities?.sessionCapabilities?.list) return [];
      const found: acp.SessionInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        // agy ignores the cwd filter and lists every conversation; filter here as well.
        const res = await agent.request('session/list', { cwd, ...(cursor ? { cursor } : {}) });
        for (const s of res.sessions) if (want.has(s.cwd)) found.push(s);
        cursor = res.nextCursor ?? undefined;
        if (!cursor) break;
      }
      found.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
      return found.slice(0, opts.limit).map((s) => {
        const out: Omit<NativeSession, 'sessionId'> = { agent: this.agent, ref: s.sessionId, updatedAt: s.updatedAt ?? new Date(0).toISOString() };
        const title = s.title?.replace(/\s+/g, ' ').trim();
        if (title) out.title = title.length > PREVIEW_CHARS ? `${title.slice(0, PREVIEW_CHARS - 1)}…` : title;
        return out;
      });
    });
  }

  /** A saved conversation's history, read by loading it in a short-lived process (`session/load` replays it). */
  async readNativeHistory(ref: string, opts: { cwd: string; maxItems: number; env?: Record<string, string> }): Promise<{ items: ImportedHistoryItem[]; omitted: number } | undefined> {
    const collector = new HistoryCollector();
    return this.#withProbe(
      `read conversation ${ref}`,
      opts.env,
      async (agent, init, _scratch, timeout) => {
        if (!init.agentCapabilities?.loadSession) return undefined;
        try {
          await agent.request('session/load', { sessionId: ref, cwd: opts.cwd, mcpServers: [] }, timeout());
        } catch (e) {
          if (e instanceof acp.RequestError && e.code === -32002) return undefined;
          throw e;
        }
        if (init.agentCapabilities?.sessionCapabilities?.close) await agent.request('session/close', { sessionId: ref }, timeout()).catch(() => {});
        const all = collector.finish();
        const items = all.slice(-opts.maxItems);
        return { items, omitted: all.length - items.length };
      },
      (n) => {
        if (n.sessionId === ref) collector.add(n.update);
      },
    );
  }

  /** Stop every session this adapter started (node shutdown). Idempotent. */
  async dispose(): Promise<void> {
    const sessions = [...this.#sessions];
    this.#sessions.clear();
    await Promise.allSettled(sessions.map((s) => s.stop()));
  }
}

/** Entry point used by the CLI to discover adapters: agy over ACP. */
export function createAdapters(options: AcpAdapterOptions = {}): AgentAdapter[] {
  return [new AcpAdapter(agyPreset(), options)];
}
