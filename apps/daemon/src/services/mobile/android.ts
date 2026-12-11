/**
 * Native Android execution: resolve which app module to build (from the project's own
 * onboarding-detected `mobileProjects` metadata — never re-scanned here), find its Gradle
 * wrapper, build it, locate the APK it produced, read its applicationId/launchable activity
 * from the built APK (via aapt/aapt2 — never guessed), then install and launch it.
 */
import type { MobileProjectInfo } from '@ai-harness/shared';
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { which } from '../../engines/binary';
import { detectGradlewCommand } from '../onboarding/command-advisor';
import { platformToolsDirs } from './mobile-service';

const execFileAsync = promisify(execFile);

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** Android app modules (not libraries) detected anywhere in this project. */
export function androidAppModules(
  mobileProjects: MobileProjectInfo[] | null | undefined,
): MobileProjectInfo[] {
  return (mobileProjects ?? []).filter((m) => m.framework === 'Android' && m.projectType === 'app');
}

/** The one Android app module to build, or a structured, actionable error — never a guess. */
export function resolveAndroidModule(
  mobileProjects: MobileProjectInfo[] | null | undefined,
): Result<MobileProjectInfo> {
  const apps = androidAppModules(mobileProjects);
  if (apps.length === 0)
    return { ok: false, error: 'No Android app module was detected in this project.' };
  if (apps.length > 1)
    return {
      ok: false,
      error:
        `Several Android app modules were detected (${apps.map((m) => m.path).join(', ')}) — ` +
        `AI Harness won't guess which to build. Run one directly from its own folder, or remove ` +
        `the others from this workspace.`,
    };
  return { ok: true, value: apps[0]! };
}

export interface GradleWrapper {
  /** Directory to run the wrapper from. */
  cwd: string;
  /** `./gradlew` or `gradlew.bat`, host-appropriate. */
  command: string;
  /** Gradle project-path prefix for the module's tasks, e.g. `:app:` or `''` at the root. */
  taskPrefix: string;
}

/**
 * The Gradle wrapper for `module`: its own, if `module.path` is itself a separate Gradle root
 * (a nested project elsewhere in the repo, Milestone 1's `mobileProjects` convention) — else
 * the overall project's root wrapper, with the module addressed via a qualified task path
 * (`app` → `:app:assembleDebug`, `features/app` → `:features:app:assembleDebug`). Never a bare
 * `gradle` fallback: a project with no checked-in wrapper is reported, not assumed.
 */
export async function resolveGradleWrapper(
  localPath: string,
  module: MobileProjectInfo,
): Promise<Result<GradleWrapper>> {
  const moduleDir = module.path === '.' ? localPath : join(localPath, module.path);
  if (module.path !== '.') {
    const own = await detectGradlewCommand(moduleDir);
    if (own) return { ok: true, value: { cwd: moduleDir, command: own, taskPrefix: '' } };
  }
  const root = await detectGradlewCommand(localPath);
  if (root) {
    const taskPrefix = module.path === '.' ? '' : `:${module.path.split('/').join(':')}:`;
    return { ok: true, value: { cwd: localPath, command: root, taskPrefix } };
  }
  return {
    ok: false,
    error:
      `No Gradle wrapper (gradlew${process.platform === 'win32' ? '.bat' : ''}) was found for ` +
      `${module.path === '.' ? 'this project' : module.path} — check it in, or build it ` +
      `yourself and set the run command manually. AI Harness won't invent a bare 'gradle' command.`,
  };
}

/** The debug build command for `module`, via its resolved wrapper. */
export async function buildCommand(
  localPath: string,
  module: MobileProjectInfo,
): Promise<Result<{ cwd: string; command: string }>> {
  const w = await resolveGradleWrapper(localPath, module);
  if (!w.ok) return w;
  return {
    ok: true,
    value: { cwd: w.value.cwd, command: `${w.value.command} ${w.value.taskPrefix}assembleDebug` },
  };
}

/** Every `.apk` under `dir` (recursively), newest first. */
async function findApks(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir, { recursive: true });
  } catch {
    return [];
  }
  const apks = entries.filter((e) => e.endsWith('.apk')).map((e) => join(dir, e));
  const withTimes = await Promise.all(
    apks.map(async (p) => ({ p, mtime: (await stat(p).catch(() => null))?.mtimeMs ?? 0 })),
  );
  return withTimes.sort((a, b) => b.mtime - a.mtime).map((x) => x.p);
}

/** The debug APK `buildCommand` just produced for `module`, or an actionable error. */
export async function findDebugApk(
  localPath: string,
  module: MobileProjectInfo,
): Promise<Result<string>> {
  // `module.path` (root '.' or a nested project folder) means "this is one Android project,"
  // not that build.gradle necessarily sits there directly — the analyzer resolves both a
  // conventional `app/` subfolder (Android Studio's default layout: `<path>/app/build.gradle`)
  // and a build.gradle directly at `<path>` to the SAME `path` (see analyzer.ts's
  // `nestedGradleFiles` regex, which strips a trailing `/app/build.gradle` the same way for a
  // nested project as it does at the repo root) — so both are checked here too, for either case.
  const base = module.path === '.' ? localPath : join(localPath, module.path);
  const candidates = [
    join(base, 'app', 'build', 'outputs', 'apk'),
    join(base, 'build', 'outputs', 'apk'),
  ];
  for (const outDir of candidates) {
    // Only ever a debug build — `buildCommand` always invokes assembleDebug, never a flavor
    // or release variant it would have to guess, so a release apk sitting here from an
    // earlier build is never picked up.
    // A project or module directory named "debug" does not make a release APK a debug build.
    const apks = (await findApks(outDir)).filter((p) => /debug/i.test(relative(outDir, p)));
    if (apks.length === 1) return { ok: true, value: apks[0]! };
    if (apks.length > 1)
      return {
        ok: false,
        error:
          `Several debug builds were found (${apks.map((p) => relative(outDir, p)).join(', ')}) — ` +
          `likely several product flavors. AI Harness won't guess which to install; narrow the ` +
          `build to a single flavor (e.g. a flavor-specific Gradle task).`,
      };
  }
  return {
    ok: false,
    error: `The build succeeded, but no debug .apk was found under ${candidates.join(' or ')} — check the build output.`,
  };
}

