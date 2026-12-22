import type { AgentEnvProvider, NodeOptions } from '@bizzi/core';
import type { Logger } from '@bizzi/protocol';
import { isMissing } from './adapters.ts';

export const TITLE_SYSTEM_PROMPT = [
  'You name conversations between a developer and a coding agent.',
  "Given the developer's first message (and sometimes their latest messages), reply with a title for the conversation and nothing else:",
  '3 to 7 words, sentence case, no quotes, no trailing punctuation. Name the task, not the request ("Fix login redirect loop", not "Help me fix...").',
  'When latest messages are given, name what the conversation is about now; keep the first message’s task unless the work has clearly moved on.',
].join(' ');

/** The part of @bizzi/adapter-api used here. */
interface ApiModule {
  ConfigSource: new (opts: { dataDir: string }) => { get(): { config: { utilityModel?: string } } };
  createUtilityCompleter(opts: {
    dataDir: string;
    logger: Logger;
    maxRetries: number;
    key: (name: string) => Promise<string | undefined>;
  }): {
    complete(req: { model: string; system: string; prompt: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string; stopReason: string }>;
  };
}

/** The part of @bizzi/adapter-claude used here. */
interface ClaudeModule {
  claudeComplete(req: { system: string; prompt: string; model?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<string>;
}

/** One-shot completion through the user's Claude Code login (system, prompt, extra env → reply). */
export type ClaudeCompleter = (req: { system: string; prompt: string; env?: Record<string, string> }) => Promise<string>;

export interface TitleSuggesterOptions {
  /** Replaces the Claude Code fallback (tests); `null` turns it off. */
  claude?: ClaudeCompleter | null;
  /** How long the Claude fallback rests after it fails (not installed, not logged in). Default 10 min. */
  claudeBackoffMs?: number;
}

/** Most title requests in flight at once (sessions repaired at load all ask together). */
const TITLE_CONCURRENCY = 2;

/**
 * Session titles from a model (spec §6.5): `BIZZI_AUTO_TITLE_MODEL`, else `utilityModel` in
 * `<dataDir>/api-providers.json`, else Claude Code's Haiku through the user's own Claude login (with
 * the secrets stored for agent `claude` and the login part of the user's Claude settings, so a
 * gateway such as LiteLLM works too), so titles are summarized without setting anything up. API keys come from the secrets stored for
 * agent `api`, then the environment. `BIZZI_AUTO_TITLE_MODEL=off` turns it off; when no model
 * answers, sessions keep the title taken from their first message.
 */
export async function loadTitleSuggester(dataDir: string, logger: Logger, opts: TitleSuggesterOptions = {}): Promise<NodeOptions['suggestTitle']> {
  const override = process.env.BIZZI_AUTO_TITLE_MODEL?.trim() || undefined;
  if (override === 'off') return undefined;
  const log = logger.child({ component: 'titles' });
  const api = await loadApi(dataDir, log);
  const claude = opts.claude === undefined ? await loadClaude(log) : (opts.claude ?? undefined);
  if (!api && !claude) return undefined;
  const backoffMs = opts.claudeBackoffMs ?? 10 * 60_000;
  let claudeRestsUntil = 0;
  let lastClaudeError: string | undefined;
  const limit = gate(TITLE_CONCURRENCY);
  return (text, ctx) =>
    limit(async () => {
      const model = override ?? api?.source.get().config.utilityModel;
      if (model && api) {
        api.setAgentEnv(ctx.agentEnv);
        const r = await api.completer.complete({ model, system: TITLE_SYSTEM_PROMPT, prompt: text, maxTokens: 400, timeoutMs: 30_000 });
        return r.stopReason === 'refusal' ? undefined : r.text;
      }
      if (!claude || Date.now() < claudeRestsUntil) return undefined;
      try {
        const env = await ctx.agentEnv('claude');
        const title = await claude({ system: TITLE_SYSTEM_PROMPT, prompt: text, ...(Object.keys(env).length ? { env } : {}) });
        lastClaudeError = undefined;
        return title;
      } catch (err) {
        claudeRestsUntil = Date.now() + backoffMs;
        const msg = (err as Error)?.message ?? String(err);
        // A new kind of failure is worth a warning; the same one again every 10 minutes isn't.
        log.log(msg === lastClaudeError ? 'info' : 'warn', 'Claude Code could not title a session; trying again later', { err: msg });
        lastClaudeError = msg;
        return undefined;
      }
    });
}

async function loadApi(dataDir: string, log: Logger) {
  const name = '@bizzi/adapter-api';
  let mod: ApiModule;
  try {
    // Imported by name, like the adapters: optional, and its sources stay out of this typecheck.
    mod = (await import(name)) as ApiModule;
  } catch (err) {
    if (!isMissing(err, name)) log.log('warn', 'failed to load the title model', { err });
    return undefined;
  }
  let agentEnv: AgentEnvProvider | undefined;
  const completer = mod.createUtilityCompleter({
    dataDir,
    logger: log,
    maxRetries: 0,
    key: async (key) => (agentEnv ? (await agentEnv('api'))[key] : undefined) ?? process.env[key],
  });
  return { source: new mod.ConfigSource({ dataDir }), completer, setAgentEnv: (e: AgentEnvProvider) => (agentEnv = e) };
}

async function loadClaude(log: Logger): Promise<ClaudeCompleter | undefined> {
  if (process.env.BIZZI_AUTO_TITLE_CLAUDE === '0') return undefined;
  const name = '@bizzi/adapter-claude';
  try {
    const mod = (await import(name)) as ClaudeModule;
    if (typeof mod.claudeComplete !== 'function') return undefined;
    return (req) => mod.claudeComplete({ ...req, model: 'haiku', timeoutMs: 60_000 });
  } catch (err) {
    if (!isMissing(err, name)) log.log('warn', 'failed to load Claude Code for titles', { err });
    return undefined;
  }
}

/** Runs at most `n` tasks at once, the rest in order. */
function gate(n: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (running >= n) await new Promise<void>((r) => waiting.push(r));
    running++;
    try {
      return await task();
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}
