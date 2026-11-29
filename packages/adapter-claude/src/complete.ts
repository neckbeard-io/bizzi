// One-shot completions through the user's Claude Code login (session titles): no tools, no settings,
// no MCP servers, nothing saved to Claude Code's history. Uses whatever the login allows (a Claude
// subscription or an API key), so it needs no API key of bizzi's own.

import { homedir } from 'node:os';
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
  const options: Options = {
    cwd: homedir(),
    env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'bizzi/0.0.1' },
    model: req.model ?? 'haiku',
    systemPrompt: req.system,
    settingSources: [],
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
