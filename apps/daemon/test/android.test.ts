import type { MobileProjectInfo } from '@ai-harness/shared';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adbReverse,
  androidAppModules,
  buildCommand,
  findDebugApk,
  installAndLaunch,
  readApkManifest,
  resolveAndroidModule,
  resolveGradleWrapper,
} from '../src/services/mobile/android';
import { tempDir, writeTree } from './helpers';

const app = (over: Partial<MobileProjectInfo> = {}): MobileProjectInfo => ({
  path: 'app',
  framework: 'Android',
  projectType: 'app',
  targetPlatforms: ['android'],
  targetPlatformsVerified: true,
  ...over,
});

describe('androidAppModules / resolveAndroidModule', () => {
  it('finds Android app modules, ignoring libraries and other frameworks', () => {
    const mobileProjects = [
      app(),
      app({ path: 'lib', projectType: 'library' }),
      app({ path: 'flutter-app', framework: 'Flutter' }),
    ];
    expect(androidAppModules(mobileProjects).map((m) => m.path)).toEqual(['app']);
  });

  it('errors clearly with no Android app module, or with several, never guessing', () => {
    expect(resolveAndroidModule([])).toEqual({
      ok: false,
      error: 'No Android app module was detected in this project.',
    });
    const several = resolveAndroidModule([app({ path: 'app' }), app({ path: 'wearApp' })]);
    expect(several.ok).toBe(false);
    expect((several as { error: string }).error).toContain('app, wearApp');
  });

  it('resolves the one module when exactly one exists', () => {
    const r = resolveAndroidModule([app({ path: 'app' })]);
    expect(r).toEqual({ ok: true, value: app({ path: 'app' }) });
  });
});

describe.skipIf(process.platform === 'win32')('resolveGradleWrapper / buildCommand', () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir('af-android-');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const fakeGradlew = (at: string) => {
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'gradlew'), '#!/bin/sh\necho "gradle: $*"\n', { mode: 0o755 });
  };

  it('uses the root wrapper with a qualified task path for a plain submodule', async () => {
    fakeGradlew(dir);
    writeTree(dir, { 'app/build.gradle': "plugins { id 'com.android.application' }" });
    const w = await resolveGradleWrapper(dir, app({ path: 'app' }));
    expect(w).toEqual({ ok: true, value: { cwd: dir, command: './gradlew', taskPrefix: ':app:' } });
    const cmd = await buildCommand(dir, app({ path: 'app' }));
    expect(cmd).toEqual({ ok: true, value: { cwd: dir, command: './gradlew :app:assembleDebug' } });
  });

  it('uses a nested project folder’s own wrapper, unqualified, over the outer root’s', async () => {
    fakeGradlew(dir); // outer root also has one — must not be preferred
    const nested = join(dir, 'mobile-app');
    fakeGradlew(nested);
    const w = await resolveGradleWrapper(dir, app({ path: 'mobile-app' }));
    expect(w).toEqual({ ok: true, value: { cwd: nested, command: './gradlew', taskPrefix: '' } });
  });

  it('resolves a root-level Android app (path ".") with no task prefix', async () => {
    fakeGradlew(dir);
    const w = await resolveGradleWrapper(dir, app({ path: '.' }));
    expect(w).toEqual({ ok: true, value: { cwd: dir, command: './gradlew', taskPrefix: '' } });
  });

  it('errors instead of inventing a bare `gradle` command when no wrapper is checked in', async () => {
    const w = await resolveGradleWrapper(dir, app({ path: 'app' }));
    expect(w.ok).toBe(false);
    expect((w as { error: string }).error).toContain('No Gradle wrapper');
    expect((w as { error: string }).error).toContain("won't invent a bare 'gradle' command");
  });
});

