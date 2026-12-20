import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import {
  Docker,
  PREVIOUS_SUFFIX,
  Registry,
  Updater,
  UpdaterClient,
  UpdaterClientError,
  compareVersions,
  createUpdaterServer,
  demuxLogs,
  newerVersionTags,
  parseDockerHost,
  parseImageRef,
  parseRepository,
  trackTagOf,
  type UpdateOperation,
} from '../src/index.ts';
import { FakeDocker } from './fake-docker.ts';

const NODE = 'ghcr.io/acme/bizzi-node:dev';
const HUB = 'ghcr.io/acme/bizzi-hub:dev';
const TOKEN = 'x'.repeat(40);

async function setup(o: { newNode?: Parameters<FakeDocker['addImage']>[1]; newHub?: Parameters<FakeDocker['addImage']>[1]; trackTag?: string } = {}) {
  const fake = new FakeDocker();
  await fake.listen();
  fake.addImage(NODE, { level: 1 });
  fake.addImage(HUB, { level: 1, env: ['PATH=/usr/local/bin:/usr/bin', 'BIZZI_IMAGE_LEVEL=1', 'BIZZI_ROLE=hub'] });
  const node = fake.addContainer({ project: 'bizzi', service: 'node', ref: NODE, env: ['BIZZI_PAIR_CODE=', 'PUID=1000', 'BIZZI_UPDATER_TOKEN=secret'] });
  const hub = fake.addContainer({ project: 'bizzi', service: 'hub', ref: HUB, env: ['BIZZI_PUBLIC_URL=https://bizzi.example.com'], networks: ['bizzi_internal', 'proxy'] });
  // Not managed: the updater itself, a one-off `compose run`, and another project's node.
  fake.addContainer({ project: 'bizzi', service: 'updater', ref: NODE });
  fake.addContainer({ project: 'bizzi', service: 'node', ref: NODE, oneoff: true, name: 'bizzi-node-run-1' });
  fake.addContainer({ project: 'other', service: 'node', ref: NODE });
  const newNode = fake.addImage(null, { level: 2, ...o.newNode });
  const newHub = fake.addImage(null, { level: 2, env: ['PATH=/usr/local/bin:/usr/bin', 'BIZZI_IMAGE_LEVEL=2', 'BIZZI_ROLE=hub'], ...o.newHub });
  fake.remote.set(NODE, newNode.Id);
  fake.remote.set(HUB, newHub.Id);
  const updater = new Updater({
    docker: new Docker({ socketPath: fake.socketPath }),
    registry: null,
    project: 'bizzi',
    ...(o.trackTag ? { trackTag: o.trackTag } : {}),
    healthTimeoutMs: 300,
    healthIntervalMs: 5,
    settleMs: 20,
  });
  return { fake, updater, node, hub, newNode, newHub };
}

async function run(updater: Updater, request: unknown = {}): Promise<UpdateOperation> {
  const started = await updater.startUpdate(request);
  await updater.idle();
  return updater.operation(started.id)!;
}

