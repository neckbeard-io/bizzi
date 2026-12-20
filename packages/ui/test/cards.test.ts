import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReplyCard } from '@bizzi/protocol';
import { composeAnswer, placeAnswer, planMarks, replyCards } from '../src/lib/cards.ts';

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

test('composeAnswer: one card gives the option alone, several a numbered line each with its title', () => {
  const one: ReplyCard[] = [{ kind: 'answer', title: 'Full disk' }, { kind: 'decision', title: 'Prune?', options: ['14 days'] }];
  assert.equal(composeAnswer(one, new Map([[1, '14 days']])), '14 days');
  const several: ReplyCard[] = [{ kind: 'question', title: 'Which host?' }, { kind: 'answer', title: 'x' }, { kind: 'decision', title: 'Prune the backups' }];
  assert.equal(composeAnswer(several, new Map([[2, '30 days'], [0, 'compy']])), '1. Which host? compy\n2. Prune the backups: 30 days');
  assert.equal(composeAnswer(several, new Map([[2, '30 days']])), '1. Prune the backups: 30 days');
  assert.equal(composeAnswer(several, new Map()), '');
});

test('placeAnswer: replaces the last answer in place and keeps what you typed', () => {
  assert.equal(placeAnswer('', '', 'Yes'), 'Yes');
  assert.equal(placeAnswer('Also check $& logs', '', 'Yes'), 'Also check $& logs\n\nYes');
  assert.equal(placeAnswer('Yes\nand hurry', 'Yes', 'No $&'), 'No $&\nand hurry');
  assert.equal(placeAnswer('note', 'Yes', ''), 'note');
});
