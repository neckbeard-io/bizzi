import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInput,
  expandInDraft,
  hasContent,
  insertAt,
  lineCount,
  liveAttachments,
  nextId,
  placeholderAt,
  placeholderFor,
  removeFromDraft,
  renumber,
  shouldCollapse,
  shouldCondense,
  stripPlaceholders,
} from '../src/lib/attachments.ts';
import type { Attachment } from '../src/lib/attachments.ts';
import { parseTokens } from '../src/lib/onePane.ts';

const log = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
const img: Attachment = { kind: 'image', key: 'i1', id: 1, mediaType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
const paste: Attachment = { kind: 'text', key: 't2', id: 2, text: log };

test('long pastes are condensed, short ones are not', () => {
  assert.equal(lineCount(''), 0);
  assert.equal(lineCount('a'), 1);
  assert.equal(lineCount('a\nb\n'), 2);
  assert.equal(shouldCondense('a short note'), false);
  assert.equal(shouldCondense(log), true);
  assert.equal(shouldCondense('x'.repeat(1200)), true);
  assert.equal(shouldCollapse('two\nlines'), false);
  assert.equal(shouldCollapse(log), true);
});

test('placeholders name the attachment and its size', () => {
  assert.equal(placeholderFor(img), '[Image 1]');
  assert.equal(placeholderFor(paste), '[Pasted text 2 · 40 lines]');
  assert.equal(placeholderFor({ kind: 'text', key: 't3', id: 3, text: 'x'.repeat(1500) }), '[Pasted text 3 · 1500 chars]');
});

test('buildInput keeps order and splits pastes and images into their own blocks', () => {
  const draft = `Why does this fail? ${placeholderFor(paste)} It looks like ${placeholderFor(img)} on screen.`;
  assert.deepEqual(buildInput(draft, [img, paste]), [
    { type: 'text', text: 'Why does this fail?' },
    { type: 'text', text: log },
    { type: 'text', text: 'It looks like' },
    { type: 'image', mediaType: 'image/png', dataBase64: 'iVBORw0KGgo=' },
    { type: 'text', text: 'on screen.' },
  ]);
  assert.deepEqual(liveAttachments(draft, [img, paste]), [paste, img]);
  assert.equal(stripPlaceholders(draft, [img, paste]), 'Why does this fail? It looks like on screen.');
});

test('a deleted or unknown placeholder drops out; an image alone is content', () => {
  assert.deepEqual(buildInput('just text [Image 9]', [img]), [{ type: 'text', text: 'just text [Image 9]' }]);
  assert.deepEqual(liveAttachments('no placeholders', [img, paste]), []);
  assert.equal(hasContent('  ', [img]), false);
  assert.equal(hasContent('[Image 1] ', [img]), true);
  assert.deepEqual(buildInput('[Image 1] ', [img]), [{ type: 'image', mediaType: 'image/png', dataBase64: 'iVBORw0KGgo=' }]);
  // A placeholder whose size label was edited still resolves by number.
  assert.deepEqual(liveAttachments('[Pasted text 2 · 41 lines]', [paste]), [paste]);
});

test('expand and remove edit the draft in place', () => {
  const draft = `see ${placeholderFor(paste)} and ${placeholderFor(img)} ok`;
  assert.equal(expandInDraft(draft, paste), `see ${log} and [Image 1] ok`);
  assert.equal(removeFromDraft(draft, img), `see ${placeholderFor(paste)} and ok`);
  assert.equal(expandInDraft(draft, img), draft);
});

test('insertAt pads placeholders away from words', () => {
  assert.deepEqual(insertAt('', 0, 0, '[Image 1]'), { text: '[Image 1] ', caret: 10 });
  assert.deepEqual(insertAt('look:', 5, 5, '[Image 1]'), { text: 'look: [Image 1] ', caret: 16 });
  assert.deepEqual(insertAt('a b', 1, 1, '[Image 1]'), { text: 'a [Image 1] b', caret: 11 });
  assert.deepEqual(insertAt('replace me', 0, 7, 'X'), { text: 'X me', caret: 1 });
});

test('placeholders never read as routing tokens', () => {
  const r = parseTokens(`fix it ${placeholderFor(img)} ${placeholderFor(paste)}`, [], []);
  assert.equal(r.any, false);
});

const image = (id: number, key = `img${id}`): Attachment => ({ kind: 'image', id, key, mediaType: 'image/png', dataBase64: key });

test('attachments are numbered 1, 2, 3 in the order they stand in the draft, images and texts apart', () => {
  // A second image pasted in front of the first.
  const r = renumber('[Image 2] and [Image 1] ', [image(1, 'a'), image(2, 'b')]);
  assert.equal(r.text, '[Image 1] and [Image 2] ');
  assert.deepEqual(r.attachments.map((a) => [a.key, a.id]), [['b', 1], ['a', 2]]);
  // The first one deleted: the one left is Image 1, and the caret stays where it was.
  const left = renumber('look [Image 10] here', [image(1, 'a'), image(10, 'b')]);
  assert.equal(left.text, 'look [Image 1] here');
  assert.equal(left.caret('look [Image 10] he'.length), 'look [Image 1] he'.length);
  // A pasted text between two images doesn't use up a number.
  const mixed = renumber('[Image 1] [Pasted text 2 · 40 lines] [Image 3]', [image(1), paste, image(3)]);
  assert.equal(mixed.text, '[Image 1] [Pasted text 1 · 40 lines] [Image 2]');
  // Nothing to change: the same objects, so callers can tell.
  const same = [image(1)];
  assert.equal(renumber('[Image 1]', same).attachments, same);
});

test('a number you typed yourself is never given to an image', () => {
  const draft = 'about [Image 2] from before: [Image 1] ';
  assert.equal(nextId(draft, [image(1)], 'image'), 3);
  const r = renumber(`${draft}[Image 3] `, [image(1), image(3)]);
  assert.equal(r.text, `${draft}[Image 3] `);
  assert.deepEqual(buildInput('see [Image 1], yes [Image 1]', [image(1)]), [
    { type: 'text', text: 'see' },
    { type: 'image', mediaType: 'image/png', dataBase64: 'img1' },
    { type: 'text', text: ', yes [Image 1]' },
  ]);
});

test('Backspace and Delete take a whole placeholder', () => {
  const t = 'a [Image 1] b [Image 7]';
  const files = [image(1)];
  assert.deepEqual(placeholderAt(t, files, 11, 'Backspace'), { start: 2, end: 11 });
  assert.deepEqual(placeholderAt(t, files, 2, 'Delete'), { start: 2, end: 11 });
  assert.equal(placeholderAt(t, files, 2, 'Backspace'), null);
  assert.equal(placeholderAt(t, files, 11, 'Delete'), null);
  // Typed, not an attachment: ordinary text.
  assert.equal(placeholderAt(t, files, t.length, 'Backspace'), null);
});
