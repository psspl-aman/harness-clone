import type { RunDeviceDto } from '@ai-harness/shared';
import {
  adbReverse,
  adbReverseRemove,
  buildCommand,
  findDebugApk,
  installAndLaunch,
  readApkManifest,
} from './android';
import { waitForMetroReady } from './metro';
import {
  hasExpoDevClient,
  reactNativeAppModules,
  reactNativeProjectDir,
  resolveNativeAndroidModule,
  resolveReactNativeModule,
} from './react-native';
import type { ExtraServiceDef, RunnerContext, RunnerStrategy } from './runner-strategy';

/** Metro's conventional port — also what `adb reverse` bridges to the device over USB. */
const METRO_PORT = 8081;

/**
 * React Native (CLI) and Expo (bare or prebuilt — not managed): Android build/install/launch
 * reuses android.ts's primitives as-is against the project's own `android/` folder. iOS isn't
 * implemented yet (that's WS-3) — refused with a clear message, not attempted.
 *
 * Both bare React Native and a prebuilt/bare Expo project's debug build need Metro serving
 * their JS at runtime — a managed Expo project never reaches this (resolveNativeAndroidModule
 * already refused it: no native `android/` folder to build). Metro runs as a second,
 * independently-lifecycled service alongside the Gradle build (RunService's existing
 * multi-service mechanism, unchanged), and `afterBuild` waits for it to be genuinely ready and
 * bridges the device to it (`adb reverse`) before installing/launching — never before Metro is
 * confirmed up. Expo's own CLI (`expo start`) is used for an Expo project instead of
 * `react-native start` — it implements the same `/status` readiness contract, but only Expo's
 * CLI knows how to serve an Expo-flavored Metro config correctly.
 */
export const REACT_NATIVE_STRATEGY: RunnerStrategy = {
  name: 'React Native',
  isProject: (ctx) => reactNativeAppModules(ctx.mobileProjects).length > 0,

  async buildCommandForDevice(ctx: RunnerContext, device: RunDeviceDto) {
    if (device.kind !== 'android')
      return {
        error:
          device.kind === 'ios' || device.kind === 'ios-physical'
            ? 'Native iOS execution for React Native/Expo isn’t implemented yet — only Android is supported so far.'
            : `Native React Native/Expo execution needs an Android device or emulator, not ${device.kind}.`,
      };
    const rn = resolveReactNativeModule(ctx.mobileProjects);
    if (!rn.ok) return { error: rn.error };
    const androidModule = await resolveNativeAndroidModule(ctx.localPath, rn.value);
    if (!androidModule.ok) return { error: androidModule.error };
    const cmd = await buildCommand(ctx.localPath, androidModule.value);
    if (!cmd.ok) return { error: cmd.error };
    // Reaching here means resolveNativeAndroidModule found a real android/ folder — a managed
    // Expo project was already refused above, so both React Native and Expo past this point
    // need Metro. Expo gets its own CLI, not react-native's, since only it knows how to apply
    // Expo-flavored Metro config (plugins, asset resolution, etc.) correctly.
    const projectDir = reactNativeProjectDir(ctx.localPath, rn.value);
    let metroCommand = `npx react-native start --port ${METRO_PORT}`;
    if (rn.value.framework === 'Expo') {
      const devClientFlag = (await hasExpoDevClient(projectDir)) ? ' --dev-client' : '';
      metroCommand = `npx expo start --localhost --port ${METRO_PORT}${devClientFlag}`;
    }
    const extraServices: ExtraServiceDef[] = [
      {
        name: 'metro',
        command: metroCommand,
        cwd: projectDir,
        port: METRO_PORT,
        waitUntilReady: (signal) => waitForMetroReady({ port: METRO_PORT, signal }),
      },
    ];
    return { command: cmd.value.command, cwd: cmd.value.cwd, extraServices };
  },

  async afterBuild(ctx: RunnerContext, device: RunDeviceDto) {
    const rn = resolveReactNativeModule(ctx.mobileProjects);
    if (!rn.ok) return { error: rn.error };
    const androidModule = await resolveNativeAndroidModule(ctx.localPath, rn.value);
    if (!androidModule.ok) return { error: androidModule.error };
    // By the time RunService calls afterBuild, it has already waited for Metro to be ready —
    // bridge the device to it now, before installing/launching, never after. Both frameworks
    // reaching this point get a Metro service (see buildCommandForDevice above), so both get
    // bridged here too.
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
    await adbReverseRemove(device.id, METRO_PORT);
  },
};
