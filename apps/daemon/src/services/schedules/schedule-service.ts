import {
  ScheduleInputSchema,
  ScheduleUpdateSchema,
  Topics,
  type ScheduleDto,
  type ScheduleResultDto,
  type TaskDto,
  type TaskStatus,
} from '@ai-harness/shared';
import { and, asc, eq, isNull, lte } from 'drizzle-orm';
import { join } from 'node:path';
import type { Db } from '../../db/client';
import { projects, projectSettings, schedules, tasks } from '../../db/schema';
import type { EventBus } from '../../events/bus';
import { badRequest, conflict, notFound } from '../../http/errors';
import { newId } from '../../lib/id';
import type { Redactor } from '../../safety/redact';
import * as gitops from '../orchestrator/git-ops';
import { runProjectChecks, type VerifyStep } from '../orchestrator/verify';
import type { ProjectEnvProvider } from '../project-secrets';
import type { TaskService } from '../tasks';
import { nextSlot } from './next-slot';

type Row = typeof schedules.$inferSelect;
type Trigger = ScheduleResultDto['trigger'];
type Outcome = Pick<ScheduleResultDto, 'status' | 'message'> & { taskId?: string };

const CLOSED: TaskStatus[] = ['DONE', 'CANCELLED'];
const TICK_MS = 15_000;
const OUTPUT_IN_TASK = 4_000;

export interface ScheduleDeps {
  db: Db;
  bus: EventBus;
  tasks: TaskService;
  /** AI_HARNESS_HOME: checks run in a temporary worktree under it. */
  home: string;
  projectEnv: ProjectEnvProvider;
  redact: Redactor;
  log: { warn: (o: unknown, m?: string) => void };
  /** Look for due schedules on a timer (off in tests, which call tick()). */
  autoStart: boolean;
  now?: () => number;
}

/**
 * Recurring work per project: create a task from a template, or run the project's checks and
 * create a bug task when they fail.
 *
 * Each schedule stores its next slot. A due slot is moved on to the next future one before its
 * run starts, so a slot never runs twice and any number of slots missed while the daemon was
 * off become one run. Archived projects and projects with building paused are left due, and run
 * once when they're back.
 */
