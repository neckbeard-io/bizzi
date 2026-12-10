import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BizziState } from '@bizzi/client';
import { routeMachineId } from '../src/lib/routeMachine.ts';

const s = {
  selectedMachineId: 'm_selected',
  machine: { id: 'm_self' },
  sessions: { s1: { machineId: 'm_work' } },
  loginSessions: { l1: { machineId: 'm_server' } },
  workspaces: { w1: { machineId: 'm_home' } },
  pipelines: { p1: { machineId: 'm_server' } },
} as unknown as BizziState;

test('routeMachineId: the machine of the page in focus, else the selected machine', () => {
  assert.equal(routeMachineId({ name: 'session', sessionId: 's1', tab: 'chat' }, s), 'm_work');
  assert.equal(routeMachineId({ name: 'login', sessionId: 'l1' }, s), 'm_server');
  assert.equal(routeMachineId({ name: 'ask', sessionId: 's1' }, s), 'm_work');
  assert.equal(routeMachineId({ name: 'workspace', workspaceId: 'w1' }, s), 'm_home');
  assert.equal(routeMachineId({ name: 'pipeline', pipelineId: 'p1' }, s), 'm_server');
  assert.equal(routeMachineId({ name: 'machine', machineId: 'm_work' }, s), 'm_work');
  // Not loaded yet, or no machine of its own: the selected machine, then the connection's.
  assert.equal(routeMachineId({ name: 'session', sessionId: 'nope', tab: 'chat' }, s), 'm_selected');
  assert.equal(routeMachineId({ name: 'inbox' }, s), 'm_selected');
  assert.equal(routeMachineId({ name: 'settings', section: 'general' }, { ...s, selectedMachineId: null } as BizziState), 'm_self');
});
