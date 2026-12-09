import { createServer } from 'node:net';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveNativeIosModule } from '../src/services/mobile/react-native';
import { portInUse } from '../src/services/run-service';
import { createTestApp, tempDir, type TestApp } from './helpers';

// Windows: dev servers run through node-pty, which can't attach a console under vitest
// (same limitation documented in mobile.test.ts / android-run.test.ts).
describe.skipIf(process.platform === 'win32')('running React Native / Expo on a device', () => {
  let t: TestApp;
  let root: string;
  let projectId: string;
  let repo: string;
  let sdk: string;
  const path = process.env.PATH;
  const androidHome = process.env.ANDROID_HOME;
  const androidSdkRoot = process.env.ANDROID_SDK_ROOT;
  const home = process.env.HOME;

  const start = (device: Record<string, unknown>) =>
    t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/start`,
      payload: { device },
    });
  const device = { id: 'emulator-5554', name: 'Pixel 7', kind: 'android' };

  beforeEach(async () => {
    root = tempDir('af-rn-run-');
    sdk = join(root, 'sdk');
    const bin = join(root, 'bin');
    process.env.PATH = `${bin}${delimiter}${path}`;
    // android.ts resolves adb/aapt2 via the real ANDROID_HOME/ANDROID_SDK_ROOT env vars (not
    // app config), so a developer machine with a real Android SDK installed would otherwise
    // shadow the fake adb/aapt2 binaries below with the real ones — never what these tests mean
    // to exercise.
    delete process.env.ANDROID_HOME;
    delete process.env.ANDROID_SDK_ROOT;
    // platformToolsDirs() also falls back to ~/Library/Android/sdk (and ~/Android/Sdk)
    // unconditionally, independent of the env vars above — on a machine with a real,
    // populated Android SDK there, clearing just ANDROID_HOME/ANDROID_SDK_ROOT isn't enough to
    // keep these tests from finding and invoking the REAL adb/aapt2 instead of the fake ones
    // below. Pointing HOME at an empty temp dir makes that fallback resolve to nothing real.
    process.env.HOME = root;
    t = await createTestApp({ ANDROID_HOME: sdk }, { orchestrator: { autoStart: false } });
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'RN App',
        location: { kind: 'local', parentDir: root, folderName: 'app' },
      },
    });
    projectId = res.json().id;
    repo = res.json().localPath;
  });
  afterEach(async () => {
    process.env.PATH = path;
    if (androidHome === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = androidHome;
    if (androidSdkRoot === undefined) delete process.env.ANDROID_SDK_ROOT;
    else process.env.ANDROID_SDK_ROOT = androidSdkRoot;
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await t.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const writeBareReactNative = () => {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'rn-app', dependencies: { 'react-native': '0.74.0' } }),
    );
    mkdirSync(join(repo, 'android', 'app'), { recursive: true });
    writeFileSync(
      join(repo, 'android', 'app', 'build.gradle'),
      "plugins {\n  id 'com.android.application'\n}\n",
    );
    writeFileSync(join(repo, 'android', 'settings.gradle'), "include ':app'\n");
    writeFileSync(join(repo, 'android', 'gradlew'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  };

  it('builds via its own android/ wrapper, same shape as native Android', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    expect(
      (await t.app.inject({ url: `/api/projects/${projectId}` })).json().onboardingReport
        .mobileProjects,
    ).toMatchObject([{ path: '.', framework: 'React Native', projectType: 'app' }]);

    const r = await start(device);
    expect(r.statusCode).toBe(200);
    // Bare React Native also gets a second "metro" service (see the Metro integration suite
    // below) — the top-level `command` is now a services summary, not the raw build command.
    expect(r.json().services.map((s: { name: string }) => s.name)).toEqual(['app', 'metro']);
    const build = r.json().services.find((s: { name: string }) => s.name === 'app').command;
    expect(build).toContain('assembleDebug');
    expect(build).not.toContain(':app:'); // RN's android/ is its own Gradle root
  });

  it('refuses a managed Expo project, pointing at prebuild/EAS rather than guessing a build', async () => {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'expo-app', dependencies: { expo: '~51.0.0' } }),
    );
    writeFileSync(join(repo, 'app.json'), JSON.stringify({ expo: { name: 'Expo App' } }));
    await t.ctx.projects.runOnboarding(projectId);
    expect(
      (await t.app.inject({ url: `/api/projects/${projectId}` })).json().onboardingReport
        .mobileProjects,
    ).toMatchObject([{ path: '.', framework: 'Expo', projectType: 'app' }]);

    const r = await start(device);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('managed Expo project');
    expect(r.json().error.message).toContain('expo prebuild');
  });

  it('builds a prebuilt Expo project (has a real android/ folder) the same way as bare RN', async () => {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'expo-app', dependencies: { expo: '~51.0.0' } }),
    );
    writeFileSync(join(repo, 'app.json'), JSON.stringify({ expo: { name: 'Expo App' } }));
    mkdirSync(join(repo, 'android', 'app'), { recursive: true });
    writeFileSync(
      join(repo, 'android', 'app', 'build.gradle'),
      "plugins {\n  id 'com.android.application'\n}\n",
    );
    writeFileSync(join(repo, 'android', 'gradlew'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await t.ctx.projects.runOnboarding(projectId);

    const r = await start(device);
    expect(r.statusCode).toBe(200);
    // A prebuilt Expo project also gets a Metro service now (see the Metro integration suite
    // below) — the top-level `command` is a services summary, not the raw build command.
    expect(r.json().services.map((s: { name: string }) => s.name)).toEqual(['app', 'metro']);
    const build = r.json().services.find((s: { name: string }) => s.name === 'app').command;
    expect(build).toContain('assembleDebug');
  });

  it('refuses iOS Simulator without native ios/ folder and blocks physical iOS devices', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    const missingIos = await start({ id: 'simulator-1', name: 'iPhone 15', kind: 'ios' });
    expect(missingIos.statusCode).toBe(400);
    if (process.platform === 'darwin') {
      expect(missingIos.json().error.message).toContain('No ios/ folder was found');
    } else {
      expect(missingIos.json().error.message).toContain('require macOS with Xcode');
    }
    const physical = await start({ id: 'iphone-1', name: 'My iPhone', kind: 'ios-physical' });
    expect(physical.statusCode).toBe(400);
    expect(physical.json().error.message).toContain('Physical iOS devices aren’t supported');
  });

  it('refuses an ambiguous project with several React Native/Expo app modules', async () => {
    writeBareReactNative();
    mkdirSync(join(repo, 'admin'), { recursive: true });
    writeFileSync(
      join(repo, 'admin', 'package.json'),
      JSON.stringify({ name: 'admin-app', dependencies: { 'react-native': '0.74.0' } }),
    );
    mkdirSync(join(repo, 'admin', 'android', 'app'), { recursive: true });
    writeFileSync(
      join(repo, 'admin', 'android', 'app', 'build.gradle'),
      "plugins {\n  id 'com.android.application'\n}\n",
    );
    await t.ctx.projects.runOnboarding(projectId);
    const r = await start(device);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('Several React Native/Expo app modules were detected');
  });

  it('refuses a device id with shell metacharacters before it ever reaches a command line', async () => {
    writeBareReactNative();
    // HTTP 400 alone doesn't prove the id never reached a command line — give gradlew a side
    // effect and confirm it never ran.
    const marker = join(repo, 'gradlew-ran');
    writeFileSync(join(repo, 'android', 'gradlew'), `#!/bin/sh\ntouch "${marker}"\nexit 0\n`, {
      mode: 0o755,
    });
    await t.ctx.projects.runOnboarding(projectId);
    const r = await start({
      id: 'x; touch /tmp/pwned-rn-device-id; echo',
      name: 'Evil',
      kind: 'android',
    });
    expect(r.statusCode).toBe(400);
    expect(existsSync(marker)).toBe(false);
  });
});

