'use client';

import type { BrowserCheckDto } from '@ai-harness/shared';
import { CheckCircle2, CircleSlash, Globe, XCircle } from 'lucide-react';
import { api } from '@/lib/api';
import { timeAgo } from '@/lib/format';

/** The latest headless-browser check of the task's running app, with its screenshot. */
export function BrowserCheckCard({ taskId, check }: { taskId: string; check: BrowserCheckDto }) {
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
          {check.status === 'passed'
            ? 'The app loaded without errors'
            : check.status === 'failed'
              ? 'The app failed in the browser'
              : 'Skipped'}
          <span className="text-muted-foreground ml-auto text-xs font-normal">
            {timeAgo(check.at)}
          </span>
        </p>
        {check.status === 'skipped' ? (
          <p className="text-muted-foreground text-xs">{check.reason}</p>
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
            {check.screenshot && (
              // A local daemon resource, so next/image's optimiser doesn't apply.
              <img
                src={api.pipeline.browserScreenshotUrl(taskId, check.at)}
                alt="Screenshot of the app in the browser check"
                className="w-full rounded-md border"
                loading="lazy"
              />
            )}
          </>
        )}
      </div>
    </section>
  );
}
