/**
 * Minimal `.env` parser for importing project secrets: `KEY=value` lines, optional
 * `export ` prefix, `#` comments, single/double quotes (double quotes expand \n, \t, \", \\).
 * Multi-line values must use quoted `\n` escapes. Later duplicates win.
 */
export interface DotenvEntry {
  key: string;
  value: string;
}

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/;
const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };

export function parseDotenv(text: string): { entries: DotenvEntry[]; invalidLines: number[] } {
  const byKey = new Map<string, string>();
  const invalidLines: number[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = LINE.exec(line);
    if (!m) {
      invalidLines.push(i + 1);
      return;
    }
    byKey.set(m[1]!, unquote(m[2]!));
  });
  return { entries: [...byKey].map(([key, value]) => ({ key, value })), invalidLines };
}

function unquote(v: string): string {
  // Keep hashes inside quotes and remove comments after the closing quote.
  const quoted = /^("(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/.exec(v);
  if (quoted) v = quoted[1]!;
  const q = v[0];
  if ((q === '"' || q === "'") && v.length >= 2 && v.endsWith(q)) {
    const inner = v.slice(1, -1);
    return q === '"' ? inner.replace(/\\([nrt"\\])/g, (_m, c: string) => ESCAPES[c]!) : inner;
  }
  // Unquoted: an inline comment starts at " #".
  const hash = v.search(/\s#/);
  return (hash === -1 ? v : v.slice(0, hash)).trimEnd();
}