/** Where a build-tools `aapt2`/`aapt` usually lives, besides the PATH. */
async function buildToolsDirs(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const home = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (!home) return [];
  try {
    const versions = (await readdir(join(home, 'build-tools'))).sort().reverse();
    return versions.map((v) => join(home, 'build-tools', v));
  } catch {
    return [];
  }
}

async function findAapt(): Promise<string | null> {
  const dirs = await buildToolsDirs();
  return (await which('aapt2', dirs)) ?? (await which('aapt', dirs));
}

export interface ApkManifest {
  applicationId: string;
  /** Fully-qualified launchable activity, as aapt reports it. */
  activity: string;
}

/** applicationId + launchable activity from a built APK — read with aapt, never guessed. */
export async function readApkManifest(apkPath: string): Promise<Result<ApkManifest>> {
  const aapt = await findAapt();
  if (!aapt)
    return {
      ok: false,
      error:
        'Android build-tools (aapt/aapt2) not found — install the Android SDK build-tools to ' +
        'resolve the app to launch.',
    };
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(aapt, ['dump', 'badging', apkPath], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000,
    }));
  } catch (err) {
    return { ok: false, error: `Could not read the built APK: ${(err as Error).message}` };
  }
  const applicationId = /package: name='([^']+)'/.exec(stdout)?.[1];
  const activities = [...stdout.matchAll(/launchable-activity: name='([^']+)'/g)].map((m) => m[1]!);
  if (!applicationId || activities.length === 0)
    return {
      ok: false,
      error:
        'Could not find a launchable activity in the built APK — it may have no launcher ' +
        'activity (a library-shaped app), or use a manifest aapt could not parse.',
    };
  if (activities.length > 1)
    return {
      ok: false,
      error:
        `This APK has several launchable activities (${activities.join(', ')}) — AI Harness ` +
        `won't guess which one to start. Set the run command manually to launch a specific one.`,
    };
  return { ok: true, value: { applicationId, activity: activities[0]! } };
}

async function adbPath(): Promise<string | null> {
  return which('adb', platformToolsDirs());
}

/** Installs `apkPath` and launches `manifest`'s activity on `deviceId` — adb only, no shell. */
export async function installAndLaunch(
  apkPath: string,
  manifest: ApkManifest,
  deviceId: string,
): Promise<{ ok: true } | { error: string }> {
  const adb = await adbPath();
  if (!adb)
    return {
      error: 'Android platform-tools (adb) not found — install the Android SDK platform-tools.',
    };
  try {
    await execFileAsync(adb, ['-s', deviceId, 'install', '-r', apkPath], { timeout: 180_000 });
  } catch (err) {
    return { error: `Install failed: ${(err as Error).message}` };
  }
  try {
    await execFileAsync(
      adb,
      [
        '-s',
        deviceId,
        'shell',
        'am',
        'start',
        '-n',
        `${manifest.applicationId}/${manifest.activity}`,
      ],
      { timeout: 30_000 },
    );
  } catch (err) {
    return { error: `Launch failed: ${(err as Error).message}` };
  }
  return { ok: true };
}

/**
 * `adb reverse tcp:<hostPort> tcp:<devicePort>` on `deviceId` — adb only, no shell. Bridges a
 * physical device (or emulator) to a locally-running dev server over USB; used by React
 * Native/Expo to reach Metro. Plain native Android never calls this.
 */
export async function adbReverse(
  deviceId: string,
  hostPort: number,
  devicePort: number,
): Promise<{ ok: true } | { error: string }> {
  const adb = await adbPath();
  if (!adb)
    return {
      error: 'Android platform-tools (adb) not found — install the Android SDK platform-tools.',
    };
  try {
    await execFileAsync(adb, ['-s', deviceId, 'reverse', `tcp:${hostPort}`, `tcp:${devicePort}`], {
      timeout: 15_000,
    });
  } catch (err) {
    return {
      error: `adb reverse tcp:${hostPort} tcp:${devicePort} failed: ${(err as Error).message}`,
    };
  }
  return { ok: true };
}

/**
 * Undoes `adbReverse` for `hostPort` on `deviceId`: `adb reverse --remove tcp:<hostPort>` —
 * never `--remove-all`, which would also drop any other tool's/session's mappings on the same
 * device. Best-effort cleanup, called while a run is tearing down: the device may already be
 * disconnected, or the mapping already gone, so this never throws — a cleanup failure must
 * never interrupt stopping.
 */
export async function adbReverseRemove(deviceId: string, hostPort: number): Promise<void> {
  const adb = await adbPath();
  if (!adb) return;
  try {
    await execFileAsync(adb, ['-s', deviceId, 'reverse', '--remove', `tcp:${hostPort}`], {
      timeout: 15_000,
    });
  } catch {
    // Best-effort: the device may already be disconnected, or the mapping already gone.
  }
}
