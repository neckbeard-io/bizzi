import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cardNeeds } from '@bizzi/protocol';
import type { ReplyCard } from '@bizzi/protocol';
import { selectMachineOnline } from '@bizzi/client';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useAction } from '../../app/hooks.ts';
import { useThemeState } from '../../app/theme.ts';
import { Icon } from '../../components/icons.tsx';
import { KIND_LOOK, NeedPill } from '../../components/needKinds.tsx';
import { ErrorText, cx } from '../../components/ui.tsx';
import { CARD_ATTR, cardsItemId, composeAnswer, placeAnswer, replyCards } from '../../lib/cards.ts';
import { useHasKeyboard } from '../../app/device.ts';
import { editDraft, useDraft } from '../../lib/drafts.ts';

/** Scrolls the timeline to an element inside an item's row and flashes it; provided by the Timeline. */
export const CardJumpContext = createContext<(itemId: string, selector: string) => void>(() => {});

/** Answers picked on a reply's cards, and the message text they made. Kept while the row is unmounted by scrolling. */
interface Picked {
  picks: ReadonlyMap<number, string>;
  text: string;
}
const picked = new Map<string, Picked>();
const NONE: Picked = { picks: new Map(), text: '' };

/**
 * The cards of one reply (spec §11.4): together after it, or, with `slots`, each in the place its quote was
 * found (the rest at the end). `live`: the session still waits on them. `current`: this is its latest reply.
 */
export function ReplyCards(props: {
  sessionId: string;
  itemId: string;
  cards: readonly ReplyCard[];
  slots: ReadonlyMap<number, HTMLElement> | null;
  live: boolean;
  current: boolean;
}): ReactNode {
  const { cards, slots, live } = props;
  const { cardStyle } = useThemeState();
  const loose = cards.flatMap((_, i) => (slots?.has(i) ? [] : [i]));
  const set = (idx: readonly number[], pick?: PickProps): ReactNode => (
    <div className={`rc-set rc-${cardStyle}`} data-reply-cards="">
      {idx.map((i) => {
        const card = cards[i]!;
        const on = card.kind === 'answer' ? props.current : live;
        return <CardView key={i} card={card} index={i} itemId={props.itemId} muted={!on} {...(on && pick ? { pick } : {})} />;
      })}
    </div>
  );
  const all = (pick?: PickProps): ReactNode => (
    <>
      {slots ? [...slots].map(([i, el]) => createPortal(set([i], pick), el, String(i))) : null}
      {loose.length > 0 ? set(loose, pick) : null}
    </>
  );
  return live ? <LiveCards {...props} render={all} /> : <>{all()}</>;
}

interface PickProps {
  chosen: ReadonlyMap<number, string>;
  onPick: (index: number, option: string) => void;
}

/** Picking answers and putting the whole thing off, while the session waits on the cards. */
function LiveCards(props: { sessionId: string; itemId: string; cards: readonly ReplyCard[]; render: (pick: PickProps) => ReactNode }): ReactNode {
  const { sessionId, itemId, cards } = props;
  const store = useStore();
  const keyboard = useHasKeyboard();
  const [draft] = useDraft(sessionId);
  const [state, setState] = useState<Picked>(() => picked.get(itemId) ?? NONE);
  // Deleted or rewritten in the message box: nothing is picked any more.
  const chosen = state.text && draft.includes(state.text) ? state.picks : NONE.picks;
  const onPick = (index: number, option: string): void => {
    const picks = new Map(chosen);
    if (picks.get(index) === option) picks.delete(index);
    else picks.set(index, option);
    const next: Picked = { picks, text: composeAnswer(cards, picks) };
    editDraft(sessionId, (t) => placeAnswer(t, chosen.size > 0 ? state.text : '', next.text));
    picked.set(itemId, next);
    setState(next);
    if (keyboard) [...document.querySelectorAll<HTMLElement>('[data-message-box]')].find((el) => el.dataset.messageBox === sessionId)?.focus();
  };
  // Nodes that don't send `needs` don't know session.setAside either.
  const canSetAside = useBizzi((s) => s.sessions[sessionId]?.needs !== undefined);
  const aside = useBizzi((s) => s.sessions[sessionId]?.setAside !== undefined);
  const online = useBizzi((s) => selectMachineOnline(s, s.sessions[sessionId]?.machineId));
  const putOff = useAction((on: boolean) => store.setAside(sessionId, on));
  const clear = useAction(() => store.dismissAsks(sessionId));
  const button = 'rounded-md px-2 py-1 hover:bg-panel-2 hover:text-fg disabled:opacity-50';
  const offline = online ? undefined : 'The machine is offline';
  return (
    <>
      {props.render({ chosen, onPick })}
      <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted" data-reply-cards="">
        {aside ? <span className="px-2">Set aside, not counted as waiting</span> : null}
        {canSetAside ? (
          <button type="button" className={button} disabled={!online || putOff.busy} title={offline ?? (aside ? 'Make the session wait on you again' : 'Not now: the session stops counting as waiting, and stays under Set aside')} onClick={() => void putOff.run(!aside)}>
            {aside ? 'Bring back' : 'Set aside'}
          </button>
        ) : null}
        <button type="button" className={button} disabled={!online || clear.busy} title={offline ?? "You won't act on this: the session goes idle"} onClick={() => void clear.run()}>
          Clear
        </button>
      </div>
      <ErrorText error={putOff.error ?? clear.error} />
    </>
  );
}

