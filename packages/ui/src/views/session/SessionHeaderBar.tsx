import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { contextBreakdown, contextView, versionChip } from '@bizzi/client';
import type { ContextSegment } from '@bizzi/client';
import type { ContextUsage, InjectionPart, SessionInfo, SessionInjection } from '@bizzi/protocol';
import { useBizzi, useStore } from '../../app/context.tsx';
import { useAction, useLongPress } from '../../app/hooks.ts';
import { useMachineOnline } from '../../app/machine.ts';
import { Meter } from '../../components/marks.tsx';
import { Badge, Button, ErrorText, Modal, Spinner, cx } from '../../components/ui.tsx';
import { WidgetRow } from '../../components/Widget.tsx';
import { McpChip } from './McpChip.tsx';
import { formatCost, formatRelative, formatTokens } from '../../lib/format.ts';
import { routeHref } from '../../lib/router.ts';
import { BAR_MARK, BAR_TEXT, BILLING_HINT, BILLING_LABEL, TONE_TEXT } from '../../lib/states.ts';

/**
 * The strip under a session's title: context bar, agent version (with restart when stale), MCP servers, billing and
 * budget tags, the parent of a helper, and `session-header` widgets.
 */
export function SessionHeaderBar(props: { session: SessionInfo }): ReactNode {
  const s = props.session;
  const parent = useBizzi((st) => (s.spawnedBy ? (st.sessions[s.spawnedBy] ?? null) : null));
  const spent = useBizzi((st) => st.timelines[s.id]?.usage?.costUsd);
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-panel px-3 py-1.5 text-xs md:px-5">
      <ContextBar sessionId={s.id} />
      <VersionChip session={s} />
      <McpChip sessionId={s.id} />
      {s.billing ? (
        <Badge tone={s.billing === 'budgetless' ? 'info' : 'neutral'} title={BILLING_HINT[s.billing]}>
          {BILLING_LABEL[s.billing]}
        </Badge>
      ) : null}
      {s.budget ? <BudgetTag budget={s.budget} spent={s.billing === 'metered' ? spent : undefined} /> : null}
      {s.spawnedBy ? (
        <span className="truncate text-muted">
          helper{s.scope === 'detached' ? ' (detached)' : ''} of{' '}
          <a className="text-fg hover:underline" href={routeHref({ name: 'session', sessionId: s.spawnedBy, tab: 'chat' })}>
            {parent?.title || s.spawnedBy}
          </a>
        </span>
      ) : null}
      <WidgetRow placement="session-header" machineId={s.machineId} className="ml-auto" />
    </div>
  );
}

function BudgetTag(props: { budget: NonNullable<SessionInfo['budget']>; spent: number | undefined }): ReactNode {
  const b = props.budget;
  const parts: string[] = [];
  if (b.usd !== undefined) parts.push(props.spent !== undefined ? `${formatCost(props.spent)} / ${formatCost(b.usd)}` : formatCost(b.usd));
  if (b.tokens !== undefined) parts.push(`${formatTokens(b.tokens)} tokens`);
  if (b.turns !== undefined) parts.push(`${b.turns} turns`);
  const over = b.usd !== undefined && props.spent !== undefined && props.spent >= b.usd;
  return (
    <Badge tone={over ? 'warn' : 'neutral'} title="Budget for this session and its helpers; only metered spend counts toward dollars">
      budget {parts.join(' · ')}
    </Badge>
  );
}

