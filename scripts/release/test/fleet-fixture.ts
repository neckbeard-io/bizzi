// A tiny repo shaped like bizzi's (for bundle.ts and fleet-publish.ts tests), plus a fake nodejs.org
// mirror and a fake dependency installer, so the tests run offline in well under a second.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { nodeDistFile, PLATFORM_KEYS, type PlatformKey } from '@bizzi/protocol';
import type { BundleOptions } from '../bundle.ts';

export const NODE_VERSION = '26.0.0';

function write(root: string, rel: string, content: string | Buffer, mode?: number): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content, mode ? { mode } : {});
}

export interface Fixture {
  root: string;
  repo: string;
  nodeMirror: string;
  /** Options every test passes to buildBundle (offline). */
  opts: (extra?: Partial<BundleOptions>) => BundleOptions;
}

export function makeFixture(o: { git?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'bizzi-fleet-test-'));
  const repo = join(root, 'repo');
  write(repo, 'package.json', JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*', 'apps/*'] }, null, 2));
  write(repo, 'package-lock.json', JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} }, null, 2));
  write(repo, 'tsconfig.base.json', '{}\n');
  write(repo, 'LICENSE', 'license\n');
  write(repo, 'CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n## v0.2.0 — 2026-12-01\n\n### Added\n- Thing.\n');
  write(repo, 'packages/core/package.json', JSON.stringify({ name: '@bizzi/core', type: 'module' }));
  write(repo, 'packages/core/src/index.ts', 'export const x = 1;\n');
  write(repo, 'packages/core/src/run.sh', '#!/bin/sh\necho hi\n', 0o755);
  write(repo, `packages/core/src/${'deep/'.repeat(30)}long-file-name.ts`, 'export {};\n');
  write(repo, 'packages/core/test/core.test.ts', 'left out\n');
  write(repo, 'packages/ui/package.json', JSON.stringify({ name: '@bizzi/ui' }));
  write(repo, 'packages/ui/src/app.tsx', 'left out\n');
  write(repo, 'packages/ui/dist/index.html', '<!doctype html><title>bizzi</title>\n');
  write(repo, 'packages/ui/dist/assets/app.js', 'console.log(1)\n');
  write(repo, 'apps/cli/package.json', JSON.stringify({ name: '@bizzi/cli', version: '0.0.0' }));
  write(repo, 'apps/cli/src/main.ts', 'export {};\n');
  write(repo, 'apps/desktop/package.json', JSON.stringify({ name: '@bizzi/desktop' }));
  write(repo, 'apps/desktop/src/shared/ipc.ts', 'export const SHELL_API = 3;\n');
  write(repo, 'deploy/Dockerfile.node', 'FROM node\nENV BIZZI_IMAGE_LEVEL=2\n');
  write(repo, 'apps/mobile/src/bridge/bridge.ts', 'export const NATIVE_API = 4;\n');
  if (o.git) {
    write(repo, '.gitignore', 'dist/\nnode_modules/\n');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'dev');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  }

  // A mirror of nodejs.org/dist/v26.0.0/ with fake archives.
  const nodeMirror = join(root, 'node-mirror');
  mkdirSync(nodeMirror);
  const sums: string[] = [];
  for (const p of PLATFORM_KEYS) {
    const file = nodeDistFile(NODE_VERSION, p);
    const data = Buffer.from(`fake node for ${p}\n`);
    writeFileSync(join(nodeMirror, file), data);
    sums.push(`${createHash('sha256').update(data).digest('hex')}  ${file}`);
  }
  writeFileSync(join(nodeMirror, 'SHASUMS256.txt'), sums.join('\n') + '\n');

  const opts = (extra: Partial<BundleOptions> = {}): BundleOptions => ({
    repo,
    version: '0.2.1-fast.abc1234',
    commit: 'abc1234def5678abc1234def5678abc1234def56',
    outDir: join(root, 'out'),
    cacheDir: join(root, 'cache'),
    nodeVersion: NODE_VERSION,
    installDeps: fakeInstall,
    toolchain: 'host',
    log: () => {},
    ...extra,
  });
  process.env['BIZZI_NODE_DIST_DIR'] = nodeMirror;
  return { root, repo, nodeMirror, opts };
}

/** What `npm ci` would leave: a shared dep, a platform native, links and shims that get pruned. */
export function fakeInstall(dir: string, platform: PlatformKey): void {
  write(dir, 'node_modules/.package-lock.json', '{}\n');
  write(dir, 'node_modules/shared/index.js', 'module.exports = 1;\n');
  write(dir, `node_modules/@lydell/node-pty-${platform}/prebuilds/pty.node`, `native ${platform}\n`, 0o755);
  write(dir, 'node_modules/.bin/tool', '#!/bin/sh\n', 0o755);
  write(dir, `node_modules/@anthropic-ai/claude-agent-sdk-${platform}/claude`, 'big\n');
  write(dir, 'packages/core/node_modules/nested/index.js', 'module.exports = 2;\n');
  mkdirSync(join(dir, 'node_modules/@bizzi'), { recursive: true });
  symlinkSync('../../packages/core', join(dir, 'node_modules/@bizzi/core'));
}
