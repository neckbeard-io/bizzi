import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AccountUsage, SessionEvent, SessionEventBody, WidgetValue } from '@bizzi/protocol';
import {
  accountConstraint,
  accountTone,
  contextBreakdown,
  contextView,
  emptyTimeline,
  formatResetIn,
  meterStacks,
  reduceTimeline,
  selectAccounts,
  selectAccountsInOrder,
  selectWidgets,
  timelineItems,
  versionChip,
  widgetStale,
  widgetText,
  widgetTone,
  windowShortLabel,
  windowTone,
} from '../src/index.ts';
import type { BizziState, CompactItem, Timeline } from '../src/index.ts';

const now = Date.parse('2026-11-10T10:00:00Z');

function account(id: string, over: Partial<AccountUsage> = {}): AccountUsage {
  return { agent: 'claude', accountId: id, label: id, billing: 'plan', machines: ['m1'], status: 'ok', observedAt: '2026-11-10T09:00:00Z', ...over };
}

test('context bar: label, fill against usable, tones from 80% and near compaction, unknown without data', () => {
  assert.deepEqual(contextView(null), { known: false });
  assert.deepEqual(contextView({ used: 10, window: 0 }), { known: false });
  const v = contextView({ used: 142_000, window: 200_000, usable: 160_000, compactAt: 160_000 });
  assert.ok(v.known);
  assert.equal(v.label, '71% · compacts at 80%');
  assert.equal(v.level, 'warn');
  const red = contextView({ used: 152_000, window: 200_000, usable: 160_000, compactAt: 160_000 });
  assert.ok(red.known);
  assert.equal(red.tone, 'err'); // within 5% of the window from compaction
  const calm = contextView({ used: 50_000, window: 200_000, usable: 160_000 });
  assert.ok(calm.known);
  assert.equal(calm.tone, 'neutral');
  assert.equal(calm.level, 'neutral');
  const mid = contextView({ used: 105_000, window: 200_000, usable: 160_000, compactAt: 180_000 });
  assert.ok(mid.known);
  assert.equal(mid.level, 'elevated');
  assert.equal(mid.tone, 'neutral');
  const amber = contextView({ used: 130_000, window: 200_000, usable: 160_000, compactAt: 180_000 });
  assert.ok(amber.known);
  assert.equal(amber.tone, 'warn');
  const noCompact = contextView({ used: 40_000, window: 200_000 });
  assert.ok(noCompact.known);
  assert.equal(noCompact.label, '20%');
});

test('context breakdown: used categories first, bizzi overhead called out, then buffer and free', () => {
  const segs = contextBreakdown({
    used: 60_000,
    window: 200_000,
    categories: [
      { id: 'free', label: 'Free space', tokens: 110_000, kind: 'free' },
      { id: 'bizzi', label: 'bizzi overhead', tokens: 4_000, kind: 'used' },
      { id: 'messages', label: 'Messages', tokens: 30_000, kind: 'used' },
      { id: 'buffer', label: 'Autocompact buffer', tokens: 30_000, kind: 'buffer' },
      { id: 'mcp', label: 'MCP tools', tokens: 26_000, kind: 'used' },
    ],
  });
  assert.deepEqual(
    segs.map((s) => s.id),
    ['messages', 'mcp', 'bizzi', 'buffer', 'free'],
  );
  assert.equal(segs.find((s) => s.bizzi)?.id, 'bizzi');
  assert.equal(segs[0]?.share, 0.15);
  assert.deepEqual(
    contextBreakdown({ used: 50, window: 200 }).map((s) => [s.id, s.tokens]),
    [
      ['used', 50],
      ['free', 150],
    ],
  );
});

