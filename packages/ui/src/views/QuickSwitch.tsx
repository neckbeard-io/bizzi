// Go to… (⌘K): jump to a session, workspace or machine by name, or find a session by what was said in it
// (`history.search` on every online machine). Live sessions and workspaces show before you type.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { selectMachineList, selectMachineOnline } from '@bizzi/client';
import type { BizziState } from '@bizzi/client';
import type { AgentKind, HistoryHit } from '@bizzi/protocol';
import { useStore } from '../app/context.tsx';
import { quickSwitchStore, requestFind, useQuickSwitchOpen } from '../app/find.ts';
import { useHasKeyboard } from '../app/device.ts';
import { navigate } from '../app/hooks.ts';
import { isMac } from '../app/hotkeys.ts';
import { Icon } from '../components/icons.tsx';
import type { IconName } from '../components/icons.tsx';
import { AgentTile } from '../components/marks.tsx';
import { Kbd, Spinner, cx } from '../components/ui.tsx';
import { STATUS_LABEL, formatRelative } from '../lib/format.ts';
import { rankEntries, snippetParts, switchEntries, textSearchQuery } from '../lib/quickSwitch.ts';
import type { SwitchEntry, SwitchKind } from '../lib/quickSwitch.ts';
import { AGENT_LABEL } from '../lib/states.ts';

export function QuickSwitchHost(): ReactNode {
  const open = useQuickSwitchOpen();
  return open ? <QuickSwitch /> : null;
}

const GROUP_LABEL: Record<SwitchKind, string> = {
  session: 'Sessions',
  workspace: 'Workspaces',
  machine: 'Machines',
};
const KIND_ICON: Record<SwitchKind, IconName> = {
  session: 'chat',
  workspace: 'folder',
  machine: 'machine',
};
/** Conversation search starts at this many characters; shorter queries match too much text to be useful. */
const MIN_TEXT_QUERY = 3;

interface TextHit {
  sessionId: string;
  title: string;
  agent: AgentKind;
  snippet: string;
  /** The first matched words, for the session's find bar. */
  term: string;
  ts: string;
}

type Row = { type: 'entry'; entry: SwitchEntry } | { type: 'text'; hit: TextHit };

function useTextHits(query: string): { hits: TextHit[]; busy: boolean } {
  const store = useStore();
  const [hits, setHits] = useState<TextHit[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const q = query.trim();
    if (q.length < MIN_TEXT_QUERY) {
      setHits([]);
      setBusy(false);
      return;
    }
    let live = true;
    setBusy(true);
    const t = setTimeout(() => {
      const s = store.getState();
      const machines = selectMachineList(s).filter((m) => selectMachineOnline(s, m.id));
      void Promise.all(
        machines.map((m) =>
          store
            .searchHistory({
              machineId: m.id,
              query: textSearchQuery(q),
              limit: 10,
            })
            .then(
              (r) => r.hits,
              () => [] as HistoryHit[],
            ),
        ),
      ).then((lists) => {
        if (!live) return;
        const seen = new Set<string>();
        const out: TextHit[] = [];
        // Best match per machine first, then round-robin, so one machine doesn't push out the others.
        for (let i = 0; out.length < 10; i++) {
          let any = false;
          for (const list of lists) {
            const h = list[i];
            if (!h) continue;
            any = true;
            if (seen.has(h.sessionId)) continue;
            seen.add(h.sessionId);
            const parts = snippetParts(h.snippet);
            const term = parts.find((p) => p.hit)?.text ?? q;
            out.push({
              sessionId: h.sessionId,
              title: store.getState().sessions[h.sessionId]?.title || h.title || 'Untitled session',
              agent: h.agent,
              snippet: h.snippet,
              term,
              ts: h.ts,
            });
          }
          if (!any) break;
        }
        setHits(out);
        setBusy(false);
      });
    }, 220);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [store, query]);
  return { hits, busy };
}

function detail(s: BizziState, e: SwitchEntry, multiMachine: boolean): string {
  const machine = e.machineId ? (s.machines[e.machineId]?.name ?? (s.machine?.id === e.machineId ? s.machine.name : '')) : '';
  if (e.kind === 'machine') return e.live ? 'online' : 'offline';
  const ws = e.workspaceId ? s.workspaces?.[e.workspaceId] : undefined;
  if (e.kind === 'workspace') return [ws?.branch ?? '', ws?.path ?? '', multiMachine ? machine : ''].filter(Boolean).join(' · ');
  const status = e.status === 'ended' ? 'ended' : e.status ? STATUS_LABEL[e.status].toLowerCase() : '';
  return [e.agent ? AGENT_LABEL[e.agent] : '', ws?.name ?? '', multiMachine ? machine : '', status, formatRelative(e.updatedAt)].filter(Boolean).join(' · ');
}

