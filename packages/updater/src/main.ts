// bizzi-updater: the optional compose sidecar that recreates the hub and node containers from newer images
// (docs/fleet-updates.md §6.3, deploy/README.md "Image updates"). It is the only bizzi container with the
// Docker socket. Run: node packages/updater/src/main.ts (deploy/Dockerfile.updater).
//
// Env:
//   BIZZI_UPDATER_TOKEN       shared secret (required, at least 32 characters); never logged
//   BIZZI_UPDATER_PORT        default 7780;  BIZZI_UPDATER_HOST default 0.0.0.0
//   DOCKER_HOST               default unix:///var/run/docker.sock
//   BIZZI_UPDATER_PROJECT     compose project to manage; default: this container's own project
//   BIZZI_UPDATER_SERVICES    default node,hub (update order: hub last)
//   BIZZI_UPDATER_HEALTH_TIMEOUT   seconds a recreated container gets to become healthy (default 300)
//   BIZZI_UPDATER_REGISTRY_CHECK   0 = don't ask registries for newer images
//   BIZZI_UPDATER_INSECURE_REGISTRIES   comma list of registries reached over http

import { hostname } from 'node:os';
import { DEFAULT_SERVICES, UPDATER_PORT } from './api.ts';
import { Docker, parseDockerHost } from './docker.ts';
import { Registry } from './registry.ts';
import { createUpdaterServer } from './server.ts';
import { Updater, trackTagOf, type LogLevel, type UpdaterLogger } from './updater.ts';

const env = process.env;
const logger: UpdaterLogger = {
  log(level: LogLevel, msg: string, fields?: Record<string, unknown>) {
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields })}\n`);
  },
};
const die = (msg: string): never => {
  logger.log('error', msg);
  process.exit(1);
};

const token = env.BIZZI_UPDATER_TOKEN?.trim() ?? '';
if (token.length < 32) die('BIZZI_UPDATER_TOKEN must be set to a secret of at least 32 characters (openssl rand -hex 32)');
delete env.BIZZI_UPDATER_TOKEN;

const docker = new Docker(parseDockerHost(env.DOCKER_HOST));
// Inside a container the hostname is its short id; compose labelled us with the project, and only compose
// recreates us, so our image still has the tag the compose file names.
const self = await docker.inspectContainer(hostname()).catch(() => undefined);
const project = env.BIZZI_UPDATER_PROJECT?.trim() || self?.Config.Labels?.['com.docker.compose.project'];
const trackTag = trackTagOf(self?.Config.Image);
if (!project) die('could not tell the compose project; set BIZZI_UPDATER_PROJECT');

const services = (env.BIZZI_UPDATER_SERVICES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const healthSec = Number(env.BIZZI_UPDATER_HEALTH_TIMEOUT ?? '');
const updater = new Updater({
  docker,
  registry:
    env.BIZZI_UPDATER_REGISTRY_CHECK === '0'
      ? null
      : new Registry({ insecure: (env.BIZZI_UPDATER_INSECURE_REGISTRIES ?? '').split(',').map((s) => s.trim()).filter(Boolean) }),
  project: project!,
  services: services.length ? services : DEFAULT_SERVICES,
  ...(trackTag ? { trackTag } : {}),
  version: env.BIZZI_VERSION || '0.0.0-dev',
  logger,
  ...(healthSec > 0 ? { healthTimeoutMs: healthSec * 1000 } : {}),
});

await updater.recover().catch((err: unknown) => logger.log('warn', 'recovery check failed', { err: err instanceof Error ? err.message : String(err) }));

const port = Number(env.BIZZI_UPDATER_PORT || UPDATER_PORT);
const host = env.BIZZI_UPDATER_HOST || '0.0.0.0';
const server = createUpdaterServer({ updater, token, logger });
server.listen(port, host, () => logger.log('info', 'bizzi-updater listening', { host, port, project, services: updater.services }));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    logger.log('info', 'stopping', { signal: sig, ...(updater.busy ? { note: 'an update was running; the next start puts back a container it had set aside' } : {}) });
    server.close();
    process.exit(0);
  });
}
