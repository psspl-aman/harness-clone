import type { MobileProjectInfo, RunDeviceDto } from '@ai-harness/shared';
import { join } from 'node:path';
import {
  adbReverse,
  adbReverseRemove,
  buildCommand,
  findDebugApk,
  installAndLaunch,
  readApkManifest,
} from './android';
import {
  buildCommandFor as iosBuildCommandFor,
  installAndLaunch as iosInstallAndLaunch,
  isKnownSimulator,
  locateBuiltApp,
  resolveBuildPlan,
} from './ios';
import { waitForMetroReady } from './metro';
import {
  hasExpoDevClient,
  reactNativeAppModules,
  reactNativeProjectDir,
  resolveNativeAndroidModule,
  resolveNativeIosModule,
  resolveReactNativeModule,
} from './react-native';
import type { ExtraServiceDef, RunnerContext, RunnerStrategy } from './runner-strategy';

/** Metro's conventional port — also what `adb reverse` bridges to Android devices over USB. */
const METRO_PORT = 8081;

async function metroExtraService(
  projectDir: string,
  rn: MobileProjectInfo,
): Promise<ExtraServiceDef> {
  let metroCommand = `npx react-native start --port ${METRO_PORT}`;
  if (rn.framework === 'Expo') {
    const devClientFlag = (await hasExpoDevClient(projectDir)) ? ' --dev-client' : '';
    metroCommand = `npx expo start --localhost --port ${METRO_PORT}${devClientFlag}`;
  }
  return {
    name: 'metro',
    command: metroCommand,
    cwd: projectDir,
    port: METRO_PORT,
    waitUntilReady: (signal) => waitForMetroReady({ port: METRO_PORT, signal }),
  };
}

/**
 * React Native (CLI) and Expo (bare or prebuilt — not managed): supports both Android
 * (via `android/` + Gradle + `adb reverse` + Metro) and iOS Simulator on macOS (via
 * `ios/` + `xcodebuild` + `simctl` + Metro without `adb reverse`). Physical iOS devices
 * remain explicitly blocked.
 */
export const REACT_NATIVE_STRATEGY: RunnerStrategy = {
  name: 'React Native',
  isProject: (ctx) => reactNativeAppModules(ctx.mobileProjects).length > 0,

  async buildCommandForDevice(ctx: RunnerContext, device: RunDeviceDto) {
    if (device.kind === 'ios-physical')
      return {
        error:
          'Physical iOS devices aren’t supported for React Native/Expo yet — pick an iOS Simulator or an Android device.',
      };
    if (device.kind !== 'android' && device.kind !== 'ios')
      return {
        error: `Native React Native/Expo execution needs an Android device/emulator or macOS iOS Simulator, not ${device.kind}.`,
      };

    const rn = resolveReactNativeModule(ctx.mobileProjects);
    if (!rn.ok) return { error: rn.error };
    const projectDir = reactNativeProjectDir(ctx.localPath, rn.value);

    if (device.kind === 'ios') {
      const iosModule = await resolveNativeIosModule(ctx.localPath, rn.value);
      if (!iosModule.ok) return { error: iosModule.error };
      if (!(await isKnownSimulator(device.id)))
        return { error: `${device.name} isn’t a known iOS Simulator.` };
      const plan = await resolveBuildPlan(ctx.localPath, iosModule.value);
      if (!plan.ok) return { error: plan.error };
      const metro = await metroExtraService(projectDir, rn.value);
      const built = iosBuildCommandFor(plan.value, device.id);
      return {
        command: built.command,
        exec: built.exec,
        cwd: join(ctx.localPath, iosModule.value.path),
        extraServices: [metro],
      };
    }

    const androidModule = await resolveNativeAndroidModule(ctx.localPath, rn.value);
    if (!androidModule.ok) return { error: androidModule.error };
    const cmd = await buildCommand(ctx.localPath, androidModule.value);
    if (!cmd.ok) return { error: cmd.error };
    const metro = await metroExtraService(projectDir, rn.value);
    return { command: cmd.value.command, cwd: cmd.value.cwd, extraServices: [metro] };
  },

  async afterBuild(ctx: RunnerContext, device: RunDeviceDto) {
    const rn = resolveReactNativeModule(ctx.mobileProjects);
    if (!rn.ok) return { error: rn.error };

    if (device.kind === 'ios') {
      const iosModule = await resolveNativeIosModule(ctx.localPath, rn.value);
      if (!iosModule.ok) return { error: iosModule.error };
      const plan = await resolveBuildPlan(ctx.localPath, iosModule.value);
      if (!plan.ok) return { error: plan.error };
      const built = await locateBuiltApp(plan.value, 'iphonesimulator');
      if (!built.ok) return { error: built.error };
      // iOS Simulators share host loopback directly with Metro — no `adb reverse`.
      const result = await iosInstallAndLaunch(
        built.value.appPath,
        built.value.bundleId,
        device.id,
      );
      if ('error' in result) return { error: result.error };
      return { ok: true };
    }

    if (device.kind !== 'android')
      return { error: `Unsupported React Native device kind: ${device.kind}.` };
    const androidModule = await resolveNativeAndroidModule(ctx.localPath, rn.value);
    if (!androidModule.ok) return { error: androidModule.error };
    // By the time RunService calls afterBuild, it has already waited for Metro to be ready —
    // bridge the device to it now, before installing/launching, never after.
    const reverse = await adbReverse(device.id, METRO_PORT, METRO_PORT);
    if ('error' in reverse) return { error: reverse.error };
    const apk = await findDebugApk(ctx.localPath, androidModule.value);
    if (!apk.ok) return { error: apk.error };
    const manifest = await readApkManifest(apk.value);
    if (!manifest.ok) return { error: manifest.error };
    const result = await installAndLaunch(apk.value, manifest.value, device.id);
    if ('error' in result) return { error: result.error };
    return { ok: true };
  },

  async afterStop(device: RunDeviceDto) {
    if (device.kind === 'android') await adbReverseRemove(device.id, METRO_PORT);
  },
};
