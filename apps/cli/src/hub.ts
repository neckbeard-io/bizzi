// `bizzi hub serve`: run the hub role. `bizzi hub code`: mint a pairing code locally (admin access via the data dir).

import os from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createJsonLogger, holdUpdaterEnv, isLogLevel } from '@bizzi/core';
import { Auth, HubStore, startHub, type HubOptions } from '@bizzi/hub';
import type { DeviceKind } from '@bizzi/protocol';
import { routerOptionsFromEnv } from '@bizzi/routing';
import { cliBuild } from './build.ts';
import { resolveDir, UsageError } from './util.ts';

export const HUB_HELP = `Usage: bizzi hub <command> [options]

Commands:
  serve    run the hub (pairing/auth API, client relay, node links, event-log replica, push)
  code     create a one-time pairing code directly in the hub's database

bizzi hub serve [options]
  --host <host>         listen address (default 0.0.0.0)
  --port <port>         listen port, 0 for any free port (default 7777)
  --data-dir <dir>      data directory (default: $BIZZI_HUB_DATA_DIR or ~/.bizzi-hub)
  --public-url <url>    public base URL behind the proxy (default: $BIZZI_PUBLIC_URL)
  --ui-dir <dir>        serve a built UI at / (default: $BIZZI_UI_DIR)
  --log-level <level>   debug | info | warn | error (default: $BIZZI_LOG_LEVEL or info)
  Push: set BIZZI_NTFY_URL (ntfy topic URL) and optionally BIZZI_NTFY_TOKEN.
  Web Push (browsers/PWAs that turn notifications on) is on by default; its VAPID key is kept in
  <data-dir>/vapid.json. BIZZI_VAPID_SUBJECT sets the contact (mailto: or https:; Safari needs a real
  one), BIZZI_WEBPUSH=0 turns it off.
  Routing: set BIZZI_ROUTER_URL and BIZZI_ROUTER_MODEL (an OpenAI-compatible endpoint that returns
  logprobs), optionally BIZZI_ROUTER_API_KEY, BIZZI_ROUTER_BODY (JSON) and BIZZI_ROUTER_THRESHOLD.
  Without a URL the hub borrows the classifier of an online node that has one (always-on first);
  BIZZI_ROUTER_VIA=<machine> names the one to try first.
  Fleet updates: the hub keeps builds in <data-dir>/updates (cap BIZZI_FLEET_MAX_GB, default 10) and
  mirrors CI releases from GitHub every BIZZI_FLEET_MIRROR_MINUTES (default 10); BIZZI_FLEET_MIRROR=0
  turns the mirror off, BIZZI_FLEET_REPO (owner/name) and GITHUB_TOKEN change where and how it asks.
  On first start (no devices yet) a setup code is printed to stderr and written to <data-dir>/setup-code.

bizzi hub code [options]
  --kind <node|device>  what the code pairs (default node)
  --name <name>         label for the code
  --ttl <minutes>       validity (default 60)
  --data-dir <dir>      hub data directory (default: $BIZZI_HUB_DATA_DIR or ~/.bizzi-hub)`;

function fleetOptionsFromEnv(): NonNullable<Exclude<HubOptions['fleet'], false>> {
  const env = process.env;
  const fleet: NonNullable<Exclude<HubOptions['fleet'], false>> = {};
  const gb = Number(env.BIZZI_FLEET_MAX_GB);
  if (env.BIZZI_FLEET_MAX_GB && (!Number.isFinite(gb) || gb <= 0)) throw new UsageError(`invalid BIZZI_FLEET_MAX_GB: ${env.BIZZI_FLEET_MAX_GB}`);
  if (gb > 0) fleet.maxBytes = Math.round(gb * 1024 ** 3);
  const github: NonNullable<typeof fleet.github> = {};
  if (env.BIZZI_FLEET_REPO) github.repo = env.BIZZI_FLEET_REPO;
  if (env.GITHUB_TOKEN) github.token = env.GITHUB_TOKEN;
  fleet.github = github;
  if (env.BIZZI_FLEET_MIRROR !== '0') {
    const minutes = Number(env.BIZZI_FLEET_MIRROR_MINUTES || 10);
    if (!Number.isFinite(minutes) || minutes < 1) throw new UsageError(`invalid BIZZI_FLEET_MIRROR_MINUTES: ${env.BIZZI_FLEET_MIRROR_MINUTES}`);
    fleet.mirror = { intervalMs: minutes * 60_000 };
  }
  return fleet;
}

export function defaultHubDataDir(): string {
  return process.env.BIZZI_HUB_DATA_DIR || join(os.homedir(), '.bizzi-hub');
}