test('meterStacks: short window over long, in report order per pool', () => {
  const claude = account('claude', {
    windows: [
      { id: 'seven_day', label: '7d', usedPercent: 34, windowMins: 10080 },
      { id: 'five_hour', label: '5h', usedPercent: 12, windowMins: 300 },
      { id: 'seven_day_opus', label: '7d Opus', usedPercent: 90, windowMins: 10080 },
      { id: 'overage', label: 'extra usage', usedPercent: 50 },
    ],
  });
  assert.deepEqual(meterStacks(claude).map((s) => [s.group, s.rows.map((w) => w.id)]), [[undefined, ['five_hour', 'seven_day']]]);
  const agy = account('agy', {
    agent: 'agy',
    windows: [
      { id: 'gemini-weekly', label: 'Gemini · weekly', usedPercent: 17, windowMins: 10080, group: 'Gemini' },
      { id: 'gemini-5h', label: 'Gemini · 5h', usedPercent: 70, windowMins: 300, group: 'Gemini' },
      { id: '3p-weekly', label: 'Claude/GPT · weekly', usedPercent: 50, windowMins: 10080, group: 'Claude/GPT' },
      { id: '3p-5h', label: 'Claude/GPT · 5h', usedPercent: 100, windowMins: 300, group: 'Claude/GPT' },
    ],
  });
  assert.deepEqual(
    meterStacks(agy).map((s) => [s.group, s.rows.map((w) => w.id)]),
    [
      ['Gemini', ['gemini-5h', 'gemini-weekly']],
      ['Claude/GPT', ['3p-5h', '3p-weekly']],
    ],
  );
  const one = account('codex', { windows: [{ id: 'primary', label: 'primary', usedPercent: 5, windowMins: 300 }] });
  assert.deepEqual(meterStacks(one).map((s) => s.rows.length), [1]);
  const untimed = account('x', { windows: [{ id: 'a', label: 'a', usedPercent: 5 }, { id: 'b', label: 'b', usedPercent: 9 }] });
  assert.deepEqual(meterStacks(untimed)[0]!.rows.map((w) => w.id), ['b']);
});

test('accounts and widgets per machine: only what the machine uses; null means every machine', () => {
  const personal = account('max', { machines: ['m_home', 'm_server'], windows: [{ id: 'five_hour', label: '5h', usedPercent: 90 }] });
  const work = account('gateway', { billing: 'metered', machines: ['m_work'], spend: { usd: 3 } });
  const widget = (machineId: string, id: string) => ({ machineId, id, label: id, kind: 'meter', placement: ['bar'], format: 'usd', updatedAt: '2026-11-10T09:00:00Z' });
  const s = {
    accounts: { a: personal, b: work },
    widgets: { 'm_work:litellm': widget('m_work', 'litellm'), 'm_home:gpu': widget('m_home', 'gpu') },
  } as unknown as BizziState;
  assert.deepEqual(selectAccountsInOrder(s, 'm_work').map((a) => a.accountId), ['gateway']);
  assert.deepEqual(selectAccounts(s, 'm_server').map((a) => a.accountId), ['max']);
  assert.deepEqual(selectAccounts(s, 'm_other'), []);
  assert.deepEqual(selectAccounts(s, null).map((a) => a.accountId), ['max', 'gateway']);
  assert.deepEqual(selectWidgets(s, 'bar', 'm_work').map((w) => w.id), ['litellm']);
  assert.deepEqual(selectWidgets(s, 'bar', null).map((w) => w.id), ['gpu', 'litellm']);
});

