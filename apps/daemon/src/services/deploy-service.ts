import {
  checkPrivateKey,
  DEPLOY_TOKEN_ENV,
  DeployConfigInputSchema,
  Topics,
  type DeployConfig,
  type DeployConfigDto,
  type DeployOverviewDto,
  type DeployTarget,
  type DeployTrigger,
  type DeploymentDto,
  type PipelineFileDto,
  type PipelineRunDto,
  type SshTestResult,
} from '@ai-harness/shared';
import { desc, eq } from 'drizzle-orm';
import { execa } from 'execa';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Db } from '../db/client';
import { deployConfigs, deployments, projects } from '../db/schema';
import { which } from '../engines/binary';
import type { EventBus } from '../events/bus';
import { badRequest, conflict, notFound } from '../http/errors';
import { newId } from '../lib/id';
import { shellCommand } from '../lib/platform';
import {
  detectPipelines,
  detectPipelinesAtCommit,
  pickPipeline,
  pipelineBranch,
} from './deploy-pipelines';
import type { ErrorService } from './errors/error-service';
import { stripAnsi } from './errors/matchers';
import type { GithubService } from './github';
import { isFlutterProject } from './mobile/flutter';
import type { SecretStore } from './secrets';
import type { TerminalService } from './terminals';

const LOG_TAIL = 32 * 1024;
const HISTORY = 25;
const LABELS: Record<DeployTarget, string> = {
  vercel: 'Vercel',
  firebase: 'Firebase',
  git: 'Git push',
  ssh: 'SSH',
  pipeline: 'Pipeline',
  custom: 'Custom',
};

type ProjectRow = typeof projects.$inferSelect;
type Commands = ProjectRow['commands'];
export interface DeployBins {
  vercel: string;
  firebase: string;
}
/** Per-deploy files, source commit, and shell details used to build the command. */
export interface DeployCtx {
  keyFile?: string | null;
  /** SSH uploads are archived here before connecting to the server. */
  archiveFile?: string | null;
  /** Pipeline pushes use the commit whose YAML was validated. */
  commit?: string | null;
  /** A saved SSH password / key passphrase, answered by the askpass helper (see `askpassEnv`). */
  askpass?: boolean;
  windows?: boolean;
}

