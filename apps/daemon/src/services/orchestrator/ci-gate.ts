import type { CiCheckDto, CiResultDto } from '@ai-harness/shared';

export interface CiWaitOptions {
  sha: string;
  /** Reads the commit's checks (GithubService.ciChecks). Errors are retried until the timeout. */
  checks: () => Promise<CiCheckDto[]>;
  timeoutMs: number;
  pollMs: number;
  /** With no checks at all after this long, the branch has no CI: don't gate it. */
  noChecksMs: number;
  signal: AbortSignal;
  now?: () => number;
}

/** Conclusions that pass the gate; anything else completed fails it. */
const PASSING = new Set(['success', 'neutral', 'skipped']);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

/**
 * Poll a commit's CI until every check has finished. Returns null when aborted (pause,
 * cancel, shutdown): the caller resumes the wait later.
 */
export async function waitForCi(o: CiWaitOptions): Promise<CiResultDto | null> {
  const now = o.now ?? Date.now;
  const started = now();
  let last: CiCheckDto[] = [];
  for (;;) {
    if (o.signal.aborted) return null;
    try {
      last = await o.checks();
    } catch {
      // GitHub hiccup or rate limit: keep the last answer and try again next poll.
    }
    const elapsed = now() - started;
    const result = (status: CiResultDto['status']): CiResultDto => ({
      status,
      sha: o.sha,
      checks: last,
      at: now(),
    });
    if (last.length && last.every((c) => c.conclusion !== 'pending'))
      return result(last.every((c) => PASSING.has(c.conclusion)) ? 'passed' : 'failed');
    // A failure is final even while other checks still run: fix it now.
    if (last.some((c) => c.conclusion !== 'pending' && !PASSING.has(c.conclusion)))
      return result('failed');
    if (!last.length && elapsed >= o.noChecksMs) return result('none');
    if (elapsed >= o.timeoutMs) return result('timeout');
    await sleep(o.pollMs, o.signal);
  }
}

/** Failing checks as text for the Fixer. */
export function formatCiFailures(r: CiResultDto): string {
  const failed = r.checks.filter((c) => c.conclusion !== 'pending' && !PASSING.has(c.conclusion));
  return [
    `CI failed on GitHub for commit ${r.sha.slice(0, 7)}:`,
    ...failed.map(
      (c) =>
        `\n### ${c.name} — ${c.conclusion}${c.url ? ` (${c.url})` : ''}${c.details ? `\n${c.details}` : ''}`,
    ),
  ].join('\n');
}
