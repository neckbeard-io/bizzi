// One-shot completions through the user's Claude Code login (session titles): no tools, no MCP
// servers, nothing saved to Claude Code's history. Uses whatever the login allows (a Claude
// subscription, an API key, a gateway such as LiteLLM), so it needs no API key of bizzi's own.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { findClaudeBinary } from './probe.ts';
import type { QueryFn } from './types.ts';

export interface ClaudeCompleteRequest {
  system: string;
  prompt: string;
  /** A Claude Code model alias or id; default `haiku`. */
  model?: string;
  /** Default 60 s. */
  timeoutMs?: number;
  /** Extra environment over bizzi's own (the secrets stored for agent `claude`). */
  env?: Record<string, string>;
  /** Explicit `claude` binary; `null` uses the SDK-bundled one (tests). */
  claudePath?: string | null;
  /** Defaults to the SDK's `query`. */
  queryFn?: QueryFn;
}

/** The final reply's text; throws when Claude Code fails (not logged in, over its limit, timed out). */
export async function claudeComplete(req: ClaudeCompleteRequest): Promise<string> {
  let executable: string | undefined;
  if (req.claudePath !== null) executable = (await findClaudeBinary(req.claudePath ? { claudePath: req.claudePath } : {}))?.path;
  const abort = new AbortController();
  const message: SDKUserMessage = { type: 'user', message: { role: 'user', content: req.prompt }, parent_tool_use_id: null };
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield message;
  }
  const base = { ...process.env, ...req.env };
  const login = loginSettings(base);
  // Settings' env goes over the process's, as in a real session (Claude Code applies it on top too).
  const env = { ...base, ...stringEnv(login?.env), CLAUDE_AGENT_SDK_CLIENT_APP: 'bizzi/0.0.1' };
  const options: Options = {
    cwd: homedir(),
    env,
    model: req.model ?? 'haiku',
    systemPrompt: req.system,
    settingSources: [],
    ...(login ? { settings: login } : {}),
    tools: [],
    mcpServers: {},
    strictMcpConfig: true,
    maxTurns: 1,
    persistSession: false,
    abortController: abort,
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
  };
  const queryFn = req.queryFn ?? ((await import('@anthropic-ai/claude-agent-sdk')).query as QueryFn);
  const q = queryFn({ prompt: prompt(), options });
  const timeoutMs = req.timeoutMs ?? 60_000;
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    for await (const m of q as AsyncIterable<SDKMessage>) {
      if (abort.signal.aborted) break;
      if (m.type !== 'result') continue;
      if (m.subtype === 'success' && !m.is_error) return m.result;
      throw new Error(`claude: ${m.subtype === 'success' ? m.result : m.subtype}`);
    }
    throw new Error(abort.signal.aborted ? `claude did not answer within ${Math.round(timeoutMs / 1000)}s` : 'claude ended without a reply');
  } finally {
    clearTimeout(timer);
    try {
      q.close();
    } catch {
      // already gone
    }
  }
}

/**
 * Keys of the user's Claude Code settings that say how it reaches a model: `env` (a gateway's
 * `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, model mappings) and the credential helpers.
 * Only these are passed on, so the user's hooks, plugins and permissions don't run for a title.
 */
export const LOGIN_SETTING_KEYS = ['env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'forceLoginMethod'] as const;

/** The login part of `<CLAUDE_CONFIG_DIR or ~/.claude>/settings.json`, or undefined when it has none. */
export function loginSettings(env: Record<string, string | undefined> = process.env): Record<string, unknown> | undefined {
  const file = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
  let all: unknown;
  try {
    all = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (!all || typeof all !== 'object') return undefined;
  const out: Record<string, unknown> = {};
  for (const k of LOGIN_SETTING_KEYS) {
    const v = (all as Record<string, unknown>)[k];
    if (v !== undefined && v !== null) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function stringEnv(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object') return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'));
}
