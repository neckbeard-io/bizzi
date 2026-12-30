// Pure translations between ACP (Agent Client Protocol) values and bizzi's.

import { basename, extname, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as acp from '@agentclientprotocol/sdk/unstable';
import type {
  ApprovalDecisionKind,
  ApprovalKind,
  ImportedHistoryItem,
  InputBlock,
  McpServerSpec,
  ModelOption,
  PlanItem,
  QuestionAnswers,
  QuestionItem,
  StopReason,
  ToolKind,
  Usage,
} from '@bizzi/protocol';

// ---- prompts

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** bizzi input blocks as ACP prompt content. Files go as resource links, which every ACP agent takes. */
export function toContentBlocks(input: readonly InputBlock[]): acp.ContentBlock[] {
  const out: acp.ContentBlock[] = [];
  for (const b of input) {
    switch (b.type) {
      case 'text':
        if (b.text) out.push({ type: 'text', text: b.text });
        break;
      case 'image':
        out.push({ type: 'image', data: b.dataBase64, mimeType: b.mediaType });
        break;
      case 'file': {
        const mimeType = IMAGE_MIME[extname(b.path).toLowerCase()];
        out.push({ type: 'resource_link', uri: pathToFileURL(b.path).href, name: basename(b.path), ...(mimeType ? { mimeType } : {}) });
        break;
      }
    }
  }
  return out;
}

/** Text of a content block, for messages and tool output ('' for images and audio). */
export function contentText(c: acp.ContentBlock | undefined): string {
  if (!c) return '';
  switch (c.type) {
    case 'text':
      return c.text;
    case 'resource_link':
      return c.title ?? c.name ?? c.uri;
    case 'resource':
      return 'text' in c.resource && typeof c.resource.text === 'string' ? c.resource.text : '';
    default:
      return '';
  }
}

// ---- MCP servers

/** bizzi's MCP specs as ACP `mcpServers`. HTTP servers only go to agents that advertise them. */
export function toAcpMcpServers(
  servers: Record<string, McpServerSpec> | undefined,
  caps: acp.McpCapabilities | undefined,
): { servers: acp.McpServer[]; skipped: string[] } {
  const out: acp.McpServer[] = [];
  const skipped: string[] = [];
  for (const [name, spec] of Object.entries(servers ?? {})) {
    if (spec.type === 'stdio') {
      out.push({
        name,
        command: spec.command,
        args: spec.args ?? [],
        env: Object.entries(spec.env ?? {}).map(([k, value]) => ({ name: k, value })),
      });
    } else if (caps?.http) {
      out.push({ type: 'http', name, url: spec.url, headers: Object.entries(spec.headers ?? {}).map(([k, value]) => ({ name: k, value })) });
    } else {
      skipped.push(name);
    }
  }
  return { servers: out, skipped };
}

// ---- tools

export function toolKindFor(kind: acp.ToolKind | null | undefined, name?: string | null): ToolKind {
  if (name && /^mcp[_:./]/i.test(name)) return 'mcp';
  switch (kind) {
    case 'execute':
      return 'shell';
    case 'read':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'search':
      return 'search';
    case 'fetch':
      return 'web';
    default:
      return 'other';
  }
}

export function approvalKindFor(kind: acp.ToolKind | null | undefined, name?: string | null): ApprovalKind {
  const k = toolKindFor(kind, name);
  if (kind === 'switch_mode') return 'plan';
  if (k === 'search') return 'read';
  if (k === 'task') return 'other';
  return k;
}

/**
 * The tool input bizzi shows. Shell tools get a `command` (what approval prompts and the sidebar
 * show), taken from the input's own command field or the title. Tools with locations get `paths`,
 * which is how bizzi finds the files an approval touches (agy names its own field `Path`).
 */
export function toolInput(
  kind: acp.ToolKind | null | undefined,
  rawInput: unknown,
  title: string | undefined,
  locations?: readonly acp.ToolCallLocation[] | null,
): unknown {
  if (kind !== 'execute') {
    const paths = (locations ?? []).map((l) => l.path).filter(Boolean);
    if (!paths.length) return rawInput ?? undefined;
    const raw = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : rawInput === undefined ? {} : { input: rawInput };
    return { ...raw, paths };
  }
  const raw = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : {};
  if (typeof raw.command === 'string' || Array.isArray(raw.command)) return raw;
  const cmd = [raw.CommandLine, raw.commandLine, raw.cmd].find((v): v is string => typeof v === 'string') ?? title;
  return cmd ? { ...raw, command: cmd } : raw;
}

/**
 * A tool's one-line title. File tools get their path (relative to the workspace when inside it)
 * instead of the agent's own wording, which for agy reads like `File ../../../../tmp/x/a.txt`.
 */
export function toolTitle(
  f: { kind?: acp.ToolKind | null; name?: string | null; title?: string | null; locations?: acp.ToolCallLocation[] | null },
  cwd: string | undefined,
): string {
  const loc = f.locations?.[0]?.path;
  if (loc && (f.kind === 'read' || f.kind === 'edit' || f.kind === 'delete' || f.kind === 'move')) {
    const root = cwd ? (cwd.endsWith(sep) ? cwd : cwd + sep) : undefined;
    const shown = root && loc.startsWith(root) ? loc.slice(root.length) : loc;
    const more = (f.locations?.length ?? 0) > 1 ? ` (+${f.locations!.length - 1} more)` : '';
    return shown + more;
  }
  return f.title || f.name || f.kind || 'tool';
}

/** Text the tool produced: its text content, else `rawOutput.output`, else the raw output as JSON. */
export function toolOutputText(content: readonly acp.ToolCallContent[] | null | undefined, rawOutput: unknown): string | undefined {
  const texts: string[] = [];
  for (const c of content ?? []) {
    if (c.type === 'content') {
      const t = contentText(c.content);
      if (t) texts.push(t);
    }
  }
  if (texts.length) return texts.join('\n');
  if (rawOutput == null) return undefined;
  if (typeof rawOutput === 'string') return rawOutput || undefined;
  if (typeof rawOutput === 'object') {
    const o = rawOutput as Record<string, unknown>;
    for (const k of ['output', 'error', 'message']) if (typeof o[k] === 'string' && o[k]) return o[k] as string;
    return Object.keys(o).length ? JSON.stringify(rawOutput) : undefined;
  }
  return String(rawOutput);
}

/** The diffs a tool call carries. */
export function toolDiffs(content: readonly acp.ToolCallContent[] | null | undefined): acp.Diff[] {
  const out: acp.Diff[] = [];
  for (const c of content ?? []) if (c.type === 'diff') out.push(c);
  return out;
}

const DIFF_CONTEXT = 3;
const MAX_DIFF_LINES = 4000;

/**
 * A unified diff for one ACP `Diff` (old and new text of a whole file): one hunk from the first
 * changed line to the last, with context. Small and dependency-free; good enough to show an edit.
 */
export function unifiedDiff(d: acp.Diff): string {
  const oldLines = d.oldText == null || d.oldText === '' ? [] : splitLines(d.oldText);
  const newLines = splitLines(d.newText);
  const created = d.oldText == null;
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld--;
    endNew--;
  }
  const rel = d.path.replace(/^\/+/, '');
  const head = [created ? '--- /dev/null' : `--- a/${rel}`, `+++ b/${rel}`];
  if (start === endOld && start === endNew) return head.join('\n');
  const ctxStart = Math.max(0, start - DIFF_CONTEXT);
  const ctxEndOld = Math.min(oldLines.length, endOld + DIFF_CONTEXT);
  const ctxEndNew = Math.min(newLines.length, endNew + DIFF_CONTEXT);
  const lines: string[] = [];
  for (let i = ctxStart; i < start; i++) lines.push(` ${oldLines[i]}`);
  for (let i = start; i < endOld; i++) lines.push(`-${oldLines[i]}`);
  for (let i = start; i < endNew; i++) lines.push(`+${newLines[i]}`);
  for (let i = endOld; i < ctxEndOld; i++) lines.push(` ${oldLines[i]}`);
  const oldCount = ctxEndOld - ctxStart;
  const newCount = ctxEndNew - ctxStart;
  const hunk = `@@ -${oldCount ? ctxStart + 1 : 0},${oldCount} +${newCount ? ctxStart + 1 : 0},${newCount} @@`;
  const body = lines.length > MAX_DIFF_LINES ? [...lines.slice(0, MAX_DIFF_LINES), `… ${lines.length - MAX_DIFF_LINES} more lines`] : lines;
  return [...head, hunk, ...body].join('\n');
}

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// ---- approvals

