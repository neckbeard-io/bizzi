// Opens the HTML files an agent names in a reply (spec §11.5) in the default app. The path comes from the
// page, so nothing about it is trusted: symlinks are resolved first, and only a regular file whose real
// name ends in .html or .htm is handed to the system, so a link can't launch an app or a script.
// Electron-free so it can be unit-tested.

import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { LogLevel } from '@bizzi/protocol';
import { parseHtmlFileRequest, type HtmlFileFailure, type HtmlFileResult } from '../shared/html-file.ts';

const HTML = /\.html?$/i;
/** Copies of files from other machines are removed after this long. */
const COPY_MAX_AGE_MS = 7 * 24 * 3600_000;

export type ResolvedHtmlFile = { file: string } | { reason: HtmlFileFailure; error?: string };

/** The real path of the HTML file at `path` (absolute, or `~/…`), or why it isn't one that may be opened. */
export async function resolveHtmlFile(path: string, o: { home: string; platform: NodeJS.Platform }): Promise<ResolvedHtmlFile> {
  const p = /^~[\\/]/.test(path) ? join(o.home, path.slice(2)) : path;
  if (p.includes('\0') || !isAbsolute(p)) return { reason: 'bad-path' };
  // Windows: a share (\\host\…) would send this user's credentials there; a colon past the drive names a
  // file's alternate stream.
  if (o.platform === 'win32' && (/^[\\/]{2}/.test(p) || p.slice(2).includes(':'))) return { reason: 'bad-path' };
  if (!HTML.test(p)) return { reason: 'not-html' };
  try {
    const file = await realpath(p);
    if (!(await stat(file)).isFile()) return { reason: 'not-file' };
    return HTML.test(file) ? { file } : { reason: 'not-html' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { reason: 'missing' } : { reason: 'failed', error: code ?? String(err) };
  }
}

/** A file name for a copy: the last part of `name`, without characters a file system may refuse. Null when it isn't HTML. */
export function copyName(name: string): string | null {
  const base = (name.split(/[\\/]/).at(-1) ?? '').replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '_').replace(/^\.+/, '');
  const m = /^(.+)(\.html?)$/i.exec(base);
  return m ? m[1]!.slice(0, 60) + m[2]! : null;
}

export interface HtmlFilesOptions {
  /** This computer's machine id; null until its core has been up once. */
  machineId: () => string | null;
  home: string;
  platform: NodeJS.Platform;
  copiesDir: string;
  /** Opens a file in its default app; resolves to an error message, or ''. */
  openPath: (file: string) => Promise<string>;
  showInFolder: (file: string) => void;
  log: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;
}

export class HtmlFiles {
  readonly #o: HtmlFilesOptions;
  constructor(o: HtmlFilesOptions) {
    this.#o = o;
  }

  /** Answers one `IPC_HTML_FILE` request; `raw` is whatever the page sent. */
  async handle(raw: unknown): Promise<HtmlFileResult | string | null> {
    const req = parseHtmlFileRequest(raw);
    if (!req) return { ok: false, reason: 'bad-path' };
    if (req.op === 'machine') return this.#o.machineId();
    const res = req.op === 'copy' ? await this.#copy(req.name, req.content, req.encoding) : await this.#local(req.op, req.machineId, req.path);
    this.#o.log(res.ok ? 'info' : 'warn', 'html file', { op: req.op, ...res });
    return res;
  }

  async #local(op: 'open' | 'reveal', machineId: string, path: string): Promise<HtmlFileResult> {
    if (machineId !== this.#o.machineId()) return { ok: false, reason: 'other-machine' };
    const r = await resolveHtmlFile(path, this.#o);
    if ('reason' in r) return { ok: false, ...r };
    if (op === 'open') return this.#open(r.file);
    this.#o.showInFolder(r.file);
    return { ok: true };
  }

  async #copy(name: string, content: string, encoding: 'utf8' | 'base64'): Promise<HtmlFileResult> {
    const base = copyName(name);
    if (!base) return { ok: false, reason: 'not-html' };
    let file: string;
    try {
      await mkdir(this.#o.copiesDir, { recursive: true, mode: 0o700 });
      await this.#prune();
      file = join(await mkdtemp(join(this.#o.copiesDir, 'f-')), base);
      await writeFile(file, Buffer.from(content, encoding), { mode: 0o600, flag: 'wx' });
    } catch (err) {
      return { ok: false, reason: 'failed', error: (err as NodeJS.ErrnoException).code ?? String(err) };
    }
    return this.#open(file);
  }

  async #open(file: string): Promise<HtmlFileResult> {
    const error = await this.#o.openPath(file);
    return error ? { ok: false, reason: 'failed', error } : { ok: true };
  }

  async #prune(): Promise<void> {
    for (const name of await readdir(this.#o.copiesDir)) {
      if (!name.startsWith('f-')) continue;
      const dir = join(this.#o.copiesDir, name);
      const st = await stat(dir).catch(() => null);
      if (st && Date.now() - st.mtimeMs > COPY_MAX_AGE_MS) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
