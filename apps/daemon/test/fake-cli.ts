import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FakeResponse {
  /** Matches when the joined argv starts with this string ('' matches all). */
  match: string;
  stdout?: string;
  stdoutFile?: string;
  stderr?: string;
  exitCode?: number;
  sleepMs?: number;
  /** Use this response at most once (lets tests script a sequence of runs). */
  once?: boolean;
  /** Only match when the prompt on stdin contains this text (all of them, for a list). */
  stdinIncludes?: string | string[];
  /** Side effects in the working directory, like a real agent editing files. */
  writeFiles?: Record<string, string>;
  /** Shell command run in the working directory before replying. */
  shell?: string;
}

export interface FakeCli {
  path: string;
  setResponses(r: FakeResponse[]): void;
  calls(): {
    args: string[];
    stdin: string;
    cwd: string;
    env: Record<string, string | undefined>;
  }[];
}

export const FIXTURES = join(import.meta.dirname, 'fixtures/engines');

/**
 * A real executable (node script) standing in for an agent CLI. It records
 * every invocation (argv, stdin, cwd, selected env vars) and replays canned
 * stdout/stderr/exit codes chosen by argv prefix.
 */
export function makeFakeCli(dir: string, name: string): FakeCli {
  const base = join(dir, name);
  const cfg = `${base}.json`;
  const log = `${base}.calls.jsonl`;
  const body = `const fs = require('node:fs');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfg)}, 'utf8'));
const args = process.argv.slice(2);
let stdin = '';
if (!process.stdin.isTTY) { try { stdin = fs.readFileSync(0, 'utf8'); } catch {} }
const env = {};
for (const k of ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'MY_CLI_KEY', 'NO_COLOR', 'HARNESS_TEST_SECRET']) env[k] = process.env[k];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin, cwd: process.cwd(), env }) + '\\n');
const key = args.join(' ');
const usedPath = ${JSON.stringify(cfg)} + '.used';
const used = fs.existsSync(usedPath) ? JSON.parse(fs.readFileSync(usedPath, 'utf8')) : [];
const idx = cfg.findIndex((x, i) => key.startsWith(x.match) && [].concat(x.stdinIncludes || []).every((needle) => stdin.includes(needle)) && !(x.once && used.includes(i)));
const r = idx >= 0 ? cfg[idx] : { exitCode: 99, stderr: 'fake: no response for ' + key };
if (idx >= 0 && r.once) fs.writeFileSync(usedPath, JSON.stringify([...used, idx]));
(async () => {
  const path = require('node:path');
  for (const [f, c] of Object.entries(r.writeFiles || {})) {
    fs.mkdirSync(path.dirname(path.join(process.cwd(), f)), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), f), c);
  }
  if (r.shell) require('node:child_process').execSync(r.shell, { cwd: process.cwd(), stdio: 'ignore' });
  if (r.stdoutFile) process.stdout.write(fs.readFileSync(r.stdoutFile));
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.sleepMs) await new Promise((res) => setTimeout(res, r.sleepMs));
  process.exit(r.exitCode ?? 0);
})();
`;
  // The daemon resolves a configured binaryPath with `which()` and runs it through
  // execa. Windows cannot execute a POSIX shebang script, so there we write the body
  // as a `.js` file plus a sibling `.cmd` launcher that `which()` finds via %PATHEXT%
  // and execa runs; on POSIX we keep the self-executable shebang script.
  let path: string;
  if (process.platform === 'win32') {
    const js = `${base}.js`;
    writeFileSync(js, body);
    path = `${base}.cmd`;
    writeFileSync(path, `@node "${js}" %*\r\n`);
  } else {
    path = base;
    writeFileSync(path, `#!/usr/bin/env node\n${body}`);
    chmodSync(path, 0o755);
  }
  writeFileSync(cfg, '[]');
  return {
    path,
    setResponses: (r) => {
      writeFileSync(cfg, JSON.stringify(r));
      rmSync(`${cfg}.used`, { force: true });
    },
    calls: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [],
  };
}

/** A Claude Code stream-json transcript whose final answer is `text`. */
export function claudeStream(
  text: string,
  sessionId = '11111111-2222-3333-4444-555555555555',
): string {
  const lines = [
    { type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-haiku-5-5' },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      session_id: sessionId,
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      session_id: sessionId,
      total_cost_usd: 0.01,
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      modelUsage: {
        'claude-haiku-5-5': {
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadInputTokens: 500,
          cacheCreationInputTokens: 0,
          costUSD: 0.01,
        },
      },
    },
  ];
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

/** A Claude Code run rejected by a usage limit that resets at `resetsAtSec` (epoch seconds), or with no reset info. */
export function claudeLimitStream(
  resetsAtSec: number | null,
  sessionId = '11111111-2222-3333-4444-555555555555',
): string {
  const lines: object[] = [
    { type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-haiku-5-5' },
  ];
  if (resetsAtSec) {
    lines.push({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'rejected',
        resetsAt: resetsAtSec,
        rateLimitType: 'five_hour',
        unifiedWindows: {
          five_hour: { utilization: 1, resetsAt: resetsAtSec, status: 'rejected' },
        },
      },
      session_id: sessionId,
    });
  }
  lines.push({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Started on the task…' }] },
    session_id: sessionId,
  });
  lines.push({
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: resetsAtSec ? "You've hit your limit" : 'Claude AI usage limit reached',
    session_id: sessionId,
    total_cost_usd: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
  });
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}
