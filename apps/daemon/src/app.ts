import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { registerPlanningRoutes } from './routes/planning';
import { registerPipelineRoutes } from './routes/pipeline';
import { registerUsageRoutes } from './routes/usage';
import { registerRuntimeRoutes } from './routes/runtime';
import { registerMobileRoutes } from './routes/mobile';
import { registerDeployRoutes } from './routes/deploy';
import { registerTelegramRoutes } from './routes/telegram';
import { ErrorService } from './services/errors/error-service';
import { RunService } from './services/run-service';
import { MobileService } from './services/mobile/mobile-service';
import { DeployService } from './services/deploy-service';
import { TelegramService } from './services/telegram/telegram-service';
import { FileService } from './services/files';
import { registerIntegrationRoutes } from './routes/integrations';
import { McpService } from './services/mcp/mcp-service';
import { MemoryService } from './services/memory';
import { HandoffService } from './services/handoff';
import { SafetyService } from './services/safety';
import { registerSafetyRoutes } from './routes/safety';
import { registerAgentMcpRoutes } from './routes/agent-mcp';
import { createRedactor } from './safety/redact';
import { DocsService } from './services/docs';
import { registerMemoryDocsRoutes } from './routes/memory-docs';
import { PmsService } from './services/pms/pms-service';
import { SheetService } from './services/sheets/sheet-service';
import { ScheduleService } from './services/schedules/schedule-service';
import { CommandAdvisor } from './services/onboarding/command-advisor';
import { UsageService } from './services/usage';
import { createBrowserChecker, type BrowserChecker } from './services/orchestrator/browser-check';
import { Orchestrator } from './services/orchestrator/orchestrator';
import { screenshotDir } from './services/screenshots';
import * as gitops from './services/orchestrator/git-ops';
import { PullRequestFollower } from './services/orchestrator/pr-follow-up';
import { PlannerService } from './services/planner/service';
import type { TicketReference } from './services/planner/tickets';
import { RunRecorder } from './services/runs';
import { TaskService } from './services/tasks';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ensureHome, type DaemonConfig } from './config';
import type { AppContext } from './context';
import { openDb, type DbHandle } from './db/client';
import { projects as projectsTable, tasks as tasksTable } from './db/schema';
import { EventBus } from './events/bus';
import { registerErrorHandler } from './http/errors';
import { originChecker, registerLocalOnlyGuard } from './http/security';
import { registerFsRoutes } from './routes/fs';
import { registerEngineRoutes } from './routes/engines';
import { registerTerminalRoutes } from './routes/terminals';
import { EngineRegistry } from './engines/registry';
import { TerminalService } from './services/terminals';
import { registerGithubRoutes } from './routes/github';
import { registerProjectRoutes } from './routes/projects';
import { registerGitRoutes } from './routes/git';
import { GitManager } from './services/git-manager';
import { registerScheduleRoutes } from './routes/schedules';
import { registerSettingsRoutes } from './routes/settings';
import { registerSystemRoutes } from './routes/system';
import { FsService } from './services/fs';
import { GithubService, type GithubServiceOptions } from './services/github';
import { AttachmentStore } from './services/attachments';
import { ProjectService } from './services/projects';
import { SecretStore } from './services/secrets';
import { ProjectSecretsService } from './services/project-secrets';
import { registerProjectSecretRoutes } from './routes/project-secrets';
import { SettingsService } from './services/settings';
import { WsGateway } from './ws/gateway';

