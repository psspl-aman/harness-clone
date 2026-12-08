import type { MobileProjectInfo, RunDeviceDto } from '@ai-harness/shared';
import {
  buildCommandFor,
  buildCommandForPhysicalDevice,
  installAndLaunch,
  installAndLaunchPhysical,
  isKnownSimulator,
  listPhysicalDevices,
  locateBuiltApp,
  physicalDevicePreflight,
  physicalSigningConfig,
  resolveBuildPlan,
  resolveSigningIdentifiers,
} from './ios';
import type { Result } from './android';
import type { RunnerContext, RunnerStrategy } from './runner-strategy';

function iosAppModules(
  mobileProjects: MobileProjectInfo[] | null | undefined,
): MobileProjectInfo[] {
  return (mobileProjects ?? []).filter(
    (m) => m.framework === 'iOS (Xcode)' && m.projectType === 'app',
  );
}

function resolveIosModule(
  mobileProjects: MobileProjectInfo[] | null | undefined,
): Result<MobileProjectInfo> {
  const apps = iosAppModules(mobileProjects);
  if (apps.length === 0)
    return { ok: false, error: 'No iOS app project was detected in this project.' };
  if (apps.length > 1)
    return {
      ok: false,
      error:
        `Several iOS app projects were detected (${apps.map((m) => m.path).join(', ')}) — ` +
        `AI Harness won't guess which to build.`,
    };
  return { ok: true, value: apps[0]! };
}

/**
 * Which real target `device.id` actually is — a known simulator (simctl), a known physical
 * device (devicectl), or neither. The single source of truth both `buildCommandForDevice` and
 * `afterBuild` route on: never trust `device.kind` alone for this (a client can claim anything),
 * always re-verify against each tool's own current device list.
 */
type IosTarget = { kind: 'simulator' } | { kind: 'physical'; udid: string } | { kind: 'unknown' };

async function resolveIosTarget(deviceId: string): Promise<IosTarget> {
  if (await isKnownSimulator(deviceId)) return { kind: 'simulator' };
  const physical = await listPhysicalDevices();
  const found = physical.ok ? physical.value.find((d) => d.identifier === deviceId) : undefined;
  if (found) return { kind: 'physical', udid: found.udid };
  return { kind: 'unknown' };
}

/**
 * Native iOS: simulator (simctl) or physical device (devicectl) — two entirely separate
 * execution paths sharing only project/scheme/configuration resolution. Build runs as a normal
 * terminal command (real xcodebuild output visible), and once it exits 0, `afterBuild` locates
 * the built .app, reads its bundle id, and installs+launches as a plain daemon-internal step —
 * same pattern as Android and as `MobileService.launchEmulator()`. `resolveIosTarget` is the
 * only place that decides simulator vs. physical, and it always re-verifies against each tool's
 * real device list — a physical-device id can never be routed into the simulator strategy (or
 * vice versa) just because a client claimed a `kind`.
 */
export const IOS_STRATEGY: RunnerStrategy = {
  name: 'iOS',
  isProject: (ctx) => iosAppModules(ctx.mobileProjects).length > 0,

  async buildCommandForDevice(ctx: RunnerContext, device: RunDeviceDto) {
    if (device.kind !== 'ios' && device.kind !== 'ios-physical')
      return {
        error: `Native iOS execution needs an iOS Simulator or physical device, not ${device.kind}.`,
      };
    // Resolve which real target this id is *before* touching the project at all — an unknown
    // id must fail fast with a clear message, never fall through to a real (and possibly slow
    // or confusingly-worded) xcodebuild/devicectl invocation against it.
    const target = await resolveIosTarget(device.id);
    if (target.kind === 'unknown')
      return { error: `${device.name} isn’t a known iOS Simulator or physical device.` };

    const module = resolveIosModule(ctx.mobileProjects);
    if (!module.ok) return { error: module.error };
    const plan = await resolveBuildPlan(ctx.localPath, module.value);
    if (!plan.ok) return { error: plan.error };

    if (target.kind === 'simulator') {
      const built = buildCommandFor(plan.value, device.id);
      return { command: built.command, exec: built.exec, cwd: null };
    }
    const signing = physicalSigningConfig();
    if (!signing.ok) return { error: signing.error };
    const problem = await physicalDevicePreflight(device.id);
    if (problem) return { error: problem };
    const resolved = await resolveSigningIdentifiers(plan.value, signing.value);
    if (!resolved.ok) return { error: resolved.error };
    const built = buildCommandForPhysicalDevice(plan.value, target.udid, resolved.value);
    return { command: built.command, exec: built.exec, cwd: null };
  },

  async afterBuild(ctx: RunnerContext, device: RunDeviceDto) {
    const target = await resolveIosTarget(device.id);
    if (target.kind === 'unknown')
      return { error: `${device.name} is no longer a known iOS Simulator or physical device.` };

    const module = resolveIosModule(ctx.mobileProjects);
    if (!module.ok) return { error: module.error };
    const plan = await resolveBuildPlan(ctx.localPath, module.value);
    if (!plan.ok) return { error: plan.error };

    if (target.kind === 'simulator') {
      const app = await locateBuiltApp(plan.value);
      if (!app.ok) return { error: app.error };
      const result = await installAndLaunch(app.value.appPath, app.value.bundleId, device.id);
      if ('error' in result) return { error: result.error };
      return { ok: true };
    }
    const signing = physicalSigningConfig();
    if (!signing.ok) return { error: signing.error };
    const resolved = await resolveSigningIdentifiers(plan.value, signing.value);
    if (!resolved.ok) return { error: resolved.error };
    const app = await locateBuiltApp(plan.value, 'iphoneos', resolved.value.bundleIdentifier);
    if (!app.ok) return { error: app.error };
    const result = await installAndLaunchPhysical(app.value.appPath, app.value.bundleId, device.id);
    if ('error' in result) return { error: result.error };
    return { ok: true };
  },
};
