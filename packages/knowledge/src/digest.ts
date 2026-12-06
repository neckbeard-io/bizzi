// Launch-mode projection (§4.1): the text appended to an agent's system prompt (rules in full +
// a ranked memory digest under a token budget + a note about the bizzi-memory tools), and the
// McpServerSpec that launches the bizzi-memory MCP server for the session over stdio.

import { fileURLToPath } from 'node:url';
import { BizziError, inheritedImportArgs } from '@bizzi/protocol';
import type { InjectionPart, MachineInfo, McpServerSpec, StartSessionOptions } from '@bizzi/protocol';
import { serverInstructions } from './mcp-tools.ts';
import { rankMemories, resolveRules } from './resolver.ts';
import { scopeLabel } from './scope.ts';
import { contentWords } from './similar.ts';
import type { RankedMemory } from './resolver.ts';
import type { KnowledgeStore } from './store.ts';
import type { KnowledgeContext, KnowledgeItem, ScopeLevel } from './types.ts';

/** Key to use in `StartSessionOptions.mcpServers`. Claude exposes tools as `mcp__bizzi-memory__<tool>`. */
export const MCP_SERVER_NAME = 'bizzi-memory';

/** Absolute path of the stdio MCP server entry (run directly by Node; no build step). */
export const MCP_SERVER_ENTRY = fileURLToPath(new URL('./mcp-server.ts', import.meta.url));

/** Rough token estimate (~4 characters per token). Good enough for budgeting a digest. */
export function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface DigestOptions {
  store: KnowledgeStore;
  /** E.g. the session's first prompt: memories matching it rank first. */
  query?: string;
  /** Approximate token budget for the memory digest (rules are always included in full). Default 1200. */
  memoryTokenBudget?: number;
  /** Hard cap on digest entries. Default 15. */
  maxMemories?: number;
  /** Max characters of each memory body in the digest. Default 240. */
  memoryExcerptChars?: number;
  /**
   * Include the paragraph about the bizzi-memory tools. Default: true, except for Claude, which
   * already shows the MCP server's own instructions (they say the same).
   */
  includeToolsNote?: boolean;
  /** The machine the session runs on: adds the machine card (knowledge.md §9.2). */
  machine?: MachineCardFacts;
  /** Clock for recency ranking (tests). */
  now?: number;
  /**
   * Keep memories the session's agent already loads natively (Claude auto-memory harvested from this
   * workspace on this machine, knowledge.md §8). Default false: they'd be seen twice.
   */
  includeNative?: boolean;
}

/**
 * A memory the session's agent reads natively anyway: harvested from Claude's auto-memory on the
 * same machine for the same workspace, and the session is Claude (knowledge.md §8). Memories
 * harvested on another machine, or from another workspace's memory directory, aren't native here.
 */
export function isNativeToSession(item: KnowledgeItem, ctx: KnowledgeContext): boolean {
  const s = item.source;
  if (ctx.agent !== 'claude' || s.via !== 'harvest' || s.agent !== 'claude' || s.machineId !== ctx.machineId) return false;
  return s.workspaceId === undefined || ctx.workspaceId === undefined || s.workspaceId === ctx.workspaceId;
}

export interface KnowledgeDigest {
  text: string;
  rules: KnowledgeItem[];
  /** Memories included in the digest, best first. */
  memories: RankedMemory[];
  /** Visible memories that were ranked but didn't fit. */
  omittedMemories: number;
  approxTokens: number;
  memoryTokens: number;
  /** What `text` is made of, for `session.context`: the machine card, each rule, each memory, the tools note. */
  parts: InjectionPart[];
}

/** What the machine card is built from: facts the node has plus the user's tags and description. */
export type MachineCardFacts = Pick<MachineInfo, 'name' | 'os' | 'arch' | 'headful' | 'container' | 'alwaysOn' | 'tags' | 'description'>;

