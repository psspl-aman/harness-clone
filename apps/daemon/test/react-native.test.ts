import type { MobileProjectInfo } from '@ai-harness/shared';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hasExpoDevClient,
  reactNativeAppModules,
  resolveNativeAndroidModule,
  resolveReactNativeModule,
} from '../src/services/mobile/react-native';
import { tempDir } from './helpers';

const rn = (over: Partial<MobileProjectInfo> = {}): MobileProjectInfo => ({
  path: '.',
  framework: 'React Native',
  projectType: 'app',
  targetPlatforms: ['android', 'ios'],
  targetPlatformsVerified: false,
  ...over,
});

describe('reactNativeAppModules / resolveReactNativeModule', () => {
  it('finds React Native and Expo app modules, ignoring libraries', () => {
    const mobileProjects = [
      rn({ path: '.' }),
      rn({ path: 'lib', framework: 'Expo', projectType: 'library' }),
    ];
    expect(reactNativeAppModules(mobileProjects).map((m) => m.path)).toEqual(['.']);
  });

  it('errors with no module, or with several, never guessing', () => {
    expect(resolveReactNativeModule([])).toEqual({
      ok: false,
      error: 'No React Native or Expo app module was detected in this project.',
    });
    const several = resolveReactNativeModule([
      rn({ path: 'mobile' }),
      rn({ path: 'admin-app', framework: 'Expo' }),
    ]);
    expect(several.ok).toBe(false);
    expect((several as { error: string }).error).toContain('mobile, admin-app');
  });
});

describe.skipIf(process.platform === 'win32')('resolveNativeAndroidModule', () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir('af-rn-');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  it('resolves a bare React Native project’s android/ folder as a buildable module', async () => {
    mkdirSync(join(dir, 'android', 'app'), { recursive: true });
    writeFileSync(
      join(dir, 'android', 'app', 'build.gradle'),
      'apply plugin: "com.android.application"',
    );
    const r = await resolveNativeAndroidModule(dir, rn({ path: '.' }));
    expect(r).toEqual({
      ok: true,
      value: {
        path: 'android',
        framework: 'Android',
        projectType: 'app',
        targetPlatforms: ['android'],
        targetPlatformsVerified: true,
      },
    });
  });

  it('resolves a nested React Native project’s android/ folder with the right relative path', async () => {
    mkdirSync(join(dir, 'apps', 'mobile', 'android', 'app'), { recursive: true });
    writeFileSync(
      join(dir, 'apps', 'mobile', 'android', 'app', 'build.gradle'),
      'apply plugin: "com.android.application"',
    );
    const r = await resolveNativeAndroidModule(dir, rn({ path: 'apps/mobile' }));
    expect(r).toMatchObject({ ok: true, value: { path: 'apps/mobile/android' } });
  });

  it('refuses a bare React Native project with no android/ folder', async () => {
    const r = await resolveNativeAndroidModule(dir, rn({ path: '.', framework: 'React Native' }));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('No android/ folder was found');
  });

  it('refuses a managed Expo project, pointing at prebuild/EAS instead of guessing a command', async () => {
    const r = await resolveNativeAndroidModule(dir, rn({ path: '.', framework: 'Expo' }));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('managed Expo project');
    expect((r as { error: string }).error).toContain('expo prebuild');
  });

  it('accepts a prebuilt Expo project the same way as bare React Native', async () => {
    mkdirSync(join(dir, 'android', 'app'), { recursive: true });
    writeFileSync(
      join(dir, 'android', 'app', 'build.gradle'),
      'apply plugin: "com.android.application"',
    );
    const r = await resolveNativeAndroidModule(dir, rn({ path: '.', framework: 'Expo' }));
    expect(r).toMatchObject({ ok: true, value: { path: 'android', framework: 'Android' } });
  });
});

describe.skipIf(process.platform === 'win32')('hasExpoDevClient', () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir('af-rn-devclient-');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  it('is false with no expo-dev-client dependency', async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { expo: '~51.0.0' } }));
    expect(await hasExpoDevClient(dir)).toBe(false);
  });

  it('is true when expo-dev-client is a dependency', async () => {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ dependencies: { expo: '~51.0.0', 'expo-dev-client': '~4.0.0' } }),
    );
    expect(await hasExpoDevClient(dir)).toBe(true);
  });

  it('is true when expo-dev-client is a devDependency', async () => {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ devDependencies: { 'expo-dev-client': '~4.0.0' } }),
    );
    expect(await hasExpoDevClient(dir)).toBe(true);
  });

  it('is false with no package.json at all', async () => {
    expect(await hasExpoDevClient(dir)).toBe(false);
  });
});
