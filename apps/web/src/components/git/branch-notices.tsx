'use client';

import type { GitOverviewDto } from '@ai-harness/shared';
import { AlertTriangle, CloudOff } from 'lucide-react';
import type { ReactNode } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useGitAction } from './use-git';
import { useWorkingBranchSwitch } from './working-branch-switch';

/** Ways the folder you're looking at, where agent work lands, and the remote can drift apart. */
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
    }
  | {
      /** A branch holding merged agent work has commits its remote doesn't (or was never pushed). */
      kind: 'unpushed';
      branch: string;
      tasks: number;
      /** Commits not on the upstream; null = no upstream yet (never pushed). */
      ahead: number | null;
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
    const b = local(g.branch);
    const tasks = g.tasks.filter((t) => t.state === 'merged').length;
    if (!g.exists || !b || !tasks) continue;
    if (g.branch !== working && (b.ahead ?? 0) > 0)
      notices.push({ kind: 'work_elsewhere', branch: g.branch, working, tasks, ahead: b.ahead! });
    if (o.remotes.length && (!b.upstream || b.upstreamGone || (b.upstreamAhead ?? 0) > 0))
      notices.push({
        kind: 'unpushed',
        branch: g.branch,
        tasks,
        ahead: b.upstream && !b.upstreamGone ? b.upstreamAhead : null,
      });
  }
  return notices;
}

const commits = (n: number) => `${n} commit${n === 1 ? '' : 's'}`;
const tasksText = (n: number) => `${n} finished task${n === 1 ? '' : 's'}`;
const Mono = ({ children }: { children: string }) => <span className="font-mono">{children}</span>;
const keyOf = (n: BranchNotice) =>
  n.kind === 'folder_elsewhere' ? n.kind : `${n.kind}:${n.branch}`;

/** Warnings shown above the Git tab when agent work isn't where you'd expect it. */
export function BranchNotices({ overview: o }: { overview: GitOverviewDto }) {
  const action = useGitAction(o.projectId);
  const switcher = useWorkingBranchSwitch(o);
  const notices = branchNotices(o);
  if (!notices.length) return null;
  const act = (run: () => ReturnType<typeof api.git.fetch>) => action.mutate({ run });
  const busy = action.isPending;
  const remote = o.remotes[0]?.name ?? 'the remote';
  return (
    <div className="space-y-2">
      {switcher.dialog}
      {notices.map((n) => {
        switch (n.kind) {
          case 'folder_elsewhere':
            return (
              <Notice
                key={keyOf(n)}
                testId="git-notice-folder"
                title={
                  <>
                    Agents merge into <Mono>{n.working}</Mono>, but the folder is on{' '}
                    <Mono>{n.current}</Mono>
                  </>
                }
                body={
                  <>
                    Files in the project folder don’t include agent work
                    {n.missing ? (
                      <>
                        {' '}
                        — <Mono>{n.working}</Mono> has {commits(n.missing)} that{' '}
                        <Mono>{n.current}</Mono> doesn’t
                      </>
                    ) : null}
                    .
                  </>
                }
              >
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => act(() => api.git.checkout(o.projectId, n.working))}
                >
                  Switch folder to {n.working}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => switcher.request(n.current)}
                >
                  Merge new work into {n.current} instead
                </Button>
              </Notice>
            );
          case 'work_elsewhere':
            return (
              <Notice
                key={keyOf(n)}
                testId="git-notice-work"
                title={
                  <>
                    {tasksText(n.tasks)} merged into <Mono>{n.branch}</Mono>, not{' '}
                    <Mono>{n.working}</Mono>
                  </>
                }
                body={
                  <>
                    <Mono>{n.branch}</Mono> has {commits(n.ahead)} that <Mono>{n.working}</Mono>{' '}
                    doesn’t, so new tasks won’t start from that work.
                  </>
                }
              >
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    act(() => api.git.merge(o.projectId, { source: n.branch, target: n.working }))
                  }
                >
                  Merge {n.branch} into {n.working}
                </Button>
              </Notice>
            );
          case 'unpushed':
            return (
              <Notice
                key={keyOf(n)}
                testId="git-notice-unpushed"
                icon={<CloudOff className="text-sky-600 dark:text-sky-400" />}
                title={
                  <>
                    Agent work on <Mono>{n.branch}</Mono> is only on this machine
                  </>
                }
                body={
                  <>
                    {n.ahead === null ? (
                      <>
                        <Mono>{n.branch}</Mono> has never been pushed to {remote}
                      </>
                    ) : (
                      <>
                        <Mono>{n.branch}</Mono> has {commits(n.ahead)} that {remote} doesn’t
                      </>
                    )}{' '}
                    ({tasksText(n.tasks)}). Push it to back it up and share it.
                  </>
                }
              >
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => act(() => api.git.push(o.projectId, n.branch))}
                >
                  Push {n.branch}
                </Button>
              </Notice>
            );
        }
      })}
    </div>
  );
}

function Notice({
  testId,
  icon = <AlertTriangle className="text-amber-600 dark:text-amber-400" />,
  title,
  body,
  children,
}: {
  testId: string;
  icon?: ReactNode;
  title: ReactNode;
  body: ReactNode;
  children: ReactNode;
}) {
  return (
    <Alert data-testid={testId}>
      {icon}
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{body}</p>
        <div className="mt-2 flex flex-wrap gap-2">{children}</div>
      </AlertDescription>
    </Alert>
  );
}
