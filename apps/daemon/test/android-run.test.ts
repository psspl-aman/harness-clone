import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, tempDir, type TestApp } from './helpers';

const BADGING_SCRIPT = [
  "echo \"package: name='com.example.app' versionCode='1' versionName='1.0'\"",
  "echo \"launchable-activity: name='com.example.app.MainActivity'  label='' icon=''\"",
].join('\n');

// Windows: dev servers run through node-pty, which can't attach a console under vitest
// (same limitation documented in mobile.test.ts for the Flutter device-run tests).
describe.skipIf(process.platform === 'win32')('running native Android on a device', () => {
  let t: TestApp;
  let root: string;
  let projectId: string;
  let repo: string;
  let sdk: string;
  const path = process.env.PATH;
  const androidHomeEnv = process.env.ANDROID_HOME;
  const androidSdkRootEnv = process.env.ANDROID_SDK_ROOT;

  const until = async (fn: () => boolean | Promise<boolean>, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 30));
    }
  };
  const fakeBin = (binDir: string, name: string, script: string) => {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };
  const start = (device: Record<string, unknown>) =>
    t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/start`,
      payload: { device },
    });
  const device = { id: 'emulator-5554', name: 'Pixel 7', kind: 'android' };
  const apkOut = () => join(repo, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');

  /** A fake `./gradlew :app:assembleDebug` that leaves a real apk behind, like Gradle would. */
  const fakeGradlewBuildsApk = (exitCode = 0) => {
    mkdirSync(join(repo, 'app', 'build', 'outputs', 'apk', 'debug'), { recursive: true });
    writeFileSync(
      join(repo, 'gradlew'),
      [
        '#!/bin/sh',
        `mkdir -p "${join(repo, 'app', 'build', 'outputs', 'apk', 'debug')}"`,
        exitCode === 0 ? `touch "${apkOut()}"` : '',
        `exit ${exitCode}`,
      ].join('\n'),
      { mode: 0o755 },
    );
  };

  beforeEach(async () => {
    root = tempDir('af-android-run-');
    sdk = join(root, 'sdk');
    const bin = join(root, 'bin');
    process.env.PATH = `${bin}${delimiter}${path}`;
    // `MobileService`/`android.ts` resolve adb/aapt2 from the daemon's own live `process.env`
    // (never from `createTestApp`'s config), so the fake SDK must be set here directly. A real
    // ANDROID_SDK_ROOT (set on Android CI runners) is cleared so it can't resolve a real adb
    // ahead of — or instead of — the fake one this test installs.
    process.env.ANDROID_HOME = sdk;
    delete process.env.ANDROID_SDK_ROOT;
    t = await createTestApp({ ANDROID_HOME: sdk }, { orchestrator: { autoStart: false } });
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Android App',
        location: { kind: 'local', parentDir: root, folderName: 'app' },
      },
    });
    projectId = res.json().id;
    repo = res.json().localPath;
    mkdirSync(join(repo, 'app'), { recursive: true });
    writeFileSync(
      join(repo, 'app', 'build.gradle'),
      "plugins {\n  id 'com.android.application'\n}\n",
    );
    writeFileSync(join(repo, 'settings.gradle'), "include ':app'\n");
  });
  afterEach(async () => {
    process.env.PATH = path;
    if (androidHomeEnv === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = androidHomeEnv;
    if (androidSdkRootEnv === undefined) delete process.env.ANDROID_SDK_ROOT;
    else process.env.ANDROID_SDK_ROOT = androidSdkRootEnv;
    await t.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('builds, installs and launches on a connected device, then reports running', async () => {
    await t.ctx.projects.runOnboarding(projectId);
    // The whole repo is reported as one Android project at path '.' (Milestone 1's
    // convention) — its actual module still physically lives in the conventional `app/`
    // folder, same as a stock Android Studio layout.
    expect(
      (await t.app.inject({ url: `/api/projects/${projectId}` })).json().onboardingReport
        .mobileProjects,
    ).toMatchObject([{ path: '.', framework: 'Android', projectType: 'app' }]);

    fakeGradlewBuildsApk(0);
    fakeBin(join(sdk, 'build-tools', '34.0.0'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(sdk, 'platform-tools'), 'adb', `echo "$*" >> "${adbLog}"`);

    const r = await start(device);
    expect(r.statusCode).toBe(200);
    expect(r.json().command).toContain('assembleDebug');
    await until(() => t.ctx.runner.status(projectId).status === 'running');
    // No URL to preview — mirroring (MobileService.screen()) is reused unchanged, not duplicated.
    expect(t.ctx.runner.status(projectId).previewUrl).toBeNull();

    const fs = await import('node:fs/promises');
    const calls = (await fs.readFile(adbLog, 'utf8')).trim().split('\n');
    expect(calls[0]).toContain(`install -r ${apkOut()}`);
    expect(calls[1]).toBe(
      '-s emulator-5554 shell am start -n com.example.app/com.example.app.MainActivity',
    );

    // Plain native Android never sets up (or tears down) an ADB reverse mapping — it has no
    // Metro to bridge to, unlike React Native/Expo.
    const stop = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect(stop.json().status).toBe('stopped');
    expect(stop.json().services.every((s: { status: string }) => s.status === 'stopped')).toBe(
      true,
    );
    const callsAfterStop = (await fs.readFile(adbLog, 'utf8')).trim().split('\n');
    expect(callsAfterStop).toHaveLength(calls.length);
    expect(callsAfterStop.some((c) => c.includes('reverse'))).toBe(false);

    // The project is ready to run again — not refused as "already running" (the build's own
    // one-shot terminal had already exited, successfully, before Stop was ever called).
    const second = await start(device);
    expect(second.statusCode).toBe(200);
    await until(() => t.ctx.runner.status(projectId).status === 'running');
  });

  it('reports a crashed run with a structured error when the build itself fails', async () => {
    await t.ctx.projects.runOnboarding(projectId);
    fakeGradlewBuildsApk(1);
    const r = await start(device);
    expect(r.statusCode).toBe(200);
    await until(() => t.ctx.runner.status(projectId).status === 'crashed');
    expect(t.ctx.runner.status(projectId).exitCode).toBe(1);
  });

  // WS-6: the real Gradle terminal output a failed build like the one above actually prints
  // is picked up by the (unmodified) error-matcher pipeline, not just the exit code.
  it('detects the real Gradle failure banner from the build terminal as a framework-specific error', async () => {
    await t.ctx.projects.runOnboarding(projectId);
    writeFileSync(
      join(repo, 'gradlew'),
      [
        '#!/bin/sh',
        'echo "> Task :app:compileDebugKotlin FAILED"',
        'echo ""',
        'echo "FAILURE: Build failed with an exception."',
        'echo ""',
        'echo "* What went wrong:"',
        'echo "Execution failed for task \':app:compileDebugKotlin\'."',
        'exit 1',
      ].join('\n'),
      { mode: 0o755 },
    );
    await start(device);
    await until(async () => {
      const errs = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();
      return errs.length > 0;
    });
    const errs = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();
    expect(errs).toMatchObject([
      { matcher: 'gradle', message: "Execution failed for task ':app:compileDebugKotlin'." },
    ]);
  });

  it('reports a structured error when adb/build-tools are missing, without crashing the daemon', async () => {
    await t.ctx.projects.runOnboarding(projectId);
    fakeGradlewBuildsApk(0); // build succeeds, but nothing resolves adb/aapt afterwards
    const r = await start(device);
    expect(r.statusCode).toBe(200);
    await until(() => t.ctx.runner.status(projectId).status === 'crashed');
    const failed = t.ctx.runner.status(projectId);
    expect(failed.services[0]?.error).toMatch(/aapt|adb/);
    await until(async () => {
      const errs = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();
      return errs.length === 1;
    });
    const errs = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();
    expect(errs).toMatchObject([{ source: 'run', matcher: 'mobile-install', status: 'open' }]);
  });

  it('refuses to start without a checked-in Gradle wrapper, never inventing a bare gradle command', async () => {
    await t.ctx.projects.runOnboarding(projectId);
    const r = await start(device);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('No Gradle wrapper');
  });

  it('refuses an ambiguous project with several Android app modules', async () => {
    mkdirSync(join(repo, 'wear'), { recursive: true });
    writeFileSync(
      join(repo, 'wear', 'build.gradle'),
      "plugins {\n  id 'com.android.application'\n}\n",
    );
    writeFileSync(join(repo, 'settings.gradle'), "include ':app', ':wear'\n");
    await t.ctx.projects.runOnboarding(projectId);
    fakeGradlewBuildsApk(0);
    const r = await start(device);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('Several Android app modules were detected');
  });

  it('refuses a non-Android device for a native Android project', async () => {
    await t.ctx.projects.runOnboarding(projectId);
    fakeGradlewBuildsApk(0);
    const r = await start({ id: 'simulator-1', name: 'iPhone', kind: 'ios' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('needs an Android device or emulator');
  });

  it('refuses a device id with shell metacharacters before it ever reaches a command line', async () => {
    await t.ctx.projects.runOnboarding(projectId);
    // HTTP 400 alone doesn't prove the id never reached a command line — assert no subprocess
    // ran at all: Gradle never built the apk, and adb was never invoked.
    fakeGradlewBuildsApk(0);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(sdk, 'platform-tools'), 'adb', `echo "$*" >> "${adbLog}"`);
    const r = await start({
      id: 'x; touch /tmp/pwned-android-device-id; echo',
      name: 'Evil',
      kind: 'android',
    });
    expect(r.statusCode).toBe(400);
    const fs = await import('node:fs/promises');
    expect(
      await fs.access(apkOut()).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(
      await fs.access(adbLog).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });
});
