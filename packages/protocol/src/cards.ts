// Reply cards (spec §11.4): what a finished reply needs the user to see, marked by the agent itself. The node
// asks for them in the system prompt (CARD_INSTRUCTIONS), takes the block out of the text (splitCards, and
// CardStripper while it streams) and sends the items as `message.completed.cards`. A reply without a block
// falls back to the questions `replyAsks` finds, with the text around them.
import { isThinQuestion, replyAsks, replyPlainText } from './asks.ts';
import type { ReplyCard, ReplyCardKind, SessionNeed } from './model.ts';

/** Info string of the fenced block the agent ends its reply with. */
export const CARD_FENCE = 'bizzi-card';
export const MAX_CARDS = 5;
export const MAX_CARD_OPTIONS = 4;
const MAX_TITLE = 300;
const MAX_DETAIL = 500;
const MAX_QUOTE = 1000;
const MAX_OPTION = 120;

export const REPLY_CARD_KINDS: readonly ReplyCardKind[] = ['decision', 'question', 'answer'];

/** Appended to the system prompt of sessions whose replies get cards. */
export const CARD_INSTRUCTIONS = `# Reply cards
bizzi, the app the user reads your replies in, shows cards under your final reply for what they must not miss. When the reply has any, end it with one fenced block tagged \`${CARD_FENCE}\` holding a JSON array of at most ${MAX_CARDS} items:
\`\`\`${CARD_FENCE}
[{"kind":"decision","title":"…","detail":"…","quote":"…","options":["…","…"]}]
\`\`\`
- kind "decision": you can't or shouldn't go on until the user chooses. Give 2-${MAX_CARD_OPTIONS} short options.
- kind "question": you need a fact or a step from the user. Give options only when there are obvious ones.
- kind "answer": the direct answer to what the user asked, when the reply is long enough to bury it. No options.
- title: one line that makes sense without reading the reply: name the thing it is about (never "Should I go ahead?" or "Yes?").
- detail: one sentence with what the user needs to know to answer: what it does, what it costs or risks. Leave it out only when the title says it all.
- options: each says what happens ("Deploy it", not "Yes"). The user sees only the card, so don't point at the reply ("option B", "steps 1-3").
- quote: the sentence of your reply the item comes from, copied word for word.
Questions meant for someone else (a script, a draft, quoted text) are not items, and neither are optional offers ("want me to also…?"). No items: no block. Write the reply itself as usual, questions included, and don't mention the block.`;

const line = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/\s+/g, ' ').trim();
  return s ? (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s) : undefined;
};

