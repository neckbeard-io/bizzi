// Writes spoken forms of known terms the way they're typed, after recognition:
// "packages slash UI" → packages/ui, "package dot JSON" → package.json, "web socket" → WebSocket.

const SEP: Record<string, string> = { '.': 'dot|period|point', '/': 'slash', ':': 'colon', '-': 'dash|hyphen', _: 'underscore', '@': 'at' };

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `loose`: well-known terms, whose separators may go unsaid ("node test" → node:test) and whose words may
 * come out split ("work tree"). A workspace's own names need their separators said, apart from the dot of a
 * file extension, so that "set up" never turns into a script called `set-up`.
 */
function pattern(term: string, loose: boolean): string {
  const parts = term.split(/([./:\-_@ ])/).filter((p) => p !== '');
  return parts
    .map((p, i) => {
      if (p === ' ') return '\\s*';
      const word = SEP[p];
      if (word) {
        const said = `\\s*${esc(p)}\\s*|\\s*\\b(?:${word})\\b\\s*`;
        const extension = p === '.' && i === parts.length - 2 && i > 0;
        return `(?:${said}${loose || extension ? '|\\s*' : ''})`;
      }
      return part(p, loose);
    })
    .join('');
}

function part(p: string, loose: boolean): string {
  // Short words and acronyms may be spelled out: "G H", "T S", "C D P".
  if (/^[A-Za-z]+$/.test(p) && (p.length <= 3 || (p.length <= 4 && p === p.toUpperCase()))) return [...p].map(esc).join('\\s*');
  const pieces = p.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) ?? [p];
  if (pieces.join('') !== p) return esc(p);
  if (pieces.length === 1 && loose && /^[A-Za-z]{5,12}$/.test(p)) {
    const splits: string[] = [];
    for (let i = 2; i < p.length - 1; i++) splits.push(`${esc(p.slice(0, i))}\\s?${esc(p.slice(i))}`);
    return `(?:${splits.join('|')})`;
  }
  return pieces.map(esc).join('\\s*');
}

export type Fixup = (text: string) => string;

export function buildFixup(common: readonly string[], workspace: readonly string[] = []): Fixup {
  const loose = new Set(common);
  // A file called NOTICE or a folder called Models is also just a word: "did you notice" stays as it is.
  const own = workspace.filter((t) => loose.has(t) || !/^([A-Z]?[a-z]+|[A-Z]+)$/.test(t));
  const terms = [...new Set([...common, ...own])].sort((a, b) => b.length - a.length);
  if (terms.length === 0) return (t) => t;
  const re = new RegExp(terms.map((t) => `((?<![\\w@/.-])${pattern(t, loose.has(t))}(?![\\w]))`).join('|'), 'gi');
  return (text) =>
    text.replace(re, (match: string, ...groups: unknown[]) => {
      const term = terms[groups.findIndex((g) => g !== undefined)];
      if (term === undefined) return match;
      // A plain word keeps the case it was heard in: "Rebase this" stays a sentence start.
      if (match.toLowerCase() === term.toLowerCase() && /^[a-z ]+$/.test(term)) return match;
      return term;
    });
}
