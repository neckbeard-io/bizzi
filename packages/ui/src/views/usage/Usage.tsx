import { Fragment, useState } from 'react';
import type { ReactNode } from 'react';
import { accountConstraint, accountTone, formatAge, formatResetIn, meterStacks, primaryWindow, selectAccounts, selectAccountsInOrder, selectWidgets, windowShortLabel, windowTone } from '@bizzi/client';
import type { AccountUsage } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useAction, useIsWide, useMediaQuery, useNow } from '../../app/hooks.ts';
import { useMachine, useShowMachine } from '../../app/machine.ts';
import { useUsageBarScope, useUsageMachineId, usageScopeStore } from '../../app/usageScope.ts';
import { useToast } from '../../app/contextMenu.ts';
import { BarToast } from '../../components/ContextMenu.tsx';
import { Icon } from '../../components/icons.tsx';
import { LabelDot } from '../../components/labels.tsx';
import { Meter } from '../../components/marks.tsx';
import { Badge, IconButton, Modal, Segmented, cx } from '../../components/ui.tsx';
import { WidgetChip, widgetsEqual } from '../../components/Widget.tsx';
import { formatCost } from '../../lib/format.ts';
import type { Route } from '../../lib/router.ts';
import { AGENT_GLYPH, AGENT_TILE, BAR_MARK, BAR_TEXT, BILLING_HINT, BILLING_LABEL } from '../../lib/states.ts';

