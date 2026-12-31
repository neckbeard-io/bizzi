// Fleet updates phase 1 in the store (docs/fleet-updates.md §8.1): setMachine { update }, listUpdates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BizziError } from '@bizzi/protocol';
import type { MachineInfo, MachineUpdatePrefs } from '@bizzi/protocol';
import { BizziClient, BizziStore, createManualScheduler } from '../src/index.ts';
import { FakeServer, waitFor } from './fake-server.ts';

async function connect(t: { after(fn: () => Promise<void>): void }, role?: 'hub' | 'node') {
  const server = await FakeServer.start();
  if (role) server.helloRole = role;
  const client = new BizziClient({ backoff: { baseMs: 10, maxMs: 20 }, requestTimeoutMs: 1000 });
  const scheduler = createManualScheduler();
  const store = new BizziStore(client, { scheduler });
  t.after(async () => {
    store.dispose();
    client.close();
    await server.stop();
  });
  await client.connect(server.url, 'secret');
  await waitFor(() => server.requests.some((r) => r.method === 'subscribe'));
  await new Promise((r) => setTimeout(r, 20));
  scheduler.flush();
  return { server, store, scheduler };
}

test('store: setMachine passes update prefs and keeps the answer on the machine', async (t) => {
  const { server, store, scheduler } = await connect(t);
  const seen: unknown[] = [];
  server.handlers.set('machine.set', (p) => {
    const update = (p as { update?: Partial<MachineUpdatePrefs> }).update;
    seen.push(update);
    return { machine: { ...server.helloMachine, tags: [], update: { track: 'stable', mode: 'now', ...update }, build: { version: '0.2.1', commit: 'abcdef1' } } as MachineInfo };
  });
  const m = await store.setMachine({ update: { track: 'dev' } });
  scheduler.flush();
  assert.deepEqual(seen, [{ track: 'dev' }]);
  assert.deepEqual(store.getState().machines[m.id]?.update, { track: 'dev', mode: 'now' });
  assert.equal(store.getState().machines[m.id]?.build?.commit, 'abcdef1');
});

test('store: listUpdates answers null on a node, and when the hub has no updates.list', async (t) => {
  const node = await connect(t);
  assert.equal(await node.store.listUpdates(), null);
  assert.equal(node.server.requests.some((r) => r.method === 'updates.list'), false, 'a node is not asked');

  const hub = await connect(t, 'hub');
  await waitFor(() => (hub.scheduler.flush(), hub.store.getState().role === 'hub'));
  hub.server.handlers.set('updates.list', () => {
    throw new BizziError('unsupported', 'unknown method updates.list');
  });
  assert.equal(await hub.store.listUpdates(), null);
  hub.server.handlers.set('updates.list', () => ({ builds: [], targets: { dev: '0.2.1-dev.7' }, rollouts: [] }));
  assert.deepEqual((await hub.store.listUpdates())?.targets, { dev: '0.2.1-dev.7' });
});

test('store: onUpdatesChanged tells once about everything replayed and once per live burst', async (t) => {
  const server = await FakeServer.start();
  server.helloRole = 'hub';
  const old = (n: number) => ({ type: 'updates.changed', data: { n } }) as unknown as Parameters<FakeServer['push']>[1];
  for (let i = 0; i < 500; i++) server.push('global', old(i));
  const client = new BizziClient({ backoff: { baseMs: 10, maxMs: 20 }, requestTimeoutMs: 1000 });
  const store = new BizziStore(client, { scheduler: createManualScheduler() });
  t.after(async () => {
    store.dispose();
    client.close();
    await server.stop();
  });
  let told = 0;
  const off = store.onUpdatesChanged(['updates.changed'], () => told++);
  await client.connect(server.url, 'secret');
  await waitFor(() => client.lastSeq('global') === 500);
  await waitFor(() => told > 0);
  assert.equal(told, 1, 'not once per replayed event');

  for (let i = 0; i < 20; i++) server.push('global', old(i));
  await waitFor(() => told > 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(told, 2);

  server.push('global', old(0));
  await waitFor(() => client.lastSeq('global') === 521);
  off();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(told, 2, 'nothing after unsubscribing');
});