export interface BuildOptions {
  github?: GithubServiceOptions;
  engines?: { autoRefresh?: boolean; extraPath?: string[] };
  orchestrator?: {
    autoStart?: boolean;
    /** Replaces the headless-browser check after tests (tests pass a fake). */
    browserCheck?: BrowserChecker;
  };
  /** Following the pull requests tasks opened. */
  pullRequests?: { autoPoll?: boolean; pollMs?: number };
  pms?: { autoPoll?: boolean };
  sheets?: { autoPoll?: boolean };
  /** Look for due schedules on a timer, and the clock they use (tests drive both). */
  schedules?: { autoStart?: boolean; now?: () => number };
  /** How often auto deploy looks for new commits (0 = only on git/task events). */
  /** Auto deploy polling, and how pipeline runs are followed (tests shorten the waits). */
  deploy?: {
    pollMs?: number;
    follow?: { everyMs?: number; noRunMs?: number; timeoutMs?: number };
  };
  /** Telegram Bot API base URL (tests use a fake) and whether to connect on start. */
  telegram?: { apiBase?: string; autoStart?: boolean };
}

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
  dbHandle: DbHandle;
}

export async function buildApp(config: DaemonConfig, opts: BuildOptions = {}): Promise<BuiltApp> {
  ensureHome(config);
  const app = Fastify({
    logger:
      config.logLevel === 'silent'
        ? false
        : {
            level: config.logLevel,
            redact: ['req.headers.authorization', 'req.headers.cookie'],
            transport:
              process.env.NODE_ENV === 'production'
                ? undefined
                : {
                    target: 'pino-pretty',
                    options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
                  },
          },
    bodyLimit: 25 * 1024 * 1024,
  });

  const dbHandle = openDb(config.dbPath);
  const bus = new EventBus({
    onListenerError: (err, e) => app.log.error({ err, type: e.type }, 'event listener failed'),
  });
  const isOriginAllowed = originChecker(config.allowedOrigins);
  const gateway = new WsGateway(bus, { isOriginAllowed, version: config.version });

  const settings = new SettingsService(dbHandle.db, bus, app.log);
  const secrets = new SecretStore(dbHandle.db, config.home);
  const projectSecrets = new ProjectSecretsService({
    db: dbHandle.db,
    bus,
    store: secrets,
    log: app.log,
  });
  projectSecrets.attach();
  const workspaceRoot = () => settings.get().workspaceRoot ?? join(config.home, 'workspaces');
  const github = new GithubService(dbHandle.db, secrets, bus, opts.github);
  const fs = new FsService({
    aiHarnessHome: config.home,
    workspaceRoot,
    projectAtPath: (p) =>
      dbHandle.db
        .select({
          id: projectsTable.id,
          localPath: projectsTable.localPath,
          archivedAt: projectsTable.archivedAt,
        })
        .from(projectsTable)
        .where(eq(projectsTable.localPath, p))
        .get() ?? null,
    allProjectPaths: () =>
      dbHandle.db
        .select({ id: projectsTable.id, localPath: projectsTable.localPath })
        .from(projectsTable)
        .all(),
  });
  const attachments = new AttachmentStore({ root: join(config.home, 'attachments'), log: app.log });
  const projects = new ProjectService({
    db: dbHandle.db,
    bus,
    fs,
    github,
    attachments,
    workspaceRoot,
    log: app.log,
  });

  const terminals = new TerminalService(dbHandle.db, bus);
  const engineRegistry = new EngineRegistry({
    db: dbHandle.db,
    bus,
    secrets,
    settings,
    terminals,
    home: config.home,
    log: app.log,
    autoRefresh: opts.engines?.autoRefresh ?? process.env.NODE_ENV !== 'test',
    extraPath: opts.engines?.extraPath,
    projectEnv: projectSecrets.envFor,
  });
  engineRegistry.init();
  bus.subscribe((e) => {
    if (e.type === 'settings.updated') engineRegistry.reschedule();
  });

  const memory = new MemoryService(dbHandle.db, bus, settings);
  const files = new FileService(dbHandle.db);
  const runs = new RunRecorder(dbHandle.db, bus, () => settings.get().pricing);
  // Secrets are masked in run logs and terminals (Settings → Safety).
  const redactor = createRedactor(
    () => secrets.values(),
    () => settings.get().safety.redactSecrets,
  );
  runs.setRedactor(redactor);
  terminals.setRedactor(redactor);
  const safety = new SafetyService({
    db: dbHandle.db,
    bus,
    settings,
    home: config.home,
    url: () => {
      const a = app.server.address();
      return a && typeof a === 'object' ? `http://127.0.0.1:${a.port}` : null;
    },
  });
  engineRegistry.setGuardProvider(safety.provider);
  const taskService = new TaskService(dbHandle.db, bus);
  const planner = new PlannerService({
    db: dbHandle.db,
    bus,
    tasks: taskService,
    engines: engineRegistry,
    runs,
    settings,
    memory,
    attachments,
    // PmsService is built later (it depends on the Planner); resolved per lookup.
    tickets: {
      lookup: (projectId: string, keys: string[]): Promise<TicketReference[]> =>
        pms.lookupTickets(projectId, keys),
    },
    log: app.log,
  });
  const orchestrator = new Orchestrator({
    db: dbHandle.db,
    bus,
    tasks: taskService,
    engines: engineRegistry,
    runs,
    settings,
    memory,
    github,
    home: config.home,
    log: app.log,
    projectEnv: projectSecrets.envFor,
    redact: redactor,
    // Late-bound: the git manager is built below and itself uses the orchestrator's merge lock.
    publish: (projectId, branch): Promise<void> => gitManager.publish(projectId, branch),
    browserCheck: opts.orchestrator?.browserCheck ?? createBrowserChecker(),
    autoStart: opts.orchestrator?.autoStart ?? process.env.NODE_ENV !== 'test',
  });
  const pullRequests = new PullRequestFollower({
    db: dbHandle.db,
    github,
    actions: orchestrator,
    log: app.log,
    autoPoll: opts.pullRequests?.autoPoll ?? process.env.NODE_ENV !== 'test',
    pollMs: opts.pullRequests?.pollMs,
  });
  const gitManager: GitManager = new GitManager({
    db: dbHandle.db,
    bus,
    projects,
    github,
    redact: redactor,
    lock: (projectId, fn) => orchestrator.withMergeLock(projectId, fn),
  });
  // Markdown handoff notes (.ai-harness/PROJECT.md, tasks/<KEY>.md) so any agent can pick up a task.
  const handoff = new HandoffService({
    db: dbHandle.db,
    bus,
    settings,
    tasks: taskService,
    engines: engineRegistry,
    log: app.log,
    redact: redactor,
  });
  handoff.setSource(orchestrator);
  handoff.attach();
  orchestrator.setHandoff(handoff);
  const errorService = new ErrorService(dbHandle.db, bus, taskService, terminals);
  errorService.setRedactor(redactor);
  errorService.attach();
  errorService.setTaskFixer((id) => orchestrator.fixFailed(id));
  const runner = new RunService(
    dbHandle.db,
    bus,
    terminals,
    projects,
    errorService,
    projectSecrets.envFor,
  );
  runner.attach();
  const deploys = new DeployService({
    db: dbHandle.db,
    bus,
    terminals,
    secrets,
    github,
    errors: errorService,
    home: config.home,
    follow: opts.deploy?.follow,
  });
  deploys.attach(opts.deploy?.pollMs ?? (process.env.NODE_ENV === 'test' ? 0 : 20_000));
  const mcp = new McpService(dbHandle.db, bus, secrets);
  const telegram = new TelegramService({
    db: dbHandle.db,
    bus,
    secrets,
    projects,
    tasks: taskService,
    orchestrator,
    planner,
    safety,
    deploys,
    runner,
    log: app.log,
    apiBase: opts.telegram?.apiBase,
  });
  telegram.attach();
  const pms = new PmsService({
    db: dbHandle.db,
    bus,
    mcp,
    tasks: taskService,
    planner,
    orchestrator,
    log: app.log,
    autoPoll: opts.pms?.autoPoll ?? process.env.NODE_ENV !== 'test',
  });
  pms.attach();
  const sheets = new SheetService({
    db: dbHandle.db,
    bus,
    tasks: taskService,
    planner,
    log: app.log,
    autoPoll: opts.sheets?.autoPoll ?? process.env.NODE_ENV !== 'test',
  });
  sheets.attach();
  const schedules = new ScheduleService({
    db: dbHandle.db,
    bus,
    tasks: taskService,
    home: config.home,
    projectEnv: projectSecrets.envFor,
    redact: redactor,
    log: app.log,
    autoStart: opts.schedules?.autoStart ?? process.env.NODE_ENV !== 'test',
    now: opts.schedules?.now,
  });
  schedules.attach();
  const commandAdvisor = new CommandAdvisor({
    db: dbHandle.db,
    bus,
    engines: engineRegistry,
    runs,
    settings,
    log: app.log,
  });
  bus.subscribe((e) => {
    if (e.type === 'project.deleted')
      rmSync(screenshotDir(config.home, e.payload.projectId), { recursive: true, force: true });
  });
  // Work interrupted by a restart can't be resumed mid-stream: mark it failed.
  runs.failOrphans();
  planner.failOrphans();
  // Onboarding and the Documenter write memory directly; refresh the mirror file and the UI.
  bus.subscribe((e) => {
    if (e.type === 'project.onboarding' && e.payload.status === 'done')
      memory.changed(e.payload.projectId);
    if (e.type === 'task.status_changed' && e.payload.to === 'DONE') {
      memory.changed(e.payload.projectId);
      // It passed review and tests, so its checklist is complete too.
      taskService.completeSubtasks(e.payload.taskId, 'all');
      // Re-analyse only when code lands into an empty scratch repo or when a merged task
      // changes manifests / native project configuration (avoiding repeat onboarding loops).
      void maybeReonboardAfterTaskDone(
        dbHandle.db,
        projects,
        e.payload.projectId,
        e.payload.taskId,
      ).catch((err) =>
        app.log.warn(
          { err, projectId: e.payload.projectId, taskId: e.payload.taskId },
          'post-task re-onboarding failed',
        ),
      );
    }
  });
  // The wizard's initial requirement is planned as soon as onboarding has analysed the folder.
  bus.subscribe((e) => {
    if (
      e.type === 'project.onboarding' &&
      (e.payload.status === 'done' || e.payload.status === 'failed')
    ) {
      try {
        planner.planInitialRequirement(e.payload.projectId);
      } catch (err) {
        app.log.warn({ err, projectId: e.payload.projectId }, 'could not start initial planning');
      }
    }
  });

  const ctx: AppContext = {
    attachments,
    config,
    db: dbHandle.db,
    bus,
    gateway,
    settings,
    secrets,
    projectSecrets,
    fs,
    github,
    projects,
    engines: engineRegistry,
    terminals,
    tasks: taskService,
    planner,
    runs,
    orchestrator,
    pullRequests,
    usage: new UsageService(dbHandle.db, engineRegistry, () => settings.get().pricing),
    errors: errorService,
    runner,
    mobile: new MobileService(),
    deploys,
    telegram,
    files,
    docs: new DocsService(dbHandle.db, files, config.home),
    safety,
    mcp,
    pms,
    sheets,
    schedules,
    commandAdvisor,
    memory,
    git: gitManager,
    workspaceRoot,
    startedAt: Date.now(),
  };

  registerErrorHandler(app);
  await app.register(cors, {
    origin: config.allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 10 } });
  // Must come after the websocket plugin: its onRequest hook marks upgrade
  // requests so rejected upgrades get their raw socket destroyed.
  registerLocalOnlyGuard(app, { bindHost: config.host, isOriginAllowed });

  gateway.register(app);
  registerSystemRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerGitRoutes(app, ctx);
  registerFsRoutes(app, ctx);
  registerGithubRoutes(app, ctx);
  registerEngineRoutes(app, ctx);
  registerTerminalRoutes(app, ctx);
  registerPlanningRoutes(app, ctx);
  registerPipelineRoutes(app, ctx);
  registerUsageRoutes(app, ctx);
  registerRuntimeRoutes(app, ctx);
  registerMobileRoutes(app, ctx);
  registerDeployRoutes(app, ctx);
  registerTelegramRoutes(app, ctx);
  registerIntegrationRoutes(app, ctx);
  registerMemoryDocsRoutes(app, ctx);
  registerSafetyRoutes(app, ctx);
  registerAgentMcpRoutes(app, ctx);
  registerProjectSecretRoutes(app, ctx);
  registerScheduleRoutes(app, ctx);

  app.addHook('onReady', async () => {
    attachments.sweepStaging();
    projects.resumeInterruptedOnboarding();
    orchestrator.start();
    pullRequests.start();
    mcp.start();
    schedules.start();
    if (opts.telegram?.autoStart ?? process.env.NODE_ENV !== 'test') void telegram.start();
  });

  app.addHook('onClose', async () => {
    sheets.stop();
    await schedules.stop();
    commandAdvisor.stop();
    await pms.stop();
    await pullRequests.stop();
    await orchestrator.stop();
    await mcp.stop();
    handoff.stop();
    safety.stop();
    await planner.stop();
    await engineRegistry.stop();
    deploys.close();
    await telegram.stop();
    runner.stopAll();
    terminals.closeAll();
    await projects.drain();
    // Last before the DB closes: the planner and onboarding above can still write memory.
    memory.stop();
    dbHandle.close();
  });
  return { app, ctx, dbHandle };
}

