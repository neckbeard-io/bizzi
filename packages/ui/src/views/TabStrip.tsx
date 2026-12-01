// The desktop main area's tab strip (spec §11.1 Tabs): one tab per open page, the session's agent mark and
// state on its tab, so a background tab that needs you shows it. Sits in the title bar's height on desktop.
import { useEffect, useRef, useState } from 'react';
import type { DragEvent as ReactDragEvent, ReactNode } from 'react';
import { sessionMarkState } from '@bizzi/client';
import { contextMenuHandler } from '../app/contextMenu.ts';
import type { MenuItem } from '../app/contextMenu.ts';
import { useBizzi } from '../app/context.tsx';
import { isMac } from '../app/hotkeys.ts';
import { tabsStore, useTabs } from '../app/tabs.ts';
import { WorkspaceTile } from '../components/labels.tsx';
import { AgentMark, AgentTile } from '../components/marks.tsx';
import { Icon } from '../components/icons.tsx';
import type { IconName } from '../components/icons.tsx';
import { cx } from '../components/ui.tsx';
import { HOTKEYS, hotkeyLabel } from '../lib/hotkeys.ts';
import { parseHash } from '../lib/router.ts';
import type { Route } from '../lib/router.ts';
import { AGENT_LABEL, MARK_LABEL } from '../lib/states.ts';

const PAGE: Partial<Record<Route['name'], { icon: IconName; title: string }>> = {
  machines: { icon: 'machine', title: 'Machines' },
  workspaces: { icon: 'folder', title: 'Workspaces' },
  inbox: { icon: 'inbox', title: 'Inbox' },
  knowledge: { icon: 'brain', title: 'Knowledge' },
  settings: { icon: 'settings', title: 'Settings' },
  ask: { icon: 'sparkle', title: 'Ask' },
  fanout: { icon: 'fork', title: 'Compare' },
  pipeline: { icon: 'tree', title: 'Pipeline' },
  login: { icon: 'key', title: 'Login' },
};

