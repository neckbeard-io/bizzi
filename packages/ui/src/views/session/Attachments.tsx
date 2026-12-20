import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent, KeyboardEvent, ReactNode, RefObject } from 'react';
import type { InputBlock } from '@bizzi/protocol';
import { Icon } from '../../components/icons.tsx';
import { Modal, cx } from '../../components/ui.tsx';
import {
  buildInput,
  expandInDraft,
  hasContent,
  insertAt,
  liveAttachments,
  nextId,
  placeholderAt,
  placeholderFor,
  removeFromDraft,
  renumber,
  shouldCondense,
  stripPlaceholders,
} from '../../lib/attachments.ts';
import type { Attachment } from '../../lib/attachments.ts';
import { addPending, clearDraftFiles, draftFiles, setDraftFiles, storeDraftFiles, useDraftFiles } from '../../lib/draftFiles.ts';
import { editDraft, loadDraft } from '../../lib/drafts.ts';
import { dataUrl, prepareImage } from '../../lib/images.ts';

const MAX_IMAGES = 20;

/** An attachment before it has its number. */
type NewAttachment = { kind: 'image'; mediaType: string; dataBase64: string; name?: string; width?: number; height?: number } | { kind: 'text'; text: string };

export interface DraftAttachments {
  /** Attachments whose placeholder is still in the draft, numbered in that order. */
  live: Attachment[];
  error: string | null;
  /** Images being read/resized, or read back after a restart. */
  pending: number;
  /** Why the message can't go yet: something in it lost its content. */
  blocked: string | null;
  hasContent: (text: string) => boolean;
  build: (text: string) => InputBlock[];
  /** The typed part of the draft, without placeholders. */
  typed: (text: string) => string;
  clear: () => void;
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  /** Backspace and Delete take a placeholder out whole. True when it handled the key. */
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  onDragOver: (e: DragEvent<HTMLElement>) => void;
  onDrop: (e: DragEvent<HTMLElement>) => void;
  addImages: (files: readonly File[]) => void;
  expand: (a: Attachment) => void;
  remove: (a: Attachment) => void;
}

/**
 * Paste, drop and pick for a composer textarea: images become `[Image N]`, long pasted text
 * becomes `[Pasted text N · L lines]`, both inserted at the caret. `onChange` receives the new
 * draft and caret, as if the user had typed it. The attachments are kept with the draft `id`
 * (lib/draftFiles.ts), so they outlive this message box like its text does.
 */
