import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BizziClient, BizziStore, createManualScheduler } from '@bizzi/client';
import type { BizziState, TimelineItem } from '@bizzi/client';
import type { MachineInfo, SessionInfo, WorkspaceInfo } from '@bizzi/protocol';
import { countMatches, findInTimeline, firstMatchFrom, itemSearchText, matchAt } from '../src/lib/find.ts';
import { filterSessionBlocks, matchScore, queryTokens, rankEntries, snippetParts, switchEntries, textSearchQuery } from '../src/lib/quickSwitch.ts';
import { MockCore, createMockSocketFactory } from '../src/mock/mockServer.ts';

const base = { seq: 1, ts: '2026-11-30T10:00:00Z', turnId: 't1' };

function items(list: TimelineItem[]): {
  order: string[];
  items: Record<string, TimelineItem>;
} {
  return {
    order: list.map((i) => i.id),
    items: Object.fromEntries(list.map((i) => [i.id, i])),
  };
}

const tl = items([
  {
    ...base,
    id: 'turn',
    kind: 'turn',
    input: [{ type: 'text', text: 'Fix the flaky Checkout spec' }],
  },
  {
    ...base,
    id: 'msg',
    kind: 'message',
    messageId: 'm1',
    role: 'assistant',
    text: 'The checkout spec sleeps; checkout waits on a mock.',
    streaming: false,
  },
  {
    ...base,
    id: 'tool',
    kind: 'tool',
    toolId: 'c1',
    toolKind: 'shell',
    name: 'Bash',
    title: 'npm test',
    input: { command: 'npm test -- checkout' },
    output: 'ok 1 checkout',
    status: 'ok',
  },
  { ...base, id: 'end', kind: 'turn-end', stopReason: 'end_turn' },
  {
    ...base,
    id: 'file',
    kind: 'file',
    path: 'spec/checkout.spec.ts',
    change: 'modified',
    diff: '+await settle()',
  },
] as TimelineItem[]);

test('find: item text covers prompts, replies, tool input and output, and file paths', () => {
  assert.equal(itemSearchText(tl.items.turn!), 'Fix the flaky Checkout spec');
  assert.match(itemSearchText(tl.items.tool!), /npm test -- checkout/);
  assert.match(itemSearchText(tl.items.tool!), /ok 1 checkout/);
  assert.equal(itemSearchText(tl.items.end!), '');
  assert.equal(countMatches('aaaa', 'aa'), 2, 'non-overlapping');
  assert.equal(countMatches('CheckOut checkout', 'checkout'), 2, 'case-insensitive');
});

test('find: matches in timeline order, numbered across items, wrapping both ways', () => {
  const r = findInTimeline(tl.order, tl.items, '  CHECKOUT ');
  assert.deepEqual(
    r.hits.map((h) => [h.itemId, h.count]),
    [
      ['turn', 1],
      ['msg', 2],
      ['tool', 2],
      ['file', 1],
    ],
  );
  assert.equal(r.total, 6);
  assert.deepEqual(matchAt(r, 0), { itemId: 'turn', index: 0, occurrence: 0 });
  assert.deepEqual(matchAt(r, 2), { itemId: 'msg', index: 1, occurrence: 1 });
  assert.deepEqual(matchAt(r, 6), matchAt(r, 0), 'past the last wraps to the first');
  assert.deepEqual(matchAt(r, -1), { itemId: 'file', index: 4, occurrence: 0 }, 'before the first wraps to the last');
  assert.equal(findInTimeline(tl.order, tl.items, '   ').total, 0);
  assert.equal(matchAt(findInTimeline(tl.order, tl.items, 'nope'), 0), null);
});

test('find: a new query starts at the first match in view, else the last one above it', () => {
  const r = findInTimeline(tl.order, tl.items, 'checkout');
  assert.equal(firstMatchFrom(r, 0), 0);
  assert.equal(firstMatchFrom(r, 2), 3, 'tool row: after turn (1) and msg (2)');
  assert.equal(firstMatchFrom(r, 3), 5, 'nothing at the end-of-turn row: the next match is the file');
  assert.equal(firstMatchFrom(r, 99), 5, 'scrolled past every match: the last one');
});

test('go to: every word must match; title starts beat word starts beat substrings beat other fields', () => {
  assert.equal(matchScore('Fix the build', 'fix the build claude acme', queryTokens('fix')), 0);
  assert.equal(matchScore('Fix the build', 'fix the build claude acme', queryTokens('build')), 1);
  assert.equal(matchScore('Rebuild', 'rebuild claude acme', queryTokens('build')), 2);
  assert.equal(matchScore('Fix the build', 'fix the build claude acme', queryTokens('acme')), 4);
  assert.equal(matchScore('Fix the build', 'fix the build claude acme', queryTokens('fix acme')), 4);
  assert.equal(matchScore('Fix the build', 'fix the build claude acme', queryTokens('fix vps')), null);
});

