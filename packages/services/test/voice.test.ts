import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  AMBIGUOUS_TERMS,
  buildFixup,
  COMMON_TERMS,
  createTranscriber,
  createVoiceExtension,
  downloadModel,
  engineDir,
  modelInstalled,
  pcm16ToFloat,
  speakable,
  splitAtPauses,
  workspaceTerms,
  type VoiceModel,
} from '../src/index.ts';
import { harness, tempDir } from './helpers.ts';

const files = { 'tokens.txt': 'a b c', 'model.onnx': 'x'.repeat(5000) };
const model: VoiceModel = {
  id: 'test-model',
  name: 'Test',
  url: 'https://models.example/',
  files: Object.entries(files).map(([name, body]) => ({ name, size: body.length, sha256: createHash('sha256').update(body).digest('hex') })),
};
const serve = (bodies: Record<string, string>, seen: string[] = []): typeof fetch =>
  (async (url: string, init?: RequestInit) => {
    const name = String(url).slice(model.url.length);
    const range = new Headers(init?.headers).get('range');
    seen.push(range ? `${name} ${range}` : name);
    const body = bodies[name];
    if (body === undefined) return new Response('no', { status: 404 });
    return range ? new Response(body.slice(Number(/\d+/.exec(range)![0])), { status: 206 }) : new Response(body);
  }) as typeof fetch;

describe('voice fix-up', () => {
  const fix = buildFixup(COMMON_TERMS.filter((t) => !AMBIGUOUS_TERMS.has(t)), ['packages/ui', 'set-up', 'hub.ts', 'install:local', 'autoGrow.ts', 'feat/voice-input', 'NOTICE', 'LICENSE', 'Models']);
  it('writes spoken names as they are typed', () => {
    for (const [said, typed] of [
      ['The composer in packages slash UI needs it', 'The composer in packages/ui needs it'],
      ['Bump nothing in package dot JSON, please', 'Bump nothing in package.json, please'],
      ['Merge it with GHPR merge', 'Merge it with gh pr merge'],
      ['Why is the web socket reconnecting?', 'Why is the WebSocket reconnecting?'],
      ['Change the use effect', 'Change the useEffect'],
      ['run install colon local', 'run install:local'],
      ['the diff in hub ts', 'the diff in hub.ts'],
      ['look at auto grow dot T S', 'look at autoGrow.ts'],
      ['push feat slash voice dash input', 'push feat/voice-input'],
      ['in the work tree', 'in the worktree'],
    ]) assert.equal(fix(said!), typed);
  });
  it('leaves ordinary English alone', () => {
    for (const s of ['Set up the test and read me the log.', 'Rebase this, then react to it.', 'Did you install local builds?', 'The packages arrived at the main node.', 'Did you notice the license on both models?', '']) assert.equal(fix(s), s);
    assert.equal(buildFixup([])('as is'), 'as is');
  });
});

describe('voice terms and audio', () => {
  it("takes a workspace's own names", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'packages', 'ui'), { recursive: true });
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shop', scripts: { 'build:ui': '', test: '' } }));
    writeFileSync(join(dir, '.env'), '');
    const terms = await workspaceTerms(dir);
    for (const t of ['shop', 'packages/ui', 'build:ui', 'package.json']) assert.ok(terms.includes(t), t);
    assert.ok(!terms.some((t) => t.includes('node_modules') || t.includes('.env')));
    assert.deepEqual(await workspaceTerms(join(dir, 'gone')), ['gone']);
    assert.equal(speakable('20261223-dump.sql'), false);
  });
  it('reads PCM and cuts long audio at a pause, losing nothing', () => {
    assert.deepEqual([...pcm16ToFloat(new Uint8Array([0, 0, 0, 0x80, 0, 0x40]))], [0, -1, 0.5]);
    const rate = 1000;
    const loud = new Float32Array(70 * rate).fill(0.5);
    loud.fill(0, 25 * rate, 26 * rate);
    const pieces = splitAtPauses(loud, rate);
    assert.equal(pieces.reduce((n, p) => n + p.length, 0), loud.length);
    assert.ok(pieces.every((p) => p.length <= 30 * rate));
    assert.ok(pieces[0]!.length >= 25 * rate && pieces[0]!.length <= 26 * rate, String(pieces[0]!.length));
  });
});

