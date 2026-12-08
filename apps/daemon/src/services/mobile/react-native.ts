/**
 * Native React Native / Expo execution: resolve the project (from the onboarding-detected
 * `mobileProjects` metadata, same as native Android — never re-scanned here), confirm it
 * actually has a native `android/` folder to build (bare workflow, or a managed Expo project
 * after `expo prebuild`), then hand off to android.ts's existing build/install/launch
 * primitives as-is, via a synthetic module path — RN's `android/` folder is itself a
 * conventional Android Gradle project (its own wrapper, its own `app/` module), so none of
 * that logic needs duplicating.
 */
import type { MobileProjectInfo } from '@ai-harness/shared';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { detectNativeFolders } from '../onboarding/command-advisor';
import type { Result } from './android';

/** React Native / Expo app modules (not libraries) detected anywhere in this project. */
export function reactNativeAppModules(
  mobileProjects: MobileProjectInfo[] | null | undefined,
): MobileProjectInfo[] {
  return (mobileProjects ?? []).filter(
    (m) => (m.framework === 'React Native' || m.framework === 'Expo') && m.projectType === 'app',
  );
}

/** The one React Native/Expo app module to build, or a structured, actionable error. */
export function resolveReactNativeModule(
  mobileProjects: MobileProjectInfo[] | null | undefined,
): Result<MobileProjectInfo> {
  const apps = reactNativeAppModules(mobileProjects);
  if (apps.length === 0)
    return { ok: false, error: 'No React Native or Expo app module was detected in this project.' };
  if (apps.length > 1)
    return {
      ok: false,
      error:
        `Several React Native/Expo app modules were detected (${apps.map((m) => m.path).join(', ')}) — ` +
        `AI Harness won't guess which to build. Run one directly from its own folder.`,
    };
  return { ok: true, value: apps[0]! };
}

/** The React Native/Expo project's own root folder (where its `package.json` lives). */
export function reactNativeProjectDir(localPath: string, rn: MobileProjectInfo): string {
  return rn.path === '.' ? localPath : join(localPath, rn.path);
}

/**
 * Whether a prebuilt Expo project declares `expo-dev-client` — determines whether its Metro
 * server should be started in dev-client mode (`expo start --dev-client`) or plain mode. A
 * prebuilt app without that package is, from Metro's perspective, no different from bare React
 * Native (no dev-client manifest/deep-link handshake to expect), so passing `--dev-client`
 * without the package installed would be wrong, not just unnecessary.
 */
export async function hasExpoDevClient(projectDir: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return (
      'expo-dev-client' in (pkg.dependencies ?? {}) ||
      'expo-dev-client' in (pkg.devDependencies ?? {})
    );
  } catch {
    return false;
  }
}

/**
 * The synthetic "Android module" for `rn`'s native `android/` folder, or a structured error
 * explaining why there isn't one to build — distinguishing a managed Expo project (no native
 * folder at all; needs `expo prebuild`/EAS Build, never a guessed local Gradle/Xcode
 * invocation) from a bare React Native project that's simply missing it.
 */
export async function resolveNativeAndroidModule(
  localPath: string,
  rn: MobileProjectInfo,
): Promise<Result<MobileProjectInfo>> {
  const projectDir = reactNativeProjectDir(localPath, rn);
  const native = await detectNativeFolders(projectDir);
  if (!native.android)
    return {
      ok: false,
      error:
        rn.framework === 'Expo'
          ? 'This is a managed Expo project — there is no local android/ folder to build. ' +
            'Run `npx expo prebuild` first, or use EAS Build for a native install; AI Harness ' +
            "won't invent a local Gradle/Xcode command for a managed project."
          : 'No android/ folder was found in this React Native project — nothing to build.',
    };
  return {
    ok: true,
    value: {
      path: rn.path === '.' ? 'android' : `${rn.path}/android`,
      framework: 'Android',
      projectType: 'app',
      targetPlatforms: ['android'],
      targetPlatformsVerified: true,
    },
  };
}

/**
 * The synthetic "iOS module" for `rn`'s native `ios/` folder, or a structured error
 * distinguishing non-macOS hosts, managed Expo projects, and missing native folders.
 */
export async function resolveNativeIosModule(
  localPath: string,
  rn: MobileProjectInfo,
  platform: NodeJS.Platform = process.platform,
): Promise<Result<MobileProjectInfo>> {
  if (platform !== 'darwin')
    return {
      ok: false,
      error: 'Native iOS builds for React Native/Expo require macOS with Xcode.',
    };
  const projectDir = reactNativeProjectDir(localPath, rn);
  const native = await detectNativeFolders(projectDir);
  if (!native.ios)
    return {
      ok: false,
      error:
        rn.framework === 'Expo'
          ? 'This is a managed Expo project — there is no local ios/ folder to build. ' +
            'Run `npx expo prebuild` first on macOS, or use EAS Build for a native install; ' +
            "AI Harness won't invent a local Gradle/Xcode command for a managed project."
          : 'No ios/ folder was found in this React Native project — nothing to build.',
    };
  return {
    ok: true,
    value: {
      path: rn.path === '.' ? 'ios' : `${rn.path}/ios`,
      framework: 'iOS (Xcode)',
      projectType: 'app',
      targetPlatforms: ['ios'],
      targetPlatformsVerified: true,
    },
  };
}
