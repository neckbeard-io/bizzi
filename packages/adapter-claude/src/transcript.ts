import { createReadStream } from 'node:fs';
import { access, open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ImportedHistoryItem, NativeSession } from '@bizzi/protocol';
import { toolKind, toolTitle } from './mapping.ts';

/**
 * Whether Claude Code has a transcript for `sessionId` (`<config>/projects/<project>/<id>.jsonl`).
 * Claude Code writes it only once the first message is sent, so a session that was started but
 * never used has none and can't be resumed. `undefined` when it can't tell.
 */
export async function hasTranscript(sessionId: string, env: Record<string, string | undefined>): Promise<boolean | undefined> {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  let dirs: string[];
  try {
    dirs = (await readdir(projects, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? false : undefined;
  }
  const found = await Promise.all(
    dirs.map((d) =>
      access(join(projects, d, `${sessionId}.jsonl`)).then(
        () => true,
        () => false,
      ),
    ),
  );
  return found.includes(true);
}

/** How much of each transcript's start and end is read for its first prompt and latest title. */
const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 64 * 1024;
const PREVIEW_CHARS = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Claude Code's project directory name for `cwd`: every character but [A-Za-z0-9] becomes `-`. */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Claude Code's conversations whose working directory is `cwd`, newest first (`sessions.native`):
 * `<config>/projects/<project>/<uuid>.jsonl`. Only the start and end of each file are read, for the
 * first prompt, its start time and the latest title. Transcripts without a user prompt are skipped.
 */
export async function listTranscripts(
  cwd: string,
  opts: { limit: number; env: Record<string, string | undefined> },
): Promise<Omit<NativeSession, 'sessionId'>[]> {
  const projects = join(opts.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  const want = projectDirName(cwd);
  let dirs: string[];
  try {
    dirs = (await readdir(projects, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && (d.name === want || (want.length > 200 && d.name.startsWith(want.slice(0, 200)))))
      .map((d) => join(projects, d.name));
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw e;
  }
  const files: { path: string; ref: string; mtime: number }[] = [];
  for (const dir of dirs) {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith('.jsonl') || !UUID.test(name.slice(0, -6))) continue;
      const path = join(dir, name);
      const st = await stat(path).catch(() => undefined);
      if (st?.isFile()) files.push({ path, ref: name.slice(0, -6), mtime: st.mtimeMs });
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out: Omit<NativeSession, 'sessionId'>[] = [];
  for (const f of files) {
    if (out.length >= opts.limit) break;
    const info = await readTranscriptSummary(f.path).catch(() => undefined);
    // A different directory can map to the same project name (`/a.b` and `/a-b`): trust the recorded cwd.
    if (!info || !info.preview || (info.cwd !== undefined && info.cwd !== cwd)) continue;
    const s: Omit<NativeSession, 'sessionId'> = { agent: 'claude', ref: f.ref, preview: info.preview, updatedAt: new Date(f.mtime).toISOString() };
    if (info.title) s.title = info.title;
    if (info.startedAt) s.startedAt = info.startedAt;
    out.push(s);
  }
  return out;
}

interface TranscriptSummary {
  cwd?: string;
  preview?: string;
  title?: string;
  startedAt?: string;
}

async function readTranscriptSummary(path: string): Promise<TranscriptSummary> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const head = await readChunk(fh, 0, Math.min(size, HEAD_BYTES));
    const tail = size > HEAD_BYTES ? await readChunk(fh, Math.max(HEAD_BYTES, size - TAIL_BYTES), size) : '';
    const out: TranscriptSummary = {};
    let aiTitle: string | undefined;
    let customTitle: string | undefined;
    const scan = (text: string, isHead: boolean): void => {
      const lines = text.split('\n');
      // A chunk cut mid-line starts or ends with a partial record: JSON.parse rejects it and it's skipped.
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        let d: Record<string, unknown>;
        try {
          d = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (d.type === 'ai-title' && typeof d.aiTitle === 'string') aiTitle = d.aiTitle;
        else if (d.type === 'custom-title' && typeof d.customTitle === 'string') customTitle = d.customTitle;
        if (!isHead) continue;
        if (out.cwd === undefined && typeof d.cwd === 'string') out.cwd = d.cwd;
        if (out.startedAt === undefined && typeof d.timestamp === 'string') out.startedAt = d.timestamp;
        if (out.preview === undefined && d.type === 'user' && !d.isMeta && !d.isSidechain) {
          const text = userText(d.message);
          if (text) out.preview = text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text;
        }
      }
    };
    scan(head, true);
    if (tail) scan(tail, false);
    const title = customTitle ?? aiTitle;
    if (title?.trim()) out.title = title.trim();
    return out;
  } finally {
    await fh.close();
  }
}

async function readChunk(fh: Awaited<ReturnType<typeof open>>, from: number, to: number): Promise<string> {
  const buf = Buffer.alloc(Math.max(0, to - from));
  const { bytesRead } = await fh.read(buf, 0, buf.length, from);
  return buf.subarray(0, bytesRead).toString('utf8');
}

/** A real prompt's text: not a tool result, slash-command wrapper or injected notice (they start with `<`). */
function userText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const content = (message as { content?: unknown }).content;
  let text: string | undefined;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    const parts = content.filter((b): b is { type: 'text'; text: string } => !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string');
    if (parts.length === 0) return undefined;
    text = parts.map((b) => b.text).join(' ');
  }
  const t = text?.replace(/\s+/g, ' ').trim();
  if (!t || t.startsWith('<') || t.startsWith('Caveat:') || t.startsWith('[Request interrupted')) return undefined;
  return t;
}

/** Longest message text kept per imported entry. */
const HISTORY_TEXT_CHARS = 4000;

/** The transcript file of `ref`: under `cwd`'s project first, else any project. */
async function findTranscript(ref: string, cwd: string, env: Record<string, string | undefined>): Promise<string | undefined> {
  if (!UUID.test(ref)) return undefined;
  const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  const exists = (p: string): Promise<boolean> =>
    access(p).then(
      () => true,
      () => false,
    );
  const direct = join(projects, projectDirName(cwd), `${ref}.jsonl`);
  if (await exists(direct)) return direct;
  const dirs = await readdir(projects).catch(() => [] as string[]);
  for (const d of dirs) {
    const p = join(projects, d, `${ref}.jsonl`);
    if (await exists(p)) return p;
  }
  return undefined;
}

/**
 * A Claude Code transcript as imported history (`history.imported`): the user's prompts, Claude's
 * replies and one line per tool call, oldest first, keeping the last `maxItems`. Subagent, meta and
 * compaction-summary records are left out. `undefined` when there's no transcript.
 */
export async function readTranscriptHistory(
  ref: string,
  opts: { cwd: string; maxItems: number; env: Record<string, string | undefined> },
): Promise<{ items: ImportedHistoryItem[]; omitted: number } | undefined> {
  const path = await findTranscript(ref, opts.cwd, opts.env);
  if (!path) return undefined;
  const items: ImportedHistoryItem[] = [];
  let total = 0;
  // Claude Code writes one record per content block, so a reply's text can span records with the same message id.
  let lastAssistantId: string | undefined;
  const push = (item: ImportedHistoryItem): void => {
    items.push(item);
    total++;
    if (items.length > opts.maxItems) items.shift();
  };
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.startsWith('{')) continue;
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (d.isSidechain || d.isMeta || d.isCompactSummary) continue;
    const at = typeof d.timestamp === 'string' ? d.timestamp : undefined;
    if (d.type === 'user') {
      const text = userText(d.message);
      if (!text) continue;
      lastAssistantId = undefined;
      push({ kind: 'user', text: clip(text), ...(at ? { at } : {}) });
      continue;
    }
    if (d.type !== 'assistant') continue;
    const msg = d.message as { id?: unknown; content?: unknown } | undefined;
    if (!msg || !Array.isArray(msg.content)) continue;
    const id = typeof msg.id === 'string' ? msg.id : undefined;
    for (const b of msg.content as Record<string, unknown>[]) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        const prev = items[items.length - 1];
        if (id && id === lastAssistantId && prev?.kind === 'assistant') prev.text = clip(`${prev.text}\n\n${b.text.trim()}`);
        else push({ kind: 'assistant', text: clip(b.text.trim()), ...(at ? { at } : {}) });
        lastAssistantId = id;
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        push({ kind: 'tool', name: b.name, toolKind: toolKind(b.name), text: toolTitle(b.name, b.input), ...(at ? { at } : {}) });
        lastAssistantId = undefined;
      }
    }
  }
  return { items, omitted: total - items.length };
}

function clip(text: string): string {
  return text.length > HISTORY_TEXT_CHARS ? `${text.slice(0, HISTORY_TEXT_CHARS - 1)}…` : text;
}