test('accounts: most constrained first, amber from 70%, red from 85% or when limited', () => {
  const claude = account('claude', { windows: [{ id: 'five_hour', label: '5-hour', usedPercent: 62, windowMins: 300 }, { id: 'seven_day', label: '7-day', usedPercent: 31 }] });
  const codex = account('codex', { agent: 'codex', windows: [{ id: 'primary', label: 'primary', usedPercent: 85, windowMins: 300 }] });
  const api = account('api', { billing: 'metered', spend: { usd: 12, capUsd: 100 } });
  const limited = account('lim', { status: 'limited', windows: [{ id: 'five_hour', label: '5h', usedPercent: 40 }] });
  assert.equal(accountConstraint(api), 12);
  assert.equal(accountTone(claude), 'neutral');
  assert.equal(accountTone(codex), 'err');
  assert.equal(accountTone({ ...codex, windows: [{ id: 'primary', label: 'primary', usedPercent: 84 }] }), 'warn');
  assert.equal(accountTone({ ...api, spend: { usd: 70, capUsd: 100 } }), 'warn');
  assert.equal(accountTone({ ...api, spend: { usd: 86, capUsd: 100 } }), 'err');
  assert.equal(accountTone({ ...claude, status: 'warning' }), 'warn');
  assert.equal(accountTone(limited), 'err');
  assert.equal(windowTone({ id: 'w', label: 'w', usedPercent: 69 }), 'neutral');
  assert.equal(windowTone({ id: 'w', label: 'w', usedPercent: 70 }), 'warn');
  assert.equal(windowTone({ id: 'w', label: 'w', usedPercent: 85 }), 'err');
  const s = { accounts: { a: claude, b: codex, c: api, d: limited } } as unknown as BizziState;
  assert.deepEqual(
    selectAccounts(s).map((a) => a.accountId),
    ['lim', 'codex', 'claude', 'api'],
  );
  // The bar's layout order doesn't follow usage: agent, then label.
  const agy = account('agy', { agent: 'agy', windows: [{ id: 'g', label: 'g', usedPercent: 0, windowMins: 300 }] });
  const ordered = (accts: AccountUsage[]): string[] => selectAccountsInOrder({ accounts: Object.fromEntries(accts.map((a, i) => [i, a])) } as unknown as BizziState).map((a) => a.accountId);
  assert.deepEqual(ordered([agy, codex, claude]), ['claude', 'codex', 'agy']);
  assert.deepEqual(ordered([{ ...agy, windows: [{ id: 'g', label: 'g', usedPercent: 99 }] }, claude, codex]), ['claude', 'codex', 'agy']);
  assert.equal(windowShortLabel(claude.windows?.[0] as never), '5h');
  assert.equal(windowShortLabel({ id: 'seven_day', label: '7-day', usedPercent: 1 }), '7d');
  assert.equal(formatResetIn('2026-11-10T11:20:00Z', now), '1h20');
  assert.equal(formatResetIn('2026-11-10T09:00:00Z', now), '');
});

test('widgets: meter text with share, thresholds, explicit tones and staleness', () => {
  const w: WidgetValue = { id: 'litellm', machineId: 'm1', label: 'billed', kind: 'meter', placement: ['bar'], value: 554, max: 2474, format: 'usd', observedAt: '2026-11-10T09:59:00Z' };
  assert.equal(widgetText(w), '$554 / $2,474 (22%)');
  assert.equal(widgetTone(w), 'neutral');
  assert.equal(widgetTone({ ...w, value: 2110 }), 'err'); // 85%
  assert.equal(widgetTone({ ...w, value: 2000 }), 'warn'); // 81%
  assert.equal(widgetTone({ ...w, value: 1700 }), 'neutral'); // 69%
  assert.equal(widgetTone({ ...w, tone: 'error' }), 'err');
  assert.equal(widgetText({ ...w, format: 'number', value: 3, max: 8 }), '3 / 8');
  assert.equal(widgetText({ id: 'ci', machineId: 'm1', label: 'CI', kind: 'status', placement: ['workspace'], text: 'passing' }), 'passing');
  assert.equal(widgetStale(w, now), false);
  assert.equal(widgetStale({ ...w, observedAt: '2026-11-10T09:00:00Z' }, now), true);
  assert.equal(widgetStale({ ...w, error: 'timeout' }, now), true);
});

test('timeline: a compaction shows while it runs, then becomes compacted, failed or stopped', () => {
  let seq = 0;
  const evs = (...list: SessionEventBody[]): SessionEvent[] => list.map((b) => ({ ...b, ch: 'session:s', seq: ++seq, ts: '2026-12-09T10:00:00Z' }) as SessionEvent);
  const compacts = (t: Timeline): CompactItem[] => timelineItems(t).filter((i): i is CompactItem => i.kind === 'compact');

  let t = reduceTimeline(emptyTimeline('s'), evs({ type: 'context.updated', data: { used: 150_000, window: 200_000 } }, { type: 'context.compacting', data: { state: 'started' } }));
  assert.ok(t.compactItemId);
  assert.deepEqual(compacts(t).map((c) => c.state), ['compacting']);
  // A repeated start is the same compaction; the finish updates that row in place.
  t = reduceTimeline(t, evs({ type: 'context.compacting', data: { state: 'started' } }, { type: 'context.compacted', data: { before: 150_000, after: 30_000 } }));
  assert.equal(t.compactItemId, null);
  assert.deepEqual(compacts(t).map((c) => [c.state, c.before, c.after]), [['done', 150_000, 30_000]]);
  assert.equal(t.context?.used, 30_000);

  // A failure keeps the agent's reason.
  t = reduceTimeline(t, evs({ type: 'context.compacting', data: { state: 'started' } }, { type: 'context.compacting', data: { state: 'failed', error: 'prompt too long' } }));
  assert.deepEqual(compacts(t).map((c) => c.state), ['done', 'failed']);
  assert.equal(compacts(t)[1]?.error, 'prompt too long');

  // A turn that ends with its compaction unreported stops it; so does a restart of the agent process.
  t = reduceTimeline(t, evs({ type: 'turn.started', data: { turnId: 't1', input: [] } }, { type: 'context.compacting', data: { state: 'started' } }, { type: 'turn.completed', data: { turnId: 't1', stopReason: 'interrupted' } }));
  assert.equal(compacts(t)[2]?.state, 'cancelled');
  assert.equal(t.compactItemId, null);
  t = reduceTimeline(t, evs({ type: 'context.compacting', data: { state: 'started' } }, { type: 'session.restarting', data: {} }));
  assert.equal(compacts(t)[3]?.state, 'cancelled');

  // Agents that only report the result still get a finished row.
  t = reduceTimeline(t, evs({ type: 'context.compacted', data: {} }));
  assert.equal(compacts(t)[4]?.state, 'done');
});

