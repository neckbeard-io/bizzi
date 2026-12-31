import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HistoryCollector,
  approvalOptions,
  formContent,
  formQuestions,
  mergeModels,
  modelsFromConfig,
  optionFor,
  toAcpMcpServers,
  toContentBlocks,
  toolKindFor,
  unifiedDiff,
} from '../src/index.ts';

describe('ACP mapping', () => {
  it('turns input blocks into prompt content', () => {
    assert.deepEqual(
      toContentBlocks([
        { type: 'text', text: 'look' },
        { type: 'text', text: '' },
        { type: 'image', mediaType: 'image/png', dataBase64: 'AAA' },
        { type: 'file', path: '/repo/a b.png' },
        { type: 'file', path: '/repo/notes.md' },
      ]),
      [
        { type: 'text', text: 'look' },
        { type: 'image', data: 'AAA', mimeType: 'image/png' },
        { type: 'resource_link', uri: 'file:///repo/a%20b.png', name: 'a b.png', mimeType: 'image/png' },
        { type: 'resource_link', uri: 'file:///repo/notes.md', name: 'notes.md' },
      ],
    );
  });

  it('passes MCP servers, HTTP ones only when the agent takes them', () => {
    const servers = { mem: { type: 'stdio' as const, command: 'mem', env: { A: '1' } }, web: { type: 'http' as const, url: 'https://x', headers: { H: 'v' } } };
    assert.deepEqual(toAcpMcpServers(servers, undefined), { servers: [{ name: 'mem', command: 'mem', args: [], env: [{ name: 'A', value: '1' }] }], skipped: ['web'] });
    assert.deepEqual(toAcpMcpServers(servers, { http: true }).servers[1], { type: 'http', name: 'web', url: 'https://x', headers: [{ name: 'H', value: 'v' }] });
  });

  it('maps tool kinds', () => {
    assert.equal(toolKindFor('execute'), 'shell');
    assert.equal(toolKindFor('delete'), 'edit');
    assert.equal(toolKindFor('fetch'), 'web');
    assert.equal(toolKindFor('think'), 'other');
    assert.equal(toolKindFor('other', 'mcp_github_create_issue'), 'mcp');
  });

  it('writes unified diffs for new, changed and unchanged files', () => {
    assert.equal(unifiedDiff({ path: '/r/new.txt', newText: 'a\nb\n' }), ['--- /dev/null', '+++ b/r/new.txt', '@@ -0,0 +1,2 @@', '+a', '+b'].join('\n'));
    assert.equal(unifiedDiff({ path: 'x', oldText: 'same\n', newText: 'same\n' }), ['--- a/x', '+++ b/x'].join('\n'));
    const lines = Array.from({ length: 10 }, (_, i) => `l${i}`);
    const changed = [...lines];
    changed[5] = 'L5';
    assert.equal(
      unifiedDiff({ path: 'f', oldText: lines.join('\n'), newText: changed.join('\n') }),
      ['--- a/f', '+++ b/f', '@@ -3,7 +3,7 @@', ' l2', ' l3', ' l4', '-l5', '+L5', ' l6', ' l7', ' l8'].join('\n'),
    );
  });

  it('maps permission options both ways', () => {
    const options = [
      { optionId: 'a', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'r', name: 'Reject always', kind: 'reject_always' as const },
    ];
    assert.deepEqual(approvalOptions(options), ['allow', 'deny']);
    assert.equal(optionFor('allow_always', options)?.optionId, 'a', 'falls back to allowing once');
    assert.equal(optionFor('deny', options)?.optionId, 'r');
    assert.equal(optionFor('deny', [options[0]!]), undefined);
  });

  it('reads models and efforts from config options', () => {
    const models = modelsFromConfig([
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'b', options: [{ group: 'g', name: 'G', options: [{ value: 'a', name: 'a' }, { value: 'b', name: 'Bee', description: 'the bee' }] }] },
    ]);
    assert.deepEqual(models, [{ id: 'a' }, { id: 'b', label: 'Bee', description: 'the bee', isDefault: true }]);
    assert.deepEqual(modelsFromConfig(undefined), []);
  });

  it('gives thinking levels only to the model they belong to, and keeps the listed default', () => {
    const live = modelsFromConfig([
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'b', options: [{ value: 'a', name: 'a' }, { value: 'b', name: 'b' }] },
      { id: 'thought_level', name: 'Level', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
    ]);
    assert.deepEqual(live, [{ id: 'a' }, { id: 'b', isDefault: true, efforts: ['low'] }]);
    assert.deepEqual(mergeModels([{ id: 'a', isDefault: true, efforts: ['low', 'xhigh'] }], live), [{ id: 'a', efforts: ['low', 'xhigh'], isDefault: true }, { id: 'b', efforts: ['low'] }]);
  });

  it('turns a form into questions and answers into typed content', () => {
    const { questions, fields } = formQuestions({
      type: 'object',
      properties: {
        name: { type: 'string', title: 'Name' },
        tags: { type: 'array', items: { anyOf: [{ const: 'x', title: 'Ex' }] }, title: 'Tags' } as never,
        size: { type: 'string', enum: ['s', 'm'] },
        ratio: { type: 'number', description: 'A ratio' },
      },
    });
    assert.deepEqual(questions, [
      { id: 'name', text: 'Name', allowText: true },
      { id: 'tags', text: 'Tags', options: [{ label: 'Ex' }], multiSelect: true },
      { id: 'size', text: 'size', options: [{ label: 's' }, { label: 'm' }] },
      { id: 'ratio', text: 'A ratio', allowText: true },
    ]);
    assert.deepEqual(formContent(fields, { name: 'Ann', tags: 'Ex', size: 'm', ratio: '0.5' }), { name: 'Ann', tags: ['x'], size: 'm', ratio: 0.5 });
    assert.throws(() => formContent(fields, { ratio: 'half' }), /expected a number/);
  });

  it('collects replayed history into items', () => {
    const h = new HistoryCollector();
    h.add({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'one ' } });
    h.add({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'two' } });
    h.add({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hidden' } });
    h.add({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } });
    h.add({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'three' } });
    assert.deepEqual(h.finish(), [
      { kind: 'user', text: 'one two' },
      { kind: 'assistant', text: 'reply' },
      { kind: 'user', text: 'three' },
    ]);
  });
});
