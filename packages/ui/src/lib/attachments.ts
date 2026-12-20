import type { InputBlock } from '@bizzi/protocol';

/**
 * Composer attachments: pasted images and long pasted text. Each one sits in the draft as a
 * placeholder (`[Image 1]`, `[Pasted text 2 · 48 lines]`) so the textarea stays short and the
 * user decides where it goes; `buildInput` swaps the placeholders back for the real content.
 * Images and pasted texts are each numbered 1, 2, 3… in the order they stand in the draft (`renumber`).
 * Deleting a placeholder drops its attachment. Placeholders carry no `#`, `@` or `/` so the
 * one-pane router never reads them as targets.
 */
export type Attachment = {
  /** The number in its placeholder; changes as the draft is edited. */
  id: number;
  /** Stays the same for as long as the attachment exists (its content is stored under it). */
  key: string;
} & (
  | { kind: 'image'; mediaType: string; dataBase64: string; name?: string; width?: number; height?: number }
  | { kind: 'text'; text: string }
  /** Its placeholder is in the draft, but the content is gone (it couldn't be stored or read back). */
  | { kind: 'missing'; of: AttachmentFamily }
);

export type AttachmentFamily = 'image' | 'text';

/** Images and pasted texts are numbered apart. */
export function familyOf(a: Attachment): AttachmentFamily {
  return a.kind === 'missing' ? a.of : a.kind;
}

/** Pastes at least this long are condensed into a placeholder. */
export const CONDENSE_MIN_LINES = 10;
export const CONDENSE_MIN_CHARS = 1000;

/** Collapse a user text block in the timeline past this. */
export const COLLAPSE_MIN_LINES = 12;
export const COLLAPSE_MIN_CHARS = 1500;

const PLACEHOLDER = /\[(Image|Pasted text) (\d+)(?: · [^\]\n]*)?\]/g;

export function lineCount(text: string): number {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.endsWith('\n') ? n - 1 : n;
}

/** A paste long enough to stand in the draft as a placeholder. */
export function shouldCondense(text: string): boolean {
  return text.length >= CONDENSE_MIN_CHARS || lineCount(text) >= CONDENSE_MIN_LINES;
}

/** Long enough that the timeline shows it collapsed. */
export function shouldCollapse(text: string): boolean {
  return text.length >= COLLAPSE_MIN_CHARS || lineCount(text) >= COLLAPSE_MIN_LINES;
}

export function placeholderFor(a: Attachment): string {
  if (familyOf(a) === 'image') return `[Image ${a.id}]`;
  if (a.kind !== 'text') return `[Pasted text ${a.id}]`;
  const lines = lineCount(a.text);
  return `[Pasted text ${a.id} · ${lines === 1 ? `${a.text.length} chars` : `${lines} lines`}]`;
}

const familyOfLabel = (label: string): AttachmentFamily => (label === 'Image' ? 'image' : 'text');

/** A number no attachment and no placeholder in the draft uses yet. */
export function nextId(text: string, attachments: readonly Attachment[], family: AttachmentFamily): number {
  let max = 0;
  for (const a of attachments) if (familyOf(a) === family) max = Math.max(max, a.id);
  for (const m of text.matchAll(PLACEHOLDER)) if (familyOfLabel(m[1]!) === family) max = Math.max(max, Number(m[2]));
  return max + 1;
}

function find(attachments: readonly Attachment[], label: string, id: number): Attachment | undefined {
  const family = familyOfLabel(label);
  return attachments.find((a) => familyOf(a) === family && a.id === id);
}

/** Attachments whose placeholder is still in the draft, in draft order (each once). */
export function liveAttachments(text: string, attachments: readonly Attachment[]): Attachment[] {
  const out: Attachment[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) {
    const a = find(attachments, m[1]!, Number(m[2]));
    if (a && !out.includes(a)) out.push(a);
  }
  return out;
}

/** Whether the draft has anything to send. */
export function hasContent(text: string, attachments: readonly Attachment[]): boolean {
  return text.trim().length > 0 || liveAttachments(text, attachments).length > 0;
}

/**
 * The draft as input blocks, in order: typed text, each pasted text as its own block (so the
 * timeline can collapse it), each image as an image block. Unknown placeholders stay as text, and so
 * does a second mention of the same attachment ("compare this with [Image 1]").
 */
