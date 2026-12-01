import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DUPLICATE_AT, addKnowledge, containment, contentWords, findSimilar, updateKnowledge } from '../src/index.ts';
import { CTX, M1, P1, memStore } from './helpers.ts';

const USER = { via: 'ui' as const, machineId: M1, projectId: P1 };

test('contentWords drops short and common words; containment is relative to the smaller set', () => {
  assert.deepEqual([...contentWords('Always use pnpm for the installs, never npm!')].sort(), ['installs', 'npm', 'pnpm']);
  assert.equal(containment(contentWords('pnpm installs'), contentWords('installs with pnpm and lockfiles')), 1);
  assert.equal(containment(new Set(), contentWords('pnpm')), 0);
});

test('findSimilar: a restatement or an older copy is a duplicate; a shared topic is not', () => {
  const { store } = memStore();
  const rule = addKnowledge(
    store,
    {
      type: 'rule',
      title: 'Every change goes through a PR against dev',
      body: 'Cut a branch from origin/dev in its own worktree, run the checks, push, open a PR against dev, merge when green.',
      scope: 'project',
    },
    USER,
  ).item;
  addKnowledge(store, { type: 'rule', title: 'Use pnpm', body: '', scope: 'project' }, USER);

  // Same rule, fewer words (an older or shorter copy).
  const dup = findSimilar(store, CTX, {
    type: 'rule',
    title: 'Changes go through PRs against dev',
    body: 'Branch from origin/dev in a worktree, open a PR against dev, merge when green.',
  });
  assert.equal(dup[0]?.item.id, rule.id);
  assert.ok(dup[0]!.similarity >= DUPLICATE_AT);

  // Same topic, different rule.
  const other = findSimilar(store, CTX, { type: 'rule', title: 'Squash-merge PRs', body: 'Delete the remote branch after merging; keep commit subjects lowercase.' });
  assert.ok(other.every((s) => s.similarity < DUPLICATE_AT));

  // Identical titles count even when the body is too short to compare; memories aren't rules.
  assert.equal(findSimilar(store, CTX, { type: 'rule', title: 'use PNPM', body: '' })[0]?.similarity, 1);
  assert.equal(findSimilar(store, CTX, { type: 'memory', title: 'Use pnpm', body: '' }).length, 0);

  // Superseded versions don't count; the excluded id doesn't either.
  const v2 = updateKnowledge(store, rule.id, { title: 'All changes go through a PR against dev' }, USER).item;
  const ids = findSimilar(store, CTX, { type: 'rule', title: v2.title, body: v2.body }).map((s) => s.item.id);
  assert.deepEqual(ids, [v2.id]);
  assert.deepEqual(findSimilar(store, CTX, { type: 'rule', title: v2.title, body: v2.body }, { exclude: [v2.id] }), []);
});
