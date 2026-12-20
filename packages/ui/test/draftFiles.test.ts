import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildInput, liveAttachments } from '../src/lib/attachments.ts';
import type { Attachment } from '../src/lib/attachments.ts';
import { clearDraftFiles, draftFiles, loadDraftFiles, pruneDraftFiles, resetDraftFiles, setDraftFiles, storeDraftFiles } from '../src/lib/draftFiles.ts';
import type { FileBackend } from '../src/lib/draftFiles.ts';
import { DRAFT_TTL_MS, saveDraft } from '../src/lib/drafts.ts';

const local = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    get length() {
      return local.size;
    },
    key: (i: number) => [...local.keys()][i] ?? null,
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => void local.set(k, v),
    removeItem: (k: string) => void local.delete(k),
  },
});

const disk = new Map<string, Attachment>();
const backend: FileBackend = {
  get: async (k) => disk.get(k) ?? null,
  put: async (k, f) => void disk.set(k, f),
  delete: async (k) => void disk.delete(k),
  keys: async () => [...disk.keys()],
};
const image = (id: number): Attachment => ({ kind: 'image', id, key: `k${id}`, mediaType: 'image/png', dataBase64: `data${id}` });
const text = '[Image 1] and [Image 2] look wrong';

/** Two pasted images in session s1, as the message box saves them. */
function paste(): void {
  saveDraft('s1', text);
  setDraftFiles('s1', [image(1), image(2)]);
  storeDraftFiles('s1', [image(1), image(2)]);
}

beforeEach(() => {
  local.clear();
  disk.clear();
  resetDraftFiles(backend);
});

test('images stay with the draft when its message box goes away', () => {
  paste();
  assert.equal(liveAttachments(text, draftFiles('s1').files).length, 2);
  assert.equal(draftFiles('other').files.length, 0);
});

test('images come back after a restart, with their numbers', async () => {
  paste();
  resetDraftFiles(backend);
  // Not read yet: says so, so the box doesn't take the placeholders for plain text.
  assert.equal(draftFiles('s1').loading, true);
  await loadDraftFiles('s1');
  const { files, loading } = draftFiles('s1');
  assert.equal(loading, false);
  assert.deepEqual(buildInput(text, files).filter((b) => b.type === 'image').map((b) => b.dataBase64), ['data1', 'data2']);
});

test('an image that was lost shows as missing, never as plain words', async () => {
  paste();
  disk.delete('k2');
  resetDraftFiles(backend);
  await loadDraftFiles('s1');
  assert.deepEqual(liveAttachments(text, draftFiles('s1').files).map((a) => a.kind), ['image', 'missing']);
  // No storage for images at all (private browsing).
  resetDraftFiles(null);
  await loadDraftFiles('s1');
  assert.deepEqual(draftFiles('s1').files.map((a) => a.kind), ['missing', 'missing']);
});

test('sent or deleted images are dropped from storage; abandoned drafts are pruned', async () => {
  paste();
  storeDraftFiles('s1', [image(2)]);
  assert.deepEqual([...disk.keys()], ['k2']);
  clearDraftFiles('s1');
  assert.equal(disk.size, 0);
  assert.equal(draftFiles('s1').loading, false);

  paste();
  disk.set('stray', image(9));
  await pruneDraftFiles();
  assert.deepEqual([...disk.keys()], ['k1', 'k2']);
  await pruneDraftFiles(Date.now() + DRAFT_TTL_MS + 1000);
  assert.equal(disk.size, 0);
});