/** `used / usable` as a meter styled like the bottom bar: green, amber from 80%, red near compaction; click for the breakdown. */
export function ContextBar(props: { sessionId: string }): ReactNode {
  const ctx = useBizzi((s) => s.timelines[props.sessionId]?.context ?? null);
  const compacting = useBizzi((s) => s.timelines[props.sessionId]?.compactItemId != null);
  const [open, setOpen] = useState(false);
  const longPress = useLongPress(() => setOpen(true));
  const v = contextView(ctx);
  if (!v.known || !ctx) return <span className="text-muted">context unknown</span>;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        {...longPress}
        className="inline-flex items-center gap-2 rounded px-1 py-0.5 hover:bg-panel-2"
        title={`${formatTokens(v.used)} / ${formatTokens(v.usable)} usable · ${formatTokens(v.window)} window. Click for the breakdown.`}
      >
        <span className="text-muted">context</span>
        <Meter value={v.fill} tone={v.tone} vivid className="h-2 w-20 sm:w-28" />
        <span className={cx('font-semibold tabular-nums', BAR_TEXT[v.tone])}>
          {BAR_MARK[v.tone]}
          {Math.round(v.pct * 100)}%
        </span>
        {compacting ? (
          <span className="inline-flex items-center gap-1 text-muted">
            <Spinner size={10} />
            compacting…
          </span>
        ) : v.compactPct !== undefined ? (
          <span className="text-muted tabular-nums">compacts at {Math.round(v.compactPct * 100)}%</span>
        ) : null}
      </button>
      {open ? <ContextBreakdownModal sessionId={props.sessionId} ctx={ctx} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

const USED_SHADES = ['bg-fg/70', 'bg-fg/55', 'bg-fg/40', 'bg-fg/30', 'bg-fg/22', 'bg-fg/16'];

function segmentClass(seg: ContextSegment, usedIndex: number): string {
  if (seg.bizzi) return 'bg-accent';
  if (seg.kind === 'used') return USED_SHADES[usedIndex % USED_SHADES.length] ?? 'bg-fg/40';
  if (seg.kind === 'deferred') return 'bg-fg/12';
  if (seg.kind === 'buffer') return 'bg-fg/8';
  return 'bg-transparent';
}

/**
 * Stacked bar by category, like Claude's `/context`, with bizzi's own overhead called out. Opening it asks
 * the node (`session.context`) for what each row is made of and what bizzi added at the last start.
 */
function ContextBreakdownModal(props: { sessionId: string; ctx: ContextUsage; onClose: () => void }): ReactNode {
  const store = useStore();
  const [live, setLive] = useState<{ usage?: ContextUsage; injection?: SessionInjection } | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let gone = false;
    store
      .sessionContext(props.sessionId)
      .then((r) => !gone && setLive(r))
      .catch(() => undefined)
      .finally(() => !gone && setLoading(false));
    return () => {
      gone = true;
    };
  }, [store, props.sessionId]);
  const ctx = live?.usage ?? props.ctx;
  const segs = contextBreakdown(ctx);
  const v = contextView(ctx);
  let used = 0;
  const classes = segs.map((s) => segmentClass(s, s.kind === 'used' && !s.bizzi ? used++ : 0));
  const bizzi = segs.find((s) => s.bizzi);
  return (
    <Modal title="Context" onClose={props.onClose}>
      {v.known ? (
        <div className="mb-3 text-sm">
          <span className="font-medium tabular-nums">{formatTokens(v.used)}</span>
          <span className="text-muted">
            {' '}
            / {formatTokens(v.usable)} usable · {formatTokens(v.window)} window
          </span>
          <div className={cx('text-xs', TONE_TEXT[v.tone] === 'text-fg' ? 'text-muted' : TONE_TEXT[v.tone])}>{v.label}</div>
        </div>
      ) : null}
      <div className="flex h-4 w-full overflow-hidden rounded border border-border bg-panel-2" role="img" aria-label="Context by category">
        {segs.map((s, i) => (
          <span key={s.id} className={cx('h-full', classes[i])} style={{ width: `${s.share * 100}%` }} title={`${s.label}: ${formatTokens(s.tokens)}`} />
        ))}
      </div>
      <ul className="mt-3 flex flex-col gap-1 text-sm">
        {segs.map((s, i) => (
          <ContextRow key={s.id} seg={s} swatch={classes[i] ?? ''} />
        ))}
      </ul>
      {loading ? <p className="mt-2 text-xs text-muted">Asking the agent what each row is made of…</p> : null}
      {!loading && !live?.usage && ctx.categories?.length ? (
        <p className="mt-2 text-xs text-muted">Row details come from the running agent (Claude); send a message to start it, then open this again.</p>
      ) : null}
      {live?.injection ? (
        <InjectionList injection={live.injection} />
      ) : bizzi ? (
        <p className="mt-3 rounded-md bg-accent-soft px-3 py-2 text-xs text-accent-text">
          bizzi overhead: {formatTokens(bizzi.tokens)} for the knowledge rules and the knowledge and agent-to-agent MCP tools bizzi injects (estimated from what it sends).
        </p>
      ) : null}
    </Modal>
  );
}

/** One category; expands to what it's made of when the agent said (files, servers, tools, sections). */
function ContextRow(props: { seg: ContextSegment; swatch: string }): ReactNode {
  const s = props.seg;
  const line = (
    <>
      <span className={cx('h-3 w-3 shrink-0 rounded-sm border border-border', props.swatch)} />
      <span className="min-w-0 flex-1 truncate">{s.label}</span>
      <span className="tabular-nums text-muted">{formatTokens(s.tokens)}</span>
      <span className="w-10 text-right text-xs tabular-nums text-muted">{Math.round(s.share * 100)}%</span>
    </>
  );
  if (!s.details?.length) return <li className={cx('flex items-center gap-2 pl-4', s.bizzi && 'font-medium')}>{line}</li>;
  return (
    <li className={cx(s.bizzi && 'font-medium')}>
      <details>
        <summary className="flex cursor-pointer list-none items-center gap-2 select-none">
          <span className="w-2 text-xs text-muted" aria-hidden>
            ▸
          </span>
          {line}
        </summary>
        <DetailList rows={s.details} />
      </details>
    </li>
  );
}

