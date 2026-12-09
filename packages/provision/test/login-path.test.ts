import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loginShellPath, mergeLoginPath } from '../src/index.ts';
import { tempDir, writeScript } from './helpers.ts';

const unix = { skip: process.platform === 'win32' };

// A stand-in for zsh/bash: prints a banner like noisy startup files do, then runs the -c script with
// the PATH its "startup files" set.
function fakeShell(dir: string, body: string): string {
  return writeScript(join(dir, 'fake-shell'), body);
}

test("loginShellPath runs the shell as an interactive login shell and reads its PATH", unix, async () => {
  const dir = tempDir();
  const shell = fakeShell(dir, `echo "welcome back"\n[ "$1" = "-ilc" ] || exit 9\nPATH=/opt/homebrew/bin:/Users/me/.cargo/bin:/usr/bin:/bin; export PATH\neval "$2"\necho bye`);
  const r = await loginShellPath({ env: { PATH: '/usr/bin:/bin', SHELL: shell } });
  assert.equal(r.error, undefined);
  assert.equal(r.shell, shell);
  assert.deepEqual(r.dirs, ['/opt/homebrew/bin', '/Users/me/.cargo/bin', '/usr/bin', '/bin']);
});

test('loginShellPath reports a shell that fails, hangs or is missing instead of throwing', unix, async () => {
  const dir = tempDir();
  const failing = await loginShellPath({ shell: fakeShell(dir, 'exit 3'), env: { PATH: '/usr/bin:/bin' } });
  assert.equal(failing.dirs, undefined);
  assert.match(failing.error ?? '', /no PATH.*exit 3/);

  const hanging = await loginShellPath({ shell: writeScript(join(dir, 'hang'), 'exec sleep 30'), env: { PATH: '/usr/bin:/bin' }, timeoutMs: 200 });
  assert.equal(hanging.dirs, undefined);
  assert.match(hanging.error ?? '', /timed out/);

  const missing = await loginShellPath({ shell: join(dir, 'nope'), env: {} });
  assert.equal(missing.dirs, undefined);
  assert.ok(missing.error);
});

test("mergeLoginPath puts the shell's order first, then inherited and well-known dirs it lacks", () => {
  assert.deepEqual(
    mergeLoginPath(['/opt/homebrew/bin', '/usr/bin', '/bin'], ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/app/bin'], ['/Users/me/.local/bin', '/opt/homebrew/bin']),
    ['/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/app/bin', '/Users/me/.local/bin'],
  );
});