/** The valid items of a parsed block, in order, at most MAX_CARDS. */
export function parseCards(value: unknown): ReplyCard[] {
  const list = Array.isArray(value) ? value : [value];
  const out: ReplyCard[] = [];
  for (const raw of list) {
    if (out.length === MAX_CARDS) break;
    if (raw === null || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const kind = REPLY_CARD_KINDS.find((k) => k === r.kind);
    const title = line(r.title, MAX_TITLE);
    if (!kind || !title) continue;
    const card: ReplyCard = { kind, title };
    const detail = line(r.detail, MAX_DETAIL);
    if (detail) card.detail = detail;
    // Not shortened: a cut quote would never be found in the reply.
    const quote = line(r.quote, Infinity);
    if (quote && quote.length <= MAX_QUOTE) card.quote = quote;
    if (kind !== 'answer' && Array.isArray(r.options)) {
      const options = [...new Set(r.options.map((o) => line(o, MAX_OPTION)).filter((o) => o !== undefined))].slice(0, MAX_CARD_OPTIONS);
      if (options.length > 0) card.options = options;
    }
    out.push(card);
  }
  return out;
}

const OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/;

/** Line by line: tells the lines of card blocks from the rest. Other fences are respected, so a block shown as an example inside one stays. */
class Scanner {
  #outer: string | null = null;
  #card: string | null = null;

  /** 'text': a line to keep · 'fence': opens or closes a card block · 'card': inside one. */
  next(l: string): 'text' | 'fence' | 'card' {
    const t = l.trim();
    const inside = this.#card ?? this.#outer;
    if (inside) {
      const closes = t.length >= inside.length && t === inside[0]!.repeat(t.length);
      if (this.#card) {
        if (closes) this.#card = null;
        return closes ? 'fence' : 'card';
      }
      if (closes) this.#outer = null;
      return 'text';
    }
    const m = OPEN.exec(l);
    if (!m) return 'text';
    if (m[2] !== CARD_FENCE) {
      this.#outer = m[1]!;
      return 'text';
    }
    this.#card = m[1]!;
    return 'fence';
  }

  get inCard(): boolean {
    return this.#card !== null;
  }
}

/** A marked card whose title says nothing alone ("Go ahead?") gets the words of the reply it stands for. */
function withContext(card: ReplyCard, text: string): ReplyCard {
  if (card.kind === 'answer' || !isThinQuestion(card.title)) return card;
  const words = [card.quote, card.title].filter((s) => s !== undefined).map(replyPlainText);
  const ask = replyAsks(text).find((a) => words.some((w) => w.includes(a.question)));
  const title = ask && !isThinQuestion(ask.title) ? ask.title : words.find((w) => !isThinQuestion(w));
  const detail = card.detail ?? ask?.context;
  return { ...card, ...(title ? { title: line(title, MAX_TITLE)! } : {}), ...(detail ? { detail } : {}) };
}

/**
 * A reply without its card blocks, and the cards of the last one. `invalid` when a block was there but held no
 * usable card (bad JSON, cut off): it is taken out of the text all the same.
 */
export function splitCards(text: string): { text: string; cards: ReplyCard[]; invalid?: true } {
  if (!text.includes(CARD_FENCE)) return { text, cards: [] };
  const scan = new Scanner();
  const keep: string[] = [];
  let block: string[] | null = null;
  for (const l of text.split('\n')) {
    const k = scan.next(l);
    if (k === 'text') keep.push(l);
    else if (k === 'card') block!.push(l);
    else if (scan.inCard) block = [];
  }
  if (!block) return { text, cards: [] };
  let cards: ReplyCard[] = [];
  let empty = false;
  try {
    const v = JSON.parse(block.join('\n')) as unknown;
    empty = Array.isArray(v) && v.length === 0;
    cards = parseCards(v);
  } catch {
    // Cut off or not JSON.
  }
  const rest = keep.join('\n').trimEnd();
  cards = cards.map((c) => withContext(c, rest));
  return { text: rest, cards, ...(cards.length === 0 && !empty ? { invalid: true as const } : {}) };
}

/**
 * Takes card blocks out of one streaming message. `push` returns what can be shown now: a line that may open a
 * fence is held until its end is known. `message.completed` carries the whole text, so nothing needs flushing.
 */
export class CardStripper {
  #scan = new Scanner();
  /** The current line so far; its first `#shown` characters are already out. */
  #line = '';
  #shown = 0;

  push(chunk: string): string {
    let out = '';
    const parts = chunk.split('\n');
    parts.forEach((part, i) => {
      this.#line += part;
      const ended = i < parts.length - 1;
      if (ended) {
        if (this.#scan.next(this.#line) === 'text') out += `${this.#line.slice(this.#shown)}\n`;
        this.#line = '';
        this.#shown = 0;
      } else if (!this.#scan.inCard && this.#shown < this.#line.length && !/^ {0,3}(?:$|`{1,2}$|~{1,2}$|`{3}|~{3})/.test(this.#line)) {
        out += this.#line.slice(this.#shown);
        this.#shown = this.#line.length;
      }
    });
    return out;
  }
}

/** Cards for a reply without a block: the questions found in its text, as far as a heuristic can tell. */
export function fallbackCards(text: string): ReplyCard[] {
  return replyAsks(text).map((a) => ({ kind: 'question', title: line(a.title, MAX_TITLE)!, ...(a.context ? { detail: a.context } : {}), quote: a.question }));
}

/** What of a reply's cards the session waits on: decisions first, then questions. */
export function cardNeeds(cards: readonly ReplyCard[]): SessionNeed[] {
  const of = (kind: SessionNeed['kind']): SessionNeed[] => cards.filter((c) => c.kind === kind).map((c) => ({ kind, title: c.title }));
  return [...of('decision'), ...of('question')];
}