export class ScheduleService {
  private readonly running = new Map<string, { projectId: string; abort: AbortController }>();
  /** Checks run one at a time: each is a full install, build and test. */
  private checks: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly d: ScheduleDeps) {
    this.now = d.now ?? Date.now;
  }

  attach(): void {
    this.d.bus.subscribe((e) => {
      if (e.type === 'project.archived' || e.type === 'project.deleted')
        for (const r of this.running.values())
          if (r.projectId === e.payload.projectId) r.abort.abort();
      // The card shows the status of the task each schedule created last.
      if (e.type === 'task.status_changed') this.refresh(e.payload.projectId, e.payload.taskId);
      if (e.type === 'task.deleted') this.refresh(e.payload.projectId);
    });
  }

  start(): void {
    if (!this.d.autoStart) return;
    this.timer = setInterval(() => this.tick(), TICK_MS).unref();
    this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const r of this.running.values()) r.abort.abort();
    await this.checks;
  }

  /** Resolves once queued checks have finished (tests). */
  idle(): Promise<void> {
    return this.checks;
  }

  // ─── Schedules ─────────────────────────────────────────────────────────────

  list(projectId: string): ScheduleDto[] {
    return this.d.db
      .select()
      .from(schedules)
      .where(eq(schedules.projectId, projectId))
      .orderBy(asc(schedules.createdAt))
      .all()
      .map((r) => this.dto(r));
  }

  get(id: string): ScheduleDto {
    return this.dto(this.row(id));
  }

  create(projectId: string, raw: unknown): ScheduleDto {
    const v = ScheduleInputSchema.parse(raw);
    this.project(projectId);
    const id = newId('sch');
    this.d.db
      .insert(schedules)
      .values({
        ...v,
        id,
        projectId,
        task: v.kind === 'task' ? v.task : null,
        nextRunAt: v.enabled ? nextSlot(v.days, v.time, this.now()) : null,
      })
      .run();
    return this.emit(id);
  }

  update(id: string, raw: unknown): ScheduleDto {
    const r = this.row(id);
    const v = ScheduleUpdateSchema.parse(raw);
    if (v.task && r.kind !== 'task') throw badRequest('This schedule runs checks, not a task');
    const days = v.days ?? r.days;
    const time = v.time ?? r.time;
    const enabled = v.enabled ?? r.enabled;
    // Keep a slot that is already due unless when it runs changed.
    const sameTiming =
      enabled === r.enabled && time === r.time && days.join() === [...r.days].join();
    this.d.db
      .update(schedules)
      .set({
        ...v,
        ...(sameTiming ? {} : { nextRunAt: enabled ? nextSlot(days, time, this.now()) : null }),
      })
      .where(eq(schedules.id, id))
      .run();
    return this.emit(id);
  }

  /** Tasks it created stay; a run in progress is stopped. */
  remove(id: string): void {
    const r = this.row(id);
    this.d.db.delete(schedules).where(eq(schedules.id, id)).run();
    this.running.get(id)?.abort.abort();
    this.d.bus.emit('schedule.removed', { projectId: r.projectId, scheduleId: id }, [
      Topics.global,
      Topics.project(r.projectId),
    ]);
  }

  /** Run it now, whatever its time. Works while disabled or paused; its next slot stays. */
  runNow(id: string): ScheduleDto {
    const r = this.row(id);
    if (this.project(r.projectId).archivedAt)
      throw conflict('This project is archived — restore it to run its schedules');
    if (this.running.has(id)) throw conflict('This schedule is already running');
    this.enqueue(r, 'manual');
    return this.get(id);
  }

  // ─── Running ───────────────────────────────────────────────────────────────

  /** Start every schedule that is due. */
  tick(): void {
    if (this.stopped) return;
    for (const r of this.due()) if (!this.running.has(r.id)) this.enqueue(r, 'schedule');
  }

  private due(id?: string): Row[] {
    return this.d.db
      .select({ s: schedules, paused: projectSettings.pipelinePaused })
      .from(schedules)
      .innerJoin(projects, eq(projects.id, schedules.projectId))
      .leftJoin(projectSettings, eq(projectSettings.projectId, schedules.projectId))
      .where(
        and(
          eq(schedules.enabled, true),
          lte(schedules.nextRunAt, this.now()),
          isNull(projects.archivedAt),
          id ? eq(schedules.id, id) : undefined,
        ),
      )
      .orderBy(asc(schedules.nextRunAt))
      .all()
      .filter((x) => !x.paused)
      .map((x) => x.s);
  }

  private enqueue(r: Row, trigger: Trigger): void {
    const abort = new AbortController();
    this.running.set(r.id, { projectId: r.projectId, abort });
    const run = () =>
      this.execute(r.id, trigger, abort.signal)
        .catch((err) => this.d.log.warn({ err, scheduleId: r.id }, 'schedule run failed'))
        .finally(() => {
          this.running.delete(r.id);
          if (this.exists(r.id)) this.emit(r.id);
        });
    if (r.kind === 'checks') this.checks = this.checks.then(run);
    else void run();
    if (this.running.has(r.id)) this.emit(r.id);
  }

  private async execute(id: string, trigger: Trigger, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    if (trigger === 'schedule') {
      // Re-checked because it may have waited behind other checks: it could have been turned
      // off, edited or paused since. Moving the slot on first is what stops a second run.
      const r = this.due(id)[0];
      if (!r) return;
      this.d.db
        .update(schedules)
        .set({ nextRunAt: nextSlot(r.days, r.time, this.now()) })
        .where(eq(schedules.id, id))
        .run();
    }
    const r = this.row(id);
    let o: Outcome;
    try {
      o = r.kind === 'task' ? this.createTask(r) : await this.runChecks(r, signal);
    } catch (err) {
      o = { status: 'error', message: this.d.redact((err as Error).message).slice(0, 500) };
    }
    if (!this.exists(id)) return;
    if (signal.aborted) o = { status: 'error', message: 'Stopped before it finished' };
    this.d.db
      .update(schedules)
      .set({
        lastResult: { at: this.now(), trigger, status: o.status, message: o.message },
        ...(o.taskId ? { lastTaskId: o.taskId } : {}),
      })
      .where(eq(schedules.id, id))
      .run();
    if (!signal.aborted) this.notify(r, o);
  }

  private createTask(r: Row): Outcome {
    const open = this.openTask(r);
    if (open) return { status: 'skipped', message: `${open.key} from the last run is still open` };
    const v = r.task!;
    const t = this.addTask(r, {
      title: v.title,
      description: `${v.description || v.title}\n\n---\nCreated by the schedule “${r.name}”.`,
      type: v.type,
      priority: v.priority,
      acceptanceCriteria: [],
    });
    return {
      status: 'created',
      message: `${t.key} created${r.autoApprove ? ' and approved' : ' as a draft'}`,
      taskId: t.id,
    };
  }

  private async runChecks(r: Row, signal: AbortSignal): Promise<Outcome> {
    const p = this.project(r.projectId);
    if (!p.commands.build?.trim() && !p.commands.test?.trim())
      return {
        status: 'error',
        message: 'No build or test command is set (Overview → Commands)',
      };
    const branch = p.workingBranch ?? p.defaultBranch ?? 'HEAD';
    const commit = await gitops.revParse(p.localPath, branch);
    if (!commit)
      return {
        status: 'error',
        message: `Nothing is committed on ${branch} yet, so there is nothing to check`,
      };

    // Never in the project folder: it may have uncommitted work, or be on another branch.
    const path = join(this.d.home, 'worktrees', r.projectId, `schedule-${r.id}`);
    let steps: VerifyStep[];
    try {
      await gitops.addDetachedWorktree(p.localPath, path, commit);
      steps = (
        await runProjectChecks(path, p.commands, {
          signal,
          env: this.d.projectEnv(r.projectId, 'checks'),
          redact: this.d.redact,
        })
      ).steps;
    } finally {
      await gitops.discardWorktree(p.localPath, path);
    }
    if (signal.aborted) return { status: 'error', message: 'Stopped before it finished' };
    const failed = steps.find((s) => s.exitCode !== 0);
    if (!failed)
      return {
        status: 'passed',
        message: `${steps.map((s) => s.name).join(', ')} passed on ${branch}`,
      };
    const how = failed.timedOut ? 'timed out' : `exited with code ${failed.exitCode ?? '?'}`;
    // Installing depends on the network and this machine, so it says little about the code.
    if (failed.name === 'install')
      return {
        status: 'error',
        message: `Couldn’t install dependencies, so nothing was checked: ${lastLine(failed) || how}`,
      };
    const open = this.openTask(r);
    if (open)
      return {
        status: 'failed',
        message: `The ${failed.name} command ${how}; ${open.key} is still open`,
      };

    const command = this.d.redact(failed.command);
    const t = this.addTask(r, {
      title: `Fix the failing ${failed.name} on ${branch}`.slice(0, 160),
      description: [
        `The schedule “${r.name}” ran the project's checks on \`${branch}\` (${commit.slice(0, 7)}) and the ${failed.name} command ${how}.`,
        `\`\`\`\n$ ${command}\n${failed.output.trim().slice(-OUTPUT_IN_TASK).replaceAll('```', "'''")}\n\`\`\``,
        'Find the root cause and fix it. Don’t skip or weaken tests to make it pass.',
      ].join('\n\n'),
      type: 'bug',
      priority: 'high',
      acceptanceCriteria: [`\`${command.slice(0, 280)}\` succeeds`, 'The other checks still pass'],
    });
    return {
      status: 'failed',
      message: `The ${failed.name} command ${how}; ${t.key} created${r.autoApprove ? ' and approved' : ' as a draft'}`,
      taskId: t.id,
    };
  }

  private addTask(r: Row, v: Parameters<TaskService['createScheduled']>[1]): TaskDto {
    const t = this.d.tasks.createScheduled(r.projectId, v);
    if (!r.autoApprove) return t;
    return this.d.tasks.approve(t.id, {
      reason: `Approved automatically (schedule “${r.name}”)`,
      actor: 'schedule',
    });
  }

  /** The last task this schedule created, while it still needs work: no second one until then. */
  private openTask(r: Row) {
    const t = this.lastTask(r);
    return t && !CLOSED.includes(t.status) ? t : null;
  }

  private lastTask(r: Row): ScheduleDto['lastTask'] {
    if (!r.lastTaskId) return null;
    return (
      this.d.db
        .select({ id: tasks.id, key: tasks.key, title: tasks.title, status: tasks.status })
        .from(tasks)
        .where(eq(tasks.id, r.lastTaskId))
        .get() ?? null
    );
  }

  private notify(r: Row, o: Outcome): void {
    if (o.status === 'passed' || o.status === 'skipped') return;
    this.d.bus.emit(
      'notification',
      {
        level: o.status === 'created' ? 'info' : 'warning',
        title:
          o.status === 'created'
            ? `Schedule “${r.name}” ran`
            : o.status === 'failed'
              ? `Schedule “${r.name}”: checks failed`
              : `Schedule “${r.name}” couldn’t run`,
        message: o.message,
        projectId: r.projectId,
        ...(o.taskId ? { taskId: o.taskId } : {}),
      },
      [Topics.global, Topics.project(r.projectId)],
    );
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  /** Re-send schedules whose created task changed (all of the project's without `taskId`). */
  private refresh(projectId: string, taskId?: string): void {
    const rows = this.d.db
      .select({ id: schedules.id })
      .from(schedules)
      .where(
        and(
          eq(schedules.projectId, projectId),
          taskId ? eq(schedules.lastTaskId, taskId) : undefined,
        ),
      )
      .all();
    for (const r of rows) this.emit(r.id);
  }

  private exists(id: string): boolean {
    return !!this.d.db
      .select({ id: schedules.id })
      .from(schedules)
      .where(eq(schedules.id, id))
      .get();
  }

  private row(id: string): Row {
    const r = this.d.db.select().from(schedules).where(eq(schedules.id, id)).get();
    if (!r) throw notFound('Schedule');
    return r;
  }

  private project(id: string) {
    const p = this.d.db.select().from(projects).where(eq(projects.id, id)).get();
    if (!p) throw notFound('Project');
    return p;
  }

  private dto(r: Row): ScheduleDto {
    return {
      id: r.id,
      projectId: r.projectId,
      name: r.name,
      kind: r.kind,
      days: r.days,
      time: r.time,
      enabled: r.enabled,
      autoApprove: r.autoApprove,
      task: r.task ?? null,
      nextRunAt: r.nextRunAt,
      running: this.running.has(r.id),
      lastResult: r.lastResult ?? null,
      lastTask: this.lastTask(r),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  private emit(id: string): ScheduleDto {
    const dto = this.get(id);
    this.d.bus.emit('schedule.updated', { schedule: dto }, [
      Topics.global,
      Topics.project(dto.projectId),
    ]);
    return dto;
  }
}

const lastLine = (s: VerifyStep) => s.output.trim().split('\n').at(-1)?.trim().slice(0, 300) ?? '';
