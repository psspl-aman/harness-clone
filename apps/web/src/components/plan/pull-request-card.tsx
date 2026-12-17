'use client';

import type { CiCheckDto, PullRequestDto } from '@ai-harness/shared';
import {
  CheckCircle2,
  CircleDashed,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  XCircle,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

const PASSING = new Set(['success', 'neutral', 'skipped']);

const STATE = {
  open: { label: 'Open', icon: GitPullRequest, cls: 'text-primary' },
  merged: { label: 'Merged', icon: GitMerge, cls: 'text-success' },
  closed: { label: 'Closed', icon: GitPullRequestClosed, cls: 'text-destructive' },
} as const;

const REVIEW = {
  none: 'No review yet',
  approved: 'Approved',
  changes_requested: 'Changes requested',
} as const;

function checksLabel(pr: PullRequestDto): string {
  if (!pr.ci) return pr.error ? 'Checks unknown' : 'Reading checks…';
  const { status, checks } = pr.ci;
  const bad = checks.filter((c) => c.conclusion !== 'pending' && !PASSING.has(c.conclusion)).length;
  return status === 'none'
    ? 'No checks'
    : status === 'pending'
      ? 'Checks running'
      : status === 'passed'
        ? 'Checks passed'
        : `${bad} of ${checks.length} check${checks.length === 1 ? '' : 's'} failed`;
}

function CheckRow({ check }: { check: CiCheckDto }) {
  const pending = check.conclusion === 'pending';
  const ok = PASSING.has(check.conclusion);
  return (
    <li className="space-y-1">
      <p className="flex items-center gap-1.5">
        {pending ? (
          <CircleDashed className="text-muted-foreground size-3.5 shrink-0" />
        ) : ok ? (
          <CheckCircle2 className="text-success size-3.5 shrink-0" />
        ) : (
          <XCircle className="text-destructive size-3.5 shrink-0" />
        )}
        <span className="min-w-0 truncate font-medium">{check.name}</span>
        <span className="text-muted-foreground">{check.conclusion.replace(/_/g, ' ')}</span>
        {check.url && (
          <a
            href={check.url}
            target="_blank"
            rel="noreferrer"
            className="text-primary ml-auto inline-flex items-center gap-0.5 hover:underline"
          >
            Open <ExternalLink className="size-3" />
          </a>
        )}
      </p>
      {check.details && (
        <pre className="bg-muted/40 max-h-40 overflow-auto rounded-md px-2 py-1.5 font-mono text-[11px] whitespace-pre-wrap">
          {check.details}
        </pre>
      )}
    </li>
  );
}

/** The task's pull request on GitHub: state, checks, review, and what is being done about them. */
export function PullRequestCard({ pr }: { pr: PullRequestDto }) {
  const s = STATE[pr.state];
  const checks = pr.ci?.checks ?? [];
  return (
    <section
      className="space-y-2 rounded-lg border p-3 text-xs"
      aria-label="Pull request"
      data-testid="pull-request"
    >
      <div className="flex flex-wrap items-center gap-2">
        <s.icon className={cn('size-4', s.cls)} />
        <a
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-sm font-medium hover:underline"
        >
          Pull request #{pr.number} <ExternalLink className="size-3" />
        </a>
        <Badge variant="outline" className={cn('text-[10px]', s.cls)}>
          {s.label}
        </Badge>
        {pr.state === 'open' && (
          <span className="text-muted-foreground">
            <span className={cn(pr.ci?.status === 'failed' && 'text-destructive')}>
              {checksLabel(pr)}
            </span>{' '}
            ·{' '}
            <span className={cn(pr.review === 'changes_requested' && 'text-warning')}>
              {REVIEW[pr.review]}
            </span>
          </span>
        )}
      </div>
      {pr.feedback && (
        <p className="text-muted-foreground">
          Latest follow-up: {pr.feedback}
          {pr.updates > 0 && ` · updated ${pr.updates} time${pr.updates === 1 ? '' : 's'}`}
        </p>
      )}
      {pr.waiting && pr.state === 'open' && (
        <p className="text-warning">Follow-up not started: {pr.waiting}</p>
      )}
      {pr.error && pr.state === 'open' && <p className="text-destructive">{pr.error}</p>}
      {pr.state === 'open' && checks.length > 0 && (
        <details>
          <summary className="text-muted-foreground cursor-pointer">
            {checks.length} check{checks.length === 1 ? '' : 's'}
          </summary>
          <ul className="mt-2 space-y-1.5">
            {checks.map((c, i) => (
              <CheckRow key={i} check={c} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
