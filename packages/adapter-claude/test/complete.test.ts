import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { claudeComplete } from '../src/complete.ts';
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

test('claudeComplete runs one turn with no tools, settings or saved history and returns the reply', async () => {
  const { queryFn, seen } = scripted(() => [{ type: 'result', subtype: 'success', is_error: false, result: 'Fix login redirect' } as unknown as SDKMessage]);
  assert.equal(await claudeComplete({ system: 'name it', prompt: 'the login redirect loops', claudePath: null, queryFn }), 'Fix login redirect');
  const o = seen[0]!.options;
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
