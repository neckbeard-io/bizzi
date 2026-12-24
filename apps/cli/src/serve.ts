// `bizzi serve`: run the node role and the client-protocol server.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createJsonLogger, createNode, DesktopUiLayers, detectContainer, detectInstall, holdUpdaterEnv, installerFor, isLogLevel, platformPermissionsBackend, platformPowerBackend, requestImageUpdate, startServer, type BizziServer, type NodeExtension } from '@bizzi/core';
import { UpdateClient } from '@bizzi/hub';
import { BizziError, cleanNpmScriptEnv, type AgentAdapter, type Logger, type MachineBuild, type ServeReady } from '@bizzi/protocol';
import { createContainersExtension } from '@bizzi/containers';
import { extraPathDirs, loginShellPath, mergeLoginPath, type LoginShellPathOptions } from '@bizzi/provision';
import { createRoutingExtension, routerOptionsFromEnv, type RouterOptions } from '@bizzi/routing';
import { loadAdapters } from './adapters.ts';
import { CORE_ROOT, nodeBuild } from './build.ts';
import { createKnowledgeRuntime } from './knowledge.ts';
import { HubControl } from './link.ts';
import { loadOrchestration } from './orchestration.ts';
import { loadServices } from './services.ts';
import { defaultDataDir, resolveDir, UsageError } from './util.ts';
import { loadTitleSuggester } from './titles.ts';

/** How long a stop may take after the second signal before the process exits anyway. */
const STOP_BACKSTOP_MS = 15_000;

export const SERVE_HELP = `Usage: bizzi serve [options]

  --host <host>        listen address (default 127.0.0.1)
  --port <port>        listen port, 0 for any free port (default 7777)
  --data-dir <dir>     data directory (default ~/.bizzi)
  --name <name>        machine display name (default: hostname)
  --token <token>      client token (default: $BIZZI_TOKEN, else random)
  --fake               add scripted fake adapters (for manual testing)
  --no-knowledge       don't inject rules, memory or the bizzi-memory MCP server
  --no-services        don't load @bizzi/services (agent install/login, secrets, knowledge methods, widgets)
  --widgets-dir <dir>  widget files (default: $BIZZI_WIDGETS_DIR, else ~/.config/bizzi/widgets)
  --no-widgets         don't run widgets
  --no-agents-mcp      don't serve or inject the bizzi-agents MCP tools (agent-to-agent helpers)
  --log-level <level>  debug | info | warn | error (default: $BIZZI_LOG_LEVEL or info)
  --connect <url>      link to a hub (default: $BIZZI_HUB_URL, else the URL saved by "bizzi pair");
                       with no saved credential, $BIZZI_PAIR_CODE pairs on first start

Routing (route.suggest over this machine's workspaces): BIZZI_ROUTER_URL, BIZZI_ROUTER_MODEL and the
other BIZZI_ROUTER_* variables, as for "bizzi hub serve". The model only has to be reachable from this
machine; a hub without a classifier of its own borrows this one (route.score).

Prints one JSON "ready" line on stdout when listening; logs go to stderr.
SIGTERM/SIGINT drain running turns (up to $BIZZI_DRAIN_SECONDS, default 120) before exiting; a second
signal stops without waiting.
Turns still running then are continued automatically on the next start
(BIZZI_RESUME_INTERRUPTED=0 turns that off).`;

