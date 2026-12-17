'use client';

import {
  PRIORITIES,
  TASK_TYPES,
  type Priority,
  type ProjectDetail,
  type ScheduleDto,
  type ScheduleInput,
  type ScheduleKind,
  type TaskType,
} from '@ai-harness/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  CircleSlash,
  ListPlus,
  Loader2,
  Pencil,
  Play,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { TaskStatusBadge } from '@/components/plan/badges';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useNow } from '@/hooks/use-now';
import { api, ApiClientError, qk } from '@/lib/api';
import { timeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';

const errMsg = (e: unknown) => (e instanceof ApiClientError ? e.message : String(e));

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];
/** Monday first, with the `Date.getDay()` number the daemon stores. */
const DAYS = [
  { n: 1, short: 'Mon', long: 'Monday' },
  { n: 2, short: 'Tue', long: 'Tuesday' },
  { n: 3, short: 'Wed', long: 'Wednesday' },
  { n: 4, short: 'Thu', long: 'Thursday' },
  { n: 5, short: 'Fri', long: 'Friday' },
  { n: 6, short: 'Sat', long: 'Saturday' },
  { n: 0, short: 'Sun', long: 'Sunday' },
];
const same = (a: number[], b: number[]) => a.length === b.length && b.every((d) => a.includes(d));

function describeWhen(days: number[], time: string): string {
  const chosen = DAYS.filter((d) => days.includes(d.n));
  const when = same(days, EVERY_DAY)
    ? 'Every day'
    : same(days, WEEKDAYS)
      ? 'Weekdays'
      : chosen.length === 1
        ? `Every ${chosen[0]!.long}`
        : chosen.map((d) => d.short).join(', ');
  return `${when} at ${time}`;
}

const fmtNext = (ts: number) =>
  new Date(ts).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

const PRESETS: ScheduleInput[] = [
  {
    name: 'Weekly dependency update',
    kind: 'task',
    days: [1],
    time: '09:00',
    task: {
      title: 'Update dependencies',
      description:
        'Update dependencies to their latest compatible versions (minor and patch). Fix anything the updates break, and leave major upgrades out, listing them in the task report.',
      type: 'chore',
      priority: 'low',
    },
  },
  { name: 'Nightly checks', kind: 'checks', days: EVERY_DAY, time: '02:00' },
  {
    name: 'Weekly documentation review',
    kind: 'task',
    days: [5],
    time: '16:00',
    task: {
      title: 'Bring the documentation up to date',
      description:
        'Compare the README and other docs with the current code. Correct what is out of date and document what is missing.',
      type: 'docs',
      priority: 'low',
    },
  },
];

const RESULT = {
  created: { icon: ListPlus, cls: 'text-primary' },
  passed: { icon: CheckCircle2, cls: 'text-success' },
  failed: { icon: XCircle, cls: 'text-destructive' },
  skipped: { icon: CircleSlash, cls: 'text-muted-foreground' },
  error: { icon: AlertTriangle, cls: 'text-warning' },
} as const;

