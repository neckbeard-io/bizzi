// Near-duplicate detection for new rules and memories. The content hash only catches identical
// text; this catches a rule or memory that restates one the session can already see, so agents
// update the existing item instead of adding a second copy that is injected or listed twice.

import { isOwnSuggestion, isVisible, scopeMatches } from './scope.ts';
import type { KnowledgeStore } from './store.ts';
import type { KnowledgeContext, KnowledgeItem, KnowledgeType } from './types.ts';

const STOP = new Set(
  (
    'the and for with that this from into when then than your you are was were not but all any can use only also ' +
    'its have has had what which who how why each every them they their there here other more most some such just ' +
    'over under after before about out per via one two own same been being does did doing should would could will ' +
    'must may might never always how much many want need like let get got see look please thanks now still yet too ' +
    'very really make sure way thing things something anything don won'
  ).split(' '),
);

/** Content words: lowercase letters/digits, three characters or more, common words dropped. */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}_]+/gu)) {
    const w = m[0];
    if (w.length >= 3 && !STOP.has(w)) out.add(w);
  }
  return out;
}

/**
 * Overlap of two word sets relative to the smaller one: 1 when one says nothing the other doesn't
 * (a restatement, or an older copy of an edited item), low for items that merely share a topic.
 */
export function containment(a: Set<string>, b: Set<string>): number {
  const small = a.size <= b.size ? a : b;
  const large = small === a ? b : a;
  if (small.size === 0) return 0;
  let shared = 0;
  for (const w of small) if (large.has(w)) shared++;
  return shared / small.size;
}

function normTitle(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export interface SimilarItem {
  item: KnowledgeItem;
  /** 0..1 (see `containment`); 1 for an identical title. */
  similarity: number;
}

export interface SimilarOptions {
  /** Ignore these ids (the item being edited and its versions). */
  exclude?: string[];
  /** Minimum similarity to report. Default `RELATED_AT`. */
  min?: number;
}

/** At or above this, a new item restates an existing one: the tools refuse it unless told it is distinct. */
export const DUPLICATE_AT = 0.75;
/** At or above this, the tools save it but point at the related items. */
export const RELATED_AT = 0.5;
/** Too few content words to judge overlap (e.g. "Use pnpm"): only an identical title counts. */
const MIN_WORDS = 4;

/**
 * Live items visible to `ctx` and pending suggestions in its scopes that say much the same as
 * `title` + `body`, most similar first.
 */
export function findSimilar(
  store: KnowledgeStore,
  ctx: KnowledgeContext,
  input: { type: KnowledgeType; title: string; body: string },
  opts: SimilarOptions = {},
): SimilarItem[] {
  const min = opts.min ?? RELATED_AT;
  const exclude = new Set(opts.exclude ?? []);
  const words = contentWords(`${input.title}\n${input.body}`);
  const title = normTitle(input.title);
  const candidates = store
    .list({ type: input.type, status: ['active', 'suggested'] })
    .filter((i) => !exclude.has(i.id))
    .filter((i) => isVisible(i, ctx) || (i.status === 'suggested' && (isOwnSuggestion(i, ctx.sessionId) || scopeMatches(i.scope, ctx))));
  const out: SimilarItem[] = [];
  for (const item of candidates) {
    let similarity = title !== '' && normTitle(item.title) === title ? 1 : 0;
    if (similarity < 1) {
      const other = contentWords(`${item.title}\n${item.body}`);
      if (Math.min(words.size, other.size) >= MIN_WORDS) similarity = containment(words, other);
    }
    if (similarity >= min) out.push({ item, similarity });
  }
  return out.sort((a, b) => b.similarity - a.similarity);
}
