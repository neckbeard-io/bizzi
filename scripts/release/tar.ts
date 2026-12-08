// A small deterministic tar writer for fleet layers (docs/fleet-updates.md §3). The same tree gives the
// same bytes on any machine: entries sorted by path, fixed mtime, uid/gid 0, no user or group names,
// modes reduced to 0644 / 0755 (files) and 0777 (symlinks), and a gzip header with no time and a fixed
// OS byte. The compressed bytes also depend on the zlib doing it (see gzipHere). Plain ustar, with a PAX header for paths or link targets that don't fit. Only files and
// symlinks are written; extractors create the directories.

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { constants, gzipSync } from 'node:zlib';

/** 2000-01-01T00:00:00Z: a fixed, unremarkable mtime for every entry. */
export const TAR_MTIME = 946_684_800;

export interface TarEntry {
  /** Posix path relative to the archive root, no leading `./` or `/`. */
  path: string;
  /** 0o644 or 0o755 for files; symlinks are always 0o777. */
  mode: number;
  data?: Buffer;
  /** Set for a symlink. */
  linkTarget?: string;
}

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * The files and symlinks under `root`, as entries with paths relative to it (optionally under
 * `prefix`). `include` gets the relative posix path and decides; directories it rejects are skipped
 * whole when it rejects `<dir>/`.
 */
export function entriesFromDir(root: string, opts: { include?: (rel: string) => boolean; prefix?: string } = {}): TarEntry[] {
  const out: TarEntry[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (opts.include && !opts.include(`${r}/`)) continue;
        walk(p, r);
        continue;
      }
      if (opts.include && !opts.include(r)) continue;
      out.push(fileEntry(p, opts.prefix ? `${opts.prefix}/${r}` : r));
    }
  };
  walk(root, '');
  return out.sort(byPath);
}

/** One file or symlink on disk as an entry at `path`. */
export function fileEntry(abs: string, path: string): TarEntry {
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) return { path, mode: 0o777, linkTarget: readlinkSync(abs).replaceAll('\\', '/') };
  if (!st.isFile()) throw new Error(`tar: ${abs} is neither a file nor a symlink`);
  return { path, mode: st.mode & 0o111 ? 0o755 : 0o644, data: readFileSync(abs) };
}

/** An uncompressed tar of `entries`, sorted by path. */
export function packTar(entries: readonly TarEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const seen = new Set<string>();
  for (const e of [...entries].sort(byPath)) {
    if (!e.path || e.path.startsWith('/') || e.path.split('/').includes('..')) throw new Error(`tar: bad entry path ${e.path}`);
    if (seen.has(e.path)) throw new Error(`tar: duplicate entry ${e.path}`);
    seen.add(e.path);
    const isLink = e.linkTarget !== undefined;
    const data = isLink ? Buffer.alloc(0) : (e.data ?? Buffer.alloc(0));
    const mode = isLink ? 0o777 : e.mode & 0o111 ? 0o755 : 0o644;
    const split = splitName(e.path);
    const longLink = isLink && Buffer.byteLength(e.linkTarget!) > 100;
    if (!split || longLink) {
      let pax = '';
      if (!split) pax += paxRecord('path', e.path);
      if (longLink) pax += paxRecord('linkpath', e.linkTarget!);
      const body = Buffer.from(pax, 'utf8');
      chunks.push(header({ name: 'PaxHeader', prefix: '', mode: 0o644, size: body.length, type: 'x', link: '' }), pad(body));
    }
    const name = split ?? { name: e.path.slice(-100).replace(/^[^/]*\//, ''), prefix: '' };
    chunks.push(header({ ...name, mode, size: data.length, type: isLink ? '2' : '0', link: isLink && !longLink ? e.linkTarget! : '' }));
    if (data.length) chunks.push(pad(data));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

/** Compresses a whole buffer to gzip (level 9). */
export type Gzip = (data: Buffer) => Buffer;

/**
 * gzip in this process. Its bytes follow this Node's zlib, which changes between Node releases (not
 * between CPUs): the bundle compresses with a pinned Node instead (bundle.ts), so hashes match across
 * machines.
 */
export const gzipHere: Gzip = (data) => gzipSync(data, { level: constants.Z_BEST_COMPRESSION });

/** gzip with a deterministic header (mtime 0, OS byte fixed to Unix whatever platform built it). */
export function gzipDeterministic(data: Buffer, gzip: Gzip = gzipHere): Buffer {
  const gz = gzip(data);
  gz.writeUInt32LE(0, 4);
  gz[9] = 3;
  return gz;
}

/** `.tar.gz` bytes of `entries` plus their `sha256:<hex>`. */
export function packLayer(entries: readonly TarEntry[], gzip: Gzip = gzipHere): { bytes: Buffer; hash: string } {
  const bytes = gzipDeterministic(packTar(entries), gzip);
  return { bytes, hash: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
}

/** ustar keeps 100 bytes of name plus 155 of prefix, split at a `/`. null when it doesn't fit. */
function splitName(path: string): { name: string; prefix: string } | null {
  if (!/^[\x20-\x7e]*$/.test(path)) return null; // non-ASCII: PAX carries it as UTF-8
  if (path.length <= 100) return { name: path, prefix: '' };
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (prefix.length <= 155 && name.length <= 100 && name.length > 0) return { name, prefix };
  }
  return null;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body);
  // The length counts its own digits.
  let len = bodyLen + 1;
  while (bodyLen + String(len).length !== len) len = bodyLen + String(len).length;
  return `${len}${body}`;
}

function header(h: { name: string; prefix: string; mode: number; size: number; type: string; link: string }): Buffer {
  const b = Buffer.alloc(512);
  b.write(h.name, 0, 100, 'utf8');
  octal(b, 100, 8, h.mode);
  octal(b, 108, 8, 0);
  octal(b, 116, 8, 0);
  octal(b, 124, 12, h.size);
  octal(b, 136, 12, TAR_MTIME);
  b.write(h.type, 156, 1, 'ascii');
  b.write(h.link, 157, 100, 'utf8');
  b.write('ustar\0', 257, 6, 'ascii');
  b.write('00', 263, 2, 'ascii');
  octal(b, 329, 8, 0);
  octal(b, 337, 8, 0);
  b.write(h.prefix, 345, 155, 'utf8');
  b.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return b;
}

function octal(b: Buffer, offset: number, width: number, n: number): void {
  const s = n.toString(8).padStart(width - 1, '0');
  if (s.length > width - 1) throw new Error(`tar: ${n} doesn't fit in ${width} bytes`);
  b.write(s + '\0', offset, width, 'ascii');
}

function pad(data: Buffer): Buffer {
  const rem = data.length % 512;
  return rem ? Buffer.concat([data, Buffer.alloc(512 - rem)]) : data;
}
