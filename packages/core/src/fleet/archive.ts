// Reading fleet layers (docs/fleet-updates.md §3): `.tar.gz` layers from the bundle builder
// (scripts/release/tar.ts: ustar plus PAX headers) and the official nodejs.org archives (`.tar.gz`, which
// may use GNU long names, and `.zip` on Windows).
//
// Extraction is defensive, since a layer is data from the network even after its hash checks out: no
// absolute paths, no `..`, symlinks must point inside the destination, nothing is written through a
// symlink that leaves it, and modes are reduced to 0644 / 0755. Streams, so a 200 MB Node tarball never
// sits in memory whole.

import { closeSync, createReadStream, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createGunzip, inflateRawSync } from 'node:zlib';

export interface TarEntryInfo {
  /** Posix path as stored (leading `./` removed). */
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  mode: number;
  size: number;
  linkTarget?: string;
}

/** Receives one file's bytes. */
export interface EntrySink {
  write(chunk: Buffer): void;
  end(): void;
}

const BLOCK = 512;

function cstr(b: Buffer, start: number, len: number): string {
  const s = b.subarray(start, start + len);
  const nul = s.indexOf(0);
  return s.subarray(0, nul === -1 ? s.length : nul).toString('utf8');
}

function octal(b: Buffer, start: number, len: number): number {
  const s = cstr(b, start, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw new Error(`tar: bad number field ${JSON.stringify(s)}`);
  return parseInt(s, 8);
}

function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return sum === octal(h, 148, 8);
}

function parsePax(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    const sp = body.indexOf(0x20, i);
    if (sp === -1) break;
    const len = Number(body.subarray(i, sp).toString('ascii'));
    if (!Number.isInteger(len) || len <= 0) break;
    const rec = body.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Walk an uncompressed tar stream. `on` gets each entry and returns a sink for its bytes (files only), or
 * nothing to skip them. Handles ustar, PAX (`x`, `g`) and GNU long names (`L`, `K`).
 */
export async function walkTar(chunks: AsyncIterable<Buffer>, on: (e: TarEntryInfo) => EntrySink | void): Promise<void> {
  let buf: Buffer = Buffer.alloc(0);
  // The entry whose data is being read.
  let remaining = 0;
  let padding = 0;
  let sink: EntrySink | undefined;
  let meta: Buffer[] | undefined;
  let metaKind: 'pax' | 'gpax' | 'longname' | 'longlink' | undefined;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  let ended = false;

  const finishData = () => {
    if (sink) sink.end();
    sink = undefined;
    if (meta && metaKind) {
      const body = Buffer.concat(meta);
      if (metaKind === 'pax') pax = { ...pax, ...parsePax(body) };
      else if (metaKind === 'longname') longName = cstr(body, 0, body.length);
      else if (metaKind === 'longlink') longLink = cstr(body, 0, body.length);
    }
    meta = undefined;
    metaKind = undefined;
  };

  const header = (h: Buffer) => {
    if (h.every((x) => x === 0)) {
      ended = true;
      return;
    }
    if (!checksumOk(h)) throw new Error('tar: header checksum mismatch');
    const typeFlag = String.fromCharCode(h[156]!);
    const magic = cstr(h, 257, 6);
    const prefix = magic.startsWith('ustar') ? cstr(h, 345, 155) : '';
    let path = cstr(h, 0, 100);
    if (prefix) path = `${prefix}/${path}`;
    let size = octal(h, 124, 12);
    const mode = octal(h, 100, 8);
    let link = cstr(h, 157, 100);
    remaining = size;
    padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L' || typeFlag === 'K') {
      meta = [];
      metaKind = typeFlag === 'x' ? 'pax' : typeFlag === 'g' ? 'gpax' : typeFlag === 'L' ? 'longname' : 'longlink';
      if (size === 0) finishData();
      return;
    }
    if (pax.path) path = pax.path;
    if (longName) path = longName;
    if (pax.linkpath) link = pax.linkpath;
    if (longLink) link = longLink;
    if (pax.size && /^\d+$/.test(pax.size)) {
      size = Number(pax.size);
      remaining = size;
      padding = (BLOCK - (size % BLOCK)) % BLOCK;
    }
    pax = {};
    longName = undefined;
    longLink = undefined;
    path = path.replace(/^(\.\/)+/, '');
    const type: TarEntryInfo['type'] =
      typeFlag === '0' || typeFlag === '\0' || typeFlag === '7' ? 'file' : typeFlag === '5' ? 'dir' : typeFlag === '2' ? 'symlink' : 'other';
    const info: TarEntryInfo = { path, type, mode, size: type === 'file' ? size : 0 };
    if (type === 'symlink') info.linkTarget = link;
    const s = on(info);
    sink = type === 'file' && s ? s : undefined;
    if (remaining === 0) finishData();
  };

  for await (const chunk of chunks) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (ended) return;
      if (remaining > 0) {
        if (buf.length === 0) break;
        const n = Math.min(remaining, buf.length);
        const part = buf.subarray(0, n);
        if (sink) sink.write(part);
        else if (meta) meta.push(Buffer.from(part));
        buf = buf.subarray(n);
        remaining -= n;
        if (remaining === 0) finishData();
        continue;
      }
      if (padding > 0) {
        const n = Math.min(padding, buf.length);
        buf = buf.subarray(n);
        padding -= n;
        if (padding > 0) break;
        continue;
      }
      if (buf.length < BLOCK) break;
      const h = buf.subarray(0, BLOCK);
      buf = buf.subarray(BLOCK);
      header(h);
    }
  }
  if (remaining > 0 || (meta && metaKind)) throw new Error('tar: archive is truncated');
}

