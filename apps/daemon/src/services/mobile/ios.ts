/**
 * Native iOS execution: simulators via `xcrun simctl`, and physical iPhones/iPads via `xcrun
 * devicectl` — two entirely separate discovery/build/install code paths that never cross
 * (isKnownSimulator/isKnownPhysicalDevice each verify against their own tool's real, current
 * device list; a device id is routed to whichever one actually claims it, never guessed).
 * Resolves the project/workspace from the project's own onboarding-detected `mobileProjects`
 * metadata, discovers schemes/configurations via real `xcodebuild -list -json` (never
 * guessed), builds with an explicit `-derivedDataPath` so the built `.app` is at a predictable
 * location, reads its bundle id via PlistBuddy, then installs and launches with `xcrun simctl`
 * (simulator) or `xcrun devicectl` (physical, with Xcode Automatic Signing).
 */
import type { IosPhysicalDeviceDto, MobileProjectInfo, SimulatorDto } from '@ai-harness/shared';
import { execFile } from 'node:child_process';
import { access, readdir, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { which } from '../../engines/binary';
import type { Result } from './android';

const execFileAsync = promisify(execFile);

async function xcodebuildPath(): Promise<string | null> {
  return which('xcodebuild');
}
async function xcrunPath(): Promise<string | null> {
  return which('xcrun');
}

const MISSING_XCODE =
  'Xcode command-line tools not found — run `xcode-select --install`, or install Xcode from ' +
  'the App Store (iOS builds need the full IDE, not just the CLT).';

interface XcodeTarget {
  /** Absolute path to the resolved .xcodeproj or .xcworkspace to build. */
  file: string;
  kind: 'project' | 'workspace';
}

/**
 * The one buildable .xcodeproj/.xcworkspace in `projectDir`, preferring a workspace (the
 * CocoaPods convention: building the bare .xcodeproj would skip Pods) — but only when exactly
 * one of either exists; never guessed among several.
 */
async function resolveXcodeTarget(projectDir: string): Promise<Result<XcodeTarget>> {
  let entries: string[];
  try {
    entries = await readdir(projectDir);
  } catch (err) {
    return { ok: false, error: `Could not read ${projectDir}: ${(err as Error).message}` };
  }
  const workspaces = entries.filter((e) => e.endsWith('.xcworkspace'));
  const projects = entries.filter((e) => e.endsWith('.xcodeproj'));
  if (workspaces.length === 1)
    return { ok: true, value: { file: join(projectDir, workspaces[0]!), kind: 'workspace' } };
  if (workspaces.length > 1)
    return {
      ok: false,
      error: `Several .xcworkspace files were found (${workspaces.join(', ')}) — AI Harness won't guess which to build.`,
    };
  if (projects.length === 1)
    return { ok: true, value: { file: join(projectDir, projects[0]!), kind: 'project' } };
  if (projects.length > 1)
    return {
      ok: false,
      error: `Several .xcodeproj files were found (${projects.join(', ')}) — AI Harness won't guess which to build.`,
    };
  return { ok: false, error: `No .xcodeproj or .xcworkspace was found in ${projectDir}.` };
}

interface XcodeListing {
  schemes: string[];
  configurations: string[];
}

async function listSchemes(xcodebuild: string, target: XcodeTarget): Promise<Result<XcodeListing>> {
  const flag = target.kind === 'workspace' ? '-workspace' : '-project';
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(xcodebuild, ['-list', '-json', flag, target.file], {
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    }));
  } catch (err) {
    return { ok: false, error: `Could not list schemes: ${(err as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, error: 'xcodebuild -list did not return valid JSON.' };
  }
  const root = (parsed as Record<string, unknown>)[target.kind] as
    { schemes?: unknown; configurations?: unknown } | undefined;
  const schemes = Array.isArray(root?.schemes) ? (root.schemes as string[]) : [];
  const configurations = Array.isArray(root?.configurations)
    ? (root.configurations as string[])
    : [];
  return { ok: true, value: { schemes, configurations } };
}

export interface XcodeBuildPlan {
  xcodebuild?: string;
  target: XcodeTarget;
  scheme: string;
  configuration: string;
  derivedDataPath: string;
}

/** Resolves target, scheme and configuration — never guessing among several of any of them. */
export async function resolveBuildPlan(
  localPath: string,
  module: MobileProjectInfo,
): Promise<Result<XcodeBuildPlan>> {
  const xcodebuild = await xcodebuildPath();
  if (!xcodebuild) return { ok: false, error: MISSING_XCODE };
  const projectDir = module.path === '.' ? localPath : join(localPath, module.path);
  let entries: string[];
  try {
    entries = await readdir(projectDir);
  } catch (err) {
    return { ok: false, error: `Could not read ${projectDir}: ${(err as Error).message}` };
  }
  // CocoaPods preflight: building a workspace/project before `pod install` fails cryptically
  // in Xcode or omits Pod schemes/frameworks; surface an actionable command upfront.
  if (entries.includes('Podfile')) {
    const hasWorkspace = entries.some((e) => e.endsWith('.xcworkspace'));
    const hasManifest = await access(join(projectDir, 'Pods', 'Manifest.lock'))
      .then(() => true)
      .catch(() => false);
    if (!hasWorkspace || !hasManifest) {
      return {
        ok: false,
        error: `CocoaPods dependencies aren't installed in ${projectDir} — run \`pod install\` there first.`,
      };
    }
  }
  const target = await resolveXcodeTarget(projectDir);
  if (!target.ok) return target;
  let listing = entries.includes('Podfile')
    ? null
    : await listSchemes(xcodebuild, target.value);
  // Real CocoaPods `xcodebuild -list -json -workspace` omits `configurations` and mixes in Pod
  // schemes; inspect the sibling app `.xcodeproj` whenever Podfile is present or workspace listing
  // lacks configurations, while still building via `-workspace`.
  if (
    target.value.kind === 'workspace' &&
    (!listing || !listing.ok || listing.value.configurations.length === 0)
  ) {
    const siblingProjects = entries.filter(
      (e) => e.endsWith('.xcodeproj') && e !== 'Pods.xcodeproj',
    );
    if (siblingProjects.length > 1) {
      return {
        ok: false,
        error: `Several .xcodeproj files were found (${siblingProjects.join(', ')}) — AI Harness won't guess which to build.`,
      };
    }
    if (siblingProjects.length === 1) {
      listing = await listSchemes(xcodebuild, {
        file: join(projectDir, siblingProjects[0]!),
        kind: 'project',
      });
    } else if (!listing) {
      listing = await listSchemes(xcodebuild, target.value);
    }
  }
  if (!listing || !listing.ok) return listing ?? { ok: false, error: 'Could not list Xcode schemes.' };
  // CocoaPods workspaces expose generated `Pods-*` library schemes alongside the app schemes;
  // filter those out without ever guessing among multiple remaining application schemes.
  const schemes =
    target.value.kind === 'workspace'
      ? listing.value.schemes.filter((s) => !s.startsWith('Pods-'))
      : listing.value.schemes;
  const { configurations } = listing.value;
  if (schemes.length === 0)
    return {
      ok: false,
      error: 'No schemes were found — share one in Xcode (Product > Scheme > Manage Schemes).',
    };
  if (schemes.length > 1)
    return {
      ok: false,
      error: `Several schemes were found (${schemes.join(', ')}) — AI Harness won't guess which to build. Set the run command manually to target one.`,
    };
  if (!configurations.includes('Debug'))
    return {
      ok: false,
      error: `No 'Debug' configuration was found (available: ${configurations.join(', ') || 'none'}) — AI Harness won't guess which to use.`,
    };
  return {
    ok: true,
    value: {
      xcodebuild,
      target: target.value,
      scheme: schemes[0]!,
      configuration: 'Debug',
      derivedDataPath: join(projectDir, 'build', 'DerivedData'),
    },
  };
}

