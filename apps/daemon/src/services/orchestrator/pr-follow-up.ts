import type { CiCheckDto, CiResultDto, PullRequestState, TaskStatus } from '@ai-harness/shared';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { projects, tasks } from '../../db/schema';
import type { AppError } from '../../http/errors';
import type { GithubService, PullRequestFeedback } from '../github';

/** Conclusions that count as green. */
const PASSING = new Set(['success', 'neutral', 'skipped']);
/** Conclusions the Fixer can do something about (not cancelled, stale or action_required). */
const FIXABLE = new Set(['failure', 'timed_out', 'startup_failure']);
/** With other checks still running, wait this long for them so one round covers every failure. */
const SETTLE_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
/** After this many polls without news, a pull request is read five times less often. */
const QUIET_POLLS = 30;

export function summarizeChecks(sha: string, checks: CiCheckDto[], at = Date.now()): CiResultDto {
  const status = !checks.length
    ? 'none'
    : checks.some((c) => FIXABLE.has(c.conclusion))
      ? 'failed'
      : checks.some((c) => c.conclusion === 'pending')
        ? 'pending'
        : checks.every((c) => PASSING.has(c.conclusion))
          ? 'passed'
          : 'failed';
  return { status, sha, checks, at };
}

/** Where trusted reviewers stand: each one's latest verdict counts. */
export function reviewDecision(feedback: PullRequestFeedback[]): PullRequestState['review'] {
  const latest = new Map<string, 'approved' | 'changes_requested'>();
  for (const f of feedback)
    if (f.trusted && f.verdict !== 'comment') latest.set(f.author, f.verdict);
  const all = [...latest.values()];
  return all.includes('changes_requested')
    ? 'changes_requested'
    : all.includes('approved')
      ? 'approved'
      : 'none';
}

/**
 * Review feedback to act on: from trusted people, not handled yet, and not settled by the same
 * person approving afterwards (comments sent along with an approval are optional by nature).
 */
export function openFeedback(
  feedback: PullRequestFeedback[],
  handled: string[],
): PullRequestFeedback[] {
  const approvedAt = new Map<string, number>();
  for (const f of feedback)
    if (f.trusted && f.verdict === 'approved') approvedAt.set(f.author, f.at);
  return feedback.filter(
    (f) =>
      f.trusted &&
      f.verdict !== 'approved' &&
      (f.body.trim() || f.verdict === 'changes_requested') &&
      !handled.includes(f.id) &&
      f.at > (approvedAt.get(f.author) ?? 0),
  );
}

const quote = (text: string, max: number) => {
  const s = text.trim();
  return (s.length > max ? `${s.slice(0, max)}\n… (truncated)` : s)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
};
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** What the Fixer reads (quoted, since other people wrote it) and a one-line summary. */
export function describeFeedback(
  failing: CiCheckDto[],
  comments: PullRequestFeedback[],
): { summary: string; text: string } {
  const summary = [
    failing.length
      ? `${plural(failing.length, 'failing check')} (${failing
          .map((c) => c.name)
          .slice(0, 3)
          .join(', ')}${failing.length > 3 ? '…' : ''})`
      : '',
    comments.length ? plural(comments.length, 'review comment') : '',
  ]
    .filter(Boolean)
    .join(' and ');
  const text = [
    ...comments.map(
      (c) =>
        `### Review comment by ${c.author}${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ''}` : ''}${c.verdict === 'changes_requested' ? ' (requested changes)' : ''}\n${quote(c.body || '(no text; see the other comments)', 3_000)}`,
    ),
    ...failing.map(
      (c) =>
        `### Failing check: ${c.name} (${c.conclusion})${c.url ? `\n${c.url}` : ''}\n${quote(c.details ?? '(GitHub reported no output)', 4_000)}`,
    ),
  ].join('\n\n');
  return { summary, text };
}

/** The slice of the orchestrator that acts on what happens to a pull request. */
export interface PullRequestActions {
  patchPullRequest(taskId: string, patch: Partial<PullRequestState>): void;
  /** Start a follow-up round; returns why it can't start yet, or null when it was taken care of. */
  followUpPullRequest(
    taskId: string,
    feedback: { summary: string; text: string; shas: string[]; comments: string[] },
  ): string | null;
  pullRequestEnded(taskId: string, state: 'merged' | 'closed'): Promise<void>;
}

export interface PullRequestFollowerDeps {
  db: Db;
  github: Pick<GithubService, 'connected' | 'pullRequest' | 'pullRequestFeedback' | 'ciChecks'>;
  actions: PullRequestActions;
  log: { warn: (o: unknown, m?: string) => void };
  /** Poll by itself (off in tests, which call poll()). */
  autoPoll?: boolean;
  pollMs?: number;
}

interface Watch {
  nextAt: number;
  quiet: number;
  failingSince: number | null;
}

/**
 * Follows the pull requests AI Harness opened: reads their state, checks and reviews from GitHub
 * about once a minute, and hands failures and review comments back to the pipeline. It never
 * merges, closes or comments on a pull request.
 */
export class PullRequestFollower {
  private readonly watches = new Map<string, Watch>();
  private readonly pollMs: number;
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private stopped = false;
  /** GitHub is rate limiting or unreachable: leave it alone until then. */
  private backoffUntil = 0;
  private failures = 0;

  constructor(private readonly d: PullRequestFollowerDeps) {
    this.pollMs = d.pollMs ?? 60_000;
  }

