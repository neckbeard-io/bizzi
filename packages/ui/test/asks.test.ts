import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askQuestions, planMarks } from '../src/lib/asks.ts';

/** Applies segments (last-first) to text nodes, wrapping each in [n:…] with n the question index. */
function apply(texts: string[], questions: string[]): string {
  const out = [...texts];
  for (const s of planMarks(texts, questions)) {
    const t = out[s.node]!;
    out[s.node] = `${t.slice(0, s.start)}[${s.ask}:${t.slice(s.start, s.end)}]${t.slice(s.end)}`;
  }
  return out.join('|');
}

test('planMarks: finds questions in the rendered text, across formatting and blocks', () => {
  // <p>Done.</p>\n<p>Should I <strong>merge</strong> it?</p>
  assert.equal(apply(['Done.', '\n', 'Should I ', 'merge', ' it?'], ['Should I merge it?']), 'Done.|\n|[0:Should I ]|[0:merge]|[0: it?]');
  // Soft line breaks and runs of spaces read as one space.
  assert.equal(apply(['Do you want\n  the badge too? I left it off.'], ['Do you want the badge too?']), '[0:Do you want\n  the badge too?] I left it off.');
  // Two questions in one text node, in order.
  assert.equal(apply(['Keep it? Or drop it? Done.'], ['Keep it?', 'Or drop it?']), '[0:Keep it?] [1:Or drop it?] Done.');
  // A question that isn't in the text is skipped.
  assert.equal(apply(['Nothing here.'], ['Merge?']), 'Nothing here.');
});

test('askQuestions: the reply’s questions, or the node’s summary when it finds none', () => {
  assert.deepEqual(askQuestions('Done. Should I merge?', 'Should I merge?'), ['Should I merge?']);
  assert.deepEqual(askQuestions('All done.', 'Merge it? (+1 more)'), ['Merge it?']);
  assert.deepEqual(askQuestions('All done.', undefined), []);
});
