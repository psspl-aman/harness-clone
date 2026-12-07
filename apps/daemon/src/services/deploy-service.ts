import {
  DEPLOY_TOKEN_ENV,
  DeployConfigInputSchema,
  Topics,
  type DeployConfig,
  type DeployConfigDto,
  type DeployOverviewDto,
  type DeployTarget,
  type DeployTrigger,
  type DeploymentDto,
} from '@ai-harness/shared';
import { desc, eq } from 'drizzle-orm';
import { execa } from 'execa';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Db } from '../db/client';
import { deployConfigs, deployments, projects } from '../db/schema';
import { which } from '../engines/binary';
import type { EventBus } from '../events/bus';
import { badRequest, conflict, notFound } from '../http/errors';
import { newId } from '../lib/id';
import { shellCommand } from '../lib/platform';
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
  custom: 'Custom',
};

type ProjectRow = typeof projects.$inferSelect;
type Commands = ProjectRow['commands'];
export interface DeployBins {
  vercel: string;
  firebase: string;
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
  auto: false,
  autoBranch: null,
};

/** A sensible starting config per target for this project. */
export function deployDefaults(p: {
  commands: Commands;
  isFlutter: boolean;
}): Record<DeployTarget, DeployConfig> {
  const build = !!p.commands.build?.trim();
  return {
    // Vercel builds JS apps itself; a Flutter app is built here and its web output uploaded.
    vercel: {
      ...EMPTY,
      target: 'vercel',
      ...(p.isFlutter ? { runBuild: build, dir: 'build/web' } : {}),
    },
    firebase: { ...EMPTY, target: 'firebase', runBuild: build, firebaseOnly: 'hosting' },
    git: { ...EMPTY, target: 'git', gitRemote: 'origin', gitBranch: 'production' },
    custom: { ...EMPTY, target: 'custom', runBuild: build },
  };
}

