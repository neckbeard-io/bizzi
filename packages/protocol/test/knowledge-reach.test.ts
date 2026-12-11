import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KNOWLEDGE_ALL_MACHINES_TAG, knowledgeBelongsOn, knowledgeReach, type KnowledgeRecord } from '../src/index.ts';

type Rec = Pick<KnowledgeRecord, 'scope' | 'source' | 'tags'>;
const rec = (machineId: string, scope: KnowledgeRecord['scope'], tags: string[] = []): Rec => ({ scope, source: { machineId, via: 'tool' }, tags });

test('knowledgeReach: on by default, the machine plus its group; off means everything', () => {
  assert.deepEqual(knowledgeReach({}, 'm_A'), ['m_A']);
  const machineGroups = [{ id: 'g', name: 'personal', machineIds: ['m_A', 'm_B'] }];
  assert.deepEqual(knowledgeReach({ machineGroups }, 'm_B'), ['m_B', 'm_A']);
  assert.deepEqual(knowledgeReach({ machineGroups }, 'm_C'), ['m_C']);
  assert.equal(knowledgeReach({ knowledgeIsolation: false, machineGroups }, 'm_A'), undefined);
});

test('knowledgeBelongsOn: own writes, group globals, shared and tag items; scoped items stay home', () => {
  const reach = ['m_A', 'm_B'];
  assert.equal(knowledgeBelongsOn(rec('m_B', { level: 'global' }), 'm_A', reach), true);
  assert.equal(knowledgeBelongsOn(rec('m_W', { level: 'global' }), 'm_A', reach), false);
  assert.equal(knowledgeBelongsOn(rec('m_W', { level: 'global' }, [KNOWLEDGE_ALL_MACHINES_TAG]), 'm_A', reach), true);
  assert.equal(knowledgeBelongsOn(rec('m_W', { level: 'tag', tag: 'gui' }), 'm_A', reach), true);
  assert.equal(knowledgeBelongsOn(rec('m_B', { level: 'workspace', workspaceId: 'w_1' }), 'm_A', reach), false);
  assert.equal(knowledgeBelongsOn(rec('m_B', { level: 'machine', machineId: 'm_A' }), 'm_A', reach), true, 'a machine rule written elsewhere for this machine');
  assert.equal(knowledgeBelongsOn(rec('m_A', { level: 'machine', machineId: 'm_B' }), 'm_A', reach), true, 'a machine keeps what it wrote');
  assert.equal(knowledgeBelongsOn(rec('m_W', { level: 'workspace', workspaceId: 'w_1' }), 'm_A', undefined), true, 'isolation off');
});