/** The decisions an ACP permission request allows, in bizzi's terms. */
export function approvalOptions(options: readonly acp.PermissionOption[]): ApprovalDecisionKind[] {
  const out = new Set<ApprovalDecisionKind>();
  for (const o of options) {
    if (o.kind === 'allow_once') out.add('allow');
    else if (o.kind === 'allow_always') out.add('allow_always');
    else if (o.kind === 'reject_once' || o.kind === 'reject_always') out.add('deny');
  }
  return [...out];
}

/** The ACP option to select for a bizzi decision (falls back to the closest one offered). */
export function optionFor(decision: ApprovalDecisionKind, options: readonly acp.PermissionOption[]): acp.PermissionOption | undefined {
  const order: acp.PermissionOptionKind[] =
    decision === 'allow' ? ['allow_once', 'allow_always'] : decision === 'allow_always' ? ['allow_always', 'allow_once'] : ['reject_once', 'reject_always'];
  for (const kind of order) {
    const o = options.find((x) => x.kind === kind);
    if (o) return o;
  }
  return undefined;
}

// ---- turns and usage

export function stopReasonFor(r: acp.StopReason, interrupted: boolean): StopReason {
  if (interrupted || r === 'cancelled') return 'interrupted';
  switch (r) {
    case 'end_turn':
      return 'end_turn';
    case 'refusal':
      return 'refusal';
    case 'max_turn_requests':
      return 'max_turns';
    default:
      return 'other';
  }
}