describe('findDebugApk', () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir('af-apk-');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  it('finds the debug apk among build outputs, ignoring a release one', async () => {
    const outDir = join(dir, 'app', 'build', 'outputs', 'apk', 'debug');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'app-debug.apk'), 'old');
    const releaseDir = join(dir, 'app', 'build', 'outputs', 'apk', 'release');
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(releaseDir, 'app-release.apk'), 'ignored');
    const r = await findDebugApk(dir, app({ path: 'app' }));
    expect(r).toEqual({ ok: true, value: join(outDir, 'app-debug.apk') });
  });

  it.each(['.', join('mobile', 'debug-client')])(
    'ignores debug in project and module folder names when selecting an APK (module %s)',
    async (modulePath) => {
      const project = join(dir, 'Debugger project');
      const out = join(project, modulePath, 'app', 'build', 'outputs', 'apk');
      const debug = join(out, 'debug', 'app-debug.apk');
      const release = join(out, 'release', 'app-release.apk');
      mkdirSync(join(out, 'debug'), { recursive: true });
      mkdirSync(join(out, 'release'), { recursive: true });
      writeFileSync(debug, 'debug');
      writeFileSync(release, 'release');

      expect(await findDebugApk(project, app({ path: modulePath }))).toEqual({
        ok: true,
        value: debug,
      });
    },
  );

  it('does not select a release APK when only the project folder contains debug', async () => {
    const project = join(dir, 'debug-app');
    const out = join(project, 'app', 'build', 'outputs', 'apk', 'release');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'app-release.apk'), 'release');

    const result = await findDebugApk(project, app({ path: '.' }));
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toContain('no debug .apk was found');
  });

  it('errors with no apk found after a build', async () => {
    const r = await findDebugApk(dir, app({ path: 'app' }));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('no debug .apk was found');
  });

  it('finds the apk under the conventional app/ subfolder for a root-level ("." path) project', async () => {
    const outDir = join(dir, 'app', 'build', 'outputs', 'apk', 'debug');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'app-debug.apk'), 'x');
    const r = await findDebugApk(dir, app({ path: '.' }));
    expect(r).toEqual({ ok: true, value: join(outDir, 'app-debug.apk') });
  });

  it('finds the apk directly under the module when there is no app/ subfolder', async () => {
    const outDir = join(dir, 'build', 'outputs', 'apk', 'debug');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'cli-debug.apk'), 'x');
    const r = await findDebugApk(dir, app({ path: '.' }));
    expect(r).toEqual({ ok: true, value: join(outDir, 'cli-debug.apk') });
  });

  it('finds the apk under a nested project’s own app/ subfolder', async () => {
    const outDir = join(dir, 'mobile-app', 'app', 'build', 'outputs', 'apk', 'debug');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'app-debug.apk'), 'x');
    const r = await findDebugApk(dir, app({ path: 'mobile-app' }));
    expect(r).toEqual({ ok: true, value: join(outDir, 'app-debug.apk') });
  });

  it('errors instead of guessing when several flavors each produced a debug apk', async () => {
    const prod = join(dir, 'app', 'build', 'outputs', 'apk', 'prod', 'debug');
    const dev = join(dir, 'app', 'build', 'outputs', 'apk', 'dev', 'debug');
    mkdirSync(prod, { recursive: true });
    mkdirSync(dev, { recursive: true });
    writeFileSync(join(prod, 'app-prod-debug.apk'), 'x');
    writeFileSync(join(dev, 'app-dev-debug.apk'), 'x');
    const r = await findDebugApk(dir, app({ path: 'app' }));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('Several debug builds were found');
    expect((r as { error: string }).error).toContain('app-prod-debug.apk');
    expect((r as { error: string }).error).toContain('app-dev-debug.apk');
  });

  it('errors rather than falling back to a release apk when no debug one exists', async () => {
    const releaseDir = join(dir, 'app', 'build', 'outputs', 'apk', 'release');
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(releaseDir, 'app-release.apk'), 'x');
    const r = await findDebugApk(dir, app({ path: 'app' }));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('no debug .apk was found');
  });
});

