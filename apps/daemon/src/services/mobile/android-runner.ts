import type { RunDeviceDto } from '@ai-harness/shared';
import {
  androidAppModules,
  buildCommand,
  findDebugApk,
  installAndLaunch,
  readApkManifest,
  resolveAndroidModule,
} from './android';
import type { RunnerContext, RunnerStrategy } from './runner-strategy';

/**
 * Native Android: build runs as a normal terminal command (so Gradle's real output is
 * visible); once it exits 0, RunService calls `afterBuild` to install and launch — a plain
 * daemon-internal step, the same pattern `MobileService.launchEmulator()` already uses, not
 * a terminal. Screen mirroring and input forwarding are `MobileService`'s existing
 * `screen()`/`input()`, unchanged — they already work on any adb serial, not just Flutter's.
 */
export const ANDROID_STRATEGY: RunnerStrategy = {
  name: 'Android',
  isProject: (ctx) => androidAppModules(ctx.mobileProjects).length > 0,

  async buildCommandForDevice(ctx: RunnerContext, device: RunDeviceDto) {
    if (device.kind !== 'android')
      return {
        error: `Native Android execution needs an Android device or emulator, not ${device.kind}.`,
      };
    const module = resolveAndroidModule(ctx.mobileProjects);
    if (!module.ok) return { error: module.error };
    const cmd = await buildCommand(ctx.localPath, module.value);
    if (!cmd.ok) return { error: cmd.error };
    return { command: cmd.value.command, cwd: cmd.value.cwd };
  },

  async afterBuild(ctx: RunnerContext, device: RunDeviceDto) {
    const module = resolveAndroidModule(ctx.mobileProjects);
    if (!module.ok) return { error: module.error };
    const apk = await findDebugApk(ctx.localPath, module.value);
    if (!apk.ok) return { error: apk.error };
    const manifest = await readApkManifest(apk.value);
    if (!manifest.ok) return { error: manifest.error };
    const result = await installAndLaunch(apk.value, manifest.value, device.id);
    if ('error' in result) return { error: result.error };
    return { ok: true };
  },
};