/** ACP token usage as bizzi's (ACP input tokens exclude cache reads; thought tokens are part of output). */
export function toUsage(u: acp.Usage): Usage {
  const out: Usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens };
  if (u.cachedReadTokens) out.cacheReadTokens = u.cachedReadTokens;
  if (u.cachedWriteTokens) out.cacheWriteTokens = u.cachedWriteTokens;
  return out;
}

export function addUsage(a: Usage | undefined, b: Usage): Usage {
  if (!a) return { ...b };
  const out: Usage = { ...a };
  for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd'] as const) {
    if (b[k] !== undefined) out[k] = (out[k] ?? 0) + b[k];
  }
  if (b.contextWindow !== undefined) out.contextWindow = b.contextWindow;
  return out;
}

export function planItems(entries: readonly acp.PlanEntry[]): PlanItem[] {
  return entries.map((e) => ({ text: e.content, status: e.status === 'in_progress' || e.status === 'completed' ? e.status : 'pending' }));
}

// ---- session config (model, thinking level, mode)

export type ConfigCategory = 'model' | 'thought_level' | 'mode';

/** The select option for a category (by category, then by the conventional id). */
export function configOption(options: readonly acp.SessionConfigOption[] | null | undefined, category: ConfigCategory): (acp.SessionConfigOption & { type: 'select' }) | undefined {
  const list = options ?? [];
  const found = list.find((o) => o.category === category) ?? list.find((o) => o.id === category);
  return found && found.type === 'select' ? (found as acp.SessionConfigOption & { type: 'select' }) : undefined;
}

/** Flat values of a select option (groups flattened). */
export function selectValues(o: acp.SessionConfigOption & { type: 'select' }): acp.SessionConfigSelectOption[] {
  const out: acp.SessionConfigSelectOption[] = [];
  for (const x of o.options as (acp.SessionConfigSelectOption | acp.SessionConfigSelectGroup)[]) {
    if ('group' in x && Array.isArray((x as acp.SessionConfigSelectGroup).options)) out.push(...(x as acp.SessionConfigSelectGroup).options);
    else out.push(x as acp.SessionConfigSelectOption);
  }
  return out;
}

export function currentValue(options: readonly acp.SessionConfigOption[] | null | undefined, category: ConfigCategory): string | undefined {
  const o = configOption(options, category);
  return o ? String(o.currentValue) : undefined;
}

/**
 * The model picker list from a session's config options. The thinking levels an agent reports are those of
 * the session's current model (agy's Carbon has no "xhigh", its orchestrators no levels at all), so only
 * that row gets `efforts`.
 */
export function modelsFromConfig(options: readonly acp.SessionConfigOption[] | null | undefined): ModelOption[] {
  const model = configOption(options, 'model');
  if (!model) return [];
  const effort = configOption(options, 'thought_level');
  return selectValues(model).map((v) => {
    const m: ModelOption = { id: String(v.value) };
    if (v.name && v.name !== m.id) m.label = v.name;
    if (v.description) m.description = v.description;
    if (String(model.currentValue) === m.id) {
      m.isDefault = true;
      if (effort) m.efforts = selectValues(effort).map((x) => String(x.value));
    }
    return m;
  });
}

/**
 * The full list with what a live session reports: its models, and its current model's levels. Which model is
 * the default stays as listed, since a session may run another one.
 */
export function mergeModels(listed: readonly ModelOption[], reported: readonly ModelOption[]): ModelOption[] {
  return reported.map(({ isDefault: _current, ...m }) => {
    const was = listed.find((x) => x.id === m.id);
    const efforts = m.efforts ?? was?.efforts;
    return { ...m, ...(efforts ? { efforts } : {}), ...(was?.isDefault ? { isDefault: true } : {}) };
  });
}

// ---- questions (elicitation forms)

/** How a form field is answered, for turning answers back into ACP values. */
export interface FieldPlan {
  key: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  /** Label shown → value sent, for enum fields. */
  values?: Map<string, string>;
}