  start(): void {
    if (this.d.autoPoll === false) return;
    const loop = () => {
      if (this.stopped) return;
      void this.poll().finally(() => {
        if (this.stopped) return;
        this.timer = setTimeout(loop, this.pollMs);
        this.timer.unref();
      });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.polling;
  }

  /** Read every open pull request that is due. Concurrent calls share one pass. */
  poll(): Promise<void> {
    this.polling ??= this.pass().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async pass(): Promise<void> {
    if (!this.d.github.connected || Date.now() < this.backoffUntil) return;
    const open = this.openTasks();
    const ids = new Set(open.map((t) => t.id));
    for (const id of this.watches.keys()) if (!ids.has(id)) this.watches.delete(id);
    for (const { id } of open) {
      if (this.stopped) return;
      const w = this.watches.get(id) ?? { nextAt: 0, quiet: 0, failingSince: null };
      this.watches.set(id, w);
      if (w.nextAt > Date.now()) continue;
      try {
        const changed = await this.check(id, w);
        w.quiet = changed ? 0 : w.quiet + 1;
        // Half a poll of slack, so timer drift doesn't skip a turn.
        w.nextAt = Date.now() + this.pollMs * (w.quiet >= QUIET_POLLS ? 4.5 : 0.5);
        this.failures = 0;
      } catch (err) {
        const e = err as AppError;
        this.d.log.warn({ err: e.message, taskId: id }, 'could not read pull request');
        if (e.code === 'GITHUB_NOT_FOUND' || e.code === 'GITHUB_FORBIDDEN') {
          // Only this one: the repository or the token's access to it changed.
          this.d.actions.patchPullRequest(id, { error: e.message });
          w.nextAt = Date.now() + MAX_BACKOFF_MS;
          continue;
        }
        // Rate limit, expired login, network: GitHub as a whole. Try again later, quietly.
        this.failures++;
        const retryAt = (e.details as { retryAt?: number } | undefined)?.retryAt ?? 0;
        this.backoffUntil = Math.max(
          retryAt,
          Date.now() + Math.min(MAX_BACKOFF_MS, this.pollMs * 2 ** Math.min(this.failures, 10)),
        );
        return;
      }
    }
  }

  private openTasks() {
    return this.d.db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          sql`json_extract(${tasks.pipelineState}, '$.pr.state') = 'open'`,
          ne(tasks.status, 'CANCELLED'),
          isNull(projects.archivedAt),
        ),
      )
      .all();
  }

  private current(taskId: string): { status: TaskStatus; pr: PullRequestState } | null {
    const t = this.d.db
      .select({ status: tasks.status, s: tasks.pipelineState })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    return t?.s.pr ? { status: t.status as TaskStatus, pr: t.s.pr } : null;
  }

  /** Read one pull request and act on it. Returns whether anything changed. */
  private async check(taskId: string, w: Watch): Promise<boolean> {
    const before = this.current(taskId)?.pr;
    if (!before) return false;
    const { repo, number } = before;
    const live = await this.d.github.pullRequest(repo, number);
    if (live.state !== 'open') {
      await this.d.actions.pullRequestEnded(taskId, live.state);
      return true;
    }
    let error: string | null = null;
    let ci: CiResultDto | null = null;
    try {
      const known = before.ci?.sha === live.headSha ? before.ci.checks : [];
      ci = summarizeChecks(live.headSha, await this.d.github.ciChecks(repo, live.headSha, known));
    } catch (err) {
      // A token without access to checks can still follow the reviews.
      const e = err as AppError;
      if (e.code !== 'GITHUB_FORBIDDEN' && e.code !== 'GITHUB_NOT_FOUND') throw err;
      error = e.message;
    }
    const feedback = await this.d.github.pullRequestFeedback(repo, number);

    // Read again: the task may have moved on during the requests.
    const now = this.current(taskId);
    if (!now || now.pr.state !== 'open') return false;
    const { pr } = now;
    const next = {
      ci: sameChecks(pr.ci, ci) ? pr.ci : ci,
      review: reviewDecision(feedback),
      error,
    };

    const failing = ci?.checks.filter((c) => FIXABLE.has(c.conclusion)) ?? [];
    w.failingSince = failing.length ? (w.failingSince ?? Date.now()) : null;
    const settled =
      !ci?.checks.some((c) => c.conclusion === 'pending') ||
      Date.now() - (w.failingSince ?? Date.now()) >= SETTLE_MS;
    const newFailures = settled && !pr.handledShas.includes(live.headSha) ? failing : [];
    const comments = openFeedback(feedback, pr.handledComments);

    let waiting: string | null = null;
    let started = false;
    if (now.status === 'DONE' && (newFailures.length || comments.length)) {
      this.d.actions.patchPullRequest(taskId, next);
      waiting = this.d.actions.followUpPullRequest(taskId, {
        ...describeFeedback(newFailures, comments),
        shas: newFailures.length ? [live.headSha] : [],
        comments: comments.map((c) => c.id),
      });
      started = waiting === null;
    }
    const patch = { ...next, waiting };
    const changed =
      patch.ci !== pr.ci ||
      patch.review !== pr.review ||
      patch.error !== pr.error ||
      patch.waiting !== pr.waiting;
    if (changed) this.d.actions.patchPullRequest(taskId, patch);
    return changed || started;
  }
}

/** Same commit and check results (when they were read doesn't matter). */
function sameChecks(a: CiResultDto | null, b: CiResultDto | null): boolean {
  return JSON.stringify(a && { ...a, at: 0 }) === JSON.stringify(b && { ...b, at: 0 });
}
