'use client';

import type { TaskDto } from '@ai-harness/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2, Undo2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { api, ApiClientError, qk } from '@/lib/api';
import { timeAgo } from '@/lib/format';

/**
 * For a merged task: undo it on its branch with a revert commit (after confirming) and, by
 * default, reopen it for another go. Once reverted, says so. Nothing renders otherwise.
 */
export function RevertTask({ task }: { task: TaskDto }) {
  const [open, setOpen] = useState(false);
  const [reopen, setReopen] = useState(true);
  const board = useQuery({
    queryKey: qk.board(task.projectId),
    queryFn: () => api.board.get(task.projectId),
    enabled: open,
  });
  const revert = useMutation({
    mutationFn: () => api.pipeline.revert(task.id, reopen),
    // Success is announced by the daemon's own notification.
    onSuccess: () => setOpen(false),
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
        <Undo2 className="size-3.5 shrink-0" />
        <span>
          Reverted on <span className="font-mono">{r.branch}</span> (
          <span className="font-mono">{r.commit.slice(0, 7)}</span>) {timeAgo(r.at)}
          {task.status === 'DRAFT' && ' · edit it, then approve it to build it again'}
        </span>
      </p>
    );
  if (!task.pipeline.revertible) return null;
  const builtOnIt = (board.data?.tasks ?? []).filter(
    (t) => t.dependsOn.includes(task.id) && t.status === 'DONE' && !t.pipeline.reverted,
  );
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setReopen(true);
          setOpen(true);
        }}
      >
        <Undo2 /> Revert
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Revert {task.key}: {task.title}?
            </DialogTitle>
            <DialogDescription>
              Adds a commit that undoes this task’s changes on its branch; the history stays. If
              later work changed the same lines, nothing is changed and you’ll be told why.
            </DialogDescription>
          </DialogHeader>
          {builtOnIt.length > 0 && (
            <p className="border-warning/30 bg-warning/10 rounded-lg border p-3 text-sm">
              {builtOnIt.map((t) => t.key).join(', ')} {builtOnIt.length > 1 ? 'were' : 'was'} built
              on this task and {builtOnIt.length > 1 ? 'stay' : 'stays'} merged. Check that your
              project still works afterwards.
            </p>
          )}
          <Label className="flex items-start gap-2 font-normal">
            <Checkbox
              className="mt-0.5"
              checked={reopen}
              onCheckedChange={(v) => setReopen(v === true)}
            />
            <span className="space-y-1">
              <span className="block">Reopen the task so I can edit and rebuild it</span>
              <span className="text-muted-foreground block text-xs">
                It becomes a draft again. Agents start over only after you approve it.
              </span>
            </span>
          </Label>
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