test('version chip only flags a stale process', () => {
  assert.equal(versionChip({}, { version: '2.1.322' }), null);
  assert.deepEqual(versionChip({ agentVersion: '2.1.311' }, { version: '2.1.322' }), { text: '2.1.311 · 2.1.322 installed', stale: true });
  assert.deepEqual(versionChip({ agentVersion: '2.1.322' }, { version: '2.1.322' }), { text: '2.1.322', stale: false });
});

test('timeline: context, compaction, restart divider and status source', () => {
  const bodies: SessionEventBody[] = [
    { type: 'context.updated', data: { used: 120_000, window: 200_000, usable: 160_000 } },
    { type: 'session.status', data: { status: 'waiting_approval', source: 'detector:claude-permission' } },
    { type: 'context.compacted', data: { before: 150_000, after: 40_000 } },
    { type: 'session.restarting', data: { fromVersion: '2.1.311', toVersion: '2.1.322', reason: 'update' } },
    { type: 'account.usage', data: { agent: 'claude', accountId: 'a', label: 'a', billing: 'plan', machines: [], status: 'ok', observedAt: '2026-11-10T10:00:00Z' } },
  ];
  const evs = (list: SessionEventBody[], from = 1): SessionEvent[] => list.map((b, i) => ({ ...b, ch: 'session:s', seq: from + i, ts: '2026-11-10T10:00:00Z' }) as SessionEvent);
  let t = reduceTimeline(emptyTimeline('s'), evs(bodies));
  assert.equal(t.context?.used, 40_000);
  assert.equal(t.statusSource, 'detector:claude-permission');
  assert.ok(t.restartItemId);
  t = reduceTimeline(t, evs([{ type: 'session.restarted', data: { fromVersion: '2.1.311', toVersion: '2.1.322', ok: true } }], 6));
  assert.equal(t.restartItemId, null);
  assert.equal(t.agentVersion, '2.1.322');
  const items = timelineItems(t);
  assert.deepEqual(
    items.map((i) => i.kind),
    ['compact', 'restart'],
  );
  const r = items[1];
  assert.ok(r && r.kind === 'restart');
  assert.equal(r.state, 'ok');
  assert.equal(r.toVersion, '2.1.322');
  // A later status without a source clears it.
  t = reduceTimeline(t, evs([{ type: 'session.status', data: { status: 'running' } }], 7));
  assert.equal(t.statusSource, undefined);
});

test('timeline: context.cleared adds a divider and drops the old context reading', () => {
  const evs: SessionEvent[] = [
    { type: 'context.updated', data: { used: 120_000, window: 200_000 } },
    { type: 'context.cleared', data: { previousRef: 'old' } },
  ].map((b, i) => ({ ...b, ch: 'session:s', seq: i + 1, ts: '2026-11-10T10:00:00Z' }) as SessionEvent);
  const t = reduceTimeline(emptyTimeline('s'), evs);
  assert.equal(t.context, null);
  assert.ok(t.order.some((id) => t.items[id]?.kind === 'cleared'));
});
