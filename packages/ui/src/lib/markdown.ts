// Markdown → safe HTML. Pure (no DOM), so it runs in a web worker and in Node tests.
import { Marked } from 'marked';
import type { Token, Tokens } from 'marked';
import { HTML_FILE_ATTR, htmlPathInCode, htmlPathInHref, splitHtmlPaths } from './htmlFiles.ts';
import type { TextPiece } from './htmlFiles.ts';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESC[c] ?? c);
}

const SAFE_URL = /^(https?:|mailto:|#|\/|\.\/|\.\.\/)/i;

export function safeUrl(href: string | null | undefined): string | null {
  if (!href) return null;
  const h = href.trim();
  // Relative paths without a scheme are fine; anything with a scheme must be allow-listed.
  if (SAFE_URL.test(h)) return h;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(h)) return h;
  return null;
}

/** Like `escapeHtml`, but entities the agent wrote (`&amp;`) stay: what marked does for text. */
function escapeText(s: string): string {
  return s.replace(/[<>"']|&(?!(?:#\d{1,7}|#x[a-f0-9]{1,6}|\w+);)/gi, (c) => ESC[c] ?? c);
}

// A path to an HTML file (htmlFiles.ts) becomes a link without an href, so nothing happens unless the
// view around it handles the click (views/session/htmlFileLinks.ts).
function htmlFileLink(path: string, inner: string): string {
  return `<a class="html-file" role="link" tabindex="0" ${HTML_FILE_ATTR}="${escapeHtml(path)}">${inner}</a>`;
}

/** Text and code inside a link: that link wins. */
const inLink = new WeakSet<object>();
/** Text that touches its neighbours without a space, so its first or last word is only part of one. */
const glued = new WeakMap<object, { start: boolean; end: boolean }>();

function noteInline(tokens: readonly Token[]): void {
  tokens.forEach((t, i) => {
    if (t.type !== 'text') return;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    glued.set(t, { start: !!prev && prev.type !== 'br' && !/\s$/.test(prev.raw), end: !!next && next.type !== 'br' && !/^\s/.test(next.raw) });
  });
}

function noteLinked(tokens: readonly Token[]): void {
  for (const t of tokens) {
    inLink.add(t);
    if ('tokens' in t && t.tokens) noteLinked(t.tokens);
  }
}

/** Notes on a token's children, taken before they're looked at. */
function noteChildren(token: Token): void {
  if (token.type === 'link') noteLinked((token as Tokens.Link).tokens);
  else if (token.type === 'table') for (const c of [...(token as Tokens.Table).header, ...(token as Tokens.Table).rows.flat()]) noteInline(c.tokens);
  else if ('tokens' in token && token.tokens) noteInline(token.tokens);
}

/** The pieces of a text token when it names an HTML file outside a link, else null. */
function htmlPieces(token: Tokens.Text | Tokens.Escape): TextPiece[] | null {
  if (token.type !== 'text' || ('tokens' in token && token.tokens) || token.escaped || inLink.has(token)) return null;
  const pieces = splitHtmlPaths(token.text, glued.get(token));
  return pieces.some((p) => p.path) ? pieces : null;
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  async: false,
  walkTokens: noteChildren,
  renderer: {
    text(token: Tokens.Text | Tokens.Escape): string | false {
      const pieces = htmlPieces(token);
      if (!pieces) return false;
      return pieces.map((p) => (p.path ? htmlFileLink(p.path, escapeText(p.text)) : escapeText(p.text))).join('');
    },
    codespan(token: Tokens.Codespan): string | false {
      const path = inLink.has(token) ? null : htmlPathInCode(token.text);
      return path ? htmlFileLink(path, `<code>${escapeHtml(token.text)}</code>`) : false;
    },
    // Raw HTML from agents is shown as text, never injected.
    html(token: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(token.text);
    },
    link(this: unknown, token: Tokens.Link): string {
      const inner = (this as { parser: { parseInline(t: Tokens.Link['tokens']): string } }).parser.parseInline(token.tokens);
      const file = htmlPathInHref(token.href);
      if (file) return htmlFileLink(file, inner);
      const href = safeUrl(token.href);
      if (!href) return inner;
      const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
      return `<a href="${escapeHtml(href)}"${title} target="_blank" rel="noopener noreferrer">${inner}</a>`;
    },
    image(token: Tokens.Image): string {
      // No remote image loads from agent output; show the alt text as a link instead.
      const href = safeUrl(token.href);
      const alt = escapeHtml(token.text || 'image');
      return href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">[${alt}]</a>` : `[${alt}]`;
    },
    code(token: Tokens.Code): string {
      const lang = (token.lang ?? '').match(/^\S*/)?.[0] ?? '';
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      return `<pre><code${cls}>${escapeHtml(token.text)}</code></pre>\n`;
    },
  },
});

export function renderMarkdown(text: string): string {
  return marked.parse(text, { async: false }) as string;
}

/** Something a reply links to: a web address, or the path of an HTML file as the agent wrote it. */
export interface MarkdownRef {
  kind: 'url' | 'file';
  target: string;
  /** The link's own text; for a bare address or path, the same as `target`. */
  text: string;
}

function plainText(tokens: readonly Token[]): string {
  return tokens.map((t) => ('tokens' in t && t.tokens ? plainText(t.tokens) : 'text' in t && typeof t.text === 'string' ? t.text : '')).join('');
}

/**
 * What `text` links to, in order: the links `renderMarkdown` makes, plus web addresses in inline code, which
 * it leaves as code. Code blocks don't count.
 */
export function markdownRefs(text: string): MarkdownRef[] {
  const out: MarkdownRef[] = [];
  marked.walkTokens(marked.lexer(text), (token) => {
    noteChildren(token);
    if (token.type === 'link' || token.type === 'image') {
      const link = token as Tokens.Link | Tokens.Image;
      const file = link.type === 'link' ? htmlPathInHref(link.href) : null;
      const label = link.type === 'link' ? plainText(link.tokens) : link.text;
      if (file) out.push({ kind: 'file', target: file, text: label });
      else if (/^https?:\/\//i.test(link.href)) out.push({ kind: 'url', target: link.href, text: label });
    } else if (token.type === 'codespan' && !inLink.has(token)) {
      const code = (token as Tokens.Codespan).text.trim();
      const file = htmlPathInCode(code);
      if (file) out.push({ kind: 'file', target: file, text: code });
      else if (/^https?:\/\/[^\s<>{}$*`\u2026]+$/i.test(code) && !code.includes('...')) out.push({ kind: 'url', target: code, text: code });
    } else if (token.type === 'text') {
      for (const p of htmlPieces(token as Tokens.Text) ?? []) if (p.path) out.push({ kind: 'file', target: p.path, text: p.text });
    }
  });
  return out;
}
