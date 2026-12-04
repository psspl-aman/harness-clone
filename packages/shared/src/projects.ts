import { z } from 'zod';
import { EffortSchema, RoleEnginesSchema, RoleModelsSchema, RoutingSchema } from './settings';
import { ProjectSummarySchema, Timestamp } from './entities';

// ─── Directory browser ───────────────────────────────────────────────────────

export interface FsEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  hidden: boolean;
}

export interface FsBrowseResult {
  path: string;
  parent: string | null;
  home: string;
  writable: boolean;
  isGitRepo: boolean;
  /** Sub-directories only (files are never listed). */
  entries: FsEntry[];
  /** Number of non-directory items, so the UI can show "empty" vs "has files". */
  fileCount: number;
  truncated: boolean;
}

/** `GET /api/fs/roots` — what the daemon's filesystem looks like, for the folder picker. */
export interface FsRoots {
  platform: 'win32' | 'posix';
  /** Path separator on the daemon's OS (`\` or `/`). */
  sep: '\\' | '/';
  home: string;
  /** Drive roots (`C:\`, `D:\`) on Windows; `['/']` on POSIX. */
  drives: string[];
}

export const PATH_CHECK_MODES = ['scratch', 'existing'] as const;
export type PathCheckMode = (typeof PATH_CHECK_MODES)[number];

export interface PathCheckResult {
  path: string;
  ok: boolean;
  exists: boolean;
  isDirectory: boolean;
  empty: boolean;
  writable: boolean;
  isGitRepo: boolean;
  /**
   * `existing` mode on a git repository: whether it has uncommitted or untracked files
   * (a rebuild refuses those). Null when not checked or git could not tell.
   */
  hasUncommittedChanges: boolean | null;
  /** Human-readable reason when `ok` is false. */
  reason: string | null;
  /** Non-blocking notes (e.g. "not a git repository"). */
  warnings: string[];
  existingProjectId: string | null;
}

// ─── Project creation ────────────────────────────────────────────────────────

const name = z.string().trim().min(1, 'Name is required').max(80);
const absPath = z
  .string()
  .trim()
  .min(1)
  .refine((p) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p), 'Must be an absolute path');
const folderName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, 'Use letters, numbers, dot, dash or underscore')
  .refine((n) => n !== '.' && n !== '..', 'Invalid folder name');
export const RepoFullNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, 'Expected owner/repo');
const repoName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, 'Use letters, numbers, dot, dash or underscore');

export const ScratchLocationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), parentDir: absPath, folderName }),
  z.object({
    kind: z.literal('github'),
    repo: z.discriminatedUnion('action', [
      z.object({
        action: z.literal('create'),
        /** User login or organisation. */
        owner: z.string().trim().min(1),
        name: repoName,
        private: z.boolean(),
        description: z.string().max(350).optional(),
      }),
      z.object({ action: z.literal('existing'), fullName: RepoFullNameSchema }),
    ]),
  }),
]);

export const ExistingLocationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('local'),
    path: absPath,
    /** Initialise git (with secret-safe .gitignore) when the folder isn't a repo. */
    initGit: z.boolean().default(true),
  }),
  z.object({ kind: z.literal('github'), fullName: RepoFullNameSchema }),
]);

/** The first requirement of a project that starts a new codebase (scratch or rebuild). */
const initialRequirementFields = {
  initialRequirement: z.string().max(50_000).optional(),
  /** Files staged with POST /api/attachments/staged, attached to the initial requirement. */
  initialAttachmentIds: z
    .array(z.string().regex(/^stg_[a-z0-9]+$/, 'Invalid upload id'))
    .max(10, 'Attach at most 10 files')
    .default([]),
};

/** A local branch name (git check-ref-format still has the final say). */
export const BranchNameSchema = z
  .string()
  .trim()
  .min(1, 'Branch name is required')
  .max(100)
  .regex(/^[A-Za-z0-9._/-]+$/, 'Use letters, numbers, dot, dash, underscore or slash')
  .refine(
    (b) =>
      !b.startsWith('-') &&
      !b.startsWith('/') &&
      !b.endsWith('/') &&
      !b.endsWith('.') &&
      !b.endsWith('.lock') &&
      !b.includes('..') &&
      !b.includes('//'),
    'Not a valid branch name',
  );

export const DEFAULT_REBUILD_BRANCH = 'rebuild/main';

/** Whether agents may read the old code of a rebuilt repository. */
export const LEGACY_ACCESS = ['reference', 'ignore'] as const;
export type LegacyAccess = (typeof LEGACY_ACCESS)[number];

