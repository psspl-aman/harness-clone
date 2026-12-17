import {
  ACTIVE_STATUSES,
  DocOutputSchema,
  RequestChangesInputSchema,
  ReviewOutputSchema,
  RevertTaskInputSchema,
  resolveRouting,
  ROLE_LABELS,
  routingRuleFor,
  SteerInputSchema,
  TestOutputSchema,
  Topics,
  type AgentRole,
  type CheckResultDto,
  type Effort,
  type AgentRunResultDto,
  type BrowserCheckDto,
  type CheckpointDto,
  type DocOutput,
  type FixSource,
  type PermissionProfile,
  type PipelineState,
  type PipelineStatusDto,
  type PullRequestState,
  type ReviewDto,
  type ReviewOutput,
  type ReviewScope,
  type RoutingRule,
  type ScreenshotKind,
  type RunSummaryDto,
  type TaskDiffDto,
  type TaskReportDto,
  type TaskStatus,
  type TaskStatusChangeDto,
  type TaskType,
  type TestResultDto,
} from '@ai-harness/shared';
import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ZodType } from 'zod';
import type { Db } from '../../db/client';
import {
  agentRuns,
  checkpoints,
  documents,
  memoryEntries,
  projects,
  projectSettings,
  reviewComments,
  reviews,
  taskDependencies,
  tasks,
  testResults,
  usageRecords,
} from '../../db/schema';
import type { EngineRegistry } from '../../engines/registry';
import type { EventBus } from '../../events/bus';
import { AppError, conflict, notFound } from '../../http/errors';
import { newId } from '../../lib/id';
import type { GithubService } from '../github';
import { extractJson } from '../planner/parse';
import type { RunRecorder } from '../runs';
import { screenshotPath } from '../screenshots';
import type { MemoryService } from '../memory';
import type { SettingsService } from '../settings';
import type { TaskService } from '../tasks';
import { checkBefore, discardNewChanges, failedAlready, restoreSources } from './before-check';
import { formatBrowserCheck, notAWebPage, type BrowserChecker } from './browser-check';
import * as gitops from './git-ops';
import {
  conflictPrompt,
  developerPrompt,
  documenterPrompt,
  fixerPrompt,
  parseSubtasksDone,
  reviewerPrompt,
  testerPrompt,
  testReviewerPrompt,
  type FixInput,
  type RoleContext,
} from './prompts';
import {
  checkTestsCatchChange,
  formatTestsCatchChange,
  isTestPath,
  type TestsCatchChangeResult,
} from './tests-catch-change';
import { formatCheckSummary, formatChecks, runProjectChecks, type CheckOptions } from './verify';
import { brokenPipelines, detectPipelines, pipelineNotes } from '../deploy-pipelines';
import type { ProjectEnvProvider } from '../project-secrets';
import type { Redactor } from '../../safety/redact';

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const STEP_TIMEOUT_MS = 45 * 60_000;
/** Task types with no behaviour of their own to test, so their tests aren't reviewed. */
const NO_TEST_REVIEW_TYPES: ReadonlySet<TaskType> = new Set(['docs', 'chore']);
const MAX_JSON_ATTEMPTS = 3;
/** Automatic resumes of an auth-paused task before it waits for the user. */
const MAX_AUTH_RESUMES = 2;
const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 } as const;

interface Driver {
  projectId: string;
  controller: AbortController;
  /** Controller of the engine run in flight (aborted to steer). */
  runController: AbortController | null;
  steering: boolean;
  promise: Promise<void>;
}

interface RoleOutcome<T> {
  result: AgentRunResultDto;
  runId: string;
  value: T | null;
  invalid: string[] | null;
}

export interface OrchestratorDeps {
  db: Db;
  bus: EventBus;
  tasks: TaskService;
  engines: EngineRegistry;
  runs: RunRecorder;
  settings: SettingsService;
  memory: MemoryService;
  github: GithubService;
  home: string;
  log: {
    info: (o: unknown, m?: string) => void;
    warn: (o: unknown, m?: string) => void;
    error: (o: unknown, m?: string) => void;
  };
  /** The project's secrets for install/build/test checks. */
  projectEnv?: ProjectEnvProvider;
  /** Masks secrets in check output before it is stored or shown to agents. */
  redact?: Redactor;
  /**
   * Push a branch to the project's remote (a normal push, never forced). Used to publish the
   * working branch after a merge when auto-push is on; without it, auto-push is skipped.
   */
  publish?: (projectId: string, branch: string) => Promise<void>;
  /** Opens the running app in a headless browser after tests pass; without it, skipped. */
  browserCheck?: BrowserChecker;
  /** Run the scheduler automatically (off in tests, which call tick()). */
  autoStart?: boolean;
  tickMs?: number;
}

/**
 * Pipeline orchestrator: schedules approved tasks (dependencies, per-project
 * concurrency) and drives each one through Develop → Review → Test →
 * (Fix loop) → Document → merge, in its own git worktree. All state lives in
 * the database, so a restart resumes every task at its current step.
 */
export class Orchestrator {
  private readonly drivers = new Map<string, Driver>();
  private readonly mergeLocks = new Map<string, Promise<unknown>>();
  private ticking: Promise<void> | null = null;
  private tickAgain = false;
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private stopped = false;
  private handoff: {
    prepareRun(taskId: string, role: AgentRole, engineId: string, cwd: string): string;
  } | null = null;

  constructor(private readonly d: OrchestratorDeps) {}

  private redact(s: string): string {
    return this.d.redact ? this.d.redact(s) : s;
  }

  /** Options for running the project's own commands: its secrets in, secrets masked out. */
  private checkOptions(projectId: string, signal: AbortSignal): CheckOptions {
    return { signal, env: this.d.projectEnv?.(projectId, 'checks'), redact: this.d.redact };
  }

  /** Handoff notes written before each agent run (see HandoffService). */
  setHandoff(h: NonNullable<Orchestrator['handoff']>): void {
    this.handoff = h;
  }