describe('helpers', () => {
  test('image references and repositories', () => {
    assert.deepEqual(parseImageRef('ghcr.io/acme/bizzi-node:dev'), { repository: 'ghcr.io/acme/bizzi-node', tag: 'dev' });
    assert.deepEqual(parseImageRef('localhost:5000/bizzi'), { repository: 'localhost:5000/bizzi', tag: 'latest' });
    assert.equal(parseImageRef('bizzi/node@sha256:abc'), undefined);
    assert.deepEqual(parseRepository('ghcr.io/acme/bizzi-node'), { registry: 'ghcr.io', path: 'acme/bizzi-node' });
    assert.deepEqual(parseRepository('bizzi/node'), { registry: 'docker.io', path: 'bizzi/node' });
    assert.deepEqual(parseRepository('node'), { registry: 'docker.io', path: 'library/node' });
    assert.deepEqual(parseDockerHost(undefined), { socketPath: '/var/run/docker.sock' });
    assert.deepEqual(parseDockerHost('tcp://dind:2375'), { host: 'dind', port: 2375 });
  });

  test('versions', () => {
    assert.ok(compareVersions('0.2.1-dev.10', '0.2.1-dev.9')! > 0);
    assert.ok(compareVersions('0.2.1', '0.2.1-dev.9')! > 0);
    assert.ok(compareVersions('0.2.0', '0.2.1-dev.1')! < 0);
    assert.equal(compareVersions('dev', '0.1.0'), undefined);
    const tags = ['latest', 'dev', '0.2.0', '0.2.1-dev.1', '0.2.1-dev.2', '0.2.1', '0.1.9'];
    assert.deepEqual(newerVersionTags(tags, '0.2.1-dev.1'), ['0.2.1-dev.2', '0.2.1']);
    assert.deepEqual(newerVersionTags(tags, '0.2.0'), ['0.2.1']);
    assert.deepEqual(newerVersionTags(tags, null), []);
  });

  test('track tags', () => {
    assert.equal(trackTagOf('ghcr.io/acme/bizzi-node:dev'), 'dev');
    assert.equal(trackTagOf('ghcr.io/acme/bizzi-node'), 'latest');
    assert.equal(trackTagOf('ghcr.io/acme/bizzi-node:0.2.1-dev.9'), undefined);
    assert.equal(trackTagOf('ghcr.io/acme/bizzi-node:0.2.1'), undefined);
    assert.equal(trackTagOf(undefined), undefined);
  });

  test('demuxes framed container logs', () => {
    const text = Buffer.from('hello\n');
    const head = Buffer.alloc(8);
    head[0] = 1;
    head.writeUInt32BE(text.length, 4);
    assert.equal(demuxLogs(Buffer.concat([head, text, head, text])), 'hello\nhello\n');
    assert.equal(demuxLogs(Buffer.from('plain tty output')), 'plain tty output');
  });
});

