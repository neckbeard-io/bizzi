// What a session needs from you, by kind (spec §11.4): one icon, word and color for each, shared by reply cards
// and the pills in lists. The icon and the word always go together with the color, for colorblind users.
import type { ReactNode } from 'react';
import { Icon } from './icons.tsx';
import type { IconName } from './icons.tsx';
import { cx } from './ui.tsx';

export type NeedKind = 'approve' | 'login' | 'budget' | 'decision' | 'question';
export type CardKind = 'decision' | 'question' | 'answer';

interface KindLook {
  label: string;
  /** With a count: "2 decisions". */
  many: (n: number) => string;
  icon: IconName;
  /** Solid fill with readable text on it. */
  solid: string;
}

const WAITING = 'bg-state-waiting text-state-waiting-foreground';
const QUESTION = 'bg-state-working text-state-working-foreground';

export const KIND_LOOK: Record<NeedKind | CardKind, KindLook> = {
  approve: { label: 'Approve', many: (n) => `${n} approvals`, icon: 'shield', solid: WAITING },
  login: { label: 'Log in', many: () => 'Log in', icon: 'key', solid: WAITING },
  budget: { label: 'Budget', many: () => 'Budget', icon: 'gauge', solid: WAITING },
  decision: { label: 'Decision', many: (n) => `${n} decisions`, icon: 'decision', solid: WAITING },
  question: { label: 'Question', many: (n) => `${n} questions`, icon: 'question', solid: QUESTION },
  answer: { label: 'Answer', many: (n) => `${n} answers`, icon: 'check', solid: 'bg-state-done text-state-done-foreground' },
};

/** A solid pill naming one kind of need, with a count when there are several. */
export function NeedPill(props: { kind: NeedKind; count?: number; className?: string }): ReactNode {
  const k = KIND_LOOK[props.kind];
  const n = props.count ?? 1;
  return (
    <span
      className={cx('inline-flex shrink-0 items-center gap-1 rounded-full py-px pr-2 pl-1.5 text-[10px] leading-[14px] font-semibold whitespace-nowrap', k.solid, props.className)}
      data-need={props.kind}
    >
      <Icon name={k.icon} size={10} strokeWidth={3} />
      {n > 1 ? k.many(n) : k.label}
    </span>
  );
}
