import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CARD_INSTRUCTIONS, CardStripper, cardNeeds, fallbackCards, parseCards, splitCards } from '../src/index.ts';

const block = (json: string, fence = '```'): string => `${fence}bizzi-card\n${json}\n${fence}`;
const D = '{"kind":"decision","title":"Delete the old tables?","quote":"Delete them?","options":["Delete","Keep"]}';

/** Streams `text` in pieces of `n` characters. */
function stream(text: string, n: number): string {
  const s = new CardStripper();
  let out = '';
  for (let i = 0; i < text.length; i += n) out += s.push(text.slice(i, i + n));
  return out;
}

test('splitCards: takes the block out and reads its items', () => {
  const r = splitCards(`Ready.\n\nDelete them?\n\n${block(`[${D}]`)}\n`);
  assert.equal(r.text, 'Ready.\n\nDelete them?');
  assert.deepEqual(r.cards, [{ kind: 'decision', title: 'Delete the old tables?', quote: 'Delete them?', options: ['Delete', 'Keep'] }]);
  assert.equal(r.invalid, undefined);
  assert.deepEqual(splitCards('No block.'), { text: 'No block.', cards: [] });
  // Nothing but a block.
  assert.equal(splitCards(block(`[${D}]`)).text, '');
});

test('splitCards: a broken or cut-off block still leaves the text, marked invalid', () => {
  assert.deepEqual(splitCards(`Hi.\n\n${block('[{"kind":')}`), { text: 'Hi.', cards: [], invalid: true });
  assert.deepEqual(splitCards('Hi.\n\n```bizzi-card\n[{"kind":"deci'), { text: 'Hi.', cards: [], invalid: true });
  assert.deepEqual(splitCards(`Hi.\n\n${block('[]')}`), { text: 'Hi.', cards: [] });
});

test('splitCards: a block shown inside another fence is an example and stays', () => {
  const text = `Like this:\n\n${'````'}md\n${block(`[${D}]`)}\n${'````'}\n\nDone.`;
  assert.deepEqual(splitCards(text), { text, cards: [] });
  assert.equal(stream(`${text}\n`, 3), `${text}\n`);
});

test('splitCards: a marked title that says nothing alone gets the words of the reply', () => {
  const one = (text: string, card: object): unknown => splitCards(`${text}\n\n${block(JSON.stringify([card]))}`).cards[0];
  const text = 'The backup is two days old. I would drop the old tables. Go ahead?';
  assert.deepEqual(one(text, { kind: 'decision', title: 'Go ahead?', quote: 'Go ahead?', options: ['Drop them', 'Keep them'] }), {
    kind: 'decision',
    title: 'I would drop the old tables. Go ahead?',
    detail: 'The backup is two days old.',
    quote: 'Go ahead?',
    options: ['Drop them', 'Keep them'],
  });
  // What the agent wrote stays; a quote with the substance does as a title.
  assert.deepEqual(one('I would **drop** the old tables.', { kind: 'question', title: 'Yes?', detail: 'No undo.', quote: 'I would **drop** the old tables.' }), {
    kind: 'question',
    title: 'I would drop the old tables.',
    detail: 'No undo.',
    quote: 'I would **drop** the old tables.',
  });
  const fine = { kind: 'decision', title: 'Drop the old tables?', quote: 'Go ahead?' };
  assert.deepEqual(one(text, fine), fine);
});

test('parseCards: drops what it cannot use and caps the rest', () => {
  assert.deepEqual(parseCards([{ kind: 'offer', title: 'x' }, { kind: 'answer' }, 3, null, { kind: 'answer', title: ' The disk\nwas full ', options: ['a'] }]), [{ kind: 'answer', title: 'The disk was full' }]);
  assert.equal(parseCards(Array.from({ length: 9 }, () => ({ kind: 'question', title: 'q?' }))).length, 5);
  assert.deepEqual(parseCards([{ kind: 'question', title: 'q?', options: ['a', 'a', '', 'b', 'c', 'd', 'e'] }])[0]!.options, ['a', 'b', 'c', 'd']);
});

test('CardStripper: never shows any of the block, whatever the chunk size', () => {
  const body = 'Some `code` and ~tilde~ text.\n\n```ts\nconst a = 1;\n```\n\nDelete them?\n';
  for (const n of [1, 2, 3, 7, 1000]) {
    assert.equal(stream(`${body}\n${block(`[${D}]`)}`, n), `${body}\n`, `chunks of ${n}`);
    assert.equal(stream(`${body}\n${block(`[${D}]`)}\nAfter.`, n), `${body}\nAfter.`, `chunks of ${n}, with text after`);
  }
});

test('CardStripper: ordinary text comes through at once', () => {
  const s = new CardStripper();
  assert.equal(s.push('Hel'), 'Hel');
  assert.equal(s.push('lo\nwor'), 'lo\nwor');
  assert.equal(s.push('ld'), 'ld');
});

test('fallbackCards and cardNeeds', () => {
  assert.deepEqual(fallbackCards('Done. Want me to open a PR?'), [{ kind: 'question', title: 'Want me to open a PR?', quote: 'Want me to open a PR?' }]);
  assert.deepEqual(fallbackCards('I would drop the old tables. They are 40 GB. Yes?'), [
    { kind: 'question', title: 'They are 40 GB. Yes?', detail: 'I would drop the old tables.', quote: 'Yes?' },
  ]);
  assert.deepEqual(
    cardNeeds([
      { kind: 'question', title: 'Host?' },
      { kind: 'answer', title: 'Full disk' },
      { kind: 'decision', title: 'Prune?' },
    ]),
    [
      { kind: 'decision', title: 'Prune?' },
      { kind: 'question', title: 'Host?' },
    ],
  );
});

test('the instructions hold an example block that parses as one', () => {
  assert.equal(splitCards(CARD_INSTRUCTIONS).cards.length, 1);
});
