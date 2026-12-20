import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HtmlFiles, copyName, resolveHtmlFile } from '../src/main/html-file.ts';
import { HTML_COPY_MAX_CHARS, parseHtmlFileRequest } from '../src/shared/html-file.ts';

/** Nothing here reaches the system: opened and revealed files are only recorded. */
function setup(t: TestContext, openError = '') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bizzi-html-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opened: string[] = [];
  const shown: string[] = [];
  const copiesDir = join(dir, 'copies');
  const files = new HtmlFiles({
    machineId: () => 'm1',
    home: dir,
    platform: 'linux',
    copiesDir,
    openPath: async (f) => {
      opened.push(f);
      return openError;
    },
    showInFolder: (f) => void shown.push(f),
    log: () => {},
  });
  const open = (path: string, machineId = 'm1') => files.handle({ op: 'open', machineId, path });
  return { dir, files, open, opened, shown, copiesDir };
}

test('opens a regular HTML file anywhere, by its real path', async (t) => {
  const { dir, open, opened, files, shown } = setup(t);
  writeFileSync(join(dir, 'a.html'), 'x');
  writeFileSync(join(dir, 'B.HTM'), 'x');
  symlinkSync(join(dir, 'a.html'), join(dir, 'latest.html'));
  assert.deepEqual(await open(join(dir, 'a.html')), { ok: true });
  assert.deepEqual(await open('~/B.HTM'), { ok: true });
  assert.deepEqual(await open(join(dir, 'latest.html')), { ok: true });
  assert.deepEqual(opened, [join(dir, 'a.html'), join(dir, 'B.HTM'), join(dir, 'a.html')]);
  assert.deepEqual(await files.handle({ op: 'reveal', machineId: 'm1', path: '~/a.html' }), { ok: true });
  assert.deepEqual(shown, [join(dir, 'a.html')]);
});

test('never opens anything else', async (t) => {
  const { dir, open, opened, files, shown } = setup(t);
  writeFileSync(join(dir, 'run.sh'), 'x');
  writeFileSync(join(dir, 'a.html'), 'x');
  symlinkSync(join(dir, 'run.sh'), join(dir, 'script.html'));
  symlinkSync(join(dir, 'nowhere.html'), join(dir, 'dangling.html'));
  mkdirSync(join(dir, 'Tool.app'));
  symlinkSync(join(dir, 'Tool.app'), join(dir, 'app.html'));
  mkdirSync(join(dir, 'folder.html'));
  const reason = async (p: string, m?: string) => ((await open(p, m)) as { reason?: string }).reason;
  assert.equal(await reason(join(dir, 'script.html')), 'not-html');
  assert.equal(await reason(join(dir, 'run.sh')), 'not-html');
  assert.equal(await reason(join(dir, 'app.html')), 'not-file');
  assert.equal(await reason(join(dir, 'folder.html')), 'not-file');
  assert.equal(await reason(join(dir, 'gone.html')), 'missing');
  assert.equal(await reason(join(dir, 'dangling.html')), 'missing');
  assert.equal(await reason(join(dir, 'a.html', 'b.html')), 'missing');
  assert.equal(await reason('a.html'), 'bad-path');
  assert.equal(await reason(`${dir}/run.sh\0.html`), 'bad-path');
  assert.equal(await reason('file:///tmp/a.html'), 'bad-path');
  assert.equal(await reason(join(dir, 'a.html'), 'm2'), 'other-machine');
  assert.deepEqual(await files.handle({ op: 'reveal', machineId: 'm1', path: join(dir, 'script.html') }), { ok: false, reason: 'not-html' });
  assert.deepEqual([opened, shown], [[], []]);
});

test('windows: no shares, no alternate streams', async () => {
  const o = { home: '/h', platform: 'win32' as const };
  assert.deepEqual(await resolveHtmlFile('//host/share/a.html', o), { reason: 'bad-path' });
  assert.deepEqual(await resolveHtmlFile('/x/run.exe:a.html', o), { reason: 'bad-path' });
});

test('a failure to open is reported', async (t) => {
  const { dir, open } = setup(t, 'no app for it');
  writeFileSync(join(dir, 'a.html'), 'x');
  assert.deepEqual(await open('~/a.html'), { ok: false, reason: 'failed', error: 'no app for it' });
});

test('a copy from another machine stays in its own folder, and old copies go', async (t) => {
  const { files, opened, copiesDir } = setup(t);
  const copy = (name: string, content: string, encoding = 'utf8') => files.handle({ op: 'copy', name, content, encoding });
  assert.deepEqual(await copy('../../etc/ré port.html', '<p>é'), { ok: true });
  assert.ok(opened[0]!.startsWith(join(copiesDir, 'f-')));
  assert.equal(basename(opened[0]!), 'ré port.html');
  assert.equal(readFileSync(opened[0]!, 'utf8'), '<p>é');
  const old = new Date(Date.now() - 8 * 24 * 3600_000);
  utimesSync(join(opened[0]!, '..'), old, old);
  assert.deepEqual(await copy('a.html', Buffer.from([0xff, 0xfe, 0x3c, 0]).toString('base64'), 'base64'), { ok: true });
  assert.deepEqual([...readFileSync(opened[1]!)], [0xff, 0xfe, 0x3c, 0]);
  assert.equal(readdirSync(copiesDir).length, 1);
  assert.deepEqual(await copy('run.command', 'x'), { ok: false, reason: 'not-html' });
  assert.equal(opened.length, 2);
});

test('copy names', () => {
  assert.equal(copyName('C:\\x\\a:b.html'), 'a_b.html');
  assert.equal(copyName('..html'), null);
  assert.equal(copyName('.html'), null);
  assert.equal(copyName('a.html/'), null);
  assert.equal(copyName(`${'x'.repeat(300)}.htm`)!.length, 64);
});

test('malformed requests are refused', () => {
  assert.equal(parseHtmlFileRequest(null), null);
  assert.equal(parseHtmlFileRequest({ op: 'run', path: '/a.html' }), null);
  assert.equal(parseHtmlFileRequest({ op: 'open', path: '/a.html' }), null);
  assert.equal(parseHtmlFileRequest({ op: 'open', machineId: 'm', path: 7 }), null);
  assert.equal(parseHtmlFileRequest({ op: 'copy', name: 'a.html', content: 'x', encoding: 'hex' }), null);
  assert.equal(parseHtmlFileRequest({ op: 'copy', name: 'a.html', content: 'x'.repeat(HTML_COPY_MAX_CHARS + 1), encoding: 'utf8' }), null);
});
