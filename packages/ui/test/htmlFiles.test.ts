import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fullHtmlPath, htmlPathInCode, htmlPathInHref, insideWorkspace, planHtmlFile, splitHtmlPaths } from '../src/lib/htmlFiles.ts';
import type { HtmlFileContext } from '../src/lib/htmlFiles.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';

const inText = (s: string): string[] => splitHtmlPaths(s).flatMap((p) => (p.path ? [p.path] : []));
/** The paths a rendered reply links to. */
const links = (md: string): string[] => [...renderMarkdown(md).matchAll(/data-html-file="([^"]*)"/g)].map((m) => m[1]!);

test('plain text: absolute, home and workspace paths, without the punctuation around them', () => {
  assert.deepEqual(inText('Open /tmp/report.html.'), ['/tmp/report.html']);
  assert.deepEqual(inText('See ~/out/a.htm, then (docs/b.html) or "./c.HTML"!'), ['~/out/a.htm', 'docs/b.html', './c.HTML']);
  assert.deepEqual(inText('Wrote report.html: it has ../x/y_z-1.2.html; done'), ['report.html', '../x/y_z-1.2.html']);
  assert.deepEqual(inText("report.html's table\u2014/tmp/é.html\u2014is new"), ['report.html', '/tmp/é.html']);
  assert.deepEqual(inText('C:\\out\\a.html and file:///tmp/my%20page.html'), ['C:\\out\\a.html', '/tmp/my page.html']);
  assert.deepEqual(inText('built _site/index.html'), ['_site/index.html']);
  // The pieces put the text back together.
  const s = 'a (/tmp/x.html), b report.html.';
  assert.equal(splitHtmlPaths(s).map((p) => p.text).join(''), s);
});

test('plain text: what only looks like a path', () => {
  for (const s of [
    'https://example.com/a.html',
    'example.com/docs/a.html',
    'localhost:3000/index.html',
    '//cdn.example.com/a.html',
    'ftp://host/a.html',
    'file://server/share/a.html',
    '\\\\server\\share\\a.html',
    'an .html file, or .htm',
    '*.html',
    'dist/**/*.html',
    '$OUT/index.html',
    '{a,b}.html',
    '\u2026/out/report.html',
    '.../out/report.html',
    'index.html/about.html',
    'index.html:12',
    'a.html5 a.htmlx a.html.bak /tmp/a.html/b',
    '--out=a.html',
    'foo(1)bar.html',
  ])
    assert.deepEqual(inText(s), [], s);
});

test('inline code: a whole path, spaces allowed, but not a command', () => {
  assert.equal(htmlPathInCode('/tmp/My Report (final).html'), '/tmp/My Report (final).html');
  assert.equal(htmlPathInCode('docs/My Report.html'), 'docs/My Report.html');
  assert.equal(htmlPathInCode('Quarterly Report.html'), 'Quarterly Report.html');
  assert.equal(htmlPathInCode('app/[id].html'), 'app/[id].html');
  for (const s of ['open /tmp/a.html', 'cat index.html', 'npx serve dist/a.html', './build.sh a.html', 'open -a Safari a.html', '<a href="a.html">', 'https://x.com/a.html', '.html'])
    assert.equal(htmlPathInCode(s), null, s);
});

test('markdown links: the target decides', () => {
  assert.equal(htmlPathInHref('docs/a%20b.html#top'), 'docs/a b.html');
  assert.equal(htmlPathInHref('file:///tmp/a.html'), '/tmp/a.html');
  assert.equal(htmlPathInHref('https://example.com/a.html'), null);
  assert.equal(htmlPathInHref('javascript:x.html'), null);
  assert.equal(htmlPathInHref('docs/a.md'), null);
});