describe('voice model download', () => {
  it('downloads, continues a partial file and reports progress', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'model.onnx.part'), files['model.onnx'].slice(0, 2000));
    const seen: string[] = [];
    let last = 0;
    await downloadModel(dir, model, { fetch: serve(files, seen), onProgress: (n) => (last = n) });
    assert.deepEqual(seen, ['tokens.txt', 'model.onnx bytes=2000-']);
    assert.equal(last, 5005);
    assert.equal(await modelInstalled(dir, model), true);
  });
  it('throws away a file that is not the pinned one', async () => {
    const dir = tempDir();
    await assert.rejects(downloadModel(dir, model, { fetch: serve({ ...files, 'model.onnx': 'y'.repeat(5000) }) }), /checksum/);
    await assert.rejects(downloadModel(dir, model, { fetch: serve({ ...files, 'model.onnx': 'x'.repeat(6000) }) }), /larger than expected/);
    assert.equal(existsSync(join(dir, 'model.onnx')), false);
  });
});

describe('voice.* methods', () => {
  it('missing → download → transcribe → remove', async () => {
    const heard: { bytes: number; hotwords: string[] }[] = [];
    const ext = createVoiceExtension({
      dir: tempDir(),
      model,
      supported: true,
      fetch: serve(files),
      transcriber: () => ({ transcribe: async (pcm, hotwords) => (heard.push({ bytes: pcm.length, hotwords }), 'open package dot JSON'), stop() {} }),
    });
    const h = await harness({ extensions: [ext] });
    try {
      const pcmBase64 = Buffer.alloc(3200).toString('base64');
      assert.equal((await h.call(ext, 'voice.status')).voice.state, 'missing');
      await assert.rejects(h.call(ext, 'voice.transcribe', { pcmBase64 }), { code: 'unsupported' });
      assert.equal((await h.call(ext, 'voice.install')).voice.state, 'downloading');
      await ext.idle();
      assert.equal((await h.call(ext, 'voice.status')).voice.state, 'ready');
      assert.deepEqual(await h.call(ext, 'voice.transcribe', { pcmBase64 }), { text: 'open package.json' });
      assert.equal(heard[0]!.bytes, 3200);
      assert.ok(heard[0]!.hotwords.includes('node test') && !heard[0]!.hotwords.some((w) => w.includes('/')));
      await assert.rejects(h.call(ext, 'voice.transcribe', { pcmBase64: '' }), { code: 'bad_request' });
      await assert.rejects(h.call(ext, 'voice.transcribe', { pcmBase64: Buffer.alloc(9_600_002).toString('base64') }), { code: 'bad_request' });
      assert.equal((await h.call(ext, 'voice.uninstall')).voice.state, 'missing');
    } finally {
      await h.close();
    }
  });
  it('a failed download says why, and can be tried again', async () => {
    const ext = createVoiceExtension({ dir: tempDir(), model, supported: true, fetch: serve({}) });
    const h = await harness({ extensions: [ext] });
    try {
      await h.call(ext, 'voice.install');
      await ext.idle();
      const { voice } = await h.call(ext, 'voice.status');
      assert.equal(voice.state, 'missing');
      assert.match(voice.error, /404/);
    } finally {
      await h.close();
    }
  });
  it('the engine process: a model that will not load is an error, not a crash of the node', { skip: engineDir() ? false : 'no engine for this platform' }, async () => {
    const t = createTranscriber(tempDir());
    await assert.rejects(t.transcribe(new Uint8Array(3200), []));
    t.stop();
  });
});