/**
 * What agents do with an attached repository: work on its code (`extend`), or build a new
 * codebase on a fresh empty branch while the old code stays untouched on its branch (`rebuild`).
 */
export const ExistingApproachSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('extend') }),
  z.object({
    kind: z.literal('rebuild'),
    branch: BranchNameSchema.default(DEFAULT_REBUILD_BRANCH),
    legacyAccess: z.enum(LEGACY_ACCESS),
    stackPreferences: z.string().max(4000).optional(),
    ...initialRequirementFields,
  }),
]);
export type ExistingApproach = z.input<typeof ExistingApproachSchema>;

export const CreateProjectInputSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('scratch'),
    name,
    description: z.string().max(2000).optional(),
    location: ScratchLocationSchema,
    stackPreferences: z.string().max(4000).optional(),
    roleEngines: RoleEnginesSchema.partial().optional(),
    roleModels: RoleModelsSchema.optional(),
    effort: EffortSchema.nullable().optional(),
    ...initialRequirementFields,
  }),
  z.object({
    mode: z.literal('existing'),
    name: name.optional(),
    description: z.string().max(2000).optional(),
    location: ExistingLocationSchema,
    /** Omitted by older clients, which means `extend`. */
    approach: ExistingApproachSchema.default({ kind: 'extend' }),
    roleEngines: RoleEnginesSchema.partial().optional(),
    roleModels: RoleModelsSchema.optional(),
    effort: EffortSchema.nullable().optional(),
  }),
]);
export type CreateProjectInput = z.input<typeof CreateProjectInputSchema>;

// ─── Onboarding analysis ─────────────────────────────────────────────────────

/**
 * One long-running process of the app (frontend, API, worker…). Projects with
 * several servers list them here; Run starts them all, each in its own terminal.
 */
export const ProjectServiceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[\w .-]+$/, 'Letters, numbers, spaces, dots, dashes and underscores only'),
  command: z.string().trim().min(1).max(500),
  /** Folder relative to the project root ("" or omitted = the root). */
  cwd: z
    .string()
    .trim()
    .max(300)
    .refine((v) => !v.startsWith('/') && !v.split(/[\\/]/).includes('..'), {
      message: 'Must be a folder inside the project',
    })
    .nullable()
    .optional(),
  /** The port it listens on: checked before starting and passed as PORT. */
  port: z.number().int().min(1).max(65535).nullable().optional(),
});
export type ProjectServiceDto = z.infer<typeof ProjectServiceSchema>;

export const ProjectCommandsSchema = z.object({
  install: z.string().max(500).nullable().optional(),
  run: z.string().max(500).nullable().optional(),
  build: z.string().max(500).nullable().optional(),
  test: z.string().max(500).nullable().optional(),
  lint: z.string().max(500).nullable().optional(),
  /** When set (non-empty), Run starts these instead of the single run command. */
  services: z
    .array(ProjectServiceSchema)
    .max(8)
    .refine((s) => new Set(s.map((x) => x.name.toLowerCase())).size === s.length, {
      message: 'Service names must be unique',
    })
    .refine(
      (s) => {
        const ports = s.map((x) => x.port).filter((p): p is number => !!p);
        return new Set(ports).size === ports.length;
      },
      { message: 'Two services can’t use the same port' },
    )
    .nullable()
    .optional(),
});
export type ProjectCommandsDto = z.infer<typeof ProjectCommandsSchema>;
export const COMMAND_KEYS = ['install', 'run', 'build', 'test', 'lint'] as const;

// ─── Mobile project detection ────────────────────────────────────────────────

/** Tech stack of a detected mobile project (distinct from the platforms it targets). */
export const MOBILE_FRAMEWORKS = [
  'iOS (Xcode)',
  'Swift Package',
  'Android',
  'Flutter',
  'React Native',
  'Expo',
] as const;
export type MobileFramework = (typeof MOBILE_FRAMEWORKS)[number];

/**
 * Mobile frameworks Harness recognizes well enough to warn about, but never orchestrates
 * (no native build/install/run support, no scratch-mode scaffolding guidance). Distinct
 * from `MobileFramework`, which only lists frameworks Harness actually drives.
 */
export const UNSUPPORTED_MOBILE_FRAMEWORKS = ['Cordova', 'Ionic'] as const;
export type UnsupportedMobileFramework = (typeof UNSUPPORTED_MOBILE_FRAMEWORKS)[number];

/** A Cordova/Ionic project found in the tree — Harness can inspect it but never orchestrates it. */
export interface UnsupportedMobileProjectInfo {
  /** Relative path from the project root ('.' for the root itself). */
  path: string;
  framework: UnsupportedMobileFramework;
  /** Concrete file/dependency evidence found, for the UI warning and debugging. */
  evidence: string[];
}

