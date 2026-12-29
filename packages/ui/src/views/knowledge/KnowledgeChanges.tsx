import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { selectKnowledgeNoticeCount } from '@bizzi/client';
import type { MachineKnowledgeChange } from '@bizzi/client';
import type { KnowledgeItemInfo } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useAction } from '../../app/hooks.ts';
import { Icon } from '../../components/icons.tsx';
import { SectionTitle } from '../../components/layout.tsx';
import { Badge, Button, Empty, ErrorText, Spinner, cx } from '../../components/ui.tsx';
import { formatDateTime, formatRelative } from '../../lib/format.ts';
import { itemDates, scopeLabel, wordDiff } from '../../lib/knowledge.ts';
import type { ScopeContext } from '../../lib/knowledge.ts';
import { routeHref } from '../../lib/router.ts';
import { useScopeContext } from './KnowledgeEditor.tsx';
import { OnMachine } from './KnowledgeInbox.tsx';

/** A date and time, with how long ago that was on hover. */
export function When(props: { iso: string }): ReactNode {
  return (
    <time dateTime={props.iso} title={formatRelative(props.iso)} className="whitespace-nowrap">
      {formatDateTime(props.iso)}
    </time>
  );
}

/** Now page: one quiet line when agents changed rules or memories you haven't looked at. */
export function KnowledgeChangesLink(): ReactNode {
  const n = useBizzi(selectKnowledgeNoticeCount);
  if (n === 0) return null;
  return (
    <a href={routeHref({ name: 'knowledge', tab: 'changes' })} className="mt-6 flex items-center gap-2 px-1 text-sm text-muted hover:text-fg pointer-coarse:min-h-11">
      <Icon name="book" size={15} className="shrink-0" />
      <span>
        {n} knowledge change{n === 1 ? '' : 's'}
      </span>
      <span className="text-accent-text">Review</span>
    </a>
  );
}

/**
 * What agents changed because you asked or your settings allow it, on every machine: already live, so there
 * is nothing to approve. Click one to read it in full, edit or undo it; seen ones stay for 30 days.
 */