/** Scopes that span projects: their memories need to match the session's prompt to be in the digest. */
const WIDE_LEVELS: ReadonlySet<ScopeLevel> = new Set(['global', 'tag', 'machine', 'team']);

const LEVEL_TITLE: Record<ScopeLevel, string> = {
  global: 'Global (everywhere)',
  tag: 'Tag (every machine with this tag)',
  machine: 'Machine (this machine, every project)',
  project: 'Project (this project, every machine)',
  workspace: 'Workspace (only this directory on this machine)',
  session: 'Session (this session only)',
  team: 'Team',
};

export const RULES_PREAMBLE =
  'These rules come from bizzi and apply to this session. They are listed from the most general scope to the ' +
  'most specific (global, tag, machine, project, workspace, session). When two rules conflict, the more specific ' +
  'scope (later in this list) overrides the more general one.';

export const TOOLS_NOTE =
  'You have the bizzi-memory MCP server: a knowledge store shared by every coding agent (Claude, Codex, OpenCode, ' +
  'agy) and every machine working here. Call `memory_search` before digging for something a previous session may ' +
  'already know (setup steps, gotchas, decisions, where things are). Call `memory_add` when you learn something ' +
  'durable and non-obvious that a future session would want; pick a scope: `workspace` = only this directory on this ' +
  'machine, `project` = this project on every machine (the default), `machine` = this machine for every project, ' +
  '`global` = everywhere, `session` = this session only. When the user tells you to always or never do something, ' +
  'record it with `rule_add` and `userRequested: true`. Fix or retire outdated entries with `knowledge_update` / ' +
  '`knowledge_forget`, using the ids in brackets. `rules_in_effect` lists the rules that apply to you with their ids, ' +
  '`knowledge_list` browses rules, memories and your pending suggestions, `knowledge_get` reads one in full, and ' +
  '`knowledge_promote` proposes moving one to a wider scope. `history_search` searches what earlier sessions in this ' +
  'project were asked and answered, and `handoff_brief` summarises one of them. Approving suggestions is the user\'s. ' +
  'Never store secrets.';

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function excerpt(s: string, max: number): string {
  const t = oneLine(s);
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function ruleLine(r: KnowledgeItem): string {
  const agents = r.appliesTo?.length ? ` (${r.appliesTo.join(', ')} only)` : '';
  const body = r.body.trim();
  const head = `- **${oneLine(r.title)}**${agents} [${r.id}]`;
  if (!body) return head;
  // Rules are injected in full; keep multi-line bodies readable as an indented block.
  const lines = body.split('\n');
  return lines.length === 1 ? `${head}: ${body}` : `${head}\n${lines.map((l) => `  ${l}`).join('\n')}`;
}

function memoryLine(m: KnowledgeItem, excerptChars: number): string {
  const tag = m.kind ? `${scopeLabel(m.scope)}, ${m.kind}` : scopeLabel(m.scope);
  const body = excerpt(m.body, excerptChars);
  return `- (${tag}) **${oneLine(m.title)}**${body ? ` — ${body}` : ''} [${m.id}]`;
}

function levelTitle(scope: KnowledgeItem['scope']): string {
  return scope.level === 'tag' && scope.tag ? `Tag \`${scope.tag}\` (every machine with this tag)` : LEVEL_TITLE[scope.level];
}

export function renderRules(rules: KnowledgeItem[]): string {
  if (rules.length === 0) return '';
  const out = ['## Rules', RULES_PREAMBLE];
  let heading: string | undefined;
  for (const r of rules) {
    const title = levelTitle(r.scope);
    if (title !== heading) {
      heading = title;
      out.push('', `### ${title}`);
    }
    out.push(ruleLine(r));
  }
  return out.join('\n');
}

const OS_NAME: Record<MachineInfo['os'], string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows', other: 'an unknown OS' };

/**
 * The machine card (knowledge.md §9.2): where this session runs, generated from facts so it stays
 * current. Says "always on" only when the node knows it; it never guesses that a machine sleeps.
 */
export function renderMachineCard(m: MachineCardFacts): string {
  const facts = [`${OS_NAME[m.os]} (${m.arch})`, m.headful ? 'has a GUI session (apps, simulators, headed browsers)' : 'headless (no GUI)'];
  if (m.container) facts.push("inside a container (its own home folder and installed tools, not the host's)");
  if (m.alwaysOn) facts.push('always on');
  const out = ['## This machine', `You are running on **${oneLine(m.name)}**: ${facts.join(', ')}.`];
  if (m.tags.length > 0) out.push(`Tags: ${m.tags.map((t) => `\`${t}\``).join(', ')}.`);
  const description = m.description?.trim();
  if (description) out.push('', 'What the user says this machine is for:', description);
  return out.join('\n');
}

export function buildKnowledgeDigest(context: KnowledgeContext, opts: DigestOptions): KnowledgeDigest {
  const { store } = opts;
  const budget = opts.memoryTokenBudget ?? 1200;
  const maxMemories = opts.maxMemories ?? 15;
  const excerptChars = opts.memoryExcerptChars ?? 240;
  const rules = resolveRules(store, context);
  // Content words only: "how", "the" and the like would make nearly every memory "match".
  const words = opts.query ? [...contentWords(opts.query)].join(' ') : '';
  const query = words || undefined;
  const ranked = rankMemories(store, context, {
    ...(query !== undefined ? { query } : {}),
    requireMatch: false,
    limit: 1000,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  })
    .filter((m) => opts.includeNative === true || !isNativeToSession(m.item, context))
    // With something to match (the session's first prompt), memories from scopes wider than the
    // project (machine, tag, global: every project) come in only when they match it.
    .filter((m) => query === undefined || m.relevance > 0 || !WIDE_LEVELS.has(m.item.scope.level));

  const memHeader = ['## Memory digest', 'What bizzi remembers about this context, most relevant first (search for more with `memory_search`):'];
  const included: RankedMemory[] = [];
  const lines: string[] = [];
  let used = approxTokens(memHeader.join('\n'));
  for (const m of ranked) {
    if (included.length >= maxMemories) break;
    const line = memoryLine(m.item, excerptChars);
    const cost = approxTokens(`${line}\n`);
    if (used + cost > budget) continue; // a shorter one further down may still fit
    included.push(m);
    lines.push(line);
    used += cost;
  }

  const sections: string[] = [];
  const parts: InjectionPart[] = [];
  if (opts.machine) {
    const card = renderMachineCard(opts.machine);
    sections.push(card);
    parts.push({ kind: 'prompt', label: 'Machine card', tokens: approxTokens(card) });
  }
  const rulesText = renderRules(rules);
  if (rulesText) {
    sections.push(rulesText);
    parts.push({
      kind: 'prompt',
      label: `Rules (${rules.length})`,
      tokens: approxTokens(rulesText),
      items: rules.map((r) => ({ label: oneLine(r.title), tokens: approxTokens(ruleLine(r)), id: r.id })),
    });
  }
  let memoryTokens = 0;
  if (lines.length > 0) {
    const text = [...memHeader, ...lines].join('\n');
    memoryTokens = approxTokens(text);
    sections.push(text);
  }
  const omitted = ranked.length - included.length;
  if (lines.length > 0 || omitted > 0) {
    parts.push({
      kind: 'prompt',
      label: `Memory digest (${included.length})`,
      tokens: memoryTokens,
      items: included.map((m, i) => ({ label: oneLine(m.item.title), tokens: approxTokens(lines[i] ?? ''), id: m.item.id })),
      ...(omitted > 0
        ? { note: `${omitted} more ${omitted === 1 ? 'memory' : 'memories'} didn't fit (about ${budget} tokens, ${maxMemories} at most); agents find them with memory_search` }
        : {}),
    });
  }
  if (opts.includeToolsNote ?? context.agent !== 'claude') {
    const note = `## bizzi-memory tools\n${TOOLS_NOTE}`;
    sections.push(note);
    parts.push({ kind: 'prompt', label: 'Note about the bizzi-memory tools', tokens: approxTokens(note) });
  }
  const text = sections.length ? `# bizzi knowledge\n\n${sections.join('\n\n')}\n` : '';
  return {
    text,
    rules,
    memories: included,
    omittedMemories: ranked.length - included.length,
    approxTokens: approxTokens(text),
    memoryTokens,
    parts,
  };
}