/**
 * Freeform-text check for Cordova/Ionic/Capacitor mentions, shared between the New Project
 * wizard (instant client-side feedback as the user types stack preferences) and scratch-mode
 * Planner/agent guidance (same detection, same wording, no drift between the two).
 */
export function detectUnsupportedMobileFrameworkText(
  text: string,
): UnsupportedMobileFramework | null {
  if (/\bcordova\b/i.test(text)) return 'Cordova';
  if (/\bionic\b/i.test(text) || /\bcapacitor\b/i.test(text)) return 'Ionic';
  return null;
}

export const MOBILE_PROJECT_TYPES = ['app', 'library', 'unknown'] as const;
export type MobileProjectType = (typeof MOBILE_PROJECT_TYPES)[number];

export const MOBILE_TARGET_PLATFORMS = ['ios', 'android'] as const;
export type MobileTargetPlatform = (typeof MOBILE_TARGET_PLATFORMS)[number];

/**
 * One mobile app/package found anywhere in the tree. Only the entry at `path: '.'`
 * (the repository root) ever influences `OnboardingReport.commands` — every other
 * entry is metadata: AI Harness has no notion of running a task in a nested working
 * directory, so a nested project's own commands are never inferred or stored.
 */
export interface MobileProjectInfo {
  /** Relative path from the project root ('.' for the root itself). */
  path: string;
  framework: MobileFramework;
  projectType: MobileProjectType;
  targetPlatforms: MobileTargetPlatform[];
  /**
   * False when `targetPlatforms` reflects the framework's default capability rather
   * than evidence found in this specific project (e.g. a managed Expo app with no
   * `app.json` platforms list — Expo supports iOS and Android by default, but this
   * project hasn't confirmed it).
   */
  targetPlatformsVerified: boolean;
  /**
   * Expo only: whether a conventional native `ios/`/`android/` folder actually exists in
   * this checkout. Both false means a managed Expo project — no local Gradle/Xcode project
   * to build, `expo prebuild` or EAS Build is required first. Either true means a
   * prebuilt/bare Expo app, buildable the same way as a bare React Native project. Absent
   * for every other framework (including plain React Native, where a native folder is the
   * norm rather than something worth distinguishing).
   */
  nativeFolders?: { ios: boolean; android: boolean };
}

/** What an agent proposes after reading the project (nothing is saved until you apply it). */
export interface CommandSuggestionDto {
  projectId: string;
  status: 'running' | 'done' | 'failed';
  engineId: string;
  runId: string | null;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  commands: Partial<Record<(typeof COMMAND_KEYS)[number], string | null>>;
  services: ProjectServiceDto[];
  /** Short explanation: prerequisites, env vars, how the pieces fit. */
  notes: string[];
}

export interface DetectedCommand {
  command: string;
  /** Where it came from, e.g. "package.json scripts.dev". */
  source: string;
}

export interface OnboardingReport {
  analyzedAt: number;
  durationMs: number;
  languages: { name: string; files: number; share: number }[];
  frameworks: string[];
  packageManagers: string[];
  monorepo: { tool: string; packages: string[] } | null;
  commands: Partial<Record<(typeof COMMAND_KEYS)[number], DetectedCommand>>;
  /** Indented directory outline (depth-limited, noisy dirs skipped). */
  structure: string;
  /** File names only — values are never read. */
  envFiles: string[];
  conventions: string[];
  git: {
    isRepo: boolean;
    branch: string | null;
    remote: string | null;
    dirty: boolean | null;
    lastCommit: { hash: string; message: string; date: string } | null;
  };
  stats: { files: number; dirs: number; truncated: boolean };
  notes: string[];
  /** Mobile apps/packages found anywhere in the tree; absent when none were detected. */
  mobileProjects?: MobileProjectInfo[];
  /** Cordova/Ionic projects found anywhere in the tree; absent when none were detected. */
  unsupportedMobileProjects?: UnsupportedMobileProjectInfo[];
}

/** Where the old code of a rebuilt project lives (it is never modified). */
interface LegacyBase {
  /** The branch the old code is on; null when the repository was on a detached HEAD. */
  branch: string | null;
  /** Full commit hash of the old code when the rebuild started. */
  commit: string;
}
export type LegacyCodebase =
  | (LegacyBase & {
      access: 'reference';
      /** Analysis of the old code; null when it could not be analysed. */
      report: OnboardingReport | null;
    })
  | (LegacyBase & { access: 'ignore' });

// ─── Project detail ──────────────────────────────────────────────────────────