test('rendered replies: links in text, code, lists and tables, never in code blocks or other links', () => {
  assert.deepEqual(links('Wrote **/tmp/my_report_v2.html** and `out/b c.html`.\n\n- see x/c.html\n\n| f |\n|---|\n| d.html |\n\n[the report](e.html)'), [
    '/tmp/my_report_v2.html',
    'out/b c.html',
    'x/c.html',
    'd.html',
    'e.html',
  ]);
  assert.deepEqual(links('```\n/tmp/a.html\n```\n\n    /tmp/b.html\n\nhttps://example.com/c.html <https://example.com/d.html> www.example.com/e.html'), []);
  assert.deepEqual(links('[see /tmp/a.html](https://example.com) [`b.html`](https://example.com/b.html)'), []);
  // Only part of a path: the rest is something else.
  assert.deepEqual(links('<id>/report.html and **dir**/report.html'), []);
});

test('rendered replies: a link has no href, and the text around it is escaped once', () => {
  assert.equal(
    renderMarkdown('a &amp; b & "c" /tmp/x.html <').trim(),
    '<p>a &amp; b &amp; &quot;c&quot; <a class="html-file" role="link" tabindex="0" data-html-file="/tmp/x.html">/tmp/x.html</a> &lt;</p>',
  );
  assert.match(renderMarkdown("[x](<a'b.html>)"), /data-html-file="a&#39;b\.html">x<\/a>/);
});

test('full paths and whether they are in the workspace', () => {
  assert.equal(fullHtmlPath('a/../b.html', '/w/app'), '/w/app/b.html');
  assert.equal(fullHtmlPath('~/b.html', '/w/app'), '~/b.html');
  assert.equal(fullHtmlPath('~/b.html', '/w/app', '/home/dev'), '/home/dev/b.html');
  assert.equal(fullHtmlPath('out\\b.html', 'C:\\w'), 'C:\\w\\out\\b.html');
  assert.equal(insideWorkspace('/w/app/x/b.html', '/w/app/'), 'x/b.html');
  assert.equal(insideWorkspace('/w/app2/b.html', '/w/app'), null);
  assert.equal(insideWorkspace('/w/app/../b.html', '/w/app'), null);
  assert.equal(insideWorkspace('~/b.html', '/w/app'), null);
  assert.equal(insideWorkspace('c:/W/out/b.html', 'C:\\w'), 'out/b.html');
});

test('what a click does', () => {
  const here: HtmlFileContext = { app: 'ok', sameMachine: true, container: false, root: '/w/app' };
  const there: HtmlFileContext = { ...here, sameMachine: false };
  assert.deepEqual(planHtmlFile('/tmp/a.html', here), { kind: 'local', path: '/tmp/a.html' });
  assert.deepEqual(planHtmlFile('~/a.html', here), { kind: 'local', path: '~/a.html' });
  assert.deepEqual(planHtmlFile('out/a.html', there), { kind: 'fetch', path: '/w/app/out/a.html', rel: 'out/a.html' });
  assert.deepEqual(planHtmlFile('/tmp/a.html', there), { kind: 'copy', path: '/tmp/a.html', why: 'outside' });
  assert.deepEqual(planHtmlFile('../a.html', there), { kind: 'copy', path: '/w/a.html', why: 'outside' });
  assert.deepEqual(planHtmlFile('~/app/a.html', { ...there, root: '/home/dev/app', home: '/home/dev' }), { kind: 'fetch', path: '/home/dev/app/a.html', rel: 'a.html' });
  // In a container only the workspace folder is the same file outside it.
  assert.deepEqual(planHtmlFile('a.html', { ...here, container: true }), { kind: 'local', path: '/w/app/a.html' });
  assert.deepEqual(planHtmlFile('/tmp/a.html', { ...here, container: true }), { kind: 'copy', path: '/tmp/a.html', why: 'container' });
  assert.deepEqual(planHtmlFile('~/app/a.html', { ...here, container: true, root: '/h/app', home: '/h' }), { kind: 'copy', path: '~/app/a.html', why: 'container' });
  assert.deepEqual(planHtmlFile('a.html', { ...here, app: 'none', sameMachine: false }), { kind: 'copy', path: '/w/app/a.html', why: 'no-app' });
});