/** The chunks of a gzip file, decompressed. */
export function gunzipFile(file: string): AsyncIterable<Buffer> {
  return createReadStream(file).pipe(createGunzip());
}

/** A safe relative posix path inside the destination, or throws. */
export function safeRelPath(path: string): string {
  const p = path.replace(/\/+$/, '');
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\\') || p.includes('\0')) throw new Error(`unsafe path in archive: ${JSON.stringify(path)}`);
  const parts = p.split('/');
  if (parts.some((s) => s === '..' || s === '')) throw new Error(`unsafe path in archive: ${JSON.stringify(path)}`);
  return parts.filter((s) => s !== '.').join('/');
}

function inside(root: string, p: string): boolean {
  const r = relative(root, p);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

export interface ExtractOptions {
  /** Map an archive path to a path under `dest` (posix, relative), or null to skip it. Default: as is. */
  map?: (path: string) => string | null;
}

/**
 * Extract a `.tar.gz` into `dest` (created). Files and symlinks only; directories come with them. Returns
 * the number of files written.
 */
export async function extractTarGz(file: string, dest: string, opts: ExtractOptions = {}): Promise<number> {
  mkdirSync(dest, { recursive: true });
  const root = realpathSync(dest);
  let files = 0;
  const target = (rel: string): string => {
    const abs = join(root, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    // Nothing may be written through a symlink that leaves the destination.
    if (!inside(root, realpathSync(dirname(abs)))) throw new Error(`archive path ${rel} leaves the destination`);
    try {
      if (lstatSync(abs).isDirectory()) throw new Error(`archive path ${rel} is a directory on disk`);
      rmSync(abs, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return abs;
  };
  await walkTar(gunzipFile(file), (e) => {
    if (e.type !== 'file' && e.type !== 'symlink') return;
    const raw = safeRelPath(e.path);
    const mapped = opts.map ? opts.map(raw) : raw;
    if (mapped === null) return;
    const rel = safeRelPath(mapped);
    if (e.type === 'symlink') {
      const t = e.linkTarget ?? '';
      if (!t || isAbsolute(t) || t.includes('\\')) throw new Error(`unsafe symlink ${rel} -> ${t}`);
      const abs = target(rel);
      if (!inside(root, resolve(dirname(abs), t))) throw new Error(`symlink ${rel} -> ${t} leaves the destination`);
      symlinkSync(t, abs);
      return;
    }
    const abs = target(rel);
    const fd = openSync(abs, 'wx', e.mode & 0o111 ? 0o755 : 0o644);
    files++;
    return {
      write: (chunk) => {
        let off = 0;
        while (off < chunk.length) off += writeSync(fd, chunk, off);
      },
      end: () => closeSync(fd),
    };
  });
  return files;
}

/** One entry of a `.zip` (stored or deflated) whose name matches, or undefined. For Node's Windows archive. */
export function readZipEntry(file: string, match: (name: string) => boolean): Buffer | undefined {
  const zip = readFileSync(file);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip: no end of central directory');
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central directory');
    const method = zip.readUInt16LE(p + 10);
    const compSize = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (!match(name)) continue;
    if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error('zip: bad local header');
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + compSize);
    if (method === 0) return Buffer.from(data);
    if (method === 8) return inflateRawSync(data);
    throw new Error(`zip: unsupported compression method ${method}`);
  }
  return undefined;
}

