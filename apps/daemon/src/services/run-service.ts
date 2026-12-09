import {
  Topics,
  type ProcessStatus,
  type ProjectRunDto,
  type ProjectServiceDto,
  type RunDeviceDto,
  type RunKind,
  type ServiceRunDto,
  type StartRunInput,
  type TerminalInfo,
} from '@ai-harness/shared';
import { eq, ne } from 'drizzle-orm';
import { statSync } from 'node:fs';
import { connect } from 'node:net';
import { relative, resolve } from 'node:path';
import type { Db } from '../db/client';
import { projects } from '../db/schema';
import type { EventBus } from '../events/bus';
import { badRequest, conflict, notFound } from '../http/errors';
import { interactiveShell, shellCommand } from '../lib/platform';
import { needsInstall } from './dependency-check';
import { stripAnsi } from './errors/matchers';
import {
  MOBILE_INSTALL_MATCHER,
  SERVICE_READY_MATCHER,
  type ErrorService,
} from './errors/error-service';
import type { ProjectEnvProvider } from './project-secrets';
import { ANDROID_STRATEGY } from './mobile/android-runner';
import { FLUTTER_STRATEGY } from './mobile/flutter';
import { IOS_STRATEGY } from './mobile/ios-runner';
import { REACT_NATIVE_STRATEGY } from './mobile/react-native-runner';
import type { ExtraServiceDef, RunnerContext, RunnerStrategy } from './mobile/runner-strategy';
import type { ProjectService } from './projects';
import type { TerminalService } from './terminals';

/** Frameworks RunService can point a device at. */
const STRATEGIES: RunnerStrategy[] = [
  FLUTTER_STRATEGY,
  ANDROID_STRATEGY,
  REACT_NATIVE_STRATEGY,
  IOS_STRATEGY,
];
const strategyFor = (command: string) => STRATEGIES.find((s) => s.matches?.(command)) ?? null;
const runnerCtx = (p: typeof projects.$inferSelect): RunnerContext => ({
  localPath: p.localPath,
  mobileProjects: p.onboardingReport?.mobileProjects,
});

const URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d{2,5})?(?:\/[^\s'"<>)]*)?/gi;
const PORT_BUSY_RE =
  /^.*(?:EADDRINUSE|address already in use|port \d{2,5} is (?:already )?in use(?!, trying)).*$/im;
const PORT_IN_LINE_RE = /(?::|port\s+)(\d{2,5})\b/i;
const TITLES: Record<RunKind, string> = {
  run: 'Dev server',
  build: 'Build',
  test: 'Tests',
  install: 'Install',
};
/** Ports AI Harness itself uses. */
const RESERVED = new Set([4317, 4318]);
const SETTLE_MS = 4000;
const MAIN_SERVICE = /^(web|frontend|front|client|ui|app|site|www)$/i;

/** `definitions()`'s internal service shape — `ProjectServiceDto` plus the optional, never
 *  publicly-exposed `exec` a native-build strategy can attach (see `ServiceState.exec`). */
type ServiceDef = ProjectServiceDto & { exec?: { command: string; args: string[] } };

interface ServiceState extends ServiceRunDto {
  stopping: boolean;
  /** Whether this service's terminal has ever actually exited — independent of `status`, which
   *  for a native build's one-shot `app` service keeps reporting `running` after success (the
   *  build is done, but the app it produced is running on the device — see Observation 1). Once
   *  a terminal exits, no further `terminal.exit` event will ever arrive for it, so `stop()`
   *  reads this instead of waiting on one that can't come. */
  terminalExited: boolean;
  /** When a strategy supplies it (iOS's xcodebuild invocation): the real argv `command` is
   *  actually spawned with, bypassing the shell entirely — `command` stays a display-only
   *  preview. Never exposed in the public DTO. */
  exec: { command: string; args: string[] } | null;
}

/** A server waiting to start, with its resolved folder. */
interface Launch {
  s: ServiceState;
  cwd: string;
}

/** The install command running before the servers start. */
interface PendingInstall {
  terminalId: string;
  stopping: boolean;
  launches: Launch[];
}

interface ProjectRun {
  projectId: string;
  startedAt: number;
  services: ServiceState[];
  install: PendingInstall | null;
  /** The device picked in Run (null → Flutter's command's own `-d`, or no device at all). */
  device: RunDeviceDto | null;
  /** The strategy resolved for `device` in start(), if any — read by launch()/onOutput()/
   *  onExit() instead of re-matching a command string, which a native build command has none
   *  of (it's a plain Gradle/xcodebuild invocation, not a device-aware CLI like `flutter run`). */
  deviceStrategy: RunnerStrategy | null;
  /** Second, independently-lifecycled services the strategy declared besides the main build
   *  (e.g. React Native's Metro bundler) — kept here, not on ServiceState/the DTO, since
   *  `waitUntilReady` is a function and is never sent to the frontend. Always `[]` outside a
   *  native device run that declared one. */
  extraServices: ExtraServiceDef[];
  /** Each extra service's readiness result, by name, resolved once (never re-invoked) right
   *  after its terminal spawns — awaited before a native build's afterBuild() installs/
   *  launches. Never rejects: a failure resolves to `{ error }`. */
  serviceReady: Map<string, Promise<{ ok: true } | { error: string }>>;
  /** Aborts an extra service's still-pending readiness check — called wherever that service
   *  gets torn down, so nothing keeps polling in the background past the run's own lifetime. */
  serviceAbort: Map<string, AbortController>;
  /** Whether this run's device-side cleanup (`deviceStrategy.afterStop`, e.g. undoing `adb
   *  reverse`) has already been attempted — set at most once, however many times `/run/stop`
   *  or an archive/delete reaches this run (a native build's own service can get permanently
   *  stuck reporting `running`, so `stop()`'s normal "nothing live" check can't be relied on
   *  here to make a repeat call a no-op). */
  reverseCleanupAttempted: boolean;
}

/** A Flutter run on a native device (phone, emulator, simulator, desktop) — no URL to preview. */
const onNativeDevice = (run: ProjectRun) => !!run.device && run.device.kind !== 'web';

/** Is something already listening on this port (IPv4 or IPv6 loopback)? */
export function portInUse(port: number, timeoutMs = 600): Promise<boolean> {
  const probe = (host: string) =>
    new Promise<boolean>((done) => {
      const s = connect({ port, host });
      const finish = (v: boolean) => {
        s.destroy();
        done(v);
      };
      s.setTimeout(timeoutMs, () => finish(false));
      s.once('connect', () => finish(true));
      s.once('error', () => finish(false));
    });
  return Promise.all([probe('127.0.0.1'), probe('::1')]).then(([a, b]) => a || b);
}

const portOf = (url: string) => {
  try {
    const u = new URL(url);
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch {
    return null;
  }
};

/**
 * Runs the project's own commands in PTYs: its dev server(s) — one command, or
 * several services (frontend, API, worker…) each in its own terminal with its
 * own port and preview URL — and one-shot build/test/install runs.
 */
export class RunService {
  private readonly runs = new Map<string, ProjectRun>();
  private readonly settle = new Map<string, NodeJS.Timeout>();
  /** Which run currently "owns" a device for `afterStop` cleanup purposes, keyed by device id —
   *  a fresh `start()` on that device always supersedes whoever claimed it before. Without this,
   *  a stale run's belated `/run/stop` or archive/delete (e.g. a project nobody ever explicitly
   *  stopped, reached long after a different project started reusing the same physical device)
   *  could remove a newer, currently-active run's own `adb reverse` mapping — per-run idempotency
   *  alone only stops the SAME run from cleaning up twice; it says nothing about whether the
   *  device has since moved on to a different run entirely. */
  private readonly deviceOwners = new Map<string, ProjectRun>();

  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
    private readonly terminals: TerminalService,
    private readonly projectsSvc: ProjectService,
    private readonly errors: ErrorService,
    /** The project's secrets, injected into the processes started here. */
    private readonly projectEnv: ProjectEnvProvider,
  ) {}

  attach(): void {
    this.resetStaleStatuses();
    this.bus.subscribe((e) => {
      if (e.type === 'terminal.output') this.onOutput(e.payload.terminalId, e.payload.data);
      if (e.type === 'terminal.exit') this.onExit(e.payload.terminalId, e.payload.exitCode);
      if (e.type === 'project.deleted' || e.type === 'project.archived')
        this.forget(e.payload.projectId);
    });
  }

  /** An archived or removed project's processes are stopped (its files are left alone). */
  private forget(projectId: string) {
    const r = this.runs.get(projectId);
    for (const s of r?.services ?? []) this.clearSettle(s.terminalId);
    for (const controller of r?.serviceAbort.values() ?? []) controller.abort();
    if (r) void this.cleanupDeviceReverse(r);
    this.runs.delete(projectId);
    for (const t of this.terminals.list({ projectId })) {
      if (t.status === 'running') this.terminals.kill(t.id);
    }
  }

  /**
   * Undoes `run`'s device-side state (e.g. `adb reverse`) via its strategy's `afterStop`, at
   * most once per run — however many times `/run/stop` or an archive/delete reaches it — and
   * only while `run` is still the registered owner of its device (see `deviceOwners`): a stale,
   * never-stopped run reached long after a different project started reusing the same physical
   * device must never remove that newer run's own mapping. A no-op for any run whose strategy
   * doesn't declare `afterStop` (native Android, Flutter, iOS, non-device runs).
   */
  private async cleanupDeviceReverse(run: ProjectRun): Promise<void> {
    if (!run.device || !run.deviceStrategy?.afterStop || run.reverseCleanupAttempted) return;
    run.reverseCleanupAttempted = true;
    if (this.deviceOwners.get(run.device.id) !== run) return;
    try {
      await run.deviceStrategy.afterStop(run.device);
    } catch {
      // Best-effort cleanup only — a run is tearing down either way.
    }
  }

  status(projectId: string): ProjectRunDto {
    this.project(projectId);
    const r = this.runs.get(projectId);
    const services: ServiceRunDto[] = (r?.services ?? []).map(
      ({ stopping: _s, terminalExited: _te, exec: _ex, ...dto }) => dto,
    );
    const has = (st: ProcessStatus) => services.some((s) => s.status === st);
    const status: ProcessStatus = has('starting')
      ? 'starting'
      : has('running')
        ? 'running'
        : has('crashed')
          ? 'crashed'
          : 'stopped';
    const withUrl = services.filter(
      (s) => s.url && (s.status === 'running' || s.status === 'starting'),
    );
    const main = withUrl.find((s) => MAIN_SERVICE.test(s.name)) ?? withUrl[0] ?? null;
    const crashed = services.find((s) => s.status === 'crashed');
    const installTerminalId = r?.install?.terminalId ?? null;
    return {
      projectId,
      status,
      command:
        services.length > 1
          ? services.map((s) => s.name).join(' + ')
          : (services[0]?.command ?? null),
      terminalId: installTerminalId ?? services.find((s) => s.terminalId)?.terminalId ?? null,
      installTerminalId,
      previewUrl: main?.url ?? null,
      startedAt: r?.startedAt ?? null,
      exitCode: crashed?.exitCode ?? null,
      services,
      device: r?.device ?? null,
    };
  }

  /**
   * The services Run would start, and the device strategy used (if any). With a device, a
   * single-command strategy (Flutter) rewrites the configured command with a device flag; a
   * native build strategy (Android) instead builds a fresh service from its own resolved build
   * command, ignoring whatever `commands.run` holds — there's no user-typed command to retarget.
   */
  private async definitions(
    p: typeof projects.$inferSelect,
    device: RunDeviceDto | null,
  ): Promise<{
    defs: ServiceDef[];
    strategy: RunnerStrategy | null;
    extraServices: ExtraServiceDef[];
  }> {
    const ctx = runnerCtx(p);
    if (device) {
      const native = STRATEGIES.find((s) => s.isProject(ctx) && s.buildCommandForDevice);
      if (native) {
        const result = await native.buildCommandForDevice!(ctx, device);
        if ('error' in result) throw badRequest(result.error);
        const extraServices = result.extraServices ?? [];
        return {
          defs: [
            {
              name: 'app',
              command: result.command,
              cwd: result.cwd,
              port: null,
              exec: result.exec,
            },
            ...extraServices.map((e) => ({
              name: e.name,
              command: e.command,
              cwd: e.cwd,
              port: e.port,
            })),
          ],
          strategy: native,
          extraServices,
        };
      }
    }
    const list = p.commands.services?.filter((s) => s.command.trim()) ?? [];
    const command = p.commands.run?.trim() || (device ? STRATEGIES[0]!.bareCommand! : '');
    const defs = list.length
      ? list
      : command
        ? [{ name: 'app', command, cwd: null, port: null }]
        : [];
    if (!defs.length)
      throw badRequest('No run command configured — set one under Overview → Commands');
    if (!device) return { defs, strategy: null, extraServices: [] };
    const strategy = STRATEGIES.find((s) => s.isProject(ctx) && s.matches);
    if (!strategy)
      throw badRequest(
        `Running on a device is only available for ${STRATEGIES.map((s) => s.name).join('/')} projects`,
      );
    if (!defs.some((d) => strategy.matches!(d.command)))
      throw badRequest(
        `The run command isn’t “${strategy.exampleCommand}”, so it can’t target ${device.name} — change it in Overview → Commands`,
      );
    return {
      defs: defs.map((d) =>
        strategy.matches!(d.command)
          ? { ...d, command: strategy.withDevice!(d.command, device.id) }
          : d,
      ),
      strategy,
      extraServices: [],
    };
  }

  async start(projectId: string, input: StartRunInput = {}): Promise<ProjectRunDto> {
    const p = this.runnable(projectId);
    const current = this.runs.get(projectId);
    if (current?.services.some((s) => s.status === 'running' || s.status === 'starting'))
      throw conflict('The project is already running — stop or restart it');
    const device = input.device ?? null;
    const { defs, strategy, extraServices } = await this.definitions(p, device);
    // Check every declared port first, so a clash is reported before anything starts.
    const busy = await Promise.all(
      defs.map(async (d) => {
        if (!d.port) return null;
        if (RESERVED.has(d.port))
          return `Port ${d.port} is used by AI Harness itself — give “${d.name}” another port in Overview → Commands.`;
        return (await portInUse(d.port))
          ? `Port ${d.port} is already in use (another app, or an earlier run that’s still going). Stop that process or give “${d.name}” another port in Overview → Commands.`
          : null;
      }),
    );
    const run: ProjectRun = {
      projectId,
      startedAt: Date.now(),
      services: [],
      install: null,
      device,
      deviceStrategy: strategy,
      extraServices,
      serviceReady: new Map(),
      serviceAbort: new Map(),
      reverseCleanupAttempted: false,
    };
    this.runs.set(projectId, run);
    // This run now owns `device` for cleanup purposes, superseding whichever run (if any,
    // possibly a different, stale project) claimed it before.
    if (device && strategy?.afterStop) this.deviceOwners.set(device.id, run);
    const launches: Launch[] = [];
    defs.forEach((d, i) => {
      const s: ServiceState = {
        name: d.name,
        command: d.command,
        cwd: d.cwd ?? null,
        port: d.port ?? null,
        status: 'starting',
        terminalId: null,
        url: null,
        startedAt: Date.now(),
        exitCode: null,
        error: busy[i] ?? null,
        stopping: false,
        terminalExited: false,
        exec: d.exec ?? null,
      };
      run.services.push(s);
      if (s.error) {
        s.status = 'crashed';
        return;
      }
      try {
        launches.push({ s, cwd: this.serviceCwd(p.localPath, d.cwd) });
      } catch (err) {
        s.status = 'crashed';
        s.error = (err as Error).message;
      }
    });
    // An extra service (e.g. Metro) that crashed before ever launching (its port was already
    // taken) still needs a resolved, failed `serviceReady` entry — onExit() only sees services
    // that reached launch() otherwise, and would wrongly proceed to install/launch the app.
    for (const s of run.services) {
      if (s.status === 'crashed' && extraServices.some((e) => e.name === s.name)) {
        run.serviceReady.set(s.name, Promise.resolve({ error: s.error! }));
        this.recordRunError(projectId, SERVICE_READY_MATCHER, s.error!, null);
      }
    }
    const install = launches.length ? this.installFirst(p, launches) : null;
    if (install) {
      const term = this.spawn(p, 'install', install);
      run.install = { terminalId: term.id, stopping: false, launches };
    } else this.launch(p, run, launches);
    this.update(projectId);
    if (run.services.every((s) => s.status === 'crashed'))
      throw badRequest(
        run.services
          .map((s) => s.error)
          .filter(Boolean)
          .join('\n'),
      );
    return this.status(projectId);
  }

  async stop(projectId: string): Promise<ProjectRunDto> {
    const r = this.runs.get(projectId);
    const live =
      r?.services.filter(
        (s) => s.terminalId && (s.status === 'running' || s.status === 'starting'),
      ) ?? [];
    const install = r?.install;
    if (!live.length && !install) return this.status(projectId);
    const ids: string[] = [];
    for (const s of live) {
      s.stopping = true;
      r?.serviceAbort.get(s.name)?.abort();
      if (s.terminalExited) {
        // Its terminal already exited (a native build's one-shot `app` service, still reporting
        // `running` per Observation 1) — there's no live process to kill, and no further
        // `terminal.exit` event will ever arrive to clear it, so clear it here directly instead
        // of handing it to terminate(), which would otherwise wait out its full fallback timeout
        // for nothing.
        this.patch(projectId, s, { status: 'stopped' });
      } else {
        ids.push(s.terminalId!);
      }
    }
    if (install) {
      // Servers still waiting on the install never started: stopping them is immediate.
      install.stopping = true;
      for (const { s } of install.launches) s.status = 'stopped';
      ids.push(install.terminalId);
      this.update(projectId);
    }
    await Promise.all(ids.map((id) => this.terminate(id)));
    if (r) await this.cleanupDeviceReverse(r);
    return this.status(projectId);
  }

  /** Kill a terminal and wait (briefly) for it to exit; a deliberate stop isn't an error. */
  private terminate(id: string): Promise<void> {
    this.errors.expectExit(id);
    const exited = new Promise<void>((done) => {
      const off = this.bus.subscribe((e) => {
        if (e.type === 'terminal.exit' && e.payload.terminalId === id) {
          off();
          done();
        }
      });
      setTimeout(() => {
        off();
        done();
      }, 5000).unref();
    });
    this.terminals.kill(id);
    return exited;
  }

  /**
   * Stops every OTHER still-starting/running service of `run` (by name) — used when a native
   * device run's Gradle build or its extra service (e.g. Metro) fails, so the other one isn't
   * left running for a run that can no longer succeed. Marks them `stopping` first, so their
   * own eventual exit is reported as `stopped`, not `crashed` — they didn't fail on their own.
   * Only ever reached for runs that declared extra services; an ordinary multi-service
   * project's services still fail independently, unchanged.
   */
  private stopSiblings(run: ProjectRun, exceptName: string, reason: string) {
    for (const sib of run.services) {
      if (sib.name !== exceptName) run.serviceAbort.get(sib.name)?.abort();
      if (
        sib.name !== exceptName &&
        sib.terminalId &&
        (sib.status === 'running' || sib.status === 'starting')
      ) {
        sib.stopping = true;
        if (sib.terminalExited) {
          this.patch(run.projectId, sib, { status: 'stopped', error: reason });
        } else {
          this.patch(run.projectId, sib, { error: reason });
          void this.terminate(sib.terminalId);
        }
      }
    }
  }

  /** Restart on the given device, or on the one the last run used. */
  async restart(projectId: string, input: StartRunInput = {}): Promise<ProjectRunDto> {
    const device =
      input.device !== undefined ? input.device : (this.runs.get(projectId)?.device ?? null);
    await this.stop(projectId);
    return this.start(projectId, { device });
  }

  /** Hot reload (`r`) a running `flutter run`, or hot restart (`R`) with `full`. */
  reload(projectId: string, full = false): { key: 'r' | 'R' } {
    this.project(projectId);
    const run = this.runs.get(projectId);
    const s = run?.services.find(
      (x) =>
        x.terminalId &&
        (x.status === 'running' || x.status === 'starting') &&
        strategyFor(x.command)?.reloadKeys,
    );
    const strategy = s ? strategyFor(s.command) : null;
    if (!run || !s?.terminalId || !strategy?.reloadKeys)
      throw conflict('No Flutter app is running — start it first');
    const key = full ? strategy.reloadKeys.full : strategy.reloadKeys.quick;
    this.terminals.write(s.terminalId, key);
    return { key: key as 'r' | 'R' };
  }

  /** One-shot build/test/install in a fresh terminal; errors are detected like any run output. */
  oneShot(projectId: string, kind: Exclude<RunKind, 'run'>): TerminalInfo {
    const p = this.runnable(projectId);
    const command = p.commands[kind]?.trim();
    if (!command)
      throw badRequest(`No ${kind} command configured — set one under Overview → Commands`);
    return this.spawn(p, kind, command);
  }

  /** Interactive shell in the project folder. */
  shell(projectId: string, title?: string): TerminalInfo {
    const p = this.runnable(projectId);
    const n = this.terminals.list({ projectId, kind: 'shell' }).length + 1;
    const sh = interactiveShell();
    return this.terminals.create({
      kind: 'shell',
      title: title?.trim() || `Terminal ${n}`,
      cwd: p.localPath,
      command: sh.file,
      args: sh.args,
      projectId,
      env: this.projectEnv(projectId, 'terminal'),
    });
  }

  /**
   * Run state lives in memory: processes this daemon started don't outlive it, so after a
   * restart no project can be running. Clear statuses saved by the previous process, or
   * project cards keep showing "Running" for apps that are long gone.
   */
  private resetStaleStatuses(): void {
    this.db
      .update(projects)
      .set({ runningStatus: 'stopped' })
      .where(ne(projects.runningStatus, 'stopped'))
      .run();
  }

  stopAll(): void {
    for (const t of this.settle.values()) clearTimeout(t);
    for (const run of this.runs.values())
      for (const controller of run.serviceAbort.values()) controller.abort();
  }

  /**
   * The install command to run before the servers, when it's set and the project's
   * packages are missing or older than its manifest/lockfile; otherwise null.
   */
  private installFirst(p: typeof projects.$inferSelect, launches: Launch[]): string | null {
    const command = p.commands.install?.trim();
    if (!command) return null;
    return needsInstall(
      p.localPath,
      launches.map((l) => l.cwd),
      command,
    )
      ? command
      : null;
  }

  /** Start each server in its own terminal. */
  private launch(p: typeof projects.$inferSelect, run: ProjectRun, launches: Launch[]) {
    const multi = run.services.length > 1;
    for (const { s, cwd } of launches) {
      s.startedAt = Date.now();
      // `s.exec`, when a strategy supplied it, is run directly as argv — `s.command` stays the
      // display text shown in the UI either way (see `ServiceState.exec`).
      const term = s.exec
        ? this.spawn(p, 'run', s.exec.command, {
            cwd,
            title: multi ? `${TITLES.run} · ${s.name}` : TITLES.run,
            env: s.port ? { PORT: String(s.port) } : {},
            argv: s.exec.args,
          })
        : this.spawn(p, 'run', s.command, {
            cwd,
            title: multi ? `${TITLES.run} · ${s.name}` : TITLES.run,
            env: s.port ? { PORT: String(s.port) } : {},
          });
      s.terminalId = term.id;
      const extra = run.extraServices.find((e) => e.name === s.name);
      if (extra) {
        const terminalId = term.id;
        // Resolved once; never re-invoked. Awaited by onExit() before afterBuild() runs — the
        // app is never installed/launched before this service is genuinely ready. A failure
        // here (it never becomes ready, or crashes) tears down the rest of this run: there's
        // no point letting the build keep going, or leaving it running, for a run that can no
        // longer succeed. Deliberately not `s.stopping = true` for this service itself, so its
        // own eventual exit is reported as `crashed` (with the real reason) rather than
        // `stopped`, unlike the siblings it takes down with it.
        const controller = new AbortController();
        run.serviceAbort.set(s.name, controller);
        const ready = extra.waitUntilReady(controller.signal).then(
          (r) => {
            if (s.stopping || s.terminalExited || this.runs.get(run.projectId) !== run) return r;
            if ('error' in r) {
              this.patch(run.projectId, s, { error: r.error });
              this.recordRunError(run.projectId, SERVICE_READY_MATCHER, r.error, terminalId);
              void this.terminate(terminalId);
              this.stopSiblings(run, s.name, `Stopped — “${s.name}” failed: ${r.error}`);
            } else {
              this.patch(run.projectId, s, { status: 'running' });
            }
            return r;
          },
          (err: unknown) => {
            const error = err instanceof Error ? err.message : String(err);
            if (s.stopping || s.terminalExited || this.runs.get(run.projectId) !== run)
              return { error };
            this.patch(run.projectId, s, { error });
            this.recordRunError(run.projectId, SERVICE_READY_MATCHER, error, terminalId);
            void this.terminate(terminalId);
            this.stopSiblings(run, s.name, `Stopped — “${s.name}” failed: ${error}`);
            return { error } as { error: string };
          },
        );
        run.serviceReady.set(s.name, ready);
        continue;
      }
      // A device build can take minutes: it's running once its strategy says so, not on a timer.
      if (onNativeDevice(run) && (run.deviceStrategy ?? strategyFor(s.command))) continue;
      // No URL printed? Consider it running once it has stayed up for a few seconds.
      this.settle.set(
        term.id,
        setTimeout(() => {
          if (s.status !== 'starting') return;
          this.patch(run.projectId, s, {
            status: 'running',
            url: s.url ?? (s.port ? `http://localhost:${s.port}` : null),
          });
        }, SETTLE_MS).unref(),
      );
    }
  }

  /** The install before a run finished: start the servers, or explain why they can't. */
  private onInstalled(run: ProjectRun, install: PendingInstall, code: number | null) {
    run.install = null;
    if (install.stopping) return;
    const p = this.db.select().from(projects).where(eq(projects.id, run.projectId)).get();
    if (code === 0 && p && !p.archivedAt) {
      this.launch(p, run, install.launches);
    } else {
      const error = `Installing dependencies failed${code !== null ? ` (exit ${code})` : ''} — see the “${TITLES.install}” terminal, or fix the install command in Overview → Commands.`;
      for (const { s } of install.launches)
        Object.assign(s, { status: 'crashed', exitCode: code, error });
    }
    this.update(run.projectId);
  }

  private serviceCwd(root: string, dir: string | null | undefined): string {
    if (!dir) return root;
    const abs = resolve(root, dir);
    const rel = relative(root, abs);
    if (rel.startsWith('..') || resolve(root, rel) !== abs)
      throw new Error(`Folder “${dir}” is outside the project`);
    try {
      if (!statSync(abs).isDirectory()) throw new Error();
    } catch {
      throw new Error(`Folder “${dir}” doesn’t exist in the project`);
    }
    return abs;
  }

  private spawn(
    p: typeof projects.$inferSelect,
    kind: RunKind,
    command: string,
    opts: { cwd?: string; title?: string; env?: Record<string, string>; argv?: string[] } = {},
  ): TerminalInfo {
    // `argv`, when given, is run directly — `command` is the executable itself, never shell
    // text, so nothing in it (or in any of `argv`) is ever interpreted by a shell.
    const sh = opts.argv ? { file: command, args: opts.argv } : shellCommand(command);
    return this.terminals.create({
      kind: 'run',
      title: opts.title ?? TITLES[kind],
      cwd: opts.cwd ?? p.localPath,
      command: sh.file,
      args: sh.args,
      verbatim: 'verbatim' in sh ? sh.verbatim : undefined,
      projectId: p.id,
      env: {
        ...this.projectEnv(p.id, kind === 'run' ? 'run' : 'checks'),
        FORCE_COLOR: '1',
        BROWSER: 'none',
        ...opts.env,
      },
    });
  }

  private find(terminalId: string): { run: ProjectRun; s: ServiceState } | null {
    for (const run of this.runs.values()) {
      const s = run.services.find((x) => x.terminalId === terminalId);
      if (s) return { run, s };
    }
    return null;
  }

  private onOutput(terminalId: string, data: string) {
    const hit = this.find(terminalId);
    if (!hit) return;
    const { run, s } = hit;
    const text = stripAnsi(data);
    if (!s.error) {
      const busy = PORT_BUSY_RE.exec(text);
      if (busy) {
        const port = PORT_IN_LINE_RE.exec(busy[0])?.[1] ?? s.port;
        const fix =
          run.services.length > 1 ? ` or give “${s.name}” another port` : ' or change the port';
        this.patch(run.projectId, s, {
          error: `${port ? `Port ${port}` : 'Its port'} is already in use — stop the other process${fix} in Overview → Commands.`,
        });
      }
    }
    const strategy = run.deviceStrategy ?? strategyFor(s.command);
    if (onNativeDevice(run) && strategy) {
      // The URLs a device run prints are DevTools / the VM service, not the app. A native
      // build strategy (Android) has no output ready-pattern at all — its readiness comes
      // from the build terminal exiting 0, handled in onExit(), not from anything it prints.
      if (s.status === 'starting' && strategy.readyPattern?.test(text))
        this.patch(run.projectId, s, { status: 'running' });
      return;
    }
    if (s.url) return;
    // Ports declared by the other services aren't this one's URL (e.g. an API URL in the web log).
    const others = new Set(run.services.filter((x) => x !== s && x.port).map((x) => x.port));
    for (const m of text.matchAll(URL_RE)) {
      const url = m[0].replace('0.0.0.0', 'localhost').replace(/[.,;]$/, '');
      const port = portOf(url);
      if (port && others.has(port)) continue;
      this.clearSettle(terminalId);
      this.patch(run.projectId, s, { url, status: 'running' });
      return;
    }
  }

  private onExit(terminalId: string, code: number | null) {
    for (const run of this.runs.values()) {
      if (run.install?.terminalId === terminalId) return this.onInstalled(run, run.install, code);
    }
    const hit = this.find(terminalId);
    if (!hit) return;
    const { run, s } = hit;
    this.clearSettle(terminalId);
    // Reaching here at all means this service's terminal genuinely exited — regardless of what
    // `status` we go on to report for it (a native build's `app` service keeps reporting
    // `running` below, per Observation 1). No further `terminal.exit` event will ever arrive for
    // this terminal, which is exactly what `stop()` needs to know.
    s.terminalExited = true;
    // A native build (Android) exiting 0 isn't "stopped" — it means the build succeeded and
    // the app is ready to install+launch, which afterBuild() now does as a plain async step
    // (not a terminal), the same way MobileService.launchEmulator() already works.
    if (onNativeDevice(run) && !s.stopping && code === 0 && run.deviceStrategy?.afterBuild) {
      const p = this.db.select().from(projects).where(eq(projects.id, run.projectId)).get();
      if (!p) return;
      const stale = () => s.stopping || this.runs.get(run.projectId) !== run;
      // Extra services (e.g. Metro) started alongside this build: never install/launch before
      // every one of them is confirmed ready — a failed/timed-out one skips afterBuild entirely.
      const pending = [...run.serviceReady.values()];
      Promise.all(pending)
        .then((results) => {
          if (stale()) return undefined;
          const failed = results.find((r): r is { error: string } => 'error' in r);
          if (failed) {
            this.patch(run.projectId, s, {
              status: 'crashed',
              exitCode: code,
              error: `The build succeeded, but ${failed.error}`,
            });
            return undefined;
          }
          return run.deviceStrategy!.afterBuild!(runnerCtx(p), run.device!);
        })
        .then((r) => {
          if (!r || stale()) return; // already patched above, or stopped/superseded while running
          if ('error' in r) {
            this.patch(run.projectId, s, { status: 'crashed', exitCode: code, error: r.error });
            this.recordRunError(run.projectId, MOBILE_INSTALL_MATCHER, r.error, terminalId);
          } else {
            this.patch(run.projectId, s, { status: 'running', exitCode: code });
          }
        })
        .catch((err: unknown) => {
          if (stale()) return;
          const error = err instanceof Error ? err.message : String(err);
          this.patch(run.projectId, s, { status: 'crashed', exitCode: code, error });
          this.recordRunError(run.projectId, MOBILE_INSTALL_MATCHER, error, terminalId);
        });
      return;
    }
    const wasStarting = s.status === 'starting';
    const isExtraService = run.extraServices.some((e) => e.name === s.name);
    if (!s.stopping && isExtraService) {
      run.serviceAbort.get(s.name)?.abort();
      const crashedEarly = code !== 0 || wasStarting;
      const error =
        s.error ??
        (crashedEarly
          ? `“${s.name}” exited unexpectedly before becoming ready${code !== null ? ` (exit ${code})` : ''}.`
          : null);
      this.patch(run.projectId, s, {
        status: crashedEarly ? 'crashed' : 'stopped',
        exitCode: code,
        ...(error ? { error } : {}),
      });
      // Non-zero exits are already captured by ErrorService; only record here when an extra
      // service exits cleanly (code 0) while still starting before ready.
      if (code === 0 && wasStarting && error) {
        this.recordRunError(run.projectId, SERVICE_READY_MATCHER, error, terminalId);
      }
      if (crashedEarly) {
        this.stopSiblings(run, s.name, `Stopped — ${error}`);
      }
      return;
    }
    this.patch(run.projectId, s, {
      status: s.stopping || code === 0 ? 'stopped' : 'crashed',
      exitCode: code,
    });
    // The build itself failed (not a deliberate stop): a run with an extra service (Metro)
    // shouldn't leave it running for a build that can no longer succeed.
    if (onNativeDevice(run) && !s.stopping && code !== 0 && run.extraServices.length)
      this.stopSiblings(run, s.name, 'Stopped — the build it was serving failed.');
  }

  private clearSettle(terminalId: string | null) {
    if (!terminalId) return;
    clearTimeout(this.settle.get(terminalId));
    this.settle.delete(terminalId);
  }

  private recordRunError(
    projectId: string,
    matcher: string,
    message: string,
    terminalSessionId: string | null,
  ) {
    this.errors.record(
      projectId,
      'run',
      { matcher, message, filePath: null, line: null, column: null, excerpt: message },
      { terminalSessionId },
    );
  }

  private patch(projectId: string, s: ServiceState, patch: Partial<ServiceState>) {
    Object.assign(s, patch);
    this.update(projectId);
  }

  private update(projectId: string) {
    if (!this.runs.has(projectId)) return;
    if (!this.db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get())
      return;
    const dto = this.status(projectId);
    this.db
      .update(projects)
      .set({ runningStatus: dto.status, lastActivityAt: Date.now() })
      .where(eq(projects.id, projectId))
      .run();
    this.projectsSvc.touch(projectId);
    this.bus.emit('project.run', { run: dto }, [Topics.project(projectId), Topics.global]);
  }

  private project(id: string) {
    const p = this.db.select().from(projects).where(eq(projects.id, id)).get();
    if (!p) throw notFound('Project');
    return p;
  }

  /** The project to start processes for; archived projects can't run anything. */
  private runnable(id: string) {
    const p = this.project(id);
    if (p.archivedAt) throw conflict('This project is archived — restore it to run it');
    return p;
  }
}
