'use client';

import type { CiResultDto } from '@ai-harness/shared';
import {
  CheckCircle2,
  CircleDashed,
  CircleSlash,
  Clock,
  ExternalLink,
  XCircle,
} from 'lucide-react';
import { timeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';

const PASSING = new Set(['success', 'neutral', 'skipped']);

const HEADLINE: Record<CiResultDto['status'], string> = {
  passed: 'CI passed on GitHub',
  failed: 'CI failed on GitHub',
  timeout: 'CI didn’t finish in time',
  none: 'No CI checks on this branch',
};

/** The latest CI gate result for the task branch, check by check. */
export function CiResultCard({ ci }: { ci: CiResultDto }) {
  return (
    <section className="space-y-2" data-testid="ci-result">
      <h3 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">CI</h3>
      <div className="space-y-2 rounded-lg border p-3">
        <p className="flex items-center gap-2 text-sm font-medium">
          {ci.status === 'passed' ? (
            <CheckCircle2 className="text-success size-4" />
          ) : ci.status === 'failed' ? (
            <XCircle className="text-destructive size-4" />
          ) : ci.status === 'timeout' ? (
            <Clock className="text-warning size-4" />
          ) : (
            <CircleSlash className="text-muted-foreground size-4" />
          )}
          {HEADLINE[ci.status]}
          <span className="text-muted-foreground ml-auto text-xs font-normal">
            <span className="font-mono">{ci.sha.slice(0, 7)}</span> · {timeAgo(ci.at)}
          </span>
        </p>
        {ci.status === 'none' && (
          <p className="text-muted-foreground text-xs">
            Nothing reported checks for this commit, so it merged without waiting.
          </p>
        )}
        {ci.checks.length > 0 && (
          <ul className="space-y-1">
            {ci.checks.map((c, i) => {
              const pending = c.conclusion === 'pending';
              const ok = PASSING.has(c.conclusion);
              return (
                <li key={i} className="space-y-1 text-xs">
                  <p className="flex items-center gap-1.5">
                    {pending ? (
                      <CircleDashed className="text-muted-foreground size-3.5" />
                    ) : ok ? (
                      <CheckCircle2 className="text-success size-3.5" />
                    ) : (
                      <XCircle className="text-destructive size-3.5" />
                    )}
                    <span className="font-medium">{c.name}</span>
                    <span
                      className={cn('text-muted-foreground', !ok && !pending && 'text-destructive')}
                    >
                      {c.conclusion}
                    </span>
                    {c.url && (
                      <a
                        href={c.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-primary ml-auto inline-flex items-center gap-0.5 hover:underline"
                      >
                        Open <ExternalLink className="size-3" />
                      </a>
                    )}
                  </p>
                  {c.details && (
                    <pre className="bg-muted/40 max-h-40 overflow-auto rounded-md px-2 py-1.5 font-mono text-[11px] whitespace-pre-wrap">
                      {c.details}
                    </pre>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