function accountsEqual(a: AccountUsage[], b: AccountUsage[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** "max", "pro", "api key": the plan word from a label like "claude · max · mc@…". */
function planWord(a: AccountUsage): string {
  const parts = a.label.split('·').map((p) => p.trim());
  return parts[1] ?? BILLING_LABEL[a.billing];
}

/**
 * Desktop bottom bar (usage.md §3.4): one compact meter per login in a fixed order, plus `bar` widgets.
 * By default only the machine of the page in focus: the logins used there and the widgets it runs, so a
 * work machine's gateway spend and a personal machine's plans each show where they apply (`usageScope.ts`).
 * Narrow windows show the most constrained login and `+n`. Click opens the usage panel, which lists all.
 */
export function UsageBar(props: { route: Route }): ReactNode {
  const machineId = useUsageMachineId(props.route);
  const accounts = useBizzi((s) => selectAccountsInOrder(s, machineId), accountsEqual);
  const top = useBizzi((s) => selectAccounts(s, machineId)[0] ?? null);
  const widgets = useBizzi((s) => selectWidgets(s, 'bar', machineId), widgetsEqual);
  const anyUsage = useBizzi((s) => Object.keys(s.accounts).length + Object.keys(s.widgets).length > 0);
  const machine = useMachine(machineId);
  const named = useShowMachine(machine) && machine !== null;
  const toast = useToast();
  const roomy = useMediaQuery('(min-width: 1280px)');
  const now = useNow(30_000, accounts.length + widgets.length > 0);
  const [open, setOpen] = useState(false);
  // Keep the bar while another machine has usage, so it doesn't come and go as focus moves between machines.
  if (!anyUsage && !toast) return null;
  const shown = roomy ? accounts : top ? [top] : [];
  const more = accounts.length - shown.length + (roomy ? 0 : widgets.length);
  return (
    <div className="flex h-11 w-full shrink-0 items-center border-t border-border bg-panel">
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex h-full min-w-0 flex-1 items-center gap-4 overflow-hidden px-3 text-left hover:bg-panel-2"
        title={machineId ? `Usage on ${machine?.name ?? 'this machine'}; click for every machine's` : 'Usage per login and widgets'}
      >
        {named ? (
          <span className="-ml-3 flex h-full max-w-72 shrink-0 items-center gap-2 border-r border-border bg-fg/10 px-3 text-sm font-semibold text-fg">
            <Icon name="machine" size={16} className="shrink-0 text-muted" />
            <LabelDot color={machine.color} className="h-2.5 w-2.5" />
            <span className="truncate">{machine.name}</span>
          </span>
        ) : null}
        {anyUsage && accounts.length === 0 && widgets.length === 0 ? <span className="text-sm text-muted">No usage reported here</span> : null}
        {[
          ...shown.map((a) => ({ key: `login:${a.agent}:${a.accountId}`, node: <AccountMeter account={a} now={now} /> })),
          ...(roomy ? widgets.map((w) => ({ key: `widget:${w.machineId}:${w.id}`, node: <WidgetChip widget={w} now={now} bar /> })) : []),
        ].map((item, i) => (
          <Fragment key={item.key}>
            {i > 0 ? <span aria-hidden className="h-7 w-px shrink-0 bg-fg/25" /> : null}
            {item.node}
          </Fragment>
        ))}
        {more > 0 ? <span className="text-sm text-muted">+{more}</span> : null}
        <span className="flex-1" />
        <Icon name="gauge" size={16} className="shrink-0 text-muted" />
      </button>
      <BarToast />
      {open ? <UsagePanel onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/**
 * The machine page's usage card: the same meters as the bottom bar for every login used on this machine, then
 * its `machine` widgets. Wraps instead of cutting off, so it works on a phone too. Renders nothing when empty.
 */
export function MachineUsage(props: { machineId: string }): ReactNode {
  const accounts = useBizzi((s) => selectAccountsInOrder(s, props.machineId), accountsEqual);
  const widgets = useBizzi((s) => selectWidgets(s, 'machine', props.machineId), widgetsEqual);
  const now = useNow(30_000, accounts.length + widgets.length > 0);
  if (accounts.length === 0 && widgets.length === 0) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-8 gap-y-3 rounded-lg border border-border bg-panel px-4 py-2.5">
      {accounts.map((a) => (
        <AccountMeter key={`${a.agent}:${a.accountId}`} account={a} now={now} wrap />
      ))}
      {widgets.map((w) => (
        <WidgetChip key={w.id} widget={w} now={now} bar />
      ))}
    </div>
  );
}

/**
 * `[C] max ┌5h ▓░░░ 12% ↻2h19` — one stack per quota pool, shortest window on top and longest below,
 *              └7d ▓▓░░ 34% ↻6d21h   always in that order, or `[L] api key $12.40`.
 */
function AccountMeter(props: { account: AccountUsage; now: number; wrap?: boolean }): ReactNode {
  const a = props.account;
  const tone = accountTone(a);
  const stacks = meterStacks(a);
  const age = formatAge(a.observedAt, props.now);
  return (
    <span className={cx('inline-flex items-center gap-2 text-sm whitespace-nowrap', props.wrap ? 'max-w-full flex-wrap' : 'shrink-0')} title={`${a.label}${age ? ` · ${age}` : ''}`}>
      <span className={cx('flex h-6 min-w-6 items-center justify-center rounded px-1 font-mono text-xs font-bold ring-1', AGENT_TILE[a.agent])}>{AGENT_GLYPH[a.agent]}</span>
      <span className="font-medium text-fg">{planWord(a)}</span>
      {stacks.length > 0 ? (
        stacks.map((st, i) => (
          <span key={st.group ?? ''} className={cx('inline-flex items-center gap-2', i > 0 && 'ml-2')}>
            {st.group ? <span className="font-medium text-fg">{st.group}</span> : null}
            <span className="grid grid-cols-[auto_4rem_auto_auto] items-center gap-x-2 gap-y-0.5 text-xs leading-4">
              {st.rows.map((w) => (
                <Fragment key={w.id}>
                  <span className="text-muted">{windowShortLabel(w)}</span>
                  <Meter value={w.usedPercent / 100} tone={windowTone(w)} vivid className="h-2 w-full" />
                  <span className={cx('text-right font-semibold tabular-nums', BAR_TEXT[windowTone(w)])}>
                    {BAR_MARK[windowTone(w)]}
                    {Math.round(w.usedPercent)}%
                  </span>
                  <span className="text-muted tabular-nums">{w.resetsAt ? `↻${formatResetIn(w.resetsAt, props.now)}` : ''}</span>
                </Fragment>
              ))}
            </span>
          </span>
        ))
      ) : a.spend ? (
        <span className={cx('font-semibold tabular-nums', BAR_TEXT[tone])}>
          {formatCost(a.spend.usd)}
          {a.spend.capUsd ? ` / ${formatCost(a.spend.capUsd)}` : ''}
        </span>
      ) : (
        <span className="text-muted">no data</span>
      )}
      {a.status === 'limited' ? <span className="font-semibold text-err">✕ limited</span> : null}
    </span>
  );
}

/** Phone: the most constrained login as a chip in the Machines and Now headers; opens the panel as a sheet. */
export function UsageChip(): ReactNode {
  const top = useBizzi((s) => selectAccounts(s)[0] ?? null);
  const hasWidgets = useBizzi((s) => Object.keys(s.widgets).length > 0);
  const [open, setOpen] = useState(false);
  if (!top && !hasWidgets) return null;
  const main = top ? primaryWindow(top) : null;
  const tone = top ? accountTone(top) : 'neutral';
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border px-2.5 text-xs" aria-label="Usage">
        <Icon name="gauge" size={14} className="text-muted" />
        {top ? (
          <>
            <span className="font-mono text-[10px] font-semibold text-muted">{AGENT_GLYPH[top.agent]}</span>
            <span className={cx('font-semibold tabular-nums', BAR_TEXT[tone])}>{BAR_MARK[tone]}{main ? `${Math.round(main.usedPercent)}%` : top.spend ? formatCost(top.spend.usd) : '–'}</span>
          </>
        ) : (
          <span className="text-muted">usage</span>
        )}
      </button>
      {open ? <UsagePanel onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** Every login with each window, reset times and machines; then every widget with a refresh button. */
export function UsagePanel(props: { onClose: () => void }): ReactNode {
  const accounts = useBizzi(selectAccountsInOrder, accountsEqual);
  const widgets = useBizzi((s) => Object.values(s.widgets), widgetsEqual);
  const machines = useBizzi((s) => s.machines);
  const usageState = useBizzi((s) => s.usageState);
  const now = useNow(30_000);
  const scope = useUsageBarScope();
  const wide = useIsWide(); // the bar is desktop-only
  return (
    <Modal title="Usage" onClose={props.onClose} wide>
      {wide && Object.keys(machines).length > 1 ? (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted">Bottom bar shows</span>
          <Segmented
            size="sm"
            value={scope}
            onChange={(v) => usageScopeStore.set(v)}
            items={[
              { value: 'machine', label: 'the machine in focus' },
              { value: 'all', label: 'every machine' },
            ]}
          />
        </div>
      ) : null}
      {accounts.length === 0 ? <div className="py-4 text-sm text-muted">{usageState === 'unsupported' ? 'This server does not report per-login usage yet.' : 'No usage reported yet.'}</div> : null}
      <div className="flex flex-col gap-4">
        {accounts.map((a) => (
          <section key={`${a.agent}:${a.accountId}`} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cx('flex h-6 min-w-6 items-center justify-center rounded px-1 font-mono text-xs font-bold ring-1', AGENT_TILE[a.agent])}>{AGENT_GLYPH[a.agent]}</span>
              <span className="font-medium">{a.label}</span>
              <Badge tone="info" title={BILLING_HINT[a.billing]}>
                {BILLING_LABEL[a.billing]}
              </Badge>
              {a.status === 'limited' ? <Badge tone="err">✕ limited</Badge> : a.status === 'warning' || accountConstraint(a) >= 80 ? <Badge tone="warn">⚠ near limit</Badge> : null}
              <span className="ml-auto text-xs text-muted">{formatAge(a.observedAt, now)}</span>
            </div>
            {(a.windows ?? []).map((w) => (
              <div key={w.id} className="grid grid-cols-[7rem_1fr_3.5rem] items-center gap-2 text-sm sm:grid-cols-[8rem_1fr_3.5rem_9rem]">
                <span className="truncate text-muted">{w.label}</span>
                <Meter value={w.usedPercent / 100} tone={windowTone(w)} vivid className="h-2 w-full" />
                <span className={cx('text-right font-semibold tabular-nums', BAR_TEXT[windowTone(w)])}>
                  {BAR_MARK[windowTone(w)]}
                  {Math.round(w.usedPercent)}%
                </span>
                <span className="col-span-3 text-xs text-muted sm:col-span-1">
                  {w.resetsAt ? (
                    <>
                      ↻ resets in <span className="font-medium text-info">{formatResetIn(w.resetsAt, now) || 'now'}</span>
                    </>
                  ) : null}
                </span>
              </div>
            ))}
            {a.spend ? (
              <div className="text-sm">
                <span className="text-muted">Spend{a.spend.period ? ` (${a.spend.period})` : ''}: </span>
                <span className={cx('font-semibold tabular-nums', BAR_TEXT[accountTone(a)])}>{formatCost(a.spend.usd)}</span>
                {a.spend.capUsd ? <span className="text-muted"> of {formatCost(a.spend.capUsd)}</span> : null}
              </div>
            ) : null}
            <div className="text-xs text-muted">Machines: {a.machines.map((id) => machines[id]?.name ?? id).join(', ') || '–'}</div>
          </section>
        ))}
      </div>
      {widgets.length > 0 ? (
        <>
          <div className="mt-5 mb-2 text-xs font-semibold tracking-wide text-muted uppercase">Widgets</div>
          <ul className="flex flex-col gap-1.5">
            {widgets.map((w) => (
              <li key={`${w.machineId}:${w.id}`} className="flex items-center gap-2">
                <WidgetChip widget={w} now={now} className="min-w-0 flex-1" />
                <span className="text-xs text-muted">{machines[w.machineId]?.name ?? w.machineId}</span>
                <RefreshWidget machineId={w.machineId} widgetId={w.id} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </Modal>
  );
}

function RefreshWidget(props: { machineId: string; widgetId: string }): ReactNode {
  const store = useStore();
  const online = useBizzi((s) => (s.role === 'hub' ? (s.machines[props.machineId]?.online ?? false) : s.connection.state === 'open'));
  const refresh = useAction(() => store.refreshWidget(props.machineId, props.widgetId));
  return <IconButton icon="refresh" label={refresh.error ? 'Refresh failed; retry' : 'Refresh'} disabled={!online || refresh.busy} onClick={() => void refresh.run()} className={cx('h-7 w-7', refresh.error ? 'text-err' : '')} size={14} />;
}
