import type { CiCheckDto } from '@ai-harness/shared';
import { describe, expect, it } from 'vitest';
import { formatCiFailures, waitForCi } from '../src/services/orchestrator/ci-gate';

const check = (name: string, conclusion: string, details: string | null = null): CiCheckDto => ({
  name,
  conclusion,
  url: null,
  details,
});

/** Runs waitForCi against a scripted sequence of poll answers, on a fake clock. */
async function run(answers: (CiCheckDto[] | Error)[], opts: { timeoutMs?: number } = {}) {
  let clock = 0;
  let i = 0;
  return waitForCi({
    sha: 'abc1234def',
    checks: async () => {
      const a = answers[Math.min(i++, answers.length - 1)]!;
      clock += 1_000;
      if (a instanceof Error) throw a;
      return a;
    },
    timeoutMs: opts.timeoutMs ?? 60_000,
    pollMs: 0,
    noChecksMs: 5_000,
    signal: new AbortController().signal,
    now: () => clock,
  });
}

describe('waiting for CI', () => {
  it('passes once every check finished green, retrying through API errors', async () => {
    const r = await run([
      [check('build', 'pending')],
      new Error('rate limited'),
      [check('build', 'success'), check('lint', 'skipped')],
    ]);
    expect(r).toMatchObject({ status: 'passed', sha: 'abc1234def' });
  });

  it('fails as soon as one check fails, without waiting for the rest', async () => {
    const r = await run([[check('test', 'failure', 'boom'), check('e2e', 'pending')]]);
    expect(r?.status).toBe('failed');
    expect(formatCiFailures(r!)).toBe(
      'CI failed on GitHub for commit abc1234:\n\n### test — failure\nboom',
    );
  });

  it('reports no CI when no checks show up, and a timeout when they never finish', async () => {
    expect((await run([[]]))?.status).toBe('none');
    expect((await run([[check('slow', 'pending')]], { timeoutMs: 10_000 }))?.status).toBe(
      'timeout',
    );
  });

  it('stops (null) when the task is paused or cancelled', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const r = await waitForCi({
      sha: 'x',
      checks: async () => [],
      timeoutMs: 1,
      pollMs: 0,
      noChecksMs: 1,
      signal: ctl.signal,
    });
    expect(r).toBeNull();
  });
});
