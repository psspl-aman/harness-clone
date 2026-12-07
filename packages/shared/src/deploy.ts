import { z } from 'zod';

/**
 * Where a project deploys:
 * - `vercel` / `firebase`: their CLIs (a token, or the machine's own `vercel login` / `firebase login`).
 * - `git`: push the code to a branch (e.g. `production`) that a host deploys from — Vercel,
 *   Netlify, Render, Cloudflare Pages, a server's post-receive hook… works for any project.
 * - `ssh`: a server you can SSH into — upload the files, or have the server `git pull`, then run
 *   a command there (restart the app, `docker compose up -d`…).
 * - `pipeline`: the project's own CI/CD pipeline (GitHub Actions, GitLab CI…): push to the branch
 *   it runs on, check its YAML first, and follow the run.
 * - `custom`: any shell command.
 */
export const DEPLOY_TARGETS = ['vercel', 'firebase', 'git', 'ssh', 'pipeline', 'custom'] as const;
export type DeployTarget = (typeof DEPLOY_TARGETS)[number];

export const DEPLOY_STATUSES = ['running', 'success', 'failed', 'cancelled'] as const;
export type DeployStatus = (typeof DEPLOY_STATUSES)[number];
export type DeployTrigger = 'manual' | 'auto';

/** How an SSH deploy gets the code onto the server. */
export const SSH_STRATEGIES = ['upload', 'pull'] as const;
export type SshStrategy = (typeof SSH_STRATEGIES)[number];

/** How an SSH deploy logs in: a private key (optionally passphrase-protected), or a password. */
export const SSH_AUTHS = ['key', 'password'] as const;
export type SshAuth = (typeof SSH_AUTHS)[number];

/**
 * A pasted or attached private key, checked before it's saved: catches public keys, PuTTY
 * keys and other files, and tells whether the key needs a passphrase.
 */
export function checkPrivateKey(text: string): { error: string | null; encrypted: boolean } {
  const t = text.trim();
  const fail = (error: string) => ({ error, encrypted: false });
  if (/^PuTTY-User-Key-File/.test(t))
    return fail(
      'That’s a PuTTY key (.ppk). Open it in PuTTYgen and use Conversions → Export OpenSSH key.',
    );
  if (/^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-|sk-)\S* AAAA/.test(t))
    return fail('That’s the public key (.pub) — attach the private key file (no .pub).');
  const m =
    /^-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----\s*([\s\S]*?)-----END \1PRIVATE KEY-----$/.exec(t);
  if (!m) return fail('Not a private key — it should start with -----BEGIN … PRIVATE KEY-----.');
  if (m[1] === 'ENCRYPTED ' || /Proc-Type:\s*4,ENCRYPTED/.test(m[2]!))
    return { error: null, encrypted: true };
  if (m[1] === 'OPENSSH ') {
    // openssh-key-v1\0, then the cipher name as a length-prefixed string ("none" = no passphrase).
    try {
      const bin = atob(m[2]!.replace(/\s+/g, ''));
      const magic = 'openssh-key-v1\0';
      if (!bin.startsWith(magic)) throw new Error('not an OpenSSH key');
      const at = magic.length;
      const len =
        (bin.charCodeAt(at) << 24) |
        (bin.charCodeAt(at + 1) << 16) |
        (bin.charCodeAt(at + 2) << 8) |
        bin.charCodeAt(at + 3);
      return { error: null, encrypted: bin.slice(at + 4, at + 4 + len) !== 'none' };
    } catch {
      return fail('That private key is damaged — copy the whole file again.');
    }
  }
  return { error: null, encrypted: false };
}

