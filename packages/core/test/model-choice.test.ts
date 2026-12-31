import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { BizziError, type AgentAdapter, type ModelOption } from '@bizzi/protocol';
import { resolveModelChoice } from '../src/model-choice.ts';
import { FakeAdapter, type FakeAdapterOptions } from '../src/testing/index.ts';
import { makeNode, tempDir, waitFor } from './helpers.ts';

/** What `agy acp` 1.6.6 offers: levels differ per model, and an orchestrator takes none. */
const AGY: ModelOption[] = [
  { id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
];
const LEVELS = ['low', 'medium', 'high', 'xhigh'];

const refused = (re: RegExp) => (e: unknown) => e instanceof BizziError && e.code === 'bad_request' && re.test(e.message);

test('a name with the effort at its end, as `agy models` prints it, is split into model and effort', () => {
  const pick = (model: string, effort?: string) => {
    const { row: _row, ...r } = resolveModelChoice('agy', AGY, LEVELS, { model, ...(effort ? { effort } : {}) });
    return r;
  };
  assert.deepEqual(pick('gemini-4-carbon-high'), { model: 'gemini-4-carbon', effort: 'high' });
  assert.deepEqual(pick('gemini-4-neon-xhigh'), { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.deepEqual(pick('gemini-4-carbon-high', 'high'), { model: 'gemini-4-carbon', effort: 'high' }, 'saying it twice is fine');
  assert.deepEqual(pick('gemini-4-carbon', 'low'), { model: 'gemini-4-carbon', effort: 'low' });
  assert.deepEqual(pick('gemini-pro-orchestrator-neon'), { model: 'gemini-pro-orchestrator-neon' }, 'a listed name is never split');
  assert.throws(() => pick('gemini-4-carbon-high', 'low'), refused(/names effort high, but effort is low/));
  assert.throws(() => pick('gemini-4-carbon-xhigh'), refused(/gemini-4-carbon has no effort "xhigh".*low, medium, high$/));
});

test('unknown models and efforts are refused with the valid ones', () => {
  assert.throws(() => resolveModelChoice('agy', AGY, LEVELS, { model: 'gemini-4-carbn' }), refused(/no model "gemini-4-carbn".*gemini-4-neon, gemini-4-carbon, /));
  assert.throws(() => resolveModelChoice('agy', AGY, LEVELS, { model: 'gemini-4-carbon', effort: 'xhigh' }), refused(/low, medium, high$/));
  assert.throws(() => resolveModelChoice('agy', AGY, LEVELS, { model: 'gemini-pro-orchestrator', effort: 'high' }), refused(/takes no effort level/));
  assert.throws(() => resolveModelChoice('agy', AGY, LEVELS, { effort: 'huge' }), refused(/gemini-4-neon has no effort "huge"/), 'no model: the default one counts');
  assert.throws(() => resolveModelChoice('codex', [{ id: 'gpt' }], LEVELS, { model: 'gpt', effort: 'huge' }), refused(/low, medium, high, xhigh$/), "the agent's levels when a model lists none");
  const many = Array.from({ length: 200 }, (_, i) => ({ id: `p/m${i}` }));
  assert.throws(() => resolveModelChoice('opencode', many, LEVELS, { model: 'nope' }), refused(/and 140 more/));
});

test('aliases, the full ids they stand for, the 1M suffix and provider/model#level are known names', () => {
  const claude: ModelOption[] = [{ id: 'default', resolvesTo: 'claude-opus-5-6', isDefault: true }, { id: 'opus', resolvesTo: 'claude-opus-5-6' }];
  for (const model of ['opus', 'opus[1m]', 'claude-opus-5-6', 'claude-opus-5-6[1m]']) assert.equal(resolveModelChoice('claude', claude, LEVELS, { model }).model, model);
  const oc = resolveModelChoice('opencode', [{ id: 'p/m', efforts: ['high'] }], LEVELS, { model: 'p/m#high' });
  assert.deepEqual([oc.model, oc.effort], ['p/m', 'high']);
});

async function setup(t: import('node:test').TestContext, agy: FakeAdapter, more: AgentAdapter[] = []) {
  const tmp = tempDir();
  const node = await makeNode(join(tmp.path, 'data'), [new FakeAdapter(), agy, ...more]);
  t.after(async () => {
    await node.close();
    tmp.cleanup();
  });
  const { workspace } = await node.call('workspace.create', { path: join(tmp.path, 'ws'), create: true });
  const { session: parent } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude' });
  await waitFor(() => node.sessions.get(parent.id).session.status === 'idle', 5000, 'parent idle');
  return { node, workspace, parent };
}

class FakeAgy extends FakeAdapter {
  readonly models: ModelOption[];
  constructor(o: Partial<FakeAdapterOptions> = {}, models = AGY) {
    super({ agent: 'agy', capabilities: agyCaps, ...o });
    this.models = models;
  }
  async listModels(): Promise<ModelOption[]> {
    return this.models;
  }
}

const agyCaps = { permissionModes: ['default'], effort: LEVELS };

test('session_start: "gemini-4-carbon-high" runs Carbon at high; a wrong name starts nothing', async (t) => {
  const agy = new FakeAgy();
  const { node, parent } = await setup(t, agy);
  const orch = node.orchestration;
  const r = await orch.startHelper(parent.id, { agent: 'agy', prompt: 'hi', model: 'gemini-4-carbon-high' });
  assert.equal(r.session.model, 'gemini-4-carbon');
  assert.equal(r.session.effort, 'high');
  assert.deepEqual(r.notes, []);
  assert.equal(agy.last?.opts.model, 'gemini-4-carbon');
  assert.equal(agy.last?.opts.effort, 'high');

  const before = node.sessions.list().length;
  await assert.rejects(orch.startHelper(parent.id, { agent: 'agy', prompt: 'hi', model: 'gemini-9' }), refused(/Valid models: gemini-4-neon/));
  await assert.rejects(orch.startHelper(parent.id, { agent: 'agy', prompt: 'hi', model: 'gemini-4-carbon', effort: 'xhigh' }), refused(/Valid levels/));
  assert.equal(node.sessions.list().length, before);
});

test('an agent that runs another model than asked is reported in notes, then once more only when it changes', async (t) => {
  const agy = new FakeAgy({ runs: { model: 'gemini-4-neon' } });
  const { node, parent } = await setup(t, agy);
  const orch = node.orchestration;
  const r = await orch.startHelper(parent.id, { agent: 'agy', prompt: 'hi', model: 'gemini-4-carbon', effort: 'high' });
  assert.deepEqual(r.notes, ['the helper runs model gemini-4-neon, not gemini-4-carbon as asked for']);
  const first = await orch.wait(parent.id, r.session.id, 'done', 5000);
  assert.equal(first.notes, undefined, 'already said');
  agy.last!.emitEvent({ type: 'session.info', data: { model: 'gemini-pro-orchestrator' } });
  const later = await orch.wait(parent.id, r.session.id, 'done', 5000);
  assert.deepEqual(later.notes, ['the helper runs model gemini-pro-orchestrator, not gemini-4-carbon as asked for']);
  assert.equal((await orch.read(parent.id, r.session.id)).model, 'gemini-pro-orchestrator');
});

test('without a list nothing is refused, and the notes say it was not checked', async (t) => {
  const agy = new FakeAgy({ capabilities: { ...agyCaps, models: 'dynamic' } }, []);
  const { node, parent } = await setup(t, agy);
  const r = await node.orchestration.startHelper(parent.id, { agent: 'agy', prompt: 'hi', model: 'whatever' });
  assert.equal(r.session.model, 'whatever');
  assert.match(r.notes.join(), /could not check the model "whatever"/);
});

test("a hive's default effort gives way to the effort in the name, and is left out where the model has none", async (t) => {
  const agy = new FakeAgy();
  const { node, workspace } = await setup(t, agy);
  await node.call('prefs.set', { prefs: { agentProfiles: [{ id: 'p', agent: 'agy', name: 'Default', effort: 'xhigh' }], preferredProfiles: { agy: 'p' } } } as never);
  const { session: hive } = await node.call('session.create', { workspaceId: workspace.id, agent: 'claude', role: 'hive' });
  await waitFor(() => node.sessions.get(hive.id).session.status === 'idle', 5000, 'hive idle');
  const start = (model?: string) => node.orchestration.startHelper(hive.id, { agent: 'agy', prompt: 'hi', ...(model ? { model } : {}) });
  assert.equal((await start('gemini-4-carbon-high')).session.effort, 'high');
  assert.equal((await start('gemini-4-neon')).session.effort, 'xhigh');
  const r = await start('gemini-4-carbon');
  assert.equal(r.session.effort, undefined);
  assert.match(r.notes.join(), /left out the default effort "xhigh"/);
});
