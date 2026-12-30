import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeAdapter } from '../src/adapter.ts';
import { accurateModels, claudeName, GatewayModels, usableModel } from '../src/gateway.ts';
import type { ClaudeSession } from '../src/session.ts';
import type { ClaudeQuery } from '../src/types.ts';
import { collector, fakeQueryFn, init, result, silentLogger, waitFor } from './fake.ts';

test('listModels reads supportedModels from a process that never gets a prompt, then closes it', async () => {
  const fq = fakeQueryFn(
    () => {},
    (q) => {
      (q as unknown as { supportedModels: () => Promise<unknown> }).supportedModels = async () => [
        { value: 'default', displayName: 'Default (recommended)', description: 'Opus · everyday', supportedEffortLevels: ['low', 'high'] },
        { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', description: 'Fastest' },
        { value: 'claude-x', resolvedModel: 'claude-x', displayName: 'claude-x', description: '' },
      ];
    },
  );
  const adapter = new ClaudeAdapter({ claudePath: null, queryFn: fq.queryFn, hasTranscript: async () => true });
  assert.deepEqual(await adapter.listModels(), [
    { id: 'default', label: 'Default (recommended)', description: 'Opus · everyday', isDefault: true, efforts: ['low', 'high'] },
    { id: 'haiku', resolvesTo: 'claude-haiku-5-5', label: 'Haiku 5.5', description: 'Fastest', efforts: [] },
    { id: 'claude-x', efforts: [] },
  ]);
  const q = fq.last();
  assert.equal(q.received.length, 0, 'no prompt was sent');
  assert.equal(q.options.persistSession, false);
  assert.ok(q.calls.some((c) => c.method === 'close'));
});

// A Claude Code that knows 5.6 behind a gateway that stops at 5.5, with `model: opus` in the settings and
// Sonnet as the account's default.
const ROWS = [
  { id: 'default', resolvesTo: 'claude-sonnet-5-5', label: 'Default (recommended)', description: 'Use the default model (currently Sonnet 5.5)', isDefault: true, efforts: ['low'] },
  { id: 'opus', resolvesTo: 'claude-opus-5-6', label: 'Opus', description: 'Opus 5.6', efforts: ['low', 'max'] },
  { id: 'claude-fable-5-1[1m]', resolvesTo: 'claude-fable-5-1', label: 'Fable' },
  { id: 'sonnet', resolvesTo: 'claude-sonnet-5-6', label: 'Sonnet' },
  { id: 'haiku', resolvesTo: 'claude-haiku-5-5', label: 'Haiku' },
];
const OFFERED = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001']);

test('names and stand-ins', () => {
  assert.equal(claudeName('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(claudeName('claude-sonnet-5'), 'Sonnet 5');
  assert.equal(claudeName('claude-opus-4-5-20251101-v1:0'), undefined);
  assert.equal(usableModel('claude-opus-5-6', OFFERED), 'claude-opus-5-5');
  assert.equal(usableModel('claude-opus-5-6[1m]', OFFERED), 'claude-opus-5-5[1m]');
  assert.equal(usableModel('claude-opus-4-9', OFFERED), 'claude-opus-4-8', 'never a newer one while an older is there');
  assert.equal(usableModel('claude-opus-5-5[1m]', OFFERED), 'claude-opus-5-5[1m]');
  assert.equal(usableModel('claude-fable-5-1', OFFERED), undefined);
  assert.equal(usableModel('my-own-alias', OFFERED), 'my-own-alias', 'only plain ids are judged');
  assert.equal(usableModel('claude-opus-5-6', undefined), 'claude-opus-5-6', 'nothing known: left alone');
});

test('the list shows what the gateway offers, and the default is what really runs', () => {
  assert.deepEqual(accurateModels(ROWS, 'claude-opus-5-6', OFFERED), [
    { id: 'default', resolvesTo: 'claude-opus-5-5', label: 'Default (recommended)', description: 'Opus 5.5', isDefault: true },
    { id: 'opus', resolvesTo: 'claude-opus-5-5', label: 'Opus 5.5' },
    { id: 'sonnet', resolvesTo: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'haiku', resolvesTo: 'claude-haiku-5-5', label: 'Haiku 5.5' },
    { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
    { id: 'claude-opus-5', label: 'Opus 5' },
    { id: 'claude-opus-4-8', label: 'Opus 4.8' },
  ]);
  const direct = accurateModels(ROWS, 'claude-opus-5-6', undefined);
  assert.deepEqual(direct.map((m) => m.resolvesTo), ['claude-opus-5-6', 'claude-opus-5-6', 'claude-fable-5-1', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
  assert.deepEqual(direct.map((m) => m.label), ['Default (recommended)', 'Opus 5.6', 'Fable 5.1', 'Sonnet 5.6', 'Haiku 5.5']);
  assert.deepEqual(direct[0]!.efforts, ['low', 'max'], "the default's efforts are those of the model it runs");
});

test('GatewayModels: asks with the login, caches, keeps the last answer when the gateway is down', async () => {
  let now = 0;
  let down = false;
  let data = ['claude-opus-5-5', 'gpt-6', 'claude-opus'];
  const asked: { url: string; headers: Record<string, string> }[] = [];
  const g = new GatewayModels({
    now: () => now,
    fetch: (async (url: string, o: { headers: Record<string, string> }) => {
      asked.push({ url, headers: o.headers });
      if (down) throw new Error('down');
      return new Response(JSON.stringify({ data: data.map((id) => ({ id })) }));
    }) as unknown as typeof fetch,
  });
  const none = { CLAUDE_CONFIG_DIR: '/nonexistent' };
  assert.equal(await g.offered(none), undefined);
  assert.equal(await g.offered({ ...none, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }), undefined);
  assert.equal(asked.length, 0, 'no gateway, nothing asked');
  const env = { ...none, ANTHROPIC_BASE_URL: 'https://gw.test/', ANTHROPIC_AUTH_TOKEN: 'k' };
  const [a, b] = await Promise.all([g.offered(env), g.offered(env)]);
  assert.deepEqual([...a!], ['claude-opus-5-5']);
  assert.equal(a, b);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.url, 'https://gw.test/v1/models?limit=1000');
  assert.equal(asked[0]!.headers.authorization, 'Bearer k');
  down = true;
  now += 6 * 60_000;
  assert.deepEqual([...(await g.offered(env))!], ['claude-opus-5-5']);
  down = false;
  data = ['claude-*'];
  now += 60_000;
  assert.equal(await g.offered(env), undefined, 'a wildcard says nothing about what is offered');
});

test('a session reports the exact model before its first turn, and never sends to one the gateway lacks', async () => {
  let applied = 'claude-opus-5-6';
  let refuse = false;
  const order: string[] = [];
  const fq = fakeQueryFn(
    (q, u) => {
      order.push('prompt');
      q.emit(init(String(q.options.sessionId), { model: applied }), result([u.uuid!], 0));
    },
    (q) => {
      const own = q as unknown as ClaudeQuery;
      own.getSettings = async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { applied: { model: applied, effort: 'high' } };
      };
      own.setModel = async (m) => {
        if (refuse && m !== 'sonnet') throw new Error('Unable to validate model');
        if (refuse) return;
        order.push(`setModel ${m}`);
        applied = m === 'opus' ? 'claude-opus-5-6' : m!;
      };
    },
  );
  const adapter = new ClaudeAdapter({
    claudePath: null,
    queryFn: fq.queryFn,
    hasTranscript: async () => true,
    fetch: (async () => new Response(JSON.stringify({ data: [...OFFERED].map((id) => ({ id })) }))) as unknown as typeof fetch,
  });
  const c = collector();
  const env = { CLAUDE_CONFIG_DIR: '/nonexistent', ANTHROPIC_BASE_URL: 'https://gw.test', ANTHROPIC_AUTH_TOKEN: 'k' };
  // As a session saved on 5.6 resumes.
  const session = (await adapter.start({ sessionId: 's_1', mode: 'structured', cwd: '/tmp/ws', model: 'claude-opus-5-6', env }, c.emit, { logger: silentLogger })) as ClaudeSession;
  const models = () => c.of('session.info').flatMap((i) => (i.model ? [i.model] : []));
  await session.send('t1', [{ type: 'text', text: 'x' }]);
  await waitFor(() => c.of('turn.completed').length === 1);
  assert.deepEqual(order, ['setModel claude-opus-5-5', 'prompt'], 'the first message waited');
  assert.deepEqual(models(), ['claude-opus-5-6', 'claude-opus-5-5']);
  await session.set({ model: 'opus' });
  assert.equal(models().at(-1), 'claude-opus-5-5', 'the alias is reported as the model it runs');
  refuse = true;
  applied = 'claude-opus-5-6';
  await session.set({ model: 'sonnet' }).catch(() => {});
  assert.equal(models().at(-1), 'claude-opus-5-6', 'a refused move: the model that is still in use');
  await session.stop();
});
