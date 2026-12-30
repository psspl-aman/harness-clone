/**
 * Splits the text an agent merely writes or computes with from the commands its shell runs.
 *
 * Agents create most files with `cat > file <<'EOF'` and edit them with `python3 - <<'EOF'`.
 * Read as shell, that source code looks risky (`</p>` is "a write to /p", `col.key` is "a
 * private key"), and every false alarm holds the agent until someone answers. Anything not
 * clearly recognised is left as it is, so the classifier still sees it.
 */

/** Files whose content is source or prose. Shell scripts are absent on purpose: they stay checked. */
const DATA_FILE =
  /\.(?:[cm]?[jt]sx?|json|css|scss|less|html?|svg|vue|svelte|mdx?|txt|csv|sql|py|rb|go|rs|java|kt|swift|dart|cs|php|graphql|xml|snap)$/i;
/** Earlier commands on the same line, e.g. `cd server && `. No quotes, groups or redirections. */
const LEAD = String.raw`^(?:[^'"\x60#<>()\\]*(?:&&|;))?\s*`;
const TARGET = String.raw`"?(?<file>[\w./$~{}@\[\]+-]+)"?`;
const HEREDOC = String.raw`<<-?\s*(?<quote>['"])\w+\k<quote>`;
const WRITE_FIRST = new RegExp(String.raw`${LEAD}cat\s*>>?\s*${TARGET}\s*${HEREDOC}\s*$`);
const WRITE_LAST = new RegExp(String.raw`${LEAD}cat\s*${HEREDOC}\s*>>?\s*${TARGET}\s*$`);
const RUN_SCRIPT = new RegExp(
  String.raw`${LEAD}(?:python3?|node)(?:\s+-[IuBE])*(?:\s+-)?\s*${HEREDOC}\s*$`,
);
/** A script that can start other programs is checked in full. */
const STARTS_PROGRAMS =
  /subprocess|child_process|\bpty\b|\b(?:os|shutil)\s*\.|\bimport\s+os\b|\bfrom\s+os\b|__import__|importlib|\b(?:exec|eval|spawn|system|popen)\w*\s*\(/i;

/** The last word of each quoted string: how a script names a file it opens. */
const quotedPaths = (body: string) =>
  [...body.matchAll(/[^\s'"`]+(?=['"])/g)]
    .filter((m) => m[0] !== 'credentials')
    .map((m) => `"${m[0]}"`)
    .join(' ');

export interface ShellText {
  /** The command without text written to files; scripts are reduced to the paths they quote. */
  command: string;
  /** Same, with scripts left out altogether (they contain no shell redirections). */
  shellOnly: string;
}

export function separateHeredocs(raw: string): ShellText {
  const lines = raw.split('\n');
  const command: string[] = [];
  const shellOnly: string[] = [];
  const keep = (...l: string[]) => {
    command.push(...l);
    shellOnly.push(...l);
  };
  let outside = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes('<<')) {
      keep(line);
      outside += `${line}\n`;
      continue;
    }
    const openers = [...line.matchAll(/(?<!<)<<(?!<)(-?)\s*(['"]?)(\w+)\2/g)];
    const close = lines.findIndex(
      (l, n) => n > i && (openers[0]?.[1] ? l.replace(/^\t+/, '') : l) === openers[0]?.[3],
    );
    // An open quote or a continued line means this may not be a heredoc at all. From
    // there on nothing is left out.
    const odd = (q: string) => (outside.split(q).length - 1) % 2 !== 0;
    if (
      openers.length !== 1 ||
      line.split('<<').length !== 2 ||
      close < 0 ||
      odd("'") ||
      odd('"') ||
      outside.endsWith('\\\n')
    ) {
      keep(...lines.slice(i));
      break;
    }
    const body = lines.slice(i + 1, close);
    const text = body.join('\n');
    const target = (WRITE_FIRST.exec(line) ?? WRITE_LAST.exec(line))?.groups?.file;
    keep(line);
    if (RUN_SCRIPT.test(line) && !STARTS_PROGRAMS.test(text)) command.push(quotedPaths(text));
    else if (!target || !DATA_FILE.test(target)) keep(...body);
    keep(lines[close]!);
    outside += `${line.slice(0, openers[0]!.index)}\n`;
    i = close;
  }
  return { command: command.join('\n'), shellOnly: shellOnly.join('\n') };
}

/**
 * Blank out quoted `>` (as in `grep "</p>"`), unless a quoted string may itself be run or
 * the quotes can't be paired reliably (command substitution, escaped quotes).
 */
export function withoutQuotedArrows(command: string): string {
  if (
    /\b(?:ba|z|da|k)?sh\b|\b(?:eval|ssh|su|xargs|watch|cmd|powershell|pwsh)\b/.test(command) ||
    /`|\$\(|\\['"]|\$'/.test(command)
  )
    return command;
  return command.replace(/'[^'\n]*'|"[^"\n]*"/g, (q) => q.replace(/>/g, ' '));
}
