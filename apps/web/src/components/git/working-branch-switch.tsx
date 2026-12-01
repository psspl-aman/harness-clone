'use client';

import type { GitActionResultDto, GitOverviewDto } from '@ai-harness/shared';
import { GitMerge } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { api } from '@/lib/api';
import { useGitAction } from './use-git';

/** What changing the working branch to `target` would leave behind on the current one. */
export interface LeftBehind {
  from: string;
  target: string;
  /** Commits on the current working branch that `target` doesn't have. */
  commits: number;
  /** Finished tasks merged into the current working branch. */
  tasks: number;
}

/** Null when nothing would be left behind (or there's no working branch yet). Pure. */
export function leftBehind(o: GitOverviewDto, target: string): LeftBehind | null {
  const from = o.workingBranch;
  if (!from || from === target) return null;
  // Branch ahead/behind counts are relative to the working branch.
  const commits = o.branches.find((b) => b.kind === 'local' && b.name === target)?.behind ?? 0;
  const tasks =
    o.work.find((g) => g.branch === from)?.tasks.filter((t) => t.state === 'merged').length ?? 0;
  return commits > 0 && tasks > 0 ? { from, target, commits, tasks } : null;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Change the working branch, first offering to bring finished agent work over when the
 * current working branch has some the new one lacks. Returns `request(branch)` and the
 * dialog to render.
 */
export function useWorkingBranchSwitch(o: GitOverviewDto): {
  request: (branch: string) => void;
  dialog: ReactNode;
} {
  const action = useGitAction(o.projectId);
  const [pending, setPending] = useState<LeftBehind | null>(null);
  const id = o.projectId;
  const switchTo = (branch: string) =>
    action.mutate({ run: () => api.git.setWorkingBranch(id, branch) });
  const carryOver = (l: LeftBehind) =>
    action.mutate({
      run: async (): Promise<GitActionResultDto> => {
        // A failed merge (conflict, uncommitted files) stops here: the working branch stays.
        await api.git.merge(id, { source: l.from, target: l.target });
        const r = await api.git.setWorkingBranch(id, l.target);
        return { ...r, message: `Brought ${l.from} into ${l.target}; agents now use ${l.target}` };
      },
    });
  const close = () => setPending(null);

  return {
    request: (branch) => {
      if (branch === o.workingBranch) return;
      const l = leftBehind(o, branch);
      if (l) setPending(l);
      else switchTo(branch);
    },
    dialog: (
      <Dialog open={pending !== null} onOpenChange={(open) => !open && close()}>
        {pending && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                Bring agent work over to <span className="font-mono">{pending.target}</span>?
              </DialogTitle>
              <DialogDescription>
                <span className="font-mono">{pending.from}</span> has{' '}
                {plural(pending.commits, 'commit')} from {plural(pending.tasks, 'finished task')}{' '}
                that <span className="font-mono">{pending.target}</span> doesn’t. New tasks start
                from the working branch, so without it they won’t see that work.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="gap-2 sm:justify-between">
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={action.isPending}
                  onClick={() => {
                    switchTo(pending.target);
                    close();
                  }}
                >
                  Switch without it
                </Button>
                <Button
                  disabled={action.isPending}
                  onClick={() => {
                    carryOver(pending);
                    close();
                  }}
                >
                  <GitMerge /> Bring it over and switch
                </Button>
              </div>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    ),
  };
}