function CardView(props: { card: ReplyCard; index: number; itemId: string; muted: boolean; pick?: PickProps }): ReactNode {
  const { card, index, pick } = props;
  const jump = useContext(CardJumpContext);
  const look = KIND_LOOK[card.kind];
  return (
    <section className="rc" data-kind={card.kind} data-card={index} data-muted={props.muted || undefined} aria-label={`${look.label}: ${card.title}`}>
      <div className="rc-label">
        <Icon name={look.icon} size={14} strokeWidth={2.6} />
        {look.label}
      </div>
      <div className="rc-body">
        {card.quote ? (
          <button type="button" className="rc-title hover:underline" title="Show it in the reply" onClick={() => jump(props.itemId, `[${CARD_ATTR}="${index}"]`)}>
            {card.title}
          </button>
        ) : (
          <div className="rc-title">{card.title}</div>
        )}
        {card.detail ? <div className="rc-detail">{card.detail}</div> : null}
        {pick && card.options ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {card.options.map((o) => (
              <button key={o} type="button" className="rc-option" aria-pressed={pick.chosen.get(index) === o} title="Puts the answer in the message box; nothing is sent yet" onClick={() => pick.onPick(index, o)}>
                {pick.chosen.get(index) === o ? <Icon name="check" size={12} strokeWidth={3} /> : null}
                {o}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}

const SAMPLES: readonly ReplyCard[] = [
  { kind: 'decision', title: 'Delete the old backups?', detail: "They can't be restored.", options: ['Delete', 'Keep'] },
  { kind: 'question', title: 'Where should alerts go?' },
  { kind: 'answer', title: 'The backup failed because the disk was full' },
];

/** The three kinds in the chosen style, for Settings › Appearance. */
export function CardPreview(): ReactNode {
  const { cardStyle } = useThemeState();
  return (
    <div className={`rc-set rc-${cardStyle} pointer-events-none mt-0`}>
      {SAMPLES.map((c, i) => (
        <CardView key={c.kind} card={c} index={i} itemId="" muted={false} {...(c.options ? { pick: { chosen: new Map(), onPick: () => {} } } : {})} />
      ))}
    </div>
  );
}

/** How much of a card (px) must show for it to count as in view. */
const IN_VIEW = 24;

/**
 * Floats over the timeline while the session waits on cards that are scrolled out of view: which kinds, and a
 * click to the first of them.
 */
export function CardsPill(props: { sessionId: string; scrollRef: RefObject<HTMLDivElement | null> }): ReactNode {
  const { sessionId, scrollRef } = props;
  const jump = useContext(CardJumpContext);
  const itemId = useBizzi((s) => (s.sessions[sessionId]?.setAside ? null : cardsItemId(s, sessionId)));
  const item = useBizzi((s) => (itemId ? s.timelines[sessionId]?.items[itemId] : undefined));
  const asks = useBizzi((s) => s.sessions[sessionId]?.asks);
  // The hidden cards as "index,index…", with "^" in front when the first is above the view.
  const [hidden, setHidden] = useState('');
  const cards = item?.kind === 'message' ? replyCards(item, true, asks) : null;
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !itemId || !cards) {
      setHidden('');
      return;
    }
    const check = (): void => {
      const view = root.getBoundingClientRect();
      let above = false;
      const out = cards.flatMap((c, i) => {
        if (c.kind === 'answer') return [];
        const box = root.querySelector(`[data-find-item="${CSS.escape(itemId)}"] [data-card="${i}"]`)?.getBoundingClientRect();
        if (box && box.bottom > view.top + IN_VIEW && box.top < view.bottom - IN_VIEW) return [];
        return [{ i, above: !!box && box.top < view.top }];
      });
      if (out[0]) above = out[0].above;
      setHidden(`${above ? '^' : ''}${out.map((o) => o.i).join(',')}`);
    };
    let frame = 0;
    const soon = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    };
    soon();
    root.addEventListener('scroll', soon, { passive: true });
    const ro = new ResizeObserver(soon);
    ro.observe(root);
    if (root.lastElementChild) ro.observe(root.lastElementChild);
    return () => {
      cancelAnimationFrame(frame);
      root.removeEventListener('scroll', soon);
      ro.disconnect();
    };
    // `cards` is rebuilt on every render of a fallback reply; its text decides it.
  }, [itemId, item, asks, scrollRef]);
  const idx = hidden.replace('^', '').split(',').filter(Boolean).map(Number);
  const shown = cards ? idx.flatMap((i) => cards[i] ?? []) : [];
  if (!itemId || shown.length === 0) return null;
  const needs = cardNeeds(shown);
  return (
    <button
      type="button"
      onClick={() => jump(itemId, `[data-card="${idx[0]}"]`)}
      className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border bg-panel py-1 pr-2.5 pl-1.5 text-xs shadow-md hover:bg-panel-2"
      title={needs[0]!.title}
      data-cards-pill=""
    >
      {(['decision', 'question'] as const).map((k) => {
        const count = needs.filter((n) => n.kind === k).length;
        return count > 0 ? <NeedPill key={k} kind={k} count={count} /> : null;
      })}
      <Icon name="chevronDown" size={14} className={cx(hidden.startsWith('^') && 'rotate-180')} />
      <span className="sr-only">Show what the session waits on</span>
    </button>
  );
}
