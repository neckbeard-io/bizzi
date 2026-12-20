// HTML files an agent names in a reply (spec §11.5): which text counts as a path to one, and what can be
// done with it from this window. Pure (no DOM), so the markdown worker and Node tests use it too.

/** Attribute on the links the markdown renderer makes; its value is the path as the agent wrote it. */
export const HTML_FILE_ATTR = 'data-html-file';

/** `example.com/page.html`: a web address without its scheme, not a folder. */
const HOST = /^(?:(?:[\w-]+\.)+(?:com|org|net|io|dev|app|ai|co|gov|edu|info|me|uk|de|eu|us)|localhost|\d{1,3}(?:\.\d{1,3}){3})$/i;
const ANCHORED = /^(?:~?[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/])/;

/** `file:///tmp/a.html` → `/tmp/a.html`; null for a file URL on another host or a malformed one. */
function fileUrlPath(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'file:' || (u.host !== '' && u.host !== 'localhost')) return null;
    return decodeURIComponent(u.pathname).replace(/^\/(?=[A-Za-z]:\/)/, '');
  } catch {
    return null;
  }
}

/** Rules every form shares: ends in `.html`/`.htm` after a real name, and isn't a URL, a glob or a template. */
function checkPath(p: string): string | null {
  if (p.length > 1024 || !/\.html?$/i.test(p)) return null;
  if (/^[\\/]{2}/.test(p)) return null; // //cdn/x.html, \\server\share
  const drive = /^[A-Za-z]:[\\/]/.test(p);
  if (/[\u0000-\u001f:*?"<>|${}`\u2026]/.test(drive ? p.slice(2) : p)) return null;
  const parts = p.split(/[\\/]/);
  const name = parts.at(-1)!;
  if (/^\.*html?$/i.test(name) || /^[\s.]*\.html?$/i.test(name)) return null;
  // `.../report.html` is shortened, `index.html/about.html` is a choice of two.
  if (parts.slice(0, -1).some((s) => /^\.{3,}$/.test(s) || /\.html?$/i.test(s))) return null;
  if (parts.length > 1 && HOST.test(parts[0]!)) return null;
  return p;
}

/** The HTML file a whole inline code span names, or null. Spaces are fine in a path, but a command isn't one. */
export function htmlPathInCode(text: string): string | null {
  const t = text.trim();
  if (/^file:\/\//i.test(t)) {
    const p = fileUrlPath(t);
    return p && checkPath(p);
  }
  const p = checkPath(t);
  if (!p || !/\s/.test(p)) return p;
  const [first = '', ...rest] = p.split(/\s+/);
  // `open /tmp/a.html`, `serve --dir a.html`, `./build.sh a.html`, `cat a.html`
  if (rest.some((w) => /^-/.test(w) || ANCHORED.test(w)) || /\.[a-z]{1,4}$/i.test(first)) return null;
  if (!/[\\/]/.test(first) && !/[A-Z]/.test(first)) return null;
  return p;
}

/** The HTML file a markdown link points at, or null. */
export function htmlPathInHref(href: string): string | null {
  const h = href.trim().replace(/[#?].*$/s, '');
  if (/^file:\/\//i.test(h)) {
    const p = fileUrlPath(h);
    return p && checkPath(p);
  }
  try {
    return checkPath(decodeURIComponent(h));
  } catch {
    return checkPath(h);
  }
}

export interface TextPiece {
  text: string;
  /** The path this piece links to; absent: plain text. */
  path?: string;
}

/**
 * Splits plain text into pieces, with the HTML file paths in it as their own. A path is a whole word, less
 * the quotes, brackets and punctuation around it. `glued`: the text touches something else on that side
 * (`<id>/report.html`), so its first or last word is only part of one.
 */
export function splitHtmlPaths(text: string, glued: { start?: boolean; end?: boolean } = {}): TextPiece[] {
  if (!/\.html?/i.test(text)) return [{ text }];
  const out: TextPiece[] = [];
  let done = 0;
  for (const m of text.matchAll(/[^\s\u2014]+/g)) {
    const word = m[0];
    if (word.length > 1200 || !/\.html?/i.test(word)) continue;
    if (glued.start && m.index === 0) continue;
    if (glued.end && m.index + word.length === text.length) continue;
    const lead = /^[([{"'\u201c\u2018\u00ab]*/.exec(word)![0].length;
    const core = word.slice(lead).replace(/(?:['\u2019]s)?[)\]}"'\u201d\u2019\u00bb.,;:!?\u2026\u3002\uff0c\u3001\uff09]*$/, '');
    const path = /^file:\/\//i.test(core) ? htmlPathInCode(core) : /[()[\]=,;&#]/.test(core) ? null : checkPath(core);
    if (!path) continue;
    const at = m.index + lead;
    if (at > done) out.push({ text: text.slice(done, at) });
    out.push({ text: core, path });
    done = at + core.length;
  }
  if (done < text.length) out.push({ text: text.slice(done) });
  return out;
}

// ---- what to do with one

/** Resolves `.` and `..`; keeps the separators the path uses. */
function normalize(p: string): string {
  const win = /^[A-Za-z]:[\\/]/.test(p);
  const sep = win && p.includes('\\') ? '\\' : '/';
  const out: string[] = [];
  for (const s of p.split(win ? /[\\/]+/ : /\/+/)) {
    if (s === '' || s === '.') continue;
    if (s === '..') {
      if (out.length > (win ? 1 : 0)) out.pop();
    } else out.push(s);
  }
  return (win ? '' : '/') + out.join(sep);
}

const isAbsolute = (p: string): boolean => /^(?:\/|[A-Za-z]:[\\/])/.test(p);

/** The full path on the session's machine. `~/…` stays as it is without `home`. */
export function fullHtmlPath(path: string, root: string, home?: string): string {
  if (/^~[\\/]/.test(path)) return home ? normalize(`${home}/${path.slice(2)}`) : path;
  return normalize(isAbsolute(path) ? path : `${root}/${path}`);
}

/** `full` relative to the workspace root with `/`, or null when it's outside it. */
export function insideWorkspace(full: string, root: string): string | null {
  const win = /^[A-Za-z]:/.test(root);
  const norm = (p: string): string => (win ? normalize(p).replaceAll('\\', '/') : normalize(p));
  if (!isAbsolute(full)) return null;
  const f = norm(full);
  const r = norm(root).replace(/\/$/, '');
  const starts = win ? f.toLowerCase().startsWith(`${r.toLowerCase()}/`) : f.startsWith(`${r}/`);
  return starts ? f.slice(r.length + 1) : null;
}

export type HtmlFilePlan =
  /** The desktop app opens the file itself. */
  | { kind: 'local'; path: string }
  /** The file is on another machine: read it there (`rel` to the workspace) and open a copy. */
  | { kind: 'fetch'; path: string; rel: string }
  /** Only its path can be copied; `why` says so. */
  | { kind: 'copy'; path: string; why: 'no-app' | 'old-app' | 'outside' | 'container' };

export interface HtmlFileContext {
  /** 'none': a browser or a phone. 'old': a desktop app that can't open files yet. */
  app: 'ok' | 'old' | 'none';
  /** The desktop app's own machine is the one the session runs on. */
  sameMachine: boolean;
  /** The session runs in a container on its machine; only the workspace folder is the same file there. */
  container: boolean;
  root: string;
  /** Home folder on the session's machine, when known. */
  home?: string;
}

export function planHtmlFile(path: string, c: HtmlFileContext): HtmlFilePlan {
  // A container has a home of its own.
  const full = fullHtmlPath(path, c.root, c.container ? undefined : c.home);
  if (c.app !== 'ok') return { kind: 'copy', path: full, why: c.app === 'old' ? 'old-app' : 'no-app' };
  const rel = insideWorkspace(full, c.root);
  if (c.container && rel === null) return { kind: 'copy', path: full, why: 'container' };
  if (c.sameMachine) return { kind: 'local', path: full };
  return rel === null ? { kind: 'copy', path: full, why: 'outside' } : { kind: 'fetch', path: full, rel };
}

/** Why the desktop app didn't open a file (apps/desktop/src/shared/html-file.ts `HtmlFileResult`). */
export type HtmlFileFailure = 'missing' | 'not-file' | 'not-html' | 'bad-path' | 'other-machine' | 'failed';
export type HtmlFileResult = { ok: true } | { ok: false; reason: HtmlFileFailure; error?: string };

/** `window.bizzi.htmlFiles`. The app checks every path itself and refuses a machine other than its own. */
export interface HtmlFilesBridge {
  /** The id of the app's own machine; null until its core has been up once. */
  machineId(): Promise<string | null>;
  open(f: { machineId: string; path: string }): Promise<HtmlFileResult>;
  /** Show it in Finder, or the platform's file manager. */
  reveal(f: { machineId: string; path: string }): Promise<HtmlFileResult>;
  /** Save `content` (read from another machine) as a local copy and open that. */
  openCopy(f: { name: string; content: string; encoding: 'utf8' | 'base64' }): Promise<HtmlFileResult>;
}

export function failureText(name: string, r: { reason: HtmlFileFailure; error?: string }): string {
  switch (r.reason) {
    case 'missing':
      return `${name} is gone`;
    case 'not-file':
      return `${name} isn't a file`;
    case 'not-html':
      return `${name} links to a file that isn't HTML, so it wasn't opened`;
    case 'bad-path':
      return `${name}: can't open this path`;
    case 'other-machine':
      return `${name} is on another machine`;
    case 'failed':
      return `Couldn't open ${name}${r.error ? `: ${r.error}` : ''}`;
  }
}

export function revealLabel(platform: string | undefined): string {
  return platform === 'darwin' ? 'Show in Finder' : platform === 'win32' ? 'Show in Explorer' : 'Show in file manager';
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).at(-1) || path;
}