export const ONBOARDING_STATUSES = ['pending', 'running', 'done', 'failed', 'skipped'] as const;
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];

export const ProjectDetailSchema = ProjectSummarySchema.extend({
  description: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  workingBranch: z.string().nullable(),
  stackPreferences: z.string().nullable(),
  commands: ProjectCommandsSchema,
  /** The project root has an index.html, so the Preview tab can serve it statically (no run command needed). */
  hasStaticSite: z.boolean(),
  /** Saved service folders that don't exist in the project (Run would fail on them). */
  missingServiceFolders: z.array(z.string()),
  /** A Flutter app (pubspec.yaml depends on flutter): Run can target a device and Preview shows a phone. */
  isFlutter: z.boolean(),
  onboardingStatus: z.enum(ONBOARDING_STATUSES),
  onboardingError: z.string().nullable(),
  onboardedAt: Timestamp.nullable(),
  roleEngines: RoleEnginesSchema.partial(),
  roleModels: RoleModelsSchema,
  /** Reasoning effort for agent runs; null → each CLI's default. */
  effort: EffortSchema.nullable(),
  pipeline: z.object({
    maxConcurrentTasks: z.number().nullable(),
    maxFixLoops: z.number().nullable(),
    requireHumanReview: z.boolean().nullable(),
    mergeStrategy: z.enum(['merge', 'pull_request']).nullable(),
    /** Push the working branch after each local merge; null uses the global setting. */
    autoPush: z.boolean().nullable(),
    fallbackEnabled: z.boolean(),
    engineFallback: z.record(z.string(), z.string()),
    paused: z.boolean(),
    /** Complexity→pipeline routing override; null uses the global routing setting. */
    routing: RoutingSchema.nullable(),
    /** Monthly spend cap (USD) for this project; null uses the global cap. */
    monthlyBudgetUsd: z.number().nullable(),
  }),
  /** Full analysis; typed as OnboardingReport on the client. */
  onboardingReport: z.custom<OnboardingReport>().nullable(),
  /** Set only for `rebuild` projects: the old code agents replace. */
  legacy: z.custom<LegacyCodebase>().nullable(),
});
export type ProjectDetail = z.infer<typeof ProjectDetailSchema>;

export const UpdateProjectInputSchema = z
  .object({
    name: name.optional(),
    description: z.string().max(2000).nullable().optional(),
    stackPreferences: z.string().max(4000).nullable().optional(),
    commands: ProjectCommandsSchema.optional(),
    roleEngines: RoleEnginesSchema.partial().optional(),
    roleModels: RoleModelsSchema.optional(),
    effort: EffortSchema.nullable().optional(),
    /** Per-project overrides; null clears an override (back to the global setting). */
    pipeline: z
      .object({
        maxConcurrentTasks: z.number().int().min(1).max(16).nullable(),
        maxFixLoops: z.number().int().min(0).max(10).nullable(),
        requireHumanReview: z.boolean().nullable(),
        mergeStrategy: z.enum(['merge', 'pull_request']).nullable(),
        /** null clears the override (back to the global setting). */
        autoPush: z.boolean().nullable(),
        fallbackEnabled: z.boolean(),
        engineFallback: z.record(z.string().max(80), z.string().max(80)),
        /** null clears the override (back to the global routing setting). */
        routing: RoutingSchema.nullable(),
        /** null clears the override (back to the global monthly budget). */
        monthlyBudgetUsd: z.number().min(0).max(1_000_000).nullable(),
      })
      .partial()
      .strict()
      .optional(),
  })
  .strict();
export type UpdateProjectInput = z.infer<typeof UpdateProjectInputSchema>;

export interface RequirementDto {
  id: string;
  projectId: string;
  author: 'user' | 'planner' | 'system';
  content: string;
  intent: string | null;
  version: number;
  createdAt: number;
}

// ─── GitHub ──────────────────────────────────────────────────────────────────

export interface GithubStatus {
  connected: boolean;
  login: string | null;
  name: string | null;
  avatarUrl: string | null;
  scopes: string[];
  source: 'token' | 'gh-cli' | null;
  /** Whether the `gh` CLI is installed and logged in (offers one-click import). */
  ghCliAvailable: boolean;
}

export const GithubConnectInputSchema = z.object({
  token: z.string().trim().min(20, 'That does not look like a GitHub token').max(400),
});

export interface GithubRepo {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  description: string | null;
  defaultBranch: string;
  updatedAt: string | null;
  htmlUrl: string;
}

export interface GithubOwner {
  login: string;
  type: 'user' | 'org';
  avatarUrl: string | null;
}
