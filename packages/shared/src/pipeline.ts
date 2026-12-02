import type { PmsConflictDto } from './integrations';
import { z } from 'zod';
import type { AgentRole, EngineErrorKind, MemoryKind, RunStatus } from './enums';
import { MEMORY_KINDS } from './enums';

// ─── Persisted per-task pipeline state (tasks.pipeline_state) ────────────────

/**
 * What a fix addresses. `test_quality`: the tests still pass with the change reverted;
 * `test_review`: the Reviewer asked for better tests. Both return to testing.
 */
export const FIX_SOURCES = [
  'review',
  'tests',
  'test_quality',
  'test_review',
  'human',
  'failure',
  'ci',
] as const;
export type FixSource = (typeof FIX_SOURCES)[number];

/** What a review looked at: the change itself, or (after testing) the tests for it. */
export const REVIEW_SCOPES = ['code', 'tests'] as const;
export type ReviewScope = (typeof REVIEW_SCOPES)[number];

/** One CI check on the task branch's head commit (a GitHub check run or commit status). */
export interface CiCheckDto {
  name: string;
  /** success, failure, neutral, skipped, cancelled, timed_out, action_required… or pending. */
  conclusion: string;
  url: string | null;
  /** Why it failed: the check's output summary and annotations (failed checks only). */
  details: string | null;
}

/** Outcome of waiting for CI on the task branch before merging. */
export interface CiResultDto {
  /** `none`: no checks showed up (no workflows for this branch), so it wasn't gated. */
  status: 'passed' | 'failed' | 'timeout' | 'none';
  sha: string;
  checks: CiCheckDto[];
  at: number;
}

/** Outcome of opening the app in a headless browser after the tests pass. */
export type BrowserCheckDto =
  | {
      status: 'passed' | 'failed';
      url: string;
      /** HTTP status of the page, when it answered. */
      httpStatus: number | null;
      /** Uncaught page errors and failed loads: these fail the check. */
      errors: string[];
      /** Console errors: reported, but don't fail the check on their own. */
      consoleErrors: string[];
      /** A screenshot was saved (served from the task's browser-check endpoint). */
      screenshot: boolean;
      at: number;
    }
  | {
      /** Didn't run: no run command, no browser installed, or the app never came up. */
      status: 'skipped';
      reason: string;
      at: number;
    };

export interface PipelineState {
  /** Commit the task branch started from (diff base). */
  baseCommit?: string;
  /** What the next fix addresses and where it returns to. */
  fixSource?: FixSource;
  /** What failed, for a fix you requested on a failed task. */
  failureNote?: string | null;
  /** Role currently running, if any (also tells the UI what is happening). */
  activeRole?: AgentRole | null;
  activeEngine?: string | null;
  activeRunId?: string | null;
  /** Most recent CLI session per role (used to resume or steer). */
  sessions?: Partial<Record<AgentRole, string>>;
  /** Messages from the user to deliver to the agent on its next run. */
  notes?: string[];
  lastReviewId?: string | null;
  lastTestResultId?: string | null;
  /**
   * HEAD commit at which the tests last passed every check, while the test review is
   * pending. A resumed task at this same commit skips straight to the test review.
   */
  testsPassedAt?: string | null;
  /** Set while waiting for "require my review before merge". */
  awaitingMergeReview?: boolean;
  /** Why the task is blocked when it isn't about dependencies. */
  blockedBy?: { kind: 'conflict'; taskId: string } | null;
  /** For conflict-resolution tasks: the task whose branch they continue. */
  conflictOf?: string | null;
  /** For conflict-resolution tasks: files that conflicted. */
  conflictFiles?: string[];
  mergeCommit?: string | null;
  mergedInto?: string | null;
  lastError?: { kind: EngineErrorKind | 'MERGE' | 'VERIFY'; message: string } | null;
  /** Consecutive quota pauses without a known reset time (drives backoff). */
  quotaProbe?: number;
  /** Automatic resumes after an auth pause; capped so a broken credential can't loop. */
  authResumes?: number;
  /** Stopped because the task reached its spend cap (cleared when you retry). */
  costCapHit?: boolean;
  /** Extra spend (USD) granted on top of the cap by retrying after it was hit. */
  costAllowanceUsd?: number;
  /** Latest browser check of the running app. */
  browserCheck?: BrowserCheckDto | null;
  /** HEAD commit the Documenter last documented; a resume at the same commit skips re-documenting. */
  documentedAt?: string | null;
  /** Latest CI result on GitHub for the task branch. */
  ci?: CiResultDto | null;
  /** Set when the task's merge was reverted on the working branch. */
  reverted?: { commit: string; branch: string; at: number } | null;
  /** Set when resuming after a pause: continue the interrupted role's session. */
  resumeHint?: { role: AgentRole; sessionId: string | null; summary: string } | null;
  /** The PMS ticket changed while the task was in progress. */
  pmsConflict?: PmsConflictDto | null;
  /** Hash of the ticket fields last accepted from the PMS (change detection). */
  pmsSeen?: string;
  /** Hash of the ticket as shown in `pmsConflict` (accepted when it's resolved). */
  pmsPendingSeen?: string;
}

