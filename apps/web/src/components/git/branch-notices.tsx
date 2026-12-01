'use client';

import type { GitOverviewDto } from '@ai-harness/shared';
import { AlertTriangle } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useGitAction } from './use-git';

/** Ways the folder you're looking at and where agent work lands can drift apart. */
export type BranchNotice =
  | {
      /** The project folder has a different branch checked out than the one agents merge into. */
      kind: 'folder_elsewhere';
      current: string;
      working: string;
      /** Commits on the working branch that the checked-out branch doesn't have (null = unknown). */
      missing: number | null;
    }
  | {
      /** Finished tasks were merged into a branch that is no longer the working branch. */
      kind: 'work_elsewhere';
      branch: string;
      working: string;
      tasks: number;
      /** Commits on `branch` that the working branch doesn't have. */
      ahead: number;
    };

/** Derive the notices from the overview. Pure, so the rules are easy to read and test. */
export function branchNotices(o: GitOverviewDto): BranchNotice[] {
  const working = o.workingBranch;
  if (!working) return [];
  const local = (name: string) => o.branches.find((b) => b.kind === 'local' && b.name === name);
  const notices: BranchNotice[] = [];
  if (o.current && o.current !== working)
    notices.push({
      kind: 'folder_elsewhere',
      current: o.current,
      working,
      missing: local(o.current)?.behind ?? null,
    });
  for (const g of o.work) {
    if (g.branch === working || !g.exists) continue;
    const ahead = local(g.branch)?.ahead ?? 0;
    const tasks = g.tasks.filter((t) => t.state === 'merged').length;
    if (ahead > 0 && tasks > 0)
      notices.push({ kind: 'work_elsewhere', branch: g.branch, working, tasks, ahead });
  }
  return notices;
}

const commits = (n: number) => `${n} commit${n === 1 ? '' : 's'}`;
const tasksText = (n: number) => `${n} finished task${n === 1 ? '' : 's'}`;
const Mono = ({ children }: { children: string }) => <span className="font-mono">{children}</span>;

/** Warnings shown above the Git tab when agent work isn't where the folder is. */
export function BranchNotices({ overview: o }: { overview: GitOverviewDto }) {
  const action = useGitAction(o.projectId);
  const notices = branchNotices(o);
  if (!notices.length) return null;
  return (
    <div className="space-y-2">
      {notices.map((n) =>
        n.kind === 'folder_elsewhere' ? (
          <Alert key={n.kind} data-testid="git-notice-folder">
            <AlertTriangle className="text-amber-600 dark:text-amber-400" />
            <AlertTitle>
              Agents merge into <Mono>{n.working}</Mono>, but the folder is on{' '}
              <Mono>{n.current}</Mono>
            </AlertTitle>
            <AlertDescription>
              <p>
                Files in the project folder don’t include agent work
                {n.missing ? (
                  <>
                    {' '}
                    — <Mono>{n.working}</Mono> has {commits(n.missing)} that{' '}
                    <Mono>{n.current}</Mono> doesn’t
                  </>
                ) : null}
                .
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={action.isPending}
                  onClick={() =>
                    action.mutate({ run: () => api.git.checkout(o.projectId, n.working) })
                  }
                >
                  Switch folder to {n.working}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={action.isPending}
                  onClick={() =>
                    action.mutate({ run: () => api.git.setWorkingBranch(o.projectId, n.current) })
                  }
                >
                  Merge new work into {n.current} instead
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ) : (
          <Alert key={`${n.kind}:${n.branch}`} data-testid="git-notice-work">
            <AlertTriangle className="text-amber-600 dark:text-amber-400" />
            <AlertTitle>
              {tasksText(n.tasks)} merged into <Mono>{n.branch}</Mono>, not <Mono>{n.working}</Mono>
            </AlertTitle>
            <AlertDescription>
              <p>
                <Mono>{n.branch}</Mono> has {commits(n.ahead)} that <Mono>{n.working}</Mono>{' '}
                doesn’t, so new tasks won’t start from that work.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={action.isPending}
                  onClick={() =>
                    action.mutate({
                      run: () =>
                        api.git.merge(o.projectId, { source: n.branch, target: n.working }),
                    })
                  }
                >
                  Merge {n.branch} into {n.working}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ),
      )}
    </div>
  );
}
