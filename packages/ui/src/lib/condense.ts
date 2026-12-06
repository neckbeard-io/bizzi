// Condensed timeline (per-device view option): runs of tool calls, file changes, thinking and subagent rows
// between the agent's messages fold into one summary line, so the conversation reads as text.
import type { TimelineItem, TimelineItemKind } from '@bizzi/client';
import type { ToolKind } from '@bizzi/protocol';

/** One virtualized timeline row: a single item, or a folded run of activity items. */
export interface RowSpec {
  key: string;
  ids: readonly string[];
  group: boolean;
}

/** Item kinds that are the agent working rather than talking; a run of them folds into one line. */
const ACTIVITY: ReadonlySet<TimelineItemKind> = new Set<TimelineItemKind>(['tool', 'file', 'reasoning', 'subagent', 'raw']);

export function isActivity(kind: TimelineItemKind | undefined): boolean {
  return kind !== undefined && ACTIVITY.has(kind);
}

/**
 * Rows for the timeline. Off: one row per item. On: each run of activity items becomes one group row,
 * except a lone tool call, which is already one line.
 */
export function timelineRows(order: readonly string[], kindOf: (id: string) => TimelineItemKind | undefined, condensed: boolean): RowSpec[] {
  if (!condensed) return order.map((id) => ({ key: id, ids: [id], group: false }));
  const rows: RowSpec[] = [];
  let run: string[] = [];
  const flush = (): void => {
    const first = run[0];
    if (first === undefined) return;
    if (run.length === 1 && kindOf(first) === 'tool') rows.push({ key: first, ids: run, group: false });
    else rows.push({ key: `group:${first}`, ids: run, group: true });
    run = [];
  };
  for (const id of order) {
    if (isActivity(kindOf(id))) {
      run.push(id);
      continue;
    }
    flush();
    rows.push({ key: id, ids: [id], group: false });
  }
  flush();
  return rows;
}

const KIND_PHRASE: Record<ToolKind, [one: string, many: (n: number) => string]> = {
  shell: ['ran a command', (n) => `ran ${n} commands`],
  read: ['read a file', (n) => `read ${n} files`],
  edit: ['edited a file', (n) => `made ${n} edits`],
  write: ['wrote a file', (n) => `wrote ${n} files`],
  search: ['searched', (n) => `searched ${n} times`],
  web: ['fetched a page', (n) => `fetched ${n} pages`],
  mcp: ['called a tool', (n) => `called ${n} tools`],
  task: ['ran a task', (n) => `ran ${n} tasks`],
  other: ['used a tool', (n) => `used ${n} tools`],
};

const KIND_ORDER: readonly ToolKind[] = ['shell', 'read', 'search', 'edit', 'write', 'web', 'mcp', 'task', 'other'];

export interface ActivitySummary {
  /** e.g. "Thought, ran 5 commands, wrote a file". */
  text: string;
  /** Items in the run. */
  steps: number;
  /** Tool calls that failed. */
  errors: number;
  /** Something in the run is still going. */
  running: boolean;
  /** The tool call in progress, e.g. "Bash · npm test", when one is. */
  current: string | null;
  /** A tool call waits for approval. */
  approval: boolean;
}

export function summarizeActivity(items: readonly (TimelineItem | undefined)[]): ActivitySummary {
  const tools = new Map<ToolKind, number>();
  let thoughts = 0;
  let files = 0;
  let subagents = 0;
  let errors = 0;
  let running = false;
  let approval = false;
  let current: string | null = null;
  let steps = 0;
  for (const it of items) {
    if (!it) continue;
    steps++;
    if (it.kind === 'tool') {
      tools.set(it.toolKind, (tools.get(it.toolKind) ?? 0) + 1);
      if (it.status === 'error') errors++;
      if (it.approvalId) approval = true;
      if (it.status === 'running') {
        running = true;
        current = it.title ? `${it.name} · ${it.title}` : it.name;
      }
    } else if (it.kind === 'reasoning') {
      thoughts++;
      if (it.streaming) running = true;
    } else if (it.kind === 'file') files++;
    else if (it.kind === 'subagent') {
      subagents++;
      if (it.status === 'running') running = true;
      if (it.status === 'error') errors++;
    }
  }
  const parts: string[] = [];
  if (thoughts > 0) parts.push('thought');
  for (const k of KIND_ORDER) {
    const n = tools.get(k);
    if (!n) continue;
    const [one, many] = KIND_PHRASE[k];
    parts.push(n === 1 ? one : many(n));
  }
  // File changes usually come from edit/write tools already counted above; name them only when nothing else does.
  if (files > 0 && !tools.has('edit') && !tools.has('write')) parts.push(files === 1 ? 'changed a file' : `changed ${files} files`);
  if (subagents > 0) parts.push(subagents === 1 ? 'ran a subagent' : `ran ${subagents} subagents`);
  const joined = parts.length > 0 ? parts.join(', ') : `${steps} step${steps === 1 ? '' : 's'}`;
  const text = joined.charAt(0).toUpperCase() + joined.slice(1);
  return { text, steps, errors, running, current, approval };
}

export function sameSummary(a: ActivitySummary, b: ActivitySummary): boolean {
  return a.text === b.text && a.steps === b.steps && a.errors === b.errors && a.running === b.running && a.current === b.current && a.approval === b.approval;
}