function parsePort(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new UsageError(`invalid port: ${v}`);
  return n;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function serve(argv: string[], version: string): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '7777' },
      'data-dir': { type: 'string' },
      name: { type: 'string' },
      token: { type: 'string' },
      fake: { type: 'boolean', default: false },
      'no-knowledge': { type: 'boolean', default: false },
      'no-services': { type: 'boolean', default: false },
      'widgets-dir': { type: 'string' },
      'no-widgets': { type: 'boolean', default: false },
      'no-agents-mcp': { type: 'boolean', default: false },
      'log-level': { type: 'string' },
      connect: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(SERVE_HELP + '\n');
    return;
  }

  const level = values['log-level'] ?? process.env.BIZZI_LOG_LEVEL ?? 'info';
  if (!isLogLevel(level)) throw new UsageError(`invalid log level: ${level}`);
  const logger = createJsonLogger({ level });
  dropNpmScriptEnv(logger);
  await adoptLoginShellPath(logger);
  // bizzi-updater (containers, docs/fleet-updates.md §6.3): keep its token away from agents and terminals.
  if (holdUpdaterEnv()) logger.log('info', 'bizzi-updater configured for image updates');
  const port = parsePort(values.port);
  const dataDir = resolveDir(values['data-dir'] ?? defaultDataDir());
  const token = values.token || process.env.BIZZI_TOKEN || randomBytes(24).toString('base64url');
  const drainSeconds = Number(process.env.BIZZI_DRAIN_SECONDS ?? 120);
  if (!Number.isFinite(drainSeconds) || drainSeconds < 0) throw new UsageError('BIZZI_DRAIN_SECONDS must be a non-negative number');

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const serveJson = join(dataDir, 'serve.json');
  const existing = readReady(serveJson);
  if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) {
    throw new UsageError(`a bizzi node (pid ${existing.pid}) is already serving ${dataDir} at ${existing.url}`);
  }

  const adapters: AgentAdapter[] = [];
  if (values.fake) {
    const testing = await import('@bizzi/core/testing');
    adapters.push(...testing.createAdapters());
    logger.log('info', 'fake adapters enabled');
  }
  adapters.push(...(await loadAdapters(logger, undefined, { dataDir })));

  // One knowledge store, shared by session-start injection and the knowledge.* methods.
  const knowledge = values['no-knowledge'] ? undefined : await createKnowledgeRuntime(dataDir, logger);

  // ---- services (@bizzi/services): agent install/login, secrets, knowledge methods
  const widgets = values['no-widgets'] ? false : values['widgets-dir'] ? { dir: resolveDir(values['widgets-dir']) } : {};
  const services = values['no-services'] ? undefined : await loadServices({ dataDir, logger, widgets, ...(knowledge ? { knowledge } : {}) });
  // ---- end services

  // ---- agent-to-agent MCP tools (@bizzi/orchestration), on a loopback port of their own
  const orchestration = values['no-agents-mcp'] ? undefined : await loadOrchestration(logger);
  // ---- one-pane routing among this machine's workspaces (a hub routes across machines itself)
  let routerOpts: RouterOptions;
  try {
    routerOpts = routerOptionsFromEnv();
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const routing = createRoutingExtension({ ...routerOpts, logger: logger.child({ component: 'router' }) }, { dbPath: join(dataDir, 'routing.db') });
  // ---- container workspaces (topology.md §7): only with a configured daemon (BIZZI_DOCKER_HOST, …)
  const containers = createContainersExtension({ logger: logger.child({ component: 'containers' }) });
  // ---- the hub link: started once the node is up; hub.status / hub.join for the desktop app
  const hubUrl = values.connect || process.env.BIZZI_HUB_URL || undefined;
  const hub = new HubControl({ dataDir, ...(hubUrl ? { url: hubUrl } : {}), ...(process.env.BIZZI_PAIR_CODE ? { pairCode: process.env.BIZZI_PAIR_CODE } : {}), logger });
  // ---- fleet updates (fleet-updates.md §6): applied only when the hub sends them over the link; locally,
  // update.status reads the last one and update.apply is refused.
  let updates: UpdateClient | undefined;
  const updateMethods: NodeExtension = {
    methods: {
      'update.status': () => updates?.status() ?? { state: null },
      'update.apply': () => {
        throw new BizziError('unauthorized', "update.apply only comes from the hub's rollouts");
      },
    },
  };
  const extensions: NodeExtension[] = [...(services?.extensions ?? []), ...(orchestration ? [orchestration] : []), routing, containers, hub.extension(), updateMethods];

  // Untitled sessions are named from their first message; a configured utility model refines that.
  const suggestTitle = await loadTitleSuggester(dataDir, logger);

  const power = platformPowerBackend();
  // Prompts need the logged-in GUI session; node.machine isn't built yet, so it's read when asked.
  let headful = (): boolean => true;
  const permissions = platformPermissionsBackend(process.platform, () => headful());
  // What this machine runs (fleet-updates.md §4); under the desktop app it follows the app's version.
  let onBuild: (build: MachineBuild) => void = () => {};
  const build = nodeBuild(version, dataDir, (b) => onBuild(b));
  const node = await createNode({
    dataDir,
    build: build.build,
    machineName: values.name,
    adapters,
    logger,
    version,
    replyCards: true,
    ...(knowledge ? { prepareStart: knowledge.prepareStart, machineExtras: () => knowledge.enabled(node.machine.id) } : {}),
    ...(extensions.length > 0 ? { extensions } : {}),
    // Turns cut off by the last shutdown continue on their own (updates.md §7); 0 turns that off.
    resumeInterrupted: process.env.BIZZI_RESUME_INTERRUPTED !== '0',
    ...(suggestTitle ? { suggestTitle } : {}),
    // Holds this machine awake while its agents work, per the machine's keep-awake setting (spec §8.1).
    ...(power ? { power } : {}),
    // macOS privacy permissions for agents (spec §8.2): checked and asked for from the machine page.
    ...(permissions ? { permissions } : {}),
  });
  onBuild = (b) => node.setBuild(b);
  process.on('exit', build.stop);
  knowledge?.bindMachine(() => node.machine);
  headful = () => node.machine.headful;
  const historyEndpoint = orchestration?.historyEndpoint?.bind(orchestration);
  if (historyEndpoint) knowledge?.bindHistory(historyEndpoint);
  let server: BizziServer;
  try {
    server = await startServer(node, { host: values.host, port, token, logger });
  } catch (err) {
    await node.close();
    throw err;
  }

  const ready: ServeReady = { event: 'ready', url: server.url, token, machineId: node.machine.id, pid: process.pid };
  const removeServeJson = () => {
    if (readReady(serveJson)?.pid === process.pid) rmSync(serveJson, { force: true });
  };
  writeFileSync(serveJson, JSON.stringify(ready) + '\n', { mode: 0o600 });
  process.on('exit', removeServeJson);
  process.stdout.write(JSON.stringify(ready) + '\n');
  // The desktop app reads the ready line and may then quit, leaving this core running: its end of
  // the pipe closes, and a later stdout write must not take the node down with EPIPE.
  process.stdout.on('error', () => {});
  logger.log('info', 'node ready', { url: server.url, machineId: node.machine.id, dataDir, adapters: adapters.length });

  const install = detectInstall();
  updates = new UpdateClient({
    node,
    dataDir,
    installer: installerFor({ install, dataDir, coreRoot: CORE_ROOT }),
    hub: () => hub.access(),
    waitLinked: (ms) => hub.waitLinked(ms),
    restart: (code) => stop(code),
    logger,
    drainMs: Math.min(drainSeconds * 1000, 5_000),
    // The desktop app serves the build's ui from <dataDir>/ui/ once the new core is in.
    ...(install === 'desktop' ? { uiLayer: new DesktopUiLayers(dataDir) } : {}),
    // Containers update by image only: bizzi-updater pulls the release's image and recreates the containers,
    // if it's there; otherwise the Fleet page shows the command.
    ...(install === 'container'
      ? {
          requestImageUpdate: async (m) => {
            const manual = `BIZZI_TAG=${m.version} docker compose pull && docker compose up -d`;
            const r = await requestImageUpdate({ tag: m.version, minImageLevel: m.image });
            if (!r.configured) return `needs the ${m.version} image; no bizzi-updater, so run: ${manual}`;
            if (!r.ok) return `needs the ${m.version} image; bizzi-updater said: ${r.error}. Run: ${manual}`;
            return `bizzi-updater is pulling the ${m.version} image and recreating the containers`;
          },
        }
      : {}),
  });
  hub.updates = updates;
  hub.start(node);
  void updates.start().catch((err: unknown) => logger.log('error', 'could not finish the last update', { err }));

  // First signal: drain, then stop. Second: stop now (running turns are cut off cleanly and continue
  // on the next start); the desktop app sends it when it hands over to a new core. Third: exit.
  let signals = 0;
  let hurry: () => void = () => {};
  const hurried = new Promise<false>((resolve) => (hurry = () => resolve(false)));
  const shutdown = async (signal: NodeJS.Signals) => {
    signals++;
    if (signals === 2) {
      logger.log('info', 'second signal; stopping without waiting for turns', { signal, activeTurns: node.sessions.activeTurns() });
      hurry();
      // Backstop: a stop that hangs must not keep the next core from starting.
      setTimeout(() => {
        logger.log('warn', 'stop took too long; exiting', {});
        removeServeJson();
        process.exit(1);
      }, STOP_BACKSTOP_MS).unref();
      return;
    }
    if (signals > 2) {
      logger.log('warn', 'third signal; exiting now', { signal });
      removeServeJson();
      process.exit(1);
    }
    logger.log('info', 'draining', { signal, activeTurns: node.sessions.activeTurns(), drainSeconds });
    const drained = await Promise.race([node.drain(drainSeconds * 1000), hurried]);
    if (!drained) logger.log('warn', 'drain timed out; stopping running turns', { activeTurns: node.sessions.activeTurns() });
    await stop(0);
  };
  /** Close everything and exit with `code` (75: restart onto another core, fleet-updates.md §6). Drain first. */
  let stopping: Promise<void> | undefined;
  const stop = (code: number): Promise<void> =>
    (stopping ??= (async () => {
      try {
        updates?.close();
        await server.close();
        // The hub link goes last: until then the hub shows this machine online and gets the sessions'
        // final events, so a restart doesn't drop the machine offline for the whole stop.
        await node.close({ beforeStoreClose: () => hub.close() });
        await hub.close();
        logger.log('info', 'stopped', { exitCode: code });
      } catch (err) {
        logger.log('error', 'error during shutdown', { err });
      } finally {
        removeServeJson();
        process.exit(code);
      }
    })());
  process.on('SIGTERM', (s) => void shutdown(s));
  process.on('SIGINT', (s) => void shutdown(s));
}

