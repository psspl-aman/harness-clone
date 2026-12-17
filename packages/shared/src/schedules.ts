import { z } from 'zod';
import { PRIORITIES, TASK_TYPES, type TaskStatus } from './enums';

// ─── Scheduled tasks (recurring work per project) ────────────────────────────

/** `task`: create a task from a template. `checks`: run the project's build and test commands. */
export const SCHEDULE_KINDS = ['task', 'checks'] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

/** What a `task` schedule creates each time. */
export const ScheduleTaskSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(8000).default(''),
  type: z.enum(TASK_TYPES).default('chore'),
  priority: z.enum(PRIORITIES).default('medium'),
});
export type ScheduleTask = z.infer<typeof ScheduleTaskSchema>;

const fields = {
  name: z.string().trim().min(1).max(80),
  /** Weekdays it runs on, as in `Date.getDay()` (0 = Sunday). All seven = every day. */
  days: z
    .array(z.number().int().min(0).max(6))
    .min(1, 'Pick at least one day')
    .max(7)
    .transform((d) => [...new Set(d)].sort((a, b) => a - b)),
  /** Local time on the machine running AI Harness, 24-hour `HH:MM`. */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a 24-hour time such as 09:00'),
  enabled: z.boolean(),
  /** Approve what it creates, so agents start on it without waiting for you. */
  autoApprove: z.boolean(),
};

export const ScheduleInputSchema = z
  .object({
    ...fields,
    kind: z.enum(SCHEDULE_KINDS),
    enabled: fields.enabled.default(true),
    autoApprove: fields.autoApprove.default(false),
    task: ScheduleTaskSchema.nullable().default(null),
  })
  .strict()
  .refine((v) => v.kind !== 'task' || v.task !== null, {
    path: ['task'],
    message: 'Say which task to create',
  });
export type ScheduleInput = z.input<typeof ScheduleInputSchema>;

/** The kind is fixed once created. */
export const ScheduleUpdateSchema = z
  .object({ ...fields, task: ScheduleTaskSchema })
  .partial()
  .strict();
export type ScheduleUpdate = z.input<typeof ScheduleUpdateSchema>;

export interface ScheduleResultDto {
  at: number;
  trigger: 'schedule' | 'manual';
  /**
   * `created`: a task was created. `passed` / `failed`: how the checks went.
   * `skipped`: the previous task is still open. `error`: it couldn't run.
   */
  status: 'created' | 'passed' | 'failed' | 'skipped' | 'error';
  message: string;
}

export interface ScheduleDto {
  id: string;
  projectId: string;
  name: string;
  kind: ScheduleKind;
  days: number[];
  time: string;
  enabled: boolean;
  autoApprove: boolean;
  task: ScheduleTask | null;
  /** Null while it's off. In the past when it's due but waiting (building paused, or queued). */
  nextRunAt: number | null;
  running: boolean;
  lastResult: ScheduleResultDto | null;
  /** The latest task it created, unless that was deleted. */
  lastTask: { id: string; key: string; title: string; status: TaskStatus } | null;
  createdAt: number;
  updatedAt: number;
}
