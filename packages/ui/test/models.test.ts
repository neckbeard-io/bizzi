import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelOption } from '@bizzi/protocol';
import { defaultModelHint, effortsFor, findModel, modelName } from '../src/lib/models.ts';

const MODELS: ModelOption[] = [
  { id: 'default', resolvesTo: 'claude-opus-5-6', label: 'Default (recommended)', isDefault: true, efforts: ['low', 'high'] },
  { id: 'opus', resolvesTo: 'claude-opus-5-6', label: 'Opus 5.6', efforts: ['low', 'high', 'max'] },
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
];

test('a full id and its alias are the same model, never the default row', () => {
  assert.equal(findModel(MODELS, 'claude-opus-5-6')?.id, 'opus');
  assert.equal(modelName(MODELS, 'opus'), 'Opus 5.6');
  assert.equal(modelName(MODELS, 'claude-opus-5-6'), 'Opus 5.6');
  assert.equal(modelName(MODELS, 'claude-opus-5-5'), 'Opus 5.5');
});

test('an alias always says its version; the default is named by the model it runs', () => {
  const older: ModelOption[] = [
    { id: 'default', resolvesTo: 'claude-opus-5-5', label: 'Default', description: 'Use the default model', isDefault: true },
    { id: 'opus', resolvesTo: 'claude-opus-5-5', label: 'Opus' },
  ];
  assert.equal(modelName(older, 'opus'), 'Opus 5.5');
  assert.equal(modelName(older, 'claude-opus-5-5'), 'Opus 5.5');
  assert.equal(defaultModelHint(older), 'Opus 5.5');
  assert.equal(defaultModelHint([{ id: 'local/qwen', label: 'Qwen', isDefault: true }]), 'Qwen');
  assert.equal(defaultModelHint([{ id: 'local/qwen' }]), undefined);
});

test('an unlisted Claude id is made readable; other ids are kept', () => {
  assert.equal(modelName(undefined, 'claude-opus-5-5'), 'Opus 5.5');
  assert.equal(modelName([], 'claude-sonnet-5'), 'Sonnet 5');
  assert.equal(modelName([], 'claude-haiku-4-5-20251001'), 'Haiku 4.5');
  assert.equal(modelName([], 'claude-opus-4-20250514'), 'Opus 4');
  assert.equal(modelName([], 'claude-opus-4-6[1m]'), 'Opus 4.6 (1M context)');
  assert.equal(modelName([], 'gpt-5.5-codex'), 'gpt-5.5-codex');
  assert.equal(modelName([], 'bedrock/claude-opus-5-5'), 'bedrock/claude-opus-5-5');
});

test('efforts follow the model behind a full id', () => {
  assert.deepEqual(effortsFor(MODELS, 'claude-opus-5-6', ['x']), ['low', 'high', 'max']);
  assert.deepEqual(effortsFor(MODELS, '', ['x']), ['low', 'high']);
  assert.deepEqual(effortsFor(MODELS, 'claude-opus-5-5', ['x']), ['x']);
  assert.deepEqual(effortsFor([{ id: 'claude-haiku-4-5', efforts: [] }], 'claude-haiku-4-5', ['x']), [], 'a model without effort offers none');
});