const REONBOARD_PATH_RE =
  /(?:^|\/)(?:package\.json|pubspec\.yaml|podfile|package\.swift|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradlew(?:\.bat)?|app\.json|app\.config\.[cm]?[jt]s|[^/]+\.xcodeproj\/project\.pbxproj|[^/]+\.xcworkspace\/contents\.xcworkspacedata)$/i;

/** True when a merged diff adds/changes manifests or native project roots that affect commands/capabilities. */
export function shouldReonboardForPaths(paths: readonly string[]): boolean {
  return paths.some((p) => REONBOARD_PATH_RE.test(p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')));
}

function wasEmptyWhenOnboarded(report: ReturnType<ProjectService['get']>['onboardingReport']): boolean {
  if (!report) return true;
  return report.stats.files === 0 || report.notes.some((n) => n.includes('folder is empty'));
}

/**
 * Re-onboard after a task merges when the project was previously an empty scratch repo OR
 * the merge commit changed manifests/native roots; skip repeat scans when commands legitimately stay unset.
 */
export async function maybeReonboardAfterTaskDone(
  db: DbHandle['db'],
  projects: ProjectService,
  projectId: string,
  taskId: string,
): Promise<boolean> {
  let project: ReturnType<ProjectService['get']>;
  try {
    project = projects.get(projectId);
  } catch {
    return false;
  }
  const taskRow = db
    .select({ pipelineState: tasksTable.pipelineState })
    .from(tasksTable)
    .where(eq(tasksTable.id, taskId))
    .get();
  const emptyBefore = wasEmptyWhenOnboarded(project.onboardingReport);
  const noRunCommands = !project.commands.run && !project.commands.services?.length;
  const mergeCommit = taskRow?.pipelineState?.mergeCommit ?? null;

  let shouldRun = false;
  if (mergeCommit) {
    const parent = await gitops.revParse(project.localPath, `${mergeCommit}^1`);
    const changed = parent
      ? (await gitops.changedPaths(project.localPath, parent, mergeCommit)).map((c) => c.path)
      : [];
    shouldRun = shouldReonboardForPaths(changed) || (noRunCommands && emptyBefore);
  } else {
    shouldRun = noRunCommands && (project.onboardingStatus !== 'done' || emptyBefore);
  }

  if (!shouldRun) return false;
  await projects.runOnboarding(projectId, { queueIfRunning: true });
  return true;
}