export function TabStrip(): ReactNode {
  const { tabs, active } = useTabs();
  const bar = window.bizzi?.titleBar;
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Many tabs scroll: keep the open one in view.
  useEffect(() => {
    listRef.current?.querySelector('[role="tab"][aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, tabs.length]);
  const closeKey = hotkeyLabel(HOTKEYS.find((h) => h.id === 'closeTab')!, isMac());

  const onDrop = (e: ReactDragEvent): void => {
    e.preventDefault();
    if (drag) tabsStore.move(drag.from, drag.over);
    setDrag(null);
  };

  return (
    <div className="app-drag flex shrink-0 items-end border-b border-border bg-sidebar pl-1.5" style={{ height: Math.max(bar?.height ?? 0, 36) }} data-titlebar data-tabstrip>
      <div ref={listRef} role="tablist" aria-label="Open pages" className="scrollbar-none flex min-w-0 items-end gap-0.5 overflow-x-auto" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
        {tabs.map((href, i) => (
          <Tab
            key={href}
            href={href}
            active={i === active}
            dropBefore={drag !== null && drag.over === i && drag.from > i}
            dropAfter={drag !== null && drag.over === i && drag.from < i}
            closeHint={i === active ? closeKey : undefined}
            onSelect={() => tabsStore.activate(i)}
            onClose={() => tabsStore.close(i)}
            onDragStart={() => setDrag({ from: i, over: i })}
            onDragEnter={() => setDrag((d) => (d ? { ...d, over: i } : d))}
            onDragEnd={() => setDrag(null)}
            menu={() => [
              { label: 'Close tab', icon: 'x', onSelect: () => void tabsStore.close(i) },
              { label: 'Close other tabs', onSelect: () => tabsStore.closeOthers(i), disabled: tabs.length < 2 },
              { label: 'Close tabs to the right', onSelect: () => tabsStore.closeToRight(i), disabled: i === tabs.length - 1 },
            ]}
          />
        ))}
      </div>
      <div className="min-w-6 flex-1 self-stretch" />
    </div>
  );
}

function Tab(props: {
  href: string;
  active: boolean;
  dropBefore: boolean;
  dropAfter: boolean;
  closeHint: string | undefined;
  onSelect: () => void;
  onClose: () => void;
  onDragStart: () => void;
  onDragEnter: () => void;
  onDragEnd: () => void;
  menu: () => MenuItem[];
}): ReactNode {
  const { lead, title, tooltip } = useTabLabel(props.href);
  return (
    <div
      role="tab"
      aria-selected={props.active}
      tabIndex={props.active ? 0 : -1}
      draggable
      title={tooltip}
      onClick={props.onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          props.onSelect();
        }
      }}
      // Middle click closes, as in browsers.
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (e.button === 1) props.onClose();
      }}
      onContextMenu={contextMenuHandler(props.menu, title)}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', props.href);
        props.onDragStart();
      }}
      onDragEnter={props.onDragEnter}
      onDragEnd={props.onDragEnd}
      className={cx(
        'app-no-drag group relative -mb-px flex h-[30px] w-52 min-w-28 shrink cursor-default items-center gap-1.5 rounded-t-md border border-b-0 pr-1 pl-2.5 text-[13px] select-none',
        props.active ? 'border-border bg-panel text-fg' : 'border-transparent text-muted hover:bg-panel/60 hover:text-fg',
        props.dropBefore && 'before:absolute before:inset-y-1 before:-left-px before:w-0.5 before:rounded before:bg-accent',
        props.dropAfter && 'after:absolute after:inset-y-1 after:-right-px after:w-0.5 after:rounded after:bg-accent',
      )}
      data-tab={props.href}
    >
      <span className="flex shrink-0 items-center">{lead}</span>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Close ${title}`}
        title={props.closeHint ? `Close tab (${props.closeHint})` : 'Close tab'}
        onClick={(e) => {
          e.stopPropagation();
          props.onClose();
        }}
        className={cx('flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted hover:bg-panel-2 hover:text-fg', props.active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100')}
      >
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

/** What a tab shows: the page's mark (an agent and its state for sessions) and its name. */
function useTabLabel(href: string): { lead: ReactNode; title: string; tooltip: string } {
  const r = parseHash(href);
  const sessionId = r.name === 'session' ? r.sessionId : null;
  const session = useBizzi((s) => (sessionId ? (s.sessions[sessionId] ?? null) : null));
  const mark = useBizzi((s) => (session ? sessionMarkState(s, session) : null));
  const workspace = useBizzi((s) => (r.name === 'workspace' ? (s.workspaces?.[r.workspaceId] ?? null) : null));
  const machineName = useBizzi((s) => {
    if (r.name !== 'machine') return null;
    const id = r.machineId ?? s.selectedMachineId;
    return id ? (s.machines[id]?.name ?? (s.machine?.id === id ? s.machine.name : null)) : null;
  });
  const pipelineTitle = useBizzi((s) => (r.name === 'pipeline' ? (s.pipelines[r.pipelineId]?.title ?? null) : null));

  if (r.name === 'session') {
    if (!session) return { lead: <Icon name="chat" size={14} className="text-muted" />, title: 'Session', tooltip: 'Session' };
    const title = session.title || AGENT_LABEL[session.agent];
    const lead = mark ? <AgentMark agent={session.agent} state={mark} size={14} /> : <AgentTile agent={session.agent} size={14} />;
    return { lead, title, tooltip: `${title} · ${AGENT_LABEL[session.agent]} · ${mark ? MARK_LABEL[mark] : 'ended'}` };
  }
  if (r.name === 'workspace') {
    const name = workspace?.name ?? 'Workspace';
    return { lead: workspace ? <WorkspaceTile workspace={workspace} size="sm" /> : <Icon name="folder" size={14} />, title: name, tooltip: name };
  }
  if (r.name === 'machine') {
    const name = machineName ?? 'Machine';
    return { lead: <Icon name="machine" size={14} />, title: name, tooltip: name };
  }
  const page = PAGE[r.name] ?? { icon: 'home' as const, title: 'bizzi' };
  const title = r.name === 'pipeline' && pipelineTitle ? pipelineTitle : page.title;
  return { lead: <Icon name={page.icon} size={14} />, title, tooltip: title };
}