export function useDraftAttachments(opts: {
  /** The draft's id, the same one `useDraft` has. */
  id: string;
  text: string;
  onChange: (text: string, caret: number) => void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  /** False when the target agent can't take images; pastes then say so. */
  images: boolean;
}): DraftAttachments {
  const { id } = opts;
  const { files: all, loading, pending } = useDraftFiles(id);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(opts);
  latest.current = opts;
  const pendingCaret = useRef<number | null>(null);
  const mounted = useRef(false);
  /** Pastes are placed one after another, in the order they were made. */
  const queue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  useLayoutEffect(() => {
    const el = opts.textarea.current;
    if (el && pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [opts.text, opts.textarea]);

  // Before the next paint after any change: number what's in the draft 1, 2, 3… and save it.
  useLayoutEffect(() => {
    if (loading) return;
    const next = renumber(opts.text, all);
    if (next.attachments !== all) setDraftFiles(id, next.attachments);
    if (next.text !== opts.text) {
      const el = latest.current.textarea.current;
      const caret = next.caret(el ? el.selectionStart : opts.text.length);
      pendingCaret.current = caret;
      latest.current.onChange(next.text, caret);
    }
    storeDraftFiles(id, liveAttachments(next.text, next.attachments));
  }, [id, opts.text, all, loading]);

  const live = liveAttachments(opts.text, all);
  const missing = live.filter((a) => a.kind === 'missing');

  /** Put a placeholder over the current selection (or at the end when the textarea isn't focused). */
  const place = (n: NewAttachment): void => {
    const here = mounted.current && latest.current.id === id;
    const { files } = draftFiles(id);
    const a: Attachment = { ...n, key: crypto.randomUUID(), id: nextId(here ? latest.current.text : loadDraft(id), files, n.kind) };
    setDraftFiles(id, [...files, a]);
    if (!here) {
      // You left while the image was being read: it still belongs to that message.
      editDraft(id, (t) => insertAt(t, t.length, t.length, placeholderFor(a)).text);
      storeDraftFiles(id, liveAttachments(loadDraft(id), draftFiles(id).files));
      return;
    }
    const { text, textarea, onChange } = latest.current;
    const el = textarea.current;
    const focused = el !== null && document.activeElement === el;
    const start = focused ? el.selectionStart : text.length;
    const end = focused ? el.selectionEnd : text.length;
    const next = insertAt(text, start, end, placeholderFor(a));
    pendingCaret.current = next.caret;
    onChange(next.text, next.caret);
    // Keep the newest text value for a second placeholder in the same tick (several images).
    latest.current = { ...latest.current, text: next.text };
  };

  const addImages = (files: readonly File[]): void => {
    const imgs = files.filter((f) => f.type.startsWith('image/'));
    if (imgs.length === 0) return;
    if (!latest.current.images) {
      setError('This agent does not take images.');
      return;
    }
    const now = draftFiles(id);
    const room = MAX_IMAGES - now.pending - liveAttachments(latest.current.text, now.files).filter((a) => a.kind === 'image').length;
    if (imgs.length > room) setError(`At most ${MAX_IMAGES} images per message.`);
    else setError(null);
    for (const f of imgs.slice(0, Math.max(0, room))) {
      addPending(id, 1);
      const reading = prepareImage(f).then(
        (img) => () => place({ kind: 'image', ...img, ...(f.name ? { name: f.name } : {}) }),
        (e: unknown) => () => setError(e instanceof Error ? e.message : String(e)),
      );
      queue.current = queue.current.then(async () => {
        const done = await reading;
        addPending(id, -1);
        done();
      });
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const data = e.clipboardData;
    const files = Array.from(data.files).filter((f) => f.type.startsWith('image/'));
    const plain = data.getData('text/plain');
    // Office apps put a picture of the selection next to the text: text wins, unless the
    // "text" is only the copied files' names (Finder, Explorer).
    if (files.length > 0 && (!plain.trim() || files.every((f) => f.name && plain.includes(f.name)))) {
      e.preventDefault();
      addImages(files);
      return;
    }
    if (plain && shouldCondense(plain)) {
      e.preventDefault();
      place({ kind: 'text', text: plain });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if ((e.key !== 'Backspace' && e.key !== 'Delete') || e.altKey || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return false;
    const { text } = latest.current;
    const { selectionStart: pos, selectionEnd } = e.currentTarget;
    const hit = pos === selectionEnd ? placeholderAt(text, draftFiles(id).files, pos, e.key) : null;
    if (!hit) return false;
    e.preventDefault();
    pendingCaret.current = hit.start;
    latest.current.onChange(text.slice(0, hit.start) + text.slice(hit.end), hit.start);
    return true;
  };

  const hasImageFiles = (e: DragEvent<HTMLElement>): boolean => Array.from(e.dataTransfer.items).some((i) => i.kind === 'file' && i.type.startsWith('image/'));

  const onDragOver = (e: DragEvent<HTMLElement>): void => {
    if (!hasImageFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const onDrop = (e: DragEvent<HTMLElement>): void => {
    const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('image/'));
    if (files.length === 0) return;
    e.preventDefault();
    addImages(files);
  };

  const edit = (text: string): void => {
    pendingCaret.current = null;
    latest.current.onChange(text, text.length);
  };

  return {
    live,
    error,
    pending: pending + (loading ? 1 : 0),
    blocked:
      missing.length === 0
        ? null
        : missing.length === 1
          ? `${placeholderFor(missing[0]!).slice(1, -1)} is missing from this message. Paste it again, or remove it.`
          : `${missing.length} attachments are missing from this message. Paste them again, or remove them.`,
    hasContent: (text) => hasContent(text, all),
    build: (text) => buildInput(text, all),
    typed: (text) => stripPlaceholders(text, all),
    clear: () => {
      clearDraftFiles(id);
      setError(null);
    },
    onPaste,
    onKeyDown,
    onDragOver,
    onDrop,
    addImages,
    expand: (a) => edit(expandInDraft(latest.current.text, a)),
    remove: (a) => edit(removeFromDraft(latest.current.text, a)),
  };
}

/** The draft's attachments above the textarea: a thumbnail for every image, in order, and condensed pastes. */
export function AttachmentTray(props: { draft: DraftAttachments }): ReactNode {
  const { live, pending, remove, expand } = props.draft;
  if (live.length === 0 && pending === 0) return null;
  return (
    <div className="flex max-h-60 flex-wrap items-end gap-2 overflow-y-auto px-1 pt-1 pb-1.5" aria-label="Attachments">
      {live.map((a) =>
        a.kind === 'image' ? (
          <ImageTile key={a.key} image={a} onRemove={() => remove(a)} />
        ) : a.kind === 'missing' ? (
          <div key={a.key} className={cx(TILE, 'border-2 border-dashed border-err bg-err/10 text-err')} role="alert">
            <div className="flex h-20 flex-col items-center justify-center gap-1 px-2 text-center text-[11px] leading-tight">
              <Icon name="alert" size={18} />
              Paste it again
            </div>
            <div className="truncate px-1.5 py-0.5 text-center text-xs font-semibold">{placeholderFor(a).slice(1, -1)} missing</div>
            <RemoveButton label={`Remove ${placeholderFor(a).slice(1, -1)}`} onClick={() => remove(a)} />
          </div>
        ) : (
          <div key={a.key} className="flex h-7 max-w-full items-center gap-1 rounded-md border border-border bg-panel pr-0.5 pl-2 text-xs text-muted">
            <Icon name="file" size={12} />
            <span className="truncate" title={a.text.slice(0, 400)}>
              {placeholderFor(a).slice(1, -1)}
            </span>
            <button type="button" className="rounded px-1 hover:bg-panel-2 hover:text-fg" onClick={() => expand(a)} title="Put the full text back in the message">
              expand
            </button>
            <button type="button" className="rounded p-0.5 hover:bg-panel-2 hover:text-fg" onClick={() => remove(a)} aria-label={`Remove pasted text ${a.id}`}>
              <Icon name="x" size={12} />
            </button>
          </div>
        ),
      )}
      {Array.from({ length: pending }, (_, i) => (
        <div key={`p${i}`} className={cx(TILE, 'flex h-[6.5rem] items-center justify-center border border-dashed border-border text-xs text-muted')}>
          Reading image…
        </div>
      ))}
    </div>
  );
}

const TILE = 'group relative w-32 shrink-0 overflow-hidden rounded-lg';

function ImageTile(props: { image: Extract<Attachment, { kind: 'image' }>; onRemove: () => void }): ReactNode {
  const { image } = props;
  const [big, setBig] = useState(false);
  const label = `Image ${image.id}`;
  const src = dataUrl(image.mediaType, image.dataBase64);
  return (
    <div className={cx(TILE, 'border border-border bg-panel')} data-attachment={label} title={image.name ? `${label}: ${image.name}` : label}>
      <button type="button" className="block w-full" onClick={() => setBig(true)} aria-label={`View ${label}`}>
        <img src={src} alt={label} className="h-20 w-full object-cover" />
        <span className="block border-t border-border px-1.5 py-0.5 text-center text-xs font-semibold text-fg">{label}</span>
      </button>
      <RemoveButton label={`Remove ${label}`} onClick={props.onRemove} />
      {big ? (
        <Modal title={label} onClose={() => setBig(false)} wide>
          <img src={src} alt={label} className="mx-auto max-h-[75vh] max-w-full object-contain" />
        </Modal>
      ) : null}
    </div>
  );
}

function RemoveButton(props: { label: string; onClick: () => void }): ReactNode {
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-label={props.label}
      className={cx('absolute top-0.5 right-0.5 rounded-full bg-bg/85 p-0.5 text-muted hover:text-fg', 'opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:focus:opacity-100')}
    >
      <Icon name="x" size={12} />
    </button>
  );
}

/** Paperclip-style button that opens the image picker (phones have no paste for images). */
export function AttachImageButton(props: { draft: DraftAttachments; disabled?: boolean }): ReactNode {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        disabled={props.disabled}
        onClick={() => input.current?.click()}
        className="mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-50"
        title="Attach images (or paste / drop them)"
        aria-label="Attach images"
      >
        <Icon name="image" size={17} />
      </button>
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          props.draft.addImages(Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />
    </>
  );
}