/** The deploy step itself. */
export function deployStep(
  c: DeployConfig,
  bins: DeployBins,
  opts: { gitLease?: string } = {},
): string {
  switch (c.target) {
    case 'vercel':
      return `${bins.vercel} deploy${c.dir?.trim() ? ` "${c.dir.trim()}"` : ''} --yes${c.production ? ' --prod' : ''}`;
    case 'firebase':
      return `${bins.firebase} deploy --only ${c.firebaseOnly?.trim() || 'hosting'}${c.firebaseProject ? ` --project ${c.firebaseProject}` : ''} --non-interactive`;
    case 'git': {
      const ref = `refs/heads/${c.gitBranch || 'production'}`;
      const lease =
        opts.gitLease !== undefined ? ` --force-with-lease=${ref}:${opts.gitLease}` : '';
      return `git push${lease} ${c.gitRemote || 'origin'} HEAD:${ref}`;
    }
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
  opts: { install?: boolean; gitLease?: string } = {},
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
}

export interface DeployDeps {
  db: Db;
  bus: EventBus;
  terminals: TerminalService;
  secrets: SecretStore;
  github: GithubService;
  errors: ErrorService;
  /** AI Harness home directory for deployments that build in an isolated worktree. */
  home: string;
}

/**
 * Deploys a project — by hand (Deploy button) or by itself when its watched branch gets new
 * commits (a merged task, a commit, a pull…). A deploy is the project's test/build commands plus
 * the target's deploy step, run in a terminal so its output streams live.
 */
export class DeployService {
  private readonly active = new Map<string, Active>();
  private readonly starting = new Set<string>();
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
    const row = this.configRow(projectId);
    return {
      projectId,
      config: row ? this.toDto(row.config, p, bins) : null,
      suggested: detected.vercelJson ? 'vercel' : detected.firebaseJson ? 'firebase' : null,
      defaults: deployDefaults({ commands: p.commands, isFlutter }),
      branches: branchesOut ? branchesOut.split('\n').filter(Boolean) : [],
      remotes: remotesOut ? remotesOut.split('\n').filter(Boolean) : [],
      currentBranch: current || null,
      detected,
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
    const { token, ...config } = DeployConfigInputSchema.parse(raw);
    if (config.target === 'custom' && !config.command?.trim())
      throw badRequest('Enter the deploy command');
    if (config.runBuild && !p.commands.build?.trim())
      throw badRequest('There’s no build command — set one under Overview → Commands first');
    if (config.runTests && !p.commands.test?.trim())
      throw badRequest('There’s no test command — set one under Overview → Commands first');
    if (token !== undefined) {
      if (token) this.d.secrets.set(this.secretName(projectId), token);
      else this.d.secrets.delete(this.secretName(projectId));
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
    await this.dropWorktree(p.localPath, projectId);
    return this.overview(projectId);
  }

  // ── Deploying ──

  /** Redeploy a successful, committed release using the current saved deploy settings. */
  async rollback(projectId: string, deploymentId: string): Promise<DeploymentDto> {
    this.project(projectId);
    const source = this.dto(deploymentId);
    if (source.projectId !== projectId) throw notFound('Deployment');
    if (source.status !== 'success')
      throw badRequest('Only successful deploys can be rolled back to');
    if (!source.commit || source.dirty)
      throw badRequest('This deploy cannot be restored because its exact source was not committed');
    const config = this.configRow(projectId);
    if (!config) throw badRequest('Set up deploying first (Deploy tab)');
    if (config.config.target !== source.target)
      throw badRequest('The saved deploy target must match the deployment being restored');
    return this.deploy(projectId, 'rollback', { branch: source.branch, commit: source.commit });
  }

  /**
   * Start a deploy. Manual deploys ship the project folder as it is (uncommitted changes
   * included); auto deploys ship the watched branch's commit — in the project folder when that
   * branch is checked out there, otherwise in a separate worktree (installing dependencies first).
   * Rollbacks always use a clean worktree of the recorded commit.
   */
  async deploy(
    projectId: string,
    trigger: DeployTrigger = 'manual',
    at?: { branch: string | null; commit: string },
  ): Promise<DeploymentDto> {
    if (this.starting.has(projectId) || this.active.has(projectId))
      throw conflict('A deploy is already running');
    this.starting.add(projectId);
    try {
      return await this.startDeploy(projectId, trigger, at);
    } finally {
      this.starting.delete(projectId);
    }
  }

  private async startDeploy(
    projectId: string,
    trigger: DeployTrigger,
    at?: { branch: string | null; commit: string },
  ): Promise<DeploymentDto> {
    const p = this.project(projectId);
    if (p.archivedAt) throw conflict('This project is archived — restore it to deploy');
    const row = this.configRow(projectId);
    if (!row) throw badRequest('Set up deploying first (Deploy tab)');
    const config = row.config;
    const { bins } = await this.bins();

    const head = await git(p.localPath, ['rev-parse', '-q', '--verify', 'HEAD']);
    const current = await git(p.localPath, ['symbolic-ref', '--short', '-q', 'HEAD']);
    let cwd = p.localPath;
    let branch = current || null;
    let commit = head;
    let install = false;
    if (at && (trigger === 'rollback' || !(at.branch === current && at.commit === head))) {
      if ((await git(p.localPath, ['cat-file', '-e', `${at.commit}^{commit}`])) === null)
        throw badRequest('The deployment commit is no longer available in this repository');
      cwd = await this.worktree(p.localPath, projectId, at.commit, trigger === 'rollback');
      branch = at.branch;
      commit = at.commit;
      install = true;
    }
    const dirty =
      cwd === p.localPath && head
        ? !!(await git(p.localPath, ['status', '--porcelain', '--untracked-files=normal']))
        : false;
    const message = commit ? await git(cwd, ['log', '-1', '--format=%s', commit]) : null;

    const env: Record<string, string> = { FORCE_COLOR: '1' };
    const tokenEnv = DEPLOY_TOKEN_ENV[config.target];
    const token = this.d.secrets.get(this.secretName(projectId));
    if (tokenEnv && token) env[tokenEnv] = token;
    let gitLease: string | undefined;
    if (config.target === 'git') {
      const url = await git(p.localPath, ['remote', 'get-url', config.gitRemote || 'origin']);
      if (!url)
        throw badRequest(`This project has no git remote “${config.gitRemote || 'origin'}”`);
      Object.assign(env, this.d.github.gitEnvFor(url), { GIT_TERMINAL_PROMPT: '0' });
      if (trigger === 'rollback') {
        const remoteHead = await git(
          p.localPath,
          [
            'ls-remote',
            '--refs',
            config.gitRemote || 'origin',
            `refs/heads/${config.gitBranch || 'production'}`,
          ],
          env,
        );
        if (remoteHead === null)
          throw badRequest('Could not read the deployment branch from the remote');
        gitLease = remoteHead.split(/\s/)[0] ?? '';
      }
    }

    const command = deployCommand(config, p.commands, bins, { install, gitLease });
    const id = newId('dep');
    const sh = shellCommand(command);
    const term = this.d.terminals.create({
      kind: 'run',
      title: `${trigger === 'rollback' ? 'Rollback' : 'Deploy'} · ${LABELS[config.target]}`,
      cwd,
      command: sh.file,
      args: sh.args,
      projectId,
      env,
    });
    this.active.set(projectId, {
      id,
      projectId,
      terminalId: term.id,
      log: '',
      url: null,
      cancelled: false,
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
    if (this.checking.has(projectId) || this.starting.has(projectId) || this.active.has(projectId))
      return null;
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
    if (!a) return;
    this.active.delete(a.projectId);
    const ok = !a.cancelled && code === 0;
    const row = this.d.db.select().from(deployments).where(eq(deployments.id, a.id)).get();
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

  /** Detached checkout of `commit`, reused for auto deploys and cleaned for rollbacks. */
  private async worktree(
    repo: string,
    projectId: string,
    commit: string,
    clean = false,
  ): Promise<string> {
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
    // Rollbacks must not inherit generated files or dependencies from a later release.
    if (clean && (await git(path, ['clean', '-fdx'])) === null) throw fail('clean checkout failed');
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
      this.d.terminals.kill(a.terminalId);
    }
    this.d.secrets.delete(this.secretName(projectId));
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
    const [vercel, firebase] = await Promise.all([which('vercel'), which('firebase')]);
    this.binsCache = {
      at: Date.now(),
      cli: { vercel: !!vercel, firebase: !!firebase },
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
      preview = deployCommand(c, p.commands, bins);
    } catch (err) {
      preview = (err as Error).message;
    }
    return {
      ...c,
      hasToken: !!this.d.secrets.get(this.secretName(p.id)),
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

  /** For tests/routes: the deploy in flight for a project. */
  running(projectId: string): string | null {
    return this.active.get(projectId)?.id ?? null;
  }
}
