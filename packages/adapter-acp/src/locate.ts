// Finding an ACP agent's binary and reading its version.

import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { agentSearchDirs } from '@bizzi/protocol';

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function run(command: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    try {
      execFile(command, args, { timeout: timeoutMs, encoding: 'utf8', env }, (err, stdout) => {
        resolvePromise(err ? undefined : stdout);
      });
    } catch {
      resolvePromise(undefined);
    }
  });
}

/**
 * Candidate locations, in order: explicit path, PATH (without project-local `node_modules/.bin`
 * entries, see agentSearchDirs), common install dirs. Returns the first executable match.
 */
export async function findBinary(
  name: string,
  opts: { path?: string; env?: NodeJS.ProcessEnv; extraDirs?: string[] } = {},
): Promise<string | undefined> {
  const env = opts.env ?? process.env;
  if (opts.path) {
    const p = isAbsolute(opts.path) ? opts.path : resolve(opts.path);
    return (await isExecutable(p)) ? p : undefined;
  }
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const home = homedir();
  const dirs = [
    ...agentSearchDirs((env.PATH ?? '').split(delimiter).filter(Boolean)),
    ...(opts.extraDirs ?? []),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const p = join(dir, exe);
    if (seen.has(p)) continue;
    seen.add(p);
    if (await isExecutable(p)) return p;
  }
  return undefined;
}

/** First `x.y.z` in `<binary> --version` (agy prints just "1.5.20"). */
export async function binaryVersion(path: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const out = await run(path, args, 10_000, env);
  if (!out) return undefined;
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(out);
  return m?.[1] ?? (out.trim() || undefined);
}
