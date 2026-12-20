import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASKS_MAX, asksSummary, replyQuestions } from '../src/index.ts';

test('replyQuestions: a reply that ends by asking', () => {
  assert.deepEqual(replyQuestions('Done. Want me to open a PR?'), ['Want me to open a PR?']);
  assert.deepEqual(replyQuestions('Pushed it.\n\n**Should I merge it now?**'), ['Should I merge it now?']);
  assert.deepEqual(replyQuestions('Shall I merge? I will wait.'), ['Shall I merge?']);
  assert.deepEqual(replyQuestions('Fixed.\n\nIs this the behaviour you expected?'), ['Is this the behaviour you expected?']);
});

test('replyQuestions: questions put to the user higher up in the reply', () => {
  assert.deepEqual(replyQuestions('Should I also bump the docs? Meanwhile I fixed the bug.\n\n## Summary\n- a\n- b'), ['Should I also bump the docs?']);
  assert.deepEqual(replyQuestions('Two things before I merge:\n\n1. Keep the old flag?\n2. Which port?\n\nEverything else is done.'), ['Keep the old flag?', 'Which port?']);
  assert.deepEqual(replyQuestions('### Open questions\n- Keep the v1 endpoint?\n- Rename the flag?\n\n### Changes\n- did x\n- did y'), ['Keep the v1 endpoint?', 'Rename the flag?']);
  assert.deepEqual(replyQuestions('Do you want the badge on phones too? I left it off.\n\nTests pass. Ready for review.'), ['Do you want the badge on phones too?']);
  assert.deepEqual(replyQuestions('Before I go on: should I update [the docs](docs/x.md) too?\n\nThe rest is done.'), ['should I update the docs too?']);
  assert.deepEqual(replyQuestions('Which do you prefer, `a` or `b`?\n\nBoth work.'), ['Which do you prefer, a or b?']);
});

test('replyQuestions: rhetorical questions, headings and code do not count', () => {
  assert.deepEqual(replyQuestions('Why did it fail? Because of X. Fixed it. All green.'), []);
  assert.deepEqual(replyQuestions('Is this right?\n\nAll done.'), []);
  assert.deepEqual(replyQuestions('## Why did it fail?\nThe mock settled late.\n\nFixed.'), []);
  assert.deepEqual(replyQuestions('**Does the cache survive a restart?** No, it is rebuilt.\n\nDone.'), []);
  assert.deepEqual(replyQuestions('Can you reproduce it? Yes, on run 3.\n\nFixed.'), []);
  assert.deepEqual(replyQuestions('Run this:\n\n```\nfoo?\n```'), []);
  assert.deepEqual(replyQuestions('> Should I merge?\n\nYou asked that earlier; merged.'), []);
  assert.deepEqual(replyQuestions('| q | a |\n|---|---|\n| do you? | yes |\n\nDone.'), []);
  assert.deepEqual(replyQuestions(''), []);
});

test('replyQuestions: questions inside quotation marks do not count', () => {
  assert.deepEqual(replyQuestions('**Ask before you agree:**\n\n- "Do you work on **Carrier** systems, and do you have parts in stock?"\n- "What\'s your license number?" Check it.\n\nDone.'), []);
  assert.deepEqual(replyQuestions('The text is the title, so you\'d no longer see "B1, B2 or B3? (+2 more)". The mockup has two.\n\nDone.'), []);
  assert.deepEqual(replyQuestions('It says “Should I merge?” in the bar.\n\nDone.'), []);
  assert.deepEqual(replyQuestions('Should I bring it back by itself, like "tomorrow morning"? I left that out.\n\nDone.'), ['Should I bring it back by itself, like "tomorrow morning"?']);
  assert.deepEqual(replyQuestions('Do you want the 24" rack? It fits.\n\nDone.'), ['Do you want the 24" rack?']);
});

test('asksSummary: the first question, and how many more', () => {
  assert.equal(asksSummary([]), undefined);
  assert.equal(asksSummary(['Merge?']), 'Merge?');
  assert.equal(asksSummary(['Merge?', 'Tag?', 'Release?']), 'Merge? (+2 more)');
  const long = asksSummary([`${'x'.repeat(400)}?`, 'y?']);
  assert.ok(long && long.length === ASKS_MAX && long.endsWith('… (+1 more)'));
});
