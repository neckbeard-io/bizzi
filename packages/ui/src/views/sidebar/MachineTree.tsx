import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  breakdownEqual,
  collapsedCounts,
  contextView,
  machineSummaryEqual,
  machineTotalsLabel,
  selectMachineList,
  selectMachineSummary,
  selectMachineWorkspaces,
  selectWorkspaceBreakdown,
  selectWorkspaceRow,
  selectWorktreeUse,
  shallowEqual,
  workspaceRowEqual,
  workspaceTreeEqual,
} from '@bizzi/client';
import type { ContextView, SessionBreakdownLine, WorkspaceRowModel } from '@bizzi/client';
import type { MachineInfo } from '@bizzi/protocol';
import { openAddWorkspace } from '../../app/addWorkspace.ts';
import { contextMenuHandler, menuButtonHandler } from '../../app/contextMenu.ts';
import { useBizzi, useStore } from '../../app/context.tsx';
import { isMac, startDefaultSession } from '../../app/hotkeys.ts';
import { navigate, useAge, useLongPress, useMediaQuery } from '../../app/hooks.ts';
import { Icon } from '../../components/icons.tsx';
import { WorkspaceTile } from '../../components/labels.tsx';
import { PresenceDot } from '../../components/MachineSwitcher.tsx';
import { AgentMark, MarkCount, MarkDot, StateSymbol, stateSymbolOffset } from '../../components/marks.tsx';
import { NeedActions, NeedLine, NeedMenuButton } from '../../components/needs.tsx';
import { Modal, cx } from '../../components/ui.tsx';
import { formatAgeShort, formatRelative, keepAwakeSummary, machineKind } from '../../lib/format.ts';
import { HOTKEYS, hotkeyLabel } from '../../lib/hotkeys.ts';
import { LABEL_COLOR_NAME, labelVar, machineTagsLabel } from '../../lib/labels.ts';
import { routeHref } from '../../lib/router.ts';
import { AGENT_LABEL, MARK_LABEL, MARK_TEXT, pendingUpdatesLabel, visibleMarks } from '../../lib/states.ts';
import { MAX_NEST_INDENT, TREE_NAV_KEYS, groupWorkspaces, isTypingKey, layoutSessionTree, readCollapsed, treeNavAction } from '../../lib/sidebarTree.ts';
import type { WorkspaceGroup } from '../../lib/sidebarTree.ts';
import { loadJson, saveJson } from '../../lib/storage.ts';
import { machineMenu, sessionMenu, workspaceMenu } from '../menus.ts';

type Variant = 'desktop' | 'phone';

const COLLAPSED_KEY = 'bizzi.sidebar.collapsed';
const FOLDED_KEY = 'bizzi.sidebar.folded';
const HELPERS_FOLDED_KEY = 'bizzi.sidebar.helpersFolded';

/**
 * Row highlights stay neutral (a lighter panel and a thin foreground edge), so color in the sidebar only
 * ever means identity (workspace tiles, machine stripes, agent marks) or a warning, never "selected".
 */
const ROW_SELECTED = 'bg-row-selected text-fg shadow-[inset_2px_0_0_var(--foreground)]';
const ROW_HOVER = 'hover:bg-row-hover';

/**
 * A file tree (spec §11.1): machines, their workspaces, and under each workspace its open sessions (ended ones
 * are listed on the workspace's page), and then, under a "Worktrees" heading, the worktrees with sessions you
 * started there, with guide lines. Helpers sit under the session that started them, wherever they run (a
 * worktree shows as a branch chip on the helper's row), and fold away under it. Each session row shows its state, name and a
 * context bar. Machines and workspaces fold and remember it on this device; a folded workspace summarizes
 * its sessions as marks, an urgent line and a hover breakdown. Each machine header opens the machine's page.
 *
 * Auto width (Shell): elements marked `data-fit-ignore` (session rows, notes) don't widen the sidebar.
 *
 * Keyboard: with a row focused, ↑/↓ move between rows and →/← open and close the ones with children, and
 * typing a character moves into the open page's message box (`onTreeKey`). Opening a session from a row
 * with the keyboard leaves focus on the row (`useFocusOnOpen`), so the arrows keep working. Each row's link carries `data-tree-item` and `data-tree-level`, its caret `data-tree-toggle`,
 * and the row around both `data-tree-row`.
 */
