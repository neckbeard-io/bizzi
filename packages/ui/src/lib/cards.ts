// Reply cards in the session view (spec §11.4): which cards a reply has, where their quotes stand in the
// rendered text, and the message an answer picked on them writes.
import { fallbackCards, replyPlainText } from '@bizzi/protocol';
import type { ReplyCard } from '@bizzi/protocol';
import { selectSessionStatus } from '@bizzi/client';
import type { BizziState } from '@bizzi/client';

/**
 * The reply `SessionInfo.asks` came from: the session's last top-level assistant message, while the session
 * is idle and the question stands (not answered by a new turn, not dismissed). Null otherwise.
 */
export function cardsItemId(s: BizziState, sessionId: string): string | null {
  const session = s.sessions[sessionId];
  return session?.asks || session?.needs ? lastReplyId(s, sessionId) : null;
}

/** The session's last top-level assistant message while it is idle; null while it works or streams. */
export function lastReplyId(s: BizziState, sessionId: string): string | null {
  const session = s.sessions[sessionId];
  if (!session || (selectSessionStatus(s, sessionId) ?? session.status) !== 'idle') return null;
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
 * The cards of a reply: the ones the agent marked, or, while the session waits on it (`live`), the questions
 * found in its text. When none are found (an older node with its own heuristic), the summary it sent stands in,
 * without its "(+n more)".
 */
export function replyCards(item: { text: string; cards?: ReplyCard[] }, live: boolean, asks: string | undefined): readonly ReplyCard[] {
  if (item.cards) return item.cards;
  if (!live) return NO_CARDS;
  const found = fallbackCards(item.text);
  if (found.length > 0 || !asks) return found;
  const title = asks.replace(/ \(\+\d+ more\)$/, '');
  return [{ kind: 'question', title, quote: title }];
}
const NO_CARDS: readonly ReplyCard[] = [];

/** A stretch of one text node to wrap in a highlight: `card` is the card's index. */
export interface MarkSegment {
  node: number;
  start: number;
  end: number;
  card: number;
}

/**
 * Where each card's quote sits in a rendered reply, given its text nodes in document order. Whitespace runs
 * count as one space and block boundaries as nothing, like `replyPlainText`. A quote that spans formatting
 * (bold, a link, code) gives one segment per text node. Segments come last-first, so wrapping them in that
 * order leaves the offsets of the rest valid. Quotes not found, or overlapping an earlier card's, are skipped.
 */
export function planMarks(texts: readonly string[], quotes: readonly (string | undefined)[]): MarkSegment[] {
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
  const taken: [number, number][] = [];
  quotes.forEach((quote, card) => {
    const q = quote ? replyPlainText(quote) : '';
    if (!q) return;
    // The same sentence twice: each card takes the next one.
    let i = flat.indexOf(q);
    while (i >= 0 && taken.some(([a, b]) => i < b && i + q.length > a)) i = flat.indexOf(q, i + 1);
    if (i < 0) return;
    taken.push([i, i + q.length]);
    const first = at[i]!;
    const last = at[i + q.length - 1]!;
    for (let node = first.node; node <= last.node; node++) {
      const start = node === first.node ? first.off : 0;
      const end = node === last.node ? last.off + 1 : texts[node]!.length;
      if (end > start) out.push({ node, start, end, card });
    }
  });
  return out.sort((a, b) => b.node - a.node || b.start - a.start);
}

/** Attribute on the highlight elements; its value is the card's index. */
export const CARD_ATTR = 'data-card-mark';

/**
 * Wraps each card's quote in `root` (a rendered reply) in a `<mark>` of its kind. With `slots`, also adds an
 * empty element after the paragraph or list item each found quote is in, for its card; returned by card index.
 */
export function markCards(root: HTMLElement, cards: readonly ReplyCard[], slots: boolean): ReadonlyMap<number, HTMLElement> {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  for (const seg of planMarks(
    nodes.map((n) => n.data),
    cards.map((c) => c.quote),
  )) {
    // Whitespace between blocks: a <mark> there would be invalid and show as a sliver.
    if (!nodes[seg.node]!.data.slice(seg.start, seg.end).trim() && nodes[seg.node]!.parentElement?.matches('ul, ol, table, thead, tbody, tr, .md')) continue;
    const range = document.createRange();
    range.setStart(nodes[seg.node]!, seg.start);
    range.setEnd(nodes[seg.node]!, seg.end);
    const mark = document.createElement('mark');
    mark.className = 'card-mark';
    mark.dataset.kind = cards[seg.card]!.kind;
    mark.setAttribute(CARD_ATTR, String(seg.card));
    range.surroundContents(mark);
  }
  const out = new Map<number, HTMLElement>();
  if (!slots) return out;
  cards.forEach((_, i) => {
    const marks = root.querySelectorAll(`[${CARD_ATTR}="${i}"]`);
    const last = marks[marks.length - 1];
    if (!last) return;
    const slot = document.createElement('div');
    slot.dataset.cardSlot = String(i);
    const li = last.closest('li');
    if (li && root.contains(li)) li.append(slot);
    else {
      let block: Element = last;
      while (block.parentElement && block.parentElement !== root) block = block.parentElement;
      // After the slots of cards from the same paragraph, so they keep their order.
      while (block.nextElementSibling?.hasAttribute('data-card-slot')) block = block.nextElementSibling;
      block.after(slot);
    }
    out.set(i, slot);
  });
  return out;
}

/** Where one card's answer stands in the message box text. */
interface PlacedAnswer {
  index: number;
  start: number;
  end: number;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** With one card to answer the option stands alone; with several, each answer is a numbered line with its card's title. */
const isNumbered = (cards: readonly ReplyCard[]): boolean => cards.filter((c) => c.kind !== 'answer').length > 1;

function answerText(card: ReplyCard, option: string, numbered: boolean): string {
  return numbered ? `${card.title}${/[?.!:]$/.test(card.title) ? '' : ':'} ${option}` : option;
}

/** The picked answers still in the text, in card order. One that was deleted or rewritten is left out. */
function findAnswers(text: string, cards: readonly ReplyCard[], picks: ReadonlyMap<number, string>): PlacedAnswer[] {
  const numbered = isNumbered(cards);
  const out: PlacedAnswer[] = [];
  let from = 0;
  cards.forEach((card, index) => {
    const option = picks.get(index);
    if (option === undefined) return;
    const re = new RegExp((numbered ? '^\\d+\\. ' : '') + escapeRe(answerText(card, option, numbered)), 'gm');
    re.lastIndex = from;
    const m = re.exec(text);
    if (!m) return;
    from = m.index + m[0].length;
    out.push({ index, start: m.index, end: from });
  });
  return out;
}

/** The picks whose answers still stand in the message box text, by card index. */
export function standingPicks(text: string, cards: readonly ReplyCard[], picks: ReadonlyMap<number, string>): ReadonlyMap<number, string> {
  return new Map(findAnswers(text, cards, picks).map(({ index }) => [index, picks.get(index)!]));
}

/**
 * The message box text with card `index` answered by `option` (undefined takes its answer out). `picks` are the
 * answers picked before. Only that answer changes, so text typed after another answer stays with it; numbered
 * answers keep the cards' order and are renumbered.
 */
export function placeAnswer(text: string, cards: readonly ReplyCard[], picks: ReadonlyMap<number, string>, index: number, option: string | undefined): string {
  const numbered = isNumbered(cards);
  const placed = findAnswers(text, cards, picks);
  const own = placed.find((p) => p.index === index);
  const answer = option === undefined ? '' : (numbered ? '1. ' : '') + answerText(cards[index]!, option, numbered);
  let out = text;
  if (own) {
    const before = text.slice(0, own.start);
    const after = text.slice(own.end);
    if (answer) out = before + answer + after;
    else if (after.trim()) out = before + after.replace(/^(?:[ \t]*\n|[ \t]+)/, '');
    else out = before.trimEnd();
  } else if (answer) {
    const next = placed.find((p) => p.index > index);
    if (next) out = `${text.slice(0, next.start)}${answer}\n${text.slice(next.start)}`;
    else out = text.trim() ? `${text.trimEnd()}${placed.length > 0 ? '\n' : '\n\n'}${answer}` : answer;
  }
  if (!numbered) return out;
  const now = new Map(placed.map((p) => [p.index, picks.get(p.index)!]));
  if (option === undefined) now.delete(index);
  else now.set(index, option);
  // From the last one back, so the earlier positions still hold.
  const standing = findAnswers(out, cards, now);
  for (let n = standing.length; n > 0; n--) {
    const { start } = standing[n - 1]!;
    out = out.slice(0, start) + out.slice(start).replace(/^\d+/, String(n));
  }
  return out;
}
