// `bizzi serve` cleans up the environment it was started with before spawning agents: npm's script
// environment out, the login shell's PATH in.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Logger } from '@bizzi/protocol';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptLoginShellPath, dropNpmScriptEnv } from '../src/serve.ts';

function recorder(): Logger & { lines: { msg: string; fields?: Record<string, unknown> }[] } {
  const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
  const logger: Logger & { lines: typeof lines } = {
    lines,
    log: (_level, msg, fields) => void lines.push({ msg, ...(fields ? { fields } : {}) }),
    child: () => logger,
  };
  return logger;
}

test('dropNpmScriptEnv cleans the environment in place and logs what it dropped', { skip: process.platform === 'win32' }, () => {
  const env: NodeJS.ProcessEnv = {
    HOME: '/Users/me',
    BIZZI_LOG_LEVEL: 'debug',
    PATH: '/Users/me/repo/bizzi/node_modules/.bin:/Users/me/repo/node_modules/.bin:/opt/homebrew/bin:/usr/bin:/bin',
    INIT_CWD: '/Users/me/repo/bizzi',
    npm_config_local_prefix: '/Users/me/repo/bizzi',
    npm_package_name: 'bizzi',
    npm_lifecycle_event: 'dev',
  };
  const log = recorder();
  dropNpmScriptEnv(log, env);
  assert.deepEqual(env, { HOME: '/Users/me', BIZZI_LOG_LEVEL: 'debug', PATH: '/opt/homebrew/bin:/usr/bin:/bin' });
  assert.deepEqual(log.lines, [{ msg: 'dropped the npm script environment', fields: { vars: 4, pathEntries: 2 } }]);

  // Nothing to drop: untouched, and quiet.
  dropNpmScriptEnv(log, env);
  assert.equal(log.lines.length, 1);
});

// A GUI launch (Dock, Finder, login item) inherits only the system PATH; the login shell's comes first.
test("adoptLoginShellPath gives agents the login shell's PATH however bizzi was started", { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bizzi-login-path-'));
  const shell = join(dir, 'zsh');
  writeFileSync(shell, '#!/bin/sh\nPATH=/opt/homebrew/bin:/Users/me/.cargo/bin:/usr/bin:/bin; export PATH\neval "$2"\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { HOME: dir, SHELL: shell, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  const log = recorder();
  await adoptLoginShellPath(log, env, { platform: 'darwin', container: false });
  const dirs = env.PATH!.split(':');
  assert.deepEqual(dirs.slice(0, 6), ['/opt/homebrew/bin', '/Users/me/.cargo/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  assert.ok(dirs.includes(join(dir, '.local', 'bin')));
  assert.equal(log.lines[0]?.msg, "using the login shell's PATH");

  // A shell that can't be asked: the inherited PATH stays first, well-known dirs are added after it.
  const env2: NodeJS.ProcessEnv = { HOME: dir, SHELL: join(dir, 'missing'), PATH: '/usr/bin:/bin' };
  await adoptLoginShellPath(log, env2, { platform: 'darwin', container: false });
  assert.deepEqual(env2.PATH!.split(':').slice(0, 3), ['/usr/bin', '/bin', join(dir, '.local', 'bin')]);
  assert.match(log.lines[1]?.msg ?? '', /couldn't read the login shell's PATH/);

  // Containers keep the image's PATH; BIZZI_LOGIN_SHELL_PATH=0 opts out.
  const env3: NodeJS.ProcessEnv = { SHELL: shell, PATH: '/usr/local/bin:/usr/bin' };
  await adoptLoginShellPath(log, env3, { platform: 'linux', container: true });
  await adoptLoginShellPath(log, { ...env3, BIZZI_LOGIN_SHELL_PATH: '0' }, { platform: 'darwin', container: false });
  assert.equal(env3.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(log.lines.length, 2);
});