export function MachineTree(props: {
  variant: Variant;
  activeWorkspaceId?: string | null;
  activeMachineId?: string | null;
  activeSessionId?: string | null;
  className?: string;
}): ReactNode {
  const machines = useBizzi(selectMachineList, shallowEqual);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => loadJson<Record<string, boolean>>(COLLAPSED_KEY) ?? {});
  const toggle = useCallback((id: string) => {
    setCollapsed((c) => {
      const next = { ...c, [id]: !c[id] };
      saveJson(COLLAPSED_KEY, next);
      return next;
    });
  }, []);
  const [folded, setFolded] = useState<Record<string, boolean>>(() => readCollapsed(loadJson(FOLDED_KEY)));
  const fold = useCallback((id: string) => {
    setFolded((c) => {
      const next = { ...c };
      if (next[id]) delete next[id];
      else next[id] = true;
      saveJson(FOLDED_KEY, next);
      return next;
    });
  }, []);
  // Parents whose helpers are folded away, per device (everything starts unfolded).
  const [helpersFolded, setHelpersFolded] = useState<Record<string, boolean>>(() => readCollapsed(loadJson(HELPERS_FOLDED_KEY)));
  const foldHelpers = useCallback((id: string) => {
    setHelpersFolded((c) => {
      const next = { ...c };
      if (next[id]) delete next[id];
      else next[id] = true;
      saveJson(HELPERS_FOLDED_KEY, next);
      return next;
    });
  }, []);
  const nest = useMemo(() => ({ folded: helpersFolded, onFold: foldHelpers }), [helpersFolded, foldHelpers]);
  if (machines.length === 0) return <div className="px-2 text-xs text-muted">No machines yet</div>;
  return (
    <div className={cx('flex flex-col gap-1', props.className)} onKeyDown={onTreeKey}>
      {machines.map((m) => (
        <MachineSection
          key={m.id}
          machine={m}
          variant={props.variant}
          collapsed={collapsed[m.id] ?? false}
          onToggle={toggle}
          activeWorkspaceId={props.activeWorkspaceId ?? null}
          activeSessionId={props.activeSessionId ?? null}
          folded={folded}
          onFold={fold}
          nest={nest}
          active={props.activeMachineId === m.id}
        />
      ))}
    </div>
  );
}

/**
 * Keys on a focused row: arrows walk the visible `data-tree-item` links in order (see `treeNavAction`); a
 * typed character moves into the open page's message box.
 */
function onTreeKey(e: KeyboardEvent<HTMLDivElement>): void {
  if (isTypingKey(e)) {
    // Not prevented: the key goes on to the box, which has focus by the time the character is typed.
    const box = messageBox();
    if (box) {
      box.focus({ preventScroll: true });
      const end = box.value.length;
      box.setSelectionRange(end, end);
    }
    return;
  }
  if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || !TREE_NAV_KEYS.has(e.key)) return;
  const target = e.target instanceof Element ? e.target : null;
  // The row's link, or (focus on its caret or a hover action) the link of the row it sits in.
  const current = target?.closest<HTMLElement>('[data-tree-item]') ?? target?.closest('[data-tree-row]')?.querySelector<HTMLElement>('[data-tree-item]');
  if (!current) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-tree-item]'));
  const toggleOf = (el: HTMLElement): HTMLElement | null => el.closest('[data-tree-row]')?.querySelector<HTMLElement>('[data-tree-toggle]') ?? null;
  const rows = items.map((el) => {
    const expanded = toggleOf(el)?.getAttribute('aria-expanded');
    return { level: Number(el.dataset.treeLevel ?? 0), expanded: expanded == null ? undefined : expanded === 'true' };
  });
  e.preventDefault();
  const action = treeNavAction(rows, items.indexOf(current), e.key);
  if (action?.kind === 'focus') items[action.index]!.focus();
  else if (action?.kind === 'toggle') {
    toggleOf(current)?.click();
    current.focus();
  }
}

/** The open page's message box (`data-message-box`): the focused pane's when there are several. */
function messageBox(): HTMLTextAreaElement | null {
  const boxes = Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea[data-message-box]')).filter((b) => !b.disabled);
  return boxes.find((b) => b.closest('[data-pane]')?.hasAttribute('data-focused')) ?? (boxes.length === 1 ? boxes[0]! : null);
}