/** Text for `StartSessionOptions.systemPromptAppend`. */
export function buildSystemPromptAppend(context: KnowledgeContext, opts: DigestOptions): string {
  return buildKnowledgeDigest(context, opts).text;
}

export interface McpSpecOptions {
  /** Knowledge database file (the same one the node uses). */
  dbPath: string;
  /** Node binary. Default: the current process's. */
  nodePath?: string;
  /** Extra env for the server process. */
  env?: Record<string, string>;
}

/** Command line that runs the bizzi-memory MCP server over stdio for this context. */
export function mcpServerArgs(context: KnowledgeContext, dbPath: string): string[] {
  const args = [MCP_SERVER_ENTRY, '--db', dbPath, '--agent', context.agent, '--machine-id', context.machineId];
  for (const tag of context.machineTags ?? []) args.push('--machine-tag', tag);
  if (context.projectId) args.push('--project-id', context.projectId);
  if (context.workspaceId) args.push('--workspace-id', context.workspaceId);
  if (context.sessionId) args.push('--session-id', context.sessionId);
  return args;
}

export function mcpServerSpec(context: KnowledgeContext, opts: McpSpecOptions): McpServerSpec {
  if (!opts.dbPath || opts.dbPath === ':memory:') {
    throw new BizziError('bad_request', 'the bizzi-memory MCP server needs an on-disk database path');
  }
  return {
    type: 'stdio',
    command: opts.nodePath ?? process.execPath,
    // A packaged core's `--import` hook (resolving @bizzi/*) must load in the server too.
    args: [...inheritedImportArgs(process.execArgv), ...mcpServerArgs(context, opts.dbPath)],
    ...(opts.env ? { env: { ...opts.env } } : {}),
  };
}

