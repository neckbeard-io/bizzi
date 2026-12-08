// Content-addressed layer blobs for fleet updates: `<dataDir>/updates/blobs/<sha256 hex>` (fleet-updates.md §4).
// Writes stream to a temp file next to the target, are hashed on the way and renamed into place only when
// the hash (and the expected size) match, so a blob on disk is always the bytes its name says.

import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { BizziError } from '@bizzi/protocol';

export const BLOB_HEX = /^[0-9a-f]{64}$/;

/** Thrown when a blob is bigger than allowed (HTTP 413). */
export class BlobTooLargeError extends BizziError {
  constructor(limit: number) {
    super('bad_request', `blob is larger than ${limit} bytes`, { limit });
  }
}

export interface BlobEntry {
  hex: string;
  size: number;
  mtimeMs: number;
}

export class BlobStore {
  readonly dir: string;
  readonly maxBlobBytes: number;

  constructor(dir: string, opts: { maxBlobBytes?: number } = {}) {
    this.dir = dir;
    this.maxBlobBytes = opts.maxBlobBytes ?? 2 * 1024 ** 3;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  path(hex: string): string {
    if (!BLOB_HEX.test(hex)) throw new BizziError('bad_request', 'not a sha256 hex digest');
    return join(this.dir, hex);
  }

  size(hex: string): number | undefined {
    try {
      const st = statSync(this.path(hex));
      return st.isFile() ? st.size : undefined;
    } catch {
      return undefined;
    }
  }

  has(hex: string): boolean {
    return this.size(hex) !== undefined;
  }

  /**
   * Stream `body` into the blob `hex`. Throws BlobTooLargeError past `maxBlobBytes` (or past `expectedSize`),
   * bad_request when the bytes don't hash to `hex` or don't add up to `expectedSize`.
   */
  async put(hex: string, body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, expectedSize?: number): Promise<number> {
    const target = this.path(hex);
    const limit = expectedSize !== undefined ? Math.min(expectedSize, this.maxBlobBytes) : this.maxBlobBytes;
    const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
    const out = createWriteStream(tmp, { mode: 0o600 });
    const hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of body) {
        size += chunk.length;
        if (size > limit) throw new BlobTooLargeError(limit);
        hash.update(chunk);
        if (!out.write(chunk)) await once(out, 'drain');
      }
      out.end();
      await once(out, 'finish');
      const got = hash.digest('hex');
      if (got !== hex) throw new BizziError('bad_request', `content hashes to sha256:${got}, not sha256:${hex}`);
      if (expectedSize !== undefined && size !== expectedSize) throw new BizziError('bad_request', `blob is ${size} bytes, expected ${expectedSize}`);
      renameSync(tmp, target);
      return size;
    } catch (err) {
      out.destroy();
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  delete(hex: string): void {
    rmSync(this.path(hex), { force: true });
  }

  list(): BlobEntry[] {
    const out: BlobEntry[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!BLOB_HEX.test(name)) continue;
      try {
        const st = statSync(join(this.dir, name));
        if (st.isFile()) out.push({ hex: name, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // removed meanwhile
      }
    }
    return out;
  }

  /** Drop temp files of uploads that died more than `olderThanMs` ago. */
  sweepTemp(now: number, olderThanMs: number): void {
    for (const name of readdirSync(this.dir)) {
      if (!name.includes('.tmp-')) continue;
      const p = join(this.dir, name);
      try {
        if (now - statSync(p).mtimeMs > olderThanMs) rmSync(p, { force: true });
      } catch {
        // gone
      }
    }
  }
}
