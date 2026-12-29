// What a finished reply asks the user, in plain text (spec §11.1 "waiting"). The node sums it up in
// `SessionInfo.asks` so lists show the session as waiting on you; clients highlight the same questions in
// the reply and list them above the composer. A heuristic, shared so both sides agree on what counts.
//
// A question counts when it ends the reply (one of the last two sentences of the last paragraph, whatever
// its form) or when it is put to the user wherever it stands: it says "you", asks whether "I"/"we" should
// do something, sits under a "Questions"-like heading, or is an item of a list introduced by a line ending
// in ":". Headings, code, tables and quotes never count, nor a question inside quotation marks, nor a question answered by the next sentence
// ("Why did it fail? Because…", "**Is it safe?** No, …").

/** Most questions taken from one reply. */
export const MAX_REPLY_QUESTIONS = 5;

/** Longest `SessionInfo.asks`, in characters. */
export const ASKS_MAX = 300;

const SECTION = /\b(questions?|decisions?|decide|open (?:items|points|issues)|to confirm|confirm|clarif\w*|need(?:ed)? from you|needs? your|your (?:call|input|input needed)|input needed|before i (?:go on|continue|proceed))\b/i;

const DIRECTED: readonly RegExp[] = [
  /\b(?:you|your|yours|you'd|you're|you've|you'll|y'all)\b/i,
  /\b(?:should|shall|can|could|may|do|would|will|must) (?:i|we)\b/i,
  /\b(?:want|like|need|prefer) me\b/i,
  /^(?:ok|okay|alright|fine|good|sounds? good|looks? good|proceed|go ahead|want|merge|ship|continue|any (?:thoughts|objections|preference|concerns|other)|anything else|which (?:one|option|approach|way|of))\b/i,
  /\b(?:prefer|preference)\b/i,
];

/** A next sentence that answers the question, making it rhetorical. */
const ANSWER = /^(?:yes|no|nope|yep|yeah|not really|because|turns out|short answer|answer)\b/i;

/** Only asks to confirm what the sentence before it says: "Yes?", "OK?", "Sound good?". */
const CONFIRM = /^(?:yes|yeah|yep|no|ok|okay|right|correct|agreed|deal|yes or no|y\/n|(?:does (?:that|this) )?sounds? (?:good|right|ok|okay))\W*$/i;

/** Longest text around a question that goes with it (`ReplyAsk.context`), in characters. */
const CONTEXT_MAX = 360;
/** How much of it may come from before the question, which leaves room for what follows it. */
const BEFORE_MAX = 260;
/** Shorter than this ("Done.") says nothing about the question. */
const CONTEXT_MIN = 16;
/** Longest sentence put in front of a question that says nothing by itself. */
const LEAD_MAX = 200;

/** Words that only point at something said before, or that any question has. */
const FILLER = new Set(
  (
    'a about add ahead all also am an and any anything are as at be before both but by ca can carry change changes continue correct could deal did do does else ' +
    'fine first for from give go good has have how i if in instead is it its just keep know last let like look make makes may me my need next no not now of ok okay on one ones ' +
    'option or other please prefer preference proceed right same set shall should so sound sounds start step steps still sure take that the them then there these they thing things ' +
    'think this those thoughts to together too two up us want was way we what when where which why will with wo would yeah yes yet you your'
  ).split(' '),
);

/** Whether a question says nothing without the text before it: "Yes?", "Want me to go ahead?", "Want both?". */
export function isThinQuestion(s: string): boolean {
  const words = s.toLowerCase().replace(/n['’]t\b|['’](?:d|s|re|ve|ll|m)\b/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.every((w) => FILLER.has(w));
}

interface Unit {
  text: string;
  para: number;
  /** Counts the headings before it. */
  part: number;
  item: boolean;
  /** For a numbered item, "2.". */
  no?: string;
  /** For an item, the line that introduces its list. */
  intro?: string;
  /** Under a heading such as "Open questions". */
  section: boolean;
  /** An item of a list introduced by a line ending in ":". */
  listed: boolean;
}

/** Markdown removed and whitespace collapsed: how a stretch of a reply reads once rendered. */
export function replyPlainText(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, '$1')
    .replace(/\*+|~~/g, '')
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function units(text: string): Unit[] {
  const out: Unit[] = [];
  let cur: Unit | null = null;
  let para = 0;
  let part = 0;
  let intro: string | undefined;
  let fence: string | null = null;
  let section = false;
  // A line ending in ":" was just before this list.
  let leadIn = false;
  let inList = false;
  const flush = (): void => {
    if (cur && cur.text.trim()) out.push(cur);
    cur = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const f = /^(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && line.startsWith(fence)) fence = null;
      continue;
    }
    if (f) {
      flush();
      fence = f[1]!;
      continue;
    }
    if (!line) {
      flush();
      para++;
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line) ?? (/^\*\*([^*]+)\*\*:?$/.test(line) && !line.replace(/[*:]+$/, '').endsWith('?') ? /^\*\*([^*]+)\*\*:?$/.exec(line) : null);
    if (heading) {
      flush();
      para++;
      part++;
      section = SECTION.test(heading[1]!);
      leadIn = false;
      inList = false;
      continue;
    }
    if (line.startsWith('|') || line.startsWith('>')) {
      flush();
      continue;
    }
    const item = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      if (!inList) {
        const before = out.at(-1);
        leadIn = before?.text.trimEnd().endsWith(':') ?? false;
        intro = leadIn ? before!.text : undefined;
      }
      inList = true;
      const no = /^\d+[.)]/.exec(line)?.[0];
      cur = { text: item[1]!, para, part, item: true, section, listed: leadIn, ...(no ? { no } : {}), ...(intro ? { intro } : {}) };
      continue;
    }
    if (cur) {
      cur.text += `\n${line}`;
      continue;
    }
    // A paragraph after a list ends it, unless it's the item's indented continuation.
    if (inList && !/^\s/.test(raw)) inList = false;
    cur = { text: line, para, part, item: false, section, listed: false };
  }
  flush();
  return out;
}