export function buildInput(text: string, attachments: readonly Attachment[]): InputBlock[] {
  const out: InputBlock[] = [];
  let typed = '';
  const flush = (): void => {
    const t = typed.trim();
    if (t) out.push({ type: 'text', text: t });
    typed = '';
  };
  let last = 0;
  const done = new Set<Attachment>();
  for (const m of text.matchAll(PLACEHOLDER)) {
    const a = find(attachments, m[1]!, Number(m[2]));
    if (!a || a.kind === 'missing' || done.has(a)) continue;
    done.add(a);
    typed += text.slice(last, m.index);
    last = m.index + m[0].length;
    flush();
    if (a.kind === 'image') out.push({ type: 'image', mediaType: a.mediaType, dataBase64: a.dataBase64 });
    else out.push({ type: 'text', text: a.text });
  }
  typed += text.slice(last);
  flush();
  return out;
}

/** Replace a text attachment's placeholder(s) with the text itself. */
export function expandInDraft(text: string, a: Attachment): string {
  if (a.kind !== 'text') return text;
  return text.replace(PLACEHOLDER, (all, label: string, id: string) => (find([a], label, Number(id)) ? a.text : all));
}

/** Remove an attachment's placeholder(s) from the draft, with one adjoining space. */
export function removeFromDraft(text: string, a: Attachment): string {
  return text.replace(new RegExp(`${PLACEHOLDER.source} ?`, 'g'), (all, label: string, id: string) => (find([a], label, Number(id)) ? '' : all));
}

/** Insert `insert` over the selection, padding with spaces so a placeholder never glues onto a word. */
export function insertAt(text: string, start: number, end: number, insert: string): { text: string; caret: number } {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^\s/.test(after) ? ' ' : after ? '' : ' ';
  const piece = lead + insert + trail;
  return { text: before + piece + after, caret: before.length + piece.length };
}

/** The draft with every placeholder of a known attachment taken out (for titles and previews). */
export function stripPlaceholders(text: string, attachments: readonly Attachment[]): string {
  return text
    .replace(PLACEHOLDER, (all, label: string, id: string) => (find(attachments, label, Number(id)) ? ' ' : all))
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export interface Renumbered {
  text: string;
  attachments: readonly Attachment[];
  /** Where a caret position in the old text is in the new one. */
  caret: (pos: number) => number;
}

/**
 * Number the draft's attachments 1, 2, 3… in the order they stand in it, so the labels always match the
 * thumbnails. Numbers the user typed themselves ("[Image 4]" with no such image) are left alone and skipped.
 * Attachments no longer in the draft are kept (undo can bring their placeholder back) until their number is
 * needed. Returns the same text and list when there is nothing to change.
 */
export function renumber(text: string, attachments: readonly Attachment[]): Renumbered {
  const live = liveAttachments(text, attachments);
  const typed = { image: new Set<number>(), text: new Set<number>() };
  for (const m of text.matchAll(PLACEHOLDER)) if (!find(attachments, m[1]!, Number(m[2]))) typed[familyOfLabel(m[1]!)].add(Number(m[2]));
  const next = { image: 1, text: 1 };
  const ids = new Map<Attachment, number>();
  for (const a of live) {
    const f = familyOf(a);
    while (typed[f].has(next[f])) next[f]++;
    ids.set(a, next[f]++);
  }
  if (live.every((a) => ids.get(a) === a.id)) return { text, attachments, caret: (pos) => pos };
  const apply = (t: string): string =>
    t.replace(PLACEHOLDER, (all, label: string, id: string) => {
      const a = find(attachments, label, Number(id));
      const to = a && ids.get(a);
      return to === undefined ? all : all.replace(id, String(to));
    });
  const renamed = live.map((a) => ({ ...a, id: ids.get(a)! }));
  const dead = attachments.filter((a) => !ids.has(a) && !renamed.some((r) => familyOf(r) === familyOf(a) && r.id === a.id));
  return { text: apply(text), attachments: [...renamed, ...dead], caret: (pos) => apply(text.slice(0, pos)).length };
}

/**
 * The attachment's placeholder a Backspace (or Delete) at `pos` would break into, so it goes as a whole
 * instead of leaving "[Image 1" behind.
 */
export function placeholderAt(text: string, attachments: readonly Attachment[], pos: number, key: 'Backspace' | 'Delete'): { start: number; end: number } | null {
  for (const m of text.matchAll(PLACEHOLDER)) {
    const start = m.index;
    const end = start + m[0].length;
    const hit = key === 'Backspace' ? pos > start && pos <= end : pos >= start && pos < end;
    if (hit && find(attachments, m[1]!, Number(m[2]))) return { start, end };
  }
  return null;
}
