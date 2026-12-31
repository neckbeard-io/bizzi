/**
 * Slash commands in the composer. bizzi's own run in bizzi: `/clear` on every structured agent, `/mcp`
 * (the MCP server list) where the agent reports its servers, `/effort <level>` where the session's model
 * has effort levels. The agent's advertised ones
 * (`session.info.commands`) are sent as the message text, which the agent runs itself.
 */
export interface SlashCommand {
  /** Without the leading slash. */
  name: string;
  description?: string;
  /** Run by bizzi rather than sent to the agent. */
  builtin?: boolean;
  /** Other names that run the same command (`/new` for `/clear`). */
  aliases?: readonly string[];
  /** Set on a menu entry matched by an alias: the command it runs. */
  aliasOf?: string;
}

export type BuiltinCommand = 'clear' | 'mcp' | 'effort';

export const BUILTIN_COMMANDS: readonly SlashCommand[] = [
  { name: 'clear', description: 'Fresh conversation: the agent forgets everything so far', builtin: true, aliases: ['new', 'reset'] },
  { name: 'mcp', description: 'MCP servers: status, reconnect, enable or disable', builtin: true },
  { name: 'effort', description: 'How hard the model thinks: pick a level', builtin: true },
];

/** Built-ins only some sessions have; without one, its name goes to the agent like any other command. */
export interface BuiltinAvailability {
  /** The session shows an MCP server list (the agent reports its servers or can act on them). */
  mcp?: boolean;
  /** The session's model has effort levels to pick from. */
  effort?: boolean;
}

const available = (name: string, has: BuiltinAvailability): boolean => (name !== 'mcp' && name !== 'effort') || has[name] === true;

/** Every name a built-in answers to, its aliases included. */
const ALIASES: Readonly<Record<string, BuiltinCommand>> = Object.fromEntries(
  BUILTIN_COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])].map((n) => [n, c.name as BuiltinCommand])),
);

const MAX_SHOWN = 8;

/** bizzi's commands first, then the agent's, each name once (bizzi's win). */
export function sessionCommands(advertised: readonly { name: string; description?: string }[] | undefined, has: BuiltinAvailability = {}): SlashCommand[] {
  const out: SlashCommand[] = BUILTIN_COMMANDS.filter((c) => available(c.name, has));
  const seen = new Set(out.map((c) => c.name));
  for (const c of advertised ?? []) {
    const name = c.name.replace(/^\/+/, '').trim();
    if (!name || /\s/.test(name) || seen.has(name) || (ALIASES[name] && available(ALIASES[name], has))) continue;
    seen.add(name);
    out.push(c.description ? { name, description: c.description } : { name });
  }
  return out;
}

/** The command name being typed: the draft starts with `/` and the caret is still in that first word. */
export function slashQuery(text: string, caret: number): string | null {
  const m = /^\/(\S*)/.exec(text);
  if (!m || caret < 1 || caret > m[0].length) return null;
  return m[1]!;
}

/**
 * Commands matching `query`: name prefix first, then a later word of the name, then anywhere. A
 * command whose name doesn't match but an alias does is listed under that alias (`/new` while typing
 * `/n`), marked with `aliasOf`, so what you typed is what you see.
 */
export function matchCommands(commands: readonly SlashCommand[], query: string): SlashCommand[] {
  const q = query.toLowerCase();
  const rank = (name: string): number => {
    const n = name.toLowerCase();
    if (n.startsWith(q)) return 0;
    if (n.split(/[:._-]/).some((w) => w.startsWith(q))) return 1;
    return n.includes(q) ? 2 : -1;
  };
  const matched = (c: SlashCommand): { c: SlashCommand; r: number } => {
    const r = rank(c.name);
    if (r >= 0 || !c.aliases) return { c, r };
    let best: { c: SlashCommand; r: number } = { c, r: -1 };
    for (const a of c.aliases) {
      const ra = rank(a);
      if (ra >= 0 && (best.r < 0 || ra < best.r)) best = { c: { ...c, name: a, aliasOf: c.name }, r: ra };
    }
    return best;
  };
  return commands
    .map((c, i) => ({ ...matched(c), i }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, MAX_SHOWN)
    .map((x) => x.c);
}

/** The menu's grey text for a command: its description, and its other names. */
export function commandDetail(c: SlashCommand): string | undefined {
  const names = c.aliasOf ? `same as /${c.aliasOf}` : c.aliases?.length ? `also ${c.aliases.map((a) => `/${a}`).join(', ')}` : undefined;
  return [c.description, names].filter(Boolean).join(' · ') || undefined;
}

/** A draft that is exactly a built-in command this session has (`/clear`, `/new`, `/reset`, `/mcp`, `/effort`), else null. */
export function builtinCommand(text: string, has: BuiltinAvailability = {}): BuiltinCommand | null {
  const m = /^\/(\w+)$/.exec(text.trim());
  const cmd = m ? ALIASES[m[1]!.toLowerCase()] : undefined;
  return cmd && available(cmd, has) ? cmd : null;
}

/** The draft with its first word replaced by the picked command and one space after it. */
export function applyCommand(text: string, c: SlashCommand): { text: string; caret: number } {
  const rest = text.replace(/^\/\S*/, '');
  const head = `/${c.name}`;
  const next = `${head}${/^\s/.test(rest) ? '' : ' '}${rest}`;
  return { text: next, caret: head.length + 1 };
}

/** The level being typed: the draft is `/effort` and one word, with the caret in that word. */
export function effortQuery(text: string, caret: number): string | null {
  const m = /^(\/effort[ \t]+)(\S*)$/i.exec(text);
  return m && caret >= m[1]!.length ? m[2]! : null;
}

/** Levels starting with `query`, in the agent's order (lowest first). */
export function matchEfforts(levels: readonly string[], query: string): string[] {
  const q = query.toLowerCase();
  return levels.filter((l) => l.toLowerCase().startsWith(q));
}

/** The level a finished `/effort high` draft sets; null when it isn't one of `levels` (the agent may still know it). */
export function effortCommand(text: string, levels: readonly string[]): string | null {
  const m = /^\/effort\s+(\S+)$/i.exec(text.trim());
  return (m && levels.find((l) => l.toLowerCase() === m[1]!.toLowerCase())) ?? null;
}

/** Why an unlisted level can't be set. An agent with its own `/effort` gets it instead (Claude Code's `auto`). */
export function effortRefusal(text: string, levels: readonly string[], advertised: readonly { name: string }[] | undefined): string | null {
  const m = /^\/effort\s+(\S+)$/i.exec(text.trim());
  if (!m || levels.length === 0 || advertised?.some((c) => c.name.replace(/^\/+/, '') === 'effort')) return null;
  return effortCommand(text, levels) ? null : `This model has no "${m[1]}" effort. Pick one of: ${levels.join(', ')}.`;
}

/** Where the menu starts: on the current level while nothing is typed, so Enter alone changes nothing. */
export function effortStart(shown: readonly string[], query: string, current: string | undefined): number {
  return query === '' && current ? Math.max(0, shown.indexOf(current)) : 0;
}