const METRO_PORT = 8081;
const BADGING_SCRIPT = [
  "echo \"package: name='com.example.app' versionCode='1' versionName='1.0'\"",
  "echo \"launchable-activity: name='com.example.app.MainActivity'  label='' icon=''\"",
].join('\n');

// Windows: same node-pty limitation as the suite above.
describe.skipIf(process.platform === 'win32')('React Native Android — Metro integration', () => {
  let t: TestApp;
  let root: string;
  let projectId: string;
  let repo: string;
  let sdk: string;
  const path = process.env.PATH;
  const androidHome = process.env.ANDROID_HOME;
  const androidSdkRoot = process.env.ANDROID_SDK_ROOT;
  const home = process.env.HOME;

  const until = async (fn: () => boolean | Promise<boolean>, ms = 15_000) => {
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
  // Onboarding may auto-suggest an `npm install` step for a package.json with no node_modules;
  // these tests are about Metro, not the (separately covered) install-before-run behavior.
  const clearInstall = () =>
    t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      payload: { commands: { install: null } },
    });
  const device = { id: 'emulator-5554', name: 'Pixel 7', kind: 'android' };
  const apkOut = () =>
    join(repo, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');

  const writeBareReactNative = () => {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'rn-app', dependencies: { 'react-native': '0.74.0' } }),
    );
    mkdirSync(join(repo, 'android', 'app'), { recursive: true });
    writeFileSync(
      join(repo, 'android', 'app', 'build.gradle'),
      "plugins {\n  id 'com.android.application'\n}\n",
    );
    writeFileSync(join(repo, 'android', 'settings.gradle'), "include ':app'\n");
  };

  /** A fake `./gradlew assembleDebug` that leaves a real apk behind, like Gradle would. */
  const fakeGradlewBuildsApk = (exitCode = 0, delayMs = 0) => {
    mkdirSync(dirname(apkOut()), { recursive: true });
    writeFileSync(
      join(repo, 'android', 'gradlew'),
      [
        '#!/bin/sh',
        delayMs ? `sleep ${(delayMs / 1000).toFixed(2)}` : '',
        `mkdir -p "${dirname(apkOut())}"`,
        exitCode === 0 ? `touch "${apkOut()}"` : '',
        `exit ${exitCode}`,
      ].join('\n'),
      { mode: 0o755 },
    );
  };

  /**
   * A fake `./gradlew assembleDebug` that fails, but only once `markerFile` exists — used instead
   * of a fixed delay so a test can deterministically wait for Metro to actually be confirmed
   * `running` first, rather than guessing a sleep long enough to outlast Metro's real (node-pty)
   * process-startup time, which isn't reliably bounded under load.
   */
  const fakeGradlewFailsAfter = (markerFile: string) => {
    mkdirSync(dirname(apkOut()), { recursive: true });
    writeFileSync(
      join(repo, 'android', 'gradlew'),
      ['#!/bin/sh', `while [ ! -f "${markerFile}" ]; do sleep 0.05; done`, 'exit 1'].join('\n'),
      { mode: 0o755 },
    );
  };

  /** A fake `npx react-native start --port <n>` that really serves Metro's `/status` check. */
  const fakeMetro = (mode: 'ok' | 'wrong' | 'never' = 'ok') => {
    const script = join(root, 'fake-metro.js');
    writeFileSync(
      script,
      [
        "const http = require('node:http');",
        'const args = process.argv.slice(2);',
        "const p = args.indexOf('--port');",
        'const port = Number(args[p + 1] || 8081);',
        `const mode = ${JSON.stringify(mode)};`,
        "if (mode === 'never') { setInterval(() => {}, 1000); }",
        'else {',
        "  const body = mode === 'wrong' ? 'something-else' : 'packager-status:running';",
        '  http.createServer((req, res) => {',
        "    if (req.url === '/status') { res.writeHead(200); res.end(body); }",
        '    else { res.writeHead(404); res.end(); }',
        "  }).listen(port, '127.0.0.1');",
        '}',
      ].join('\n'),
    );
    fakeBin(join(root, 'bin'), 'npx', `exec node "${script}" "$@"`);
  };

  beforeEach(async () => {
    root = tempDir('af-rn-metro-');
    sdk = join(root, 'sdk');
    const bin = join(root, 'bin');
    process.env.PATH = `${bin}${delimiter}${path}`;
    delete process.env.ANDROID_HOME;
    delete process.env.ANDROID_SDK_ROOT;
    // See the sibling describe block's beforeEach for why HOME is also sandboxed here.
    process.env.HOME = root;
    t = await createTestApp({ ANDROID_HOME: sdk }, { orchestrator: { autoStart: false } });
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'RN App',
        location: { kind: 'local', parentDir: root, folderName: 'app' },
      },
    });
    projectId = res.json().id;
    repo = res.json().localPath;
  });
  afterEach(async () => {
    process.env.PATH = path;
    if (androidHome === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = androidHome;
    if (androidSdkRoot === undefined) delete process.env.ANDROID_SDK_ROOT;
    else process.env.ANDROID_SDK_ROOT = androidSdkRoot;
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await t.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('runs Metro alongside the Gradle build, bridges the device, then installs and launches', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    fakeMetro('ok');

    const r = await start(device);
    expect(r.statusCode).toBe(200);
    expect(r.json().services.map((s: { name: string }) => s.name)).toEqual(['app', 'metro']);
    expect(r.json().services[1]).toMatchObject({
      command: expect.stringContaining('react-native start'),
      port: METRO_PORT,
    });

    await until(() => t.ctx.runner.status(projectId).status === 'running');
    const final = t.ctx.runner.status(projectId);
    expect(final.services.find((s) => s.name === 'metro')?.status).toBe('running');
    expect(final.services.find((s) => s.name === 'app')?.status).toBe('running');

    const calls = (await readFile(adbLog, 'utf8')).trim().split('\n');
    expect(calls[0]).toBe(`-s emulator-5554 reverse tcp:${METRO_PORT} tcp:${METRO_PORT}`);
    expect(calls[1]).toContain('install -r');
    expect(calls[2]).toBe(
      '-s emulator-5554 shell am start -n com.example.app/com.example.app.MainActivity',
    );
  });

  it('never installs or launches when Metro answers but isn’t recognized as Metro', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 200);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    fakeMetro('wrong');

    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'crashed');
    const final = t.ctx.runner.status(projectId);
    expect(final.services.find((s) => s.name === 'app')?.error).toMatch(
      /Something other than Metro answered/,
    );
    expect(final.services.find((s) => s.name === 'metro')?.status).toBe('crashed');
    // Never reached adb at all — no install/launch for a run whose bundler never came up.
    await expect(readFile(adbLog, 'utf8')).rejects.toThrow();
  });

  it('does not leave app stuck in starting when Gradle exits 0 before Metro fails readiness', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);

    const metroFailNow = join(root, 'metro-fail-now');
    const script = join(root, 'fake-metro-delayed-fail.js');
    writeFileSync(
      script,
      [
        "const http = require('node:http');",
        "const fs = require('node:fs');",
        'const args = process.argv.slice(2);',
        "const p = args.indexOf('--port');",
        'const port = Number(args[p + 1] || 8081);',
        `const timer = setInterval(() => {`,
        `  if (!fs.existsSync(${JSON.stringify(metroFailNow)})) return;`,
        '  clearInterval(timer);',
        '  http.createServer((req, res) => {',
        "    if (req.url === '/status') { res.writeHead(200); res.end('something-else'); }",
        '    else { res.writeHead(404); res.end(); }',
        "  }).listen(port, '127.0.0.1');",
        '}, 50);',
      ].join('\n'),
    );
    fakeBin(join(root, 'bin'), 'npx', `exec node "${script}" "$@"`);

    try {
      const r = await start(device);
      expect(r.statusCode).toBe(200);
      const appTermId = r
        .json()
        .services.find((s: { name: string }) => s.name === 'app').terminalId;

      await until(
        () =>
          t.ctx.terminals.list({ projectId }).find((term) => term.id === appTermId)?.status ===
          'exited',
      );
      expect(t.ctx.runner.status(projectId).services.find((s) => s.name === 'app')?.status).toBe(
        'starting',
      );

      writeFileSync(metroFailNow, '');
      await until(() => t.ctx.runner.status(projectId).status === 'crashed');

      const final = t.ctx.runner.status(projectId);
      expect(final.services.find((s) => s.name === 'metro')?.status).toBe('crashed');
      expect(final.services.find((s) => s.name === 'app')?.status).toBe('stopped');
      expect(final.services.find((s) => s.name === 'app')?.error).toMatch(
        /Something other than Metro answered/,
      );
      await expect(readFile(adbLog, 'utf8')).rejects.toThrow();
      const errs = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();
      expect(errs).toHaveLength(1);
      expect(errs[0]).toMatchObject({
        source: 'run',
        matcher: 'service-ready',
        status: 'open',
      });
      expect(errs[0].message).toMatch(/Something other than Metro answered/);
    } finally {
      if (!existsSync(metroFailNow)) writeFileSync(metroFailNow, '');
    }
  });

  it('stops the still-running Metro when the Gradle build itself fails', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    // The build only fails once told to — deterministically after Metro is confirmed running,
    // rather than guessing a delay long enough to outlast Metro's real process-startup time.
    const marker = join(root, 'fail-now');
    fakeGradlewFailsAfter(marker);
    fakeMetro('ok');

    await start(device);
    await until(
      () =>
        t.ctx.runner.status(projectId).services.find((s) => s.name === 'metro')?.status ===
        'running',
    );
    writeFileSync(marker, '');
    await until(() => t.ctx.runner.status(projectId).status === 'crashed');
    const final = t.ctx.runner.status(projectId);
    expect(final.services.find((s) => s.name === 'app')?.status).toBe('crashed');
    // Metro didn't fail on its own — it was stopped because the build it was serving failed.
    expect(final.services.find((s) => s.name === 'metro')?.status).toBe('stopped');
  });

  it('reports a clear, actionable error and never installs when port 8081 is already taken', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    const blocker = createServer().listen(METRO_PORT, '127.0.0.1');
    try {
      await new Promise((resolve, reject) => {
        blocker.once('listening', resolve);
        blocker.once('error', reject);
      });
      const r = await start(device);
      expect(r.statusCode).toBe(200);
      expect(r.json().services.find((s: { name: string }) => s.name === 'metro')).toMatchObject({
        status: 'crashed',
        error: expect.stringContaining(`Port ${METRO_PORT} is already in use`),
      });
      await until(() => t.ctx.runner.status(projectId).status === 'crashed');
      expect(t.ctx.runner.status(projectId).services.find((s) => s.name === 'app')?.error).toMatch(
        new RegExp(`Port ${METRO_PORT} is already in use`),
      );
      await expect(readFile(adbLog, 'utf8')).rejects.toThrow();
      const errs = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();
      expect(errs).toHaveLength(1);
      expect(errs[0]).toMatchObject({
        source: 'run',
        matcher: 'service-ready',
        status: 'open',
      });
      expect(errs[0].message).toContain(`Port ${METRO_PORT} is already in use`);
    } finally {
      blocker.close();
    }
  });

  it('records only a single error and stops Gradle when Metro crashes before readiness', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 10_000);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    fakeBin(join(root, 'bin'), 'npx', 'echo "metro boot failure"; exit 1');

    const r = await start(device);
    expect(r.statusCode).toBe(200);
    await until(() => t.ctx.runner.status(projectId).status === 'crashed');
    await until(
      async () =>
        (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json().length >= 1,
    );
    await new Promise((res) => setTimeout(res, 150));

    const final = t.ctx.runner.status(projectId);
    expect(final.services.find((s) => s.name === 'metro')?.status).toBe('crashed');
    expect(final.services.find((s) => s.name === 'app')?.status).toBe('stopped');
    await expect(readFile(adbLog, 'utf8')).rejects.toThrow();
    const errs = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ source: 'run', matcher: 'process-exit', status: 'open' });
  });

  it('stopping the run kills both the Gradle build and Metro', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 10_000); // long enough to still be building when we stop
    fakeMetro('ok');

    await start(device);
    await until(
      () =>
        t.ctx.runner.status(projectId).services.find((s) => s.name === 'metro')?.status ===
        'running',
    );
    const stop = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect(stop.json().services.map((s: { status: string }) => s.status)).toEqual([
      'stopped',
      'stopped',
    ]);
    expect(stop.json().status).toBe('stopped');
    const errs = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();
    expect(errs).toHaveLength(0);
  });

  it('removes the ADB reverse mapping to Metro when the run stops', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    fakeMetro('ok');

    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'running');

    const stop = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    // The build's own terminal already exited before `stop` was ever called (its "running"
    // status now means "installed and launched on the device", a separate, already-confirmed
    // behavior — see the Milestone 5 investigation's Observation 1) — only Metro's service has
    // a real live process for `stop` to actually kill.
    expect(stop.json().services.find((s: { name: string }) => s.name === 'metro')?.status).toBe(
      'stopped',
    );

    const calls = (await readFile(adbLog, 'utf8')).trim().split('\n');
    expect(calls).toContain(`-s emulator-5554 reverse --remove tcp:${METRO_PORT}`);
  });

  it('returns to a stopped, re-runnable state after stopping a successfully launched build', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    fakeBin(join(root, 'bin'), 'adb', 'exit 0');
    fakeMetro('ok');

    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'running');
    // The build's own terminal has already exited by now — its "running" status means
    // "installed and launched on the device" (Observation 1), not a live process. This is
    // exactly the state Stop must still be able to clear.
    expect(t.ctx.runner.status(projectId).services.find((s) => s.name === 'app')?.status).toBe(
      'running',
    );

    const stop = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect(stop.json().status).toBe('stopped');
    expect(stop.json().services.every((s: { status: string }) => s.status === 'stopped')).toBe(
      true,
    );
    expect((await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json()).toHaveLength(
      0,
    );

    // Metro's real process is confirmed gone (not just its status field) before trying again.
    await until(async () => !(await portInUse(METRO_PORT)));

    // The project is ready to run again — not refused as "already running".
    const second = await start(device);
    expect(second.statusCode).toBe(200);
    await until(() => t.ctx.runner.status(projectId).status === 'running');
    expect(t.ctx.runner.status(projectId).services.find((s) => s.name === 'app')?.status).toBe(
      'running',
    );
    expect(t.ctx.runner.status(projectId).services.find((s) => s.name === 'metro')?.status).toBe(
      'running',
    );

    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect((await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json()).toHaveLength(
      0,
    );
  });

  it('does not revert to running or crashed when stopped while afterBuild is still in flight', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    fakeMetro('ok');

    const installStarted = join(root, 'install-started');
    const releaseInstall = join(root, 'release-install');
    const launchDone = join(root, 'launch-done');
    fakeBin(
      join(root, 'bin'),
      'adb',
      [
        'case " $* " in',
        '  *" install "*)',
        `    touch "${installStarted}"`,
        `    while [ ! -f "${releaseInstall}" ]; do sleep 0.05; done`,
        '    exit 0',
        '    ;;',
        '  *" am start "*)',
        `    touch "${launchDone}"`,
        '    exit 0',
        '    ;;',
        'esac',
        'exit 0',
      ].join('\n'),
    );

    try {
      const first = await start(device);
      expect(first.statusCode).toBe(200);
      await until(() => existsSync(installStarted));
      expect(t.ctx.runner.status(projectId).services.find((s) => s.name === 'app')?.status).toBe(
        'starting',
      );

      const stop = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/stop`,
      });
      expect(stop.statusCode).toBe(200);
      expect(stop.json().status).toBe('stopped');
      expect(
        stop
          .json()
          .services.every(
            (s: { status: string; error: string | null }) =>
              s.status === 'stopped' && s.error === null,
          ),
      ).toBe(true);

      // Let the already-running afterBuild() subprocess finish; its late resolution must not
      // overwrite the deliberately stopped run back to running or crashed.
      writeFileSync(releaseInstall, '');
      await until(() => existsSync(launchDone));
      await new Promise((r) => setTimeout(r, 100));

      const after = t.ctx.runner.status(projectId);
      expect(after.status).toBe('stopped');
      expect(after.services.every((s) => s.status === 'stopped' && s.error === null)).toBe(true);
      expect(
        (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json(),
      ).toHaveLength(0);

      await until(async () => !(await portInUse(METRO_PORT)));
      const second = await start(device);
      expect(second.statusCode).toBe(200);
      await until(() => t.ctx.runner.status(projectId).status === 'running');
      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    } finally {
      if (!existsSync(releaseInstall)) writeFileSync(releaseInstall, '');
    }
  });

  it('ignores a delayed afterBuild failure from an older run once a newer run has started', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    fakeMetro('ok');

    const install1Started = join(root, 'install-1-started');
    const releaseInstall1 = join(root, 'release-install-1');
    const install1Finished = join(root, 'install-1-finished');
    fakeBin(
      join(root, 'bin'),
      'adb',
      [
        'case " $* " in',
        '  *" install "*)',
        `    if [ ! -f "${install1Started}" ]; then`,
        `      touch "${install1Started}"`,
        `      while [ ! -f "${releaseInstall1}" ]; do sleep 0.05; done`,
        `      touch "${install1Finished}"`,
        '      exit 1',
        '    fi',
        '    exit 0',
        '    ;;',
        'esac',
        'exit 0',
      ].join('\n'),
    );

    try {
      const first = await start(device);
      expect(first.statusCode).toBe(200);
      await until(() => existsSync(install1Started));

      const stop = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/stop`,
      });
      expect(stop.statusCode).toBe(200);
      expect(stop.json().status).toBe('stopped');

      await until(async () => !(await portInUse(METRO_PORT)));

      // Start Run #2 while Run #1's afterBuild() is still blocked in adb install.
      const second = await start(device);
      expect(second.statusCode).toBe(200);
      await until(() => t.ctx.runner.status(projectId).status === 'running');
      const run2 = t.ctx.runner.status(projectId);

      // Now let Run #1's afterBuild() fail; it must not corrupt Run #2's state.
      writeFileSync(releaseInstall1, '');
      await until(() => existsSync(install1Finished));
      await new Promise((r) => setTimeout(r, 150));

      const after = t.ctx.runner.status(projectId);
      expect(after.status).toBe('running');
      expect(after.startedAt).toBe(run2.startedAt);
      expect(after.services.find((s) => s.name === 'app')).toMatchObject({
        status: 'running',
        error: null,
      });
      expect(after.services.find((s) => s.name === 'metro')).toMatchObject({
        status: 'running',
        error: null,
      });
      expect(
        (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json(),
      ).toHaveLength(0);

      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    } finally {
      if (!existsSync(releaseInstall1)) writeFileSync(releaseInstall1, '');
    }
  });

  it('still stops successfully even if removing the ADB reverse mapping fails', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    // The initial `reverse` (no --remove) succeeds; the teardown `reverse --remove` fails
    // (e.g. the device disconnected) — cleanup failure must never block stopping.
    fakeBin(
      join(root, 'bin'),
      'adb',
      [`echo "$*" >> "${adbLog}"`, 'case "$*" in', '  *"--remove"*) exit 1 ;;', 'esac'].join('\n'),
    );
    fakeMetro('ok');

    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'running');

    const stop = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect(stop.statusCode).toBe(200);
    expect(stop.json().services.find((s: { name: string }) => s.name === 'metro')?.status).toBe(
      'stopped',
    );

    const calls = (await readFile(adbLog, 'utf8')).trim().split('\n');
    expect(calls).toContain(`-s emulator-5554 reverse --remove tcp:${METRO_PORT}`);
  });

  it('removes the ADB reverse mapping when the project is archived mid-run', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    fakeMetro('ok');

    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'running');

    const archived = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/archive`,
    });
    expect(archived.statusCode).toBe(200);

    // forget()'s cleanup is fire-and-forget (archive itself doesn't await it) — poll briefly.
    await until(async () => {
      try {
        return (await readFile(adbLog, 'utf8')).includes(
          `-s emulator-5554 reverse --remove tcp:${METRO_PORT}`,
        );
      } catch {
        return false;
      }
    });
  });

  it('only removes the ADB reverse mapping once across repeated /run/stop calls', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    fakeMetro('ok');

    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'running');

    // The first `/run/stop` clears the already-exited `app` service and removes the ADB
    // reverse mapping once; repeat `/run/stop` calls hit the "nothing live" no-op path, and
    // cleanup idempotency ensures the mapping is never removed more than once.
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });

    const calls = (await readFile(adbLog, 'utf8')).trim().split('\n');
    const removals = calls.filter(
      (c) => c === `-s emulator-5554 reverse --remove tcp:${METRO_PORT}`,
    );
    expect(removals).toHaveLength(1);
  }, 30_000);

  it('archiving an already-stopped project does not remove the mapping again', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    fakeMetro('ok');

    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'running');
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });

    const removalLine = `-s emulator-5554 reverse --remove tcp:${METRO_PORT}`;
    const callsAfterStop = (await readFile(adbLog, 'utf8')).trim().split('\n');
    expect(callsAfterStop.filter((c) => c === removalLine)).toHaveLength(1);

    const archived = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/archive`,
    });
    expect(archived.statusCode).toBe(200);

    // forget()'s cleanup call is fire-and-forget, but its idempotency check short-circuits
    // synchronously (before ever invoking adb again), and the bus dispatches `project.archived`
    // to forget() synchronously within the archive request itself — no need to poll here.
    const callsAfterArchive = (await readFile(adbLog, 'utf8')).trim().split('\n');
    expect(callsAfterArchive.filter((c) => c === removalLine)).toHaveLength(1);
  });

  /** A fake Metro that answers `/status` correctly, then exits as soon as `markerFile` appears —
   *  standing in for an external crash/kill RunService never initiated, so the host port it held
   *  is free for another project's own Metro to claim, while this run's own bookkeeping (device
   *  ownership, cleanup-attempted flag) is left exactly as an ordinary still-"running" run would
   *  have it — nothing in this path ever calls this run's own cleanup. Marker-triggered (not a
   *  fixed delay) so the test never has to guess a timing margin. */
  const fakeMetroThatExitsOnMarker = (markerFile: string) => {
    const script = join(root, 'fake-metro-marker-exit.js');
    writeFileSync(
      script,
      [
        "const http = require('node:http');",
        "const fs = require('node:fs');",
        'const args = process.argv.slice(2);',
        "const p = args.indexOf('--port');",
        'const port = Number(args[p + 1] || 8081);',
        'const server = http.createServer((req, res) => {',
        "  if (req.url === '/status') { res.writeHead(200); res.end('packager-status:running'); }",
        '  else { res.writeHead(404); res.end(); }',
        "}).listen(port, '127.0.0.1');",
        `const check = setInterval(() => {`,
        `  if (fs.existsSync(${JSON.stringify(markerFile)})) {`,
        '    clearInterval(check);',
        '    server.close(() => process.exit(0));',
        '  }',
        '}, 50);',
      ].join('\n'),
    );
    fakeBin(join(root, 'bin'), 'npx', `exec node "${script}" "$@"`);
  };

  it('stopping/archiving an old project never removes a newer project’s mapping on the same reused device', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    const removalLine = `-s emulator-5554 reverse --remove tcp:${METRO_PORT}`;

    // Project A starts and reaches running on the (shared, physical) device. Its Metro then
    // exits on its own (an external crash/kill, not a Harness stop) — freeing the host port for
    // a different project to claim, while Project A's own run/device-ownership bookkeeping is
    // left exactly as it would be for a project nobody ever explicitly stopped.
    const metroExitMarker = join(root, 'metro-exit-now');
    fakeMetroThatExitsOnMarker(metroExitMarker);
    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'running');
    writeFileSync(metroExitMarker, '');
    await until(async () => !(await portInUse(METRO_PORT)));

    // A second, unrelated project reuses the SAME device id.
    const resB = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'RN App B',
        location: { kind: 'local', parentDir: root, folderName: 'app-b' },
      },
    });
    const projectIdB = resB.json().id;
    const repoB = resB.json().localPath;
    writeFileSync(
      join(repoB, 'package.json'),
      JSON.stringify({ name: 'rn-app-b', dependencies: { 'react-native': '0.74.0' } }),
    );
    mkdirSync(join(repoB, 'android', 'app'), { recursive: true });
    writeFileSync(
      join(repoB, 'android', 'app', 'build.gradle'),
      "plugins {\n  id 'com.android.application'\n}\n",
    );
    writeFileSync(join(repoB, 'android', 'settings.gradle'), "include ':app'\n");
    await t.ctx.projects.runOnboarding(projectIdB);
    await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectIdB}`,
      payload: { commands: { install: null } },
    });
    const apkOutB = join(
      repoB,
      'android',
      'app',
      'build',
      'outputs',
      'apk',
      'debug',
      'app-debug.apk',
    );
    mkdirSync(dirname(apkOutB), { recursive: true });
    writeFileSync(
      join(repoB, 'android', 'gradlew'),
      ['#!/bin/sh', `mkdir -p "${dirname(apkOutB)}"`, `touch "${apkOutB}"`, 'exit 0'].join('\n'),
      { mode: 0o755 },
    );

    // Project B starts on the SAME device id — it now owns the device's cleanup. Its own Metro
    // behaves normally (doesn't self-exit like Project A's did).
    fakeMetro('ok');
    await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectIdB}/run/start`,
      payload: { device },
    });
    await until(() => t.ctx.runner.status(projectIdB).status === 'running');
    expect(
      (await readFile(adbLog, 'utf8'))
        .trim()
        .split('\n')
        .filter((c) => c === removalLine),
    ).toHaveLength(0);

    // Stopping, then archiving, the OLD project (A) must not touch B's live mapping.
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/archive` });
    expect(
      (await readFile(adbLog, 'utf8'))
        .trim()
        .split('\n')
        .filter((c) => c === removalLine),
    ).toHaveLength(0);

    // Project B's own mapping is still correctly removed when IT stops.
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectIdB}/run/stop` });
    expect(
      (await readFile(adbLog, 'utf8'))
        .trim()
        .split('\n')
        .filter((c) => c === removalLine),
    ).toHaveLength(1);
  }, 30_000);

  const writePrebuiltExpo = (extraDeps: Record<string, string> = {}) => {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'expo-app', dependencies: { expo: '~51.0.0', ...extraDeps } }),
    );
    writeFileSync(join(repo, 'app.json'), JSON.stringify({ expo: { name: 'Expo App' } }));
    mkdirSync(join(repo, 'android', 'app'), { recursive: true });
    writeFileSync(
      join(repo, 'android', 'app', 'build.gradle'),
      "plugins {\n  id 'com.android.application'\n}\n",
    );
    writeFileSync(join(repo, 'android', 'settings.gradle'), "include ':app'\n");
  };

  it('starts an Expo CLI Metro service and configures ADB reverse for a prebuilt Expo project', async () => {
    writePrebuiltExpo();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    const adbLog = join(root, 'adb.log');
    fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
    fakeMetro('ok');

    const r = await start(device);
    expect(r.statusCode).toBe(200);
    expect(r.json().services.map((s: { name: string }) => s.name)).toEqual(['app', 'metro']);
    expect(r.json().services[1]).toMatchObject({
      command: expect.stringContaining('expo start'),
      port: METRO_PORT,
    });
    // No expo-dev-client dependency — the plain Metro server is correct, not dev-client mode.
    expect(r.json().services[1].command).not.toContain('--dev-client');

    await until(() => t.ctx.runner.status(projectId).status === 'running');
    const final = t.ctx.runner.status(projectId);
    expect(final.services.find((s) => s.name === 'metro')?.status).toBe('running');
    expect(final.services.find((s) => s.name === 'app')?.status).toBe('running');

    const calls = (await readFile(adbLog, 'utf8')).trim().split('\n');
    expect(calls[0]).toBe(`-s emulator-5554 reverse tcp:${METRO_PORT} tcp:${METRO_PORT}`);
    expect(calls[1]).toContain('install -r');
  });

  it('returns to a stopped, re-runnable state after stopping a prebuilt Expo build', async () => {
    writePrebuiltExpo();
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0, 300);
    fakeBin(join(root, 'bin'), 'aapt2', BADGING_SCRIPT);
    fakeBin(join(root, 'bin'), 'adb', 'exit 0');
    fakeMetro('ok');

    await start(device);
    await until(() => t.ctx.runner.status(projectId).status === 'running');

    const stop = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect(stop.statusCode).toBe(200);
    expect(stop.json().status).toBe('stopped');
    expect(stop.json().services.every((s: { status: string }) => s.status === 'stopped')).toBe(
      true,
    );
    expect((await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json()).toHaveLength(
      0,
    );

    await until(async () => !(await portInUse(METRO_PORT)));
    const second = await start(device);
    expect(second.statusCode).toBe(200);
    await until(() => t.ctx.runner.status(projectId).status === 'running');
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect((await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json()).toHaveLength(
      0,
    );
  });

  it('passes --dev-client when the prebuilt Expo project depends on expo-dev-client', async () => {
    writePrebuiltExpo({ 'expo-dev-client': '~4.0.0' });
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeGradlewBuildsApk(0);
    fakeMetro('ok');

    const r = await start(device);
    expect(r.statusCode).toBe(200);
    expect(r.json().services[1].command).toContain('expo start');
    expect(r.json().services[1].command).toContain('--dev-client');
    // Stop before the test ends — otherwise Metro's still-pending readiness check can resolve
    // after afterEach() has already torn down the app/DB, throwing an unhandled rejection.
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect((await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json()).toHaveLength(
      0,
    );
  });

  it('never gives a managed Expo project a device Metro service (refused before Metro is ever considered)', async () => {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'expo-app', dependencies: { expo: '~51.0.0' } }),
    );
    writeFileSync(join(repo, 'app.json'), JSON.stringify({ expo: { name: 'Expo App' } }));
    await t.ctx.projects.runOnboarding(projectId);
    await clearInstall();
    fakeMetro('ok'); // present on PATH, but must never be invoked

    const r = await start(device);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('managed Expo project');
    const status = t.ctx.runner.status(projectId);
    expect(status.services).toEqual([]);
  });

  const simDevice = {
    id: 'AAAA1111-0000-0000-0000-000000000000',
    name: 'iPhone 15',
    kind: 'ios' as const,
  };

  it.skipIf(process.platform !== 'darwin')(
    'runs a bare React Native iOS Simulator build with Metro and without ADB reverse',
    async () => {
      writeBareReactNative();
      mkdirSync(join(repo, 'ios', 'App.xcodeproj'), { recursive: true });
      mkdirSync(join(repo, 'ios', 'App.xcworkspace'), { recursive: true });
      mkdirSync(join(repo, 'ios', 'Pods'), { recursive: true });
      writeFileSync(join(repo, 'ios', 'Podfile'), 'platform :ios, "15.0"\n');
      writeFileSync(join(repo, 'ios', 'Pods', 'Manifest.lock'), 'PODS:\n');
      writeFileSync(
        join(repo, 'ios', 'App.xcodeproj', 'project.pbxproj'),
        'SDKROOT = iphoneos;\nproductType = "com.apple.product-type.application";\n',
      );
      await t.ctx.projects.runOnboarding(projectId);
      await clearInstall();

      const adbLog = join(root, 'adb.log');
      fakeBin(join(root, 'bin'), 'adb', `echo "$*" >> "${adbLog}"`);
      const simctlLog = join(root, 'simctl.log');
      const simJson = JSON.stringify({
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
            { udid: simDevice.id, name: simDevice.name, state: 'Shutdown', isAvailable: true },
          ],
        },
      });
      fakeBin(
        join(root, 'bin'),
        'xcrun',
        [
          `if [ "$2" = "list" ]; then echo '${simJson.replace(/'/g, "'\\''")}'; exit 0; fi`,
          `echo "$*" >> "${simctlLog}"`,
        ].join('\n'),
      );
      const derivedApp = join(
        repo,
        'ios',
        'build',
        'DerivedData',
        'Build',
        'Products',
        'Debug-iphonesimulator',
        'App.app',
      );
      fakeBin(
        join(root, 'bin'),
        'xcodebuild',
        [
          'if [ "$1" = "-list" ]; then echo \'{"project":{"schemes":["App"],"configurations":["Debug"]}}\'; exit 0; fi',
          `mkdir -p "${derivedApp}"`,
          `echo '<?xml version="1.0" encoding="UTF-8"?><plist><dict><key>CFBundleIdentifier</key><string>com.example.rnapp</string></dict></plist>' > "${join(derivedApp, 'Info.plist')}"`,
          'exit 0',
        ].join('\n'),
      );
      fakeMetro('ok');

      const r = await start(simDevice);
      expect(r.statusCode).toBe(200);
      expect(r.json().services.map((s: { name: string }) => s.name)).toEqual(['app', 'metro']);
      expect(r.json().services[0].command).toContain('-workspace');
      expect(r.json().services[1].command).toContain('react-native start');
      expect(r.json().services[1].cwd).toBe(repo);

      await until(() => t.ctx.runner.status(projectId).status === 'running');
      const calls = (await readFile(simctlLog, 'utf8')).trim().split('\n');
      expect(calls.some((c) => c.includes(`simctl boot ${simDevice.id}`))).toBe(true);
      expect(calls.some((c) => c.includes(`simctl install ${simDevice.id}`))).toBe(true);
      expect(calls.some((c) => c.includes(`simctl launch ${simDevice.id} com.example.rnapp`))).toBe(
        true,
      );
      expect(existsSync(adbLog)).toBe(false);

      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
      expect(existsSync(adbLog)).toBe(false);
      expect(
        (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json(),
      ).toHaveLength(0);
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'runs a prebuilt Expo iOS Simulator build with Expo CLI Metro and blocks physical iOS and managed Expo',
    async () => {
      // 1) Physical iOS stays explicitly blocked
      writePrebuiltExpo();
      await t.ctx.projects.runOnboarding(projectId);
      await clearInstall();
      const physicalRes = await start({
        id: '00008110-001122334455',
        name: 'My iPhone',
        kind: 'ios-physical',
      });
      expect(physicalRes.statusCode).toBe(400);
      expect(physicalRes.json().error.message).toContain('Physical iOS devices aren’t supported');

      // 2) Prebuilt Expo with ios/ compiles & launches on iOS Simulator
      mkdirSync(join(repo, 'ios', 'App.xcodeproj'), { recursive: true });
      writeFileSync(
        join(repo, 'ios', 'App.xcodeproj', 'project.pbxproj'),
        'SDKROOT = iphoneos;\nproductType = "com.apple.product-type.application";\n',
      );
      await t.ctx.projects.runOnboarding(projectId);
      await clearInstall();

      const simJson = JSON.stringify({
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
            { udid: simDevice.id, name: simDevice.name, state: 'Booted', isAvailable: true },
          ],
        },
      });
      const simctlLog = join(root, 'simctl-expo.log');
      fakeBin(
        join(root, 'bin'),
        'xcrun',
        [
          `if [ "$2" = "list" ]; then echo '${simJson.replace(/'/g, "'\\''")}'; exit 0; fi`,
          `echo "$*" >> "${simctlLog}"`,
        ].join('\n'),
      );
      const derivedApp = join(
        repo,
        'ios',
        'build',
        'DerivedData',
        'Build',
        'Products',
        'Debug-iphonesimulator',
        'App.app',
      );
      fakeBin(
        join(root, 'bin'),
        'xcodebuild',
        [
          'if [ "$1" = "-list" ]; then echo \'{"project":{"schemes":["App"],"configurations":["Debug"]}}\'; exit 0; fi',
          `mkdir -p "${derivedApp}"`,
          `echo '<?xml version="1.0" encoding="UTF-8"?><plist><dict><key>CFBundleIdentifier</key><string>com.example.expoapp</string></dict></plist>' > "${join(derivedApp, 'Info.plist')}"`,
          'exit 0',
        ].join('\n'),
      );
      fakeMetro('ok');

      const expoRes = await start(simDevice);
      expect(expoRes.statusCode).toBe(200);
      expect(expoRes.json().services[1].command).toContain('expo start');
      await until(() => t.ctx.runner.status(projectId).status === 'running');
      const calls = (await readFile(simctlLog, 'utf8')).trim().split('\n');
      expect(
        calls.some((c) => c.includes(`simctl launch ${simDevice.id} com.example.expoapp`)),
      ).toBe(true);
      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    },
  );

  it('resolveNativeIosModule refuses non-macOS hosts and managed Expo without ios/', async () => {
    const rnMod = {
      path: '.',
      framework: 'React Native' as const,
      projectType: 'app' as const,
      targetPlatforms: ['ios' as const],
      targetPlatformsVerified: true,
    };
    const nonMac = await resolveNativeIosModule(repo, rnMod, 'linux');
    expect(nonMac.ok).toBe(false);
    expect((nonMac as { error: string }).error).toContain('require macOS with Xcode');

    const win = await resolveNativeIosModule(repo, rnMod, 'win32');
    expect(win.ok).toBe(false);

    const managedExpo = await resolveNativeIosModule(
      repo,
      { ...rnMod, framework: 'Expo' },
      'darwin',
    );
    expect(managedExpo.ok).toBe(false);
    expect((managedExpo as { error: string }).error).toContain('managed Expo project');
  });
});