export interface TaskPipelineDto {
  branch: string | null;
  fixLoops: number;
  activeRole: AgentRole | null;
  activeEngine: string | null;
  activeRunId: string | null;
  awaitingMergeReview: boolean;
  blockedReason: string | null;
  pullRequestUrl: string | null;
  resumeAt: number | null;
  tokens: number;
  costUsd: number;
  lastError: string | null;
  browserCheck: BrowserCheckDto | null;
  ci: CiResultDto | null;
  /** The merge was undone by this revert commit. */
  reverted: { commit: string; branch: string; at: number } | null;
  /** Merged locally into the working branch, so it can be reverted. */
  revertible: boolean;
}

// ─── Structured role outputs ─────────────────────────────────────────────────

export const REVIEW_SEVERITIES = ['info', 'minor', 'major', 'blocker'] as const;

export const ReviewOutputSchema = z.object({
  verdict: z.preprocess(
    (v) =>
      typeof v === 'string'
        ? v
            .trim()
            .toUpperCase()
            .replace(/[\s-]+/g, '_')
        : v,
    z.enum(['APPROVE', 'CHANGES_REQUESTED']),
  ),
  summary: z.string().trim().min(1).max(4000),
  comments: z
    .array(
      z.object({
        file: z.string().trim().max(500).nullable().optional(),
        line: z.coerce.number().int().positive().nullable().optional(),
        severity: z.preprocess(
          (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
          z.enum(REVIEW_SEVERITIES),
        ),
        body: z.string().trim().min(1).max(4000),
      }),
    )
    .max(50)
    .default([]),
});
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>;

export const TestOutputSchema = z.object({
  passed: z.boolean(),
  summary: z.string().trim().min(1).max(4000),
  total: z.number().int().nonnegative().nullable().optional(),
  failed: z.number().int().nonnegative().nullable().optional(),
  skipped: z.number().int().nonnegative().nullable().optional(),
  buildPassed: z.boolean().nullable().optional(),
  commands: z.array(z.string().max(500)).max(20).default([]),
  failures: z.array(z.string().max(2000)).max(30).default([]),
  testsAdded: z.array(z.string().max(500)).max(50).default([]),
});
export type TestOutput = z.infer<typeof TestOutputSchema>;

export const DocOutputSchema = z.object({
  summary: z.string().trim().min(1).max(2000),
  report: z.string().trim().min(1).max(20_000),
  docsUpdated: z.array(z.string().max(500)).max(30).default([]),
  limitations: z.array(z.string().max(1000)).max(20).default([]),
  memory: z
    .array(
      z.object({
        kind: z.preprocess(
          (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
          z.enum(MEMORY_KINDS),
        ),
        title: z.string().trim().min(1).max(200),
        content: z.string().trim().min(1).max(4000),
      }),
    )
    .max(5)
    .default([]),
});
export type DocOutput = z.infer<typeof DocOutputSchema>;

// ─── Read models for the task drawer ─────────────────────────────────────────

export interface RunSummaryDto {
  id: string;
  role: AgentRole;
  engineId: string;
  model: string | null;
  attempt: number;
  status: RunStatus;
  resultSummary: string | null;
  errorKind: string | null;
  errorMessage: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  filesChanged: string[];
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
}

export interface ReviewDto {
  id: string;
  reviewer: 'agent' | 'human';
  scope: ReviewScope;
  verdict: 'APPROVE' | 'CHANGES_REQUESTED';
  summary: string;
  comments: {
    id: string;
    filePath: string | null;
    line: number | null;
    severity: (typeof REVIEW_SEVERITIES)[number];
    body: string;
    resolved: boolean;
  }[];
  createdAt: number;
}

export interface TestResultDto {
  id: string;
  passed: boolean;
  total: number | null;
  failed: number | null;
  skipped: number | null;
  buildPassed: boolean | null;
  commands: string[];
  summary: string;
  log: string;
  createdAt: number;
}

export interface DiffFileDto {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
}

export interface TaskDiffDto {
  base: string | null;
  head: string | null;
  files: DiffFileDto[];
  patch: string;
  truncated: boolean;
}

/** A paused task anywhere in AI Harness (for the global banner). */
export interface PausedTaskDto {
  id: string;
  key: string;
  title: string;
  projectId: string;
  projectName: string;
  status: 'PAUSED_QUOTA' | 'PAUSED_AUTH' | 'PAUSED_MANUAL';
  statusReason: string | null;
  resumeAt: number | null;
}

export interface TaskReportDto {
  id: string;
  title: string;
  content: string;
  updatedAt: number;
}

export interface PipelineStatusDto {
  projectId: string;
  paused: boolean;
  running: {
    taskId: string;
    key: string;
    role: AgentRole | null;
    engineId: string | null;
    runId: string | null;
  }[];
  queued: number;
  limit: number;
}

export const SteerInputSchema = z.object({ message: z.string().trim().min(1).max(8000) });
export const RequestChangesInputSchema = z.object({ comments: z.string().trim().min(1).max(8000) });

export type { MemoryKind };

// ─── Usage analytics ─────────────────────────────────────────────────────────

export interface UsageTotals {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  /** Share of cost that is estimated from the price table (0..1). */
  estimatedShare: number;
  /** Part of costUsd estimated from prices (the CLI reported no cost). */
  estimatedCostUsd?: number;
  unpricedRuns: number;
  durationMs: number;
}

export interface UsageBucket {
  key: string;
  label: string;
  runs: number;
  tokens: number;
  costUsd: number;
  /** Part of costUsd estimated from prices (the CLI reported no cost). */
  estimatedCostUsd?: number;
}

export interface UsageSummaryDto {
  from: number;
  to: number;
  totals: UsageTotals;
  byDay: UsageBucket[];
  byWeek: UsageBucket[];
  byProject: UsageBucket[];
  byEngine: UsageBucket[];
  byModel: UsageBucket[];
  byRole: UsageBucket[];
  topTasks: (UsageBucket & { projectId: string | null; taskKey: string })[];
  byTaskType: { type: string; tasks: number; avgTokens: number; avgCostUsd: number }[];
}

/** Everything a project has cost so far, and what finishing its open tasks will likely cost. */
export interface ProjectCostDto {
  projectId: string;
  /** All-time usage for the project (byDay covers the last 30 days). */
  summary: UsageSummaryDto;
  tasks: { total: number; done: number; open: number; cancelled: number };
  /** Average per finished task (null until one is done). */
  perDoneTask: { costUsd: number; tokens: number } | null;
  /** Likely remaining cost for open tasks: typical cost of their size minus what they've used. */
  forecast: {
    costUsd: number;
    tokens: number;
    /** How many open tasks the forecast covers (sizes with finished examples). */
    basedOn: number;
    open: number;
  } | null;
}

export interface UsageWindowStatusDto {
  engineId: string;
  displayName: string;
  authStatus: string;
  resetAt: number | null;
  /** Windows reported by the CLI itself (e.g. Claude's 5-hour / 7-day). */
  reported: { name: string; utilization: number | null; resetsAt: number | null; status: string }[];
  /** Limit you configured: tokens used in the last `hours` vs `limit`. */
  configured: { limit: number; hours: number; used: number } | null;
}

export interface CheckpointDto {
  id: string;
  taskStatus: string;
  role: AgentRole | null;
  engineId: string | null;
  sessionId: string | null;
  branchName: string | null;
  lastCompletedStep: string | null;
  notes: string;
  createdAt: number;
}
