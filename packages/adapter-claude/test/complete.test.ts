import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { claudeComplete, loginSettings } from '../src/complete.ts';
import type { ClaudeQuery, QueryFn } from '../src/types.ts';

function scripted(reply: (prompt: string) => SDKMessage[]): { queryFn: QueryFn; seen: { options: Options; prompts: string[]; closed: boolean }[] } {
  const seen: { options: Options; prompts: string[]; closed: boolean }[] = [];
  const queryFn: QueryFn = ({ prompt, options }) => {
    const rec = { options, prompts: [] as string[], closed: false };
    seen.push(rec);
    async function* run(): AsyncGenerator<SDKMessage> {
      for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
        const text = String(m.message.content);
        rec.prompts.push(text);
        for (const out of reply(text)) yield out;
        if (options.abortController?.signal.aborted) return;
        await new Promise<void>((r) => options.abortController?.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }
    }
    const it = run();
    return Object.assign(it, { close: () => (rec.closed = true) }) as unknown as ClaudeQuery;
  };
  return { queryFn, seen };
}

function configDir(t: { after: (fn: () => void) => void }, settings?: unknown): string {
  const dir = mkdtempSync(join(os.tmpdir(), 'bizzi-claude-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (settings !== undefined) writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  return dir;
}

test('claudeComplete runs one turn with no tools, setting sources or saved history and returns the reply', async (t) => {
  const { queryFn, seen } = scripted(() => [{ type: 'result', subtype: 'success', is_error: false, result: 'Fix login redirect' } as unknown as SDKMessage]);
  const env = { CLAUDE_CONFIG_DIR: configDir(t) };
  assert.equal(await claudeComplete({ system: 'name it', prompt: 'the login redirect loops', claudePath: null, queryFn, env }), 'Fix login redirect');
  const o = seen[0]!.options;
  assert.equal(o.settings, undefined);
  assert.equal(o.model, 'haiku');
  assert.equal(o.systemPrompt, 'name it');
  assert.deepEqual(o.tools, []);
  assert.deepEqual(o.settingSources, []);
  assert.deepEqual(o.mcpServers, {});
  assert.equal(o.persistSession, false);
  assert.equal(o.maxTurns, 1);
  assert.deepEqual(seen[0]!.prompts, ['the login redirect loops']);
  assert.ok(seen[0]!.closed);
});

test('claudeComplete throws on an error result and on a timeout', async () => {
  const failing = scripted(() => [{ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in' } as unknown as SDKMessage]);
  await assert.rejects(claudeComplete({ system: 's', prompt: 'p', claudePath: null, queryFn: failing.queryFn }), /Not logged in/);
  const silent = scripted(() => []);
  await assert.rejects(claudeComplete({ system: 's', prompt: 'p', claudePath: null, queryFn: silent.queryFn, timeoutMs: 20 }), /did not answer/);
  assert.ok(silent.seen[0]!.closed);
});

test('claudeComplete uses the login part of the user settings and the extra env (a gateway login)', async (t) => {
  const dir = configDir(t, {
    env: { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: 'from-settings', NOT_A_STRING: 3 },
    apiKeyHelper: '/usr/local/bin/key',
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] },
    permissions: { allow: ['Bash(*)'] },
    model: 'opus',
  });
  const { queryFn, seen } = scripted(() => [{ type: 'result', subtype: 'success', is_error: false, result: 'ok' } as unknown as SDKMessage]);
  await claudeComplete({ system: 's', prompt: 'p', claudePath: null, queryFn, env: { CLAUDE_CONFIG_DIR: dir, ANTHROPIC_AUTH_TOKEN: 'from-bizzi', BIZZI_SECRET: 'x' } });
  const o = seen[0]!.options;
  assert.deepEqual(o.settingSources, []);
  // Only how to reach the model: no hooks, permissions or the user's default model.
  assert.deepEqual(o.settings, {
    env: { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_AUTH_TOKEN: 'from-settings', NOT_A_STRING: 3 },
    apiKeyHelper: '/usr/local/bin/key',
  });
  assert.equal(o.model, 'haiku');
  // Settings' env goes over bizzi's, as in a real session; bizzi's own secrets are passed on.
  assert.equal(o.env?.ANTHROPIC_BASE_URL, 'https://gateway.example');
  assert.equal(o.env?.ANTHROPIC_AUTH_TOKEN, 'from-settings');
  assert.equal(o.env?.BIZZI_SECRET, 'x');
  assert.equal(o.env?.NOT_A_STRING, undefined);
});

test('loginSettings: nothing without a settings file or login keys, or with a broken file', (t) => {
  assert.equal(loginSettings({ CLAUDE_CONFIG_DIR: configDir(t) }), undefined);
  assert.equal(loginSettings({ CLAUDE_CONFIG_DIR: configDir(t, { model: 'opus', hooks: {} }) }), undefined);
  const broken = configDir(t);
  writeFileSync(join(broken, 'settings.json'), '{ nope');
  assert.equal(loginSettings({ CLAUDE_CONFIG_DIR: broken }), undefined);
  assert.deepEqual(loginSettings({ CLAUDE_CONFIG_DIR: configDir(t, { awsAuthRefresh: 'aws sso login' }) }), { awsAuthRefresh: 'aws sso login' });
});