/** A resolved build invocation: `command` is a human-readable preview (shown in the UI exactly
 *  as before); `exec` is the real argv it's actually run with — never shell text, so a workspace/
 *  project path or scheme name containing shell metacharacters can't be interpreted by a shell,
 *  because none is ever invoked for this command. */
export interface XcodeBuildInvocation {
  command: string;
  exec: { command: string; args: string[] };
}

/** The `xcodebuild ... build` command for `plan`, targeting the iOS Simulator destination. */
export function buildCommandFor(plan: XcodeBuildPlan, simulatorUdid: string): XcodeBuildInvocation {
  const flag = plan.target.kind === 'workspace' ? '-workspace' : '-project';
  const bin = plan.xcodebuild ?? 'xcodebuild';
  const destination = `platform=iOS Simulator,id=${simulatorUdid}`;
  const args = [
    flag,
    plan.target.file,
    '-scheme',
    plan.scheme,
    '-configuration',
    plan.configuration,
    '-destination',
    destination,
    '-derivedDataPath',
    plan.derivedDataPath,
    'build',
  ];
  const displayBin = /[\s"']/.test(bin) ? `"${bin}"` : bin;
  const command = [
    displayBin,
    flag,
    `"${plan.target.file}"`,
    '-scheme',
    `"${plan.scheme}"`,
    '-configuration',
    plan.configuration,
    '-destination',
    `"${destination}"`,
    '-derivedDataPath',
    `"${plan.derivedDataPath}"`,
    'build',
  ].join(' ');
  return { command, exec: { command: bin, args } };
}

/** Every known iOS Simulator (not watchOS/tvOS), parsed from real `simctl` JSON — never guessed. */
export async function listSimulators(): Promise<Result<SimulatorDto[]>> {
  const xcrun = await xcrunPath();
  if (!xcrun) return { ok: false, error: MISSING_XCODE };
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(xcrun, ['simctl', 'list', 'devices', 'available', '-j'], {
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    }));
  } catch (err) {
    return { ok: false, error: `Could not list simulators: ${(err as Error).message}` };
  }
  let parsed: { devices?: Record<string, unknown[]> };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, error: 'simctl list devices did not return valid JSON.' };
  }
  const out: SimulatorDto[] = [];
  for (const [runtimeId, devices] of Object.entries(parsed.devices ?? {})) {
    if (!/\biOS\b/i.test(runtimeId) && !/SimRuntime\.iOS/i.test(runtimeId)) continue;
    const runtime = runtimeId
      .replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, '')
      .replace(/-/g, '.');
    for (const d of devices as Record<string, unknown>[]) {
      if (typeof d.udid !== 'string' || typeof d.name !== 'string') continue;
      out.push({ udid: d.udid, name: d.name, state: String(d.state ?? 'Unknown'), runtime });
    }
  }
  return { ok: true, value: out };
}