function QuickSwitch(): ReactNode {
  const store = useStore();
  const [query, setQuery] = useState('');
  const keyboard = useHasKeyboard();
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // A snapshot taken on open: the list doesn't shift under the cursor while sessions update.
  const snapshot = useMemo(() => store.getState(), [store]);
  const entries = useMemo(() => switchEntries(snapshot), [snapshot]);
  const multiMachine = useMemo(() => selectMachineList(snapshot).length > 1, [snapshot]);
  const groups = useMemo(() => rankEntries(entries, query), [entries, query]);
  const text = useTextHits(query);

  // Sessions already listed by name aren't repeated under "Mentioned in conversations".
  const textHits = useMemo(() => {
    const listed = new Set(groups.flatMap((g) => (g.kind === 'session' ? g.entries.map((e) => e.id) : [])));
    return text.hits.filter((h) => !listed.has(h.sessionId));
  }, [groups, text.hits]);
  const rows: Row[] = useMemo(
    () => [...groups.flatMap((g) => g.entries.map((entry): Row => ({ type: 'entry', entry }))), ...textHits.map((hit): Row => ({ type: 'text', hit }))],
    [groups, textHits],
  );
  const cur = Math.min(sel, Math.max(0, rows.length - 1));

  useEffect(() => setSel(0), [query]);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-row="${cur}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [cur]);

  const close = (): void => quickSwitchStore.close();
  const choose = (row: Row | undefined): void => {
    if (!row) return;
    close();
    if (row.type === 'text') {
      navigate({ name: 'session', sessionId: row.hit.sessionId, tab: 'chat' });
      requestFind({ sessionId: row.hit.sessionId, query: row.hit.term });
      return;
    }
    const e = row.entry;
    if (e.kind === 'session') navigate({ name: 'session', sessionId: e.id, tab: 'chat' });
    else if (e.kind === 'workspace') navigate({ name: 'workspace', workspaceId: e.id });
    else {
      store.selectMachine(e.id);
      navigate({ name: 'machine', machineId: e.id });
    }
  };

  const mac = isMac();
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault();
      setSel(rows.length ? (cur + 1) % rows.length : 0);
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault();
      setSel(rows.length ? (cur - 1 + rows.length) % rows.length : 0);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(rows[cur]);
    } else if (e.key === 'Escape' || (e.key.toLowerCase() === 'k' && (mac ? e.metaKey : e.ctrlKey))) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  let i = 0;
  const rowProps = (idx: number, row: Row) => ({
    'data-row': idx,
    role: 'option',
    'aria-selected': idx === cur,
    onMouseMove: () => idx !== cur && setSel(idx),
    onClick: () => choose(row),
    className: cx('flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left', idx === cur ? 'bg-accent-soft text-fg' : 'text-fg'),
  });
  const textQuery = query.trim().length >= MIN_TEXT_QUERY;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 px-3 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Go to"
        className="flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-panel shadow-xl"
        onKeyDown={onKey}
      >
        <div className="flex items-center gap-2 border-b border-border px-3">
          <Icon name="search" size={16} className="shrink-0 text-muted" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Go to a session, workspace or machine, or search what was said…"
            aria-label="Go to"
            role="combobox"
            aria-expanded="true"
            aria-controls="quick-switch-list"
            spellCheck={false}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted/70"
          />
          {text.busy ? <Spinner size={14} className="shrink-0 text-muted" /> : null}
        </div>
        <div ref={listRef} id="quick-switch-list" role="listbox" className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-1.5">
          {groups.map((g) => (
            <div key={g.kind} className="mb-1">
              <div className="px-2.5 pt-1.5 pb-1 text-[11px] font-semibold tracking-wide text-muted uppercase">
                {query.trim() ? GROUP_LABEL[g.kind] : g.kind === 'session' ? 'Live sessions' : GROUP_LABEL[g.kind]}
              </div>
              {g.entries.map((e) => {
                const idx = i++;
                const row: Row = { type: 'entry', entry: e };
                return (
                  <div key={`${e.kind}:${e.id}`} {...rowProps(idx, row)}>
                    {e.kind === 'session' && e.agent ? <AgentTile agent={e.agent} size={18} /> : <Icon name={KIND_ICON[e.kind]} size={16} className="shrink-0 text-muted" />}
                    <span className={cx('min-w-0 shrink truncate text-sm', e.kind === 'session' && !e.live && 'text-muted')}>{e.title}</span>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted">{detail(snapshot, e, multiMachine)}</span>
                    {e.kind === 'machine' ? <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', e.live ? 'bg-ok' : 'bg-muted')} /> : null}
                  </div>
                );
              })}
            </div>
          ))}
          {textHits.length > 0 ? (
            <div className="mb-1">
              <div className="px-2.5 pt-1.5 pb-1 text-[11px] font-semibold tracking-wide text-muted uppercase">Mentioned in conversations</div>
              {textHits.map((h) => {
                const idx = i++;
                const row: Row = { type: 'text', hit: h };
                return (
                  <div key={`text:${h.sessionId}`} {...rowProps(idx, row)}>
                    <AgentTile agent={h.agent} size={18} />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-baseline gap-2">
                        <span className="min-w-0 truncate text-sm">{h.title}</span>
                        <span className="shrink-0 text-xs text-muted">{formatRelative(h.ts)}</span>
                      </span>
                      <span className="block truncate text-xs text-muted">
                        {snippetParts(h.snippet).map((p, k) =>
                          p.hit ? (
                            <mark key={k} className="rounded-sm bg-warn/25 px-0.5 text-fg">
                              {p.text}
                            </mark>
                          ) : (
                            <span key={k}>{p.text}</span>
                          ),
                        )}
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          ) : null}
          {rows.length === 0 && !text.busy ? (
            <div className="px-3 py-6 text-center text-sm text-muted">{query.trim() ? `Nothing matches “${query.trim()}”${textQuery ? '' : ' by name'}.` : 'No sessions or workspaces yet.'}</div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-[11px] text-muted">
          {keyboard ? (
            <>
              <span className="inline-flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> move
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>Enter</Kbd> open
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>Esc</Kbd> close
              </span>
            </>
          ) : null}
          <span className="flex-1 text-right">{textQuery ? 'Names, and prompts and replies on every online machine' : `Type ${MIN_TEXT_QUERY}+ characters to search conversations too`}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
