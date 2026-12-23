// What people working in a workspace are likely to say: its files, packages, scripts and branch, plus the
// usual tools. The recognizer is biased towards them, and the fix-up (fixup.ts) writes them as they're typed.

import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** Tools and words that come up in any coding workspace. */
export const COMMON_TERMS: readonly string[] = [
  'bizzi', 'PR', 'dev', 'npm', 'npm run', 'pnpm', 'worktree', 'rebase', 'squash', 'fixup', 'Claude', 'Claude Agent SDK', 'Codex', 'OpenCode',
  'agy', 'SDK', 'TypeScript', 'JavaScript', 'React', 'useEffect', 'useState', 'WebSocket', 'package.json', 'tsconfig.json', 'CHANGELOG',
  'README', 'AGENTS.md', 'Capacitor', 'WebView', 'Android', 'iOS', 'Xcode', 'Electron', 'headless', 'smoke test', 'SQLite', 'Opus', 'Sonnet',
  'Haiku', 'CDP', 'gh', 'gh pr merge', 'gh pr checks', 'Docker', 'docker compose', 'grep', 'Whisper', 'MCP', 'JSON', 'YAML', 'API', 'CLI', 'UI',
  'CPU', 'GPU', 'localhost', 'Vite', 'Tailwind', 'esbuild', 'eslint', 'tsc', 'Node', 'Kubernetes', 'Postgres', 'Redis', 'Caddy', 'SSH',
  'Tailscale', 'macOS', 'Linux', 'OAuth', 'JWT', 'stdout', 'stderr', 'stdin', 'origin/main', 'origin/dev', 'node:test', 'regex', 'refactor', 'backend', 'frontend',
];

/** Also ordinary English ("react to this", "read me the log"): listened for, but never rewritten. */
export const AMBIGUOUS_TERMS: ReadonlySet<string> = new Set(['React', 'Node', 'README', 'Opus', 'Caddy']);

/** Enough to cover what's being worked on; many more and the recognizer starts hearing them everywhere. */
const MAX_WORKSPACE_TERMS = 90;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage']);

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 5000, maxBuffer: 4 << 20, windowsHide: true }, (err, stdout) => resolve(err ? '' : stdout));
  });
}

async function packageJson(dir: string): Promise<{ name?: unknown; scripts?: unknown }> {
  try {
    return JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { name?: unknown; scripts?: unknown };
  } catch {
    return {};
  }
}

/** Can be said, and is worth writing exactly: no hashes, versions or very long names. */
export function speakable(term: string): boolean {
  return term.length >= 3 && term.length <= 40 && /^[A-Za-z][\w./:@ -]*$/.test(term) && !/\d{4,}/.test(term) && !/[0-9a-f]{12,}/.test(term);
}

/** The workspace's own terms, most telling first. Never throws: a folder that can't be read has none. */
export async function workspaceTerms(path: string): Promise<string[]> {
  const [branch, recent, entries, pkg] = await Promise.all([
    git(path, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(path, ['log', '-30', '--name-only', '--pretty=format:']),
    readdir(path, { withFileTypes: true }).catch(() => []),
    packageJson(path),
  ]);
  const visible = entries.filter((e) => !e.name.startsWith('.') && !SKIP_DIRS.has(e.name));
  const dirs = visible.filter((e) => e.isDirectory()).map((e) => e.name);
  // packages/ui, apps/desktop, …: one level into the usual monorepo folders.
  const nested = await Promise.all(
    dirs
      .filter((d) => /^(packages|apps|crates|services|libs|modules|cmd)$/.test(d))
      .map(async (d) => (await readdir(join(path, d), { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => `${d}/${e.name}`)),
  );
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
  const files = [...new Set(recent.split('\n').filter(Boolean).map((f) => basename(f)))];
  const out: string[] = [
    basename(path),
    ...(branch.trim() && branch.trim() !== 'HEAD' ? [branch.trim()] : []),
    ...(typeof pkg.name === 'string' ? [pkg.name] : []),
    ...nested.flat().slice(0, 30),
    ...scripts.filter((s) => /[:-]/.test(s)).slice(0, 15),
    ...files.slice(0, 40),
    ...visible.filter((e) => e.isFile()).map((e) => e.name),
  ];
  return [...new Set(out)].filter(speakable).slice(0, MAX_WORKSPACE_TERMS);
}