/** Is `udid` a real, known simulator — never a physical device, which has no code path here. */
export async function isKnownSimulator(udid: string): Promise<boolean> {
  const sims = await listSimulators();
  return sims.ok && sims.value.some((s) => s.udid === udid);
}

type IosSdkSuffix = 'iphonesimulator' | 'iphoneos';

async function findBuiltApp(
  derivedDataPath: string,
  configuration: string,
  sdk: IosSdkSuffix,
): Promise<Result<string>> {
  const base = join(derivedDataPath, 'Build', 'Products', `${configuration}-${sdk}`);
  let entries: string[];
  try {
    entries = await readdir(base);
  } catch {
    return {
      ok: false,
      error: `The build succeeded, but no products folder was found at ${base}.`,
    };
  }
  const apps = entries.filter((e) => e.endsWith('.app'));
  if (apps.length === 1) {
    const appPath = join(base, apps[0]!);
    try {
      if (!(await stat(appPath)).isDirectory()) {
        return {
          ok: false,
          error: `Built product at ${appPath} is not a .app bundle directory.`,
        };
      }
      const resolvedDerived = await realpath(resolve(derivedDataPath));
      const resolvedApp = await realpath(resolve(appPath));
      const rel = relative(resolvedDerived, resolvedApp);
      if (
        !rel ||
        rel.startsWith('..') ||
        isAbsolute(rel) ||
        resolve(resolvedDerived, rel) !== resolvedApp
      ) {
        return {
          ok: false,
          error: `Built .app bundle resolved outside DerivedData (${resolvedApp}).`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: `Could not verify built .app bundle at ${appPath}: ${(err as Error).message}`,
      };
    }
    return { ok: true, value: appPath };
  }
  if (apps.length > 1)
    return {
      ok: false,
      error: `Several .app bundles were found under ${base} (${apps.join(', ')}) — AI Harness won't guess which to install.`,
    };
  return { ok: false, error: `The build succeeded, but no .app was found under ${base}.` };
}

async function readBundleId(appPath: string): Promise<Result<string>> {
  try {
    const { stdout } = await execFileAsync(
      '/usr/libexec/PlistBuddy',
      ['-c', 'Print :CFBundleIdentifier', join(appPath, 'Info.plist')],
      { timeout: 10_000 },
    );
    const id = stdout.trim();
    if (!id || !/^[A-Za-z0-9.-]+$/.test(id)) {
      throw new Error(`invalid bundle identifier "${id}"`);
    }
    return { ok: true, value: id };
  } catch (err) {
    return {
      ok: false,
      error: `Could not read the app's bundle identifier from ${appPath}/Info.plist: ${(err as Error).message}`,
    };
  }
}

/**
 * Builds, then (after a successful build) locates the .app and reads its bundle id. `sdk`
 * picks the right Products subfolder (simulator builds and device builds land in different
 * ones); `expectedBundleId`, when given, is cross-checked against what actually got built —
 * a physical-device install is never attempted against a mismatched bundle id.
 */
export async function locateBuiltApp(
  plan: XcodeBuildPlan,
  sdk: IosSdkSuffix = 'iphonesimulator',
  expectedBundleId?: string,
): Promise<Result<{ appPath: string; bundleId: string }>> {
  const app = await findBuiltApp(plan.derivedDataPath, plan.configuration, sdk);
  if (!app.ok) return app;
  const bundleId = await readBundleId(app.value);
  if (!bundleId.ok) return bundleId;
  if (expectedBundleId && bundleId.value !== expectedBundleId)
    return {
      ok: false,
      error:
        `The built app's bundle id (${bundleId.value}) doesn't match the configured ` +
        `PRODUCT_BUNDLE_IDENTIFIER (${expectedBundleId}) — AI Harness won't install a mismatched app.`,
    };
  return { ok: true, value: { appPath: app.value, bundleId: bundleId.value } };
}

async function simctl(args: string[], timeoutMs = 60_000): Promise<Result<string>> {
  const xcrun = await xcrunPath();
  if (!xcrun) return { ok: false, error: MISSING_XCODE };
  try {
    const { stdout } = await execFileAsync(xcrun, ['simctl', ...args], { timeout: timeoutMs });
    return { ok: true, value: stdout };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** Boots `udid` if it isn't already — simctl install/launch need a booted simulator. */
async function ensureBooted(udid: string): Promise<{ ok: true } | { error: string }> {
  const r = await bootSimulator(udid);
  return r.ok ? { ok: true } : { error: r.error };
}

/**
 * Explicitly boot an available iOS Simulator by UDID (`xcrun simctl boot <udid>`).
 * Refuses unknown UDIDs and physical devices cleanly, and treats Booted or Booting simulators
 * (including concurrent boot races) as already booted.
 */
export async function bootSimulator(
  udid: string,
): Promise<Result<{ booted: true; alreadyBooted: boolean }>> {
  const sims = await listSimulators();
  if (!sims.ok) return sims;
  const sim = sims.value.find((s) => s.udid === udid);
  if (!sim) {
    return {
      ok: false,
      error: `${udid} is not a known simulator — physical iOS devices cannot be booted here.`,
    };
  }
  if (sim.state === 'Booted' || sim.state === 'Booting') {
    return { ok: true, value: { booted: true, alreadyBooted: true } };
  }
  const boot = await simctl(['boot', udid], 60_000);
  if (!boot.ok) {
    if (/current state:\s*(Booted|Booting)/i.test(boot.error)) {
      return { ok: true, value: { booted: true, alreadyBooted: true } };
    }
    return { ok: false, error: `Could not boot simulator: ${boot.error}` };
  }
  return { ok: true, value: { booted: true, alreadyBooted: false } };
}

/** Installs `appPath` and launches `bundleId` on `udid` — simctl only, no shell involved. */
export async function installAndLaunch(
  appPath: string,
  bundleId: string,
  udid: string,
): Promise<{ ok: true } | { error: string }> {
  const booted = await ensureBooted(udid);
  if ('error' in booted) return booted;
  const install = await simctl(['install', udid, appPath], 180_000);
  if (!install.ok) return { error: `Install failed: ${install.error}` };
  const launch = await simctl(['launch', udid, bundleId], 30_000);
  if (!launch.ok) return { error: `Launch failed: ${launch.error}` };
  return { ok: true };
}

/** A screenshot of `udid`'s current screen as a PNG, via `simctl io screenshot`. */
export async function screenshot(udid: string): Promise<Result<Buffer>> {
  const xcrun = await xcrunPath();
  if (!xcrun) return { ok: false, error: MISSING_XCODE };
  const tmp = join(
    tmpdir(),
    `af-ios-screen-${udid}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`,
  );
  try {
    await execFileAsync(xcrun, ['simctl', 'io', udid, 'screenshot', tmp], { timeout: 15_000 });
    const png = await readFile(tmp);
    return { ok: true, value: png };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------
// Physical iOS devices (devicectl) — entirely separate from everything above: own discovery,
// own identifier namespace, own build destination, own install/launch tool. Screen mirroring
// and input forwarding are NOT implemented for physical devices (that's a separate, unresolved
// investigation — see docs/ARCHITECTURE.md); building, installing and launching are.
// ---------------------------------------------------------------------------------------------

/**
 * `xcrun devicectl <args> -j <tmpfile>`, parsed as JSON. devicectl's own `--help` states this is
 * the only supported interface for scripts ("JSON output to a user-provided file on disk is the
 * ONLY supported interface for scripts/programs to consume command output") — never parsed from
 * its human-readable stdout.
 */
async function devicectlJson(args: string[], timeoutMs = 30_000): Promise<Result<unknown>> {
  const xcrun = await xcrunPath();
  if (!xcrun) return { ok: false, error: MISSING_XCODE };
  const tmp = join(
    tmpdir(),
    `af-devicectl-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  try {
    await execFileAsync(xcrun, ['devicectl', ...args, '-j', tmp], {
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    const raw = await readFile(tmp, 'utf8');
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function devicectlExec(args: string[], timeoutMs = 60_000): Promise<Result<string>> {
  const xcrun = await xcrunPath();
  if (!xcrun) return { ok: false, error: MISSING_XCODE };
  try {
    const { stdout } = await execFileAsync(xcrun, ['devicectl', ...args], { timeout: timeoutMs });
    return { ok: true, value: stdout };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

interface DevicectlDeviceRaw {
  identifier?: string;
  hardwareProperties?: { platform?: string; udid?: string; marketingName?: string };
  deviceProperties?: { osVersionNumber?: string; developerModeStatus?: string; name?: string };
  connectionProperties?: { pairingState?: string; tunnelState?: string };
}

/**
 * Every physical iOS device `devicectl` knows about (paired with this Mac at some point, not
 * necessarily connected right now — see `connected`), parsed from real `devicectl list devices
 * -j` JSON — never guessed. `hardwareProperties.platform` filters to iPhone/iPad only (the same
 * JSON also lists a paired Apple Watch, say); a simulator never appears here at all, since
 * `devicectl list devices` only ever reports physical hardware.
 */
export async function listPhysicalDevices(): Promise<Result<IosPhysicalDeviceDto[]>> {
  const r = await devicectlJson(['list', 'devices']);
  if (!r.ok) return r;
  const raw = (r.value as { result?: { devices?: DevicectlDeviceRaw[] } })?.result?.devices ?? [];
  const out: IosPhysicalDeviceDto[] = [];
  for (const d of raw) {
    const hw = d.hardwareProperties;
    if (!d.identifier || !hw || hw.platform !== 'iOS' || !hw.udid) continue;
    out.push({
      identifier: d.identifier,
      udid: hw.udid,
      name: d.deviceProperties?.name ?? hw.marketingName ?? d.identifier,
      osVersion: d.deviceProperties?.osVersionNumber ?? null,
      connected: d.connectionProperties?.tunnelState === 'connected',
      paired: d.connectionProperties?.pairingState === 'paired',
      developerModeEnabled: d.deviceProperties?.developerModeStatus === 'enabled',
    });
  }
  return { ok: true, value: out };
}

/** Is `identifier` a real, known physical iOS device — never a simulator, which has its own
 *  entirely separate list/identifier namespace (see isKnownSimulator above). */
export async function isKnownPhysicalDevice(identifier: string): Promise<boolean> {
  const devices = await listPhysicalDevices();
  return devices.ok && devices.value.some((d) => d.identifier === identifier);
}

/**
 * Pre-flight checks before building/installing/launching on a physical device — never guessed,
 * always the device's real, current state: known, paired and connected (from `devicectl list
 * devices` itself), Developer Mode enabled, then its lock state (a locked device can't be
 * installed to). Returns the first actionable reason it can't proceed, or null when clear.
 */
export async function physicalDevicePreflight(identifier: string): Promise<string | null> {
  const devices = await listPhysicalDevices();
  if (!devices.ok) return `Could not check the device's status: ${devices.error}`;
  const device = devices.value.find((d) => d.identifier === identifier);
  if (!device) return 'This device is not a known, paired physical iOS device.';
  if (!device.paired)
    return `${device.name} isn’t paired with this Mac — trust this computer on the device, or re-pair it in Xcode (Window → Devices and Simulators).`;
  if (!device.connected)
    return `${device.name} isn’t currently connected — check the cable or network connection and that the device is unlocked.`;
  if (!device.developerModeEnabled)
    return `${device.name} doesn’t have Developer Mode enabled — enable it under Settings → Privacy & Security → Developer Mode, then restart the device.`;
  const lock = await devicectlJson(['device', 'info', 'lockState', '--device', identifier]);
  if (lock.ok) {
    const state = (
      lock.value as { result?: { passcodeRequired?: boolean; unlockedSinceBoot?: boolean } }
    ).result;
    if (state?.passcodeRequired && state.unlockedSinceBoot === false)
      return `${device.name} is locked — unlock it and try again.`;
  }
  return null;
}

export interface PhysicalSigningConfig {
  developmentTeam: string;
  bundleIdentifier: string;
}

/**
 * The automatic-signing configuration physical-device builds need, read from the daemon's own
 * environment — never guessed, never hardcoded. A Team ID and bundle identifier are specific to
 * one developer's Apple account and app; AI Harness has no safe way to discover or invent either,
 * so it requires them explicitly instead of reading real keychain/account state (which would
 * mean touching signing credentials — explicitly out of scope).
 */
export function physicalSigningConfig(
  env: NodeJS.ProcessEnv = process.env,
): Result<PhysicalSigningConfig> {
  const developmentTeam = env.AI_HARNESS_IOS_DEVELOPMENT_TEAM?.trim();
  const bundleIdentifier = env.AI_HARNESS_IOS_BUNDLE_ID?.trim();
  if (!developmentTeam || !bundleIdentifier)
    return {
      ok: false,
      error:
        'Physical iOS device builds need automatic-signing configuration: set ' +
        'AI_HARNESS_IOS_DEVELOPMENT_TEAM (your Apple Developer Team ID) and ' +
        'AI_HARNESS_IOS_BUNDLE_ID (the app’s bundle identifier) in the daemon’s environment — ' +
        'AI Harness won’t guess either.',
    };
  return { ok: true, value: { developmentTeam, bundleIdentifier } };
}

interface ConfiguredSigning {
  bundleIdentifier: string | null;
  developmentTeam: string | null;
}

/**
 * Reads a project's own currently-configured `PRODUCT_BUNDLE_IDENTIFIER` and `DEVELOPMENT_TEAM`
 * via a single real, read-only `xcodebuild -showBuildSettings` call — never guessed, never
 * assumed from the daemon's own signing-config env vars alone. Either comes back null when the
 * project has none resolvable (e.g. a fresh scratch project, one that indirects it through an
 * .xcconfig/user-defined variable `-showBuildSettings` doesn't resolve to a literal value, or
 * one that genuinely has an empty `DEVELOPMENT_TEAM =` line, which `-showBuildSettings` itself
 * prints that way rather than omitting it).
 */
async function readConfiguredSigning(plan: XcodeBuildPlan): Promise<Result<ConfiguredSigning>> {
  const xcodebuild = await xcodebuildPath();
  if (!xcodebuild) return { ok: false, error: MISSING_XCODE };
  const flag = plan.target.kind === 'workspace' ? '-workspace' : '-project';
  try {
    const { stdout } = await execFileAsync(
      xcodebuild,
      [
        flag,
        plan.target.file,
        '-scheme',
        plan.scheme,
        '-configuration',
        plan.configuration,
        '-showBuildSettings',
      ],
      { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
    );
    const bundle = /^\s*PRODUCT_BUNDLE_IDENTIFIER\s*=\s*(\S+)\s*$/m.exec(stdout);
    const team = /^\s*DEVELOPMENT_TEAM\s*=\s*(\S+)\s*$/m.exec(stdout);
    return {
      ok: true,
      value: {
        bundleIdentifier: bundle ? bundle[1]! : null,
        developmentTeam: team ? team[1]! : null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: `Could not read the project's own build settings: ${(err as Error).message}`,
    };
  }
}

/**
 * Which Team ID and bundle identifier a physical-device build actually uses: the project's own
 * already-configured ones whenever it has them — `AI_HARNESS_IOS_DEVELOPMENT_TEAM`/
 * `AI_HARNESS_IOS_BUNDLE_ID` are single, host-wide daemon settings, and neither must be able to
 * silently reassign an *arbitrary other* project's own signing team or app identity just because
 * they happen to be set for a different app (e.g. the one they were configured for, such as AI
 * Harness's own validation project — many real Xcode projects already carry their own, genuinely
 * different `DEVELOPMENT_TEAM`, not just a different bundle id). Each env var only ever supplies
 * a value when the project doesn't already have one of its own, or already matches it; a real,
 * different, existing value for *either* one is a hard refusal, never an override.
 */
export async function resolveSigningIdentifiers(
  plan: XcodeBuildPlan,
  signing: PhysicalSigningConfig,
): Promise<Result<PhysicalSigningConfig>> {
  const configured = await readConfiguredSigning(plan);
  if (!configured.ok) return configured;
  if (
    configured.value.bundleIdentifier &&
    configured.value.bundleIdentifier !== signing.bundleIdentifier
  )
    return {
      ok: false,
      error:
        `This project is already configured with bundle identifier "${configured.value.bundleIdentifier}", ` +
        `which differs from AI_HARNESS_IOS_BUNDLE_ID ("${signing.bundleIdentifier}") — AI Harness won't ` +
        `override an existing project's app identity. Unset AI_HARNESS_IOS_BUNDLE_ID to build this ` +
        `project with its own "${configured.value.bundleIdentifier}" unchanged, or set ` +
        `AI_HARNESS_IOS_BUNDLE_ID to "${configured.value.bundleIdentifier}" if that's intentional.`,
    };
  if (
    configured.value.developmentTeam &&
    configured.value.developmentTeam !== signing.developmentTeam
  )
    return {
      ok: false,
      error:
        `This project is already configured with Apple Developer Team "${configured.value.developmentTeam}", ` +
        `which differs from AI_HARNESS_IOS_DEVELOPMENT_TEAM ("${signing.developmentTeam}") — AI Harness ` +
        `won't override an existing project's signing team. Unset AI_HARNESS_IOS_DEVELOPMENT_TEAM to build ` +
        `this project with its own "${configured.value.developmentTeam}" unchanged, or set ` +
        `AI_HARNESS_IOS_DEVELOPMENT_TEAM to "${configured.value.developmentTeam}" if that's intentional.`,
    };
  return {
    ok: true,
    value: {
      bundleIdentifier: configured.value.bundleIdentifier ?? signing.bundleIdentifier,
      developmentTeam: configured.value.developmentTeam ?? signing.developmentTeam,
    },
  };
}

/**
 * The `xcodebuild ... build` command for `plan`, targeting a specific connected physical device
 * with Xcode Automatic Signing. `-allowProvisioningUpdates` is the CLI equivalent of Xcode's own
 * automatic-signing refresh (letting xcodebuild create/update a provisioning profile itself via
 * the signed-in Apple ID) — without it, an automatic-signing build run outside Xcode's GUI
 * typically fails even with a valid team, since nothing ever requests the profile. `signing`
 * here is expected to already be `resolveSigningIdentifiers`'s resolved value, not necessarily
 * the raw env vars (see that function for why those can differ).
 */
export function buildCommandForPhysicalDevice(
  plan: XcodeBuildPlan,
  deviceUdid: string,
  signing: PhysicalSigningConfig,
): XcodeBuildInvocation {
  const flag = plan.target.kind === 'workspace' ? '-workspace' : '-project';
  const bin = plan.xcodebuild ?? 'xcodebuild';
  const destination = `platform=iOS,id=${deviceUdid}`;
  const args = [
    flag,
    plan.target.file,
    '-scheme',
    plan.scheme,
    '-configuration',
    plan.configuration,
    '-destination',
    destination,
    '-derivedDataPath',
    plan.derivedDataPath,
    '-allowProvisioningUpdates',
    'CODE_SIGN_STYLE=Automatic',
    `DEVELOPMENT_TEAM=${signing.developmentTeam}`,
    `PRODUCT_BUNDLE_IDENTIFIER=${signing.bundleIdentifier}`,
    'build',
  ];
  const displayBin = /[\s"']/.test(bin) ? `"${bin}"` : bin;
  const command = [
    displayBin,
    flag,
    `"${plan.target.file}"`,
    '-scheme',
    `"${plan.scheme}"`,
    '-configuration',
    plan.configuration,
    '-destination',
    `"${destination}"`,
    '-derivedDataPath',
    `"${plan.derivedDataPath}"`,
    '-allowProvisioningUpdates',
    'CODE_SIGN_STYLE=Automatic',
    `DEVELOPMENT_TEAM=${signing.developmentTeam}`,
    `PRODUCT_BUNDLE_IDENTIFIER=${signing.bundleIdentifier}`,
    'build',
  ].join(' ');
  return { command, exec: { command: bin, args } };
}

/**
 * Installs `appPath` and launches `bundleId` on the physical device `identifier` (devicectl's
 * own id — not the hardware UDID, see IosPhysicalDeviceDto) via `xcrun devicectl`. Re-runs the
 * same pairing/connection/lock/Developer-Mode preflight used before the build, so a device that
 * went away (unplugged, locked, re-paired) between build and install fails with an actionable
 * reason instead of a raw devicectl error.
 */
export async function installAndLaunchPhysical(
  appPath: string,
  bundleId: string,
  identifier: string,
): Promise<{ ok: true } | { error: string }> {
  const problem = await physicalDevicePreflight(identifier);
  if (problem) return { error: problem };
  const install = await devicectlExec(
    ['device', 'install', 'app', '--device', identifier, appPath],
    180_000,
  );
  if (!install.ok) return { error: `Install failed: ${install.error}` };
  const launch = await devicectlExec(
    ['device', 'process', 'launch', '--device', identifier, bundleId],
    30_000,
  );
  if (!launch.ok) return { error: `Launch failed: ${launch.error}` };
  return { ok: true };
}
