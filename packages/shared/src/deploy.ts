import { z } from 'zod';

/**
 * Where a project deploys:
 * - `vercel` / `firebase`: their CLIs (a token, or the machine's own `vercel login` / `firebase login`).
 * - `git`: push the code to a branch (e.g. `production`) that a host deploys from — Vercel,
 *   Netlify, Render, Cloudflare Pages, a server's post-receive hook… works for any project.
 * - `custom`: any shell command.
 */
export const DEPLOY_TARGETS = ['vercel', 'firebase', 'git', 'custom'] as const;
export type DeployTarget = (typeof DEPLOY_TARGETS)[number];

export const DEPLOY_STATUSES = ['running', 'success', 'failed', 'cancelled'] as const;
export type DeployStatus = (typeof DEPLOY_STATUSES)[number];
export type DeployTrigger = 'manual' | 'auto' | 'rollback';

/** Env var the saved token is passed in (never on the command line). */
export const DEPLOY_TOKEN_ENV: Record<DeployTarget, string | null> = {
  vercel: 'VERCEL_TOKEN',
  firebase: 'FIREBASE_TOKEN',
  git: null,
  custom: 'DEPLOY_TOKEN',
};

const BranchName = z
  .string()
  .trim()
  .regex(/^(?!-)(?!.*\.\.)[\w./-]{1,200}$/, 'Not a valid branch name');
const SubFolder = z
  .string()
  .trim()
  .max(300)
  .refine((v) => !/^([\\/]|[a-zA-Z]:)/.test(v) && !v.split(/[\\/]/).includes('..'), {
    message: 'Must be a folder inside the project',
  })
  .refine((v) => /^[\w./\\ -]*$/.test(v), { message: 'Letters, numbers, . / - _ only' });

export const DeployConfigSchema = z.object({
  target: z.enum(DEPLOY_TARGETS),
  /** Run the project's test / build commands first (a failure stops the deploy). */
  runTests: z.boolean().default(false),
  runBuild: z.boolean().default(false),
  /** Vercel: production (else a preview deployment). */
  production: z.boolean().default(true),
  /** Vercel: the folder to upload, e.g. `build/web` for a Flutter app ("" → the project). */
  dir: SubFolder.nullable().optional(),
  /** Firebase: project id (else the `.firebaserc` default) and what to deploy. */
  firebaseProject: z
    .string()
    .trim()
    .regex(/^[a-z0-9-]{1,64}$/, 'Lowercase letters, numbers and dashes')
    .nullable()
    .optional(),
  firebaseOnly: z
    .string()
    .trim()
    .regex(/^[\w:,.-]{1,100}$/, 'e.g. hosting or hosting,functions')
    .nullable()
    .optional(),
  /** Git: push to this remote and branch. */
  gitRemote: z
    .string()
    .trim()
    .regex(/^[\w.-]{1,64}$/, 'Not a valid remote name')
    .nullable()
    .optional(),
  gitBranch: BranchName.nullable().optional(),
  /** Custom: the deploy command. */
  command: z.string().trim().max(1000).nullable().optional(),
  /** Deploy by itself whenever `autoBranch` gets new commits (null → the working branch). */
  auto: z.boolean().default(false),
  autoBranch: BranchName.nullable().optional(),
});
export type DeployConfig = z.infer<typeof DeployConfigSchema>;

export const DeployConfigInputSchema = DeployConfigSchema.extend({
  /** A new token to save; null clears it; omitted keeps the saved one. */
  token: z.string().trim().max(4000).nullable().optional(),
});
export type DeployConfigInput = z.input<typeof DeployConfigInputSchema>;

export interface DeployConfigDto extends DeployConfig {
  hasToken: boolean;
  /** The env var the token is passed in (null: git uses the GitHub connection / git credentials). */
  tokenEnv: string | null;
  /** What a deploy runs, e.g. `npm run build && vercel deploy --yes --prod`. */
  commandPreview: string;
  /** The branch auto deploy watches (resolved). */
  watchBranch: string | null;
}

export interface DeploymentDto {
  id: string;
  projectId: string;
  target: DeployTarget;
  trigger: DeployTrigger;
  status: DeployStatus;
  branch: string | null;
  commit: string | null;
  commitMessage: string | null;
  /** Uncommitted changes were deployed too (manual deploys of the working copy). */
  dirty: boolean;
  command: string;
  /** The live URL picked out of the output (Vercel's Production URL, Firebase's Hosting URL…). */
  url: string | null;
  terminalId: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface DeployOverviewDto {
  projectId: string;
  config: DeployConfigDto | null;
  /** The target the project's files point at (vercel.json, firebase.json…), if any. */
  suggested: DeployTarget | null;
  /** Defaults to pre-fill a new config with (build step for a Flutter app on Vercel, etc.). */
  defaults: Record<DeployTarget, DeployConfig>;
  branches: string[];
  remotes: string[];
  currentBranch: string | null;
  /** Config files found in the project. */
  detected: { vercelJson: boolean; firebaseJson: boolean };
  /** Installed CLIs; missing ones run through `npx`. */
  cli: { vercel: boolean; firebase: boolean };
  deployments: DeploymentDto[];
}
