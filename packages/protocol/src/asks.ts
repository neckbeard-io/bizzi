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

interface Unit {
  text: string;
  para: number;
  /** Under a heading such as "Open questions". */
  section: boolean;
  /** An item of a list introduced by a line ending in ":". */
  listed: boolean;
}

/** Inline markdown → the text it renders as. */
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
      if (!inList) leadIn = out.at(-1)?.text.trimEnd().endsWith(':') ?? false;
      inList = true;
      cur = { text: item[1]!, para, section, listed: leadIn };
      continue;
    }
    if (cur) {
      cur.text += `\n${line}`;
      continue;
    }
    // A paragraph after a list ends it, unless it's the item's indented continuation.
    if (inList && !/^\s/.test(raw)) inList = false;
    cur = { text: line, para, section, listed: false };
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

/**
 * The questions a reply puts to the user, in order, as plain text: markdown removed and whitespace collapsed,
 * as they read in the rendered reply. At most {@link MAX_REPLY_QUESTIONS}.
 */
export function replyQuestions(text: string): string[] {
  const all = units(text).map((u) => ({ u, ss: sentences(replyPlainText(u.text)) }));
  if (all.length === 0) return [];
  const lastPara = all.at(-1)!.u.para;
  const tail = all.filter((x) => x.u.para === lastPara).flatMap((x) => x.ss).slice(-2);
  const out: string[] = [];
  for (const { u, ss } of all) {
    ss.forEach((s, i) => {
      if (!isQuestion(s) || s.length < 3 || isQuoted(ss, i)) return;
      const next = ss[i + 1];
      if (next && ANSWER.test(next)) return;
      const trailing = u.para === lastPara && tail.includes(s);
      if (!trailing && !u.section && !(u.listed && i === ss.length - 1) && !DIRECTED.some((r) => r.test(s))) return;
      if (!out.includes(s)) out.push(s);
    });
  }
  return out.slice(0, MAX_REPLY_QUESTIONS);
}

/** `SessionInfo.asks` for a reply's questions: the first one, with "(+n more)" when there are several. */
export function asksSummary(questions: readonly string[]): string | undefined {
  const first = questions[0];
  if (!first) return undefined;
  const more = questions.length > 1 ? ` (+${questions.length - 1} more)` : '';
  const max = ASKS_MAX - more.length;
  return (first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first) + more;
}
