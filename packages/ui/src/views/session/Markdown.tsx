import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ReplyCard } from '@bizzi/protocol';
import { markCards } from '../../lib/cards.ts';
import { cachedMarkdown, renderMarkdownAsync } from '../../lib/markdownClient.ts';

/**
 * Assistant text rendered as markdown. Parsing runs in a worker; finished text is cached.
 *
 * While `streaming`, the text grows with every delta. At most one render is in flight: when it
 * lands, the newest text is rendered next, so fast deltas coalesce instead of queueing. Until the
 * newer HTML arrives the previous render stays on screen (it is a prefix of the current text), so
 * the message never flashes back to plain text, including when the stream ends.
 *
 * `cards`: the reply's cards, whose quotes are highlighted in the rendered text. With `onSlots`, each found quote
 * also gets an empty element after its paragraph to put its card in; it's called with them, by card index,
 * whenever the HTML is rendered again.
 */
export const Markdown = memo(function Markdown(props: { text: string; className?: string; streaming?: boolean; cards?: readonly ReplyCard[]; onSlots?: ((slots: ReadonlyMap<number, HTMLElement>) => void) | undefined }): ReactNode {
  const { text } = props;
  const streaming = props.streaming ?? false;
  const [shown, setShown] = useState<{ text: string; html: string } | null>(() => {
    const html = cachedMarkdown(text);
    return html === undefined ? null : { text, html };
  });
  const want = useRef({ text, streaming });
  const busy = useRef(false);
  const alive = useRef(true);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    want.current = { text, streaming };
    const pump = (): void => {
      if (busy.current) return; // the in-flight render picks up want.current when it lands
      const next = want.current;
      const hit = cachedMarkdown(next.text);
      if (hit !== undefined) {
        setShown({ text: next.text, html: hit });
        return;
      }
      busy.current = true;
      void renderMarkdownAsync(next.text, { cache: !next.streaming }).then((html) => {
        busy.current = false;
        if (!alive.current) return;
        setShown({ text: next.text, html });
        const latest = want.current;
        if (latest.text !== next.text || latest.streaming !== next.streaming) pump();
      });
    };
    pump();
  }, [text, streaming]);

  // A render of an earlier prefix of this text is still the right thing to show while catching up.
  const html = shown && (shown.text === text || text.startsWith(shown.text)) ? shown.html : (cachedMarkdown(text) ?? null);
  // React leaves the rendered HTML alone until it changes, so the marks are added once per render of it.
  // Taking them away means putting the HTML back.
  const { cards, onSlots } = props;
  const marks = cards?.length ? JSON.stringify(cards.map((c) => [c.kind, c.quote])) : '';
  const marked = useRef(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || html === null) return;
    if (marked.current) el.innerHTML = html;
    marked.current = false;
    if (!marks || !cards) return;
    const slots = markCards(el, cards, !!onSlots);
    onSlots?.(slots);
    marked.current = true;
  }, [html, marks, onSlots]);
  if (html === null) return <div className={`whitespace-pre-wrap ${props.className ?? ''}`}>{text}</div>;
  return <div ref={box} className={`md ${props.className ?? ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
});