/** Env var the saved token is passed in (never on the command line). */
export const DEPLOY_TOKEN_ENV: Record<DeployTarget, string | null> = {
  vercel: 'VERCEL_TOKEN',
  firebase: 'FIREBASE_TOKEN',
  git: null,
  // SSH: the saved secret is a private key, written to a key file for the deploy (never env).
  ssh: null,
  pipeline: null,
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
  /** SSH: the server, the folder on it, and how the code gets there. */
  sshHost: z
    .string()
    .trim()
    .regex(/^[\w.-]{1,253}$/, 'A host name or IP address, e.g. 203.0.113.10')
    .nullable()
    .optional(),
  sshPort: z.number().int().min(1).max(65535).nullable().optional(),
  sshUser: z
    .string()
    .trim()
    .regex(/^[\w.-]{1,64}$/, 'Letters, numbers, . - _ only')
    .nullable()
    .optional(),
  sshPath: z
    .string()
    .trim()
    .regex(/^(~|\/)[\w./~ -]{0,300}$/, 'An absolute folder on the server, e.g. /var/www/app')
    .refine((v) => !v.split('/').includes('..'), { message: 'No .. in the folder' })
    .nullable()
    .optional(),
  sshStrategy: z.enum(SSH_STRATEGIES).default('upload'),
  sshAuth: z.enum(SSH_AUTHS).default('key'),
  /** SSH: runs on the server in that folder after the code arrives (restart the app…). */
  sshCommand: z.string().trim().max(1000).nullable().optional(),
  /** Pipeline: the pipeline file to follow (relative path, e.g. `.github/workflows/deploy.yml`). */
  pipelineFile: SubFolder.nullable().optional(),
  /** Custom: the deploy command. */
  command: z.string().trim().max(1000).nullable().optional(),
  /** Deploy by itself whenever `autoBranch` gets new commits (null → the working branch). */
  auto: z.boolean().default(false),
  autoBranch: BranchName.nullable().optional(),
});
export type DeployConfig = z.infer<typeof DeployConfigSchema>;

export const DeployConfigInputSchema = DeployConfigSchema.extend({
  /** A new token (SSH: private key) to save; null clears it; omitted keeps the saved one. */
  token: z.string().trim().max(16000).nullable().optional(),
  /** SSH: the server password, or the private key's passphrase; null clears it; omitted keeps it. */
  password: z.string().max(1000).nullable().optional(),
});
export type DeployConfigInput = z.input<typeof DeployConfigInputSchema>;

export interface DeployConfigDto extends DeployConfig {
  hasToken: boolean;
  /** SSH: a password / key passphrase is saved. */
  hasPassword: boolean;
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
  /** Pipeline deploys: the CI run the push started, while AI Harness follows it. */
  pipelineRun: PipelineRunDto | null;
  terminalId: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface PipelineRunDto {
  /** Workflow name, e.g. "Deploy". */
  name: string;
  number: number | null;
  url: string;
  /** queued · in_progress · completed (GitHub's words). */
  status: string;
  /** success · failure · cancelled… once completed. */
  conclusion: string | null;
}

export const PIPELINE_KINDS = [
  'github-actions',
  'gitlab-ci',
  'bitbucket',
  'azure',
  'circleci',
  'docker-compose',
  'other',
] as const;
export type PipelineKind = (typeof PIPELINE_KINDS)[number];

/** A CI/CD or deploy YAML file found in the project. */
export interface PipelineFileDto {
  /** Relative to the project, forward slashes. */
  path: string;
  kind: PipelineKind;
  /** The tool, e.g. "GitHub Actions". */
  label: string;
  /** The pipeline's own name (`name:`), if it has one. */
  name: string | null;
  /** Branches a push runs it on ([] = any branch or unknown). */
  branches: string[];
  /** Can also be started by hand (`workflow_dispatch`, `when: manual`…). */
  manual: boolean;
  /** Looks like it deploys (not only builds or tests). */
  deploys: boolean;
  /** Can be used as the `pipeline` target (it runs on a push). */
  runsOnPush: boolean;
  /** Invalid YAML: what's wrong and where. */
  error: string | null;
}

export interface SshTestResult {
  ok: boolean;
  /** What happened, in words. */
  message: string;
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
  /** CI/CD and deploy YAML files in the project (agents are told to keep them working). */
  pipelines: PipelineFileDto[];
  /** Installed CLIs; missing vercel/firebase run through `npx`; ssh/tar are needed for SSH. */
  cli: { vercel: boolean; firebase: boolean; ssh: boolean; tar: boolean };
  deployments: DeploymentDto[];
}