  start(): void {
    // Nothing is running right after boot: clear stale "active run" markers, and
    // checkpoint runs cut off by the shutdown/crash so their CLI session continues.
    this.checkpointInterrupted(
      this.d.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.status, [...ACTIVE_STATUSES]))
        .all()
        .map((t) => t.id),
      'Interrupted by a daemon restart',
    );
    if (this.d.autoStart === false) return;
    this.d.bus.subscribe((e) => {
      if (
        e.type === 'task.status_changed' ||
        e.type === 'settings.updated' ||
        e.type === 'plan.updated'
      )
        this.schedule();
    });
    const loop = () => {
      if (this.stopped) return;
      void this.tick().finally(() => {
        this.timer = setTimeout(loop, this.d.tickMs ?? 3000);
        this.timer.unref();
      });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    for (const d of this.drivers.values()) d.controller.abort();
    await Promise.allSettled([...this.drivers.values()].map((d) => d.promise));
    await this.ticking;
  }

  /**
   * Stop a project's running agents (it was archived or is being deleted). Each task keeps
   * its step and a checkpoint, so it continues where it stopped once the project is back.
   */
  async suspendProject(projectId: string): Promise<void> {
    const mine = [...this.drivers].filter(([, d]) => d.projectId === projectId);
    if (!mine.length) return;
    for (const [, d] of mine) d.controller.abort();
    await Promise.allSettled(mine.map(([, d]) => d.promise));
    this.checkpointInterrupted(
      mine.map(([id]) => id),
      'Interrupted because the project was archived',
    );
    this.emitStatus(projectId);
  }

  /** Clear "active run" markers and checkpoint each task's cut-off run so its session continues. */
  private checkpointInterrupted(taskIds: string[], reason: string) {
    for (const id of taskIds) {
      const t = this.d.db
        .select({ s: tasks.pipelineState })
        .from(tasks)
        .where(eq(tasks.id, id))
        .get();
      if (!t) continue;
      const last = this.d.db
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(eq(agentRuns.taskId, id))
        .orderBy(desc(agentRuns.startedAt))
        .get();
      const hint = !t.s.resumeHint && last ? this.restartHint(id, last.id, reason) : null;
      if (!t.s.activeRunId && !hint) continue;
      this.d.db
        .update(tasks)
        .set({
          pipelineState: {
            ...t.s,
            activeRole: null,
            activeEngine: null,
            activeRunId: null,
            ...(hint ? { resumeHint: hint } : {}),
          },
        })
        .where(eq(tasks.id, id))
        .run();
    }
  }

  /** Archived projects: nothing of theirs is scheduled, resumed or recovered. */
  private archivedProjectIds(): Set<string> {
    return new Set(
      this.d.db
        .select({ id: projects.id })
        .from(projects)
        .where(isNotNull(projects.archivedAt))
        .all()
        .map((r) => r.id),
    );
  }

  private schedule() {
    if (this.stopped || this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.tick();
    }, 100);
  }

  // ─── Scheduler ─────────────────────────────────────────────────────────────

  /** Promote, recover and start work. Re-entrant calls coalesce. */
  async tick(): Promise<void> {
    if (this.ticking) {
      this.tickAgain = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      do {
        this.tickAgain = false;
        const archived = this.archivedProjectIds();
        const projectIds = this.d.db
          .selectDistinct({ id: tasks.projectId })
          .from(tasks)
          .where(inArray(tasks.status, ['APPROVED', 'BLOCKED', 'QUEUED', ...ACTIVE_STATUSES]))
          .all()
          .map((r) => r.id)
          .filter((id) => !archived.has(id));
        await this.resumePaused();
        for (const pid of projectIds) {
          try {
            // A paused project keeps approved tasks as they are (no promotion churn).
            if (!this.projectConfig(pid).paused) this.promote(pid);
            this.recover(pid);
            this.startQueued(pid);
          } catch (err) {
            this.d.log.error({ err, projectId: pid }, 'scheduler tick failed');
          }
        }
      } while (this.tickAgain && !this.stopped);
    })().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  /** Wait until no task is running and nothing more can start (tests, shutdown). */
  async idle(timeoutMs = 60_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      await this.tick();
      if (!this.drivers.size) return;
      if (Date.now() > end) throw new Error('orchestrator did not become idle');
      await Promise.race([
        Promise.allSettled([...this.drivers.values()].map((d) => d.promise)),
        new Promise((r) => setTimeout(r, 200)),
      ]);
    }
  }

  private promote(projectId: string) {
    const candidates = this.d.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), inArray(tasks.status, ['APPROVED', 'BLOCKED'])))
      .all()
      .filter((t) => !t.pipelineState.blockedBy);
    if (!candidates.length) return;
    const all = new Map(
      this.d.db
        .select({ id: tasks.id, key: tasks.key, status: tasks.status })
        .from(tasks)
        .where(eq(tasks.projectId, projectId))
        .all()
        .map((t) => [t.id, t]),
    );
    for (const t of candidates) {
      const deps = this.d.db
        .select({ d: taskDependencies.dependsOnTaskId })
        .from(taskDependencies)
        .where(eq(taskDependencies.taskId, t.id))
        .all()
        .map((r) => all.get(r.d))
        .filter((x) => !!x);
      // A cancelled dependency was dropped from the plan, so it no longer gates its dependents.
      const pending = deps.filter((x) => x.status !== 'DONE' && x.status !== 'CANCELLED');
      if (!pending.length) {
        this.d.tasks.transition(t.id, 'QUEUED', 'Ready to build', 'orchestrator');
        continue;
      }
      const broken = pending.filter((x) => x.status === 'FAILED');
      const reason = broken.length
        ? `Dependency ${broken.map((x) => x.key).join(', ')} ${broken.length > 1 ? 'have' : 'has'} failed`
        : `Waiting for ${pending.map((x) => x.key).join(', ')}`;
      if (t.status === 'APPROVED') this.d.tasks.transition(t.id, 'BLOCKED', reason, 'orchestrator');
      else if (t.statusReason !== reason) {
        this.d.db.update(tasks).set({ statusReason: reason }).where(eq(tasks.id, t.id)).run();
        this.d.tasks.touch(t.id);
      }
    }
  }

  /** After a restart, active tasks have no driver: resume them at their current step. */
  private recover(projectId: string) {
    const orphans = this.d.db
      .select({ id: tasks.id, key: tasks.key, status: tasks.status })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), inArray(tasks.status, [...ACTIVE_STATUSES])))
      .all()
      .filter((t) => !this.drivers.has(t.id));
    for (const t of orphans) {
      this.d.log.info({ taskId: t.id, status: t.status }, 'resuming task at its current step');
      this.startDriver(t.id, projectId);
    }
  }

  private startQueued(projectId: string) {
    const cfg = this.projectConfig(projectId);
    if (cfg.paused) return;
    const running = [...this.drivers.values()].filter((d) => d.projectId === projectId).length;
    let free = cfg.maxTasks - running;
    if (free <= 0) return;
    const queued = this.d.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.status, 'QUEUED')))
      .orderBy(asc(tasks.orderIndex))
      .all()
      .sort(
        (a, b) =>
          PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.orderIndex - b.orderIndex,
      );
    // Soft monthly budget: don't start new tasks once the project is over its cap (running tasks
    // finish their current step). Already-running work isn't interrupted.
    const budget = this.budgetFor(projectId);
    if (budget !== null && queued.length) {
      const spent = this.monthToDateCostUsd(projectId);
      if (spent >= budget) {
        const reason = `Monthly budget reached ($${spent.toFixed(2)} of $${budget.toFixed(2)}) — raise it in project settings to continue`;
        for (const t of queued) {
          if (t.statusReason !== reason) {
            this.d.db.update(tasks).set({ statusReason: reason }).where(eq(tasks.id, t.id)).run();
            this.d.tasks.touch(t.id);
          }
        }
        return;
      }
    }
    for (const t of queued) {
      if (free <= 0) break;
      const engine = this.safeEngine(this.engineFor(t, this.roleFor('IN_DEVELOPMENT', t)));
      if (
        engine?.authStatus === 'QUOTA_EXHAUSTED' &&
        engine.resetAt &&
        engine.resetAt > Date.now() &&
        !this.fallbackFor(t.projectId, engine.id)
      ) {
        const reason = `Waiting for ${engine.displayName}'s usage window (resets ${new Date(engine.resetAt).toLocaleTimeString()})`;
        if (t.statusReason !== reason) {
          this.d.db.update(tasks).set({ statusReason: reason }).where(eq(tasks.id, t.id)).run();
          this.d.tasks.touch(t.id);
        }
        continue;
      }
      free--;
      this.d.tasks.transition(
        t.id,
        'IN_DEVELOPMENT',
        'Picked up by the orchestrator',
        'orchestrator',
      );
      this.d.db
        .update(tasks)
        .set({ startedAt: t.startedAt ?? Date.now() })
        .where(eq(tasks.id, t.id))
        .run();
      this.startDriver(t.id, projectId);
    }
    this.emitStatus(projectId);
  }

  private startDriver(taskId: string, projectId: string) {
    if (this.drivers.has(taskId) || this.stopped) return;
    const driver: Driver = {
      projectId,
      controller: new AbortController(),
      runController: null,
      steering: false,
      promise: Promise.resolve(),
    };
    this.drivers.set(taskId, driver);
    driver.promise = this.drive(taskId, driver)
      .catch((err: Error) => {
        this.d.log.error({ err, taskId }, 'pipeline crashed');
        if (!driver.controller.signal.aborted)
          this.failTask(taskId, this.row(taskId).status, `Pipeline error: ${err.message}`);
      })
      .finally(() => {
        this.drivers.delete(taskId);
        // Emit: the task's final status update went out while this role was still set, so
        // without a fresh task.updated clients keep showing e.g. "Documenting" on a DONE task.
        this.patchState(taskId, { activeRole: null, activeEngine: null, activeRunId: null });
        this.emitStatus(projectId);
        this.schedule();
      });
  }

  private async drive(taskId: string, driver: Driver): Promise<void> {
    const signal = driver.controller.signal;
    while (!signal.aborted && !this.stopped) {
      const task = this.row(taskId);
      switch (task.status) {
        case 'IN_DEVELOPMENT':
          await this.develop(task, driver);
          break;
        case 'IN_REVIEW':
          await this.review(task, driver);
          break;
        case 'IN_TESTING':
          await this.test(task, driver);
          break;
        case 'FIXING':
          await this.fix(task, driver);
          break;
        case 'DOCUMENTING':
          await this.document(task, driver);
          break;
        default:
          return;
      }
      if (this.row(taskId).status === task.status && !signal.aborted) return; // step stopped without progressing
    }
  }

  // ─── Steps ─────────────────────────────────────────────────────────────────

  private async develop(task: TaskRow, driver: Driver) {
    const project = this.project(task.projectId);
    const working = project.workingBranch ?? project.defaultBranch ?? 'main';
    const conflictOf = task.pipelineState.conflictOf
      ? this.row(task.pipelineState.conflictOf)
      : null;
    const branch = task.branchName ?? gitops.slugBranch(task.key, task.title);
    const path = task.worktreePath ?? join(this.d.home, 'worktrees', task.projectId, task.key);
    const base = conflictOf?.branchName ?? working;
    const { baseCommit } = await gitops.ensureWorktree(project.localPath, path, branch, base);
    // Pull-request mode: dependencies may be finished but not merged yet.
    const depBranches = this.dependencyRows(task.id)
      .map((d) => d.branchName)
      .filter((b): b is string => !!b);
    const unmerged: string[] = [];
    for (const b of depBranches)
      if (
        (await gitops.branchExists(project.localPath, b)) &&
        !(await gitops.isAncestor(project.localPath, b, working))
      )
        unmerged.push(b);
    if (unmerged.length) await gitops.mergeBranchesInto(path, unmerged);
    this.d.db
      .update(tasks)
      .set({ branchName: branch, worktreePath: path, baseBranch: working })
      .where(eq(tasks.id, task.id))
      .run();
    this.patchState(task.id, { baseCommit: task.pipelineState.baseCommit ?? baseCommit });

    const ctx = this.context(this.row(task.id), project);
    const prompt = conflictOf
      ? conflictPrompt(
          ctx,
          { key: conflictOf.key, title: conflictOf.title },
          task.pipelineState.conflictFiles ?? [],
        )
      : task.origin === 'error'
        ? fixerPrompt(ctx, { source: 'error' })
        : developerPrompt(ctx);
    const role = this.roleFor('IN_DEVELOPMENT', task);
    const out = await this.runRole(task, driver, role, prompt, path, 'full', null, true);
    if (!out) return;
    // LITE routing: skip Review/Test/Document/checks and go straight to merge.
    if (this.isLite(task)) return this.mergeLite(task.id);
    this.advance(task.id, 'IN_REVIEW', 'Implementation committed');
  }

  /**
   * LITE pipeline (complexity routing): the implementation is committed; merge it
   * without Review/Test/Document. The merge is still gated on "require my review"
   * when that is on, so a human can approve or request changes before it lands.
   */
  private async mergeLite(taskId: string): Promise<void> {
    this.patchState(taskId, { lastError: null, quotaProbe: 0, authResumes: 0 }, false);
    const task = this.row(taskId);
    if (this.projectConfig(task.projectId).requireHumanReview) {
      this.patchState(taskId, { awaitingMergeReview: true });
      this.d.tasks.transition(
        taskId,
        'NEEDS_HUMAN',
        'Ready to merge — review the changes and approve the merge',
        'orchestrator',
      );
      this.notify(
        task,
        'info',
        `${task.key} is ready for your review`,
        'Approve the merge or request changes.',
      );
      return;
    }
    await this.finalize(taskId);
  }

  private async review(task: TaskRow, driver: Driver) {
    const project = this.project(task.projectId);
    const d = await this.taskDiff(task, project);
    const devSummary = this.lastRunSummary(task.id, ['developer', 'fixer']);
    const withheld = await gitops.withheldSecrets(task.worktreePath!);
    const out = await this.runRole(
      task,
      driver,
      'reviewer',
      reviewerPrompt(this.context(task, project), d, devSummary, withheld),
      task.worktreePath!,
      'readonly',
      ReviewOutputSchema,
    );
    if (!out) return;
    const r = out.value!;
    const reviewId = this.saveReview(task.id, out.runId, 'agent', r);
    this.patchState(task.id, { lastReviewId: reviewId });
    if (r.verdict === 'APPROVE') {
      this.advance(task.id, 'IN_TESTING', 'Review approved');
    } else {
      this.patchState(task.id, { fixSource: 'review' });
      this.advance(
        task.id,
        'FIXING',
        `Review requested changes (${r.comments.length} comment${r.comments.length === 1 ? '' : 's'})`,
      );
      this.notify(task, 'warning', `Review requested changes on ${task.key}`, r.summary);
    }
  }

  private async test(task: TaskRow, driver: Driver) {
    const project = this.project(task.projectId);
    const cfg = this.projectConfig(task.projectId);
    const reviewTests = cfg.reviewTests && !NO_TEST_REVIEW_TYPES.has(task.type);
    // The daemon died while the old sources were swapped in for the "before" screenshot.
    if (task.pipelineState.sourcesAt) {
      await restoreSources(task.worktreePath!, task.pipelineState.sourcesAt);
      this.patchState(task.id, { sourcesAt: null }, false);
    }
    // Resuming after a restart or pause during the test review: the tests already passed
    // every check at this exact commit, so go straight back to reviewing them.
    const head = await gitops.revParse(task.worktreePath!, 'HEAD');
    if (reviewTests && head && task.pipelineState.testsPassedAt === head) {
      await this.reviewTests(task, driver, project);
      return;
    }
    const d = await this.taskDiff(task, project);
    const out = await this.runRole(
      task,
      driver,
      'tester',
      testerPrompt(this.context(task, project), d),
      task.worktreePath!,
      'full',
      TestOutputSchema,
      true,
    );
    if (!out) return;
    const agent = out.value!;
    const signal = driver.controller.signal;
    const checkOpts = this.checkOptions(task.projectId, signal);
    const checks = await runProjectChecks(task.worktreePath!, project.commands, checkOpts);
    if (signal.aborted) return;
    // The project's CI/CD YAML must still parse: a task that breaks it goes back for a fix.
    const broken = brokenPipelines(project.localPath, task.worktreePath!);
    const ranChecks = checks.steps.length > 0;
    const checksPassed =
      agent.passed && agent.buildPassed !== false && (!ranChecks || checks.ok) && !broken.length;
    const browser = checksPassed
      ? await this.checkInBrowser(task, project, d.base ?? task.pipelineState.baseCommit, signal)
      : null;
    if (signal.aborted) return;
    const browserFailed = browser?.status === 'failed';
    const passed = checksPassed && !browserFailed;
    // Only worth asking whether the tests catch the change once they pass at all.
    const failBefore: TestsCatchChangeResult | null =
      passed && cfg.checkTestsFailWithoutChange
        ? await checkTestsCatchChange(
            {
              worktree: task.worktreePath!,
              baseCommit: d.base ?? task.pipelineState.baseCommit,
              testCommand: project.commands.test,
              taskType: task.type,
            },
            checkOpts,
          )
        : null;
    if (signal.aborted) return;
    const missed = failBefore?.kind === 'missed';
    const agentSummary = this.redact(agent.summary);
    const agentFailures = agent.failures.map((f) => this.redact(f));
    const checkResults: CheckResultDto[] = checks.results.map((c) => ({
      ...c,
      command: c.command ? this.redact(c.command) : null,
      reason: c.reason ? this.redact(c.reason) : null,
    }));
    const sanitizedSteps = checks.steps.map((s) => ({ ...s, command: this.redact(s.command) }));
    const commands = [...agent.commands, ...checks.steps.map((s) => s.command)].map((c) =>
      this.redact(c),
    );
    const unexecutedRequired = checkResults
      .filter((r) => (r.name === 'build' || r.name === 'test') && r.status === 'not_executed')
      .map((r) => r.name);
    const log = [
      `## AI Harness checks\n${formatCheckSummary(checkResults)}${ranChecks ? `\n\n${formatChecks(sanitizedSteps)}` : ''}`,
      browser ? formatBrowserCheck(browser) : '',
      failBefore ? this.redact(formatTestsCatchChange(failBefore)) : '',
      broken.length
        ? this.redact(
            `## Broken CI/CD files\nThese pipeline files are no longer valid YAML — fix them:\n${broken.map((p) => `- \`${p.path}\`: ${p.error}`).join('\n')}`,
          )
        : '',
      agentFailures.length
        ? `## Failures reported by the Tester\n${agentFailures.map((f) => `- ${f}`).join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const summaryBase = broken.length
      ? `${agentSummary}\n\nThis change breaks ${broken.map((p) => p.path).join(', ')} (invalid YAML): ${this.redact(broken[0]!.error ?? '')}.`
      : ranChecks && !checks.ok && agent.passed
        ? `${agentSummary}\n\nAI Harness's own checks failed: \`${sanitizedSteps.at(-1)!.command}\` exited ${sanitizedSteps.at(-1)!.exitCode}.`
        : browserFailed
          ? `${agentSummary}\n\nThe browser check failed: ${browser.errors[0] ?? 'the page has errors'}`
          : missed
            ? `${agentSummary}\n\nThe tests also pass without this task's change, so they don't test it.`
            : agentSummary;
    const summary =
      passed && !missed && unexecutedRequired.length > 0
        ? `${summaryBase}\n\nIndependent checks NOT EXECUTED: ${unexecutedRequired.join(', ')} (relying on Tester self-report).`
        : summaryBase;
    const id = newId('test');
    this.d.db
      .insert(testResults)
      .values({
        id,
        taskId: task.id,
        runId: out.runId,
        passed: passed && !missed,
        total: agent.total ?? null,
        failed: agent.failed ?? null,
        skipped: agent.skipped ?? null,
        testerPassed: agent.passed,
        buildPassed: agent.buildPassed ?? null,
        checkResults,
        commands,
        summary,
        log,
      })
      .run();
    this.patchState(task.id, { lastTestResultId: id });
    if (!passed) {
      this.patchState(task.id, { fixSource: 'tests' });
      this.advance(
        task.id,
        'FIXING',
        browserFailed ? 'The app failed the browser check' : 'Tests or build failed',
      );
      this.notify(
        task,
        'warning',
        broken.length
          ? `${task.key} broke a CI/CD file`
          : browserFailed
            ? `${task.key} failed the browser check`
            : `Tests failed on ${task.key}`,
        broken.length
          ? `${broken[0]!.path}: ${this.redact(broken[0]!.error ?? '')}`
          : browserFailed
            ? (browser.errors[0] ?? agentSummary)
            : (agentFailures[0] ?? agentSummary),
      );
      return;
    }
    if (missed) {
      this.patchState(task.id, { fixSource: 'test_quality' });
      this.advance(task.id, 'FIXING', 'Tests pass without the change — they need to test it');
      this.notify(
        task,
        'warning',
        `Tests on ${task.key} don't test the change`,
        'They pass even with the change reverted.',
      );
      return;
    }
    if (!reviewTests) {
      this.advance(task.id, 'DOCUMENTING', 'Tests passed');
      return;
    }
    this.patchState(task.id, {
      testsPassedAt: await gitops.revParse(task.worktreePath!, 'HEAD'),
    });
    await this.reviewTests(this.row(task.id), driver, project);
  }

  /**
   * Start the app from the task's worktree, open it in a headless browser and keep a screenshot,
   * plus one of how it looked before the task. Null when the check is off or there's no run
   * command. A failure the app already had before the task isn't held against it.
   */
  private async checkInBrowser(
    task: TaskRow,
    project: ProjectRow,
    base: string | undefined,
    signal: AbortSignal,
  ): Promise<BrowserCheckDto | null> {
    const { commands } = project;
    const command = commands.run?.trim() ?? '';
    const run = this.d.browserCheck;
    if (!run || !this.d.settings.get().pipeline.browserCheck) return null;
    if (!command && !commands.services?.length) return null;

    const worktree = task.worktreePath!;
    const check = async (kind: ScreenshotKind, startTimeoutMs?: number) => {
      const r = await run({
        cwd: worktree,
        command,
        env: this.d.projectEnv?.(task.projectId, 'checks'),
        screenshotPath: screenshotPath(this.d.home, task.projectId, task.id, kind),
        signal,
        startTimeoutMs,
      }).catch((err: Error): BrowserCheckDto => {
        // A problem with the check itself says nothing about the task.
        this.d.log.warn({ err, taskId: task.id, kind }, 'browser check could not run');
        return {
          status: 'skipped',
          reason: `The check couldn’t run: ${err.message}`,
          at: Date.now(),
        };
      });
      return r.status === 'skipped'
        ? { ...r, reason: this.redact(r.reason) }
        : {
            ...r,
            errors: r.errors.map((e) => this.redact(e)),
            consoleErrors: r.consoleErrors.map((e) => this.redact(e)),
          };
    };

    const notWeb = notAWebPage(commands, project.onboardingReport?.mobileProjects);
    let result: BrowserCheckDto;
    if (notWeb) result = { status: 'skipped', reason: notWeb, at: Date.now() };
    else {
      const known = await gitops.uncommittedPaths(worktree);
      try {
        result = await check('after');
        if (signal.aborted) return null;
        let before = this.row(task.id).pipelineState.browserBefore;
        if (base && result.status !== 'skipped' && before?.commit !== base) {
          before = await checkBefore(
            worktree,
            base,
            () => check('before', 30_000),
            (sourcesAt) => this.patchState(task.id, { sourcesAt }, false),
          );
          if (signal.aborted) return null;
          this.patchState(task.id, { browserBefore: before }, false);
        }
        if (before && failedAlready(result, before))
          result = {
            status: 'skipped',
            reason: `The app fails the same way without this task’s change: ${result.status === 'failed' ? result.errors[0] : ''}`,
            at: Date.now(),
          };
      } finally {
        await discardNewChanges(worktree, known);
      }
    }
    this.patchState(task.id, { browserCheck: result });
    return result;
  }

  /** The Reviewer checks the passing tests themselves: do they really test the task? */
  private async reviewTests(task: TaskRow, driver: Driver, project: ProjectRow) {
    const d = await this.taskDiff(task, project);
    const tests = this.latestTests(task.id);
    const failBefore =
      /## Fail-before check\n(.+)/.exec(tests?.log ?? '')?.[1] ??
      'Not run (turned off in Settings).';
    const out = await this.runRole(
      task,
      driver,
      'reviewer',
      testReviewerPrompt(this.context(task, project), {
        files: d.files,
        testPatch: gitops.filterPatch(d.patch, isTestPath),
        testerSummary: tests?.summary ?? '',
        failBefore,
      }),
      task.worktreePath!,
      'readonly',
      ReviewOutputSchema,
    );
    if (!out) return;
    const r = out.value!;
    const reviewId = this.saveReview(task.id, out.runId, 'agent', r, 'tests');
    this.patchState(task.id, { lastReviewId: reviewId, testsPassedAt: null });
    if (r.verdict === 'APPROVE') {
      this.advance(task.id, 'DOCUMENTING', 'Tests passed and the test review approved them');
      return;
    }
    this.patchState(task.id, { fixSource: 'test_review' });
    this.advance(
      task.id,
      'FIXING',
      `Test review requested changes (${r.comments.length} comment${r.comments.length === 1 ? '' : 's'})`,
    );
    this.notify(task, 'warning', `Test review requested changes on ${task.key}`, r.summary);
  }

  private async fix(task: TaskRow, driver: Driver) {
    const project = this.project(task.projectId);
    const cfg = this.projectConfig(task.projectId);
    if (task.fixLoopCount >= cfg.maxFixLoops) {
      const why = this.lastProblem(task);
      this.d.db.update(tasks).set({ resumeToStatus: 'FIXING' }).where(eq(tasks.id, task.id)).run();
      this.d.tasks.transition(
        task.id,
        'NEEDS_HUMAN',
        `Still failing after ${task.fixLoopCount} fix attempt${task.fixLoopCount === 1 ? '' : 's'}: ${why}`,
        'orchestrator',
      );
      this.notify(
        task,
        'error',
        `${task.key} needs you`,
        `Still failing after ${task.fixLoopCount} fix attempts.`,
      );
      return;
    }
    const source = task.pipelineState.fixSource ?? 'review';
    const pr = task.pipelineState.pr;
    // The worktree was removed when the pull request was opened: bring it back.
    if (pr && !existsSync(task.worktreePath!) && !(await this.reopenWorktree(task, project, pr)))
      return;
    const out = await this.runRole(
      task,
      driver,
      'fixer',
      fixerPrompt(this.context(task, project), this.fixInput(task, source)),
      task.worktreePath!,
      'full',
      null,
      true,
    );
    if (!out) return;
    this.d.db
      .update(tasks)
      .set({ fixLoopCount: task.fixLoopCount + 1 })
      .where(eq(tasks.id, task.id))
      .run();
    this.advance(task.id, fixReturnsTo(source), `Fix ${task.fixLoopCount + 1} committed`);
  }

  private async document(task: TaskRow, driver: Driver) {
    const project = this.project(task.projectId);
    const d = await this.taskDiff(task, project);
    const review = this.latestReview(task.id, 'code');
    const tests = this.latestTests(task.id);
    const out = await this.runRole(
      task,
      driver,
      'documenter',
      documenterPrompt(
        this.context(task, project),
        d,
        review ? `${review.verdict}: ${review.summary}` : null,
        tests ? `${tests.passed ? 'passed' : 'failed'}: ${tests.summary}` : null,
      ),
      task.worktreePath!,
      'edit',
      DocOutputSchema,
      true,
    );
    if (!out) return;
    await this.writeReport(this.row(task.id), project, out.value!);
    const cfg = this.projectConfig(task.projectId);
    if (cfg.requireHumanReview) {
      this.patchState(task.id, { awaitingMergeReview: true });
      this.d.tasks.transition(
        task.id,
        'NEEDS_HUMAN',
        'Ready to merge — review the changes and approve the merge',
        'orchestrator',
      );
      this.notify(
        task,
        'info',
        `${task.key} is ready for your review`,
        'Approve the merge or request changes.',
      );
      return;
    }
    await this.finalize(task.id);
  }

  // ─── Merge ─────────────────────────────────────────────────────────────────

  private async finalize(taskId: string): Promise<void> {
    await this.withMergeLock(this.row(taskId).projectId, () => this.doFinalize(taskId));
  }

  /** Run `fn` after any merge in progress for the project (also used for manual git actions). */
  withMergeLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.mergeLocks.get(projectId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.mergeLocks.set(projectId, next);
    return next;
  }

  private async doFinalize(taskId: string): Promise<void> {
    const task = this.row(taskId);
    const project = this.project(task.projectId);
    if (task.pipelineState.pr) return this.updatePullRequest(task, project, task.pipelineState.pr);
    const working = task.baseBranch ?? project.workingBranch ?? project.defaultBranch ?? 'main';
    const cfg = this.projectConfig(task.projectId);
    const done = (reason: string, patch: Partial<typeof tasks.$inferInsert> = {}) => {
      this.d.db
        .update(tasks)
        .set({ ...patch, completedAt: Date.now() })
        .where(eq(tasks.id, taskId))
        .run();
      // A task rebuilt after being reverted is delivered again: the old revert no longer applies.
      this.patchState(taskId, { awaitingMergeReview: false, reverted: null });
      this.d.tasks.transition(taskId, 'DONE', reason, 'orchestrator');
    };

    if (cfg.mergeStrategy === 'pull_request' && project.githubRepo) {
      try {
        await this.d.github.push(project.localPath, project.githubRepo, task.branchName!);
        const report = this.report(taskId);
        const rawBody = report?.content ?? task.description;
        const title = this.redact(`${task.key}: ${task.title}`);
        const body = this.redact(rawBody);
        const pr = await this.d.github.createPullRequest(project.githubRepo, {
          head: task.branchName!,
          base: working,
          title,
          body,
        });
        await gitops.removeWorktree(project.localPath, task.worktreePath!);
        // From here on the PullRequestFollower watches it (checks, reviews, merge).
        this.patchState(taskId, { pr: newPullRequest(project.githubRepo, pr) }, false);
        done(`Pull request #${pr.number} opened`, { pullRequestUrl: pr.url });
        this.notify(task, 'success', `${task.key} done — PR #${pr.number} opened`, task.title);
      } catch (err) {
        const message = this.redact((err as Error).message);
        this.needsHuman(task, `Could not open a pull request: ${message}`, {
          lastError: { kind: 'MERGE', message },
        });
      }
      return;
    }

    const outcome = await gitops.mergeIntoWorking(
      project.localPath,
      task.branchName!,
      working,
      this.redact(`Merge ${task.key}: ${task.title}\n\nBuilt by AI Harness.`),
    );
    if (outcome.status === 'merged') {
      await gitops.removeWorktree(project.localPath, task.worktreePath!);
      await gitops.deleteBranch(project.localPath, task.branchName!);
      this.patchState(taskId, { mergeCommit: outcome.commit, mergedInto: working });
      done(`Merged into ${working}`);
      this.notify(task, 'success', `${task.key} done`, `Merged into ${working}.`);
      if (cfg.autoPush) void this.publishWorking(task, working);
      // A conflict-resolution task carries its original task home.
      const originalId = task.pipelineState.conflictOf;
      if (originalId) {
        const original = this.row(originalId);
        if (original.status === 'BLOCKED') {
          if (original.worktreePath)
            await gitops.removeWorktree(project.localPath, original.worktreePath);
          if (original.branchName)
            await gitops.deleteBranch(project.localPath, original.branchName);
          this.patchState(originalId, {
            blockedBy: null,
            mergeCommit: outcome.commit,
            mergedInto: working,
            reverted: null,
          });
          this.d.db
            .update(tasks)
            .set({ completedAt: Date.now() })
            .where(eq(tasks.id, originalId))
            .run();
          this.d.tasks.transition(
            originalId,
            'DONE',
            `Merged via ${task.key} (conflict resolution)`,
            'orchestrator',
          );
        }
      }
      return;
    }
    if (outcome.status === 'dirty') {
      this.needsHuman(
        task,
        `Your working copy (${outcome.path}) has uncommitted changes to ${gitops.listFiles(outcome.files)}, which this merge also changes. Commit or discard them, then approve the merge.`,
        { awaitingMergeReview: true },
      );
      return;
    }
    // Conflicts: hand the branch to a conflict-resolution task.
    const follow = this.d.tasks.createFollowUp(task.projectId, task.planId, {
      title: `Resolve merge conflicts for ${task.key}`,
      description: `${task.key} ("${task.title}") is complete but conflicts with \`${working}\`.\n\nConflicting files: ${outcome.files.map((f) => `\`${f}\``).join(', ') || 'unknown'}.\n\nMerge \`${working}\` into this branch, resolve the conflicts preserving both sides' intent, and make tests pass.`,
      type: 'chore',
      priority: task.priority,
      acceptanceCriteria: [
        `\`${working}\` is merged into the branch with all conflicts resolved`,
        'The build and tests pass',
        `${task.key}'s acceptance criteria still hold`,
      ],
      roleEngines: task.roleEngines,
      origin: 'conflict',
      pipelineState: { conflictOf: task.id, conflictFiles: outcome.files },
    });
    this.patchState(taskId, {
      blockedBy: { kind: 'conflict', taskId: follow.id },
      awaitingMergeReview: false,
    });
    this.d.tasks.transition(
      taskId,
      'BLOCKED',
      `Merge conflicts with ${working} — resolving in ${follow.key}`,
      'orchestrator',
    );
    this.notify(
      task,
      'warning',
      `${task.key} has merge conflicts`,
      `Created ${follow.key} to resolve them.`,
    );
  }

  // ─── Pull request follow-ups (see PullRequestFollower) ─────────────────────

  patchPullRequest(taskId: string, patch: Partial<PullRequestState>): void {
    const pr = this.row(taskId).pipelineState.pr;
    if (!pr) return;
    if (patch.error) patch = { ...patch, error: this.redact(patch.error) };
    if (patch.ci)
      patch = {
        ...patch,
        ci: {
          ...patch.ci,
          checks: patch.ci.checks.map((c) => ({
            ...c,
            details: c.details && this.redact(c.details),
          })),
        },
      };
    this.patchState(taskId, { pr: { ...pr, ...patch } });
  }

  /**
   * Reopen a finished task because its pull request has failing checks or review comments. The
   * feedback counts as handled once the round starts (or the task is handed to you at the cap).
   * Returns why it can't start yet; the follower asks again on its next poll.
   */
  followUpPullRequest(
    taskId: string,
    f: { summary: string; text: string; shas: string[]; comments: string[] },
  ): string | null {
    const t = this.row(taskId);
    const pr = t.pipelineState.pr;
    if (!pr || t.status !== 'DONE') return null;
    if (!this.d.settings.get().pipeline.followUpPullRequests)
      return 'Following up on pull requests is turned off (Settings → Pipeline)';
    const cfg = this.projectConfig(t.projectId);
    if (cfg.paused) return 'Building is paused for this project';
    const budget = this.budgetFor(t.projectId);
    if (budget !== null && this.monthToDateCostUsd(t.projectId) >= budget)
      return `The monthly budget of $${budget.toFixed(2)} is used up`;
    const running = [...this.drivers.values()].filter((d) => d.projectId === t.projectId).length;
    if (pr.rounds < cfg.maxFixLoops && running >= cfg.maxTasks)
      return 'Waiting for another task to finish';

    const summary = this.redact(f.summary);
    const title = `PR #${pr.number}`;
    const atCap = pr.rounds >= cfg.maxFixLoops;
    this.d.db
      .update(tasks)
      .set({ fixLoopCount: 0, resumeToStatus: atCap ? 'FIXING' : null })
      .where(eq(tasks.id, taskId))
      .run();
    this.patchState(
      taskId,
      {
        fixSource: 'pull_request',
        lastError: null,
        pr: {
          ...pr,
          rounds: pr.rounds + (atCap ? 0 : 1),
          feedback: summary,
          feedbackText: this.redact(f.text),
          waiting: null,
          handledShas: [...pr.handledShas, ...f.shas].slice(-50),
          handledComments: [...pr.handledComments, ...f.comments],
        },
      },
      false,
    );
    if (atCap) {
      const reason = `${title} still has ${summary} after ${pr.rounds} automatic follow-up${pr.rounds === 1 ? '' : 's'}. Retry to have the Fixer try again, or take it from here on GitHub.`;
      this.d.tasks.transition(taskId, 'NEEDS_HUMAN', reason, 'orchestrator');
      this.notify(t, 'error', `${t.key} needs you`, reason);
      return null;
    }
    this.d.tasks.transition(taskId, 'FIXING', `${title}: ${summary}`, 'orchestrator');
    this.notify(t, 'warning', `${t.key}: fixing ${title}`, summary);
    this.schedule();
    return null;
  }

  /** The pull request was merged or closed on GitHub. */
  async pullRequestEnded(taskId: string, state: 'merged' | 'closed'): Promise<void> {
    const t = this.row(taskId);
    const pr = t.pipelineState.pr;
    if (!pr || pr.state !== 'open') return;
    this.patchPullRequest(taskId, { state, waiting: null, error: null });
    this.d.bus.emit('project.git', { projectId: t.projectId, action: 'pull_request' }, [
      Topics.project(t.projectId),
    ]);
    if (state === 'closed') {
      this.notify(
        t,
        'warning',
        `${t.key}: PR #${pr.number} closed`,
        'It was closed on GitHub without being merged.',
      );
      return;
    }
    // Merged by you while the task was waiting for you: nothing is left to do. (A running
    // follow-up finishes by itself and finds the pull request merged.)
    if (t.status === 'NEEDS_HUMAN' || t.status === 'FAILED') {
      if (t.worktreePath)
        await gitops.removeWorktree(this.project(t.projectId).localPath, t.worktreePath);
      this.finishPullRequest(taskId, `Pull request #${pr.number} merged`);
    }
    this.notify(
      t,
      'success',
      `${t.key}: PR #${pr.number} merged`,
      `Merged into ${t.baseBranch ?? 'its base branch'} on GitHub. Pull to get it on this machine.`,
    );
  }

  /** Done again after a follow-up; `completedAt` stays the time the task was first finished. */
  private finishPullRequest(taskId: string, reason: string) {
    this.d.db.update(tasks).set({ resumeToStatus: null }).where(eq(tasks.id, taskId)).run();
    this.patchState(taskId, { awaitingMergeReview: false, lastError: null }, false);
    this.d.tasks.transition(taskId, 'DONE', reason, 'orchestrator');
  }

  /**
   * The task branch in a worktree again, including commits others pushed to the pull request.
   * Returns false when the task was handed to the user instead.
   */
  private async reopenWorktree(
    task: TaskRow,
    project: ProjectRow,
    pr: PullRequestState,
  ): Promise<boolean> {
    const branch = task.branchName!;
    const remote = await this.d.github.fetchBranch(project.localPath, pr.repo, branch);
    const base = remote ?? task.baseBranch ?? project.workingBranch ?? 'main';
    await gitops.ensureWorktree(project.localPath, task.worktreePath!, branch, base);
    if (!remote || (await gitops.mergeInto(task.worktreePath!, remote))) return true;
    this.d.db.update(tasks).set({ resumeToStatus: 'FIXING' }).where(eq(tasks.id, task.id)).run();
    this.needsHuman(
      task,
      `${branch} has commits here and on GitHub that conflict. Merge them in ${task.worktreePath}, then retry.`,
      {},
    );
    return false;
  }

  /** Push a finished follow-up to the pull request it belongs to (a normal push, never forced). */
  private async updatePullRequest(task: TaskRow, project: ProjectRow, pr: PullRequestState) {
    const title = `Pull request #${pr.number}`;
    const branch = task.branchName!;
    const path = task.worktreePath!;
    // Approving again (the Retry button) runs this step again.
    const stop = (reason: string) =>
      this.needsHuman(task, reason, {
        awaitingMergeReview: true,
        lastError: { kind: 'MERGE', message: reason },
      });
    try {
      const live = await this.d.github.pullRequest(pr.repo, pr.number);
      if (live.state !== 'open') {
        await this.pullRequestEnded(task.id, live.state);
        await gitops.removeWorktree(project.localPath, path);
        // A task waiting for the merge approval was already finished by pullRequestEnded.
        if (this.row(task.id).status !== 'DONE')
          this.finishPullRequest(
            task.id,
            `${title} was ${live.state} before this follow-up was pushed; its commits are on ${branch}`,
          );
        return;
      }
      const remote = await this.d.github.fetchBranch(project.localPath, pr.repo, branch);
      if (remote && existsSync(path) && !(await gitops.mergeInto(path, remote)))
        return stop(
          `Someone pushed to ${branch} on GitHub, and it conflicts with this follow-up. Merge the two in ${path}, then approve.`,
        );
      const head = await gitops.revParse(project.localPath, `refs/heads/${branch}`);
      const changed = head !== remote;
      if (changed)
        await this.d.github.push(project.localPath, pr.repo, branch, { fastForward: true });
      await gitops.removeWorktree(project.localPath, path);
      this.patchPullRequest(task.id, {
        ...(changed ? { updates: pr.updates + 1, ci: null } : {}),
        waiting: null,
      });
      this.finishPullRequest(
        task.id,
        changed ? `${title} updated` : `${title}: the follow-up made no changes`,
      );
      if (changed)
        this.notify(
          task,
          'success',
          `${task.key} done — PR #${pr.number} updated`,
          pr.feedback ?? '',
        );
      else
        this.notify(
          task,
          'warning',
          `${task.key}: nothing to change on PR #${pr.number}`,
          `The Fixer looked at ${pr.feedback ?? 'the feedback'} and changed nothing. Its answer is in the task’s activity.`,
        );
    } catch (err) {
      stop(`Could not update pull request #${pr.number}: ${(err as Error).message}`);
    }
  }

  // ─── User controls ─────────────────────────────────────────────────────────

  pause(taskId: string): void {
    const t = this.row(taskId);
    if (t.status !== 'QUEUED' && !ACTIVE_STATUSES.includes(t.status))
      throw conflict(`${t.key} isn't running`);
    this.d.db.update(tasks).set({ resumeToStatus: t.status }).where(eq(tasks.id, taskId)).run();
    this.d.tasks.transition(taskId, 'PAUSED_MANUAL', 'Paused by you', 'user');
    this.drivers.get(taskId)?.controller.abort();
  }

  async resume(taskId: string): Promise<void> {
    const t = this.row(taskId);
    if (t.status === 'CANCELLED') return this.resumeCancelled(t);
    if (!['PAUSED_MANUAL', 'PAUSED_QUOTA', 'PAUSED_AUTH'].includes(t.status))
      throw conflict(`${t.key} isn't paused`);
    const to = t.resumeToStatus ?? 'QUEUED';
    // A manual resume gets a fresh budget of automatic auth resumes.
    if (t.pipelineState.authResumes) this.patchState(taskId, { authResumes: 0 }, false);
    this.d.tasks.transition(taskId, to, 'Resumed', 'user');
    this.d.db
      .update(tasks)
      .set({ resumeToStatus: null, resumeAt: null })
      .where(eq(tasks.id, taskId))
      .run();
    this.d.tasks.touch(taskId);
    this.schedule();
  }

  async cancel(taskId: string): Promise<void> {
    const t = this.row(taskId);
    if (t.status === 'DONE' || t.status === 'CANCELLED')
      throw conflict(`${t.key} is already ${t.status.toLowerCase()}`);
    // Remember where it stopped, so "Resume" can pick it up from that step later.
    const step = ACTIVE_STATUSES.includes(t.status)
      ? t.status
      : t.resumeToStatus && ACTIVE_STATUSES.includes(t.resumeToStatus)
        ? t.resumeToStatus
        : t.status === 'DRAFT'
          ? 'DRAFT'
          : 'APPROVED';
    this.d.db
      .update(tasks)
      .set({ resumeToStatus: step, resumeAt: null })
      .where(eq(tasks.id, taskId))
      .run();
    this.d.tasks.transition(taskId, 'CANCELLED', 'Cancelled by you', 'user');
    const driver = this.drivers.get(taskId);
    driver?.controller.abort();
    await driver?.promise;
    if (t.worktreePath && existsSync(t.worktreePath)) {
      // Keep the partial work on the task branch (the worktree itself is removed).
      await gitops
        .commitAll(t.worktreePath, `WIP ${t.key}: ${t.title} (cancelled)`)
        .catch((err: Error) => this.d.log.warn({ err, taskId }, 'could not save cancelled work'));
      await gitops.removeWorktree(this.project(t.projectId).localPath, t.worktreePath);
    }
  }

  /** Continue a cancelled task from the step it was cancelled at, with its saved work. */
  private async resumeCancelled(t: TaskRow): Promise<void> {
    const step = t.resumeToStatus;
    const project = this.project(t.projectId);
    const hasWork = !!t.branchName && (await gitops.branchExists(project.localPath, t.branchName));
    if (step && ACTIVE_STATUSES.includes(step) && hasWork) {
      const working = t.baseBranch ?? project.workingBranch ?? project.defaultBranch ?? 'main';
      const path = t.worktreePath ?? join(this.d.home, 'worktrees', t.projectId, t.key);
      await gitops.ensureWorktree(project.localPath, path, t.branchName!, working);
      this.d.db.update(tasks).set({ worktreePath: path }).where(eq(tasks.id, t.id)).run();
      // Continue the interrupted agent's session when the engine supports it.
      const last = this.d.db
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(eq(agentRuns.taskId, t.id))
        .orderBy(desc(agentRuns.startedAt))
        .get();
      const hint = last
        ? this.restartHint(t.id, last.id, 'Interrupted by cancelling the task')
        : null;
      this.patchState(t.id, { lastError: null, ...(hint ? { resumeHint: hint } : {}) }, false);
      this.d.tasks.transition(t.id, step, 'Resumed by you', 'user');
    } else {
      // It hadn't started (or its work is gone): queue it again behind its dependencies.
      this.d.tasks.transition(
        t.id,
        step === 'DRAFT' ? 'DRAFT' : 'APPROVED',
        'Resumed by you',
        'user',
      );
    }
    this.d.db.update(tasks).set({ resumeToStatus: null }).where(eq(tasks.id, t.id)).run();
    this.d.tasks.touch(t.id);
    this.schedule();
  }

  /** Throw away a cancelled task's work and build it again from scratch. */
  async restart(taskId: string): Promise<void> {
    const t = this.row(taskId);
    if (t.status !== 'CANCELLED') throw conflict(`${t.key} can only be restarted once cancelled`);
    if (t.pipelineState.pr?.state === 'open')
      throw conflict(
        `${t.key} has an open pull request (#${t.pipelineState.pr.number}). Resume it, or close the pull request first`,
      );
    const project = this.project(t.projectId);
    if (t.worktreePath) await gitops.removeWorktree(project.localPath, t.worktreePath);
    if (t.branchName) await gitops.deleteBranch(project.localPath, t.branchName);
    // Fresh pipeline state; a conflict-resolution task keeps what it is resolving.
    const s = t.pipelineState;
    this.d.db
      .update(tasks)
      .set({
        branchName: null,
        worktreePath: null,
        baseBranch: null,
        fixLoopCount: 0,
        resumeToStatus: null,
        resumeAt: null,
        pipelineState: {
          ...(s.conflictOf ? { conflictOf: s.conflictOf } : {}),
          ...(s.conflictFiles ? { conflictFiles: s.conflictFiles } : {}),
        },
      })
      .where(eq(tasks.id, taskId))
      .run();
    this.d.tasks.transition(taskId, 'APPROVED', 'Restarted by you', 'user');
    this.schedule();
  }

  /**
   * Undo a merged task on the branch it merged into, with a revert commit. Refused (nothing
   * changed) when it would conflict with later work or your uncommitted files, or while tasks
   * that depend on it are being built. With `reopen`, the task goes back to draft with a fresh
   * pipeline; agents rebuild it once you approve it again.
   */
  async revert(taskId: string, raw: unknown): Promise<void> {
    const { reopen } = RevertTaskInputSchema.parse(raw ?? {});
    await this.withMergeLock(this.row(taskId).projectId, () => this.doRevert(taskId, reopen));
    this.schedule();
  }

  private async doRevert(taskId: string, reopen: boolean): Promise<void> {
    const t = this.row(taskId);
    const { mergeCommit, mergedInto, reverted, conflictOf } = t.pipelineState;
    if (reverted) throw conflict(`${t.key} is already reverted`);
    if (t.status !== 'DONE' || !mergeCommit || !mergedInto)
      throw conflict(
        `${t.key} wasn’t merged here${t.pullRequestUrl ? ' (it went through a pull request — revert it on GitHub)' : ''}, so there’s nothing to revert`,
      );
    if (conflictOf)
      throw conflict(
        `${t.key} only resolved conflicts for ${this.row(conflictOf).key} — revert that task instead`,
      );
    const building = this.dependentsInProgress(taskId);
    if (building.length)
      throw conflict(
        `${building.join(', ')} ${building.length > 1 ? 'are' : 'is'} being built on top of ${t.key}. Let ${building.length > 1 ? 'them' : 'it'} finish or cancel first, then revert.`,
      );
    const project = this.project(t.projectId);
    const repo = project.localPath;
    // Tasks merged by the same commit: the follow-up that resolved this one's conflicts.
    const followUps = this.d.db
      .select()
      .from(tasks)
      .where(eq(tasks.projectId, t.projectId))
      .all()
      .filter(
        (x) => x.pipelineState.conflictOf === t.id && x.pipelineState.mergeCommit === mergeCommit,
      );
    let outcome: gitops.MergeOutcome;
    try {
      // A task that changed nothing merged nothing: its "merge" is someone else's commit.
      const subject = await gitops.commitSubject(repo, mergeCommit);
      if (![t, ...followUps].some((x) => subject.startsWith(`Merge ${x.key}:`)))
        throw new Error(`${t.key} didn’t change any files`);
      outcome = await gitops.revertMerge(
        repo,
        mergeCommit,
        mergedInto,
        this.redact(
          `Revert ${t.key}: ${t.title}\n\nThis reverts merge ${mergeCommit}.\nReverted with AI Harness.`,
        ),
      );
    } catch (err) {
      throw conflict(`${t.key} can’t be reverted: ${this.redact((err as Error).message)}`);
    }
    if (outcome.status === 'conflict')
      throw new AppError(
        409,
        'REVERT_CONFLICT',
        `Later changes on ${mergedInto} build on ${t.key}${outcome.files.length ? ` (${gitops.listFiles(outcome.files)})` : ''}, so it can’t be reverted automatically. Nothing was changed.`,
        { files: outcome.files },
      );
    if (outcome.status === 'dirty')
      throw conflict(
        `Your uncommitted changes to ${gitops.listFiles(outcome.files)} in ${outcome.path} overlap with ${t.key}. Commit or discard them, then revert.`,
      );

    const mark = { commit: outcome.commit, branch: mergedInto, mergeCommit, at: Date.now() };
    for (const x of [t, ...followUps]) this.patchState(x.id, { reverted: mark });
    // Agents shouldn't be told about work that is no longer in the code.
    this.d.db
      .delete(memoryEntries)
      .where(
        and(
          eq(memoryEntries.taskId, taskId),
          eq(memoryEntries.scope, 'task'),
          eq(memoryEntries.source, 'documenter'),
        ),
      )
      .run();
    this.d.memory.changed(t.projectId);
    if (reopen) await this.reopen(this.row(taskId), repo);
    this.d.bus.emit('project.git', { projectId: t.projectId, action: 'revert' }, [
      Topics.project(t.projectId),
    ]);
    this.notify(
      t,
      'success',
      `${t.key} reverted`,
      `Undone on ${mergedInto}.${reopen ? ' It’s a draft again: edit it, then approve it to rebuild.' : ''}`,
    );
    if (this.projectConfig(t.projectId).autoPush)
      void this.publishWorking(t, mergedInto, `${t.key} is reverted locally.`);
  }

  /** Put a reverted task back to draft so it can be edited and built again from scratch. */
  private async reopen(t: TaskRow, repo: string): Promise<void> {
    // Rebuilding must start from the working branch as it is now. On the old branch the reverted
    // commits count as already merged, so git would silently leave them out of the next merge.
    if (t.worktreePath) await gitops.removeWorktree(repo, t.worktreePath);
    let branchName: string | null = null;
    if (t.branchName) {
      await gitops.deleteBranch(repo, t.branchName);
      // Still there (checked out somewhere): leave it alone and build on a new name.
      const free = async (n: number): Promise<string> => {
        const name = `${t.branchName}-${n}`;
        return (await gitops.branchExists(repo, name)) ? free(n + 1) : name;
      };
      if (await gitops.branchExists(repo, t.branchName)) branchName = await free(2);
    }
    const s = t.pipelineState;
    this.d.tasks.reopen(
      t.id,
      {
        branchName,
        worktreePath: null,
        baseBranch: null,
        fixLoopCount: 0,
        resumeToStatus: null,
        resumeAt: null,
        completedAt: null,
        pipelineState: {
          reverted: s.reverted,
          // What the tracker or sheet last said about this task still holds.
          ...(s.pmsSeen ? { pmsSeen: s.pmsSeen } : {}),
          ...(s.pmsConflict ? { pmsConflict: s.pmsConflict } : {}),
          ...(s.pmsPendingSeen ? { pmsPendingSeen: s.pmsPendingSeen } : {}),
        },
      },
      'Reverted and reopened by you',
    );
    // Queued tasks that need this one wait for it again (the scheduler says what for).
    for (const d of this.dependentRows(t.id))
      if (d.status === 'QUEUED')
        this.d.tasks.transition(d.id, 'APPROVED', `${t.key} was reopened`, 'orchestrator');
  }

  retry(taskId: string): void {
    const t = this.row(taskId);
    if (t.status !== 'FAILED' && t.status !== 'NEEDS_HUMAN')
      throw conflict(`${t.key} can only be retried when failed or waiting for you`);
    if (t.pipelineState.awaitingMergeReview) {
      void this.finalize(taskId).catch((err: Error) =>
        this.d.log.error({ err, taskId }, 'merge retry failed'),
      );
      return;
    }
    const to: TaskStatus =
      t.resumeToStatus && ACTIVE_STATUSES.includes(t.resumeToStatus) ? t.resumeToStatus : 'QUEUED';
    if (to === 'FIXING') {
      this.d.db.update(tasks).set({ fixLoopCount: 0 }).where(eq(tasks.id, taskId)).run();
      this.patchPullRequest(taskId, { rounds: 0 });
    }
    this.d.tasks.transition(taskId, to, 'Retried by you', 'user');
    this.d.db.update(tasks).set({ resumeToStatus: null }).where(eq(tasks.id, taskId)).run();
    this.patchState(taskId, { lastError: null });
    this.schedule();
  }

  /** Send a failed (or stuck) task to the Fixer with what went wrong, then back through review and tests. */
  fixFailed(taskId: string): void {
    const t = this.row(taskId);
    if (t.status !== 'FAILED' && t.status !== 'NEEDS_HUMAN')
      throw conflict(`${t.key} can only be fixed when it has failed or is waiting for you`);
    if (t.pipelineState.awaitingMergeReview)
      throw conflict(`${t.key} is waiting for your merge review — approve it or request changes`);
    // Waiting on its pull request: the Fixer already has that feedback, so this is a retry.
    if (t.pipelineState.fixSource === 'pull_request' && t.resumeToStatus === 'FIXING')
      return this.retry(taskId);
    if (!t.worktreePath || !existsSync(t.worktreePath))
      throw conflict(`${t.key} has no code to fix yet — retry the step instead`);
    const note = [t.statusReason, t.pipelineState.lastError?.message]
      .filter((x, i, a): x is string => !!x && a.indexOf(x) === i)
      .join('\n\n');
    this.patchState(
      taskId,
      { fixSource: 'failure', failureNote: note || null, lastError: null },
      false,
    );
    this.d.db
      .update(tasks)
      .set({ fixLoopCount: 0, resumeToStatus: null })
      .where(eq(tasks.id, taskId))
      .run();
    this.d.tasks.transition(taskId, 'FIXING', 'Fix requested by you', 'user');
    this.schedule();
  }

  /** Message the agent: it's delivered by restarting the current step with the note (resuming the CLI session). */
  steer(taskId: string, raw: unknown): void {
    const { message } = SteerInputSchema.parse(raw);
    const t = this.row(taskId);
    if (t.status === 'DONE' || t.status === 'CANCELLED')
      throw conflict(`${t.key} is ${t.status.toLowerCase()}`);
    this.patchState(taskId, { notes: [...(t.pipelineState.notes ?? []), message] });
    const driver = this.drivers.get(taskId);
    if (driver?.runController) {
      driver.steering = true;
      driver.runController.abort();
    }
  }

  async approveMerge(taskId: string): Promise<void> {
    const t = this.row(taskId);
    if (t.status !== 'NEEDS_HUMAN' || !t.pipelineState.awaitingMergeReview)
      throw conflict(`${t.key} isn't waiting for a merge review`);
    await this.finalize(taskId);
  }

  requestChanges(taskId: string, raw: unknown): void {
    const { comments } = RequestChangesInputSchema.parse(raw);
    const t = this.row(taskId);
    if (t.status !== 'NEEDS_HUMAN' || !t.pipelineState.awaitingMergeReview)
      throw conflict(`${t.key} isn't waiting for your review`);
    this.saveReview(taskId, null, 'human', {
      verdict: 'CHANGES_REQUESTED',
      summary: comments,
      comments: [],
    });
    this.patchState(taskId, { fixSource: 'human', awaitingMergeReview: false });
    this.d.db.update(tasks).set({ fixLoopCount: 0 }).where(eq(tasks.id, taskId)).run();
    this.d.tasks.transition(taskId, 'FIXING', 'You requested changes', 'user');
    this.schedule();
  }

  setProjectPaused(projectId: string, paused: boolean): PipelineStatusDto {
    this.project(projectId);
    this.d.db
      .insert(projectSettings)
      .values({ projectId, pipelinePaused: paused })
      .onConflictDoUpdate({ target: projectSettings.projectId, set: { pipelinePaused: paused } })
      .run();
    this.emitStatus(projectId);
    this.schedule();
    return this.status(projectId);
  }

  status(projectId: string): PipelineStatusDto {
    const cfg = this.projectConfig(projectId);
    const rows = this.d.db
      .select()
      .from(tasks)
      .where(
        and(eq(tasks.projectId, projectId), inArray(tasks.status, ['QUEUED', ...ACTIVE_STATUSES])),
      )
      .all();
    return {
      projectId,
      paused: cfg.paused,
      limit: cfg.maxTasks,
      queued: rows.filter((r) => r.status === 'QUEUED').length,
      running: rows
        .filter((r) => this.drivers.has(r.id))
        .map((r) => ({
          taskId: r.id,
          key: r.key,
          role: r.pipelineState.activeRole ?? null,
          engineId: r.pipelineState.activeEngine ?? null,
          runId: r.pipelineState.activeRunId ?? null,
        })),
    };
  }

  // ─── Read models ───────────────────────────────────────────────────────────

  runsOf(taskId: string): RunSummaryDto[] {
    this.row(taskId);
    return this.d.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.taskId, taskId))
      .orderBy(asc(agentRuns.startedAt))
      .all()
      .map((r) => ({
        id: r.id,
        role: r.role,
        engineId: r.engineId,
        model: r.model,
        attempt: r.attempt,
        status: r.status,
        resultSummary: r.resultSummary,
        errorKind: r.errorKind,
        errorMessage: r.errorMessage,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cacheReadTokens: r.cacheReadTokens,
        costUsd: r.costUsd,
        filesChanged: r.filesChanged,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        durationMs: r.durationMs,
      }));
  }

  reviewsOf(taskId: string): ReviewDto[] {
    this.row(taskId);
    const rows = this.d.db
      .select()
      .from(reviews)
      .where(eq(reviews.taskId, taskId))
      .orderBy(asc(reviews.createdAt))
      .all();
    const comments = rows.length
      ? this.d.db
          .select()
          .from(reviewComments)
          .where(
            inArray(
              reviewComments.reviewId,
              rows.map((r) => r.id),
            ),
          )
          .all()
      : [];
    return rows.map((r) => ({
      id: r.id,
      reviewer: r.reviewer,
      scope: r.scope,
      verdict: r.verdict,
      summary: r.summary,
      createdAt: r.createdAt,
      comments: comments
        .filter((c) => c.reviewId === r.id)
        .map((c) => ({
          id: c.id,
          filePath: c.filePath,
          line: c.line,
          severity: c.severity,
          body: c.body,
          resolved: c.resolved,
        })),
    }));
  }

  testsOf(taskId: string): TestResultDto[] {
    this.row(taskId);
    return this.d.db
      .select()
      .from(testResults)
      .where(eq(testResults.taskId, taskId))
      .orderBy(asc(testResults.createdAt))
      .all()
      .map((t) => ({
        id: t.id,
        passed: t.passed,
        total: t.total,
        failed: t.failed,
        skipped: t.skipped,
        testerPassed: t.testerPassed ?? null,
        buildPassed: t.buildPassed,
        checkResults: t.checkResults ?? null,
        commands: t.commands,
        summary: t.summary,
        log: t.log,
        createdAt: t.createdAt,
      }));
  }

  report(taskId: string): TaskReportDto | null {
    const doc = this.d.db
      .select()
      .from(documents)
      .where(and(eq(documents.taskId, taskId), eq(documents.kind, 'task_report')))
      .orderBy(desc(documents.updatedAt))
      .get();
    return doc
      ? { id: doc.id, title: doc.title, content: doc.content, updatedAt: doc.updatedAt }
      : null;
  }

  async diffOf(taskId: string): Promise<TaskDiffDto> {
    const task = this.row(taskId);
    const project = this.project(task.projectId);
    // Reverted and reopened, not rebuilt yet: the change that was undone.
    const merge =
      task.pipelineState.mergeCommit ??
      (task.worktreePath ? null : task.pipelineState.reverted?.mergeCommit);
    if (merge && (await gitops.revParse(project.localPath, merge)))
      return gitops.diff(project.localPath, `${merge}^1`, merge);
    return this.taskDiff(task, project);
  }

  history(taskId: string): TaskStatusChangeDto[] {
    return this.d.tasks.history(taskId);
  }

  // ─── Role runs ─────────────────────────────────────────────────────────────

  /**
   * Run one role through its engine and record it. Handles steering
   * (restart with the user's note, resuming the session), JSON outputs with
   * error-feedback retries, one automatic retry for transient failures, and
   * pausing on quota/auth problems. Returns null when the step must stop.
   */
  private async runRole<T>(
    task: TaskRow,
    driver: Driver,
    role: AgentRole,
    prompt: string,
    cwd: string,
    permission: PermissionProfile,
    schema: ZodType<T> | null,
    commit = false,
  ): Promise<RoleOutcome<T> | null> {
    const signal = driver.controller.signal;
    let engineId = this.engineFor(task, role);
    // Point the agent at the handoff notes (and, after an engine switch, at what earlier agents did).
    prompt += this.handoff?.prepareRun(task.id, role, engineId, cwd) ?? '';
    let nextPrompt = prompt;
    let resume: string | null = null;
    // Resuming after a quota/auth pause: continue the interrupted session when possible.
    const hint = this.row(task.id).pipelineState.resumeHint;
    if (hint && hint.role === role) {
      this.patchState(task.id, { resumeHint: null }, false);
      if (hint.sessionId && this.d.engines.adapter(engineId).capabilities.resume) {
        resume = hint.sessionId;
        nextPrompt = `You were interrupted (usage limit, login or an AI Harness restart) before finishing. Continue exactly where you left off and complete the task as originally instructed.${schema ? ' Finish with the JSON object described earlier.' : ''}`;
      } else if (hint.summary) {
        nextPrompt = `${prompt}\n\n## Progress before an interruption\nA previous attempt was interrupted (usage limit, login or an AI Harness restart). Its partial output:\n${hint.summary.slice(0, 6000)}\n\nCheck the working directory for work already done and continue from there.`;
      }
    }
    let jsonAttempts = 0;
    let failures = 0;
    for (let attempt = 1; ; attempt++) {
      if (signal.aborted) return null;
      const notes = this.row(task.id).pipelineState.notes ?? [];
      if (driver.steering && notes.length) {
        const list = notes.map((n) => `- ${n}`).join('\n');
        nextPrompt = resume
          ? `Message from the user while you were working:\n${list}\n\nContinue the task, taking this into account.${schema ? ' Finish with the JSON object described earlier.' : ''}`
          : `${prompt}\n\n## Messages from the user (follow these)\n${list}`;
      }
      driver.steering = false;
      if (notes.length) this.patchState(task.id, { notes: [] }, false);
      const head = commit ? await gitops.revParse(cwd, 'HEAD') : null;
      const runId = this.d.runs.start({
        projectId: task.projectId,
        taskId: task.id,
        role,
        engineId,
        prompt: nextPrompt,
        cwd,
        attempt,
      });
      this.patchState(task.id, { activeRole: role, activeEngine: engineId, activeRunId: runId });
      // A "— resuming" reason from a pause is stale once a run starts (maybe on another engine).
      const reasonNow = this.row(task.id).statusReason;
      if (reasonNow?.endsWith('— resuming')) {
        this.d.db
          .update(tasks)
          .set({ statusReason: `${ROLE_LABELS[role]} running on ${this.engineName(engineId)}` })
          .where(eq(tasks.id, task.id))
          .run();
        this.d.tasks.touch(task.id);
      }
      const runController = new AbortController();
      driver.runController = runController;
      const onAbort = () => runController.abort();
      signal.addEventListener('abort', onAbort);
      let result: AgentRunResultDto;
      try {
        result = await this.d.engines.run(
          engineId,
          {
            prompt: nextPrompt,
            cwd,
            permission,
            model: this.modelFor(task, role, engineId),
            effort: this.effortFor(task, engineId),
            resumeSessionId: resume,
            timeoutMs: STEP_TIMEOUT_MS,
            signal: runController.signal,
            context: { projectId: task.projectId, taskId: task.id, role },
          },
          this.d.runs.sink(runId),
        );
      } catch (err) {
        result = {
          status: 'failed',
          sessionId: null,
          finalText: '',
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          durationMs: 0,
          exitCode: null,
          error: {
            kind:
              err instanceof AppError && err.code === 'ENGINE_DISABLED'
                ? 'AUTH_EXPIRED'
                : 'UNKNOWN',
            message: (err as Error).message,
            resetAt: null,
          },
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        driver.runController = null;
      }
      if (result.sessionId)
        this.patchState(
          task.id,
          { sessions: { ...this.row(task.id).pipelineState.sessions, [role]: result.sessionId } },
          false,
        );

      // Commit whatever the agent changed, even on failure, so nothing is lost.
      let extra: { filesChanged?: string[]; diff?: string | null } = {};
      if (commit && existsSync(cwd)) {
        const c = await gitops.commitAll(
          cwd,
          `${task.key}: ${role}${result.status === 'succeeded' ? '' : ` (${result.status})`}\n\n${task.title}`,
        );
        if (c.commit && head)
          extra = {
            filesChanged: c.files,
            diff: (await gitops.diff(cwd, head, c.commit)).patch.slice(0, 100_000),
          };
        if (c.skippedSecrets.length)
          this.d.log.warn(
            { taskId: task.id, files: c.skippedSecrets },
            'refused to commit secret-looking files',
          );
      }

      // Implementers report finished subtasks; tick them off so nobody has to.
      if (result.status === 'succeeded' && (role === 'developer' || role === 'fixer')) {
        const done = parseSubtasksDone(result.finalText);
        if (done && (done === 'all' || done.length)) this.d.tasks.completeSubtasks(task.id, done);
      }

      let value: T | null = null;
      let invalid: string[] | null = null;
      if (result.status === 'succeeded' && schema) {
        try {
          const parsed = schema.safeParse(extractJson(result.finalText));
          if (parsed.success) value = parsed.data;
          else
            invalid = parsed.error.issues
              .slice(0, 10)
              .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
        } catch (err) {
          invalid = [(err as Error).message];
        }
      }
      this.d.runs.finish(runId, result, {
        ...extra,
        taskType: task.type,
        resultJson: value,
        resultSummary: invalid ? `Invalid ${role} output: ${invalid.join('; ')}` : undefined,
      });

      if (result.status === 'cancelled') {
        if (driver.steering && !signal.aborted) {
          resume = this.d.engines.adapter(engineId).capabilities.resume
            ? (result.sessionId ?? this.row(task.id).pipelineState.sessions?.[role] ?? null)
            : null;
          continue;
        }
        return null;
      }
      if (result.status === 'failed') {
        const e = result.error;
        if (e && (e.kind === 'QUOTA_EXPIRED' || e.kind === 'RATE_LIMIT')) {
          const fallback = this.fallbackFor(task.projectId, engineId);
          if (fallback) {
            // Continue on the fallback engine instead of pausing.
            this.d.db
              .update(tasks)
              .set({ roleEngines: { ...this.row(task.id).roleEngines, [role]: fallback } })
              .where(eq(tasks.id, task.id))
              .run();
            this.notify(
              task,
              'info',
              `${task.key} switched to ${this.engineName(fallback)}`,
              `${this.engineName(engineId)} hit its usage limit.`,
            );
            const partial = result.finalText.trim();
            engineId = fallback;
            resume = null;
            nextPrompt = partial
              ? `${prompt}\n\n## Progress before an interruption\nAnother engine started this step and was interrupted by a usage limit. Its partial output:\n${partial.slice(0, 6000)}\n\nCheck the working directory for work already done and continue from there.`
              : prompt;
            continue;
          }
          this.pauseFor(
            task,
            'PAUSED_QUOTA',
            `${this.engineName(engineId)} usage limit reached`,
            e.resetAt,
            e.message,
            { role, engineId, sessionId: result.sessionId, partial: result.finalText },
          );
          return null;
        }
        if (e?.kind === 'AUTH_EXPIRED') {
          this.pauseFor(
            task,
            'PAUSED_AUTH',
            `${this.engineName(engineId)} needs you to log in again`,
            null,
            e.message,
            { role, engineId, sessionId: result.sessionId, partial: result.finalText },
          );
          return null;
        }
        // A transient network error gets more attempts and a short backoff; a hard failure
        // (bad tool, crash) fails after the usual 2 so it doesn't spin.
        const transient = e?.kind === 'NETWORK';
        const maxAttempts = transient ? 3 : 2;
        if (++failures < maxAttempts) {
          if (transient) {
            await new Promise((r) => setTimeout(r, Math.min(2000 * 2 ** (failures - 1), 15_000)));
            if (signal.aborted) return null;
          }
          resume = null;
          nextPrompt = prompt;
          continue;
        }
        this.failTask(
          task.id,
          this.row(task.id).status,
          `${role} failed on ${this.engineName(engineId)}: ${e?.message ?? 'unknown error'}`,
        );
        return null;
      }
      if (invalid) {
        if (
          ++jsonAttempts < MAX_JSON_ATTEMPTS &&
          result.sessionId &&
          this.d.engines.adapter(engineId).capabilities.resume
        ) {
          resume = result.sessionId;
          nextPrompt = `Your final message could not be used:\n${invalid.map((x) => `- ${x}`).join('\n')}\n\nReply with ONLY the corrected JSON object.`;
          continue;
        }
        if (jsonAttempts < MAX_JSON_ATTEMPTS) {
          resume = null;
          nextPrompt = `${prompt}\n\nYour previous final message was invalid:\n${invalid.map((x) => `- ${x}`).join('\n')}`;
          continue;
        }
        this.failTask(
          task.id,
          this.row(task.id).status,
          `The ${role} returned invalid output ${MAX_JSON_ATTEMPTS} times`,
        );
        return null;
      }
      return { result, runId, value, invalid: null };
    }
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private advance(taskId: string, to: TaskStatus, reason: string) {
    this.patchState(taskId, { lastError: null, quotaProbe: 0 }, false);
    this.d.tasks.transition(taskId, to, reason, 'orchestrator');
  }

  private pauseFor(
    task: TaskRow,
    status: 'PAUSED_QUOTA' | 'PAUSED_AUTH',
    reason: string,
    resetAt: number | null,
    detail: string,
    run: { role: AgentRole; engineId: string; sessionId: string | null; partial: string },
  ) {
    const current = this.row(task.id);
    let resumeAt = resetAt;
    let probe = current.pipelineState.quotaProbe ?? 0;
    if (status === 'PAUSED_QUOTA' && !resumeAt) {
      // No reset time in the error: probe again with exponential backoff.
      const q = this.d.settings.get().quota;
      resumeAt =
        Date.now() + Math.min(q.probeInitialBackoffSec * 2 ** probe, q.probeMaxBackoffSec) * 1000;
      probe++;
    }
    const sessionId = run.sessionId ?? current.pipelineState.sessions?.[run.role] ?? null;
    const summary = this.redact(run.partial.trim().slice(0, 8000));
    const safeReason = this.redact(reason);
    const safeDetail = this.redact(detail);
    const lastStep =
      this.d.tasks
        .history(task.id)
        .filter((h) => h.to !== current.status)
        .at(-1)?.to ?? null;
    this.d.db
      .insert(checkpoints)
      .values({
        id: newId('chk'),
        taskId: task.id,
        runId: current.pipelineState.activeRunId ?? null,
        taskStatus: current.status,
        role: run.role,
        engineId: run.engineId,
        sessionId,
        branchName: current.branchName,
        lastCompletedStep: lastStep,
        notes: summary,
        data: { resumeAt, reason: safeReason },
      })
      .run();
    this.d.db
      .update(tasks)
      .set({ resumeToStatus: current.status, resumeAt })
      .where(eq(tasks.id, task.id))
      .run();
    this.patchState(
      task.id,
      {
        quotaProbe: probe,
        resumeHint: { role: run.role, sessionId, summary },
        lastError: {
          kind: status === 'PAUSED_QUOTA' ? 'QUOTA_EXPIRED' : 'AUTH_EXPIRED',
          message: safeDetail,
        },
      },
      false,
    );
    const when = resumeAt
      ? `resumes at ${new Date(resumeAt).toLocaleTimeString()}`
      : 'resumes after you log in';
    this.d.tasks.transition(task.id, status, `${safeReason} — ${when}`, 'orchestrator');
    this.notify(task, 'warning', `${task.key} paused`, `${safeReason}. It ${when} automatically.`);
  }

  /** Resume hint (and checkpoint) for a run interrupted by a daemon restart. */
  private restartHint(taskId: string, runId: string, reason: string): PipelineState['resumeHint'] {
    let detail;
    try {
      detail = this.d.runs.get(runId);
    } catch {
      return null;
    }
    const run = detail.run;
    // Still marked active at boot: it was cut off by a shutdown (cancelled) or crash (failed orphan).
    if (run.status === 'SUCCEEDED' || run.status === 'RUNNING') return null;
    if (run.status === 'FAILED' && !/daemon restart/i.test(run.errorMessage ?? '')) return null;
    const summary = this.redact(
      detail.events
        .map((e) => (e.event.kind === 'text' ? e.event.text : ''))
        .join('')
        .slice(-6000),
    );
    const t = this.row(taskId);
    this.d.db
      .insert(checkpoints)
      .values({
        id: newId('chk'),
        taskId,
        runId,
        taskStatus: t.status,
        role: run.role,
        engineId: run.engineId,
        sessionId: run.sessionId,
        branchName: t.branchName,
        lastCompletedStep: null,
        notes: summary,
        data: { reason },
      })
      .run();
    return { role: run.role, sessionId: run.sessionId, summary };
  }

  /** Resume quota pauses whose time has come (re-checking the engine) and auth pauses whose engine is active again. */
  private async resumePaused(): Promise<void> {
    const archived = this.archivedProjectIds();
    const paused = this.d.db
      .select()
      .from(tasks)
      .where(inArray(tasks.status, ['PAUSED_QUOTA', 'PAUSED_AUTH']))
      .all()
      .filter((t) => !archived.has(t.projectId));
    for (const t of paused) {
      const step = t.resumeToStatus;
      if (!step) continue;
      const engineId = this.engineFor(t, this.roleFor(step, t));
      if (t.status === 'PAUSED_QUOTA') {
        if (!t.resumeAt || t.resumeAt > Date.now()) continue;
        const engine = await this.d.engines.refresh(engineId).catch(() => null);
        if (
          engine?.authStatus === 'QUOTA_EXHAUSTED' &&
          engine.resetAt &&
          engine.resetAt > Date.now()
        ) {
          this.d.db
            .update(tasks)
            .set({
              resumeAt: engine.resetAt,
              statusReason: `${engine.displayName} usage limit reached — resumes at ${new Date(engine.resetAt).toLocaleTimeString()}`,
            })
            .where(eq(tasks.id, t.id))
            .run();
          this.d.tasks.touch(t.id);
          continue;
        }
      } else {
        // The engine shows ACTIVE only after its CLI probe passes and no real run has failed
        // sign-in since (see EngineRegistry.runAuthFailed). Still cap automatic resumes, so a
        // credential the probe can't see as broken doesn't loop pause → resume → 401 forever.
        const engine = this.safeEngine(engineId);
        if (engine?.authStatus !== 'ACTIVE') continue;
        const resumes = t.pipelineState.authResumes ?? 0;
        if (resumes >= MAX_AUTH_RESUMES) {
          const reason = `${engine.displayName} keeps failing to sign in — fix the login, run Test on the Agents page, then resume the task`;
          if (t.statusReason !== reason) {
            this.d.db.update(tasks).set({ statusReason: reason }).where(eq(tasks.id, t.id)).run();
            this.d.tasks.touch(t.id);
          }
          continue;
        }
        this.patchState(t.id, { authResumes: resumes + 1 }, false);
      }
      this.d.tasks.transition(
        t.id,
        step,
        t.status === 'PAUSED_QUOTA'
          ? 'Usage window renewed — resuming'
          : 'Logged in again — resuming',
        'orchestrator',
      );
      this.d.db
        .update(tasks)
        .set({ resumeToStatus: null, resumeAt: null })
        .where(eq(tasks.id, t.id))
        .run();
      this.d.tasks.touch(t.id);
      this.notify(
        t,
        'info',
        `${t.key} resumed`,
        `Continuing ${step.toLowerCase().replace(/_/g, ' ')}.`,
      );
    }
  }

  /** The agent role that works on a task in `status`. Error-fix tasks start with the Fixer. */
  private roleFor(status: TaskStatus, task?: Pick<TaskRow, 'origin' | 'pipelineState'>): AgentRole {
    if (status === 'IN_DEVELOPMENT' && task?.origin === 'error' && !task.pipelineState.conflictOf)
      return 'fixer';
    const map: Partial<Record<TaskStatus, AgentRole>> = {
      IN_REVIEW: 'reviewer',
      IN_TESTING: 'tester',
      FIXING: 'fixer',
      DOCUMENTING: 'documenter',
    };
    return map[status] ?? 'developer';
  }

  /** Fallback engine for `engineId` in this project, if fallback is enabled and that engine is ready. */
  private fallbackFor(projectId: string, engineId: string): string | null {
    const ps = this.d.db
      .select()
      .from(projectSettings)
      .where(eq(projectSettings.projectId, projectId))
      .get();
    const enabled = (ps?.fallbackEnabled ?? false) || this.d.settings.get().quota.fallbackEnabled;
    const target = ps?.engineFallback?.[engineId];
    if (!enabled || !target || target === engineId) return null;
    const e = this.safeEngine(target);
    return e && e.enabled && e.installed && e.authStatus === 'ACTIVE' ? target : null;
  }

  private safeEngine(engineId: string) {
    try {
      return this.d.engines.get(engineId);
    } catch {
      return null;
    }
  }

  checkpointsOf(taskId: string): CheckpointDto[] {
    this.row(taskId);
    return this.d.db
      .select()
      .from(checkpoints)
      .where(eq(checkpoints.taskId, taskId))
      .orderBy(asc(checkpoints.createdAt))
      .all()
      .map((c) => ({
        id: c.id,
        taskStatus: c.taskStatus,
        role: c.role,
        engineId: c.engineId,
        sessionId: c.sessionId,
        branchName: c.branchName,
        lastCompletedStep: c.lastCompletedStep,
        notes: c.notes,
        createdAt: c.createdAt,
      }));
  }

  private failTask(taskId: string, step: TaskStatus, message: string) {
    const t = this.row(taskId);
    if (!ACTIVE_STATUSES.includes(t.status) && t.status !== 'QUEUED') return;
    const safeMessage = this.redact(message);
    this.d.db
      .update(tasks)
      .set({ resumeToStatus: ACTIVE_STATUSES.includes(step) ? step : null })
      .where(eq(tasks.id, taskId))
      .run();
    this.patchState(taskId, { lastError: { kind: 'UNKNOWN', message: safeMessage } }, false);
    this.d.tasks.transition(taskId, 'FAILED', safeMessage.slice(0, 500), 'orchestrator');
    this.notify(t, 'error', `${t.key} failed`, safeMessage.slice(0, 300));
  }

  private needsHuman(task: TaskRow, reason: string, state: Partial<PipelineState>) {
    const safeReason = this.redact(reason);
    const safeState: Partial<PipelineState> = state.lastError
      ? { ...state, lastError: { ...state.lastError, message: this.redact(state.lastError.message) } }
      : state;
    this.patchState(task.id, safeState, false);
    const current = this.row(task.id);
    if (current.status === 'NEEDS_HUMAN') {
      this.d.db.update(tasks).set({ statusReason: safeReason }).where(eq(tasks.id, task.id)).run();
      this.d.tasks.touch(task.id);
    } else {
      this.d.tasks.transition(task.id, 'NEEDS_HUMAN', safeReason, 'orchestrator');
    }
    this.notify(task, 'warning', `${task.key} needs you`, safeReason);
  }

  private patchState(taskId: string, patch: Partial<PipelineState>, emit = true) {
    const row = this.d.db
      .select({ s: tasks.pipelineState })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    if (!row) return;
    this.d.db
      .update(tasks)
      .set({ pipelineState: { ...row.s, ...patch } })
      .where(eq(tasks.id, taskId))
      .run();
    if (emit) this.d.tasks.touch(taskId);
  }

  /** The task's change: everything on its branch since it forked from the working branch. */
  private async taskDiff(task: TaskRow, project: ProjectRow): Promise<TaskDiffDto> {
    const empty: TaskDiffDto = { base: null, head: null, files: [], patch: '', truncated: false };
    const inWorktree = !!task.worktreePath && existsSync(task.worktreePath);
    const dir = inWorktree ? task.worktreePath! : project.localPath;
    const head = inWorktree ? 'HEAD' : task.branchName;
    if (!head || !(await gitops.revParse(dir, head))) return empty;
    const working = await gitops.revParse(dir, task.baseBranch ?? project.workingBranch ?? 'main');
    const base =
      (working && (await gitops.mergeBase(dir, working, head))) || task.pipelineState.baseCommit;
    return base ? gitops.diff(dir, base, head) : empty;
  }

  private context(task: TaskRow, project: ProjectRow): RoleContext {
    const dto = this.d.tasks.get(task.id);
    const memory = this.d.memory.forPrompt(
      project.id,
      [dto.title, dto.description, ...dto.acceptanceCriteria, ...dto.affectedAreas].join(' '),
      undefined,
      task.id,
    );
    const deps = this.dependencyRows(task.id).map((d) => ({
      key: d.key,
      title: d.title,
      summary: d.pipelineState.reverted
        ? 'This was merged and then reverted: its changes are not in the code.'
        : (this.d.db
            .select({ c: documents.content })
            .from(documents)
            .where(and(eq(documents.taskId, d.id), eq(documents.kind, 'task_report')))
            .get()
            ?.c.split('\n')
            .find((l) => l.trim() && !l.startsWith('#')) ?? null),
    }));
    return {
      project: {
        name: project.name,
        description: project.description,
        origin: project.origin,
        stack: project.stack,
        stackPreferences: project.stackPreferences,
        commands: project.commands as Record<string, string | null>,
        conventions: project.onboardingReport?.conventions ?? [],
        mobileProjects: project.onboardingReport?.mobileProjects,
        unsupportedMobileProjects: project.onboardingReport?.unsupportedMobileProjects,
        legacy: project.legacy ?? null,
        pipelines: pipelineNotes(detectPipelines(task.worktreePath ?? project.localPath)),
      },
      memory,
      memoryBudget: this.d.settings.get().memory.maxPromptChars,
      task: dto,
      dependencies: deps,
      branch: task.branchName ?? '',
      workingBranch: task.baseBranch ?? project.workingBranch ?? 'main',
      notes: task.pipelineState.notes ?? [],
    };
  }

  private fixInput(task: TaskRow, source: FixSource): FixInput {
    if (source === 'pull_request')
      return { source, failure: task.pipelineState.pr?.feedbackText ?? undefined };
    if (source === 'failure')
      return { source, failure: task.pipelineState.failureNote ?? undefined };
    if (source === 'tests' || source === 'test_quality') {
      const t = this.latestTests(task.id);
      return { source, testSummary: t?.summary, failures: t ? [t.summary] : [], checkLog: t?.log };
    }
    const r = this.latestReview(task.id, source === 'test_review' ? 'tests' : 'code');
    if (source === 'human') return { source, humanComments: r?.summary };
    return {
      source,
      review: r
        ? {
            summary: r.summary,
            comments: r.comments.map((c) => ({
              file: c.filePath,
              line: c.line,
              severity: c.severity,
              body: c.body,
            })),
          }
        : undefined,
    };
  }

  private lastProblem(task: TaskRow): string {
    const source = task.pipelineState.fixSource;
    if (source === 'pull_request')
      return task.pipelineState.pr?.feedback ?? 'pull request feedback';
    if (source === 'tests' || source === 'test_quality')
      return this.latestTests(task.id)?.summary.slice(0, 300) ?? 'tests failing';
    return (
      this.latestReview(task.id, source === 'test_review' ? 'tests' : 'code')?.summary.slice(
        0,
        300,
      ) ?? 'review still requesting changes'
    );
  }

  private latestReview(taskId: string, scope: ReviewScope): ReviewDto | null {
    return this.reviewsOf(taskId).findLast((r) => r.scope === scope) ?? null;
  }

  private latestTests(taskId: string): TestResultDto | null {
    return this.testsOf(taskId).at(-1) ?? null;
  }

  private lastRunSummary(taskId: string, roles: AgentRole[]): string | null {
    return (
      this.d.db
        .select({ s: agentRuns.resultSummary })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, taskId),
            inArray(agentRuns.role, roles),
            eq(agentRuns.status, 'SUCCEEDED'),
          ),
        )
        .orderBy(desc(agentRuns.startedAt))
        .get()?.s ?? null
    );
  }

  private saveReview(
    taskId: string,
    runId: string | null,
    reviewer: 'agent' | 'human',
    r: ReviewOutput,
    scope: ReviewScope = 'code',
  ): string {
    const id = newId('rev');
    this.d.db.transaction((tx) => {
      tx.insert(reviews)
        .values({
          id,
          taskId,
          runId,
          reviewer,
          scope,
          verdict: r.verdict,
          summary: this.redact(r.summary),
        })
        .run();
      for (const c of r.comments)
        tx.insert(reviewComments)
          .values({
            id: newId('rc'),
            reviewId: id,
            filePath: c.file ?? null,
            line: c.line ?? null,
            severity: c.severity,
            body: this.redact(c.body),
          })
          .run();
    });
    return id;
  }

  private async writeReport(task: TaskRow, project: ProjectRow, doc: DocOutput) {
    const d = await this.taskDiff(task, project);
    const runs = this.runsOf(task.id);
    const revs = this.reviewsOf(task.id);
    const tests = this.latestTests(task.id);
    const redact = (s: string) => this.redact(s);
    const withheld =
      task.worktreePath && existsSync(task.worktreePath)
        ? await gitops.withheldSecrets(task.worktreePath).catch(() => [])
        : [];
    const byRole = new Map<string, { tokens: number; cost: number; runs: number }>();
    for (const r of runs) {
      const e = byRole.get(r.role) ?? { tokens: 0, cost: 0, runs: 0 };
      byRole.set(r.role, {
        tokens: e.tokens + r.inputTokens + r.outputTokens + r.cacheReadTokens,
        cost: e.cost + r.costUsd,
        runs: e.runs + 1,
      });
    }
    const systemChecksSection = tests?.checkResults?.length
      ? formatCheckSummary(tests.checkResults)
      : tests
        ? '- Independent Harness checks: NOT EXECUTED (legacy or unrecorded check state)'
        : '- Independent Harness checks: NOT EXECUTED (no test run recorded)';
    const overallGateLine = tests
      ? `- Overall verification gate: ${tests.passed ? 'Passed' : 'Failed'}`
      : '';
    const testerOutcome =
      tests?.testerPassed === true
        ? 'Reported Passed'
        : tests?.testerPassed === false
          ? 'Reported Failed'
          : 'Not recorded (legacy test run)';
    const testerSelfReportSection = tests
      ? [
          `### Tester-Agent Self-Report`,
          `- Outcome: ${testerOutcome}${tests.total !== null ? ` — ${tests.total} tests, ${tests.failed ?? 0} failed` : ''}`,
          `- Self-reported build: ${tests.buildPassed === null ? 'Not reported' : tests.buildPassed ? 'Passed' : 'Failed'}`,
          `- Summary: ${tests.summary}`,
        ].join('\n')
      : '';

    const systemPrereqs: string[] = [];
    if (withheld.length > 0) {
      systemPrereqs.push(
        `Withheld sensitive files not committed to git (configure locally if needed): ${withheld.map((f) => `\`${f}\``).join(', ')}`,
      );
    }
    const hasRunOrServices =
      Boolean(project.commands.run?.trim()) || Boolean(project.commands.services?.length);
    const missingCmds = (['build', 'test', 'run'] as const).filter((k) =>
      k === 'run'
        ? !hasRunOrServices
        : !(project.commands as Record<string, string | null | undefined>)[k]?.trim(),
    );
    if (missingCmds.length > 0) {
      systemPrereqs.push(`Unconfigured project commands: ${missingCmds.map((k) => `\`${k}\``).join(', ')}`);
    }
    for (const m of project.onboardingReport?.mobileProjects ?? []) {
      const platforms = m.targetPlatforms.length ? ` [${m.targetPlatforms.join(', ')}]` : '';
      systemPrereqs.push(`Mobile target detected: \`${m.path}\` (${m.framework}, ${m.projectType}${platforms})`);
    }

    const rawContent = [
      `# ${task.key}: ${task.title}`,
      doc.summary,
      // The Documenter often brings its own headings; only add one when it didn't.
      /^\s*#/.test(doc.report) ? doc.report : `## What changed\n${doc.report}`,
      `## Files changed (${d.files.length})\n${d.files.map((f) => `- \`${f.path}\` — ${f.status}, +${f.additions} −${f.deletions}`).join('\n') || '- none'}`,
      doc.docsUpdated.length
        ? `## Documentation updated\n${doc.docsUpdated.map((f) => `- \`${f}\``).join('\n')}`
        : '',
      `## Review\n${revs.map((r, i) => `${i + 1}. ${r.reviewer === 'human' ? 'You' : r.scope === 'tests' ? 'Reviewer (tests)' : 'Reviewer'}: **${r.verdict === 'APPROVE' ? 'approved' : 'changes requested'}** — ${r.summary}`).join('\n') || 'No reviews.'}`,
      `## Verification Status (System-Verified)\n${[overallGateLine, systemChecksSection].filter(Boolean).join('\n')}${testerSelfReportSection ? `\n\n${testerSelfReportSection}` : ''}`,
      task.pipelineState.browserCheck ? formatBrowserCheck(task.pipelineState.browserCheck) : '',
      `## System-Detected Prerequisites (Harness-Observed)\n${systemPrereqs.length ? systemPrereqs.map((p) => `- ${p}`).join('\n') : 'None detected.'}`,
      `## Token usage\n| Role | Runs | Tokens | Cost |\n|---|---|---|---|\n${[...byRole].map(([role, u]) => `| ${role} | ${u.runs} | ${u.tokens.toLocaleString()} | $${u.cost.toFixed(4)} |`).join('\n')}`,
      doc.manualSteps.length
        ? `## Suggested Manual Follow-Ups (Documenter-Reported — Unverified Advisory)\n${doc.manualSteps.map((s) => `- ${s}`).join('\n')}`
        : '',
      doc.limitations.length
        ? `## Known Limitations (Documenter-Reported)\n${doc.limitations.map((l) => `- ${l}`).join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const content = redact(rawContent);
    const existing = this.d.db
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.taskId, task.id), eq(documents.kind, 'task_report')))
      .get();
    if (existing)
      this.d.db
        .update(documents)
        .set({ content, title: redact(`${task.key}: ${task.title}`) })
        .where(eq(documents.id, existing.id))
        .run();
    else
      this.d.db
        .insert(documents)
        .values({
          id: newId('doc'),
          projectId: task.projectId,
          taskId: task.id,
          kind: 'task_report',
          title: redact(`${task.key}: ${task.title}`),
          content,
        })
        .run();
    // Task memory: what it delivered, the decisions it made and the files it touched.
    const decisions = doc.memory.filter((m) => m.kind === 'decision' || m.kind === 'architecture');
    const taskMemory = redact(
      [
        doc.summary,
        decisions.length
          ? `Decisions:\n${decisions.map((m) => `- ${m.title}: ${m.content}`).join('\n')}`
          : '',
        d.files.length
          ? `Files touched: ${d.files
              .slice(0, 40)
              .map((f) => f.path)
              .join(', ')}${d.files.length > 40 ? ` (+${d.files.length - 40} more)` : ''}`
          : '',
        doc.limitations.length ? `Known limitations: ${doc.limitations.join('; ')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
    this.d.db.transaction((tx) => {
      tx.delete(memoryEntries)
        .where(and(eq(memoryEntries.taskId, task.id), eq(memoryEntries.source, 'documenter')))
        .run();
      tx.insert(memoryEntries)
        .values({
          id: newId('mem'),
          scope: 'task',
          projectId: task.projectId,
          taskId: task.id,
          kind: 'feature',
          title: redact(`${task.key}: ${task.title}`),
          content: taskMemory,
          source: 'documenter',
          tags: [task.key],
        })
        .run();
      // Already in project memory (e.g. documented again after a pull request follow-up): skip.
      const known = new Set(
        tx
          .select({ kind: memoryEntries.kind, title: memoryEntries.title })
          .from(memoryEntries)
          .where(
            and(eq(memoryEntries.projectId, task.projectId), eq(memoryEntries.scope, 'project')),
          )
          .all()
          .map((r) => `${r.kind}:${r.title.trim().toLowerCase()}`),
      );
      for (const m of doc.memory) {
        const key = `${m.kind}:${redact(m.title).trim().toLowerCase()}`;
        if (known.has(key)) continue;
        known.add(key);
        tx.insert(memoryEntries)
          .values({
            id: newId('mem'),
            scope: 'project',
            projectId: task.projectId,
            kind: m.kind,
            title: redact(m.title),
            content: redact(m.content),
            source: 'documenter',
            tags: [task.key],
          })
          .run();
      }
    });
  }

  /** Dependencies that still count — cancelled ones are dropped (no branch merge, no context). */
  private dependencyRows(taskId: string): TaskRow[] {
    const ids = this.d.db
      .select({ d: taskDependencies.dependsOnTaskId })
      .from(taskDependencies)
      .where(eq(taskDependencies.taskId, taskId))
      .all()
      .map((r) => r.d);
    return ids.length
      ? this.d.db
          .select()
          .from(tasks)
          .where(and(inArray(tasks.id, ids), sql`${tasks.status} <> 'CANCELLED'`))
          .all()
      : [];
  }

  private dependentRows(taskId: string): TaskRow[] {
    return this.d.db
      .select({ t: tasks })
      .from(taskDependencies)
      .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
      .where(eq(taskDependencies.dependsOnTaskId, taskId))
      .all()
      .map((r) => r.t);
  }

  /** Keys of tasks that (directly or not) depend on this one and have work on their own branch. */
  private dependentsInProgress(taskId: string): string[] {
    const keys: string[] = [];
    const seen = new Set([taskId]);
    const queue = [taskId];
    for (let id = queue.shift(); id; id = queue.shift())
      for (const d of this.dependentRows(id)) {
        if (seen.has(d.id)) continue;
        seen.add(d.id);
        queue.push(d.id);
        const settled = ['DONE', 'CANCELLED', 'DRAFT'].includes(d.status);
        if (ACTIVE_STATUSES.includes(d.status) || (!settled && d.branchName)) keys.push(d.key);
      }
    return keys;
  }

  private engineFor(task: TaskRow, role: AgentRole): string {
    const ps = this.d.db
      .select({ r: projectSettings.roleEngines })
      .from(projectSettings)
      .where(eq(projectSettings.projectId, task.projectId))
      .get();
    // Task override → project override → global default; an engine that isn't installed
    // (or is disabled) is skipped so a stale choice doesn't fail the step.
    const chain = [task.roleEngines[role], ps?.r[role], this.d.settings.get().defaultEngines[role]];
    const set = chain.filter((x): x is string => !!x);
    const usable = set.find((id) => {
      const e = this.safeEngine(id);
      return !!e && e.installed && e.enabled;
    });
    return usable ?? set[0]!;
  }

  /**
   * The model for a role on a task:
   *   task.roleModels[role] → project.roleModels[role] → global roleModels[role] → routing model → null.
   * A null result lets the engine fall back to its own default model (then the CLI default).
   * The routing-profile model is only used when the chosen engine actually offers it, so a
   * profile tuned for one engine never hands an unknown model id to another.
   */
  private modelFor(task: TaskRow, role: AgentRole, engineId: string): string | null {
    const ps = this.d.db
      .select({ m: projectSettings.roleModels })
      .from(projectSettings)
      .where(eq(projectSettings.projectId, task.projectId))
      .get();
    // Task → project. A model that belongs to another engine (project on "haiku", task
    // routed to Codex) is skipped with a warning instead of being passed as `--model haiku`.
    for (const model of [
      task.roleModels[role],
      ps?.m[role],
      this.d.settings.get().roleModels[role],
    ]) {
      if (!model) continue;
      if (!this.modelForeignTo(engineId, model)) return model;
      this.warnSkippedModel(task, role, engineId, model);
    }
    const rule = this.routingRule(task);
    if (rule?.model && this.engineOffersModel(engineId, rule.model)) return rule.model;
    return null;
  }

  /** Reasoning effort: task → project → null (CLI default); dropped for engines without it. */
  private effortFor(task: TaskRow, engineId: string): Effort | null {
    if (!this.safeEngine(engineId)?.capabilities.effort) return null;
    // task → project → routing (by complexity) → global default → CLI default.
    if (task.effort) return task.effort;
    const projectEffort = this.d.db
      .select({ e: projectSettings.effort })
      .from(projectSettings)
      .where(eq(projectSettings.projectId, task.projectId))
      .get()?.e;
    if (projectEffort) return projectEffort;
    const rule = this.routingRule(task);
    if (rule?.effort) return rule.effort;
    return this.d.settings.get().effort ?? null;
  }

  /** Effective monthly budget (USD) for a project: its own cap, else the global cap, else null (off). */
  private budgetFor(projectId: string): number | null {
    const p = this.d.db
      .select({ b: projectSettings.monthlyBudgetUsd })
      .from(projectSettings)
      .where(eq(projectSettings.projectId, projectId))
      .get()?.b;
    const global = this.d.settings.get().monthlyBudgetUsd;
    const cap = p ?? global ?? null;
    return cap && cap > 0 ? cap : null;
  }

  /** This project's recorded spend (USD) since the start of the current month. */
  private monthToDateCostUsd(projectId: string): number {
    const d = new Date();
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    return (
      this.d.db
        .select({ c: sql<number>`coalesce(sum(${usageRecords.costUsd}), 0)` })
        .from(usageRecords)
        .where(
          and(
            eq(usageRecords.projectId, projectId),
            sql`${usageRecords.recordedAt} >= ${monthStart}`,
          ),
        )
        .get()?.c ?? 0
    );
  }

  private engineOffersModel(engineId: string, model: string): boolean {
    return this.safeEngine(engineId)?.models.some((m) => m.id === model) ?? false;
  }

  /**
   * True when `model` is clearly meant for a different engine: this engine lists its models,
   * doesn't list this one, and another engine does. Unknown ids (a custom model typed by hand)
   * are passed through so a newer model than the static list still works.
   */
  private modelForeignTo(engineId: string, model: string): boolean {
    const engine = this.safeEngine(engineId);
    if (!engine?.models.length || this.engineOffersModel(engineId, model)) return false;
    return this.d.engines
      .list()
      .some((e) => e.id !== engineId && e.models.some((m) => m.id === model));
  }

  private readonly skippedModelWarnings = new Set<string>();
  private warnSkippedModel(task: TaskRow, role: AgentRole, engineId: string, model: string) {
    const key = `${task.id}:${role}:${engineId}:${model}`;
    if (this.skippedModelWarnings.has(key)) return;
    this.skippedModelWarnings.add(key);
    const label = (
      this.d.engines
        .list()
        .flatMap((e) => e.models)
        .find((m) => m.id === model)?.label ?? model
    ).replace(/\s*\(latest\)$/, '');
    const engine = this.engineName(engineId);
    this.notify(
      task,
      'warning',
      `${label} isn’t available on ${engine}`,
      `${task.key} ${role}: using the ${engine} default model instead.`,
    );
  }

  /** The complexity-routing rule for a task, or null when routing is off (full pipeline). */
  private routingRule(
    task: Pick<TaskRow, 'projectId' | 'complexity' | 'pipelineState'>,
  ): RoutingRule | null {
    // Conflict-resolution tasks always run the full pipeline (merge safety).
    if (task.pipelineState.conflictOf) return null;
    const override = this.d.db
      .select({ r: projectSettings.routing })
      .from(projectSettings)
      .where(eq(projectSettings.projectId, task.projectId))
      .get()?.r;
    const routing = resolveRouting(this.d.settings.get().routing, override);
    return routingRuleFor(routing, task.complexity);
  }

  /** Whether this task should take the LITE pipeline (Develop → Merge, skipping review/test/docs). */
  private isLite(task: Pick<TaskRow, 'projectId' | 'complexity' | 'pipelineState'>): boolean {
    return this.routingRule(task)?.pipeline === 'lite';
  }

  private engineName(engineId: string): string {
    try {
      return this.d.engines.get(engineId).displayName;
    } catch {
      return engineId;
    }
  }

  private projectConfig(projectId: string) {
    const s = this.d.settings.get();
    const ps = this.d.db
      .select()
      .from(projectSettings)
      .where(eq(projectSettings.projectId, projectId))
      .get();
    return {
      paused: ps?.pipelinePaused ?? false,
      maxTasks: ps?.maxConcurrentTasks ?? s.concurrency.maxTasksPerProject,
      maxFixLoops: ps?.maxFixLoops ?? s.pipeline.maxFixLoops,
      requireHumanReview: ps?.requireHumanReview ?? s.pipeline.requireHumanReviewBeforeMerge,
      mergeStrategy: ps?.mergeStrategy ?? s.pipeline.mergeStrategy,
      autoPush: ps?.autoPush ?? s.pipeline.autoPushWorkingBranch,
      checkTestsFailWithoutChange: s.pipeline.checkTestsFailWithoutChange,
      reviewTests: s.pipeline.reviewTests,
    };
  }

  /** Auto-push after a merge or revert. Never fails the task: a failed push is reported and left to you. */
  private async publishWorking(
    task: TaskRow,
    working: string,
    state = `${task.key} is merged locally.`,
  ): Promise<void> {
    if (!this.d.publish) return;
    try {
      await this.d.publish(task.projectId, working);
      this.d.log.info({ taskId: task.id, branch: working }, 'auto-pushed working branch');
    } catch (err) {
      const message = this.redact((err as Error).message);
      this.d.log.warn({ message, taskId: task.id, branch: working }, 'auto-push failed');
      this.notify(task, 'warning', `Couldn’t push ${working}`, `${state} ${message}`);
    }
  }

  private notify(
    task: TaskRow,
    level: 'info' | 'success' | 'warning' | 'error',
    title: string,
    message?: string,
  ) {
    this.d.bus.emit(
      'notification',
      {
        level,
        title: this.redact(title),
        message: message !== undefined ? this.redact(message) : undefined,
        projectId: task.projectId,
        taskId: task.id,
      },
      [Topics.global, Topics.project(task.projectId)],
    );
  }

  private emitStatus(projectId: string) {
    this.d.bus.emit('pipeline.updated', { status: this.status(projectId) }, [
      Topics.project(projectId),
    ]);
  }

  private row(taskId: string): TaskRow {
    const t = this.d.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!t) throw notFound('Task');
    return t;
  }

  private project(projectId: string): ProjectRow {
    const p = this.d.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!p) throw notFound('Project');
    return p;
  }
}

/** A pull request just opened: nothing is known about its checks and reviews yet. */
function newPullRequest(repo: string, pr: { number: number; url: string }): PullRequestState {
  return {
    ...pr,
    repo,
    state: 'open',
    ci: null,
    review: 'none',
    rounds: 0,
    updates: 0,
    feedback: null,
    waiting: null,
    error: null,
    handledShas: [],
    handledComments: [],
  };
}

/** Where a fix goes next: back to the step that found the problem. */
function fixReturnsTo(source: FixSource): TaskStatus {
  return source === 'tests' || source === 'test_quality' || source === 'test_review'
    ? 'IN_TESTING'
    : 'IN_REVIEW';
}
