// Extracts a ui layer (docs/fleet-updates.md §3): a gzipped tar of packages/ui/dist's contents, as
// scripts/release/tar.ts writes it (ustar, PAX headers for long paths, files only). Tars from other
// writers work too: a leading `./` is dropped, directory entries are created, and PAX / GNU long
// names are read. Anything that could write outside the target (absolute paths, `..`, links, devices)
// is refused, so a bad layer fails to stage instead of touching other files.
//
// Electron-free: the main process and plain Node tests both use it.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

/** Largest ui layer we unpack (the ui is a few MB; this only stops a runaway archive). */
export const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
export const MAX_ENTRIES = 50_000;

export interface ExtractResult {
  files: number;
  bytes: number;
}

/** Unpack the `.tar.gz` bytes into `dir` (created if needed). Throws on anything malformed or unsafe. */
export function extractTarGz(gz: Buffer, dir: string): ExtractResult {
  const tar = gunzipSync(gz, { maxOutputLength: MAX_UNPACKED_BYTES });
  return extractTar(tar, dir);
}

export function extractTar(tar: Buffer, dir: string): ExtractResult {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });
  let off = 0;
  let files = 0;
  let bytes = 0;
  let entries = 0;
  let paxPath: string | null = null;
  let longName: string | null = null;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break; // end of archive
    if (!checksumOk(h)) throw new Error(`ui layer: bad tar header checksum at byte ${off}`);
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156] ?? 0);
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error('ui layer: tar entry runs past the end of the archive');
    const data = tar.subarray(dataStart, dataEnd);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (++entries > MAX_ENTRIES) throw new Error('ui layer: too many tar entries');

    if (type === 'x') {
      paxPath = paxRecords(data)['path'] ?? null;
      continue;
    }
    if (type === 'g') continue; // global PAX header: nothing we use
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    const name = paxPath ?? longName ?? headerName(h);
    paxPath = null;
    longName = null;
    const rel = safeRelative(name);
    if (type === '5') {
      if (rel) mkdirSync(inside(root, rel), { recursive: true });
      continue;
    }
    if (type !== '0' && type !== '\0' && type !== '7') throw new Error(`ui layer: unsupported tar entry type '${type}' for ${name}`);
    if (!rel) throw new Error(`ui layer: tar file entry with an empty path`);
    const file = inside(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { mode: 0o644 });
    files++;
    bytes += size;
  }
  return { files, bytes };
}

/** `name` as a safe posix relative path ('' for the archive root), or throws. */
function safeRelative(name: string): string {
  let p = name.replaceAll('\\', '/');
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/\/+$/, '');
  if (p === '.' || p === '') return '';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new Error(`ui layer: absolute path in tar: ${name}`);
  const parts = p.split('/');
  if (parts.some((s) => s === '..' || s === '' || s === '.')) throw new Error(`ui layer: unsafe path in tar: ${name}`);
  return parts.join('/');
}

function inside(root: string, rel: string): string {
  const p = resolve(join(root, rel));
  if (p !== root && !p.startsWith(root + sep)) throw new Error(`ui layer: path escapes the target: ${rel}`);
  return p;
}

function headerName(h: Buffer): string {
  const name = cstr(h, 0, 100);
  const magic = cstr(h, 257, 6);
  const prefix = magic.startsWith('ustar') ? cstr(h, 345, 155) : '';
  return prefix ? `${prefix}/${name}` : name;
}

function cstr(b: Buffer, start: number, len: number): string {
  const s = b.subarray(start, start + len);
  const z = s.indexOf(0);
  return s.subarray(0, z === -1 ? len : z).toString('utf8');
}

function octal(b: Buffer, start: number, len: number): number {
  const s = cstr(b, start, len).trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw new Error(`ui layer: bad number in tar header: ${JSON.stringify(s)}`);
  return parseInt(s, 8);
}

function checksumOk(h: Buffer): boolean {
  const want = octal(h, 148, 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : (h[i] ?? 0);
  return sum === want;
}

/** PAX extended header records: `<len> <key>=<value>\n`. */
function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space === -1) break;
    const len = parseInt(data.subarray(i, space).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || i + len > data.length) break;
    const rec = data.subarray(space + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}
