import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nullLogger } from '@bizzi/core';
import { loadTitleSuggester, TITLE_SYSTEM_PROMPT } from '../src/titles.ts';

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? (JSON.parse(body) as Record<string, unknown>) : {};
}

test('api title model: only with an explicit utilityModel; key from the api agent secrets', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'bizzi-titles-'));
  const posts: { auth: string | undefined; body: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404).end('{}');
      return;
    }
    posts.push({ auth: req.headers.authorization, body: await readJson(req) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Fix flaky upload test' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const prev = process.env.BIZZI_AUTO_TITLE_MODEL;
  delete process.env.BIZZI_AUTO_TITLE_MODEL;
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.BIZZI_AUTO_TITLE_MODEL;
    else process.env.BIZZI_AUTO_TITLE_MODEL = prev;
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const agentEnv = async (agent: string): Promise<Record<string, string>> => (agent === 'api' ? { LOCAL_KEY: 'secret-1' } : {});

  const suggest = (await loadTitleSuggester(dir, nullLogger, { claude: null }))!;
  assert.ok(suggest);
  // No api-providers.json: nothing is asked (presets alone never bill for titles).
  assert.equal(await suggest('the upload test is flaky', { agentEnv }), undefined);
  // A defaultModel alone isn't enough either.
  writeFileSync(join(dir, 'api-providers.json'), JSON.stringify({ defaultModel: 'local/m', providers: { local: { api: 'openai', baseUrl: url, apiKeyEnv: 'LOCAL_KEY', models: ['m'] } } }));
  assert.equal(await suggest('the upload test is flaky', { agentEnv }), undefined);
  assert.equal(posts.length, 0);

  writeFileSync(join(dir, 'api-providers.json'), JSON.stringify({ utilityModel: 'local/m', providers: { local: { api: 'openai', baseUrl: url, apiKeyEnv: 'LOCAL_KEY', models: ['m'] } } }));
  assert.equal(await suggest('the upload test is flaky', { agentEnv }), 'Fix flaky upload test');
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.auth, 'Bearer secret-1');
  const messages = posts[0]!.body.messages as { role: string; content: unknown }[];
  assert.deepEqual(messages[0], { role: 'system', content: TITLE_SYSTEM_PROMPT });

  process.env.BIZZI_AUTO_TITLE_MODEL = 'off';
  assert.equal(await loadTitleSuggester(dir, nullLogger), undefined);
});

test('without a utilityModel, titles come from Claude Code; failures rest it for a while', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'bizzi-titles-'));
  const prev = process.env.BIZZI_AUTO_TITLE_MODEL;
  delete process.env.BIZZI_AUTO_TITLE_MODEL;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.BIZZI_AUTO_TITLE_MODEL;
    else process.env.BIZZI_AUTO_TITLE_MODEL = prev;
  });
  const agentEnv = async (): Promise<Record<string, string>> => ({});
  const asked: { system: string; prompt: string }[] = [];
  let fail = false;
  const claude = async (req: { system: string; prompt: string }): Promise<string> => {
    asked.push(req);
    if (fail) throw new Error('not logged in');
    return 'Short titles for sessions';
  };
  const suggest = (await loadTitleSuggester(dir, nullLogger, { claude, claudeBackoffMs: 60_000 }))!;
  assert.equal(await suggest("I'd like shorter titles for auto-named sessions", { agentEnv }), 'Short titles for sessions');
  assert.deepEqual(asked[0], { system: TITLE_SYSTEM_PROMPT, prompt: "I'd like shorter titles for auto-named sessions" });
  // The secrets stored for agent claude go along (a gateway token, say).
  const withSecrets = async (agent: string): Promise<Record<string, string>> => (agent === 'claude' ? { ANTHROPIC_AUTH_TOKEN: 't' } : {});
  await suggest('with secrets', { agentEnv: withSecrets });
  assert.deepEqual(asked[1], { system: TITLE_SYSTEM_PROMPT, prompt: 'with secrets', env: { ANTHROPIC_AUTH_TOKEN: 't' } });

  fail = true;
  assert.equal(await suggest('second', { agentEnv }), undefined);
  // Resting after a failure: not asked again until the backoff passes.
  assert.equal(await suggest('third', { agentEnv }), undefined);
  assert.equal(asked.length, 3);
});

test('title requests run at most two at a time', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'bizzi-titles-'));
  let running = 0;
  let peak = 0;
  const claude = async (): Promise<string> => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 10));
    running--;
    return 'A title';
  };
  const suggest = (await loadTitleSuggester(dir, nullLogger, { claude }))!;
  const agentEnv = async (): Promise<Record<string, string>> => ({});
  const all = await Promise.all(Array.from({ length: 5 }, (_, i) => suggest(`message ${i}`, { agentEnv })));
  assert.deepEqual(all, Array(5).fill('A title'));
  assert.equal(peak, 2);
  rmSync(dir, { recursive: true, force: true });
});
