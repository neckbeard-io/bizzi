import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { selectKnowledgeNoticeCount, selectKnowledgeSuggestionCount, selectMachineList, shallowEqual } from '@bizzi/client';
import type { ReactNode } from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { KNOWLEDGE_ALL_MACHINES_TAG, type AgentKind, type KnowledgeItemInfo, type KnowledgeScopeLevel } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { navigate, useAction } from '../../app/hooks.ts';
import { useTargetMachineId } from '../../app/machine.ts';
import { Icon } from '../../components/icons.tsx';
import type { IconName } from '../../components/icons.tsx';
import { PageHeader } from '../../components/layout.tsx';
import { Badge, Button, Empty, ErrorText, IconButton, Input, Segmented, Select, Spinner, Tabs, cx } from '../../components/ui.tsx';
import { KNOWLEDGE_AGENTS, SCOPE_LEVELS, filterByAgent, itemDates, scopeLabel } from '../../lib/knowledge.ts';
import type { ScopeContext } from '../../lib/knowledge.ts';
import { KnowledgeEditor, useScopeContext } from './KnowledgeEditor.tsx';
import type { EditorTarget } from './KnowledgeEditor.tsx';
import { KnowledgeChanges, When } from './KnowledgeChanges.tsx';
import { KnowledgeInbox } from './KnowledgeInbox.tsx';
import { PromoteDialog } from './PromoteDialog.tsx';

type LevelFilter = 'all' | KnowledgeScopeLevel;
type TypeFilter = 'all' | 'rule' | 'memory';

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * Library: suggestions waiting for an OK on any machine, pinned on top, then one machine's rules and memories,
 * filtered by scope, type, agent and a search; create, edit, forget. Changes: what agents changed lately.
 */
