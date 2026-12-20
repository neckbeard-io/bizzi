// IPC for opening the HTML files an agent names in a reply (spec §11.5). The page asks, main decides:
// `parseHtmlFileRequest` checks the shape, main/html-file.ts the file.

/** Renderer → main, invoke: `HtmlFileRequest`. Answers the machine id for 'machine', else `HtmlFileResult`. */
export const IPC_HTML_FILE = 'bizzi:html-file';

export type HtmlFileRequest =
  | { op: 'machine' }
  /** `machineId`: where the page says the file is; main opens only files on its own machine. */
  | { op: 'open' | 'reveal'; machineId: string; path: string }
  /** A file read from another machine: save a copy and open it. */
  | { op: 'copy'; name: string; content: string; encoding: 'utf8' | 'base64' };

export type HtmlFileFailure = 'missing' | 'not-file' | 'not-html' | 'bad-path' | 'other-machine' | 'failed';
export type HtmlFileResult = { ok: true } | { ok: false; reason: HtmlFileFailure; error?: string };

/** Longest copy accepted, in characters (the page asks for at most 6 MB; base64 adds a third). */
export const HTML_COPY_MAX_CHARS = 10 * 1024 * 1024;

export function parseHtmlFileRequest(v: unknown): HtmlFileRequest | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  switch (r['op']) {
    case 'machine':
      return { op: 'machine' };
    case 'open':
    case 'reveal': {
      const { machineId, path } = r;
      if (typeof machineId !== 'string' || typeof path !== 'string' || path.length === 0 || path.length > 4096) return null;
      return { op: r['op'], machineId, path };
    }
    case 'copy': {
      const { name, content, encoding } = r;
      if (typeof name !== 'string' || typeof content !== 'string' || content.length > HTML_COPY_MAX_CHARS) return null;
      if (encoding !== 'utf8' && encoding !== 'base64') return null;
      return { op: 'copy', name, content, encoding };
    }
    default:
      return null;
  }
}
