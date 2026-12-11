// Pure helpers for context bars, per-login usage meters and widgets (docs/usage.md). No UI dependencies.
import type { AccountUsage, AgentListing, ContextCategory, ContextUsage, SessionInfo, UsageWindow, WidgetValue } from '@bizzi/protocol';
import type { BizziState } from './store.ts';

/** Color carries state only: neutral, amber from 80%, red when limited / near compaction. */
export type MeterTone = 'neutral' | 'warn' | 'err';

// ---------------------------------------------------------------- context (usage.md §1.3)

export type ContextView =
  | { known: false }
  | {
      known: true;
      used: number;
      window: number;
      /** What warnings key off: `usable` when known, else the window. */
      usable: number;
      /** used / usable, 0..1 (the bar's fill). */
      fill: number;
      /** used / window, 0..1 (the label). */
      pct: number;
      /** Where the agent compacts, as a share of the window, when known. */
      compactPct?: number;
      /** neutral < 60% · elevated 60–80% (still neutral color) · warn ≥ 80% · err near compaction. */
      level: 'neutral' | 'elevated' | 'warn' | 'err';
      tone: MeterTone;
      /** "71% · compacts at 80%" */
      label: string;
    };

export function contextView(ctx: ContextUsage | null | undefined): ContextView {
  if (!ctx || !(ctx.window > 0)) return { known: false };
  const usable = ctx.usable && ctx.usable > 0 ? ctx.usable : ctx.window;
  const fill = clamp01(ctx.used / usable);
  const pct = clamp01(ctx.used / ctx.window);
  const compactAt = ctx.compactAt ?? ctx.usable;
  const compactPct = compactAt !== undefined ? clamp01(compactAt / ctx.window) : undefined;
  // "Near compaction": within 5% of the window from the compaction point, or 95% of usable.
  const near = compactAt !== undefined ? ctx.used >= compactAt - ctx.window * 0.05 : fill >= 0.95;
  const level = near ? 'err' : fill >= 0.8 ? 'warn' : fill >= 0.6 ? 'elevated' : 'neutral';
  const label = compactPct !== undefined ? `${percent(pct)} · compacts at ${percent(compactPct)}` : percent(pct);
  const v: ContextView = { known: true, used: ctx.used, window: ctx.window, usable, fill, pct, level, tone: level === 'err' ? 'err' : level === 'warn' ? 'warn' : 'neutral', label };
  if (compactPct !== undefined) v.compactPct = compactPct;
  return v;
}

export interface ContextSegment extends ContextCategory {
  /** Share of the window, 0..1. */
  share: number;
  /** bizzi's own injected overhead (knowledge rules, MCP tools), called out in the breakdown. */
  bizzi: boolean;
}

/**
 * The stacked bar under the context bar: used categories first (largest first, bizzi overhead last among
 * them so it stands out), then deferred, buffer and free. Without categories: used + free.
 */
export function contextBreakdown(ctx: ContextUsage): ContextSegment[] {
  const w = ctx.window > 0 ? ctx.window : 1;
  const cats: ContextCategory[] = ctx.categories?.length
    ? ctx.categories
    : [
        { id: 'used', label: 'Used', tokens: ctx.used, kind: 'used' },
        { id: 'free', label: 'Free', tokens: Math.max(0, ctx.window - ctx.used), kind: 'free' },
      ];
  const rank: Record<ContextCategory['kind'], number> = { used: 0, deferred: 1, buffer: 2, free: 3 };
  const isBizzi = (c: ContextCategory): boolean => c.id === 'bizzi' || /bizzi/i.test(c.label);
  return [...cats]
    .sort((a, b) => rank[a.kind] - rank[b.kind] || Number(isBizzi(a)) - Number(isBizzi(b)) || b.tokens - a.tokens)
    .map((c) => ({ ...c, share: clamp01(c.tokens / w), bizzi: isBizzi(c) }));
}

// ---------------------------------------------------------------- accounts (usage.md §3.4)

/** How constrained a login is, 0..100 (>100 when limited): its fullest window or its spend against the cap. */
export function accountConstraint(a: AccountUsage): number {
  let n = 0;
  for (const w of a.windows ?? []) n = Math.max(n, w.usedPercent);
  if (a.spend?.capUsd && a.spend.capUsd > 0) n = Math.max(n, (a.spend.usd / a.spend.capUsd) * 100);
  if (a.status === 'limited') n = Math.max(n, 101);
  return n;
}