export function KnowledgeView(props: { tab: 'library' | 'changes' }): ReactNode {
  const store = useStore();
  const rev = useBizzi((s) => s.knowledgeRev);
  const open = useBizzi((s) => s.connection.state === 'open');
  const machineId = useTargetMachineId();
  const waiting = useBizzi((s) => selectKnowledgeSuggestionCount(s) > 0);
  const fresh = useBizzi(selectKnowledgeNoticeCount);
  const library = props.tab === 'library';
  const machines = useBizzi((s) => (s.role === 'hub' ? selectMachineList(s) : []), shallowEqual);
  const switchedOff = useBizzi((s) =>
    s.prefs?.sessionExtras === false ? 'everywhere' : s.knowledgeSettings?.enabled === false ? 'machine' : null,
  );
  const ctx = useScopeContext();
  const [level, setLevel] = useState<LevelFilter>('all');
  const [type, setType] = useState<TypeFilter>('all');
  const [agent, setAgent] = useState<'all' | AgentKind>('all');
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query.trim(), 250);
  const [items, setItems] = useState<KnowledgeItemInfo[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [promoting, setPromoting] = useState(false);

  useEffect(() => {
    if (!open || !library) return;
    let cancelled = false;
    const params: Parameters<typeof store.listKnowledge>[0] = { limit: 500, status: 'active' }; // suggestions are pinned above
    if (level !== 'all') params.scopeLevel = level;
    if (type !== 'all') params.type = type;
    if (debounced) params.query = debounced;
    store.listKnowledge(params).then(
      (r) => {
        if (cancelled) return;
        setItems(r);
        setError(null);
      },
      (e: unknown) => {
        if (!cancelled) setError(e);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [store, open, library, level, type, debounced, rev, machineId]);

  const visible = useMemo(() => filterByAgent(items ?? [], agent), [items, agent]);
  const filtered = level !== 'all' || type !== 'all' || agent !== 'all' || debounced !== '';

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Knowledge"
        subtitle="Rules every matching session gets, and memories agents recall"
        actions={
          <>
            <Button size="sm" variant="primary" icon="plus" onClick={() => setEditor({ mode: 'new', type: 'rule' })}>
              Rule
            </Button>
            <Button size="sm" icon="plus" onClick={() => setEditor({ mode: 'new', type: 'memory' })}>
              Memory
            </Button>
            <Button size="sm" icon="file" onClick={() => setPromoting(true)} title="Copy picked memories into a workspace's AGENTS.md">
              AGENTS.md…
            </Button>
            <IconButton icon="settings" label="Knowledge settings" onClick={() => navigate({ name: 'settings', section: 'knowledge' })} />
          </>
        }
      />
      {switchedOff ? (
        <div className="shrink-0 border-b border-warn/30 bg-warn/5" role="status">
          <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-2 px-3 py-2 text-sm text-warn md:px-5">
            <span className="min-w-0 flex-1">
              {switchedOff === 'everywhere'
                ? '✕ bizzi’s rules, memory and tools are off on every machine: sessions start without them.'
                : '✕ bizzi’s rules, memory and tools are off on this machine: sessions start without them.'}
            </span>
            <Button size="sm" onClick={() => navigate({ name: 'settings', section: 'knowledge' })}>
              Settings
            </Button>
          </div>
        </div>
      ) : null}
      <div className="shrink-0 border-b border-border bg-panel">
        <div className="mx-auto w-full max-w-4xl px-3 pt-2 md:px-5">
          <Tabs<'library' | 'changes'>
            value={props.tab}
            onChange={(t) => navigate(t === 'changes' ? { name: 'knowledge', tab: 'changes' } : { name: 'knowledge' })}
            items={[
              { value: 'library', label: 'Library' },
              { value: 'changes', label: fresh > 0 ? `Changes (${fresh})` : 'Changes' },
            ]}
          />
        </div>
        <div className={cx('mx-auto w-full max-w-4xl flex-wrap items-center gap-2 px-3 py-2 md:px-5', library ? 'flex' : 'hidden')}>
          <div className="relative min-w-48 flex-1">
            <Icon name="search" size={15} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search titles, details, tags" className="pl-8" aria-label="Search knowledge" type="search" />
          </div>
          {machines.length > 1 && machineId ? (
            <Select className="h-8 w-auto py-0 text-xs" value={machineId} onChange={(e) => store.selectMachine(e.target.value)} aria-label="Machine" title="Whose rules and memories to list">
              {machines.map((m) => (
                <option key={m.id} value={m.id} disabled={!m.online}>
                  {m.online ? `On ${m.name}` : `${m.name} (offline)`}
                </option>
              ))}
            </Select>
          ) : null}
          <Segmented<TypeFilter>
            size="sm"
            value={type}
            onChange={setType}
            items={[
              { value: 'all', label: 'All' },
              { value: 'rule', label: 'Rules' },
              { value: 'memory', label: 'Memories' },
            ]}
          />
          <Select className="h-8 w-auto py-0 text-xs" value={level} onChange={(e) => setLevel(e.target.value as LevelFilter)} aria-label="Scope">
            <option value="all">Every scope</option>
            {SCOPE_LEVELS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </Select>
          <Select className="h-8 w-auto py-0 text-xs" value={agent} onChange={(e) => setAgent(e.target.value as 'all' | AgentKind)} aria-label="Agent">
            <option value="all">Every agent</option>
            {KNOWLEDGE_AGENTS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </Select>
        </div>
      </div>
      {library ? <ErrorText error={error} className="mx-3 mt-2 md:mx-5" /> : null}
      <div className="min-h-0 flex-1">
        {!library ? (
          <KnowledgeChanges onEdit={(item, home) => setEditor({ mode: 'edit', item, machineId: home })} />
        ) : items === null && !waiting ? (
          <div className="flex h-full items-center justify-center text-muted">{error ? null : <Spinner />}</div>
        ) : visible.length === 0 ? (
          <div className="scrollbar-thin h-full overflow-y-auto">
            {waiting ? <Waiting /> : null}
            {items === null ? (
              <div className="flex justify-center py-8 text-muted">{error ? null : <Spinner />}</div>
            ) : (
              <Empty icon="book" title={filtered ? 'Nothing matches' : 'No knowledge yet'}>
                {filtered ? 'Try another scope, agent or search.' : 'Add a rule (“always use pnpm”) or a memory, or let agents suggest them while they work.'}
              </Empty>
            )}
          </div>
        ) : (
          <KnowledgeList items={visible} waiting={waiting} ctx={ctx} onEdit={(item) => setEditor({ mode: 'edit', item })} />
        )}
      </div>
      {editor ? <KnowledgeEditor target={editor} onClose={() => setEditor(null)} /> : null}
      {promoting ? <PromoteDialog onClose={() => setPromoting(false)} /> : null}
    </div>
  );
}

/** What waits for your OK on any machine, with its answers: the same cards as on the Now page. */
function Waiting(): ReactNode {
  return (
    <div className="mx-auto max-w-4xl border-b border-border px-3 pt-4 pb-5 md:px-5">
      <KnowledgeInbox />
    </div>
  );
}

/**
 * Virtualized list: only visible rows are mounted; rows measure themselves (expandable bodies). What waits
 * for an OK is row 0, so it scrolls with the rest; it stays mounted to keep what's ticked in it.
 */
function KnowledgeList(props: { items: KnowledgeItemInfo[]; waiting: boolean; ctx: ScopeContext; onEdit: (item: KnowledgeItemInfo) => void }): ReactNode {
  const { items } = props;
  const lead = props.waiting ? 1 : 0;
  const parentRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({
    count: items.length + lead,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 132,
    overscan: 6,
    getItemKey: (i) => (i < lead ? 'waiting' : (items[i - lead]?.id ?? i)),
    rangeExtractor: (r) => (lead ? [...new Set([0, ...defaultRangeExtractor(r)])] : defaultRangeExtractor(r)),
    paddingStart: 12,
    paddingEnd: 24,
  });
  return (
    <div ref={parentRef} className="scrollbar-thin h-full overflow-y-auto">
      <div style={{ height: v.getTotalSize(), position: 'relative' }}>
        {v.getVirtualItems().map((vi) => {
          const item = items[vi.index - lead];
          if (!item && vi.index >= lead) return null;
          return (
            <div key={vi.key} data-index={vi.index} ref={v.measureElement} style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vi.start}px)` }}>
              {item ? (
                <div className="mx-auto max-w-4xl px-3 py-1.5 md:px-5">
                  <KnowledgeRow item={item} scope={scopeLabel(item.scope, props.ctx)} onEdit={props.onEdit} />
                </div>
              ) : (
                <Waiting />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const SCOPE_ICON: Record<KnowledgeScopeLevel, IconName> = { global: 'user', tag: 'tag', machine: 'machine', project: 'git', workspace: 'folder', session: 'chat', team: 'user' };

const VIA_LABEL: Record<KnowledgeItemInfo['source']['via'], string> = { ui: 'added by you', tool: 'saved by', harvest: 'imported from', extract: 'extracted from' };

const KnowledgeRow = memo(function KnowledgeRow(props: { item: KnowledgeItemInfo; scope: string; onEdit: (item: KnowledgeItemInfo) => void }): ReactNode {
  const store = useStore();
  const it = props.item;
  const [expanded, setExpanded] = useState(false);
  const forget = useAction(() => store.forgetKnowledge(it.id));
  const long = it.body.length > 220 || it.body.split('\n').length > 3;
  const src = it.source;
  const dates = itemDates(it);
  const provenance = src.via === 'ui' ? VIA_LABEL.ui : `${VIA_LABEL[src.via]} ${src.agent ?? 'an agent'}`;
  return (
    <article className="rounded-lg border border-border bg-panel px-3.5 py-3">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-1">
            <Badge tone={it.type === 'rule' ? 'accent' : 'info'}>{it.type}</Badge>
            {it.kind ? <Badge>{it.kind}</Badge> : null}
            <Badge title="scope">
              <Icon name={SCOPE_ICON[it.scope.level]} size={11} />
              {props.scope}
            </Badge>
            {it.appliesTo?.length ? <Badge tone="warn">only {it.appliesTo.join(', ')}</Badge> : null}
          </div>
          <h3 className="font-medium break-words">{it.title}</h3>
        </div>
        <IconButton icon="edit" label="Edit" onClick={() => props.onEdit(it)} />
        <IconButton
          icon="trash"
          label="Forget"
          disabled={forget.busy}
          onClick={() => {
            if (window.confirm(`Forget “${it.title}”? Agents will stop seeing it.`)) void forget.run();
          }}
        />
      </div>
      {it.body ? (
        <div className={cx('mt-1 text-sm whitespace-pre-wrap text-muted', !expanded && long && 'line-clamp-3')}>{it.body}</div>
      ) : null}
      {long ? (
        <button type="button" className="mt-0.5 text-xs text-accent-text hover:underline" onClick={() => setExpanded((e) => !e)}>
          {expanded ? 'Show less' : 'Show more'}
        </button>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
        {it.tags.map((t) =>
          t === KNOWLEDGE_ALL_MACHINES_TAG ? (
            <span key={t} className="rounded bg-panel-2 px-1.5 py-0.5 text-fg">
              every machine
            </span>
          ) : (
            <span key={t} className="rounded bg-panel-2 px-1.5 py-0.5">
              #{t}
            </span>
          ),
        )}
        <span className="ml-auto">
          {provenance}
          {src.userRequested ? ' at your request' : ''} · <When iso={dates.saved} />
          {dates.edited ? (
            <>
              {' · edited '}
              <When iso={dates.edited} />
            </>
          ) : null}
        </span>
      </div>
      <ErrorText error={forget.error} className="mt-2" />
    </article>
  );
});