export async function hub(argv: string[], version: string): Promise<void> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case 'serve':
      return hubServe(rest, version);
    case 'code':
      return hubCode(rest);
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HUB_HELP + '\n');
      return;
    default:
      throw new UsageError(`unknown hub command: ${sub}\n\n${HUB_HELP}`);
  }
}

function parsePort(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new UsageError(`invalid port: ${v}`);
  return n;
}

async function hubServe(argv: string[], version: string): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string', default: '0.0.0.0' },
      port: { type: 'string', default: '7777' },
      'data-dir': { type: 'string' },
      'public-url': { type: 'string' },
      'ui-dir': { type: 'string' },
      'log-level': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(HUB_HELP + '\n');
    return;
  }
  const level = values['log-level'] ?? process.env.BIZZI_LOG_LEVEL ?? 'info';
  if (!isLogLevel(level)) throw new UsageError(`invalid log level: ${level}`);
  const logger = createJsonLogger({ level });
  if (holdUpdaterEnv()) logger.log('info', 'bizzi-updater configured for image updates');
  const publicUrl = values['public-url'] || process.env.BIZZI_PUBLIC_URL || undefined;
  if (publicUrl && !/^https?:\/\/[^/]+/.test(publicUrl)) throw new UsageError(`invalid public URL: ${publicUrl}`);
  const uiDir = values['ui-dir'] || process.env.BIZZI_UI_DIR || undefined;
  const dataDir = resolveDir(values['data-dir'] ?? defaultHubDataDir());

  const opts: HubOptions = {
    dataDir,
    build: cliBuild(version, uiDir ? { uiDir: resolveDir(uiDir) } : {}),
    host: values.host,
    port: parsePort(values.port),
    logger,
    version,
    onSetupCode: (code, file) => {
      logger.log('warn', 'no devices paired yet; pair your first device with the setup code', { setupCode: code, file });
      process.stderr.write(`\n  bizzi hub: no devices paired yet.\n  Setup code: ${code}   (also in ${file})\n\n`);
    },
  };
  if (publicUrl) opts.publicUrl = publicUrl;
  if (uiDir) opts.uiDir = resolveDir(uiDir);
  if (process.env.BIZZI_NTFY_URL) {
    opts.ntfy = { url: process.env.BIZZI_NTFY_URL };
    if (process.env.BIZZI_NTFY_TOKEN) opts.ntfy.token = process.env.BIZZI_NTFY_TOKEN;
  }
  opts.fleet = fleetOptionsFromEnv();
  if (process.env.BIZZI_WEBPUSH === '0') opts.webPush = false;
  else if (process.env.BIZZI_VAPID_SUBJECT) opts.webPush = { subject: process.env.BIZZI_VAPID_SUBJECT };
  try {
    opts.router = routerOptionsFromEnv();
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  if (opts.router.backend) logger.log('info', 'routing classifier enabled', { url: opts.router.backend.url, model: opts.router.backend.model });
  else logger.log('info', "routing borrows a node's classifier when one is online", opts.router.via ? { via: opts.router.via } : {});
  const server = await startHub(opts);
  process.stdout.write(
    JSON.stringify({ event: 'hub-ready', url: server.url, clientUrl: server.clientUrl, nodeUrl: server.nodeUrl, pid: process.pid }) + '\n',
  );

  let stopping = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (stopping) process.exit(1);
    stopping = true;
    logger.log('info', 'hub stopping', { signal });
    try {
      await server.close();
    } catch (err) {
      logger.log('error', 'error during shutdown', { err });
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', (s) => void shutdown(s));
  process.on('SIGINT', (s) => void shutdown(s));
}

async function hubCode(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      kind: { type: 'string', default: 'node' },
      name: { type: 'string' },
      ttl: { type: 'string', default: '60' },
      'data-dir': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(HUB_HELP + '\n');
    return;
  }
  const kind = values.kind as DeviceKind;
  if (kind !== 'node' && kind !== 'device') throw new UsageError(`--kind must be node or device`);
  const ttl = Number(values.ttl);
  if (!Number.isFinite(ttl) || ttl <= 0) throw new UsageError(`invalid --ttl: ${values.ttl}`);
  const store = new HubStore(resolveDir(values['data-dir'] ?? defaultHubDataDir()));
  try {
    const auth = new Auth(store, { pairingTtlMs: ttl * 60_000 });
    const opts: { name?: string; createdBy: string } = { createdBy: 'cli' };
    if (values.name) opts.name = values.name;
    const { code, expiresAt } = auth.createPairingCode(kind, opts);
    process.stdout.write(values.json ? JSON.stringify({ code, kind, expiresAt }) + '\n' : `${code}\n`);
    if (!values.json) process.stderr.write(`one-time ${kind} pairing code, valid until ${expiresAt}\n`);
  } finally {
    store.close();
  }
}