function ScheduleDialog({
  projectId,
  schedule,
  onClose,
}: {
  projectId: string;
  /** Null creates a new one. */
  schedule: ScheduleDto | null;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<ScheduleKind>(schedule?.kind ?? 'task');
  const [name, setName] = useState(schedule?.name ?? '');
  const [days, setDays] = useState(schedule?.days ?? [1]);
  const [time, setTime] = useState(schedule?.time ?? '09:00');
  const [autoApprove, setAutoApprove] = useState(schedule?.autoApprove ?? false);
  const [title, setTitle] = useState(schedule?.task?.title ?? '');
  const [description, setDescription] = useState(schedule?.task?.description ?? '');
  const [type, setType] = useState<TaskType>(schedule?.task?.type ?? 'chore');
  const [priority, setPriority] = useState<Priority>(schedule?.task?.priority ?? 'medium');

  const save = useMutation({
    mutationFn: () => {
      const common = {
        name: name.trim() || (kind === 'task' ? title.trim().slice(0, 80) : 'Scheduled checks'),
        days,
        time,
        autoApprove,
        ...(kind === 'task' ? { task: { title, description, type, priority } } : {}),
      };
      return schedule
        ? api.schedules.update(schedule.id, common)
        : api.schedules.create(projectId, { ...common, kind });
    },
    onSuccess: () => {
      toast.success(schedule ? 'Schedule saved' : 'Schedule added');
      onClose();
    },
    onError: (e) => toast.error('Couldn’t save the schedule', { description: errMsg(e) }),
  });
  const valid = days.length > 0 && !!time && (kind === 'checks' || !!title.trim());
  const toggle = (n: number) =>
    setDays((d) => (d.includes(n) ? d.filter((x) => x !== n) : [...d, n]));

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{schedule ? 'Edit schedule' : 'Add a schedule'}</DialogTitle>
          <DialogDescription>
            Runs at a time on this computer. If AI Harness is off then, it runs once when it’s back.
          </DialogDescription>
        </DialogHeader>
        <form
          id="schedule-form"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid && !save.isPending) save.mutate();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="sch-kind">What it does</Label>
            <Select
              value={kind}
              onValueChange={(v) => setKind(v as ScheduleKind)}
              disabled={!!schedule}
            >
              <SelectTrigger id="sch-kind" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="task">Create a task</SelectItem>
                <SelectItem value="checks">Run the build and tests</SelectItem>
              </SelectContent>
            </Select>
            {kind === 'checks' && (
              <p className="text-muted-foreground text-xs">
                Uses the commands from Overview → Commands on the last commit of your working
                branch, in a separate copy. A failure becomes a bug task with the output.
              </p>
            )}
          </div>

          {kind === 'task' && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="sch-title">Task title</Label>
                <Input
                  id="sch-title"
                  value={title}
                  maxLength={160}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Update dependencies"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sch-desc">Task description</Label>
                <Textarea
                  id="sch-desc"
                  value={description}
                  maxLength={8000}
                  rows={4}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What the agent should do each time"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="sch-type">Type</Label>
                  <Select value={type} onValueChange={(v) => setType(v as TaskType)}>
                    <SelectTrigger id="sch-type" className="w-full capitalize">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TASK_TYPES.map((x) => (
                        <SelectItem key={x} value={x} className="capitalize">
                          {x}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="sch-priority">Priority</Label>
                  <Select value={priority} onValueChange={(v) => setPriority(v as Priority)}>
                    <SelectTrigger id="sch-priority" className="w-full capitalize">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PRIORITIES.map((x) => (
                        <SelectItem key={x} value={x} className="capitalize">
                          {x}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </>
          )}

          <fieldset className="space-y-2">
            <legend className="mb-1.5 text-sm font-medium">When</legend>
            <div className="flex flex-wrap items-center gap-1.5">
              {DAYS.map((d) => (
                <Button
                  key={d.n}
                  type="button"
                  size="sm"
                  variant={days.includes(d.n) ? 'default' : 'outline'}
                  aria-pressed={days.includes(d.n)}
                  aria-label={d.long}
                  onClick={() => toggle(d.n)}
                  className="px-2.5"
                >
                  {d.short}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="sch-time" className="font-normal">
                at
              </Label>
              <Input
                id="sch-time"
                aria-label="Time"
                type="time"
                value={time}
                onChange={(e) => setTime(e.target.value)}
                className="w-32"
              />
              <Button type="button" size="sm" variant="ghost" onClick={() => setDays(EVERY_DAY)}>
                Every day
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setDays(WEEKDAYS)}>
                Weekdays
              </Button>
            </div>
            {!days.length && <p className="text-destructive text-xs">Pick at least one day.</p>}
          </fieldset>

          <div className="space-y-1.5">
            <Label htmlFor="sch-name">Name (optional)</Label>
            <Input
              id="sch-name"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              placeholder={kind === 'task' ? title || 'Same as the task' : 'Scheduled checks'}
            />
          </div>

          <label className="flex items-start gap-2.5 text-sm">
            <Switch
              checked={autoApprove}
              onCheckedChange={setAutoApprove}
              aria-label="Approve automatically"
              className="mt-0.5"
            />
            <span>
              Approve automatically
              <span className="text-muted-foreground block text-xs">
                Agents start on the task right away. Off: it waits as a draft for you.
              </span>
            </span>
          </label>
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="schedule-form" disabled={!valid || save.isPending}>
            {save.isPending && <Loader2 className="animate-spin" />}
            {schedule ? 'Save' : 'Add schedule'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ScheduleRow({
  s,
  paused,
  onEdit,
  onOpenTask,
}: {
  s: ScheduleDto;
  paused: boolean;
  onEdit: () => void;
  onOpenTask: (taskId: string) => void;
}) {
  const now = useNow(30_000);
  const [confirm, setConfirm] = useState(false);
  const fail = (title: string) => (e: unknown) => toast.error(title, { description: errMsg(e) });
  const run = useMutation({
    mutationFn: () => api.schedules.run(s.id),
    onError: fail('Couldn’t run it'),
  });
  const enable = useMutation({
    mutationFn: (enabled: boolean) => api.schedules.update(s.id, { enabled }),
    onError: fail('Couldn’t change the schedule'),
  });
  const remove = useMutation({
    mutationFn: () => api.schedules.remove(s.id),
    onError: fail('Couldn’t delete the schedule'),
  });
  const r = s.lastResult;
  const Icon = r && RESULT[r.status].icon;
  const next = s.running
    ? 'Running now…'
    : s.nextRunAt === null
      ? 'Off'
      : s.nextRunAt > now
        ? `Next: ${fmtNext(s.nextRunAt)}`
        : paused
          ? 'Due — waiting until you resume building'
          : 'Due now';
  return (
    <li className="flex flex-wrap items-start gap-3 p-3" data-testid="schedule">
      <Switch
        checked={s.enabled}
        disabled={enable.isPending}
        onCheckedChange={(v) => enable.mutate(v)}
        aria-label={`${s.name} on`}
        className="mt-0.5"
      />
      <div className={cn('min-w-0 flex-1 space-y-1', !s.enabled && 'opacity-70')}>
        <p className="text-sm font-medium break-words">{s.name}</p>
        <p className="text-muted-foreground text-xs">
          {describeWhen(s.days, s.time)} ·{' '}
          {s.kind === 'checks' ? 'runs the build and tests' : 'creates a task'}
          {s.autoApprove && ', approved automatically'}
        </p>
        <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
          {s.running && <Loader2 className="size-3 animate-spin" />}
          {next}
        </p>
        {r && Icon && (
          <p className="flex items-start gap-1.5 text-xs">
            <Icon className={cn('mt-px size-3.5 shrink-0', RESULT[r.status].cls)} />
            <span className="min-w-0 break-words">
              {r.message} <span className="text-muted-foreground">· {timeAgo(r.at, now)}</span>
            </span>
          </p>
        )}
        {s.lastTask && (
          <button
            type="button"
            className="hover:text-primary flex max-w-full items-center gap-2 text-left text-xs"
            onClick={() => onOpenTask(s.lastTask!.id)}
          >
            <span className="font-mono">{s.lastTask.key}</span>
            <span className="truncate underline underline-offset-2">{s.lastTask.title}</span>
            <TaskStatusBadge status={s.lastTask.status} />
          </button>
        )}
      </div>
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="outline"
          onClick={() => run.mutate()}
          disabled={s.running || run.isPending}
        >
          <Play /> Run now
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-8"
          aria-label={`Edit ${s.name}`}
          onClick={onEdit}
        >
          <Pencil />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-8"
          aria-label={`Delete ${s.name}`}
          onClick={() => setConfirm(true)}
        >
          <Trash2 />
        </Button>
      </div>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete “{s.name}”?</DialogTitle>
            <DialogDescription>
              It won’t run any more. Tasks it already created stay.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              Keep it
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                setConfirm(false);
                remove.mutate();
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}

/** Recurring work of the project: tasks created on a timetable, and scheduled checks. */
export function SchedulesCard({
  project,
  onOpenTask,
}: {
  project: ProjectDetail;
  onOpenTask: (taskId: string) => void;
}) {
  const list = useQuery({
    queryKey: qk.schedules(project.id),
    queryFn: () => api.schedules.list(project.id),
  });
  // The header's Pause building button updates this one live.
  const pipeline = useQuery({
    queryKey: qk.pipeline(project.id),
    queryFn: () => api.pipeline.status(project.id),
  });
  const [editing, setEditing] = useState<ScheduleDto | 'new' | null>(null);
  const add = useMutation({
    mutationFn: (v: ScheduleInput) => api.schedules.create(project.id, v),
    onSuccess: (s) => toast.success(`${s.name} added`),
    onError: (e) => toast.error('Couldn’t add it', { description: errMsg(e) }),
  });
  const items = list.data ?? [];
  const canCheck = !!(project.commands.build || project.commands.test);
  const presets = PRESETS.filter((p) => !items.some((s) => s.name === p.name));
  return (
    <Card className="gap-4 shadow-xs" data-testid="schedules">
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-base">
            <CalendarClock className="size-4" /> Schedules
          </CardTitle>
          <CardDescription>
            Work that repeats: create a task, or run the build and tests and turn a failure into a
            bug task.
          </CardDescription>
        </div>
        <Button size="sm" variant="outline" onClick={() => setEditing('new')}>
          <Plus /> Add schedule
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {list.isError && (
          <p className="text-destructive text-sm">Couldn’t load schedules: {errMsg(list.error)}</p>
        )}
        {list.isSuccess && !items.length && (
          <p className="text-muted-foreground text-sm">Nothing is scheduled yet.</p>
        )}
        {items.length > 0 && (
          <ul className="divide-y rounded-lg border" aria-label="Schedules">
            {items.map((s) => (
              <ScheduleRow
                key={s.id}
                s={s}
                paused={pipeline.data?.paused ?? project.pipeline.paused}
                onEdit={() => setEditing(s)}
                onOpenTask={onOpenTask}
              />
            ))}
          </ul>
        )}
        {list.isSuccess && presets.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground text-xs">Quick add:</span>
            {presets.map((p) => {
              const blocked = p.kind === 'checks' && !canCheck;
              return (
                <Button
                  key={p.name}
                  size="sm"
                  variant="secondary"
                  disabled={blocked || add.isPending}
                  title={
                    blocked
                      ? 'Set a build or test command under Commands first'
                      : describeWhen(p.days, p.time)
                  }
                  onClick={() => add.mutate(p)}
                >
                  <Plus /> {p.name}
                </Button>
              );
            })}
          </div>
        )}
      </CardContent>
      {editing && (
        <ScheduleDialog
          projectId={project.id}
          schedule={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </Card>
  );
}
