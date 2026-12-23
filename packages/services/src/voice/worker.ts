// The recognizer's own process (forked by engine.ts): the model takes 1–2 GB and decoding blocks, so neither
// belongs in the node, and quitting gives the memory back. One request at a time, in order.

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pcm16ToFloat, SAMPLE_RATE, splitAtPauses } from './audio.ts';

export interface WorkerRequest {
  id: number;
  pcm: Uint8Array;
  hotwords: string[];
}
export type WorkerReply = { id: number; text: string } | { id: number; error: string };

interface Stream {
  acceptWaveform(o: { sampleRate: number; samples: Float32Array }): void;
}
interface Recognizer {
  createStream(hotwords?: string): Stream;
  decode(s: Stream): void;
  getResult(s: Stream): { text: string };
}

const [dir, threads] = process.argv.slice(2);
const file = (name: string): string => join(dir!, name);

let recognizer: Recognizer | undefined;
function load(): Recognizer {
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as { OfflineRecognizer: new (config: unknown) => Recognizer };
  return new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: file('encoder.int8.onnx'), decoder: file('decoder.int8.onnx'), joiner: file('joiner.int8.onnx') },
      tokens: file('tokens.txt'),
      numThreads: Number(threads) || 2,
      provider: 'cpu',
      debug: 0,
      modelType: 'nemo_transducer',
      modelingUnit: 'bpe',
      bpeVocab: file('bpe.vocab'),
    },
    decodingMethod: 'modified_beam_search',
    maxActivePaths: 4,
    hotwordsScore: 1.5,
  });
}

process.on('message', (m: WorkerRequest) => {
  let reply: WorkerReply;
  try {
    recognizer ??= load();
    const texts: string[] = [];
    for (const samples of splitAtPauses(pcm16ToFloat(m.pcm))) {
      const s = m.hotwords.length > 0 ? recognizer.createStream(m.hotwords.join('/')) : recognizer.createStream();
      s.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
      recognizer.decode(s);
      texts.push(recognizer.getResult(s).text.trim());
    }
    reply = { id: m.id, text: texts.filter(Boolean).join(' ') };
  } catch (err) {
    reply = { id: m.id, error: err instanceof Error ? err.message : String(err) };
  }
  process.send!(reply);
});
// The node is gone: nothing left to do.
process.on('disconnect', () => process.exit(0));