export function KnowledgeChanges(props: { onEdit: (item: KnowledgeItemInfo, machineId: string) => void }): ReactNode {
  const store = useStore();
  const ctx = useScopeContext();
  const open = useBizzi((s) => s.connection.state === 'open');
  const rev = useBizzi((s) => s.knowledgeRev);
  // The per-machine inboxes load after the list of machines: follow them, so late machines show up.
  const inbox = useBizzi((s) => s.knowledgeInbox);
  const [changes, setChanges] = useState<MachineKnowledgeChange[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    store.listKnowledgeChanges().then(
      (r) => {
        if (cancelled) return;
        setChanges(r);
        setError(null);
      },
      (e: unknown) => {
        if (!cancelled) setError(e);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [store, open, rev, inbox]);

  const { fresh, seen } = useMemo(() => {
    const all = changes ?? [];
    return { fresh: all.filter((c) => c.seenAt === undefined), seen: all.filter((c) => c.seenAt !== undefined) };
  }, [changes]);
  const markSeen = useAction(async () => store.acceptKnowledge(fresh.map((c) => c.item.id)));
  const undo = useAction(async (c: MachineKnowledgeChange) => store.undoKnowledgeChange(c.item.id, c.machineId));
  const failed = error ?? markSeen.error ?? undo.error;

  const list = (rows: MachineKnowledgeChange[]): ReactNode => (
    <ul className="divide-y divide-border rounded-lg border border-border bg-panel">
      {rows.map((c) => (
        <ChangeRow
          key={c.item.id}
          change={c}
          ctx={ctx}
          expanded={expanded === c.item.id}
          onToggle={() => setExpanded((cur) => (cur === c.item.id ? null : c.item.id))}
          busy={undo.busy || markSeen.busy}
          onUndo={() => void undo.run(c)}
          onEdit={() => props.onEdit(c.item, c.machineId)}
        />
      ))}
    </ul>
  );

  return (
    <div className="scrollbar-thin h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl p-3 md:p-5">
        {failed ? <ErrorText error={failed} className="mb-3" /> : null}
        {changes === null ? (
          <div className="flex justify-center py-8 text-muted">{error ? null : <Spinner />}</div>
        ) : changes.length === 0 ? (
          <Empty icon="book" title="No changes in the last 30 days">
            When an agent saves, edits or forgets something because you asked, it shows up here with an undo.
          </Empty>
        ) : (
          <>
            {fresh.length > 0 ? (
              <>
                <SectionTitle
                  actions={
                    <Button size="sm" icon="check" disabled={markSeen.busy || undo.busy} onClick={() => void markSeen.run()}>
                      Mark all as seen
                    </Button>
                  }
                >
                  New <span className="font-normal tabular-nums">{fresh.length}</span>
                </SectionTitle>
                {list(fresh)}
              </>
            ) : null}
            {seen.length > 0 ? (
              <>
                <SectionTitle>Seen, last 30 days</SectionTitle>
                {list(seen)}
              </>
            ) : null}
            <p className="mt-2 text-xs text-muted">Already live: agents made these changes because you asked, or your settings allow it.</p>
          </>
        )}
      </div>
    </div>
  );
}

const ACTION_LABEL = { added: 'added', updated: 'updated', forgot: 'forgotten' } as const;
const UNDO_HINT = {
  added: 'Removes it',
  updated: 'Brings back the previous version',
  forgot: 'Brings it back',
} as const;

function ChangeRow(props: { change: MachineKnowledgeChange; ctx: ScopeContext; expanded: boolean; onToggle: () => void; busy: boolean; onUndo: () => void; onEdit: () => void }): ReactNode {
  const { change: c, expanded } = props;
  const it = c.item;
  const { sessionId, agent } = it.source;
  const session = useBizzi((s) => (sessionId ? (s.sessions[sessionId] ?? null) : null));
  const dates = itemDates(it);
  return (
    <li>
      <button type="button" aria-expanded={expanded} onClick={props.onToggle} className="flex w-full items-start gap-2 px-3 py-2.5 text-left hover:bg-panel-2">
        <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={14} className="mt-1 shrink-0 text-muted" />
        <div className="min-w-0 flex-1">
          <div className={cx('font-medium', expanded ? 'break-words' : 'truncate', c.action === 'forgot' && 'line-through decoration-muted')}>{it.title}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted">
            <Badge tone={it.type === 'rule' ? 'accent' : 'info'}>{it.type}</Badge>
            <Badge tone={c.action === 'forgot' ? 'warn' : 'ok'}>{ACTION_LABEL[c.action]}</Badge>
            <span>
              <OnMachine machineId={c.machineId} />
              <When iso={c.at} />
            </span>
          </div>
        </div>
      </button>
      {expanded ? (
        <div className="px-3 pb-3 pl-9">
          {c.previous ? <Comparison before={c.previous} after={it} ctx={props.ctx} /> : it.body ? <div className="text-sm break-words whitespace-pre-wrap">{it.body}</div> : null}
          <div className="mt-2 text-xs text-muted">
            {scopeLabel(it.scope, props.ctx)}
            {agent ? <span className="capitalize">{` · ${agent}`}</span> : null}
            {it.source.userRequested ? ' at your request' : ''}
            {sessionId ? (
              <>
                {' · '}
                <a className="text-accent-text hover:underline" href={routeHref({ name: 'session', sessionId, tab: 'chat' })}>
                  {session?.title ?? sessionId}
                </a>
              </>
            ) : null}
            {dates.saved < c.at ? (
              <>
                {' · first saved '}
                <When iso={dates.saved} />
              </>
            ) : null}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {c.action !== 'forgot' ? (
              <Button size="sm" icon="edit" disabled={props.busy} onClick={props.onEdit}>
                Edit
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" icon="back" disabled={props.busy} onClick={props.onUndo} title={UNDO_HINT[c.action]}>
              Undo
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** An edit against the version it replaced: removed words struck through, added ones marked. */
function Comparison(props: { before: KnowledgeItemInfo; after: KnowledgeItemInfo; ctx: ScopeContext }): ReactNode {
  const { before, after, ctx } = props;
  const facts: [string, string, string][] = [
    ['Scope', scopeLabel(before.scope, ctx), scopeLabel(after.scope, ctx)],
    ['Agents', before.appliesTo?.join(', ') || 'every agent', after.appliesTo?.join(', ') || 'every agent'],
    ['Tags', before.tags.join(', ') || 'none', after.tags.join(', ') || 'none'],
  ];
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      {before.title !== after.title ? (
        <div className="font-medium break-words">
          <Words before={before.title} after={after.title} />
        </div>
      ) : null}
      <div className="break-words whitespace-pre-wrap">
        <Words before={before.body} after={after.body} />
      </div>
      {facts
        .filter(([, from, to]) => from !== to)
        .map(([label, from, to]) => (
          <div key={label} className="text-xs text-muted">
            {label}: <del>{from}</del> → <span className="text-fg">{to}</span>
          </div>
        ))}
    </div>
  );
}

function Words(props: { before: string; after: string }): ReactNode {
  const parts = useMemo(() => wordDiff(props.before, props.after), [props.before, props.after]);
  return parts.map((p, i) =>
    p.type === 'add' ? (
      <ins key={i} className="rounded-sm bg-ok/15 text-ok no-underline">
        {p.text}
      </ins>
    ) : p.type === 'del' ? (
      <del key={i} className="rounded-sm bg-err/10 text-err">
        {p.text}
      </del>
    ) : (
      <span key={i}>{p.text}</span>
    ),
  );
}