/** Usage thresholds shared by every provider's windows, spend caps and meter widgets: amber, then red. */
export const USAGE_WARN_PERCENT = 70;
export const USAGE_ERR_PERCENT = 85;

/** Tone for a share of a limit, in percent: red from 85%, amber from 70%. */
export function usageTone(percent: number): MeterTone {
  return percent >= USAGE_ERR_PERCENT ? 'err' : percent >= USAGE_WARN_PERCENT ? 'warn' : 'neutral';
}

export function accountTone(a: AccountUsage): MeterTone {
  if (a.status === 'limited') return 'err';
  const tone = usageTone(accountConstraint(a));
  return tone === 'neutral' && a.status === 'warning' ? 'warn' : tone;
}

export function windowTone(w: UsageWindow): MeterTone {
  return usageTone(w.usedPercent);
}

/** Logins used on `machineId` (its `machines` lists it); every login when `machineId` is null or omitted. */
function accountsOn(s: BizziState, machineId?: string | null): AccountUsage[] {
  const all = Object.values(s.accounts);
  return machineId == null ? all : all.filter((a) => a.machines.includes(machineId));
}

/**
 * Every login, most constrained first (ties: by label). For picking one login, not for laying them out.
 * With `machineId`, only the logins used on that machine.
 */
export function selectAccounts(s: BizziState, machineId?: string | null): AccountUsage[] {
  return accountsOn(s, machineId).sort((a, b) => accountConstraint(b) - accountConstraint(a) || a.label.localeCompare(b.label));
}

const AGENT_ORDER: Record<string, number> = { claude: 0, codex: 1, opencode: 2, agy: 3, api: 4, shell: 5 };

/**
 * Every login in a fixed order (agent, then label), so meters laid out side by side never swap places
 * as usage moves. With `machineId`, only the logins used on that machine.
 */
export function selectAccountsInOrder(s: BizziState, machineId?: string | null): AccountUsage[] {
  return accountsOn(s, machineId).sort(
    (a, b) => (AGENT_ORDER[a.agent] ?? 99) - (AGENT_ORDER[b.agent] ?? 99) || a.label.localeCompare(b.label) || a.accountId.localeCompare(b.accountId),
  );
}

/** The window that constrains a login most, for the compact meter. */
export function primaryWindow(a: AccountUsage): UsageWindow | null {
  let best: UsageWindow | null = null;
  for (const w of a.windows ?? []) if (!best || w.usedPercent > best.usedPercent) best = w;
  return best;
}

const KNOWN_MINS: Record<string, number> = { five_hour: 300, seven_day: 10080, seven_day_opus: 10080, seven_day_sonnet: 10080 };

/** A window's length in minutes, from `windowMins` or a known id; undefined when unknown. */
export function windowMinutes(w: UsageWindow): number | undefined {
  return w.windowMins ?? KNOWN_MINS[w.id];
}

/** One pool's rows in the compact meter: shortest window on top, longest below. */
export interface MeterStack {
  /** The pool's name when a login has more than one (agy: Gemini, Claude/GPT). */
  group?: string;
  rows: UsageWindow[];
}

/**
 * The compact meter's stacks, one per pool in report order (so they never swap places as usage
 * moves): the shortest and the longest window of known length, e.g. 5h over 7d. Same-length
 * windows (7d vs 7d Opus) keep the first reported. Without any known length: the fullest window.
 */
export function meterStacks(a: AccountUsage): MeterStack[] {
  const pools = new Map<string, UsageWindow[]>();
  for (const w of a.windows ?? []) {
    const key = w.group ?? '';
    pools.set(key, [...(pools.get(key) ?? []), w]);
  }
  const named = pools.size > 1;
  const out: MeterStack[] = [];
  for (const [key, list] of pools) {
    const timed = list.filter((w) => windowMinutes(w) !== undefined);
    let rows: UsageWindow[];
    if (timed.length === 0) {
      rows = [list.reduce((best, w) => (w.usedPercent > best.usedPercent ? w : best))];
    } else {
      const byLength = [...timed].sort((x, y) => windowMinutes(x)! - windowMinutes(y)!);
      const first = byLength[0]!;
      const longest = windowMinutes(byLength[byLength.length - 1]!)!;
      const last = byLength.find((w) => windowMinutes(w) === longest)!;
      rows = last === first ? [first] : [first, last];
    }
    out.push(named && key ? { group: key, rows } : { rows });
  }
  return out;
}

