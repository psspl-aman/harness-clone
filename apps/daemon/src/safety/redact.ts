/**
 * Secret redaction for logs (run events, terminal output). Two layers:
 * exact values AI Harness knows are secret (its encrypted store), and
 * well-known token shapes. Replaced with `[REDACTED]`.
 */
const MASK = '[REDACTED]';

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, // gforge:allow — detection pattern
  /\b(?:sk|rk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g, // gforge:allow — detection pattern
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, // gforge:allow — Stripe-style key shape
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // gforge:allow — detection pattern
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, // gforge:allow — detection pattern
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // gforge:allow — detection pattern
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // gforge:allow — detection pattern
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // gforge:allow — detection pattern
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g, // gforge:allow — detection pattern
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // gforge:allow — JWT shape
];
/**
 * `Authorization: Bearer x`, `password=x`, `API_KEY: "x"`, `MY_API_KEY=x`, `STRIPE_SECRET_KEY=x`
 * … keep the key, mask the value. The `(?<![A-Za-z0-9])` lookbehind (rather than a plain `\b`)
 * is what lets a prefixed env-var name (`MY_API_KEY`, `DATABASE_PASSWORD`, …) still match: `_`/`-`
 * are "word" characters to `\b`, so a bare `\b` sits only between the prefix and the keyword, not
 * before the prefix — it would never fire there. A fixed-width lookbehind still rejects a
 * same-case run with no separator at all (`mypassword=`), same as the original `\b` did, without
 * the catastrophic-backtracking risk a repeated "consume the prefix" group would add on
 * attacker-influenced terminal output.
 */
const ASSIGNMENT_KEYS =
  'authorization|bearer|secret[_-]?access[_-]?key|secret[_-]?key|api[_-]?key|access[_-]?token|auth[_-]?token|secret|client[_-]?secret|password|passwd|pwd|token';
/**
 * Matches exactly one ANSI/CSI/OSC terminal control sequence: a CSI sequence (`\x1b[?25h`, the
 * "show cursor" sequence a shell prompt emits — note its final byte, `h`, is an ordinary letter),
 * an OSC sequence (`\x1b]0;title\x07`, used to set the terminal title), or a short two-byte
 * escape (`\x1b=`). Used only inside a lookbehind below, so every quantifier is bounded: real
 * sequences are short, and this runs at every candidate match position in terminal output whose
 * *content* an attacker can influence, so an unbounded backward scan isn't safe.
 */
const ANSI_SEQUENCE = String.raw`\x1b(?:\[[0-?]{0,16}[ -/]{0,8}[@-~]|\][^\x07\x1b]{0,2048}(?:\x07|\x1b\\)|[@-_])`;
/**
 * A recognized credential key may be preceded either by a non-identifier character (the normal
 * case) or by a complete ANSI control sequence whose final byte happens to be a letter — e.g. the
 * `h` that ends `\x1b[?25h` (cursor show). Without the second alternative, that `h` reads as an
 * ordinary identifier character glued to the key (the same shape a real embedded substring like
 * `mypassword=` is deliberately rejected for), hiding the key from both patterns below even though
 * a terminal control sequence, not an identifier, sits in front of it. This exact adjacency —
 * `...[?25htoken=...` — is what let a secret through in CI: see the `terminals.ts` carry buffer
 * this backs, and its test file for the full repro.
 */
const KEY_BOUNDARY = `(?:(?<![A-Za-z0-9])|(?<=${ANSI_SEQUENCE}))`;
const ASSIGNMENT = new RegExp(
  `${KEY_BOUNDARY}((?:${ASSIGNMENT_KEYS})\\b["']?\\s*[:=]\\s*(?:bearer\\s+)?["']?)([^\\s"'\`,;]{8,})`,
  'gi',
); // gforge:allow — detection pattern
/**
 * True when `text` *ends* with a recognized credential key and separator (`token=`,
 * `password: "`, …) followed by too few value characters to satisfy `ASSIGNMENT` yet (0-7,
 * versus the `{8,}` it requires). A caller holding back trailing output before committing it
 * — e.g. a terminal's redaction carry buffer — can use this to tell "this might still be a
 * secret whose value hasn't fully arrived" from ordinary text, without keeping its own copy
 * of the key list. Doesn't account for control/escape bytes between the key and its value;
 * that's an acceptable gap since `ASSIGNMENT` itself treats such bytes as value characters.
 */
const OPEN_ASSIGNMENT_RE = new RegExp(
  `${KEY_BOUNDARY}(?:${ASSIGNMENT_KEYS})\\b["']?\\s*[:=]\\s*(?:bearer\\s+)?["']?[^\\s"'\`,;]{0,7}$`,
  'i',
);
export function hasOpenAssignmentTail(text: string): boolean {
  return OPEN_ASSIGNMENT_RE.test(text);
}

export type Redactor = (text: string) => string;

export function createRedactor(
  knownSecrets: () => Iterable<string>,
  enabled: () => boolean = () => true,
): Redactor {
  return (text) => {
    if (!text || !enabled()) return text;
    let out = text;
    for (const s of knownSecrets())
      if (s.length >= 8 && out.includes(s)) out = out.split(s).join(MASK);
    for (const re of PATTERNS) out = out.replace(re, MASK);
    out = out.replace(ASSIGNMENT, (_m, key: string, value: string) =>
      value === MASK ? `${key}${value}` : `${key}${MASK}`,
    );
    return out;
  };
}

/** Apply a redactor to every string inside a JSON-like value. */
export function redactDeep<T>(value: T, redact: Redactor): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, redact);
    return out as T;
  }
  return value;
}
