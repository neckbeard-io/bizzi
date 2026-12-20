// Unsent composer text and unsent answers to agent questions, kept in localStorage so it survives a reload, an app restart or an update.
// Written on every change (no debounce): an app quit doesn't wait for timers or unload events.
import { useCallback, useEffect, useState } from 'react';
import { loadJson, remove, saveJson } from './storage.ts';
import { parseDraft, serializeDraft } from './questions.ts';
import type { QuestionDraft } from './questions.ts';

const PREFIX = 'bizzi.draft.';
/** Drafts untouched for this long are dropped (sessions get closed; their drafts shouldn't pile up). */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface StoredDraft {
  text: string;
  /** Last change, ms since epoch. */
  ts: number;
}

/** Storage key for a draft: a session id, or a fixed name such as `ask` for the one-pane prompt. */
export function draftKey(id: string): string {
  return PREFIX + id;
}

export function loadDraft(id: string, now: number = Date.now()): string {
  const d = loadJson<StoredDraft>(draftKey(id));
  if (!d || typeof d.text !== 'string') return '';
  if (typeof d.ts !== 'number' || now - d.ts > DRAFT_TTL_MS) {
    remove(draftKey(id));
    return '';
  }
  return d.text;
}

/** Save a draft; an empty or whitespace-only draft is removed. */
export function saveDraft(id: string, text: string, now: number = Date.now()): void {
  if (text.trim() === '') remove(draftKey(id));
  else saveJson(draftKey(id), { text, ts: now } satisfies StoredDraft);
}

/** Drop drafts older than the TTL. Cheap: only `bizzi.draft.*` keys are read. */
export function pruneDrafts(storage: Storage | null = safeStorage(), now: number = Date.now()): void {
  if (!storage) return;
  const keys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(PREFIX)) keys.push(k);
    }
  } catch {
    return;
  }
  for (const k of keys) loadDraft(k.slice(PREFIX.length), now);
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Every mounted user of a draft, told about each change to it, so they all show the same text. */
const writers = new Set<(id: string, text: string) => void>();

/** Change a draft from outside its message box; an open one shows it at once. */
export function editDraft(id: string, change: (text: string) => string): void {
  const next = change(loadDraft(id));
  saveDraft(id, next);
  for (const w of writers) w(id, next);
}

let pruned = false;

/**
 * Composer text that persists per `id`. When `id` changes (another session), that session's draft
 * is loaded. `initial` wins over a stored draft when it returns text (e.g. a prefill link).
 */
export function useDraft(id: string, initial?: () => string): [string, (text: string) => void] {
  const [state, setState] = useState(() => {
    if (!pruned) {
      pruned = true;
      pruneDrafts();
    }
    const pre = initial?.() ?? '';
    return { id, text: pre !== '' ? pre : loadDraft(id) };
  });
  let text = state.text;
  if (state.id !== id) {
    // Adjust state while rendering when the key changes (React's documented pattern), not in an effect,
    // so the previous session's text never shows for a frame.
    text = loadDraft(id);
    setState({ id, text });
  }
  const set = useCallback(
    (next: string) => {
      setState({ id, text: next });
      saveDraft(id, next);
      for (const w of writers) w(id, next);
    },
    [id],
  );
  useEffect(() => {
    const w = (changed: string, next: string): void => {
      if (changed === id) setState((s) => (s.id === id && s.text === next ? s : { id, text: next }));
    };
    writers.add(w);
    return () => void writers.delete(w);
  }, [id]);
  return [text, set];
}

/** Draft id for the answers to one question (`question.asked`) in a session. */
export function questionDraftId(sessionId: string, questionId: string): string {
  return `q.${sessionId}.${questionId}`;
}

/**
 * Picked options and typed answers for a question card, kept like composer text so they survive
 * navigating away (the card unmounts), a reload or a restart. Shares the composer drafts' TTL and pruning.
 * `clear` drops the stored draft (sent, or the question is no longer pending).
 */
export function useQuestionDraft(id: string): [QuestionDraft, (update: (d: QuestionDraft) => QuestionDraft) => void, () => void] {
  const [state, setState] = useState(() => ({ id, draft: parseDraft(loadDraft(id)) }));
  let draft = state.draft;
  if (state.id !== id) {
    draft = parseDraft(loadDraft(id));
    setState({ id, draft });
  }
  const update = useCallback(
    (fn: (d: QuestionDraft) => QuestionDraft) => {
      setState((s) => {
        const next = fn(s.id === id ? s.draft : parseDraft(loadDraft(id)));
        saveDraft(id, serializeDraft(next));
        return { id, draft: next };
      });
    },
    [id],
  );
  const clear = useCallback(() => remove(draftKey(id)), [id]);
  return [draft, update, clear];
}
