import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DESKTOP_BUILD_FILE, readBundleStamp, writeDesktopBuild } from '../src/core/build-info.ts';

test('the app passes its bundle stamp and shell version to its core', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bizzi-build-info-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const resources = join(dir, 'resources');
  mkdirSync(join(resources, 'core'), { recursive: true });
  assert.deepEqual(readBundleStamp(resources), {}, 'no stamp: older bundles');
  assert.deepEqual(readBundleStamp(null), {}, 'dev runs');
  writeFileSync(join(resources, 'core', 'build.json'), JSON.stringify({ version: '0.2.1', commit: 'abcdef1', source: 'ci', uiId: '0123456789abcdef', other: 1 }));
  const stamp = readBundleStamp(resources);
  assert.deepEqual(stamp, { version: '0.2.1', commit: 'abcdef1', source: 'ci', uiId: '0123456789abcdef' });
  writeDesktopBuild(dir, { ...stamp, shellVersion: '0.2.1' });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, DESKTOP_BUILD_FILE), 'utf8')), { ...stamp, shellVersion: '0.2.1' });
});
