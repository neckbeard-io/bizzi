import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MessageItem } from '@bizzi/client';
import { markdownRefs } from '../src/lib/markdown.ts';
import { linkMessages, sessionLinks } from '../src/lib/sessionLinks.ts';

const msg = (id: string, text: string, more: Partial<MessageItem> = {}): MessageItem => ({
  kind: 'message', id, messageId: id, seq: 1, ts: '2026-12-30T10:00:00.000Z', turnId: 't', role: 'assistant', text, streaming: false, ...more,
});
const links = (...texts: string[]) => sessionLinks(texts.map((t, i) => msg(`m${i}`, t)), '/w/app', (m) => markdownRefs(m.text));

test('finds what the rendered reply links to', () => {
  const md = [
    'See [the docs](https://a.dev/x), https://b.dev/y. and `http://localhost:5173`.',
    '| a |\n|---|\n| out/t.html |',
    '- wrote /tmp/r.html\n- [`report`](out/s.html)',
    '```\nhttps://no.dev/block\n```',
    '`https://no.dev/<id>` `curl https://no.dev` [mail](mailto:a@b.dev) [src](src/a.ts) <id>/part.html',
  ].join('\n\n');
  assert.deepEqual(markdownRefs(md), [
    { kind: 'url', target: 'https://a.dev/x', text: 'the docs' },
    { kind: 'url', target: 'https://b.dev/y', text: 'https://b.dev/y' },
    { kind: 'url', target: 'http://localhost:5173', text: 'http://localhost:5173' },
    { kind: 'file', target: 'out/t.html', text: 'out/t.html' },
    { kind: 'file', target: '/tmp/r.html', text: '/tmp/r.html' },
    { kind: 'file', target: 'out/s.html', text: 'report' },
  ]);
});

test('names pull requests, issues, files and pages', () => {
  const view = links(
    '[#12](https://github.com/o/shop/pull/12) https://github.com/o/shop/pull/12/files [fix the cart](https://github.com/o/shop/issues/3) https://gitlab.com/g/sub/api/-/merge_requests/7 /tmp/r.html https://www.a.dev/docs/ [Guide](https://a.dev/guide)',
  ).map((l) => [l.group, l.title, l.detail]);
  assert.deepEqual(view, [
    ['work', 'shop #12', 'Pull request'],
    ['work', 'shop #12 · files', 'Pull request'],
    ['work', 'shop #3', 'fix the cart'],
    ['work', 'api !7', 'Merge request'],
    ['files', 'r.html', '/tmp/r.html'],
    ['web', 'a.dev/docs', undefined],
    ['web', 'Guide', 'a.dev/guide'],
  ]);
});

test('lists a target once, at its latest mention, with the words it was given', () => {
  const l = links('[Guide](https://a.dev/guide) and out/r.html', 'https://b.dev', 'https://a.dev/guide/ and /w/app/out/r.html');
  assert.deepEqual(l.map((x) => [x.title, x.itemId]), [['Guide', 'm2'], ['r.html', 'm2'], ['b.dev', 'm1']]);
  assert.equal(l[0]?.target, 'https://a.dev/guide/');
});

test('reads only the agent’s own finished replies', () => {
  const all = [
    msg('a', 'https://a.dev'),
    msg('b', 'https://a.dev', { role: 'user' }),
    msg('c', 'https://a.dev', { streaming: true }),
    msg('d', 'https://a.dev', { parentToolId: 'x' }),
    msg('e', 'no links'),
  ];
  const tl = { order: all.map((m) => m.id), items: Object.fromEntries(all.map((m) => [m.id, m])) };
  assert.deepEqual(linkMessages(tl).map((m) => m.id), ['a']);
  assert.deepEqual(linkMessages(undefined), []);
});
