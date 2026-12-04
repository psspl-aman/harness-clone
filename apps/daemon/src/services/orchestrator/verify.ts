import type { CheckResultDto } from '@ai-harness/shared';
import { execa } from 'execa';
import type { Redactor } from '../../safety/redact';

export interface VerifyStep {
  name: 'install' | 'build' | 'test';
  command: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
  timedOut: boolean;
}

const TAIL = 12_000;

export interface CheckOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Extra environment (the project's secrets); the CI/colour variables below always win. */
  env?: Record<string, string>;
  /** Masks secrets in the captured output, which is stored and shown to agents. */
  redact?: Redactor;
}

/** Run one project command through a shell, capturing the tail of its output. */
export async function runCheck(
  cwd: string,
  name: VerifyStep['name'],
  command: string,
  opts: CheckOptions = {},
): Promise<VerifyStep> {
  const started = Date.now();
  const r = await execa(command, {
    cwd,
    shell: true,
    reject: false,
    all: true,
    timeout: opts.timeoutMs ?? 15 * 60_000,
    cancelSignal: opts.signal,
    env: { ...opts.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
    stdin: 'ignore',
  });
  const raw = String(r.all ?? '');
  const output = opts.redact ? opts.redact(raw) : raw;
  return {
    name,
    command,
    exitCode: r.exitCode ?? null,
    durationMs: Date.now() - started,
    output: output.length > TAIL ? `…${output.slice(-TAIL)}` : output,
    timedOut: !!r.timedOut,
  };
}

/**
 * Run the project's own install/build/test commands in the task worktree so
 * the pipeline doesn't rely on the Tester's word alone. Unconfigured or skipped
 * checks are explicitly recorded as `not_executed`.
 */
export async function runProjectChecks(
  cwd: string,
  commands: { install?: string | null; build?: string | null; test?: string | null },
  opts: CheckOptions = {},
): Promise<{ ok: boolean; steps: VerifyStep[]; results: CheckResultDto[] }> {
  const steps: VerifyStep[] = [];
  const results: CheckResultDto[] = [];
  let failedStep: VerifyStep['name'] | null = null;
  for (const name of ['install', 'build', 'test'] as const) {
    const command = commands[name]?.trim() || null;
    if (!command) {
      results.push({
        name,
        status: 'not_executed',
        command: null,
        exitCode: null,
        reason: 'No command configured',
      });
      continue;
    }
    if (failedStep) {
      results.push({
        name,
        status: 'not_executed',
        command,
        exitCode: null,
        reason: `Skipped because ${failedStep} failed`,
      });
      continue;
    }
    const step = await runCheck(cwd, name, command, opts);
    steps.push(step);
    const passed = step.exitCode === 0;
    results.push({
      name,
      status: passed ? 'passed' : 'failed',
      command,
      exitCode: step.exitCode,
      reason: step.timedOut ? 'Timed out' : null,
    });
    if (!passed) failedStep = name;
  }
  return { ok: failedStep === null, steps, results };
}

export function formatCheckSummary(results: CheckResultDto[]): string {
  return results
    .map((r) => {
      if (r.status === 'passed') return `- ${r.name}: PASSED (\`${r.command}\`)`;
      if (r.status === 'failed') {
        const suffix = [r.exitCode !== null ? `exit ${r.exitCode}` : null, r.reason]
          .filter(Boolean)
          .join(', ');
        return `- ${r.name}: FAILED (\`${r.command}\`${suffix ? `, ${suffix}` : ''})`;
      }
      return `- ${r.name}: NOT EXECUTED${r.reason ? ` (${r.reason})` : ''}`;
    })
    .join('\n');
}

export function formatChecks(steps: VerifyStep[]): string {
  return steps
    .map(
      (s) =>
        `$ ${s.command}\n(exit ${s.exitCode ?? '?'}${s.timedOut ? ', timed out' : ''}, ${Math.round(s.durationMs / 1000)}s)\n${s.output.trim()}`,
    )
    .join('\n\n');
}