function MachineSection(props: {
  machine: MachineInfo;
  variant: Variant;
  collapsed: boolean;
  onToggle: (id: string) => void;
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  folded: Record<string, boolean>;
  onFold: (id: string) => void;
  nest: HelperFolds;
  active: boolean;
}): ReactNode {
  const { machine: m, variant, collapsed } = props;
  const store = useStore();
  const summary = useBizzi((s) => selectMachineSummary(s, m.id), machineSummaryEqual);
  const rows = useBizzi((s) => selectMachineWorkspaces(s, m.id), workspaceTreeEqual);
  const groups = useMemo(() => groupWorkspaces(rows), [rows]);
  const phone = variant === 'phone';
  const totals = machineTotalsLabel(summary);
  const unsupported = summary.unsupported.map((a) => AGENT_LABEL[a]).join(', ');
  const tags = machineTagsLabel(m);
  // A quiet sun while bizzi holds the machine awake (spec §8.1); the tooltip says why.
  const awake = summary.online && m.keepAwake?.active ? keepAwakeSummary(m.keepAwake) : undefined;
  return (
    <section className={cx('relative', !summary.online && 'opacity-60')}>
      {m.color ? (
        // Identity stripe (spec §11.1): the machine's color down the left edge of its whole group.
        <span aria-hidden="true" className="pointer-events-none absolute inset-y-1 left-0 z-10 w-[3px] rounded-full" style={{ backgroundColor: labelVar(m.color) }} />
      ) : null}
      <div
        data-tree-row
        onContextMenu={contextMenuHandler(() => machineMenu(store, m, { collapsed, onToggle: () => props.onToggle(m.id) }), m.name)}
        className={cx(
          'group relative flex items-center rounded-md pr-1.5',
          phone ? 'min-h-11' : 'h-8 pointer-coarse:h-11',
          props.active ? (phone ? 'bg-panel-2' : ROW_SELECTED) : phone ? 'active:bg-panel-2' : ROW_HOVER,
        )}
      >
        <button
          type="button"
          data-tree-toggle
          onClick={() => props.onToggle(m.id)}
          className={cx('flex shrink-0 items-center justify-center rounded-md text-muted hover:text-fg', phone ? 'h-11 w-9' : 'h-8 w-6 pointer-coarse:h-11 pointer-coarse:w-8')}
          aria-expanded={!collapsed}
          aria-label={collapsed ? `Expand ${m.name}` : `Collapse ${m.name}`}
        >
          <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={14} />
        </button>
        <a
          href={routeHref({ name: 'machine', machineId: m.id })}
          onClick={() => store.selectMachine(m.id)}
          data-tree-item
          data-tree-level={1}
          className={cx('flex min-w-0 flex-1 items-center gap-1.5 self-stretch rounded-md', phone ? 'text-sm' : 'text-xs')}
          title={`Open ${m.name} (${machineKind(m) ? `${machineKind(m)!.label} · ` : ''}${m.hostname}${summary.online ? '' : ', offline'}${m.tags.length ? `; tags: ${m.tags.join(', ')}` : ''}${m.color ? `; ${LABEL_COLOR_NAME[m.color].toLowerCase()}` : ''})`}
          aria-current={props.active ? 'page' : undefined}
        >
          <PresenceDot online={summary.online} className="h-1.5 w-1.5" />
          <span className="min-w-0 truncate font-semibold">{m.name}</span>
          {summary.online ? null : <span className="shrink-0 font-normal text-muted">(offline)</span>}
          {awake ? (
            <span className="shrink-0 text-muted" title={awake} aria-label={awake}>
              <Icon name="sun" size={11} />
            </span>
          ) : null}
          <span className="min-w-1 flex-1" />
          {summary.unsupported.length > 0 ? (
            <span className="shrink-0 text-warn" title={`Not supported here: ${unsupported}. Open the machine for remedies.`}>
              <Icon name="alert" size={13} />
            </span>
          ) : null}
          {totals ? <span className={cx('shrink-0 text-[11px] tabular-nums', summary.waiting > 0 ? 'text-warn' : 'text-muted')}>{totals}</span> : null}
        </a>
        {phone ? null : (
          // Hover actions overlay the totals, so they never change the row's width. Touch screens (a tablet's
          // sidebar) have no hover: there they show on the selected row, with a ⋯ for the row's menu.
          <span className={cx('absolute top-1/2 right-1 hidden -translate-y-1/2 items-center gap-0.5 rounded-md pl-1 group-focus-within:flex group-hover:flex', props.active ? 'bg-row-selected pointer-coarse:flex' : 'bg-row-hover')}>
            <button
              type="button"
              className="flex h-6 w-6 items-center justify-center rounded text-muted pointer-coarse:h-9 pointer-coarse:w-9 hover:bg-sidebar hover:text-fg disabled:opacity-40"
              title={`Add a workspace on ${m.name} (${hotkeyLabel(HOTKEYS.find((h) => h.id === 'newWorkspace')!, isMac())})`}
              aria-label={`Add a workspace on ${m.name}`}
              disabled={!summary.online}
              onClick={() => {
                store.selectMachine(m.id);
                openAddWorkspace(m.id);
              }}
            >
              <Icon name="plus" size={14} />
            </button>
            <a
              href={routeHref({ name: 'machine', machineId: m.id })}
              onClick={() => store.selectMachine(m.id)}
              className="flex h-6 w-6 items-center justify-center rounded text-muted pointer-coarse:h-9 pointer-coarse:w-9 hover:bg-sidebar hover:text-fg"
              title={`${m.name}: agents and machine settings`}
              aria-label={`${m.name} settings`}
            >
              <Icon name="settings" size={14} />
            </a>
            <button
              type="button"
              className="hidden h-9 w-9 items-center justify-center rounded text-muted pointer-coarse:flex"
              aria-label={`More for ${m.name}`}
              onClick={menuButtonHandler(() => machineMenu(store, m, { collapsed, onToggle: () => props.onToggle(m.id) }), m.name)}
            >
              <Icon name="more" size={14} />
            </button>
          </span>
        )}
      </div>
      {tags && !phone ? (
        <div data-fit-ignore className="-mt-1 truncate pl-7 text-[11px] text-muted" title={`Tags: ${m.tags.join(', ')}`}>
          {tags}
        </div>
      ) : null}
      {!collapsed && summary.staleSessions > 0 && !phone ? (
        <div data-fit-ignore className="truncate pl-7 text-[11px] text-muted">
          {pendingUpdatesLabel(summary.staleSessions)}
        </div>
      ) : null}
      {!collapsed ? (
        // Guide line down from the machine's chevron.
        <div className={cx('flex flex-col border-l border-sidebar-border', phone ? 'ml-[18px] pl-0.5' : 'ml-3 pl-0.5')}>
          {groups.map((g) => (
            <WorkspaceNode
              key={g.workspace.id}
              group={g}
              level={2}
              variant={variant}
              online={summary.online}
              activeWorkspaceId={props.activeWorkspaceId}
              activeSessionId={props.activeSessionId}
              folded={props.folded}
              onFold={props.onFold}
              nest={props.nest}
            />
          ))}
          {rows.length === 0 ? <div data-fit-ignore className="py-1 pl-4 text-[11px] text-muted">No workspaces</div> : null}
        </div>
      ) : null}
    </section>
  );
}