describe('status', () => {
  let registry: Server;
  let host: string;
  const tokenRequests: string[] = [];
  before(async () => {
    // A registry that wants an anonymous bearer token, like ghcr.io.
    registry = createServer((req, res) => {
      const url = new URL(req.url!, 'http://r');
      if (url.pathname === '/token') {
        tokenRequests.push(url.searchParams.get('scope') ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ token: 'anon' }));
      }
      if (req.headers.authorization !== 'Bearer anon') {
        res.writeHead(401, { 'www-authenticate': `Bearer realm="http://${host}/token",service="${host}",scope="repository:acme/bizzi-node:pull"` });
        return res.end();
      }
      const json = (body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(200, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/v2/acme/bizzi-node/tags/list') return json({ tags: ['dev', 'latest', '0.2.0-dev.1', '0.2.0-dev.2', '0.2.0-dev.3'] });
      if (url.pathname === '/v2/acme/bizzi-node/manifests/dev') {
        return json(
          {
            manifests: [
              { digest: 'sha256:amd', platform: { os: 'linux', architecture: 'amd64' } },
              { digest: 'sha256:arm', platform: { os: 'linux', architecture: 'arm64' } },
            ],
          },
          { 'docker-content-digest': 'sha256:index-new' },
        );
      }
      if (url.pathname === '/v2/acme/bizzi-node/manifests/sha256:arm') return json({ config: { digest: 'sha256:cfg-arm' } });
      if (url.pathname === '/v2/acme/bizzi-node/blobs/sha256:cfg-arm') {
        return json({ config: { Labels: { 'io.github.neckbeard-io.bizzi.image-level': '2', 'org.opencontainers.image.version': '0.2.0-dev.3' } } });
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => registry.listen(0, '127.0.0.1', r));
    host = `127.0.0.1:${(registry.address() as AddressInfo).port}`;
  });
  after(() => registry.close());

  test('lists the project’s hub and node with images, levels and what the registry has', async () => {
    const fake = new FakeDocker();
    await fake.listen();
    const ref = `${host}/acme/bizzi-node:dev`;
    fake.addImage(ref, { level: 1, labels: { 'org.opencontainers.image.version': '0.2.0-dev.1' }, RepoDigests: [`${host}/acme/bizzi-node@sha256:index-old`] });
    fake.addImage('bizzi/hub:latest', { level: 1 });
    fake.addContainer({ project: 'bizzi', service: 'node', ref });
    fake.addContainer({ project: 'bizzi', service: 'updater', ref });
    fake.addContainer({ project: 'other', service: 'hub', ref: 'bizzi/hub:latest' });
    const updater = new Updater({ docker: new Docker({ socketPath: fake.socketPath }), registry: new Registry({ insecure: [host] }), project: 'bizzi' });
    const s = await updater.status();
    assert.deepEqual(s.updater.services, ['node', 'hub']);
    assert.deepEqual(s.missing, ['hub']);
    assert.equal(s.containers.length, 1);
    const [node] = s.containers;
    assert.equal(node!.name, 'bizzi-node-1');
    assert.equal(node!.health, 'healthy');
    assert.deepEqual({ ...node!.image, id: '' }, { ref, repository: `${host}/acme/bizzi-node`, tag: 'dev', id: '', level: 1, version: '0.2.0-dev.1' });
    assert.equal(node!.availableError, undefined);
    assert.deepEqual({ ...node!.available!, checkedAt: '' }, {
      tag: 'dev',
      digest: 'sha256:index-new',
      level: 2,
      version: '0.2.0-dev.3',
      newer: true,
      newerTags: ['0.2.0-dev.2', '0.2.0-dev.3'],
      checkedAt: '',
    });
    assert.deepEqual(tokenRequests, ['repository:acme/bizzi-node:pull']);
    // Cached: a second status asks the registry nothing.
    const before = tokenRequests.length;
    fake.calls.length = 0;
    await updater.status();
    assert.equal(tokenRequests.length, before);
    await fake.close();
  });

  test('reports registry trouble per container instead of failing', async () => {
    const { fake, updater } = await setup();
    const u = new Updater({
      docker: new Docker({ socketPath: fake.socketPath }),
      registry: new Registry({ fetch: async () => { throw new Error('offline'); } }),
      project: 'bizzi',
    });
    const s = await u.status();
    assert.deepEqual(s.containers.map((c) => c.service), ['node', 'hub']);
    assert.match(s.containers[0]!.availableError!, /offline/);
    assert.equal((await updater.status()).containers[0]!.availableError, 'registry checks are off');
    await fake.close();
  });
});

describe('update', () => {
  test('pulls, recreates node then hub with the same config on the new image, and removes the old containers', async () => {
    const { fake, updater, node, hub, newNode, newHub } = await setup();
    const op = await run(updater);
    assert.equal(op.state, 'succeeded', op.error ?? '');
    assert.deepEqual(op.services.map((s) => [s.service, s.state]), [['node', 'healthy'], ['hub', 'healthy']]);
    assert.deepEqual(op.services[0]!.from.level, 1);
    assert.deepEqual(op.services[0]!.to, { ref: NODE, id: newNode.Id, level: 2, version: null });
    // node before hub, and every pull before any stop
    const order = fake.calls.filter((c) => /images\/create|\/stop$/.test(c));
    assert.deepEqual(order, ['POST /images/create', 'POST /images/create', `POST /containers/${node.Id}/stop`, `POST /containers/${hub.Id}/stop`]);

    assert.equal(fake.find(node.Id), undefined, 'old node removed');
    assert.equal(fake.find(hub.Id), undefined, 'old hub removed');
    const n = fake.byName('bizzi-node-1')!;
    assert.equal(n.Image, newNode.Id);
    assert.equal(n.State.Running, true);
    const body = n.createBody!;
    assert.equal(body.Image, NODE);
    // the container's own env stays; the old image's (BIZZI_IMAGE_LEVEL=1, PATH) goes so the new image's applies
    assert.deepEqual(body.Env, ['BIZZI_PAIR_CODE=', 'PUID=1000', 'BIZZI_UPDATER_TOKEN=secret']);
    const labels = body.Labels as Record<string, string>;
    assert.equal(labels['com.docker.compose.service'], 'node');
    assert.equal(labels['com.docker.compose.config-hash'], 'abc123');
    assert.equal(labels['com.docker.compose.image'], newNode.Id, 'compose sees the image it would pick');
    assert.equal(labels['io.github.neckbeard-io.bizzi.image-level'], undefined, 'the image label comes from the new image');
    assert.deepEqual(body.Cmd, ['node', 'apps/cli/src/main.ts', 'serve', '--port', '7777']);
    for (const k of ['Entrypoint', 'WorkingDir', 'Healthcheck', 'Volumes', 'ExposedPorts', 'Hostname']) assert.equal(k in body, false, k);
    assert.equal(body.StopTimeout, 120);
    const hc = body.HostConfig as Record<string, unknown>;
    assert.deepEqual(hc.RestartPolicy, { Name: 'unless-stopped' });
    assert.deepEqual(hc.Binds, ['/srv/bizzi/workspaces:/workspaces:rw']);
    assert.deepEqual(hc.Mounts, [
      { Type: 'volume', Source: 'bizzi_node-data', Target: '/data' },
      { Type: 'volume', Source: 'f'.repeat(64), Target: '/home/bizzi', ReadOnly: false },
    ]);
    assert.deepEqual(body.NetworkingConfig, { EndpointsConfig: { bizzi_internal: { Aliases: ['bizzi-node-1', 'node'] } } });

    const h = fake.byName('bizzi-hub-1')!;
    assert.equal(h.Image, newHub.Id);
    assert.deepEqual(h.createBody!.Env, ['BIZZI_PUBLIC_URL=https://bizzi.example.com']);
    assert.deepEqual(fake.connects, [['proxy', h.Id]], 'second network connected before start');
    assert.equal((await updater.status()).lastUpdate?.id, op.id);
    await fake.close();
  });

  test('on the containerd image store, records the platform manifest digest in compose’s image label, as compose does', async () => {
    const { fake, updater, node, newNode } = await setup();
    const oldImage = fake.images.get(node.Image)!;
    oldImage.manifestId = `sha256:${'a'.repeat(64)}`;
    newNode.manifestId = `sha256:${'b'.repeat(64)}`;
    node.Config.Labels!['com.docker.compose.image'] = oldImage.manifestId;
    const op = await run(updater, { services: ['node'] });
    assert.equal(op.state, 'succeeded', op.error ?? '');
    const labels = fake.byName('bizzi-node-1')!.createBody!.Labels as Record<string, string>;
    assert.equal(labels['com.docker.compose.image'], newNode.manifestId);
    await fake.close();
  });

  test('when the old image is gone, the new image stands in for it and the container’s labels give the level', async () => {
    const { fake, updater, node, newNode } = await setup();
    fake.images.delete(node.Image);
    node.ImageManifestDescriptor = { digest: `sha256:${'a'.repeat(64)}`, platform: { os: 'linux', architecture: 'arm64' } };
    node.Config.Labels!['com.docker.compose.image'] = `sha256:${'a'.repeat(64)}`;
    newNode.manifestId = `sha256:${'b'.repeat(64)}`;
    const s = await updater.status();
    assert.equal(s.containers[0]!.image.level, 1);
    const op = await run(updater, { services: ['node'] });
    assert.equal(op.state, 'succeeded', op.error ?? '');
    assert.match(op.services[0]!.warnings![0]!, /old image is gone/);
    assert.equal(fake.tags.get('ghcr.io/acme/bizzi-node:bizzi-previous'), undefined, 'nothing to keep');
    const body = fake.byName('bizzi-node-1')!.createBody!;
    assert.deepEqual(body.Env, ['BIZZI_PAIR_CODE=', 'PUID=1000', 'BIZZI_UPDATER_TOKEN=secret']);
    const labels = body.Labels as Record<string, string>;
    assert.equal(labels['io.github.neckbeard-io.bizzi.image-level'], undefined);
    assert.equal(labels['com.docker.compose.image'], newNode.manifestId);
    await fake.close();
  });

  test('leaves containers alone when the pulled image is the one they run', async () => {
    const { fake, updater } = await setup();
    fake.remote.set(NODE, fake.tags.get(NODE)!);
    fake.remote.set(HUB, fake.tags.get(HUB)!);
    const op = await run(updater);
    assert.equal(op.state, 'unchanged');
    assert.ok(!fake.calls.some((c) => c.endsWith('/stop') || c.includes('/containers/create')));
    await fake.close();
  });

  test('pulls another tag of the same repository when asked, for one service', async () => {
    const { fake, updater, hub } = await setup();
    const pinned = fake.addImage(null, { level: 2 });
    fake.remote.set('ghcr.io/acme/bizzi-node:0.3.0', pinned.Id);
    const op = await run(updater, { tag: '0.3.0', services: ['node'] });
    assert.equal(op.state, 'succeeded', op.error ?? '');
    assert.equal(fake.byName('bizzi-node-1')!.createBody!.Image, 'ghcr.io/acme/bizzi-node:0.3.0');
    assert.equal(fake.find(hub.Id)?.State.Running, true, 'hub untouched');
    await fake.close();
  });

  test('after an update to a version, the track tag names the running image, so a later compose up keeps it', async () => {
    const { fake, updater } = await setup({ trackTag: 'dev' });
    const release = (version: string, hub: Parameters<FakeDocker['addImage']>[1] = {}) => {
      const images = { node: fake.addImage(null, { level: 2 }), hub: fake.addImage(null, { level: 2, ...hub }) };
      fake.remote.set(`ghcr.io/acme/bizzi-node:${version}`, images.node.Id);
      fake.remote.set(`ghcr.io/acme/bizzi-hub:${version}`, images.hub.Id);
      return images;
    };
    const tags = () => ({ node: fake.tags.get(NODE), hub: fake.tags.get(HUB) });

    // The containers still name the track tag here…
    const first = release('0.3.0-dev.1');
    assert.equal((await run(updater, { tag: '0.3.0-dev.1' })).state, 'succeeded');
    assert.deepEqual(tags(), { node: first.node.Id, hub: first.hub.Id });

    // …and a version from then on, so the updater's own tag says which track it is.
    const second = release('0.3.0-dev.2');
    assert.equal((await run(updater, { tag: '0.3.0-dev.2' })).state, 'succeeded');
    assert.deepEqual(tags(), { node: second.node.Id, hub: second.hub.Id });

    // Only what got updated moves: the hub that rolled back keeps its tag.
    const third = release('0.3.0-dev.3', { behaviour: 'unhealthy' });
    assert.equal((await run(updater, { tag: '0.3.0-dev.3' })).state, 'rolled-back');
    assert.deepEqual(tags(), { node: third.node.Id, hub: second.hub.Id });
    await fake.close();
  });

  test('rolls back to the old container when the new one turns unhealthy, and stops there', async () => {
    const { fake, updater, node, hub } = await setup({ newNode: { behaviour: 'unhealthy' } });
    const oldNodeImage = node.Image;
    const op = await run(updater);
    assert.equal(op.state, 'rolled-back');
    const [n, h] = op.services;
    assert.equal(n!.state, 'rolled-back');
    assert.match(n!.error!, /unhealthy/);
    assert.match(n!.output!, /boom, missing tool/);
    assert.equal(h!.state, 'skipped');
    const back = fake.byName('bizzi-node-1')!;
    assert.equal(back.Id, node.Id, 'the old container is back under its name');
    assert.equal(back.State.Running, true);
    assert.equal(fake.find(n!.containerId!), undefined, 'the failed container is gone');
    assert.equal(fake.byName(`bizzi-node-1${PREVIOUS_SUFFIX}`), undefined);
    assert.equal(fake.find(hub.Id)!.State.Running, true);
    assert.ok(!fake.calls.includes(`POST /containers/${hub.Id}/stop`));
    assert.equal(fake.tags.get(NODE), oldNodeImage, 'the track tag names the image that works again, for a later compose up');
    assert.equal(fake.tags.get('ghcr.io/acme/bizzi-node:bizzi-previous'), oldNodeImage);
    assert.equal(n!.warnings, undefined);
    await fake.close();
  });

  test('rolls back when the new container exits, or never gets healthy in time', async () => {
    for (const behaviour of ['exit', 'starting'] as const) {
      const { fake, updater, node } = await setup({ newNode: { behaviour } });
      const op = await run(updater, { services: ['node'] });
      assert.equal(op.state, 'rolled-back', behaviour);
      assert.match(op.services[0]!.error!, behaviour === 'exit' ? /exited with code 1/ : /not healthy after/);
      assert.equal(fake.byName('bizzi-node-1')!.Id, node.Id);
      await fake.close();
    }
  });

  test('a container without a healthcheck counts once it keeps running', async () => {
    const { fake, updater } = await setup({ newNode: { behaviour: 'no-healthcheck' } });
    const op = await run(updater, { services: ['node'] });
    assert.equal(op.state, 'succeeded', op.error ?? '');
    await fake.close();
  });

  test('a failed pull or a too-low image level touches nothing', async () => {
    {
      const { fake, updater } = await setup();
      fake.remote.set(HUB, { error: 'denied: unauthorized' });
      const op = await run(updater);
      assert.equal(op.state, 'failed');
      assert.match(op.error!, /denied/);
      assert.deepEqual(op.services.map((s) => s.state), ['skipped', 'failed']);
      assert.ok(!fake.calls.some((c) => c.endsWith('/stop')));
      await fake.close();
    }
    {
      const { fake, updater } = await setup();
      const op = await run(updater, { minImageLevel: 3 });
      assert.equal(op.state, 'failed');
      assert.match(op.error!, /image level 2, below the 3/);
      assert.ok(!fake.calls.some((c) => c.endsWith('/stop')));
      await fake.close();
    }
  });

  test('restores a container an interrupted update set aside', async () => {
    const { fake, updater, node } = await setup();
    fake.find(node.Id)!.Name = `/bizzi-node-1${PREVIOUS_SUFFIX}`;
    fake.find(node.Id)!.State = { Status: 'exited', Running: false };
    assert.deepEqual((await updater.status()).leftovers, [`bizzi-node-1${PREVIOUS_SUFFIX}`]);
    assert.deepEqual(await updater.recover(), ['bizzi-node-1']);
    assert.equal(fake.byName('bizzi-node-1')!.State.Running, true);
    await fake.close();
  });
});

describe('http api', () => {
  let fake: FakeDocker;
  let server: Server;
  let url: string;
  let updater: Updater;
  before(async () => {
    ({ fake, updater } = await setup({ newNode: { behaviour: 'no-healthcheck' } }));
    server = createUpdaterServer({ updater, token: TOKEN });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.close();
    await fake.close();
  });

  test('refuses requests without the right token; /healthz needs none', async () => {
    assert.equal(await (await fetch(`${url}/healthz`)).text(), 'ok');
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: TOKEN }] as Record<string, string>[]) {
      const res = await fetch(`${url}/v1/status`, { headers });
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'unauthorized');
    }
    const post = await fetch(`${url}/v1/update`, { method: 'POST', body: '{}' });
    assert.equal(post.status, 401);
    assert.ok(!fake.calls.some((c) => c.includes('/images/create')));
    await assert.rejects(new UpdaterClient({ url, token: 'nope' }).status(), (e: UpdaterClientError) => e.status === 401 && e.code === 'unauthorized');
  });

  test('status, update and the operation through the client; bad requests and a second update are refused', async () => {
    const client = new UpdaterClient({ url, token: TOKEN });
    const s = await client.status();
    assert.deepEqual(s.containers.map((c) => [c.service, c.image.level]), [['node', 1], ['hub', 1]]);
    await assert.rejects(client.update({ tag: 'evil/../image' }), (e: UpdaterClientError) => e.status === 400);
    await assert.rejects(client.update({ services: ['updater'] }), (e: UpdaterClientError) => e.status === 400);
    const started = await client.update({ services: ['node'] });
    assert.equal(started.state, 'running');
    await assert.rejects(client.update({}), (e: UpdaterClientError) => e.status === 409 && e.code === 'busy');
    await updater.idle();
    const done = await client.operation(started.id);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal((await client.status()).lastUpdate?.id, started.id);
    await assert.rejects(client.operation('u_missing'), (e: UpdaterClientError) => e.status === 404);
  });
});