function DetailList(props: { rows: readonly { label: string; tokens: number; note?: string }[] }): ReactNode {
  return (
    <ul className="mt-1 mb-2 ml-9 flex flex-col gap-0.5 border-l border-border pl-3 text-xs font-normal">
      {props.rows.map((d, i) => (
        <li key={`${d.label}-${i}`} className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate" title={d.label}>
            {d.label}
            {d.note ? <span className="text-muted"> · {d.note}</span> : null}
          </span>
          <span className="tabular-nums text-muted">{formatTokens(d.tokens)}</span>
        </li>
      ))}
    </ul>
  );
}

const PART_KIND: Record<InjectionPart['kind'], string> = {
  prompt: 'system prompt',
  'mcp-instructions': 'MCP instructions',
  'mcp-tools': 'MCP tools',
};

/** What bizzi added when the agent last started: each part, and each rule, memory or tool in it. */
function InjectionList(props: { injection: SessionInjection }): ReactNode {
  const inj = props.injection;
  const total = inj.parts.reduce((n, p) => n + p.tokens, 0);
  return (
    <section className="mt-4 rounded-md border border-accent/40 bg-accent-soft/40 px-3 py-2">
      <div className="flex items-baseline gap-2 text-sm">
        <span className="font-medium text-accent-text">What bizzi added</span>
        <span className="text-xs text-muted">when the agent started, {formatRelative(inj.at)}</span>
        {inj.off ? null : <span className="ml-auto tabular-nums text-muted" title="Everything bizzi sent, including tool definitions the agent may load only when used">≈ {formatTokens(total)} sent</span>}
      </div>
      {inj.off ? (
        <p className="mt-1 text-xs text-muted">
          ✕ Nothing: bizzi's additions are switched off {inj.off === 'everywhere' ? 'on every machine' : 'on this machine'} (Settings › Knowledge).
        </p>
      ) : inj.parts.length === 0 ? (
        <p className="mt-1 text-xs text-muted">Nothing for this session.</p>
      ) : (
        <ul className="mt-1 flex flex-col gap-1 text-sm">
          {inj.parts.map((p, i) => (
            <li key={`${p.label}-${i}`}>
              {p.items?.length ? (
                <details>
                  <summary className="flex cursor-pointer list-none items-baseline gap-2 select-none">
                    <span className="w-2 text-xs text-muted" aria-hidden>
                      ▸
                    </span>
                    <PartLine part={p} />
                  </summary>
                  <DetailList rows={p.items} />
                  {p.note ? <p className="mb-2 ml-9 text-xs text-muted">{p.note}</p> : null}
                </details>
              ) : (
                <div className="flex items-baseline gap-2 pl-4">
                  <PartLine part={p} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-xs text-muted">
        Estimates (about 4 characters a token). Claude Code loads MCP tool definitions only when used once it has many (the deferred rows above); other agents load them up front.
      </p>
    </section>
  );
}

function PartLine(props: { part: InjectionPart }): ReactNode {
  const p = props.part;
  return (
    <>
      <span className="min-w-0 flex-1 truncate">
        {p.label}
        <span className="text-xs text-muted"> · {PART_KIND[p.kind]}</span>
      </span>
      <span className="tabular-nums text-muted">{formatTokens(p.tokens)}</span>
    </>
  );
}

/** "2.1.311 · 2.1.322 installed" plus a restart button when the process is older than the install. */
function VersionChip(props: { session: SessionInfo }): ReactNode {
  const s = props.session;
  const store = useStore();
  const online = useMachineOnline(s.machineId);
  const listing = useBizzi((st) => st.agents[s.machineId]?.find((a) => a.agent === s.agent) ?? null);
  const status = useBizzi((st) => st.timelines[s.id]?.status ?? s.status);
  const restarting = useBizzi((st) => st.timelines[s.id]?.restartItemId != null);
  const restart = useAction(() => store.restartSession(s.id));
  const chip = versionChip(s, listing);
  if (!chip) return null;
  const live = status !== 'ended' && status !== 'failed';
  return (
    <span className="inline-flex items-center gap-1">
      <Badge tone={chip.stale ? 'info' : 'neutral'} title={chip.stale ? 'This session runs an older agent process than the one installed on the machine' : 'Agent version of this session'}>
        {chip.text}
      </Badge>
      {chip.stale && live ? (
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          busy={restart.busy || restarting}
          disabled={!online}
          onClick={() => {
            if (window.confirm(`Restart this session on ${listing?.version ?? 'the installed version'}? It restarts at the next safe point and resumes; the timeline carries on.`)) void restart.run();
          }}
        >
          {restarting ? 'Restarting' : 'Restart'}
        </Button>
      ) : null}
      {restart.error ? <ErrorText error={restart.error} className="py-0.5 text-xs" /> : null}
    </span>
  );
}
