import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReplyCard } from '@bizzi/protocol';
import { placeAnswer, planMarks, replyCards, standingPicks } from '../src/lib/cards.ts';

/** Applies segments (last-first) to text nodes, wrapping each in [n:…] with n the card index. */
function apply(texts: string[], quotes: string[]): string {
  const out = [...texts];
  for (const s of planMarks(texts, quotes)) {
    const t = out[s.node]!;
    out[s.node] = `${t.slice(0, s.start)}[${s.card}:${t.slice(s.start, s.end)}]${t.slice(s.end)}`;
  }
  return out.join('|');
}

test('planMarks: finds quotes in the rendered text, across formatting and blocks', () => {
  // <p>Done.</p>\n<p>Should I <strong>merge</strong> it?</p>
  assert.equal(apply(['Done.', '\n', 'Should I ', 'merge', ' it?'], ['Should I merge it?']), 'Done.|\n|[0:Should I ]|[0:merge]|[0: it?]');
  // Soft line breaks and runs of spaces read as one space.
  assert.equal(apply(['Do you want\n  the badge too? I left it off.'], ['Do you want the badge too?']), '[0:Do you want\n  the badge too?] I left it off.');
  // Two questions in one text node, in order.
  assert.equal(apply(['Keep it? Or drop it? Done.'], ['Keep it?', 'Or drop it?']), '[0:Keep it?] [1:Or drop it?] Done.');
  // Cards needn't follow the text's order, quotes may carry markdown, and a repeated sentence is taken once each.
  assert.equal(apply(['Keep it? Or drop it?'], ['Or **drop** it?', 'Keep it?']), '[1:Keep it?] [0:Or drop it?]');
  assert.equal(apply(['Merge? Yes. Merge?'], ['Merge?', 'Merge?', 'Merge?']), '[0:Merge?] Yes. [1:Merge?]');
  // A question that isn't in the text is skipped.
  assert.equal(apply(['Nothing here.'], ['Merge?']), 'Nothing here.');
});

test('replyCards: the marked ones, else the questions in the text while the session waits', () => {
  const cards: ReplyCard[] = [{ kind: 'answer', title: 'Full disk' }];
  assert.equal(replyCards({ text: 'x', cards }, false, undefined), cards);
  assert.deepEqual(replyCards({ text: 'Done. Should I merge?' }, false, undefined), []);
  assert.deepEqual(replyCards({ text: 'Done. Should I merge?' }, true, 'Should I merge?').map((c) => c.title), ['Should I merge?']);
  // An older node found something this version doesn't.
  assert.deepEqual(replyCards({ text: 'All done.' }, true, 'Merge it? (+1 more)').map((c) => c.title), ['Merge it?']);
});

const ONE: ReplyCard[] = [{ kind: 'answer', title: 'Full disk' }, { kind: 'decision', title: 'Prune?', options: ['14 days'] }];
const SEVERAL: ReplyCard[] = [
  { kind: 'question', title: 'Which host?' },
  { kind: 'answer', title: 'x' },
  { kind: 'decision', title: 'Prune the backups' },
  { kind: 'decision', title: 'Restart (now)?' },
];

test('placeAnswer: one card gives the option alone and keeps what you typed', () => {
  const yes = new Map([[1, 'Yes']]);
  assert.equal(placeAnswer('', ONE, new Map(), 1, 'Yes'), 'Yes');
  assert.equal(placeAnswer('Also check $& logs', ONE, new Map(), 1, 'Yes'), 'Also check $& logs\n\nYes');
  assert.equal(placeAnswer('Yes\nand hurry', ONE, yes, 1, 'No $&'), 'No $&\nand hurry');
  assert.equal(placeAnswer('Yes\nand hurry', ONE, yes, 1, undefined), 'and hurry');
  assert.equal(placeAnswer('note\n\nYes', ONE, yes, 1, undefined), 'note');
  assert.equal(placeAnswer('note', ONE, yes, 1, undefined), 'note');
});

test('placeAnswer: several cards give a numbered line each, in card order', () => {
  const second = placeAnswer('', SEVERAL, new Map(), 2, '30 days');
  assert.equal(second, '1. Prune the backups: 30 days');
  const both = placeAnswer(second, SEVERAL, new Map([[2, '30 days']]), 0, 'compy');
  assert.equal(both, '1. Which host? compy\n2. Prune the backups: 30 days');
  assert.equal(placeAnswer(both, SEVERAL, new Map([[0, 'compy'], [2, '30 days']]), 0, undefined), second);
});

test('placeAnswer: text typed after an answer stays with it', () => {
  const picks = new Map([[0, 'compy'], [2, '30 days']]);
  const typed = '1. Which host? compy\n2. Prune the backups: 30 days but keep the monthly ones';
  assert.equal(placeAnswer(typed, SEVERAL, picks, 3, 'Yes'), `${typed}\n3. Restart (now)? Yes`);
  assert.equal(placeAnswer(typed, SEVERAL, picks, 2, '14 days'), '1. Which host? compy\n2. Prune the backups: 14 days but keep the monthly ones');
  assert.equal(placeAnswer(typed, SEVERAL, picks, 0, undefined), '1. Prune the backups: 30 days but keep the monthly ones');
  const first = '1. Which host? compy, not the laptop\n2. Prune the backups: 30 days';
  assert.equal(placeAnswer(first, SEVERAL, picks, 3, 'Yes'), `${first}\n3. Restart (now)? Yes`);
  assert.equal(placeAnswer('1. Which host? compy\nit has room\n2. Restart (now)? Yes', SEVERAL, new Map([[0, 'compy'], [3, 'Yes']]), 2, '30 days'), '1. Which host? compy\nit has room\n2. Prune the backups: 30 days\n3. Restart (now)? Yes');
});

test('standingPicks: only the answers still in the message box count as picked', () => {
  const picks = new Map([[0, 'compy'], [2, '30 days']]);
  assert.deepEqual([...standingPicks('1. Which host? compy, please\n2. Prune the backups: 30 days', SEVERAL, picks)], [...picks]);
  assert.deepEqual([...standingPicks('2. Prune the backups: 30 days', SEVERAL, picks)], [[2, '30 days']]);
  assert.deepEqual([...standingPicks('', SEVERAL, picks)], []);
});