function state(): BizziState {
  const machine = (id: string, name: string, online: boolean): MachineInfo => ({ id, name, online, roles: ['node'] }) as unknown as MachineInfo;
  const ws = (id: string, name: string, machineId: string): WorkspaceInfo => ({
    id,
    name,
    machineId,
    path: `/src/${name}`,
    kind: 'git',
    createdAt: '2026-01-01T00:00:00Z',
  });
  const sess = (id: string, title: string, workspaceId: string, machineId: string, status: SessionInfo['status'], updatedAt: string): SessionInfo =>
    ({
      id,
      title,
      workspaceId,
      machineId,
      status,
      agent: 'claude',
      mode: 'structured',
      createdAt: updatedAt,
      updatedAt,
    }) as SessionInfo;
  return {
    role: 'hub',
    machine: null,
    machines: {
      m1: machine('m1', 'laptop', true),
      m2: machine('m2', 'vps', false),
    },
    workspaces: { w1: ws('w1', 'website', 'm1'), w2: ws('w2', 'infra', 'm2') },
    sessions: {
      a: sess('a', 'Fix the header', 'w1', 'm1', 'idle', '2026-11-30T10:00:00Z'),
      b: sess('b', 'Old header work', 'w1', 'm1', 'ended', '2026-11-30T11:00:00Z'),
      c: sess('c', 'Upgrade Postgres', 'w2', 'm2', 'running', '2026-11-29T10:00:00Z'),
    },
    timelines: {},
  } as unknown as BizziState;
}

test('go to: sessions, workspaces and machines, grouped and ranked', () => {
  const entries = switchEntries(state());
  assert.equal(entries.filter((e) => e.kind === 'machine').length, 2);
  // Empty query: live sessions (most recent first) and workspaces; ended sessions wait for a query.
  const empty = rankEntries(entries, '');
  assert.deepEqual(
    empty.find((g) => g.kind === 'session')?.entries.map((e) => e.id),
    ['a', 'c'],
  );
  // "header": both sessions match the title, the live one first even though the ended one is newer.
  const header = rankEntries(entries, 'header');
  assert.equal(header[0]?.kind, 'session');
  assert.deepEqual(
    header[0]?.entries.map((e) => e.id),
    ['a', 'b'],
  );
  // A machine's name puts the machine above sessions that only run on it.
  const vps = rankEntries(entries, 'vps');
  assert.deepEqual(
    vps.map((g) => g.kind),
    ['machine', 'workspace', 'session'],
  );
  assert.deepEqual(
    rankEntries(entries, 'website').map((g) => g.kind),
    ['workspace', 'session'],
  );
});

test('go to: snippets and the conversation query', () => {
  assert.deepEqual(snippetParts('…the [checkout] spec [sleeps]'), [
    { text: '…the ', hit: false },
    { text: 'checkout', hit: true },
    { text: ' spec ', hit: false },
    { text: 'sleeps', hit: true },
  ]);
  assert.deepEqual(snippetParts('no marks'), [{ text: 'no marks', hit: false }]);
  assert.equal(textSearchQuery(' flat conf '), 'flat conf*', 'the word being typed matches as a prefix');
  assert.equal(textSearchQuery('"flat config"'), '"flat config"');
  assert.equal(textSearchQuery('v10.'), 'v10.');
});

test('ended sessions: a match anywhere in a block keeps the whole block', () => {
  const s = (id: string): SessionInfo => ({ id }) as SessionInfo;
  const rows = [
    { session: s('p1'), depth: 0 },
    { session: s('h1'), depth: 1 },
    { session: s('p2'), depth: 0 },
    { session: s('p3'), depth: 0 },
    { session: s('h3'), depth: 1 },
  ];
  const keep = (ids: string[]) => filterSessionBlocks(rows, (x) => ids.includes(x.id)).map((r) => r.session.id);
  assert.deepEqual(keep(['h1']), ['p1', 'h1']);
  assert.deepEqual(keep(['p3']), ['p3', 'h3']);
  assert.deepEqual(keep(['p2', 'zz']), ['p2']);
  assert.deepEqual(keep([]), []);
});

async function connect(t: TestContext) {
  const core = new MockCore({ speed: 0, autoplay: false });
  const client = new BizziClient({
    createSocket: createMockSocketFactory(core),
  });
  const store = new BizziStore(client, { scheduler: createManualScheduler() });
  t.after(() => {
    store.dispose();
    client.close();
  });
  await client.connect('mock://local', 'demo');
  return store;
}

test('mock history.search finds an ended session by what was said, scoped to a workspace', async (t) => {
  const store = await connect(t);
  const r = await store.searchHistory({
    machineId: 'm_laptop',
    workspaceId: 'w_acme',
    query: textSearchQuery('flat conf'),
  });
  const hit = r.hits.find((h) => h.sessionId === 's_old');
  assert.ok(hit, 'the ended eslint session');
  assert.equal(hit.role, 'assistant');
  assert.equal(
    snippetParts(hit.snippet)
      .find((p) => p.hit)
      ?.text.toLowerCase(),
    'flat',
  );
  const elsewhere = await store.searchHistory({
    machineId: 'm_laptop',
    workspaceId: 'w_notes',
    query: 'flat config',
  });
  assert.equal(
    elsewhere.hits.some((h) => h.sessionId === 's_old'),
    false,
  );
});
