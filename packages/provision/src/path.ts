// PATH handling for non-interactive environments. launchd, systemd and container entrypoints don't
// source the login shell, so binaries installed per-user (~/.local/bin, Homebrew, npm globals,
// bizzi's tool dir) are often missing from PATH. Everything here augments, never replaces, except
// that project-local entries (a package's `node_modules/.bin`, relative dirs) are dropped: they are
// not installs, and they depend on where bizzi happened to be started (see isProjectBinDir).

import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { agentSearchDirs } from '@bizzi/protocol';
import { execCapture } from './exec.ts';
import type { Platform } from './types.ts';

export interface PathContext {
  env?: NodeJS.ProcessEnv;
  /** Defaults to env.HOME, then os.homedir(). */
  home?: string;
  /** Defaults to env.BIZZI_TOOLS_DIR, then `<home>/.bizzi/tools`. */
  toolsDir?: string;
  /** npm global prefix; its `bin` is added. `null` skips it. */
  npmPrefix?: string | null;
  platform?: Platform;
  /** Prepended before everything else (e.g. a freshly installed tool). */
  prepend?: string[];
}

export function homeDir(ctx: { env?: NodeJS.ProcessEnv; home?: string } = {}): string {
  return ctx.home ?? ctx.env?.HOME ?? process.env.HOME ?? homedir();
}

export function toolsDir(ctx: { env?: NodeJS.ProcessEnv; home?: string; toolsDir?: string } = {}): string {
  return ctx.toolsDir ?? ctx.env?.BIZZI_TOOLS_DIR ?? join(homeDir(ctx), '.bizzi', 'tools');
}

/** `<toolsDir>/<name>/bin` for every managed tool that has one. */
export function toolBinDirs(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((e) => !e.startsWith('.'))
    .sort()
    .map((e) => join(dir, e, 'bin'))
    .filter(isDir);
}

/** The extra directories, in order, without the inherited PATH. */
export function extraPathDirs(ctx: PathContext = {}): string[] {
  const env = ctx.env ?? process.env;
  const home = homeDir({ env, ...(ctx.home ? { home: ctx.home } : {}) });
  const os = ctx.platform?.os ?? process.platform;
  const dirs = [join(home, '.local', 'bin')];
  if (os === 'darwin') dirs.push('/opt/homebrew/bin', '/opt/homebrew/sbin');
  if (os === 'linux') dirs.push('/home/linuxbrew/.linuxbrew/bin');
  dirs.push('/usr/local/bin');
  const prefix = ctx.npmPrefix === undefined ? npmPrefixFromEnv(env) : ctx.npmPrefix;
  if (prefix) dirs.push(join(prefix, 'bin'));
  dirs.push(...toolBinDirs(toolsDir({ env, home, ...(ctx.toolsDir ? { toolsDir: ctx.toolsDir } : {}) })));
  return dirs;
}

/** prepend + inherited PATH (minus project-local entries) + extras (deduplicated; inherited order wins). */
export function augmentedPath(ctx: PathContext = {}): string {
  const env = ctx.env ?? process.env;
  const inherited = agentSearchDirs((env.PATH ?? '').split(delimiter).filter(Boolean));
  const base = inherited.length ? inherited : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return dedupe([...(ctx.prepend ?? []), ...base, ...extraPathDirs(ctx)]).join(delimiter);
}

/** A copy of env with PATH augmented. */
export function augmentedEnv(ctx: PathContext = {}): NodeJS.ProcessEnv {
  const env = ctx.env ?? process.env;
  return { ...env, PATH: augmentedPath(ctx) };
}

export function npmPrefixFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  return env.NPM_CONFIG_PREFIX || env.npm_config_prefix || undefined;
}

let npmPrefixCache: Promise<string | undefined> | undefined;

/**
 * npm's global prefix: from the environment, else `npm prefix -g` (found via the augmented PATH,
 * 5 s timeout, cached for the process). Undefined when npm isn't available.
 */