/** Short label for a usage window id: five_hour → 5h, seven_day → 7d; others keep their label. */
export function windowShortLabel(w: UsageWindow): string {
  const mins = windowMinutes(w);
  if (mins) {
    if (mins % 1440 === 0) return `${mins / 1440}d`;
    if (mins % 60 === 0) return `${mins / 60}h`;
  }
  const known: Record<string, string> = { five_hour: '5h', seven_day: '7d', seven_day_opus: '7d opus', seven_day_sonnet: '7d sonnet' };
  return known[w.id] ?? w.label;
}

/** "1h20", "35m", "2d4h" until `iso` from `now`; '' when unknown or past. */
export function formatResetIn(iso: string | undefined, now: number): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t) || t <= now) return '';
  const min = Math.round((t - now) / 60_000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h}h${String(min % 60).padStart(2, '0')}` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d${h % 24}h` : `${d}d`;
}

/** "40m ago", "3h ago", "just now": the age of a snapshot. */
export function formatAge(iso: string | undefined, now: number): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const min = Math.floor(Math.max(0, now - t) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// ---------------------------------------------------------------- widgets (usage.md §4)

export type WidgetPlacement = WidgetValue['placement'][number];

/** Widgets shown in one place, optionally only one machine's, stable order (machine, label). */
export function selectWidgets(s: BizziState, placement: WidgetPlacement, machineId?: string | null): WidgetValue[] {
  return Object.values(s.widgets)
    .filter((w) => w.placement.includes(placement) && (machineId == null || w.machineId === machineId))
    .sort((a, b) => a.machineId.localeCompare(b.machineId) || a.label.localeCompare(b.label));
}

export function formatWidgetNumber(n: number, format: WidgetValue['format']): string {
  switch (format) {
    case 'usd':
      return n >= 100 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`;
    case 'percent':
      return `${Math.round(n)}%`;
    case 'tokens':
      return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
    default:
      return Number.isInteger(n) ? String(n) : n.toFixed(1);
  }
}

/** "$554 / $2,474 (22%)", "3 / 8", the text of a text/status widget, or '–' without a value. */
export function widgetText(w: WidgetValue): string {
  if (w.kind === 'meter' && w.value !== undefined) {
    const v = formatWidgetNumber(w.value, w.format);
    if (w.max === undefined || w.max <= 0) return v;
    const share = w.format === 'usd' ? ` (${percent(w.value / w.max)})` : '';
    return `${v} / ${formatWidgetNumber(w.max, w.format)}${share}`;
  }
  if (w.text !== undefined) return w.text;
  if (w.value !== undefined) return formatWidgetNumber(w.value, w.format);
  return '–';
}

/** The widget's own tone (or its definition's thresholds), else the shared usage thresholds for meters, else neutral. */
export function widgetTone(w: WidgetValue): MeterTone {
  if (w.tone === 'error') return 'err';
  if (w.tone === 'warn') return 'warn';
  if (w.tone === 'ok' || w.tone === 'neutral') return 'neutral';
  if (w.kind === 'meter' && w.value !== undefined && w.max) {
    return usageTone((w.value / w.max) * 100);
  }
  return 'neutral';
}

/** A widget value older than three refresh-ish minutes (or failing) shows its age. */
export function widgetStale(w: WidgetValue, now: number, maxAgeMs = 5 * 60_000): boolean {
  if (w.error) return true;
  if (!w.observedAt) return false;
  const t = Date.parse(w.observedAt);
  return !Number.isNaN(t) && now - t > maxAgeMs;
}

// ---------------------------------------------------------------- versions (updates.md §6)

/** "2.1.311 · 2.1.322 installed" when the session runs an older process than what's installed. */
export function versionChip(session: Pick<SessionInfo, 'agentVersion'>, listing: Pick<AgentListing, 'version'> | null | undefined): { text: string; stale: boolean } | null {
  const running = session.agentVersion;
  if (!running) return null;
  const installed = listing?.version;
  if (installed && installed !== running) return { text: `${running} · ${installed} installed`, stale: true };
  return { text: running, stale: false };
}

// ---------------------------------------------------------------- helpers

function clamp01(x: number): number {
  return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
}

function percent(x: number): string {
  return `${Math.round(x * 100)}%`;
}
