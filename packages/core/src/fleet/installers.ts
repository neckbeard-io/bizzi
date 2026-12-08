// How each install kind stages a new core, switches onto it and goes back (docs/fleet-updates.md §6).
// The update client (@bizzi/hub update-client.ts) drives these; they only touch files.
//
//   container  the image's supervisor (overlay/): stageCore, candidate.json, exit 75. The supervisor starts
//              the candidate and falls back when /healthz doesn't answer within 60 s.
//   desktop    the same contract on `<dataDir>/core` (the app's core copies), with the desktop app as the
//              supervisor (apps/desktop/src/core/switch.ts). The app advertises it in desktop-build.json
//              (`coreSwitch: 1`); an older app can't take fleet updates.
//   host       install.sh --node: `~/.local/share/bizzi-node/current` is what `bizzi-node` runs. Switching
//              points `current` at `core/<id>` (and `previous` at what it was), marks a trial, and exits 75:
//              systemd restarts the service. The wrapper goes back to `previous` when a trial core fails to
//              start twice; a core that starts but isn't healthy goes back itself.
//
// Going back from a core that started but isn't healthy (no hub link within 60 s) works the same for the
// supervised kinds: the core removes its own `.complete` and exits 75, so the supervisor finds `current`
// unusable and falls back to `previous` (or the image's / the app's bundled core).

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import type { MachineInstall } from '@bizzi/protocol';
import { DESKTOP_BUILD_FILE, readCoreId, readDesktopBuild } from '../build.ts';
import { COMPLETE_FILE, CORE_SWITCH_EXIT_CODE, ENV_CORE_ID, coreDir, isCoreId, isStagedCore, readCoreState, type CoreFailure } from '../overlay/contract.ts';
import { requestCoreSwitch, stageCore, supervisedCoreRoot } from '../overlay/switch.ts';

