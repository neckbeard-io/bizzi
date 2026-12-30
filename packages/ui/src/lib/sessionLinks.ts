// What a session's replies link to, for the Links tab (spec §11.5). Pure (no DOM).
import type { MessageItem, Timeline } from '@bizzi/client';
import { fileName, fullHtmlPath, insideWorkspace } from './htmlFiles.ts';
import type { MarkdownRef } from './markdown.ts';

export type LinkGroup = 'work' | 'files' | 'web';

export interface SessionLink {
  /** One per target in a session. */
  key: string;
  group: LinkGroup;
  /** The address, or the file's path as the agent wrote it. */
  target: string;
  title: string;
  detail?: string;
  /** The reply that mentioned it last, and when. */
  itemId: string;
  ts: string;
}

const mayLink = new WeakMap<MessageItem, boolean>();

/** The agent's finished replies that may link to something, oldest first. Runs on every store change, so it's cheap. */
export function linkMessages(tl: Pick<Timeline, 'order' | 'items'> | undefined): MessageItem[] {
  const out: MessageItem[] = [];
  for (const id of tl?.order ?? []) {
    const item = tl?.items[id];
    if (item?.kind !== 'message' || item.role !== 'assistant' || item.streaming || item.parentToolId) continue;
    let may = mayLink.get(item);
    if (may === undefined) mayLink.set(item, (may = /https?:\/\/|www\.|\.html?/i.test(item.text)));
    if (may) out.push(item);
  }
  return out;
}

interface WorkItem {
  title: string;
  kind: string;
}

/** A pull request or an issue on GitHub or GitLab, on any host. */
function workItem(url: URL): WorkItem | null {
  const gh = /^\/[^/]+\/([^/]+)\/(pull|issues)\/(\d+)(?:\/([\w-]+))?/.exec(url.pathname);
  const gl = gh ? null : /^\/.+\/([^/]+)\/-\/(merge_requests|issues)\/(\d+)(?:\/([\w-]+))?/.exec(url.pathname);
  const m = gh ?? gl;
  if (!m) return null;
  const [, repo, what, n, page] = m;
  const part = page ?? (url.hash.length > 1 ? 'comment' : '');
  const mark = what === 'merge_requests' ? '!' : '#';
  return {
    title: `${repo} ${mark}${n}${part ? ` · ${part}` : ''}`,
    kind: what === 'pull' ? 'Pull request' : what === 'issues' ? 'Issue' : 'Merge request',
  };
}

/** The link's own text when it says more than the address: not an address, a number, or "here". */
function ownWords(text: string): string | null {
  const t = text.replaceAll('&amp;', '&').replace(/\s+/g, ' ').trim();
  if (!t || /^(?:https?:\/\/|www\.)/i.test(t)) return null;
  if (/^(?:here|link|this|this link|pr|pull request|issue)$/i.test(t)) return null;
  if (/^(?:(?:pr|mr|pull request|merge request|issue)\s*)?(?:[\w.-]+(?:\/[\w.-]+)*\s*)?[#!]?\d+$/i.test(t)) return null;
  return t;
}

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function describe(ref: MarkdownRef, root: string): Pick<SessionLink, 'key' | 'group' | 'title' | 'detail'> | null {
  if (ref.kind === 'file') {
    const full = fullHtmlPath(ref.target, root);
    return { key: `file:${full}`, group: 'files', title: fileName(full), detail: insideWorkspace(full, root) ?? full };
  }
  const url = parse(ref.target);
  if (!url) return null;
  const key = `url:${url.href.replace(/\/$/, '')}`;
  const words = ownWords(ref.text);
  const work = workItem(url);
  if (work) return { key, group: 'work', title: work.title, detail: words ?? work.kind };
  const address = (url.host.replace(/^www\./, '') + url.pathname + url.search + url.hash).replace(/\/$/, '');
  return words && words !== address ? { key, group: 'web', title: words, detail: address } : { key, group: 'web', title: address };
}

/**
 * Every target once, the latest mentioned first; in one reply, in its order. A later bare mention keeps the
 * words an earlier one gave it. `root`: the workspace folder, so `out/a.html` and its full path are one file.
 */
export function sessionLinks(messages: readonly MessageItem[], root: string, refsOf: (m: MessageItem) => readonly MarkdownRef[]): SessionLink[] {
  const found = new Map<string, SessionLink>();
  const named = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    for (const ref of refsOf(m)) {
      const d = describe(ref, root);
      if (!d) continue;
      const words = ref.kind === 'url' && ownWords(ref.text) !== null;
      const known = found.get(d.key);
      if (!known) found.set(d.key, { ...d, target: ref.target, itemId: m.id, ts: m.ts });
      else if (words && !named.has(d.key)) found.set(d.key, { ...known, ...d });
      if (words) named.add(d.key);
    }
  }
  return [...found.values()];
}
