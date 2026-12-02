'use client';

import type { TaskDto } from '@ai-harness/shared';
import { useMutation } from '@tanstack/react-query';
import { Loader2, Undo2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { api, ApiClientError } from '@/lib/api';
import { timeAgo } from '@/lib/format';

/**
 * For a merged task: undo it on its branch with a revert commit (after confirming), or say
 * that it already was. Nothing renders for tasks that can't be reverted here.
 */
export function RevertTask({ task }: { task: TaskDto }) {
  const [open, setOpen] = useState(false);
  const revert = useMutation({
    mutationFn: () => api.pipeline.task(task.id, 'revert'),
    onSuccess: () => {
      setOpen(false);
      toast.success(`${task.key} reverted`);
    },
    onError: (e) =>
      toast.error('Couldn’t revert', {
        description: e instanceof ApiClientError ? e.message : String(e),
      }),
  });
  const r = task.pipeline.reverted;
  if (r)
    return (
      <p
        className="text-muted-foreground flex items-center gap-1.5 text-xs"
        data-testid="task-reverted"
      >
        <Undo2 className="size-3.5" /> Reverted on <span className="font-mono">{r.branch}</span> (
        <span className="font-mono">{r.commit.slice(0, 7)}</span>) {timeAgo(r.at)}
      </p>
    );
  if (!task.pipeline.revertible) return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Undo2 /> Revert
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Revert {task.key}: {task.title}?
            </DialogTitle>
            <DialogDescription>
              Adds a commit that undoes this task’s changes on its branch. The history stays, so you
              can bring it back later. If later work changed the same lines, nothing is changed and
              you’ll be told why.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => revert.mutate()} disabled={revert.isPending}>
              {revert.isPending ? <Loader2 className="animate-spin" /> : <Undo2 />} Revert task
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