function sentences(s: string): string[] {
  return s
    .split(/(?<=[.!?:])\s+(?=\S)/)
    .map((x) => x.trim())
    .filter(Boolean);
}

const isQuestion = (s: string): boolean => /\?[)"'’”\]]*$/.test(s);

/** Whether `s` ends inside quotation marks opened in it. An inch mark (24") doesn't open any. */
function endsQuoted(s: string): boolean {
  let open = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '“') open = true;
    else if (c === '”') open = false;
    else if (c === '"' && (open || !/\d/.test(s[i - 1] ?? ''))) open = !open;
  }
  return open;
}

/** The question mark stands inside quotation marks: words for someone else, or a mention of a question. */
const isQuoted = (ss: readonly string[], i: number): boolean => endsQuoted([...ss.slice(0, i), ss[i]!.replace(/\?[^?]*$/, '')].join(' '));

/** One question a reply puts to the user, with what it takes to understand it away from the reply. */
export interface ReplyAsk {
  /** The question's sentence, as it reads in the rendered reply. */
  question: string;
  /** The question, after the sentence it depends on when it says nothing alone or goes on in lowercase from a ":". */
  title: string;
  /** What the reply says around the question. Absent when it says nothing more. */
  context?: string;
}

/** Whole sentences from `list` that fit in `max` characters: the last ones with `fromEnd`, else the first. */
function fit(list: readonly string[], max: number, fromEnd: boolean): string {
  const kept: string[] = [];
  let size = 0;
  for (const s of fromEnd ? [...list].reverse() : list) {
    if (size + s.length > max) {
      if (kept.length === 0 && max > CONTEXT_MIN) kept.push(`${s.slice(0, max - 1).trimEnd()}…`);
      break;
    }
    kept.push(s);
    size += s.length + 1;
  }
  return (fromEnd ? kept.reverse() : kept).join(' ');
}