export function resolveNpmPrefix(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const fromEnv = npmPrefixFromEnv(env);
  if (fromEnv) return Promise.resolve(fromEnv);
  npmPrefixCache ??= (async () => {
    const pathEnv = augmentedEnv({ env, npmPrefix: null });
    const npm = findExecutable('npm', (pathEnv.PATH ?? '').split(delimiter));
    if (!npm) return undefined;
    const r = await execCapture(npm, ['prefix', '-g'], { env: pathEnv, timeoutMs: 5000 });
    const out = r.stdout.trim();
    return r.code === 0 && out ? out : undefined;
  })();
  return npmPrefixCache;
}

export function resetNpmPrefixCache(): void {
  npmPrefixCache = undefined;
}

export function isExecutable(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function findExecutable(name: string, dirs: string[]): string | undefined {
  for (const d of dirs) {
    const candidate = join(d, name);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** First match for any of `names` (in order) across `dirs`. */
export function findBinary(names: string[], dirs: string[]): string | undefined {
  return findBinaries(names, dirs)[0];
}

/** Every match, in PATH order per name (deduplicated by path). */
export function findBinaries(names: string[], dirs: string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    for (const d of dirs) {
      const candidate = join(d, n);
      if (!out.includes(candidate) && isExecutable(candidate)) out.push(candidate);
    }
  }
  return out;
}

// ---- the login shell's PATH

/**
 * How bizzi was started decides the PATH it inherits: from a terminal it gets the shell's PATH, from
 * the Dock, Finder, login items or launchd only `/usr/bin:/bin:/usr/sbin:/sbin`, because no shell
 * ran. Asking the user's login shell for its PATH at startup gives every agent session and terminal
 * the same PATH either way.
 */
export interface LoginShellPathOptions {
  env?: NodeJS.ProcessEnv;
  /** Default: env.SHELL, then the account's shell (os.userInfo). */
  shell?: string;
  /** Default 5000. A shell that hangs (a prompt in its startup files) is given up on. */
  timeoutMs?: number;
  exec?: typeof execCapture;
}

export interface LoginShellPath {
  shell?: string;
  /** The shell's PATH entries, in order. Undefined when the shell couldn't be asked. */
  dirs?: string[];
  /** Why `dirs` is missing. */
  error?: string;
  durationMs: number;
}

const PATH_MARKER = '__BIZZI_LOGIN_PATH__';

/**
 * Runs `$SHELL -ilc` (interactive, so zsh's .zshrc counts too, where most PATH edits live) and reads
 * PATH from it. Never rejects. stdin is /dev/null and the shell gets no terminal, so startup files
 * that wait for input end or time out instead of hanging bizzi.
 */
export async function loginShellPath(opts: LoginShellPathOptions = {}): Promise<LoginShellPath> {
  const env = opts.env ?? process.env;
  const shell = opts.shell ?? (env.SHELL || accountShell());
  if (!shell) return { error: 'no login shell ($SHELL is unset)', durationMs: 0 };
  // Markers around the value: startup files may print banners or warnings of their own.
  const script = `echo ${PATH_MARKER}; printenv PATH; echo ${PATH_MARKER}`;
  const r = await (opts.exec ?? execCapture)(shell, ['-ilc', script], { env, timeoutMs: opts.timeoutMs ?? 5000 });
  const base = { shell, durationMs: r.durationMs };
  if (r.error) return { ...base, error: r.error };
  if (r.timedOut) return { ...base, error: `timed out after ${opts.timeoutMs ?? 5000} ms` };
  const parts = r.stdout.split(PATH_MARKER);
  const value = parts.length >= 3 ? parts[parts.length - 2]!.trim() : '';
  if (!value) return { ...base, error: `no PATH in its output (exit ${r.code ?? r.signal})` };
  return { ...base, dirs: value.split(delimiter).filter(Boolean) };
}

function accountShell(): string | undefined {
  try {
    return userInfo().shell ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The PATH a node runs its agents with: the login shell's entries first (its order, so Homebrew
 * stays ahead of /usr/bin as in a terminal), then inherited ones it lacks (a container's own PATH, a
 * dir added just for this launch), then bizzi's well-known extras (deduplicated).
 */
export function mergeLoginPath(login: readonly string[], inherited: readonly string[], extras: readonly string[]): string[] {
  return dedupe([...login, ...inherited, ...extras].filter(Boolean));
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}
