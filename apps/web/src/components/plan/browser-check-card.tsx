'use client';

import type { BrowserCheckDto, ScreenshotKind, TaskDto } from '@ai-harness/shared';
import { CheckCircle2, CircleSlash, Globe, XCircle } from 'lucide-react';
import { api } from '@/lib/api';
import { timeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';

function Shot({
  taskId,
  kind,
  at,
  alt,
}: {
  taskId: string;
  kind: ScreenshotKind;
  at: number;
  alt: string;
}) {
  const url = api.pipeline.screenshotUrl(taskId, kind, at);
  return (
    <figure className="min-w-0 space-y-1">
      <figcaption className="text-muted-foreground text-xs font-medium">
        {kind === 'before' ? 'Before' : 'After'}
      </figcaption>
      <a href={url} target="_blank" rel="noreferrer" title="Open full size">
        {/* A local daemon resource, so next/image's optimiser doesn't apply. */}
        <img src={url} alt={alt} className="w-full rounded-md border" loading="lazy" />
      </a>
    </figure>
  );
}

/** How the app looked before and after the task, side by side. Nothing without an "after". */
export function Screenshots({ task }: { task: TaskDto }) {
  const { browserCheck: after, browserBefore: before } = task.pipeline;
  if (!after || after.status === 'skipped' || !after.screenshot) return null;
  return (
    <div className="space-y-1.5" data-testid="screenshots">
      <div className={cn('grid gap-3', before?.screenshot && 'sm:grid-cols-2')}>
        {before?.screenshot && (
          <Shot taskId={task.id} kind="before" at={before.at} alt={`The app before ${task.key}`} />
        )}
        <Shot taskId={task.id} kind="after" at={after.at} alt={`The app after ${task.key}`} />
      </div>
      {before && !before.screenshot && before.reason && (
        <p className="text-muted-foreground text-xs">No “before” screenshot: {before.reason}</p>
      )}
    </div>
  );
}

const TITLE: Record<BrowserCheckDto['status'], string> = {
  passed: 'The app loaded without errors',
  failed: 'The app failed in the browser',
  skipped: 'Skipped',
};

/** The latest headless-browser check of the task's running app, with its screenshots. */
export function BrowserCheckCard({ task }: { task: TaskDto }) {
  const check = task.pipeline.browserCheck;
  if (!check) return null;
  return (
    <section className="space-y-2" data-testid="browser-check">
      <h3 className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium tracking-wide uppercase">
        <Globe className="size-3.5" /> Browser check
      </h3>
      <div className="space-y-2 rounded-lg border p-3">
        <p className="flex items-center gap-2 text-sm font-medium">
          {check.status === 'passed' ? (
            <CheckCircle2 className="text-success size-4" />
          ) : check.status === 'failed' ? (
            <XCircle className="text-destructive size-4" />
          ) : (
            <CircleSlash className="text-muted-foreground size-4" />
          )}
          {TITLE[check.status]}
          <span className="text-muted-foreground ml-auto text-xs font-normal">
            {timeAgo(check.at)}
          </span>
        </p>
        {check.status === 'skipped' ? (
          <p className="text-muted-foreground text-xs break-words whitespace-pre-wrap">
            {check.reason}
          </p>
        ) : (
          <>
            {check.url && (
              <p className="text-muted-foreground font-mono text-xs">
                {check.url}
                {check.httpStatus !== null && ` · HTTP ${check.httpStatus}`}
              </p>
            )}
            {check.errors.length > 0 && (
              <ul className="space-y-1">
                {check.errors.map((e, i) => (
                  <li
                    key={i}
                    className="bg-destructive/10 text-destructive rounded-md px-2 py-1.5 text-xs break-words whitespace-pre-wrap"
                  >
                    {e}
                  </li>
                ))}
              </ul>
            )}
            {check.consoleErrors.length > 0 && (
              <details className="text-xs">
                <summary className="text-muted-foreground cursor-pointer">
                  {check.consoleErrors.length} console error
                  {check.consoleErrors.length === 1 ? '' : 's'} (reported, not failing)
                </summary>
                <ul className="mt-1 space-y-1 font-mono">
                  {check.consoleErrors.map((e, i) => (
                    <li key={i} className="bg-muted/40 rounded px-2 py-1 break-words">
                      {e}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <Screenshots task={task} />
          </>
        )}
      </div>
    </section>
  );
}