describe.skipIf(process.platform === 'win32')('readApkManifest / installAndLaunch', () => {
  let dir: string;
  let androidHome: string;
  const path = process.env.PATH;
  const androidHomeEnv = process.env.ANDROID_HOME;
  const homeEnv = process.env.HOME;

  const fakeBin = (binDir: string, name: string, script: string) => {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };

  beforeEach(() => {
    dir = tempDir('af-android-tools-');
    androidHome = join(dir, 'sdk');
    process.env.PATH = '';
    delete process.env.ANDROID_HOME;
    process.env.HOME = join(dir, 'empty-home');
  });
  afterEach(() => {
    process.env.PATH = path;
    if (androidHomeEnv === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = androidHomeEnv;
    if (homeEnv === undefined) delete process.env.HOME;
    else process.env.HOME = homeEnv;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const BADGING_SCRIPT = [
    "echo \"package: name='com.example.app' versionCode='1' versionName='1.0'\"",
    "echo \"launchable-activity: name='com.example.app.MainActivity'  label='' icon=''\"",
  ].join('\n');

  it('reads applicationId + launchable activity from a built apk via aapt2', async () => {
    fakeBin(join(androidHome, 'build-tools', '34.0.0'), 'aapt2', BADGING_SCRIPT);
    process.env.ANDROID_HOME = androidHome;
    const r = await readApkManifest(join(dir, 'app-debug.apk'));
    expect(r).toEqual({
      ok: true,
      value: { applicationId: 'com.example.app', activity: 'com.example.app.MainActivity' },
    });
  });

  it('errors clearly when no aapt/aapt2 is installed', async () => {
    const r = await readApkManifest(join(dir, 'app-debug.apk'));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('aapt');
  });

  it('errors instead of guessing when the apk has several launchable activities', async () => {
    fakeBin(
      join(androidHome, 'build-tools', '34.0.0'),
      'aapt2',
      [
        "echo \"package: name='com.example.app' versionCode='1' versionName='1.0'\"",
        "echo \"launchable-activity: name='com.example.app.MainActivity'  label='' icon=''\"",
        "echo \"launchable-activity: name='com.example.app.TvActivity'  label='' icon=''\"",
      ].join('\n'),
    );
    process.env.ANDROID_HOME = androidHome;
    const r = await readApkManifest(join(dir, 'app-debug.apk'));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('several launchable activities');
    expect((r as { error: string }).error).toContain('MainActivity');
    expect((r as { error: string }).error).toContain('TvActivity');
  });

  it('errors instead of guessing when the apk is invalid or has no launcher activity at all', async () => {
    fakeBin(
      join(androidHome, 'build-tools', '34.0.0'),
      'aapt2',
      "echo \"package: name='com.example.lib' versionCode='1' versionName='1.0'\"",
    );
    process.env.ANDROID_HOME = androidHome;
    const r = await readApkManifest(join(dir, 'library-debug.apk'));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('Could not find a launchable activity');
  });

  it('errors clearly when aapt itself fails to parse the apk (a corrupt/invalid build)', async () => {
    fakeBin(
      join(androidHome, 'build-tools', '34.0.0'),
      'aapt2',
      'echo "ERROR: dump failed because no AndroidManifest.xml found" >&2; exit 1',
    );
    process.env.ANDROID_HOME = androidHome;
    const r = await readApkManifest(join(dir, 'corrupt.apk'));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('Could not read the built APK');
  });

  it('installs then launches via adb, in that order, with no shell involved', async () => {
    const bin = join(dir, 'bin');
    const log = join(dir, 'adb.log');
    fakeBin(bin, 'adb', `echo "$*" >> "${log}"`);
    process.env.PATH = `${bin}${delimiter}`;
    const r = await installAndLaunch(
      join(dir, 'app-debug.apk'),
      { applicationId: 'com.example.app', activity: 'com.example.app.MainActivity' },
      'emulator-5554',
    );
    expect(r).toEqual({ ok: true });
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls[0]).toBe(`-s emulator-5554 install -r ${join(dir, 'app-debug.apk')}`);
    expect(calls[1]).toBe(
      '-s emulator-5554 shell am start -n com.example.app/com.example.app.MainActivity',
    );
  });

  it('reports an install failure without attempting to launch', async () => {
    const bin = join(dir, 'bin');
    const log = join(dir, 'adb.log');
    fakeBin(bin, 'adb', `echo "$*" >> "${log}"; exit 1`);
    process.env.PATH = `${bin}${delimiter}`;
    const r = await installAndLaunch(
      join(dir, 'app-debug.apk'),
      { applicationId: 'com.example.app', activity: '.MainActivity' },
      'emulator-5554',
    );
    expect(r).toMatchObject({ error: expect.stringContaining('Install failed') });
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('errors clearly when adb is not installed', async () => {
    const r = await installAndLaunch(
      join(dir, 'app-debug.apk'),
      { applicationId: 'com.example.app', activity: '.MainActivity' },
      'emulator-5554',
    );
    expect(r).toMatchObject({ error: expect.stringContaining('adb') });
  });

  it('adbReverse runs exactly "adb -s <id> reverse tcp:<host> tcp:<device>", no shell involved', async () => {
    const bin = join(dir, 'bin');
    const log = join(dir, 'adb.log');
    fakeBin(bin, 'adb', `echo "$*" >> "${log}"`);
    process.env.PATH = `${bin}${delimiter}`;
    const r = await adbReverse('emulator-5554', 8081, 8081);
    expect(r).toEqual({ ok: true });
    expect(readFileSync(log, 'utf8').trim()).toBe('-s emulator-5554 reverse tcp:8081 tcp:8081');
  });

  it('adbReverse reports a clear error when the device refuses the forward', async () => {
    const bin = join(dir, 'bin');
    fakeBin(bin, 'adb', 'echo "error: device offline" >&2; exit 1');
    process.env.PATH = `${bin}${delimiter}`;
    const r = await adbReverse('emulator-5554', 8081, 8081);
    expect(r).toMatchObject({ error: expect.stringContaining('adb reverse tcp:8081 tcp:8081') });
  });

  it('adbReverse errors clearly when adb is not installed', async () => {
    const r = await adbReverse('emulator-5554', 8081, 8081);
    expect(r).toMatchObject({ error: expect.stringContaining('adb') });
  });
});