/**
 * The questions a reply puts to the user, in order, as plain text: markdown removed and whitespace collapsed,
 * as they read in the rendered reply. At most {@link MAX_REPLY_QUESTIONS}.
 */
export function replyAsks(text: string): ReplyAsk[] {
  const all = units(text).map((u) => ({ u, ss: sentences(replyPlainText(u.text)) }));
  if (all.length === 0) return [];
  const lastPara = all.at(-1)!.u.para;
  const tail = all.filter((x) => x.u.para === lastPara).flatMap((x) => x.ss).slice(-2);
  const found: { unit: number; at: number; question: string }[] = [];
  all.forEach(({ u, ss }, unit) => {
    ss.forEach((s, at) => {
      if (!isQuestion(s) || s.length < 3 || isQuoted(ss, at)) return;
      const next = ss[at + 1];
      // "Merge it? Yes?" still asks.
      if (next && ANSWER.test(next) && !isQuestion(next)) return;
      const prev = found.at(-1);
      if (CONFIRM.test(s) && prev?.unit === unit && prev.at === at - 1) return;
      const trailing = u.para === lastPara && tail.includes(s);
      if (!trailing && !u.section && !(u.listed && at === ss.length - 1) && !DIRECTED.some((r) => r.test(s))) return;
      if (!found.some((f) => f.question === s)) found.push({ unit, at, question: s });
    });
  });
  const asked = new Set(found.map((f) => f.question));
  return found.slice(0, MAX_REPLY_QUESTIONS).map(({ unit, at, question }) => {
    const { u, ss } = all[unit]!;
    const other = (s: string): boolean => !asked.has(s);
    const before = ss.slice(0, at);
    // A question that opens a paragraph is about the ones before it, up to the heading. One that opens a list
    // item isn't about the items before it.
    if (before.length === 0 && !u.item) {
      for (let i = unit - 1, size = 0; i >= 0 && all[i]!.u.part === u.part && size < BEFORE_MAX; i--) {
        const { u: p, ss: said } = all[i]!;
        const kept = said.filter(other);
        // "Should I start on 1 and 2?" needs the numbers.
        if (p.no && kept[0]) kept[0] = `${p.no} ${kept[0]}`;
        before.unshift(...kept);
        size += kept.join(' ').length;
      }
    }
    const lead = before.at(-1);
    // "For old ones: keep them?" goes on from the ":"; "One more: Should I push?" starts over.
    const joined = at > 0 && lead!.endsWith(':') && /^\p{Ll}/u.test(question);
    let title = question;
    if (lead && lead.length <= LEAD_MAX && (joined || isThinQuestion(question))) {
      title = `${before.pop()!.replace(/^\d+[.)] /, '')} ${question}`;
      while (before.at(-1)?.endsWith(':') && before.at(-1)!.length + title.length <= LEAD_MAX) title = `${before.pop()!} ${title}`;
    }
    let context = fit(before.filter(other), BEFORE_MAX, true);
    const after = fit(ss.slice(at + 1).filter((s) => other(s) && !CONFIRM.test(s)), CONTEXT_MAX - context.length, false);
    context = [context, after].filter(Boolean).join(' ');
    if (!context && u.intro) context = fit(sentences(replyPlainText(u.intro)), CONTEXT_MAX, true);
    return { question, title, ...(context.length >= CONTEXT_MIN ? { context } : {}) };
  });
}

/** The sentences of {@link replyAsks}. */
export function replyQuestions(text: string): string[] {
  return replyAsks(text).map((a) => a.question);
}

/** `SessionInfo.asks` for a reply's questions: the first one, with "(+n more)" when there are several. */
export function asksSummary(questions: readonly string[]): string | undefined {
  const first = questions[0];
  if (!first) return undefined;
  const more = questions.length > 1 ? ` (+${questions.length - 1} more)` : '';
  const max = ASKS_MAX - more.length;
  return (first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first) + more;
}
