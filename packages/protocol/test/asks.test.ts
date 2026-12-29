import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASKS_MAX, asksSummary, isThinQuestion, replyAsks, replyQuestions } from '../src/index.ts';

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

test('replyAsks: a question that says nothing alone takes the sentence before it into its title', () => {
  const titles = (t: string): string[] => replyAsks(t).map((a) => a.title);
  assert.deepEqual(titles('1. Do you want me to move every table to the new schema. Yes?'), ['Do you want me to move every table to the new schema. Yes?']);
  // A real question, and then a word to confirm it: one question.
  assert.deepEqual(titles('1. Do you want me to move every table to the new schema? Yes?'), ['Do you want me to move every table to the new schema?']);
  assert.deepEqual(titles("I'd drop the old tables and rebuild them.\n\nWant me to go ahead?"), ["I'd drop the old tables and rebuild them. Want me to go ahead?"]);
  // It goes on from a ":".
  assert.deepEqual(titles('Open questions:\n\n1. For shows you have seen: lower priority, or no alerts at all?'), ['For shows you have seen: lower priority, or no alerts at all?']);
  assert.deepEqual(titles('One more thing: Should I push it to main?'), ['Should I push it to main?']);
  assert.deepEqual(replyAsks('Rebuild it. Want me to do that?')[0]!.question, 'Want me to do that?');
  // Nothing to take.
  assert.deepEqual(replyAsks('Want me to go ahead?'), [{ question: 'Want me to go ahead?', title: 'Want me to go ahead?' }]);
});

test('replyAsks: the text around a question comes along', () => {
  const ctx = (t: string): (string | undefined)[] => replyAsks(t).map((a) => a.context);
  assert.deepEqual(ctx('The backup is two days old. Should I run the migration? It takes the site down for a minute.'), ['The backup is two days old. It takes the site down for a minute.']);
  // Back over the paragraphs and lists before it, numbers kept, but not past the heading.
  assert.deepEqual(ctx('Unrelated text up here.\n\n## Plan\n1. Back up the data.\n2. Upgrade the server.\n\nShould I start on 1 and 2 tonight?'), ['1. Back up the data. 2. Upgrade the server.']);
  // Other items and other questions are not about this one.
  assert.deepEqual(ctx('Two decisions for you:\n\n1. Which provider should I use? I suggest the cheaper one.\n2. Should old photos be deleted? They take up 40 GB.'), ['I suggest the cheaper one.', 'They take up 40 GB.']);
  // An item with nothing else has the line that introduces its list.
  assert.deepEqual(ctx('Shows with missing evidence:\n- The Bowl in 2022?'), ['Shows with missing evidence:']);
  assert.deepEqual(ctx('Done. Should I merge the branch?'), [undefined]);
  const long = ctx(`${'It said so many things here. '.repeat(40)}Should I merge the branch? ${'And then some more. '.repeat(40)}`)[0]!;
  assert.ok(long.length <= 361 && long.startsWith('It said') && long.endsWith('some more.'), long);
});

test('isThinQuestion', () => {
  for (const q of ['Yes?', 'OK?', 'Want me to go ahead?', "Shall we do that, or don't you want it?", 'Want both?', 'Which one do you prefer?']) assert.equal(isThinQuestion(q), true, q);
  for (const q of ['Merge PR 12?', 'Want me to open a PR?', 'S1 or S2?', 'Which port?', '本当に削除しますか？']) assert.equal(isThinQuestion(q), false, q);
});

test('asksSummary: the first question, and how many more', () => {
  assert.equal(asksSummary([]), undefined);
  assert.equal(asksSummary(['Merge?']), 'Merge?');
  assert.equal(asksSummary(['Merge?', 'Tag?', 'Release?']), 'Merge? (+2 more)');
  const long = asksSummary([`${'x'.repeat(400)}?`, 'y?']);
  assert.ok(long && long.length === ASKS_MAX && long.endsWith('… (+1 more)'));
});