function WorkspaceNode(props: {
  group: WorkspaceGroup;
  /** Nesting level for keyboard navigation (machines are 1). */
  level: number;
  variant: Variant;
  online: boolean;
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  folded: Record<string, boolean>;
  onFold: (id: string) => void;
  nest: HelperFolds;
}): ReactNode {
  const { group, variant, online, folded, onFold, nest } = props;
  const w = group.workspace;
  const store = useStore();
  const row = useBizzi((s) => selectWorkspaceRow(s, w.id), workspaceRowEqual);
  // Sessions started here, each followed by its helpers wherever they run (a helper in a worktree sits under
  // its parent, not under the worktree).
  const lines = useBizzi((s) => selectWorkspaceBreakdown(s, w.id), breakdownEqual);
  // Worktrees get a node only for sessions started there; ones only helpers use are shown on the helpers' rows,
  // and unused ones (leftovers) stay off the tree (the workspace's page lists every worktree).
  const uses = useBizzi((s) => group.worktrees.map((t) => selectWorktreeUse(s, t.id)), shallowEqual);
  const shownWorktrees = group.worktrees.filter((t, i) => uses[i] === 'sessions' || t.id === props.activeWorkspaceId);
  const git = useBizzi((s) => s.gitStatus[w.id] ?? null);
  const iconsFit = useMediaQuery('(min-width: 1024px)');
  const phone = variant === 'phone';
  const [hover, setHover] = useState<DOMRect | null>(null);
  const [sheet, setSheet] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const hasChildren = lines.length > 0 || shownWorktrees.length > 0;
  const open = hasChildren && !folded[w.id];
  const longPress = useLongPress(() => {
    if (!open) setSheet(true);
  });

  // Repo state for the row (branch, dirty); refreshed while mounted.
  useEffect(() => {
    if (!online || w.kind === 'dir') return;
    const load = (): void => void store.loadGitStatus(w.id).catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [store, online, w.id, w.kind]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const branch = git?.branch ?? w.branch;
  // Folded rows summarize their sessions: marks, the urgent line and the hover breakdown.
  const onEnter = (): void => {
    if (phone || open || row.marks.length === 0) return;
    timer.current = setTimeout(() => setHover(ref.current?.getBoundingClientRect() ?? null), 450);
  };
  const onLeave = (): void => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHover(null);
  };
  const here = props.activeWorkspaceId === w.id;
  // The open session gets the highlight when its row is showing; otherwise its workspace does.
  const highlighted = here && !(open && lines.some((l) => l.sessionId === props.activeSessionId));
  const newSession = HOTKEYS.find((h) => h.id === 'newSession')!;

  return (
    <div>
      <div
        ref={ref}
        data-tree-row
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        onContextMenu={contextMenuHandler(() => {
          onLeave();
          return workspaceMenu(store, w, online);
        }, w.name)}
        className={cx(
          'group relative flex items-center rounded-md pr-2',
          phone ? 'min-h-11 text-sm' : 'h-7 text-[13px] pointer-coarse:h-10',
          highlighted ? (phone ? 'bg-panel-2' : ROW_SELECTED) : phone ? 'active:bg-panel-2' : ROW_HOVER,
          here ? 'font-medium text-fg' : 'text-fg/90',
        )}
      >
        {hasChildren ? (
          <button
            type="button"
            data-tree-toggle
            onClick={() => onFold(w.id)}
            className={cx('flex shrink-0 items-center justify-center self-stretch rounded text-muted hover:text-fg', phone ? 'w-7' : 'w-[18px]')}
            aria-expanded={open}
            aria-label={open ? `Collapse ${w.name}` : `Expand ${w.name}`}
          >
            <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
          </button>
        ) : (
          <span className={cx('shrink-0', phone ? 'w-7' : 'w-[18px]')} />
        )}
        <a
          href={routeHref({ name: 'workspace', workspaceId: w.id })}
          className="flex min-w-0 flex-1 items-center gap-2 self-stretch"
          data-tree-item
          data-tree-level={props.level}
          title={w.path}
          aria-current={highlighted ? 'page' : undefined}
          {...(phone ? longPress : {})}
        >
          <WorkspaceTile workspace={w} />
          <span className="min-w-[4.5rem] truncate">{w.kind === 'worktree' && w.branch ? w.branch : w.name}</span>
          {branch && w.kind !== 'worktree' ? (
            <span className="min-w-0 shrink-[4] truncate font-mono text-[11px] font-normal text-muted">
              {branch}
              {git?.dirty ? '*' : ''}
            </span>
          ) : w.kind === 'worktree' && git?.dirty ? (
            <span className="font-mono text-[11px] text-muted">*</span>
          ) : null}
          <span className="flex-1" />
          {open ? null : <Marks row={row} variant={variant} dots={!phone && !iconsFit} />}
        </a>
        {phone ? null : (
          // Overlays the marks on hover, so it never changes the row's width. Touch screens: on the selected row, with a ⋯ for its menu.
          <span className={cx('absolute top-1/2 right-1 hidden -translate-y-1/2 items-center rounded-md pl-1 group-focus-within:flex group-hover:flex', highlighted ? 'bg-row-selected pointer-coarse:flex' : 'bg-row-hover')}>
            <button
              type="button"
              className="flex h-6 w-6 items-center justify-center rounded text-muted pointer-coarse:h-9 pointer-coarse:w-9 hover:bg-sidebar hover:text-fg disabled:opacity-40"
              title={`New session in ${w.name}, default profile (${hotkeyLabel(newSession, isMac())})`}
              aria-label={`New session in ${w.name}`}
              disabled={!online}
              onClick={() => void startDefaultSession(store, w.id)}
            >
              <Icon name="plus" size={14} />
            </button>
            <button
              type="button"
              className="hidden h-9 w-9 items-center justify-center rounded text-muted pointer-coarse:flex"
              aria-label={`More for ${w.name}`}
              onClick={menuButtonHandler(() => workspaceMenu(store, w, online), w.name)}
            >
              <Icon name="more" size={14} />
            </button>
          </span>
        )}
      </div>
      {!open && row.urgent ? (
        <a
          data-fit-ignore
          data-tree-item
          data-tree-level={props.level + 1}
          href={routeHref({ name: 'session', sessionId: row.urgent.sessionId, tab: 'chat' })}
          className={cx('flex items-center gap-1.5 truncate rounded-md pr-2 pl-10 text-xs text-muted hover:text-fg', phone ? 'min-h-11 hover:bg-panel-2' : `h-6 pointer-coarse:h-9 ${ROW_HOVER}`)}
          title={`${AGENT_LABEL[row.urgent.agent]}: ${row.urgent.text}`}
        >
          <StateSymbol state={row.urgent.state} size={12} />
          {row.urgent.needs?.length ? (
            <NeedLine needs={row.urgent.needs} />
          ) : (
            <span className="min-w-0 truncate">
              {AGENT_LABEL[row.urgent.agent]}: {row.urgent.text}
            </span>
          )}
        </a>
      ) : null}
      {open ? (
        // The guide line runs down from the chevron; sessions first, then the repo's worktrees.
        <div className={cx('flex flex-col border-l border-sidebar-border', phone ? 'ml-3.5 pl-1' : 'ml-[9px] pl-0.5')}>
          {lines.length > 0 ? (
            <div data-fit-ignore className="flex flex-col">
              {layoutSessionTree(lines, nest.folded, props.activeSessionId).map((item) =>
                item.kind === 'session' ? (
                  <SessionLeaf
                    key={item.line.sessionId}
                    line={item.line}
                    level={props.level + 1 + item.line.depth}
                    indent={item.indent}
                    expandable={item.expandable}
                    folded={item.folded}
                    onFold={nest.onFold}
                    phone={phone}
                    online={online}
                    active={props.activeSessionId === item.line.sessionId}
                  />
                ) : (
                  <a
                    key={`ended:${item.parentId}`}
                    data-tree-item
                    data-tree-level={props.level + 1 + item.depth}
                    href={routeHref({ name: 'session', sessionId: item.parentId, tab: 'chat' })}
                    className={cx('flex items-center rounded-md pr-2 text-[11px] text-muted hover:text-fg', phone ? 'min-h-9 active:bg-panel-2' : `h-5 pointer-coarse:h-8 ${ROW_HOVER}`)}
                    style={{ paddingLeft: nestPadding(item.indent) + CARET_SLOT + (phone ? 24 : 20) }}
                    title="Helpers of this session that have ended: open it to see them"
                  >
                    {item.n} helper{item.n === 1 ? '' : 's'} ended
                  </a>
                ),
              )}
            </div>
          ) : null}
          {shownWorktrees.length > 0 ? (
            // A heading of its own, so worktrees don't read as children of the session row above them.
            <div data-fit-ignore className={cx('mt-2 flex items-center gap-1 pl-1.5 text-[10px] font-semibold tracking-wider text-muted uppercase', phone ? 'h-7' : 'h-5')}>
              <Icon name="branch" size={10} />
              Worktrees
            </div>
          ) : null}
          {shownWorktrees.map((t) => (
            <WorkspaceNode
              key={t.id}
              group={{ workspace: t, worktrees: [] }}
              level={props.level + 1}
              variant={variant}
              online={online}
              activeWorkspaceId={props.activeWorkspaceId}
              activeSessionId={props.activeSessionId}
              folded={folded}
              onFold={onFold}
              nest={nest}
            />
          ))}
        </div>
      ) : null}
      {hover ? <BreakdownPopover workspaceId={w.id} rect={hover} /> : null}
      {sheet ? (
        <Modal title={w.name} onClose={() => setSheet(false)}>
          <Breakdown workspaceId={w.id} phone />
        </Modal>
      ) : null}
    </div>
  );
}

/** Width of the caret column in front of every session row (empty unless the row has helpers). */
const CARET_SLOT = 14;

/** Left padding of a session row at `indent` (helpers one step in per level, capped). */
function nestPadding(indent: number): number {
  return 2 + Math.min(indent, MAX_NEST_INDENT) * 12;
}

interface HelperFolds {
  folded: Readonly<Record<string, boolean>>;
  onFold: (sessionId: string) => void;
}

/**
 * One live session: a caret when it has live helpers (they fold away under it, and their count shows), its
 * state, name, branch chip (a helper working in another worktree) and context bar; what it needs from you, why
 * it failed, what runs in the background or its answer on a second line, which starts under the state symbol.
 * Waiting and set-aside rows have Set aside / Bring back and Clear (spec §11.4). Shared with the "By state" list (StateList.tsx), which puts
 * where the session lives in `lead`, before its name.
 */
export function SessionLeaf(props: { line: SessionBreakdownLine; /** Nesting level for the tree's keyboard navigation; unset outside the tree. */ level?: number; indent: number; expandable: boolean; folded: boolean; onFold: (id: string) => void; phone: boolean; online: boolean; active: boolean; lead?: ReactNode; below?: ReactNode }): ReactNode {
  const { line: l, phone } = props;
  const store = useStore();
  const elsewhere = l.elsewhere;
  const dirty = useBizzi((s) => (elsewhere ? (s.gitStatus[elsewhere.workspaceId]?.dirty ?? false) : false));
  // The helper's worktree has no node of its own to load its git status (for the dirty marker).
  useEffect(() => {
    if (!props.online || !elsewhere) return;
    const load = (): void => void store.loadGitStatus(elsewhere.workspaceId).catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [store, props.online, elsewhere?.workspaceId]);
  const ctx = contextView(l.contextUsage);
  // A set-aside row stays quiet: what it was set aside with is in its tooltip.
  const second = l.reason && (l.state === 'failed' || l.state === 'background' || l.state === 'done') ? l.reason : null;
  const helpers = l.helpers ?? 0;
  const helpersLabel = `${helpers} live helper${helpers === 1 ? '' : 's'}${l.endedHelpers ? `, ${l.endedHelpers} ended` : ''}`;
  const title = `${AGENT_LABEL[l.agent]} · ${l.title} · ${MARK_LABEL[l.state]}${elsewhere ? ` · worktree ${elsewhere.label}` : ''}${ctx.known ? ` · context ${ctx.label}` : ''}${helpers ? ` · ${helpersLabel}` : ''}${l.reason ? `\n${l.reason}` : ''}`;
  return (
    <div
      data-tree-row
      onContextMenu={contextMenuHandler(() => {
        const s = store.getState().sessions[l.sessionId];
        return s ? sessionMenu(store, s, props.online) : [];
      }, l.title)}
      className={cx(
        'group relative flex items-start rounded-md',
        props.active ? (phone ? 'bg-panel-2 font-medium text-fg' : `${ROW_SELECTED} font-medium`) : phone ? 'text-fg/85 active:bg-panel-2' : `text-fg/85 ${ROW_HOVER}`,
      )}
      style={{ paddingLeft: nestPadding(props.indent) }}
    >
      {props.expandable ? (
        <button
          type="button"
          data-tree-toggle
          onClick={() => props.onFold(l.sessionId)}
          className={cx('flex shrink-0 items-center justify-center rounded text-muted hover:text-fg', phone ? 'h-11' : 'h-7 pointer-coarse:h-10')}
          style={{ width: CARET_SLOT }}
          aria-expanded={!props.folded}
          aria-label={`${props.folded ? 'Show' : 'Hide'} the helpers of ${l.title} (${helpersLabel})`}
          title={`${props.folded ? 'Show' : 'Hide'} ${helpersLabel}`}
        >
          <Icon name={props.folded ? 'chevronRight' : 'chevronDown'} size={11} />
        </button>
      ) : (
        <span className="shrink-0" style={{ width: CARET_SLOT }} />
      )}
      <a href={routeHref({ name: 'session', sessionId: l.sessionId, tab: 'chat' })} className="block min-w-0 flex-1 pr-2" title={title} aria-current={props.active ? 'page' : undefined} data-tree-item={props.level === undefined ? undefined : ''} data-tree-level={props.level}>
        <span className={cx('flex items-center gap-1.5', phone ? 'min-h-11 text-sm' : 'h-7 text-[13px] pointer-coarse:h-10')}>
          <AgentMark agent={l.agent} state={l.state} size={phone ? 18 : 14} title={`${AGENT_LABEL[l.agent]} · ${MARK_LABEL[l.state]}`} />
          {l.mode === 'terminal' ? <Icon name="terminal" size={12} className="shrink-0 text-muted" /> : null}
          {l.hive ? (
            <span className="shrink-0 text-accent-text" title="This workspace's hive: send it your requests">
              <Icon name="hive" size={12} />
            </span>
          ) : null}
          {props.lead}
          <span className={cx('flex-1 truncate', elsewhere ? 'min-w-[7rem]' : 'min-w-0')}>{l.title}</span>
          {elsewhere ? (
            // Gives way to the title first: the branch truncates down to its icon.
            <span className="flex max-w-[30%] min-w-0 shrink-[8] items-center gap-0.5 font-mono text-[10px] font-normal text-muted" title={`Works in the worktree ${elsewhere.label}${dirty ? ' (uncommitted changes)' : ''}`}>
              <Icon name="branch" size={10} className="shrink-0" />
              <span className="truncate">{elsewhere.label}</span>
              {dirty ? <span className="shrink-0">*</span> : null}
            </span>
          ) : null}
          {helpers > 0 ? (
            <span className="shrink-0 rounded-full bg-sidebar-border px-1 text-[10px] leading-4 font-normal text-muted tabular-nums" title={helpersLabel}>
              {helpers}
            </span>
          ) : null}
          <ActivityAge updatedAt={l.updatedAt} working={l.state === 'working'} />
          {ctx.known ? <ContextBar view={ctx} /> : null}
        </span>
        {second || l.needs?.length || props.below ? (
          <span className="-mt-1 flex min-w-0 items-center gap-1.5 overflow-hidden pb-1 text-[11px]" style={{ paddingLeft: stateSymbolOffset(phone ? 18 : 14) }}>
            {props.below}
            {l.needs ? <NeedLine needs={l.needs} /> : null}
            {second ? <span className={cx('min-w-0 truncate', l.state === 'failed' ? MARK_TEXT.failed : l.state === 'done' ? 'font-normal text-fg' : 'text-muted')}>{second}</span> : null}
          </span>
        ) : null}
      </a>
      <NeedActions sessionId={l.sessionId} title={l.title} state={l.state} clearable={l.clearable === true} online={props.online} className={cx(phone ? 'top-2.5' : 'top-0.5', props.active ? (phone ? 'bg-panel-2' : 'bg-row-selected') : phone ? 'bg-panel' : 'bg-row-hover')} />
      <NeedMenuButton sessionId={l.sessionId} title={l.title} state={l.state} online={props.online} />
    </div>
  );
}

/**
 * How long since the session last did something ("now", "4m", "2h", "3d"), muted; "now" while a turn runs.
 * Ticks on the shared clock, so a row re-renders only when its label changes.
 */
function ActivityAge(props: { updatedAt: string; working: boolean }): ReactNode {
  const age = useAge(props.working ? undefined : props.updatedAt, formatAgeShort);
  const label = props.working ? 'now' : age;
  if (!label) return null;
  return (
    <span className="w-6 shrink-0 text-right text-[10px] font-normal text-muted tabular-nums" title={props.working ? 'Working now' : `Last activity ${formatRelative(props.updatedAt)}`}>
      {label}
    </span>
  );
}

type ContextTone = Extract<ContextView, { known: true }>['tone'];

// Context meters are a quiet grey until they matter, then vivid amber or red (with a bolder number), so a
// colored bar always means "look at this".
const CONTEXT_FILL: Record<ContextTone, string> = { neutral: 'bg-muted/60', warn: 'bg-[#ffb000]', err: 'bg-[#ff2d3d]' };
const CONTEXT_TEXT: Record<ContextTone, string> = { neutral: 'font-normal text-muted', warn: 'font-semibold text-warn', err: 'font-semibold text-err' };

/**
 * How full the session's context window is, read exactly like the session header's bar (`contextView`):
 * the fill is the share of the usable window, the number the share of the whole window.
 */
function ContextBar(props: { view: Extract<ContextView, { known: true }> }): ReactNode {
  const v = props.view;
  const pct = Math.round(v.pct * 100);
  return (
    <span className="flex shrink-0 items-center gap-1" role="meter" aria-label={`Context ${v.label}`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <span className="relative h-1 w-8 overflow-hidden rounded-full bg-sidebar-border">
        <span className={cx('absolute inset-y-0 left-0 rounded-full', CONTEXT_FILL[v.tone])} style={{ width: `${Math.max(Math.round(v.fill * 100), 4)}%` }} />
      </span>
      <span className={cx('w-7 text-right text-[10px] tabular-nums', CONTEXT_TEXT[v.tone])}>{pct}%</span>
    </span>
  );
}

/** Right-aligned marks: four then `+n`; plain dots when narrow; counts on the phone beyond three. */
function Marks(props: { row: WorkspaceRowModel; variant: Variant; dots: boolean }): ReactNode {
  const { row } = props;
  if (row.marks.length === 0) return null;
  if (props.variant === 'phone') {
    const counts = collapsedCounts(row, 3);
    if (counts) {
      return (
        <span className="flex shrink-0 items-center gap-1.5">
          {counts.map((c) => (
            <MarkCount key={c.state} state={c.state} n={c.n} />
          ))}
        </span>
      );
    }
  }
  const { shown, more } = visibleMarks(row.marks, props.variant === 'phone' ? 3 : 4);
  return (
    <span className={cx('flex shrink-0 items-center', props.dots ? 'gap-1' : 'gap-2.5')}>
      {shown.map((m) => (props.dots ? <MarkDot key={m.sessionId} state={m.state} /> : <AgentMark key={m.sessionId} agent={m.agent} state={m.state} helpers={m.helpers} size={props.variant === 'phone' ? 20 : 16} compact />))}
      {more > 0 ? <span className="text-[11px] text-muted tabular-nums">+{more}</span> : null}
    </span>
  );
}

function BreakdownPopover(props: { workspaceId: string; rect: DOMRect }): ReactNode {
  const { rect } = props;
  const left = Math.min(rect.right + 8, window.innerWidth - 340);
  const top = Math.min(rect.top, window.innerHeight - 220);
  return createPortal(
    <div className="pointer-events-none fixed z-40 w-80 rounded-lg border border-border bg-panel p-2 shadow-lg" style={{ left, top }} role="tooltip">
      <Breakdown workspaceId={props.workspaceId} />
    </div>,
    document.body,
  );
}

/** One line per live session: agent, title, state, reason, age, context %. */
function Breakdown(props: { workspaceId: string; phone?: boolean }): ReactNode {
  const lines = useBizzi((s) => selectWorkspaceBreakdown(s, props.workspaceId), breakdownEqual);
  if (lines.length === 0) return <div className="text-xs text-muted">No live sessions</div>;
  return (
    <ul className="flex flex-col gap-1.5">
      {lines.map((l) => (
        <li key={l.sessionId} style={{ paddingLeft: Math.min(l.depth, MAX_NEST_INDENT) * 14 }}>
          {props.phone ? (
            <a href={routeHref({ name: 'session', sessionId: l.sessionId, tab: 'chat' })} className="flex min-h-11 items-center gap-2" onClick={() => navigate({ name: 'session', sessionId: l.sessionId, tab: 'chat' })}>
              <BreakdownLine line={l} />
            </a>
          ) : (
            <div className="flex items-center gap-2">
              <BreakdownLine line={l} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function BreakdownLine(props: { line: SessionBreakdownLine }): ReactNode {
  const l = props.line;
  return (
    <>
      <AgentMark agent={l.agent} state={l.state} size={16} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs text-fg">
          <span className="text-muted">{AGENT_LABEL[l.agent]} · </span>
          {l.title}
        </span>
        <span className="block truncate text-[11px] text-muted">
          <span className={MARK_TEXT[l.state]}>{MARK_LABEL[l.state]}</span>
          {l.reason ? ` · ${l.reason}` : ''} · {formatRelative(l.updatedAt)}
          {l.context !== undefined ? ` · context ${Math.round(l.context * 100)}%` : ''}
        </span>
      </span>
    </>
  );
}