export interface CoreInstaller {
  readonly kind: MachineInstall;
  /** Where cores are staged (`<root>/<id>/`). */
  readonly root: string;
  /** Why this install can't take fleet updates (the update client answers `unsupported`), or undefined. */
  unsupported(): string | undefined;
  /** The id of the core this process runs, when it is one of ours. */
  runningCoreId(): string | undefined;
  isStaged(id: string): boolean;
  /** Stage core `id`: `fill` writes `core/` and `node/` into a temp dir that is renamed into place. */
  stage(id: string, fill: (dir: string) => Promise<void>): Promise<string>;
  /** Why the core can't be restarted onto a new one now (desktop: the app isn't running), or undefined. */
  restartBlocked(): string | undefined;
  /** After draining: make `id` the core that starts next. Returns the exit code to leave with. */
  switchTo(id: string, reason?: string): number;
  /** The new core `id` isn't healthy: arrange to go back. Returns the exit code to leave with. */
  rollback(id: string): number;
  /** The new core `id` is healthy. */
  confirm(id: string): void;
  /** What went wrong with core `id`, once a fallback brought the previous core back. */
  failure(id: string): { reason?: string; output?: string } | undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Make a supervised core unusable, so the supervisor falls back from it on the next start. */
function unstage(root: string, id: string): void {
  if (isCoreId(id)) rmSync(join(coreDir(root, id), COMPLETE_FILE), { force: true });
}

function lastFailure(root: string, id: string): CoreFailure | undefined {
  const f = readCoreState(root).lastFailure;
  return f && f.core === id ? f : undefined;
}

/** Container installs under the image's supervisor. */
export class ContainerInstaller implements CoreInstaller {
  readonly kind = 'container' as const;
  readonly root: string;
  readonly #env: NodeJS.ProcessEnv;
  constructor(root: string, env: NodeJS.ProcessEnv = process.env) {
    this.root = root;
    this.#env = env;
  }
  unsupported(): string | undefined {
    return undefined;
  }
  runningCoreId(): string | undefined {
    const id = this.#env[ENV_CORE_ID];
    return isCoreId(id) ? id : undefined;
  }
  isStaged(id: string): boolean {
    return isStagedCore(this.root, id);
  }
  stage(id: string, fill: (dir: string) => Promise<void>): Promise<string> {
    return stageCore(this.root, id, fill);
  }
  restartBlocked(): string | undefined {
    return undefined;
  }
  switchTo(id: string, reason?: string): number {
    return requestCoreSwitch(this.root, id, reason);
  }
  rollback(id: string): number {
    unstage(this.root, id);
    return CORE_SWITCH_EXIT_CODE;
  }
  confirm(): void {}
  failure(id: string): { reason?: string; output?: string } | undefined {
    const f = lastFailure(this.root, id);
    return f ? { reason: f.reason, output: f.output } : undefined;
  }
}

/** The desktop app's core, switched by the app (apps/desktop/src/core/switch.ts). */
export class DesktopInstaller implements CoreInstaller {
  readonly kind = 'desktop' as const;
  readonly root: string;
  readonly #dataDir: string;
  readonly #coreRoot: string | undefined;
  constructor(dataDir: string, coreRoot?: string) {
    this.#dataDir = dataDir;
    this.root = join(dataDir, 'core');
    this.#coreRoot = coreRoot;
  }
  #app() {
    return readDesktopBuild(join(this.#dataDir, DESKTOP_BUILD_FILE));
  }
  unsupported(): string | undefined {
    if (this.#app()?.coreSwitch !== 1) return "this bizzi app can't switch its core yet; update the app once";
    return undefined;
  }
  runningCoreId(): string | undefined {
    return this.#coreRoot ? readCoreId(this.#coreRoot) : undefined;
  }
  isStaged(id: string): boolean {
    return isStagedCore(this.root, id);
  }
  stage(id: string, fill: (dir: string) => Promise<void>): Promise<string> {
    return stageCore(this.root, id, fill);
  }
  restartBlocked(): string | undefined {
    const pid = this.#app()?.appPid;
    if (pid && pidAlive(pid)) return undefined;
    return "the bizzi app isn't running; it moves onto the update when it next opens";
  }
  switchTo(id: string, reason?: string): number {
    return requestCoreSwitch(this.root, id, reason);
  }
  rollback(id: string): number {
    unstage(this.root, id);
    return CORE_SWITCH_EXIT_CODE;
  }
  confirm(): void {}
  failure(id: string): { reason?: string; output?: string } | undefined {
    const f = lastFailure(this.root, id);
    return f ? { reason: f.reason, output: f.output } : undefined;
  }
}

/** The first line every `bizzi-node` wrapper written by install.sh carries after the shebang. */
export const HOST_WRAPPER_MARKER = '# bizzi host install (install.sh --node): serve, pair, status, version.';

/**
 * `~/.local/bin/bizzi-node`, exactly as install.sh writes it (write_node_wrapper; a test keeps the two
 * equal). The update refreshes an older copy so its trial fallback is in place.
 */
export const HOST_WRAPPER = `#!/bin/sh
${HOST_WRAPPER_MARKER}
r="\${HOME}/.local/share/bizzi-node"
# A fleet update pointed \`current\` at a new core (\`trial\`): after two starts that didn't confirm it, go back.
if [ "$1" = serve ] && [ -f "$r/trial" ]; then
  n=$(cat "$r/trial" 2>/dev/null)
  case "$n" in ''|*[!0-9]*) n=0 ;; esac
  if [ "$n" -ge 2 ] && [ -L "$r/previous" ]; then
    ln -sfn "$(readlink "$r/previous")" "$r/current"
    rm -f "$r/trial"
    echo "bizzi-node: the updated core did not start; went back to $(readlink "$r/current")" >&2
  else
    echo $((n + 1)) > "$r/trial"
  fi
fi
d="$r/current"
cli="$d/core/apps/cli/src"
if [ -f "$cli/workspaces-hook.ts" ] && [ ! -e "$d/core/node_modules/@bizzi" ]; then
  exec "$d/node/bin/node" --import "file://$cli/workspaces-hook.ts" "$cli/main.ts" "$@"
fi
exec "$d/node/bin/node" "$cli/main.ts" "$@"
`;

export interface HostInstallerOptions {
  /** `~/.local/share/bizzi-node` (BIZZI_NODE_HOME overrides, for tests). */
  home?: string;
  /** `~/.local/bin/bizzi-node`. */
  wrapper?: string;
  /** The running core's tree. */
  coreRoot: string;
  env?: NodeJS.ProcessEnv;
  /** The journal tail of the service (default `journalctl --user -u bizzi-node`). */
  journal?: () => string | undefined;
}

/** install.sh --node: a systemd user service running `bizzi-node serve`. */
export class HostInstaller implements CoreInstaller {
  readonly kind = 'host' as const;
  readonly root: string;
  readonly home: string;
  readonly #o: HostInstallerOptions;
  readonly #env: NodeJS.ProcessEnv;
  constructor(o: HostInstallerOptions) {
    this.#o = o;
    this.#env = o.env ?? process.env;
    const home = this.#env.HOME || homedir();
    this.home = o.home ?? this.#env.BIZZI_NODE_HOME ?? join(home, '.local', 'share', 'bizzi-node');
    this.root = join(this.home, 'core');
  }
  get #wrapper(): string {
    return this.#o.wrapper ?? join(this.#env.HOME || homedir(), '.local', 'bin', 'bizzi-node');
  }
  unsupported(): string | undefined {
    const current = join(this.home, 'current');
    try {
      if (!lstatSync(current).isSymbolicLink()) return 'not a host install (install.sh --node)';
    } catch {
      return 'not a host install (install.sh --node)';
    }
    try {
      const rel = relative(realpathSync(this.home), realpathSync(this.#o.coreRoot));
      if (rel.startsWith('..') || isAbsolute(rel)) return "this core doesn't run from the host install";
    } catch {
      return "this core doesn't run from the host install";
    }
    if (!this.#env.INVOCATION_ID) return 'not running under its systemd service (bizzi-node.service)';
    return undefined;
  }
  runningCoreId(): string | undefined {
    return readCoreId(this.#o.coreRoot);
  }
  isStaged(id: string): boolean {
    return isStagedCore(this.root, id);
  }
  stage(id: string, fill: (dir: string) => Promise<void>): Promise<string> {
    return stageCore(this.root, id, fill);
  }
  restartBlocked(): string | undefined {
    return undefined;
  }
  switchTo(id: string): number {
    if (!this.isStaged(id)) throw new Error(`core ${id} is not staged in ${this.root}`);
    const current = join(this.home, 'current');
    const was = readlinkSync(current);
    setLink(join(this.home, 'previous'), isAbsolute(was) ? was : join(this.home, was));
    writeFileSync(join(this.home, 'trial'), '0\n');
    setLink(current, coreDir(this.root, id));
    this.refreshWrapper();
    return CORE_SWITCH_EXIT_CODE;
  }
  rollback(_id?: string): number {
    const previous = join(this.home, 'previous');
    if (existsSync(previous)) setLink(join(this.home, 'current'), readlinkSync(previous));
    rmSync(join(this.home, 'trial'), { force: true });
    return CORE_SWITCH_EXIT_CODE;
  }
  confirm(_id?: string): void {
    rmSync(join(this.home, 'trial'), { force: true });
    // Keep the cores `current` and `previous` point at; staged ones are content-addressed and cheap to redo.
    const keep = new Set<string>();
    for (const l of ['current', 'previous']) {
      try {
        const t = readlinkSync(join(this.home, l));
        if (dirname(t) === this.root) keep.add(basename(t));
      } catch {
        // missing
      }
    }
    if (!existsSync(this.root)) return;
    for (const name of readdirSync(this.root)) {
      const id = name.split('.tmp-')[0]!;
      if (!isCoreId(id) || (id === name && keep.has(id))) continue;
      rmSync(join(this.root, name), { recursive: true, force: true });
    }
  }
  failure(): { reason?: string; output?: string } | undefined {
    const output = (this.#o.journal ?? journalTail)();
    return { reason: "the updated core didn't start; bizzi-node went back to the previous one", ...(output ? { output } : {}) };
  }
  /** Rewrite an install.sh wrapper that predates the trial fallback. Leaves anything else alone. */
  refreshWrapper(): boolean {
    const file = this.#wrapper;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return false;
    }
    if (!text.includes(HOST_WRAPPER_MARKER) || text === HOST_WRAPPER) return false;
    const tmp = `${file}.new-${process.pid}`;
    writeFileSync(tmp, HOST_WRAPPER, { mode: 0o755 });
    renameSync(tmp, file);
    return true;
  }
}

function setLink(link: string, target: string): void {
  const tmp = `${link}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, link);
}

function journalTail(): string | undefined {
  try {
    return execFileSync('journalctl', ['--user', '-u', 'bizzi-node', '-n', '60', '--no-pager', '-o', 'cat'], { encoding: 'utf8', timeout: 5000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface InstallerContext {
  install: MachineInstall;
  dataDir: string;
  /** The running core's tree (apps/cli CORE_ROOT). */
  coreRoot: string;
  env?: NodeJS.ProcessEnv;
}

/** The installer for this process, or a reason fleet updates can't be applied here. */
export function installerFor(c: InstallerContext): CoreInstaller | { unsupported: string } {
  const env = c.env ?? process.env;
  if (c.install === 'container') {
    const root = supervisedCoreRoot(env);
    return root ? new ContainerInstaller(root, env) : { unsupported: 'this container runs its core without the supervisor (BIZZI_SUPERVISOR=0)' };
  }
  if (c.install === 'desktop') return new DesktopInstaller(c.dataDir, c.coreRoot);
  return new HostInstaller({ coreRoot: c.coreRoot, env });
}