/** An elicitation form as bizzi questions, plus what's needed to read the answers back. */
export function formQuestions(schema: acp.ElicitationSchema): { questions: QuestionItem[]; fields: FieldPlan[] } {
  const questions: QuestionItem[] = [];
  const fields: FieldPlan[] = [];
  for (const [key, raw] of Object.entries(schema.properties ?? {})) {
    const prop = raw as Record<string, unknown> & { type: string };
    const title = typeof prop.title === 'string' ? prop.title : undefined;
    const description = typeof prop.description === 'string' ? prop.description : undefined;
    const q: QuestionItem = { id: key, text: description ?? title ?? key };
    if (title && description) q.header = title.slice(0, 40);
    const type = (['string', 'number', 'integer', 'boolean', 'array'] as const).find((t) => t === prop.type) ?? 'string';
    const plan: FieldPlan = { key, type };
    if (type === 'boolean') {
      q.options = [{ label: 'Yes' }, { label: 'No' }];
    } else if (type === 'array') {
      const items = (prop.items ?? {}) as { enum?: unknown; anyOf?: unknown };
      const opts = enumOptions(items.enum, items.anyOf);
      if (opts.length) {
        q.options = opts.map((o) => ({ label: o.label }));
        plan.values = new Map(opts.map((o) => [o.label, o.value]));
      }
      q.multiSelect = true;
    } else if (type === 'string') {
      const opts = enumOptions(prop.enum, prop.oneOf);
      if (opts.length) {
        q.options = opts.map((o) => ({ label: o.label }));
        plan.values = new Map(opts.map((o) => [o.label, o.value]));
      } else {
        q.allowText = true;
      }
    } else {
      q.allowText = true;
    }
    questions.push(q);
    fields.push(plan);
  }
  return { questions, fields };
}

function enumOptions(enumValues: unknown, oneOf: unknown): { label: string; value: string }[] {
  if (Array.isArray(oneOf)) {
    return oneOf
      .filter((o): o is { const: string; title?: string } => !!o && typeof (o as { const?: unknown }).const === 'string')
      .map((o) => ({ label: typeof o.title === 'string' && o.title ? o.title : o.const, value: o.const }));
  }
  if (Array.isArray(enumValues)) return enumValues.filter((v): v is string => typeof v === 'string').map((v) => ({ label: v, value: v }));
  return [];
}

/** bizzi answers as elicitation content. Throws on a value that doesn't fit its field. */
export function formContent(fields: readonly FieldPlan[], answers: QuestionAnswers): Record<string, acp.ElicitationContentValue> {
  const out: Record<string, acp.ElicitationContentValue> = {};
  for (const f of fields) {
    const a = answers[f.key];
    if (a === undefined) continue;
    const one = Array.isArray(a) ? a[0] : a;
    switch (f.type) {
      case 'boolean':
        out[f.key] = /^(yes|true|y|1)$/i.test(String(one ?? ''));
        break;
      case 'number':
      case 'integer': {
        const n = Number(one);
        if (!Number.isFinite(n) || (f.type === 'integer' && !Number.isInteger(n))) throw new Error(`${f.key}: expected ${f.type === 'integer' ? 'an integer' : 'a number'}`);
        out[f.key] = n;
        break;
      }
      case 'array':
        out[f.key] = (Array.isArray(a) ? a : [a]).map((v) => f.values?.get(v) ?? v);
        break;
      default:
        out[f.key] = one === undefined ? '' : (f.values?.get(one) ?? one);
    }
  }
  return out;
}

// ---- history (session/load replay)

const HISTORY_TEXT_CHARS = 4000;

function clip(text: string): string {
  return text.length > HISTORY_TEXT_CHARS ? `${text.slice(0, HISTORY_TEXT_CHARS - 1)}…` : text;
}

/** Collects a replayed conversation (`session/load` updates) into imported history items. */
export class HistoryCollector {
  readonly items: ImportedHistoryItem[] = [];
  #open: { kind: 'user' | 'assistant'; text: string } | undefined;

  add(u: acp.SessionUpdate): void {
    switch (u.sessionUpdate) {
      case 'user_message_chunk':
      case 'agent_message_chunk': {
        const kind = u.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant';
        const text = contentText(u.content);
        if (!text) return;
        if (this.#open?.kind !== kind) {
          this.#flush();
          this.#open = { kind, text: '' };
        }
        this.#open.text += text;
        return;
      }
      case 'tool_call': {
        this.#flush();
        const title = (u.title || u.name || 'tool').replace(/\s+/g, ' ').slice(0, 200);
        this.items.push({ kind: 'tool', name: u.name ?? u.kind ?? 'tool', toolKind: toolKindFor(u.kind, u.name), text: title });
        return;
      }
      default:
        return;
    }
  }

  finish(): ImportedHistoryItem[] {
    this.#flush();
    return this.items;
  }

  #flush(): void {
    const o = this.#open;
    this.#open = undefined;
    const text = o?.text.trim();
    if (o && text) this.items.push({ kind: o.kind, text: clip(text) });
  }
}