export interface SessionKnowledgeOptions extends DigestOptions {
  /** Default: `store.path`. */
  dbPath?: string;
  nodePath?: string;
  /** Skip the MCP server (e.g. the agent can't take one). */
  withMcp?: boolean;
  /** Extra env for the MCP server process (the session-history endpoint and token). */
  env?: Record<string, string>;
}

/** Everything a session start needs, ready to spread into `StartSessionOptions`. */
export function knowledgeForSession(
  context: KnowledgeContext,
  opts: SessionKnowledgeOptions,
): Required<Pick<StartSessionOptions, 'systemPromptAppend'>> & Pick<StartSessionOptions, 'mcpServers'> & { report: InjectionPart[] } {
  const withMcp = opts.withMcp !== false;
  const digest = buildKnowledgeDigest(context, {
    ...opts,
    includeToolsNote: withMcp && (opts.includeToolsNote ?? context.agent !== 'claude'),
  });
  const systemPromptAppend = digest.text;
  if (!withMcp) return { systemPromptAppend, report: digest.parts };
  const spec = mcpServerSpec(context, {
    dbPath: opts.dbPath ?? opts.store.path,
    ...(opts.nodePath !== undefined ? { nodePath: opts.nodePath } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
  const instructions: InjectionPart = {
    kind: 'mcp-instructions',
    label: 'bizzi-memory server instructions',
    server: MCP_SERVER_NAME,
    tokens: approxTokens(serverInstructions(context)),
  };
  return { systemPromptAppend, mcpServers: { [MCP_SERVER_NAME]: spec }, report: [...digest.parts, instructions] };
}
