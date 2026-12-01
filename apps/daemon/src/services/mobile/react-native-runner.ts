import type { RunDeviceDto } from '@ai-harness/shared';
import { buildCommand, findDebugApk, installAndLaunch, readApkManifest } from './android';
import {
  reactNativeAppModules,
  resolveNativeAndroidModule,
  resolveReactNativeModule,
} from './react-native';
import type { RunnerContext, RunnerStrategy } from './runner-strategy';

/**
 * React Native (CLI) and Expo (bare or prebuilt — not managed): Android build/install/launch
 * reuses android.ts's primitives as-is against the project's own `android/` folder. iOS isn't
 * implemented yet (that's WS-3) — refused with a clear message, not attempted.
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
    return { command: cmd.value.command, cwd: cmd.value.cwd };
  },

  async afterBuild(ctx: RunnerContext, device: RunDeviceDto) {
    const rn = resolveReactNativeModule(ctx.mobileProjects);
    if (!rn.ok) return { error: rn.error };
    const androidModule = await resolveNativeAndroidModule(ctx.localPath, rn.value);
    if (!androidModule.ok) return { error: androidModule.error };
    const apk = await findDebugApk(ctx.localPath, androidModule.value);
    if (!apk.ok) return { error: apk.error };
    const manifest = await readApkManifest(apk.value);
    if (!manifest.ok) return { error: manifest.error };
    const result = await installAndLaunch(apk.value, manifest.value, device.id);
    if ('error' in result) return { error: result.error };
    return { ok: true };
  },
};