/** Where to find the live URL: labelled lines first (the last one wins: Vercel's alias comes after its unique URL). */
const LABELLED_URL =
  /\b(?:Aliased|Production|Preview|Hosting URL|Website URL|Deployed to|Live at|Live URL|Deployment URL)\s*:?\s*(https?:\/\/[^\s'"<>)\]]+)/gi;
const ANY_URL = /https?:\/\/[^\s'"<>)\]]+/gi;
/** Dashboards, docs and local servers aren't the deployed app. */
const NOT_THE_APP =
  /^https?:\/\/(?:localhost|127\.|0\.0\.0\.0|(?:[\w-]+\.)*(?:vercel\.com|github\.com|google\.com|npmjs\.(?:com|org)|nodejs\.org|firebase\.google\.com|firebase\.dev))(?:[:/]|$)/i;

const trimUrl = (u: string) => u.replace(/[.,;:]+$/, '');

/** The deployed app's URL in a deploy's output (labelled lines win; `fallback` → any other URL). */
export function findDeployUrl(text: string, fallback = true): string | null {
  const plain = stripAnsi(text);
  const labelled = [...plain.matchAll(LABELLED_URL)].map((m) => trimUrl(m[1]!));
  const good = labelled.filter((u) => !NOT_THE_APP.test(u));
  if (good.length) return good.at(-1)!;
  if (!fallback) return null;
  const any = [...plain.matchAll(ANY_URL)]
    .map((m) => trimUrl(m[0]))
    .filter((u) => !NOT_THE_APP.test(u));
  return any.at(-1) ?? null;
}

const EMPTY: DeployConfig = {
  target: 'custom',
  runTests: false,
  runBuild: false,
  production: true,
  dir: null,
  firebaseProject: null,
  firebaseOnly: null,
  gitRemote: null,
  gitBranch: null,
  command: null,
  sshHost: null,
  sshPort: null,
  sshUser: null,
  sshPath: null,
  sshStrategy: 'upload',
  sshAuth: 'key',
  sshCommand: null,
  pipelineFile: null,
  auto: false,
  autoBranch: null,
};

/** A sensible starting config per target for this project. */
export function deployDefaults(p: {
  commands: Commands;
  isFlutter: boolean;
  defaultBranch?: string | null;
  pipelines?: PipelineFileDto[];
}): Record<DeployTarget, DeployConfig> {
  const build = !!p.commands.build?.trim();
  const pipeline = pickPipeline(p.pipelines ?? [], null);
  const main = p.defaultBranch || 'main';
  return {
    // Vercel builds JS apps itself; a Flutter app is built here and its web output uploaded.
    vercel: {
      ...EMPTY,
      target: 'vercel',
      ...(p.isFlutter ? { runBuild: build, dir: 'build/web' } : {}),
    },
    firebase: { ...EMPTY, target: 'firebase', runBuild: build, firebaseOnly: 'hosting' },
    git: { ...EMPTY, target: 'git', gitRemote: 'origin', gitBranch: 'production' },
    // A Flutter app uploads its built web output; anything else uploads the project.
    ssh: {
      ...EMPTY,
      target: 'ssh',
      sshPort: 22,
      gitRemote: 'origin',
      gitBranch: main,
      ...(p.isFlutter ? { runBuild: build, dir: 'build/web' } : {}),
    },
    pipeline: {
      ...EMPTY,
      target: 'pipeline',
      pipelineFile: pipeline?.path ?? null,
      gitRemote: 'origin',
      gitBranch: pipelineBranch(pipeline) ?? main,
    },
    custom: { ...EMPTY, target: 'custom', runBuild: build },
  };
}

/** A path for the server's (POSIX) shell: quoted, keeping a leading `~` expandable. */
function remotePath(p: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  if (p === '~') return '~';
  return p.startsWith('~/') ? `~/${q(p.slice(2))}` : q(p);
}

/** One argument holding the command the server runs, safe in bash and cmd.exe alike. */
function remoteArg(cmd: string, windows: boolean): string {
  const escaped = windows ? cmd.replace(/"/g, '\\"') : cmd.replace(/[\\"$`]/g, (m) => `\\${m}`);
  return `"${escaped}"`;
}

/**
 * ssh's options. It never waits at a prompt (that would hang the deploy): without a saved
 * password BatchMode turns prompts off; with one, the askpass helper answers the single prompt.
 */
export function sshOptions(c: DeployConfig, ctx: DeployCtx = {}, timeout = 20): string[] {
  const o = ['-p', String(c.sshPort ?? 22)];
  const opt = (v: string) => o.push('-o', v);
  opt(`BatchMode=${ctx.askpass ? 'no' : 'yes'}`);
  opt('StrictHostKeyChecking=accept-new');
  opt(`ConnectTimeout=${timeout}`);
  if (ctx.askpass) opt('NumberOfPasswordPrompts=1');
  if (c.sshAuth === 'password') {
    opt('PreferredAuthentications=keyboard-interactive,password');
    opt('PubkeyAuthentication=no');
  } else if (ctx.keyFile) o.push('-i', ctx.keyFile, '-o', 'IdentitiesOnly=yes');
  return o;
}

/** `user@host`. */
function sshTarget(c: DeployConfig): string {
  if (!c.sshHost?.trim()) throw badRequest('Enter the server (host name or IP)');
  return c.sshUser?.trim() ? `${c.sshUser.trim()}@${c.sshHost.trim()}` : c.sshHost.trim();
}

/** The `ssh …` a deploy command runs. */
export function sshBase(c: DeployConfig, ctx: DeployCtx = {}): string {
  const target = sshTarget(c);
  const opts = sshOptions(c, ctx).map((a) => (a === ctx.keyFile ? `"${a}"` : a));
  return `ssh ${opts.join(' ')} ${target}`;
}

/**
 * The askpass helper ssh runs to read the password (via SSH_ASKPASS). It answers only ssh's own
 * prompt for this server or key — never git's ("Password for 'https://…'") or a yes/no question.
 */
const ASKPASS_JS = `const p = process.argv[2] || '';
const match = (process.env.AIH_SSH_MATCH || '').toLowerCase();
if (/https?:\\/\\/|yes\\/no/i.test(p)) process.exit(1);
if (!(match && p.toLowerCase().includes(match)) && !/^\\s*password:\\s*$/i.test(p)) process.exit(1);
process.stdout.write((process.env.AIH_SSH_PASS || '') + '\\n');
`;

/** Folders and files an SSH upload never sends (the server keeps its own .env). */
const UPLOAD_EXCLUDES = ['.git', 'node_modules', '.env*', '.dart_tool'];

function sshStep(c: DeployConfig, ctx: DeployCtx): string {
  if (!c.sshPath?.trim()) throw badRequest('Enter the folder on the server');
  const ssh = sshBase(c, ctx);
  const path = remotePath(c.sshPath.trim());
  const after = c.sshCommand?.trim();
  const win = !!ctx.windows;
  if (c.sshStrategy === 'pull') {
    const branch = c.gitBranch || 'main';
    const remote = `cd ${path} && git pull --ff-only origin ${branch}${after ? ` && ${after}` : ''}`;
    return `git push ${c.gitRemote || 'origin'} HEAD:refs/heads/${branch} && ${ssh} ${remoteArg(remote, win)}`;
  }
  const excludes = UPLOAD_EXCLUDES.map((e) => `--exclude=${e}`).join(' ');
  const archive = `"${ctx.archiveFile ?? '<upload archive>'}"`;
  const remote = `mkdir -p ${path} && tar -xzf - -C ${path}${after ? ` && cd ${path} && ${after}` : ''}`;
  return `tar -czf ${archive} ${excludes} -C "${c.dir?.trim() || '.'}" . && ${ssh} ${remoteArg(remote, win)} < ${archive}`;
}

/** The deploy step itself. */
export function deployStep(c: DeployConfig, bins: DeployBins, ctx: DeployCtx = {}): string {
  switch (c.target) {
    case 'vercel':
      return `${bins.vercel} deploy${c.dir?.trim() ? ` "${c.dir.trim()}"` : ''} --yes${c.production ? ' --prod' : ''}`;
    case 'firebase':
      return `${bins.firebase} deploy --only ${c.firebaseOnly?.trim() || 'hosting'}${c.firebaseProject ? ` --project ${c.firebaseProject}` : ''} --non-interactive`;
    case 'git':
      return `git push ${c.gitRemote || 'origin'} HEAD:refs/heads/${c.gitBranch || 'production'}`;
    case 'ssh':
      return sshStep(c, ctx);
    case 'pipeline':
      if (!c.gitBranch) throw badRequest('Pick the branch the pipeline runs on');
      return `git push ${c.gitRemote || 'origin'} ${ctx.commit || 'HEAD'}:refs/heads/${c.gitBranch}`;
    case 'custom':
      if (!c.command?.trim()) throw badRequest('Enter the deploy command');
      return c.command.trim();
  }
}

/** Everything a deploy runs, chained with `&&` (works in bash and cmd.exe alike). */
export function deployCommand(
  c: DeployConfig,
  commands: Commands,
  bins: DeployBins,
  opts: { install?: boolean } & DeployCtx = {},
): string {
  const steps: string[] = [];
  if (opts.install && commands.install?.trim()) steps.push(commands.install.trim());
  if (c.runTests && commands.test?.trim()) steps.push(commands.test.trim());
  if (c.runBuild && commands.build?.trim()) steps.push(commands.build.trim());
  steps.push(deployStep(c, bins, opts));
  return steps.join(' && ');
}

/** Run git; null on failure. */
async function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = await execa('git', args, {
    cwd,
    reject: false,
    env: { GIT_TERMINAL_PROMPT: '0', ...env },
    timeout: 120_000,
  });
  return r.exitCode === 0 ? String(r.stdout).trim() : null;
}

interface Active {
  id: string;
  projectId: string;
  terminalId: string;
  log: string;
  url: string | null;
  cancelled: boolean;
  /** A private key written for this deploy; removed when it ends. */
  keyFile: string | null;
  archiveFile: string | null;
  /** The workflow and push destination selected when this deployment started. */
  pipeline: { file: PipelineFileDto; branch: string; repo: string | null } | null;
  /** Pipeline deploys: pushed, now following the CI run. */
  following: boolean;
}

/** GitHub `owner/repo` from a remote URL, or null for other hosts. */
function githubRepoOf(url: string): string | null {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

export interface DeployDeps {
  db: Db;
  bus: EventBus;
  terminals: TerminalService;
  secrets: SecretStore;
  github: GithubService;
  errors: ErrorService;
  /** AI Harness home: auto deploys of a branch that isn't checked out build in a worktree here. */
  home: string;
  /** Following a pipeline run: how often to look, and how long to wait (tests shorten these). */
  follow?: { everyMs?: number; noRunMs?: number; timeoutMs?: number };
}

/**
 * Deploys a project — by hand (Deploy button) or by itself when its watched branch gets new
 * commits (a merged task, a commit, a pull…). A deploy is the project's test/build commands plus
 * the target's deploy step, run in a terminal so its output streams live.
 */
export class DeployService {
  private readonly active = new Map<string, Active>();
  private readonly checking = new Set<string>();
  private readonly soon = new Map<string, NodeJS.Timeout>();
  private timer: NodeJS.Timeout | null = null;
  private binsCache: { at: number; bins: DeployBins; cli: DeployOverviewDto['cli'] } | null = null;

  constructor(private readonly d: DeployDeps) {}

  attach(pollMs = 20_000): void {
    // A deploy can't outlive the daemon: anything still "running" was cut off.
    this.d.db
      .update(deployments)
      .set({
        status: 'failed',
        error: 'AI Harness stopped during this deploy',
        finishedAt: Date.now(),
      })
      .where(eq(deployments.status, 'running'))
      .run();
    this.d.bus.subscribe((e) => {
      if (e.type === 'terminal.output') this.onOutput(e.payload.terminalId, e.payload.data);
      else if (e.type === 'terminal.exit') this.onExit(e.payload.terminalId, e.payload.exitCode);
      else if (e.type === 'project.git') this.checkSoon(e.payload.projectId);
      else if (e.type === 'task.status_changed' && e.payload.to === 'DONE')
        this.checkSoon(e.payload.projectId);
      else if (e.type === 'project.deleted') this.forget(e.payload.projectId);
    });
    if (pollMs > 0) {
      this.timer = setInterval(() => void this.checkAll(), pollMs);
      this.timer.unref();
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    for (const t of this.soon.values()) clearTimeout(t);
    this.soon.clear();
    for (const a of this.active.values()) {
      a.cancelled = true;
      if (!a.following) {
        this.d.errors.expectExit(a.terminalId);
        this.d.terminals.kill(a.terminalId);
      }
      this.removeFile(a.keyFile);
      this.removeFile(a.archiveFile);
    }
    this.active.clear();
  }

  // ── Reads ──

  async overview(projectId: string): Promise<DeployOverviewDto> {
    const p = this.project(projectId);
    const dir = p.localPath;
    const isFlutter = isFlutterProject(dir);
    const [branchesOut, remotesOut, current, { cli, bins }] = await Promise.all([
      git(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
      git(dir, ['remote']),
      git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']),
      this.bins(),
    ]);
    const has = (f: string) => existsSync(join(dir, f));
    const detected = {
      vercelJson: has('vercel.json') || has('.vercel'),
      firebaseJson: has('firebase.json'),
    };
    const pipelines = detectPipelines(dir);
    const deploysOnPush = pipelines.some((x) => x.runsOnPush && x.deploys && !x.error);
    const row = this.configRow(projectId);
    return {
      projectId,
      config: row ? this.toDto(row.config, p, bins) : null,
      // A project that already deploys through its own pipeline keeps doing so.
      suggested: deploysOnPush
        ? 'pipeline'
        : detected.vercelJson
          ? 'vercel'
          : detected.firebaseJson
            ? 'firebase'
            : null,
      defaults: deployDefaults({
        commands: p.commands,
        isFlutter,
        defaultBranch: p.defaultBranch ?? current,
        pipelines,
      }),
      branches: branchesOut ? branchesOut.split('\n').filter(Boolean) : [],
      remotes: remotesOut ? remotesOut.split('\n').filter(Boolean) : [],
      currentBranch: current || null,
      detected,
      pipelines,
      cli,
      deployments: this.d.db
        .select()
        .from(deployments)
        .where(eq(deployments.projectId, projectId))
        .orderBy(desc(deployments.startedAt))
        .limit(HISTORY)
        .all()
        .map((r) => this.dtoOf(r)),
    };
  }

  log(deploymentId: string): { log: string } {
    const live = [...this.active.values()].find((a) => a.id === deploymentId);
    if (live) return { log: live.log };
    const row = this.d.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    if (!row) throw notFound('Deployment');
    return { log: row.log ?? '' };
  }

  // ── Config ──

  async saveConfig(projectId: string, raw: unknown): Promise<DeployOverviewDto> {
    const p = this.project(projectId);
    const { token, password, ...config } = DeployConfigInputSchema.parse(raw);
    if (config.target === 'custom' && !config.command?.trim())
      throw badRequest('Enter the deploy command');
    if (config.target === 'ssh') {
      if (!config.sshHost) throw badRequest('Enter the server (host name or IP)');
      if (!config.sshPath) throw badRequest('Enter the folder on the server');
      if (config.sshStrategy === 'pull' && !config.gitBranch)
        throw badRequest('Pick the branch the server pulls');
      const hasPassword =
        password !== undefined ? !!password : !!this.d.secrets.get(this.passwordName(projectId));
      if (config.sshAuth === 'password') {
        if (!hasPassword) throw badRequest('Enter the server password');
      } else {
        if (token) {
          const bad = checkPrivateKey(token).error;
          if (bad) throw badRequest(bad);
        }
        const key = token !== undefined ? token : this.d.secrets.get(this.secretName(projectId));
        if (key && checkPrivateKey(key).encrypted && !hasPassword)
          throw badRequest('This key is protected by a passphrase — enter it under Passphrase');
      }
    }
    if (config.target === 'pipeline') {
      const chosen = pickPipeline(detectPipelines(p.localPath), config.pipelineFile);
      if (!chosen) throw badRequest('This project has no pipeline file to deploy with');
      if (!chosen.runsOnPush)
        throw badRequest(`${chosen.path} doesn’t run on a push, so pushing can’t start it`);
      if (!config.gitBranch) throw badRequest('Pick the branch the pipeline runs on');
      config.pipelineFile = chosen.path;
    }
    if (config.runBuild && !p.commands.build?.trim())
      throw badRequest('There’s no build command — set one under Overview → Commands first');
    if (config.runTests && !p.commands.test?.trim())
      throw badRequest('There’s no test command — set one under Overview → Commands first');
    if (token !== undefined) {
      if (token) this.d.secrets.set(this.secretName(projectId), token);
      else this.d.secrets.delete(this.secretName(projectId));
    }
    if (password !== undefined) {
      if (password && config.target === 'ssh')
        this.d.secrets.set(this.passwordName(projectId), password);
      else this.d.secrets.delete(this.passwordName(projectId));
    }
    const prev = this.configRow(projectId);
    let autoCommit: string | null = null;
    if (config.auto) {
      const branch = this.watchBranch(config, p);
      if (!branch) throw badRequest('Pick the branch auto deploy should watch');
      const same = prev?.config.auto && this.watchBranch(prev.config, p) === branch;
      // From now on: only commits that land after auto deploy is switched on are deployed.
      autoCommit = same
        ? prev.autoCommit
        : await git(p.localPath, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
    }
    this.d.db
      .insert(deployConfigs)
      .values({ projectId, config, autoCommit })
      .onConflictDoUpdate({
        target: deployConfigs.projectId,
        set: { config, autoCommit, updatedAt: Date.now() },
      })
      .run();
    return this.overview(projectId);
  }

  async removeConfig(projectId: string): Promise<DeployOverviewDto> {
    const p = this.project(projectId);
    this.d.db.delete(deployConfigs).where(eq(deployConfigs.projectId, projectId)).run();
    this.d.secrets.delete(this.secretName(projectId));
    this.d.secrets.delete(this.passwordName(projectId));
    await this.dropWorktree(p.localPath, projectId);
    return this.overview(projectId);
  }

  // ── Deploying ──

  /**
   * Start a deploy. Manual deploys ship the project folder as it is (uncommitted changes
   * included); auto deploys ship the watched branch's commit — in the project folder when that
   * branch is checked out there, otherwise in a separate worktree (installing dependencies first).
   */
  async deploy(
    projectId: string,
    trigger: DeployTrigger = 'manual',
    at?: { branch: string; commit: string },
  ): Promise<DeploymentDto> {
    const p = this.project(projectId);
    if (p.archivedAt) throw conflict('This project is archived — restore it to deploy');
    if (this.active.has(projectId)) throw conflict('A deploy is already running');
    const row = this.configRow(projectId);
    if (!row) throw badRequest('Set up deploying first (Deploy tab)');
    const config = row.config;
    const { bins } = await this.bins();
    const head = await git(p.localPath, ['rev-parse', '-q', '--verify', 'HEAD']);
    const current = await git(p.localPath, ['symbolic-ref', '--short', '-q', 'HEAD']);
    let pipeline: Active['pipeline'] = null;
    if (config.target === 'pipeline') {
      const source = at?.commit ?? head;
      if (!source) throw badRequest('Commit the project before deploying its pipeline');
      const all = await detectPipelinesAtCommit(p.localPath, source);
      const bad = all.find((x) => x.error);
      if (bad) throw badRequest(`Fix ${bad.path} first — ${bad.error}`);
      const file = pickPipeline(all, config.pipelineFile);
      if (!file)
        throw badRequest(`${config.pipelineFile ?? 'The pipeline file'} is gone — pick another`);
      if (!file.runsOnPush) throw badRequest(`${file.path} doesn’t run on a push`);
      pipeline = { file, branch: config.gitBranch || '', repo: null };
    }

    let cwd = p.localPath;
    let branch = current || null;
    let commit = head;
    let install = false;
    if (at && !(at.branch === current && at.commit === head)) {
      cwd = await this.worktree(p.localPath, projectId, at.commit);
      branch = at.branch;
      commit = at.commit;
      install = true;
    }
    const dirty =
      cwd === p.localPath && head
        ? !!(await git(p.localPath, ['status', '--porcelain', '--untracked-files=normal']))
        : false;
    const message = commit ? await git(cwd, ['log', '-1', '--format=%s', commit]) : null;

    const token = this.d.secrets.get(this.secretName(projectId));
    const ssh = config.target === 'ssh';
    const id = newId('dep');
    const archiveFile =
      ssh && config.sshStrategy !== 'pull'
        ? join(this.d.home, 'deploys', projectId, `${id}.tar.gz`)
        : null;
    if (archiveFile) mkdirSync(join(this.d.home, 'deploys', projectId), { recursive: true });
    const password = ssh ? this.d.secrets.get(this.passwordName(projectId)) : null;
    const keyFile =
      ssh && config.sshAuth !== 'password' && token ? this.writeKey(projectId, token) : null;
    let command: string;
    try {
      command = deployCommand(config, p.commands, bins, {
        install,
        keyFile,
        archiveFile,
        commit,
        askpass: !!password,
        windows: process.platform === 'win32',
      });
    } catch (err) {
      this.removeFile(keyFile);
      throw err;
    }
    // COPYFILE_DISABLE: macOS tar otherwise uploads ._ metadata files.
    const env: Record<string, string> = { FORCE_COLOR: '1', COPYFILE_DISABLE: '1' };
    if (password) Object.assign(env, this.askpassEnv(projectId, config, password, keyFile));
    const tokenEnv = DEPLOY_TOKEN_ENV[config.target];
    if (tokenEnv && token) env[tokenEnv] = token;
    const pushes =
      config.target === 'git' ||
      config.target === 'pipeline' ||
      (config.target === 'ssh' && config.sshStrategy === 'pull');
    if (pushes) {
      const url = await git(p.localPath, ['remote', 'get-url', config.gitRemote || 'origin']);
      if (!url) {
        this.removeFile(keyFile);
        throw badRequest(`This project has no git remote “${config.gitRemote || 'origin'}”`);
      }
      Object.assign(env, this.d.github.gitEnvFor(url), { GIT_TERMINAL_PROMPT: '0' });
      if (pipeline) pipeline.repo = githubRepoOf(url);
    }

    const sh = shellCommand(command);
    let term: ReturnType<TerminalService['create']>;
    try {
      term = this.d.terminals.create({
        kind: 'run',
        title: `Deploy · ${LABELS[config.target]}`,
        cwd,
        command: sh.file,
        args: sh.args,
        projectId,
        env,
      });
    } catch (err) {
      this.removeFile(keyFile);
      this.removeFile(archiveFile);
      throw err;
    }
    this.active.set(projectId, {
      id,
      projectId,
      terminalId: term.id,
      log: '',
      url: null,
      cancelled: false,
      keyFile,
      archiveFile,
      pipeline,
      following: false,
    });
    this.d.db
      .insert(deployments)
      .values({
        id,
        projectId,
        target: config.target,
        trigger,
        status: 'running',
        branch,
        commit,
        commitMessage: message,
        dirty,
        command,
        terminalId: term.id,
        startedAt: Date.now(),
      })
      .run();
    return this.emit(id);
  }

  cancel(projectId: string, deploymentId: string): DeploymentDto {
    const a = this.active.get(projectId);
    if (!a || a.id !== deploymentId) throw conflict('This deploy isn’t running');
    a.cancelled = true;
    if (a.following) {
      // Pushed already: stop following (the CI run itself carries on).
      this.finish(a, 'cancelled', null, '\r\nStopped following the pipeline.\r\n');
      return this.dto(deploymentId);
    }
    this.d.errors.expectExit(a.terminalId);
    this.d.terminals.kill(a.terminalId);
    return this.dto(deploymentId);
  }

  // ── Auto deploy ──

  /** Check every project with auto deploy on. */
  async checkAll(): Promise<void> {
    const rows = this.d.db.select().from(deployConfigs).all();
    for (const r of rows) if (r.config.auto) await this.check(r.projectId);
  }

  /** Deploy the watched branch if it moved since the last look. */
  async check(projectId: string): Promise<DeploymentDto | null> {
    if (this.checking.has(projectId) || this.active.has(projectId)) return null;
    this.checking.add(projectId);
    try {
      const row = this.configRow(projectId);
      if (!row?.config.auto) return null;
      const p = this.d.db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (!p || p.archivedAt) return null;
      const branch = this.watchBranch(row.config, p);
      if (!branch) return null;
      const commit = await git(p.localPath, [
        'rev-parse',
        '--verify',
        '-q',
        `refs/heads/${branch}`,
      ]);
      if (!commit || commit === row.autoCommit) return null;
      this.d.db
        .update(deployConfigs)
        .set({ autoCommit: commit })
        .where(eq(deployConfigs.projectId, projectId))
        .run();
      // The first look just records where the branch is.
      if (!row.autoCommit) return null;
      try {
        return await this.deploy(projectId, 'auto', { branch, commit });
      } catch (err) {
        return this.recordFailure(projectId, row.config, branch, commit, (err as Error).message);
      }
    } finally {
      this.checking.delete(projectId);
    }
  }

  private checkSoon(projectId: string) {
    clearTimeout(this.soon.get(projectId));
    const t = setTimeout(() => {
      this.soon.delete(projectId);
      void this.check(projectId).catch(() => undefined);
    }, 1500);
    t.unref();
    this.soon.set(projectId, t);
  }

  // ── Output ──

  private byTerminal(terminalId: string): Active | null {
    for (const a of this.active.values()) if (a.terminalId === terminalId) return a;
    return null;
  }

  private onOutput(terminalId: string, data: string) {
    const a = this.byTerminal(terminalId);
    if (!a) return;
    a.log = (a.log + data).slice(-LOG_TAIL);
    // Live: only a labelled URL (Production:, Hosting URL:…); any URL is a guess for the end.
    const url = findDeployUrl(a.log.slice(-8000), false);
    if (url && url !== a.url) {
      a.url = url;
      this.d.db.update(deployments).set({ url }).where(eq(deployments.id, a.id)).run();
      this.emit(a.id);
    }
  }

  private onExit(terminalId: string, code: number | null) {
    const a = this.byTerminal(terminalId);
    if (!a || a.following) return;
    this.removeFile(a.keyFile);
    a.keyFile = null;
    this.removeFile(a.archiveFile);
    a.archiveFile = null;
    const ok = !a.cancelled && code === 0;
    const row = this.d.db.select().from(deployments).where(eq(deployments.id, a.id)).get();
    if (ok && row?.target === 'pipeline') {
      // Pushed: the deploy itself now happens in CI — follow it.
      a.following = true;
      void this.followPipeline(a, row).catch((err: Error) =>
        this.finish(a, 'success', null, `\r\nCould not follow the pipeline: ${err.message}\r\n`),
      );
      return;
    }
    this.active.delete(a.projectId);
    const lastLines = stripAnsi(a.log)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-2)
      .join(' · ');
    this.d.db
      .update(deployments)
      .set({
        status: a.cancelled ? 'cancelled' : ok ? 'success' : 'failed',
        url: ok && row?.target !== 'git' ? (a.url ?? findDeployUrl(a.log)) : a.url,
        error:
          ok || a.cancelled
            ? null
            : `Exited with code ${code ?? '?'}${lastLines ? `: ${lastLines.slice(0, 400)}` : ''}`,
        log: a.log,
        finishedAt: Date.now(),
      })
      .where(eq(deployments.id, a.id))
      .run();
    this.emit(a.id);
  }

  // ── Pipeline runs ──

  /** Follow the GitHub Actions run the push started, until it finishes (other CIs: hand over). */
  private async followPipeline(a: Active, row: typeof deployments.$inferSelect) {
    const { file, repo, branch } = a.pipeline ?? {};
    const where = file?.label ?? 'your CI';
    if (!file || file.kind !== 'github-actions' || !repo || !branch || !row.commit)
      return this.finish(a, 'success', null, `\r\nPushed — the pipeline runs on ${where} now.\r\n`);
    if (!this.d.github.connected)
      return this.finish(
        a,
        'success',
        null,
        `\r\nPushed — the pipeline runs on GitHub Actions now. Connect GitHub (Integrations) to follow it here.\r\n`,
      );

    const every = this.d.follow?.everyMs ?? 10_000;
    const noRun = this.d.follow?.noRunMs ?? 3 * 60_000;
    const timeout = this.d.follow?.timeoutMs ?? 45 * 60_000;
    const started = Date.now();
    this.appendLog(a, `\r\nPushed. Waiting for GitHub Actions (${file.path})…\r\n`);
    let last = '';
    for (;;) {
      await new Promise((r) => setTimeout(r, every).unref());
      if (a.cancelled || !this.active.has(a.projectId)) return;
      const runs = (await this.d.github.workflowRuns(repo, row.commit, branch)).filter(
        (r) => r.path === file.path || r.path.startsWith(`${file.path}@`),
      );
      const run = runs.sort((x, y) => y.number - x.number)[0];
      if (!run) {
        if (Date.now() - started > noRun)
          return this.finish(
            a,
            'success',
            null,
            `\r\nPushed, but no ${file.path} run showed up — check its triggers on GitHub.\r\n`,
          );
        continue;
      }
      const dto: PipelineRunDto = {
        name: run.name,
        number: run.number,
        url: run.url,
        status: run.status,
        conclusion: run.conclusion,
      };
      const state = `${run.status}/${run.conclusion ?? ''}`;
      if (state !== last) {
        last = state;
        this.appendLog(
          a,
          `${run.name} #${run.number}: ${run.conclusion ?? run.status.replace('_', ' ')}\r\n`,
        );
        this.d.db
          .update(deployments)
          .set({ pipelineRun: dto })
          .where(eq(deployments.id, a.id))
          .run();
        this.emit(a.id);
      }
      if (run.status === 'completed') {
        const ok = run.conclusion === 'success' || run.conclusion === 'skipped';
        return this.finish(
          a,
          ok ? 'success' : 'failed',
          ok ? null : `The pipeline finished: ${run.conclusion ?? 'unknown'} — ${run.url}`,
        );
      }
      if (Date.now() - started > timeout)
        return this.finish(
          a,
          'success',
          null,
          '\r\nStill running after 45 minutes — stopped following it.\r\n',
        );
    }
  }

  private appendLog(a: Active, text: string) {
    a.log = (a.log + text).slice(-LOG_TAIL);
    this.d.db.update(deployments).set({ log: a.log }).where(eq(deployments.id, a.id)).run();
  }

  /** End a deploy that's past its terminal (pipeline following). */
  private finish(
    a: Active,
    status: 'success' | 'failed' | 'cancelled',
    error: string | null,
    note = '',
  ) {
    if (!this.active.has(a.projectId) || this.active.get(a.projectId) !== a) return;
    this.active.delete(a.projectId);
    if (note) a.log = (a.log + note).slice(-LOG_TAIL);
    this.d.db
      .update(deployments)
      .set({ status, error, log: a.log, finishedAt: Date.now() })
      .where(eq(deployments.id, a.id))
      .run();
    this.emit(a.id);
  }

  // ── SSH ──

  /** Check a server can be reached with these settings (and whether its folder exists). */
  async testSsh(projectId: string, raw: unknown): Promise<SshTestResult> {
    this.project(projectId);
    const {
      token,
      password: typed,
      ...c
    } = DeployConfigInputSchema.parse({ ...(raw as object), target: 'ssh' });
    if (!c.sshHost) throw badRequest('Enter the server (host name or IP)');
    const byPassword = c.sshAuth === 'password';
    if (token && !byPassword) {
      const bad = checkPrivateKey(token).error;
      if (bad) return { ok: false, message: bad };
    }
    // Typed values win; null means "cleared"; otherwise the saved ones.
    const password =
      typed === null ? null : typed || this.d.secrets.get(this.passwordName(projectId));
    if (byPassword && !password) return { ok: false, message: 'Enter the server password.' };
    const key = byPassword
      ? null
      : token === null
        ? null
        : token || this.d.secrets.get(this.secretName(projectId));
    if (key && !password && checkPrivateKey(key).encrypted)
      return { ok: false, message: 'This key is protected by a passphrase — enter it first.' };
    const keyFile = key ? this.writeKey(projectId, key) : null;
    const host = sshTarget(c);
    const path = c.sshPath ? remotePath(c.sshPath) : null;
    const probe = [
      'echo AIH_OK',
      path ? `if [ -d ${path} ]; then echo AIH_PATH; fi` : '',
      path ? `if [ -d ${path}/.git ]; then echo AIH_REPO; fi` : '',
    ]
      .filter(Boolean)
      .join('; ');
    try {
      const r = await execa(
        'ssh',
        [...sshOptions(c, { keyFile, askpass: !!password }, 15), host, probe],
        {
          reject: false,
          timeout: 30_000,
          stdin: 'ignore',
          env: password ? this.askpassEnv(projectId, c, password, keyFile) : {},
        },
      );
      const out = String(r.stdout);
      if (r.exitCode === 0 && out.includes('AIH_OK')) {
        if (!path) return { ok: true, message: `Connected to ${host}.` };
        if (c.sshStrategy === 'pull' && !out.includes('AIH_REPO'))
          return {
            ok: false,
            message: `Connected to ${host}, but ${c.sshPath} isn’t a git checkout. Clone the repository there once (git clone … ${c.sshPath}).`,
          };
        return {
          ok: true,
          message: out.includes('AIH_PATH')
            ? `Connected to ${host}. ${c.sshPath} is there.`
            : `Connected to ${host}. ${c.sshPath} doesn’t exist yet — the first upload creates it.`,
        };
      }
      return {
        ok: false,
        message: sshProblem(String(r.stderr), r.timedOut, (r as { code?: string }).code, {
          byPassword,
          passphrase: !byPassword && !!password, // gforge:allow — not a secret
        }),
      };
    } finally {
      this.removeFile(keyFile);
    }
  }

  /** Write a private key where ssh accepts it (owner-only), for one deploy or test. */
  private writeKey(projectId: string, key: string): string {
    const dir = join(this.d.home, 'deploys', projectId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `ssh-key-${newId('k')}`);
    writeFileSync(file, `${key.replace(/\r\n?/g, '\n').trim()}\n`, { mode: 0o600 });
    return file;
  }

  private removeFile(file: string | null | undefined) {
    if (file) rmSync(file, { force: true, maxRetries: 5, retryDelay: 50 });
  }

  /**
   * Env that lets ssh read a saved password / passphrase without a prompt: SSH_ASKPASS runs a
   * small helper (no secret inside) that prints AIH_SSH_PASS. SSH_ASKPASS_REQUIRE needs
   * OpenSSH 8.4+ (Windows 10/11, macOS and current Linux ship newer).
   */
  private askpassEnv(
    projectId: string,
    c: DeployConfig,
    password: string,
    keyFile: string | null,
  ): Record<string, string> {
    const dir = join(this.d.home, 'deploys', projectId);
    mkdirSync(dir, { recursive: true });
    const js = join(dir, 'askpass.cjs');
    writeFileSync(js, ASKPASS_JS);
    let helper: string;
    if (process.platform === 'win32') {
      helper = join(dir, 'askpass.cmd');
      writeFileSync(helper, `@"${process.execPath}" "${js}" %*\r\n`);
    } else {
      const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
      helper = join(dir, 'askpass.sh');
      writeFileSync(helper, `#!/bin/sh\nexec ${q(process.execPath)} ${q(js)} "$@"\n`, {
        mode: 0o700,
      });
    }
    return {
      SSH_ASKPASS: helper,
      SSH_ASKPASS_REQUIRE: 'force',
      AIH_SSH_PASS: password,
      // ssh's prompt names the server ("deploy@host's password:") or the key file (passphrase). gforge:allow
      AIH_SSH_MATCH: c.sshAuth === 'password' ? (c.sshHost ?? '') : (keyFile ?? ''),
    };
  }

  // ── Helpers ──

  private recordFailure(
    projectId: string,
    config: DeployConfig,
    branch: string,
    commit: string,
    error: string,
  ): DeploymentDto {
    const id = newId('dep');
    const now = Date.now();
    this.d.db
      .insert(deployments)
      .values({
        id,
        projectId,
        target: config.target,
        trigger: 'auto',
        status: 'failed',
        branch,
        commit,
        command: '',
        error,
        startedAt: now,
        finishedAt: now,
      })
      .run();
    return this.emit(id);
  }

  /** A clean checkout of `commit` for deploying a branch that isn't checked out (reused, so dependencies stay installed). */
  private async worktree(repo: string, projectId: string, commit: string): Promise<string> {
    // Named like the project folder: CLIs (Vercel) name a new project after the folder.
    const path = join(this.d.home, 'deploys', projectId, basename(repo));
    const fail = (what: string) =>
      new Error(`Could not prepare a checkout of ${commit.slice(0, 7)} to deploy (${what})`);
    if (existsSync(join(path, '.git'))) {
      if ((await git(path, ['checkout', '--force', '--detach', commit])) === null)
        throw fail('checkout failed');
    } else {
      rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      mkdirSync(join(this.d.home, 'deploys', projectId), { recursive: true });
      await git(repo, ['worktree', 'prune']);
      if ((await git(repo, ['worktree', 'add', '--force', '--detach', path, commit])) === null)
        throw fail('git worktree add failed');
    }
    // Keep the project's Vercel link so deploys go to the same Vercel project.
    const link = join(repo, '.vercel');
    if (existsSync(link) && !existsSync(join(path, '.vercel')))
      cpSync(link, join(path, '.vercel'), { recursive: true });
    return path;
  }

  private async dropWorktree(repo: string, projectId: string) {
    const dir = join(this.d.home, 'deploys', projectId);
    if (!existsSync(dir)) return;
    const path = join(dir, basename(repo));
    if (existsSync(repo)) await git(repo, ['worktree', 'remove', '--force', path]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (existsSync(repo)) await git(repo, ['worktree', 'prune']);
  }

  private forget(projectId: string) {
    const a = this.active.get(projectId);
    if (a) {
      a.cancelled = true;
      this.active.delete(projectId);
      if (!a.following) this.d.terminals.kill(a.terminalId);
    }
    this.d.secrets.delete(this.secretName(projectId));
    this.d.secrets.delete(this.passwordName(projectId));
    rmSync(join(this.d.home, 'deploys', projectId), {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }

  /** The installed `vercel` / `firebase` CLIs, else `npx` (looked up once a minute). */
  private async bins() {
    if (this.binsCache && Date.now() - this.binsCache.at < 60_000) return this.binsCache;
    const [vercel, firebase, ssh, tar] = await Promise.all([
      which('vercel'),
      which('firebase'),
      which('ssh'),
      which('tar'),
    ]);
    this.binsCache = {
      at: Date.now(),
      cli: { vercel: !!vercel, firebase: !!firebase, ssh: !!ssh, tar: !!tar },
      bins: {
        vercel: vercel ? 'vercel' : 'npx --yes vercel@latest',
        firebase: firebase ? 'firebase' : 'npx --yes firebase-tools@latest',
      },
    };
    return this.binsCache;
  }

  private watchBranch(
    c: DeployConfig,
    p: { workingBranch: string | null; defaultBranch: string | null },
  ) {
    return c.autoBranch?.trim() || p.workingBranch || p.defaultBranch || null;
  }

  private toDto(c: DeployConfig, p: ProjectRow, bins: DeployBins): DeployConfigDto {
    let preview: string;
    try {
      const ssh = c.target === 'ssh';
      const hasKey = ssh && !!this.d.secrets.get(this.secretName(p.id));
      preview = deployCommand(c, p.commands, bins, {
        keyFile: hasKey ? '<saved key>' : null,
        askpass: ssh && !!this.d.secrets.get(this.passwordName(p.id)),
        windows: process.platform === 'win32',
      });
    } catch (err) {
      preview = (err as Error).message;
    }
    return {
      ...c,
      hasToken: !!this.d.secrets.get(this.secretName(p.id)),
      hasPassword: c.target === 'ssh' && !!this.d.secrets.get(this.passwordName(p.id)),
      tokenEnv: DEPLOY_TOKEN_ENV[c.target],
      commandPreview: preview,
      watchBranch: this.watchBranch(c, p),
    };
  }

  private dtoOf(r: typeof deployments.$inferSelect): DeploymentDto {
    const { log: _log, ...rest } = r;
    return { ...rest, dirty: !!r.dirty };
  }

  private dto(id: string): DeploymentDto {
    const r = this.d.db.select().from(deployments).where(eq(deployments.id, id)).get();
    if (!r) throw notFound('Deployment');
    return this.dtoOf(r);
  }

  private emit(id: string): DeploymentDto {
    const deployment = this.dto(id);
    this.d.bus.emit('project.deploy', { deployment }, [
      Topics.project(deployment.projectId),
      Topics.global,
    ]);
    return deployment;
  }

  private configRow(projectId: string) {
    return this.d.db
      .select()
      .from(deployConfigs)
      .where(eq(deployConfigs.projectId, projectId))
      .get();
  }

  private project(id: string): ProjectRow {
    const p = this.d.db.select().from(projects).where(eq(projects.id, id)).get();
    if (!p) throw notFound('Project');
    return p;
  }

  private secretName(projectId: string) {
    return `deploy.${projectId}.token`;
  }

  /** SSH: the server password, or the private key's passphrase. */
  private passwordName(projectId: string) {
    return `deploy.${projectId}.password`;
  }

  /** For tests/routes: the deploy in flight for a project. */
  running(projectId: string): string | null {
    return this.active.get(projectId)?.id ?? null;
  }
}

/** ssh's error, in words. */
function sshProblem(
  stderr: string,
  timedOut: boolean,
  code?: string,
  auth: { byPassword?: boolean; passphrase?: boolean } = {},
): string {
  if (code === 'ENOENT')
    return 'ssh isn’t installed on this computer (it comes with Git or OpenSSH).';
  if (timedOut)
    return 'The server didn’t answer in time — check the host, the port and the firewall.';
  const e = stderr.trim();
  if (/incorrect passphrase|bad passphrase/i.test(e)) return 'Wrong passphrase for that key.';
  if (/Permission denied/i.test(e))
    return auth.byPassword
      ? 'The server refused the password — check the user and password, and that the server allows password logins (PasswordAuthentication yes).'
      : auth.passphrase
        ? 'The server refused the key, or the passphrase is wrong.'
        : 'The server refused the key. Attach or paste a private key it accepts, or add this computer’s public key to ~/.ssh/authorized_keys on the server.';
  if (/Could not resolve hostname/i.test(e)) return 'Unknown host — check the server name.';
  if (/Connection refused/i.test(e)) return 'Connection refused — is SSH running on that port?';
  if (/timed out/i.test(e))
    return 'The connection timed out — check the host, the port and the firewall.';
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(e))
    return 'The server’s host key changed since the last connection. If that’s expected, remove its line from ~/.ssh/known_hosts.';
  if (/invalid format|error in libcrypto|load key/i.test(e))
    return 'That private key couldn’t be read — paste the whole key, including the BEGIN and END lines.';
  return e.split(/\r?\n/).filter(Boolean).at(-1) ?? 'Could not connect.';
}
