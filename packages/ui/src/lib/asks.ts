// The questions a session's last reply asks you (`SessionInfo.asks`), found in the timeline so the reply can
// highlight them and the ask bar above the composer can list them and jump to each.
import { replyQuestions } from '@bizzi/protocol';
import { selectSessionStatus } from '@bizzi/client';
import type { BizziState } from '@bizzi/client';

/**
 * The reply `SessionInfo.asks` came from: the session's last top-level assistant message, while the session
 * is idle and the question stands (not answered by a new turn, not dismissed). Null otherwise.
 */
export function askItemId(s: BizziState, sessionId: string): string | null {
  const session = s.sessions[sessionId];
  if (!session?.asks || (selectSessionStatus(s, sessionId) ?? session.status) !== 'idle') return null;
  const tl = s.timelines[sessionId];
  if (!tl) return null;
  for (let i = tl.order.length - 1; i >= 0; i--) {
    const id = tl.order[i]!;
    const it = tl.items[id];
    if (it?.kind === 'message' && it.role === 'assistant' && !it.parentToolId) return it.streaming ? null : id;
  }
  return null;
}

/**
 * The questions in that reply, as `replyQuestions` finds them. When it finds none (a node with an older
 * heuristic), the summary the node sent stands in, without its "(+n more)".
 */
export function askQuestions(text: string, asks: string | undefined): string[] {
  const qs = replyQuestions(text);
  if (qs.length > 0 || !asks) return qs;
  return [asks.replace(/ \(\+\d+ more\)$/, '')];
}

/** A stretch of one text node to wrap in a highlight: `ask` is the question's index. */
export interface MarkSegment {
  node: number;
  start: number;
  end: number;
  ask: number;
}

/**
 * Where each question sits in a rendered reply, given its text nodes in document order. Whitespace runs
 * count as one space and block boundaries as nothing, like `replyQuestions`' plain text. A question that
 * spans formatting (bold, a link, code) gives one segment per text node. Segments come last-first, so
 * wrapping them in that order leaves the offsets of the rest valid. Questions not found are skipped.
 */
export function planMarks(texts: readonly string[], questions: readonly string[]): MarkSegment[] {
  let flat = '';
  const at: { node: number; off: number }[] = [];
  let space = true;
  texts.forEach((t, node) => {
    for (let off = 0; off < t.length; off++) {
      const c = t[off]!;
      if (/\s/.test(c)) {
        if (space) continue;
        space = true;
        flat += ' ';
      } else {
        space = false;
        flat += c;
      }
      at.push({ node, off });
    }
  });
  const out: MarkSegment[] = [];
  let from = 0;
  questions.forEach((q, ask) => {
    const i = flat.indexOf(q, from);
    if (i < 0) return;
    from = i + q.length;
    const first = at[i]!;
    const last = at[i + q.length - 1]!;
    for (let node = first.node; node <= last.node; node++) {
      const start = node === first.node ? first.off : 0;
      const end = node === last.node ? last.off + 1 : texts[node]!.length;
      if (end > start) out.push({ node, start, end, ask });
    }
  });
  return out.sort((a, b) => b.node - a.node || b.start - a.start);
}

/** Attribute on the highlight elements; its value is the question's index. */
export const ASK_ATTR = 'data-ask';

/** Wraps each question in `root` (a rendered reply) in a `<mark class="ask">`. */
export function markQuestions(root: HTMLElement, questions: readonly string[]): void {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  for (const seg of planMarks(
    nodes.map((n) => n.data),
    questions,
  )) {
    const range = document.createRange();
    range.setStart(nodes[seg.node]!, seg.start);
    range.setEnd(nodes[seg.node]!, seg.end);
    const mark = document.createElement('mark');
    mark.className = 'ask';
    mark.setAttribute(ASK_ATTR, String(seg.ask));
    range.surroundContents(mark);
  }
}
