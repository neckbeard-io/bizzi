// The speech model: where it comes from and its download. It isn't shipped with bizzi; each machine
// fetches it on request, pinned to one commit and checked against known hashes.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface ModelFile {
  name: string;
  size: number;
  sha256: string;
}

export interface VoiceModel {
  id: string;
  name: string;
  /** Base URL the file names are appended to. */
  url: string;
  files: readonly ModelFile[];
}

/** NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0, 25 European languages), int8, converted for sherpa-onnx. */
export const PARAKEET_V3: VoiceModel = {
  id: 'parakeet-tdt-0.6b-v3-int8',
  name: 'Parakeet v3',
  url: 'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/47ae16ffe8296c615b38407145d645adf5f9e8c0/',
  files: [
    { name: 'tokens.txt', size: 93_939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
    { name: 'bpe.vocab', size: 117_408, sha256: '41d5e71b3591642eff088151efd7acd4e750124cc0054c8ba9fa3245187a4804' },
    { name: 'joiner.int8.onnx', size: 6_355_277, sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98' },
    { name: 'decoder.int8.onnx', size: 11_845_274, sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5' },
    { name: 'encoder.int8.onnx', size: 653_312_901, sha256: '269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8' },
  ],
};

export const modelBytes = (m: VoiceModel): number => m.files.reduce((n, f) => n + f.size, 0);

const sizeOf = (path: string): Promise<number> => stat(path).then((s) => s.size, () => -1);

/** Every file is there with its size. Hashes are checked once, when a file is downloaded. */
export async function modelInstalled(dir: string, m: VoiceModel): Promise<boolean> {
  const sizes = await Promise.all(m.files.map((f) => sizeOf(join(dir, f.name))));
  return sizes.every((n, i) => n === m.files[i]!.size);
}

async function sha256(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/**
 * Download what's missing into `dir`. A partial file is kept as `<name>.part` and continued next time;
 * one whose hash is wrong is thrown away.
 */
export async function downloadModel(
  dir: string,
  m: VoiceModel,
  o: { fetch?: typeof fetch; signal?: AbortSignal; onProgress?: (received: number) => void } = {},
): Promise<void> {
  const get = o.fetch ?? fetch;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let done = 0;
  for (const f of m.files) {
    const path = join(dir, f.name);
    if ((await sizeOf(path)) !== f.size) {
      const part = `${path}.part`;
      let have = Math.max(0, await sizeOf(part));
      if (have > f.size) have = 0;
      if (have < f.size) {
        const res = await get(m.url + f.name, { ...(have > 0 ? { headers: { range: `bytes=${have}-` } } : {}), ...(o.signal ? { signal: o.signal } : {}) });
        if (!res.ok || !res.body) throw new Error(`downloading ${f.name} failed (HTTP ${res.status})`);
        // A server that ignores the range sends the whole file again.
        if (res.status !== 206) have = 0;
        let received = have;
        const count = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            received += chunk.length;
            o.onProgress?.(done + received);
            cb(received > f.size ? new Error(`${f.name} is larger than expected`) : null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), count, createWriteStream(part, { flags: have > 0 ? 'a' : 'w' }));
      }
      if ((await sha256(part)) !== f.sha256) {
        await rm(part, { force: true });
        throw new Error(`${f.name} doesn't match its checksum; try the download again`);
      }
      await rename(part, path);
    }
    done += f.size;
    o.onProgress?.(done);
  }
}
