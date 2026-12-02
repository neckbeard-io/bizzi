import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TimelineItem, TimelineItemKind } from '@bizzi/client';
import { summarizeActivity, timelineRows } from '../src/lib/condense.ts';

const kinds: Record<string, TimelineItemKind> = { p: 'turn', r: 'reasoning', t1: 'tool', t2: 'tool', f: 'file', m: 'message', t3: 'tool', a: 'approval', t4: 'tool', e: 'turn-end' };
const order = Object.keys(kinds);

test('timelineRows keeps one row per item when off', () => {
  const rows = timelineRows(order, (id) => kinds[id], false);
  assert.deepEqual(rows.map((r) => r.ids), order.map((id) => [id]));
  assert.ok(rows.every((r) => !r.group));
});

test('timelineRows folds activity runs; a lone tool call stays a row', () => {
  const rows = timelineRows(order, (id) => kinds[id], true);
  assert.deepEqual(
    rows.map((r) => [r.key, r.ids.join(','), r.group]),
    [
      ['p', 'p', false],
      ['group:r', 'r,t1,t2,f', true],
      ['m', 'm', false],
      ['t3', 't3', false],
      ['a', 'a', false],
      ['t4', 't4', false],
      ['e', 'e', false],
    ],
  );
});

const tool = (toolKind: string, status = 'ok', extra: object = {}): TimelineItem => ({ kind: 'tool', toolKind, name: 'Bash', title: 'npm test', status, output: '', ...extra }) as unknown as TimelineItem;

test('summarizeActivity describes the run in words', () => {
  const s = summarizeActivity([
    { kind: 'reasoning', text: 'x', streaming: false } as unknown as TimelineItem,
    tool('shell'),
    tool('shell', 'error'),
    tool('write'),
    { kind: 'file', path: 'a.ts', change: 'created' } as unknown as TimelineItem,
  ]);
  assert.equal(s.text, 'Thought, ran 2 commands, wrote a file');
  assert.equal(s.errors, 1);
  assert.equal(s.running, false);
  assert.equal(s.current, null);
});

test('summarizeActivity shows the call in progress and lone file changes', () => {
  const s = summarizeActivity([tool('read'), tool('shell', 'running'), { kind: 'file', path: 'a', change: 'modified' } as unknown as TimelineItem, undefined]);
  assert.equal(s.text, 'Ran a command, read a file, changed a file');
  assert.equal(s.running, true);
  assert.equal(s.current, 'Bash · npm test');
  assert.equal(s.steps, 3);
});
