// macOS privacy permissions (spec §8.2): turning checks into the protocol list, and the node methods.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BizziError, type MachinePermissionId, type MachinePermissions } from '@bizzi/protocol';
import { automationStatus, buildPermissions, createNode, type PermissionFacts, type PermissionsBackend } from '../src/index.ts';
import { FakeAdapter } from '../src/testing/index.ts';
import { tempDir } from './helpers.ts';

const facts = (over: Partial<PermissionFacts> = {}): PermissionFacts => ({
  jxa: { accessibility: false, screen: true, automation: { 'com.apple.systemevents': 0, 'com.apple.finder': -1744 } },
  fullDiskAccess: false,
  tcc: {},
  folders: {},
  gui: true,
  ...over,
});
const byId = (p: MachinePermissions) => Object.fromEntries(p.items.map((i) => [i.id, i]));

test('automationStatus maps AEDeterminePermissionToAutomateTarget codes', () => {
  assert.deepEqual(automationStatus(0), { status: 'granted', canPrompt: false });
  assert.deepEqual(automationStatus(-1744), { status: 'missing', canPrompt: true });
  assert.deepEqual(automationStatus(-1743), { status: 'missing', canPrompt: false }, 'turned down: only Settings can change it');
  assert.deepEqual(automationStatus(-600), { status: 'unknown', canPrompt: true }, 'target not running');
  assert.deepEqual(automationStatus(undefined), { status: 'unknown', canPrompt: true });
});

test('buildPermissions: API results, folders unknown until asked, local network never checkable', () => {
  const p = byId(buildPermissions(facts({ grantee: { name: 'bizzi', path: '/Applications/bizzi.app', bundleId: 'dev.bizzi.desktop' } })));
  assert.equal(p.accessibility!.status, 'missing');
  assert.equal(p.accessibility!.canPrompt, true);
  assert.equal(p.screen_recording!.status, 'granted');
  assert.equal(p.full_disk_access!.status, 'missing');
  assert.equal(p.full_disk_access!.canPrompt, false, 'Full Disk Access has no prompt');
  assert.equal(p.app_management!.status, 'unknown');
  assert.equal(p.automation_system_events!.status, 'granted');
  assert.equal(p.automation_finder!.status, 'missing');
  assert.equal(p.folder_desktop!.status, 'unknown');
  assert.equal(p.local_network!.status, 'unknown');
  assert.equal(p.local_network!.canPrompt, true);
});

test('buildPermissions: Full Disk Access covers the folders; TCC rows and earlier asks fill in the rest', () => {
  const fda = byId(buildPermissions(facts({ fullDiskAccess: true, tcc: { kTCCServiceSystemPolicyAppBundles: 2 } })));
  assert.deepEqual(fda.folder_documents, { id: 'folder_documents', status: 'granted', canPrompt: false, via: 'full_disk_access' });
  assert.equal(fda.app_management!.status, 'granted');
  const asked = byId(buildPermissions(facts({ folders: { folder_desktop: true, folder_downloads: false } })));
  assert.equal(asked.folder_desktop!.status, 'granted');
  assert.equal(asked.folder_downloads!.status, 'missing');
  assert.equal(asked.folder_downloads!.canPrompt, false, 'turned down: macOS will not ask again');
});

test('machine.permissions: unsupported without a backend; with one, checks and asks go to it', async () => {
  const dir = tempDir();
  try {
    const plain = await createNode({ dataDir: dir.path + '/a', adapters: [new FakeAdapter()], version: '0.0.0-test' });
    try {
      const { permissions } = await plain.call('machine.permissions', {});
      assert.equal(permissions.supported, false);
      assert.ok(permissions.reason);
      await assert.rejects(plain.call('machine.permission.request', { id: 'accessibility' }), (e: unknown) => e instanceof BizziError && e.code === 'unsupported');
    } finally {
      await plain.close();
    }

    const calls: [MachinePermissionId, string][] = [];
    const state = buildPermissions(facts());
    const backend: PermissionsBackend = {
      check: async () => state,
      request: async (id, action) => {
        calls.push([id, action]);
        return state;
      },
    };
    const node = await createNode({ dataDir: dir.path + '/b', adapters: [new FakeAdapter()], version: '0.0.0-test', permissions: backend });
    try {
      assert.equal((await node.call('machine.permissions', { machineId: node.machine.id })).permissions.supported, true);
      await node.call('machine.permission.request', { id: 'screen_recording' });
      await node.call('machine.permission.request', { id: 'full_disk_access', action: 'settings' });
      assert.deepEqual(calls, [['screen_recording', 'ask'], ['full_disk_access', 'settings']]);
      const bad = (e: unknown) => e instanceof BizziError && e.code === 'bad_request';
      await assert.rejects(node.call('machine.permission.request', { id: 'camera' as never }), bad);
      await assert.rejects(node.call('machine.permission.request', { id: 'accessibility', action: 'grant' as never }), bad);
      await assert.rejects(node.call('machine.permissions', { machineId: 'm_other' }), (e: unknown) => e instanceof BizziError && e.code === 'not_found');
    } finally {
      await node.close();
    }
  } finally {
    dir.cleanup();
  }
});
