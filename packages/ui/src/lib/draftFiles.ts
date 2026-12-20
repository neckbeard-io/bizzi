// Images and long pastes in an unsent message. Kept per draft outside the message box, so leaving the session
// (which unmounts the box) doesn't lose them, and in IndexedDB, so a reload or an app restart doesn't either:
// the text of the draft (lib/drafts.ts) survives both, and its `[Image 1]` must keep meaning something.
import { useEffect, useSyncExternalStore } from 'react';
import { familyOf } from './attachments.ts';
import type { Attachment, AttachmentFamily } from './attachments.ts';
import { DRAFT_TTL_MS, loadDraft } from './drafts.ts';
import { keys, loadJson, remove, saveJson } from './storage.ts';

/** Where the contents go, one record per attachment. */
export interface FileBackend {
  get: (key: string) => Promise<Attachment | null>;
  put: (key: string, file: Attachment) => Promise<void>;
  delete: (key: string) => Promise<void>;
  keys: () => Promise<string[]>;
}

/** Which attachments a draft has. In localStorage, written together with the draft's text, so numbers always match. */
interface Manifest {
  ts: number;
  files: { key: string; id: number; of: AttachmentFamily }[];
}

export interface DraftFiles {
  /** Includes attachments whose placeholder was just deleted (undo can bring it back). */
  files: readonly Attachment[];
  /** Being read back from storage. */
  loading: boolean;
  /** Images being read or resized. */
  pending: number;
}

const PREFIX = 'bizzi.draftFiles.';
const NONE: DraftFiles = { files: [], loading: false, pending: 0 };
/** Saved earlier and not read back yet: until then the draft's placeholders mustn't be touched. */
const UNREAD: DraftFiles = { files: [], loading: true, pending: 0 };

const drafts = new Map<string, DraftFiles>();
/** Keys whose content is in the backend (or on its way there). */
const stored = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
const reading = new Map<string, Promise<void>>();

let backend: FileBackend | null | undefined;

/** Tests: use this storage, and forget everything held in memory (as a restart would). */
export function resetDraftFiles(b: FileBackend | null): void {
  backend = b;
  pruned = false;
  drafts.clear();
  stored.clear();
  reading.clear();
}

function getBackend(): FileBackend | null {
  if (backend === undefined) backend = typeof indexedDB === 'undefined' ? null : idbBackend();
  return backend;
}

function patch(id: string, p: Partial<DraftFiles>): void {
  drafts.set(id, { ...draftFiles(id), ...p });
  for (const l of listeners) l();
}

function savedFiles(id: string): Manifest['files'] {
  const m = loadJson<Manifest>(PREFIX + id);
  return m && Array.isArray(m.files) ? m.files : [];
}

export function draftFiles(id: string): DraftFiles {
  return drafts.get(id) ?? (savedFiles(id).length > 0 ? UNREAD : NONE);
}

export function setDraftFiles(id: string, files: readonly Attachment[]): void {
  patch(id, { files });
}

export function addPending(id: string, n: number): void {
  patch(id, { pending: draftFiles(id).pending + n });
}

/** Read a draft's attachments back after a restart. What can't be read comes back as `missing`. */
export async function loadDraftFiles(id: string): Promise<void> {
  if (!pruned) {
    pruned = true;
    void pruneDraftFiles();
  }
  const saved = savedFiles(id);
  if (!draftFiles(id).loading || saved.length === 0) return;
  let r = reading.get(id);
  if (!r) reading.set(id, (r = readBack(id, saved).finally(() => reading.delete(id))));
  return r;
}

async function readBack(id: string, saved: Manifest['files']): Promise<void> {
  const b = getBackend();
  const have = new Set<string>();
  const files = await Promise.all(
    saved.map(async ({ key, id: n, of }): Promise<Attachment> => {
      const file = await Promise.resolve(b?.get(key)).catch(() => null);
      if (!file) return { kind: 'missing', of, key, id: n };
      have.add(key);
      return { ...file, id: n };
    }),
  );
  stored.set(id, have);
  // Anything pasted meanwhile stays.
  patch(id, { files: [...files, ...draftFiles(id).files], loading: false });
}

/** Save the attachments that are in the draft now, and drop the content of those that aren't. */
export function storeDraftFiles(id: string, live: readonly Attachment[], now: number = Date.now()): void {
  const had = stored.get(id) ?? new Set<string>();
  if (live.length === 0 && had.size === 0) {
    remove(PREFIX + id);
    return;
  }
  if (live.length === 0) remove(PREFIX + id);
  else saveJson(PREFIX + id, { ts: now, files: live.map((a) => ({ key: a.key, id: a.id, of: familyOf(a) })) } satisfies Manifest);
  const b = getBackend();
  const have = new Set<string>();
  for (const a of live) {
    if (a.kind === 'missing') continue;
    have.add(a.key);
    // A failed write (storage full or blocked) shows as a missing image after a restart, not before.
    if (!had.has(a.key)) b?.put(a.key, a).catch(() => {});
  }
  for (const key of had) if (!have.has(key)) b?.delete(key).catch(() => {});
  stored.set(id, have);
}

/** The message was sent (or thrown away). */
export function clearDraftFiles(id: string): void {
  storeDraftFiles(id, []);
  patch(id, { files: [] });
}

let pruned = false;

/** Drop attachments of drafts that expired or no longer exist, and content no draft lists. */
export async function pruneDraftFiles(now: number = Date.now()): Promise<void> {
  const b = getBackend();
  // Read the stored keys first: a draft saved meanwhile lists its files before it stores them.
  const all = (await b?.keys().catch(() => [])) ?? [];
  const listed = new Set<string>();
  for (const k of keys()) {
    if (!k.startsWith(PREFIX)) continue;
    const m = loadJson<Manifest>(k);
    if (!m || !Array.isArray(m.files) || now - m.ts > DRAFT_TTL_MS || loadDraft(k.slice(PREFIX.length), now) === '') remove(k);
    else for (const f of m.files) listed.add(f.key);
  }
  for (const key of all) if (!listed.has(key)) await b?.delete(key).catch(() => {});
}

export function useDraftFiles(id: string): DraftFiles {
  const value = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => draftFiles(id),
  );
  useEffect(() => void loadDraftFiles(id), [id]);
  return value;
}

const STORE = 'files';

function idbBackend(): FileBackend {
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('bizzi.drafts', 1);
      r.onupgradeneeded = () => void r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('indexedDB'));
    }).catch((e: unknown) => {
      db = null;
      throw e;
    }));
  const run = async <T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const tx = (await open()).transaction(STORE, mode);
    return new Promise((resolve, reject) => {
      const r = op(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(r.result);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('indexedDB'));
    });
  };
  return {
    get: async (key) => ((await run('readonly', (s) => s.get(key))) as Attachment | undefined) ?? null,
    put: async (key, file) => void (await run('readwrite', (s) => s.put(file, key))),
    delete: async (key) => void (await run('readwrite', (s) => s.delete(key))),
    keys: async () => (await run('readonly', (s) => s.getAllKeys())).map(String),
  };
}