export function readReady(path: string): ServeReady | undefined {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as ServeReady;
    return v && v.event === 'ready' && typeof v.pid === 'number' ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Started from an npm script (`npm run dev`, or an app reopened by one), the node would pass npm's
 * script environment on to every agent session and terminal: `npm_config_local_prefix` and friends
 * point npm at bizzi's checkout, and PATH starts with its `node_modules/.bin`. Take it out of this
 * process's environment before anything is spawned; what the user set stays.
 */
/**
 * Give agents and terminals the PATH of the user's login shell, however bizzi was started. Opened
 * from the Dock, Finder or a login item (or run by launchd/systemd), the node inherits only the
 * system's minimal PATH; from a terminal, that shell's. Asking the login shell makes both the same.
 * Not in containers (the image's PATH is the one meant) or on Windows; `BIZZI_LOGIN_SHELL_PATH=0`
 * turns it off. Inherited entries the shell doesn't have are kept after its own.
 */
export async function adoptLoginShellPath(
  logger: Logger,
  env: NodeJS.ProcessEnv = process.env,
  opts: { platform?: string; container?: boolean; query?: LoginShellPathOptions } = {},
): Promise<void> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32' || env.BIZZI_LOGIN_SHELL_PATH === '0') return;
  if (opts.container ?? detectContainer(platform, env)) return;
  const inherited = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const login = await loginShellPath({ env, ...opts.query });
  const merged = mergeLoginPath(login.dirs ?? [], inherited, extraPathDirs({ env }));
  const added = merged.filter((d) => !inherited.includes(d));
  env.PATH = merged.join(delimiter);
  if (login.dirs) {
    logger.log('info', "using the login shell's PATH", { shell: login.shell, entries: merged.length, added: added.length, ms: login.durationMs });
  } else {
    logger.log('warn', "couldn't read the login shell's PATH; agents get the inherited PATH plus well-known dirs", {
      shell: login.shell,
      error: login.error,
      added,
    });
  }
}

export function dropNpmScriptEnv(logger: Logger, env: NodeJS.ProcessEnv = process.env): void {
  const { env: clean, removed, removedPath } = cleanNpmScriptEnv(env);
  if (!removed.length && !removedPath.length) return;
  for (const k of removed) delete env[k];
  if (clean.PATH !== undefined) env.PATH = clean.PATH;
  logger.log('info', 'dropped the npm script environment', { vars: removed.length, pathEntries: removedPath.length });
}
