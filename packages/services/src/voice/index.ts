// Voice input (spec §11.6): turns a recording from any client into text on this machine.

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BizziError, type VoiceStatus } from '@bizzi/protocol';
import { asParams, checkMachine, optString, reqString } from '../params.ts';
import type { ExtensionContext, NodeExtension } from '../types.ts';
import { MAX_SECONDS, SAMPLE_RATE } from './audio.ts';
import { createTranscriber, engineDir, type Transcriber } from './engine.ts';
import { buildFixup, type Fixup } from './fixup.ts';
import { downloadModel, modelBytes, modelInstalled, PARAKEET_V3, type VoiceModel } from './model.ts';
import { AMBIGUOUS_TERMS, COMMON_TERMS, workspaceTerms } from './terms.ts';

export { MAX_SECONDS as MAX_VOICE_SECONDS, pcm16ToFloat, splitAtPauses } from './audio.ts';
export { createTranscriber, engineDir, type Transcriber } from './engine.ts';
export { buildFixup } from './fixup.ts';
export { downloadModel, modelInstalled, PARAKEET_V3, type VoiceModel } from './model.ts';
export { AMBIGUOUS_TERMS, COMMON_TERMS, speakable, workspaceTerms } from './terms.ts';

export interface VoiceOptions {
  /** Where the model lives; it gets its own folder in here. */
  dir: string;
  model?: VoiceModel;
  fetch?: typeof fetch;
  /** Replace the recognizer (tests). */
  transcriber?: (modelDir: string) => Transcriber;
  /** Whether the engine runs on this machine (default: its native package is installed). */
  supported?: boolean;
}

export interface VoiceExtension extends NodeExtension {
  /** Resolves once a running download has ended. */
  idle(): Promise<void>;
}

const TERMS_TTL_MS = 5 * 60_000;

/** How the recognizer wants its phrases: words only, `/` separates them. */
const hotword = (term: string): string => term.replace(/[/:_@-]+/g, ' ').trim();

export function createVoiceExtension(o: VoiceOptions): VoiceExtension {
  const model = o.model ?? PARAKEET_V3;
  const dir = join(o.dir, model.id);
  const supported = o.supported ?? engineDir() !== undefined;
  const total = modelBytes(model);
  let download: { received: number; abort: AbortController; done: Promise<void> } | undefined;
  let error: string | undefined;
  let engine: Transcriber | undefined;
  const vocab = new Map<string, { at: number; hotwords: string[]; fix: Fixup }>();

  async function status(): Promise<VoiceStatus> {
    const base = { model: model.name, sizeBytes: total };
    if (!supported) return { ...base, state: 'unsupported' };
    if (download) return { ...base, state: 'downloading', receivedBytes: download.received };
    if (await modelInstalled(dir, model)) return { ...base, state: 'ready' };
    return { ...base, state: 'missing', ...(error ? { error } : {}) };
  }

  async function install(ctx: ExtensionContext): Promise<void> {
    if (download || (await modelInstalled(dir, model)) || download) return;
    error = undefined;
    const abort = new AbortController();
    const d = { received: 0, abort, done: Promise.resolve() };
    download = d;
    ctx.logger.log('info', 'downloading the speech model', { model: model.id, bytes: total });
    d.done = downloadModel(dir, model, { ...(o.fetch ? { fetch: o.fetch } : {}), signal: abort.signal, onProgress: (n) => (d.received = n) })
      .then(
        () => ctx.logger.log('info', 'speech model ready', { model: model.id }),
        (err: unknown) => {
          if (abort.signal.aborted) return;
          error = err instanceof Error ? err.message : String(err);
          ctx.logger.log('warn', 'speech model download failed', { model: model.id, err: error });
        },
      )
      .finally(() => (download = undefined));
  }

  async function terms(ctx: ExtensionContext, workspaceId: string | undefined): Promise<{ hotwords: string[]; fix: Fixup }> {
    const key = workspaceId ?? '';
    const known = vocab.get(key);
    if (known && Date.now() - known.at < TERMS_TTL_MS) return known;
    let own: string[] = [];
    if (workspaceId) {
      const ws = (await ctx.node.call('workspaces.list', {})).workspaces.find((w) => w.id === workspaceId);
      if (ws) own = await workspaceTerms(ws.path);
    }
    const all = [...new Set([ctx.node.machine.name, ...COMMON_TERMS, ...own])];
    const entry = { at: Date.now(), hotwords: [...new Set(all.map(hotword).filter(Boolean))], fix: buildFixup(COMMON_TERMS.filter((t) => !AMBIGUOUS_TERMS.has(t)), own) };
    vocab.set(key, entry);
    return entry;
  }

  return {
    methods: {
      'voice.status': async (raw, ctx) => {
        checkMachine(asParams(raw), ctx.node.machine.id);
        return { voice: await status() };
      },
      'voice.install': async (raw, ctx) => {
        checkMachine(asParams(raw), ctx.node.machine.id);
        if (!supported) throw new BizziError('unsupported', "voice input doesn't run on this kind of machine");
        await install(ctx);
        return { voice: await status() };
      },
      'voice.uninstall': async (raw, ctx) => {
        checkMachine(asParams(raw), ctx.node.machine.id);
        download?.abort.abort();
        await download?.done;
        engine?.stop();
        engine = undefined;
        error = undefined;
        await rm(dir, { recursive: true, force: true });
        return { voice: await status() };
      },
      'voice.transcribe': async (raw, ctx) => {
        const p = asParams(raw);
        checkMachine(p, ctx.node.machine.id);
        const pcm = Buffer.from(reqString(p, 'pcmBase64'), 'base64');
        if (pcm.length < 2) throw new BizziError('bad_request', 'the recording is empty');
        if (pcm.length > MAX_SECONDS * SAMPLE_RATE * 2) throw new BizziError('bad_request', `recordings can be ${MAX_SECONDS / 60} minutes long at most`);
        const s = await status();
        if (s.state !== 'ready') throw new BizziError('unsupported', 'the speech model is not on this machine yet');
        const { hotwords, fix } = await terms(ctx, optString(p, 'workspaceId') || undefined);
        engine ??= o.transcriber?.(dir) ?? createTranscriber(dir);
        const started = Date.now();
        // What was said never goes into the log.
        const text = fix(await engine.transcribe(pcm, hotwords).catch((err: unknown) => {
          throw new BizziError('internal', `couldn't transcribe the recording: ${err instanceof Error ? err.message : String(err)}`);
        }));
        ctx.logger.log('info', 'transcribed a recording', { seconds: Math.round(pcm.length / 2 / SAMPLE_RATE), ms: Date.now() - started });
        return { text };
      },
    },
    stop() {
      download?.abort.abort();
      engine?.stop();
    },
    idle: async () => {
      await download?.done;
    },
  };
}
