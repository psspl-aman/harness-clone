import type { MobileProjectInfo, RunDeviceDto } from '@ai-harness/shared';

/** What a strategy needs to decide whether/how it applies — never re-scans the filesystem. */
export interface RunnerContext {
  localPath: string;
  /** The project's onboarding-detected mobile projects (Milestone 1), reused instead of
   *  re-detecting frameworks/modules here. */
  mobileProjects?: MobileProjectInfo[];
}

/**
 * A second, independently-lifecycled process a device run needs besides the main build (e.g.
 * React Native's Metro bundler) — run through RunService's existing multi-service mechanism
 * (the same one ordinary non-mobile projects use for frontend+API+worker), not a new concept.
 */
export interface ExtraServiceDef {
  /** Shown in the services UI, e.g. "metro". */
  name: string;
  command: string;
  cwd: string | null;
  /** Checked against RunService's existing port-conflict preflight before anything starts. */
  port: number | null;
  /**
   * Resolves once this service is genuinely ready to serve the app — checked via evidence
   * specific to it (e.g. Metro's own `/status` self-check), never a guessed output-text pattern
   * and never a bare "something is listening on this port" check — or a structured error if it
   * never came up. RunService awaits this before calling the strategy's `afterBuild`, and aborts
   * `signal` the moment it tears this service down (a deliberate stop, or a sibling failure),
   * so nothing keeps polling in the background after the run has already ended.
   */
  waitUntilReady(signal: AbortSignal): Promise<{ ok: true } | { error: string }>;
}

/**
 * A framework's device-run semantics, as RunService needs them. Two shapes, both optional so
 * a strategy implements whichever fits it — never both:
 *
 * - Single-command retargeting (Flutter): there's one CLI invocation (`flutter run …`) that
 *   already knows how to target a device via a flag; RunService rewrites it and watches its
 *   output for a ready pattern, same as a normal dev server.
 * - Native build → install → launch (Android now; iOS/React Native later): there's no single
 *   retargetable command — a build runs in a terminal, and once it exits 0, `afterBuild` installs
 *   and launches on the device as a plain daemon-internal step (not a terminal), same pattern
 *   `MobileService.launchEmulator()` already uses.
 */
export interface RunnerStrategy {
  /** Shown in error messages, e.g. "Flutter". */
  readonly name: string;
  /** Does this project have something this strategy applies to? */
  isProject(ctx: RunnerContext): boolean;

  /** Shown in error messages, e.g. "flutter run …". */
  readonly exampleCommand?: string;
  /** Tried when a device is picked but no run command is configured yet. */
  readonly bareCommand?: string;
  /** Output that means the device run is up, once seen while `starting`. */
  readonly readyPattern?: RegExp;
  /** Hot reload / hot restart keys sent to the run's terminal, or null if unsupported. */
  readonly reloadKeys?: { quick: string; full: string } | null;
  /** Is `command` one this strategy can retarget at a device? */
  matches?(command: string): boolean;
  /** Rewrite `command` to run on `deviceId`. */
  withDevice?(command: string, deviceId: string): string;

  /**
   * The build command to run in a terminal for `device`, or a structured, actionable error
   * if the project/device combination can't be resolved unambiguously (no module, several
   * modules, no wrapper, wrong device kind, …) — never a guess.
   *
   * `command` is always a human-readable preview, shown as-is in the UI. A strategy whose
   * command embeds values it can't fully trust to be shell-safe (a filesystem path, a scheme
   * name, anything not itself drawn from a fixed, known-safe vocabulary) should also return
   * `exec` — the same invocation as real argv, run directly with no shell involved. RunService
   * uses `exec` for actual execution whenever present, falling back to shell-parsing `command`
   * only when a strategy omits it.
   */
  buildCommandForDevice?(
    ctx: RunnerContext,
    device: RunDeviceDto,
  ): Promise<
    | {
        command: string;
        cwd: string | null;
        exec?: { command: string; args: string[] };
        extraServices?: ExtraServiceDef[];
      }
    | { error: string }
  >;
  /**
   * Called once the build terminal for `device` exits with code 0: installs and launches the
   * built app. Resolves `{ ok: true }` once it's running on the device, or a structured
   * `{ error }` naming which step failed.
   */
  afterBuild?(ctx: RunnerContext, device: RunDeviceDto): Promise<{ ok: true } | { error: string }>;

  /**
   * Called when a device run this strategy built stops — deliberately (`/run/stop`), or the
   * project is archived/deleted — to undo device-side state `afterBuild` set up (e.g. React
   * Native's `adb reverse`). Never touches the app itself (it stays installed on the device).
   * Best-effort: must never throw or reject — a run is tearing down either way, so a cleanup
   * failure (the device already disconnected, say) must never interrupt that.
   */
  afterStop?(device: RunDeviceDto): Promise<void>;
}
