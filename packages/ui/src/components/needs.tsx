// What a session in a list needs from you (spec §11.4): the pills and text of a waiting row, and the buttons to
// put it off (Set aside, Bring back) or be done with it (Clear).
import type { ReactNode } from 'react';
import type { MarkState, SessionNeedGroup } from '@bizzi/client';
import { menuButtonHandler } from '../app/contextMenu.ts';
import { useStore } from '../app/context.tsx';
import { clearNeedsFlow, setAsideFlow } from '../app/sessionActions.ts';
import { OFFLINE, sessionMenu } from '../views/menus.ts';
import { Icon } from './icons.tsx';
import type { IconName } from './icons.tsx';
import { NeedPill } from './needKinds.tsx';
import { cx } from './ui.tsx';

/** One pill per kind, then the first item's text in the normal text color. For a flex row that may shrink. */
export function NeedLine(props: { needs: readonly SessionNeedGroup[] }): ReactNode {
  return (
    <>
      {props.needs.map((n) => (
        <NeedPill key={n.kind} kind={n.kind} count={n.count} />
      ))}
      {props.needs[0] ? <span className="min-w-0 truncate font-normal text-fg">{props.needs[0].text}</span> : null}
    </>
  );
}

interface NeedActionsProps {
  sessionId: string;
  title: string;
  state: MarkState;
  clearable: boolean;
  online: boolean;
}

/**
 * Set aside (or Bring back) and Clear over the right end of a row, on hover and keyboard focus, so they never
 * change its layout. The row around it is `group relative`. Touch screens get `NeedMenuButton` instead.
 */
export function NeedActions(props: NeedActionsProps & { className?: string }): ReactNode {
  const store = useStore();
  const { sessionId: id, title, online } = props;
  if (props.state !== 'waiting' && props.state !== 'aside') return null;
  const aside = props.state === 'aside';
  return (
    <span className={cx('absolute right-1 hidden items-center rounded-md pl-1 pointer-fine:group-focus-within:flex pointer-fine:group-hover:flex', props.className)}>
      {aside ? (
        <RowButton icon="undo" label={`Bring back ${title}`} hint="Bring back: it waits on you again" online={online} onClick={() => void setAsideFlow(store, id, false)} />
      ) : (
        <RowButton icon="aside" label={`Set aside ${title}`} hint="Set aside: not now, until it needs something new" online={online} onClick={() => void setAsideFlow(store, id, true)} />
      )}
      {props.clearable ? <RowButton icon="check" label={`Clear what ${title} needs`} hint="Clear: you won't act on it" online={online} onClick={() => void clearNeedsFlow(store, id)} /> : null}
    </span>
  );
}

function RowButton(props: { icon: IconName; label: string; hint: string; online: boolean; onClick: () => void }): ReactNode {
  return (
    <button
      type="button"
      className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-sidebar hover:text-fg disabled:opacity-40"
      title={props.online ? props.hint : OFFLINE}
      aria-label={props.label}
      disabled={!props.online}
      onClick={props.onClick}
    >
      <Icon name={props.icon} size={14} />
    </button>
  );
}

/** Touch screens, on rows that wait or are set aside: a ⋯ for the session's menu, which holds the same actions. */
export function NeedMenuButton(props: Pick<NeedActionsProps, 'sessionId' | 'title' | 'state' | 'online'>): ReactNode {
  const store = useStore();
  if (props.state !== 'waiting' && props.state !== 'aside') return null;
  return (
    <button
      type="button"
      className="hidden h-11 w-9 shrink-0 items-center justify-center rounded text-muted pointer-coarse:flex"
      aria-label={`More for ${props.title}`}
      onClick={menuButtonHandler(() => {
        const s = store.getState().sessions[props.sessionId];
        return s ? sessionMenu(store, s, props.online) : [];
      }, props.title)}
    >
      <Icon name="more" size={14} />
    </button>
  );
}
