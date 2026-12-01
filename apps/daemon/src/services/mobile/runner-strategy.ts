import type { MobileProjectInfo, RunDeviceDto } from '@ai-harness/shared';

/** What a strategy needs to decide whether/how it applies — never re-scans the filesystem. */
export interface RunnerContext {
  localPath: string;
  /** The project's onboarding-detected mobile projects (Milestone 1), reused instead of
   *  re-detecting frameworks/modules here. */
  mobileProjects?: MobileProjectInfo[];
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
   */
  buildCommandForDevice?(
    ctx: RunnerContext,
    device: RunDeviceDto,
  ): Promise<{ command: string; cwd: string | null } | { error: string }>;
  /**
   * Called once the build terminal for `device` exits with code 0: installs and launches the
   * built app. Resolves `{ ok: true }` once it's running on the device, or a structured
   * `{ error }` naming which step failed.
   */
  afterBuild?(ctx: RunnerContext, device: RunDeviceDto): Promise<{ ok: true } | { error: string }>;
}
