import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { analyzeProject } from '../src/services/onboarding/analyzer';
import {
  isFlutterProject,
  parseDevices,
  parseEmulators,
  withDevice,
} from '../src/services/mobile/flutter';
import {
  escapeInputText,
  parseAdbDevicesL,
  parseEmulatorAvds,
} from '../src/services/mobile/mobile-service';
import { createTestApp, tempDir, writeTree, type TestApp } from './helpers';

const PUBSPEC = 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n';

describe('flutter helpers', () => {
  it('points flutter run at a device, replacing its own -d and keeping other flags', () => {
    expect(withDevice('flutter run -d web-server', 'emulator-5554')).toBe(
      'flutter run -d emulator-5554',
    );
    expect(
      withDevice('flutter run --device-id=chrome --flavor dev --dart-define=A=1', 'R58M1'),
    ).toBe('flutter run -d R58M1 --flavor dev --dart-define=A=1');
    expect(withDevice('fvm flutter run', 'web-server')).toBe('fvm flutter run -d web-server');
    // Not a flutter run: left alone.
    expect(withDevice('npm run dev', 'x')).toBe('npm run dev');
  });

  it('reads `flutter devices --machine` (with banners) and `flutter emulators`', () => {
    const devices = parseDevices(
      `Waiting for another flutter command to release the startup lock...\n${JSON.stringify([
        {
          name: 'sdk gphone64 x86 64',
          id: 'emulator-5554',
          isSupported: true,
          targetPlatform: 'android-x64',
          emulator: true,
          sdk: 'Android 14 (API 34)',
        },
        { name: 'Web Server', id: 'web-server', targetPlatform: 'web-javascript', emulator: false },
        { name: 'iPhone 16', id: 'ABCD-1234', targetPlatform: 'ios', emulator: true },
        { name: 'Old', id: 'old', isSupported: false, targetPlatform: 'android-arm' },
      ])}`,
    );
    expect(devices.map((d) => [d.id, d.kind])).toEqual([
      ['emulator-5554', 'android'],
      ['web-server', 'web'],
      ['ABCD-1234', 'ios'],
    ]);
    expect(parseDevices('not json')).toEqual([]);

    expect(
      parseEmulators(`2 available emulators:

Id                    • Name                  • Manufacturer • Platform

Pixel_7_API_34        • Pixel 7 API 34        • Google       • android
apple_ios_simulator   • iOS Simulator         • Apple        • ios

To run an emulator, run 'flutter emulators --launch <emulator id>'.`),
    ).toEqual([
      { id: 'Pixel_7_API_34', name: 'Pixel 7 API 34', platform: 'android' },
      { id: 'apple_ios_simulator', name: 'iOS Simulator', platform: 'ios' },
    ]);
  });

  it('escapes text for adb input', () => {
    expect(escapeInputText('hi there')).toBe('hi%sthere');
    expect(escapeInputText(`a&b;"c"$(d)`)).toBe('a\\&b\\;\\"c\\"\\$\\(d\\)');
    expect(escapeInputText('héllo')).toBe('hllo');
  });

  it('reads `adb devices -l`, distinguishing emulators from physical devices', () => {
    const out = parseAdbDevicesL(
      [
        'List of devices attached',
        'emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1',
        'R58M31WXXXX             device usb:1-1 product:dm1q model:SM_S911U device:dm1q transport_id:2',
        'ZY2249MVHF              unauthorized usb:1-2 transport_id:3',
        '0123456789ABCDEF        offline transport_id:4',
        '',
      ].join('\n'),
    );
    expect(out).toEqual([
      { serial: 'emulator-5554', model: 'sdk gphone64 x86 64', emulator: true },
      { serial: 'R58M31WXXXX', model: 'SM S911U', emulator: false },
    ]);
  });

  it('returns nothing for empty or header-only adb output', () => {
    expect(parseAdbDevicesL('List of devices attached\n\n')).toEqual([]);
    expect(parseAdbDevicesL('')).toEqual([]);
  });

  it('detects Flutter apps and gives them a web-preview run command', async () => {
    const dir = tempDir();
    try {
      writeTree(dir, { 'pubspec.yaml': PUBSPEC, 'lib/main.dart': 'void main() {}' });
      expect(isFlutterProject(dir)).toBe(true);
      const report = await analyzeProject(dir);
      expect(report.frameworks).toContain('Flutter');
      expect(report.commands.run?.command).toBe('flutter run -d web-server');
      writeFileSync(join(dir, 'pubspec.yaml'), 'name: cli\ndependencies:\n  args: any\n');
      expect(isFlutterProject(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

// Windows: dev servers run through node-pty, which can't attach a console under vitest.
describe.skipIf(process.platform === 'win32')('running a Flutter app on a device', () => {
  let t: TestApp;
  let root: string;
  let projectId: string;
  let repo: string;
  const path = process.env.PATH;

  const until = async (fn: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 30));
    }
  };
  const start = (payload: Record<string, unknown> = {}) =>
    t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start`, payload });

  beforeEach(async () => {
    root = tempDir('af-mobile-');
    // A fake `fvm flutter run` on a device (fvm, so a real Flutter SDK on a login shell's PATH
    // can't shadow it).
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'fvm'),
      [
        '#!/bin/sh',
        'echo "args: $*"',
        'echo "A Dart VM Service on sdk gphone64 is available at: http://127.0.0.1:9101/abc=/"',
        'echo "Flutter run key commands."',
        'sleep 30',
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${delimiter}${path}`;
    t = await createTestApp({}, { orchestrator: { autoStart: false } });
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Flutter App',
        location: { kind: 'local', parentDir: root, folderName: 'app' },
      },
    });
    projectId = res.json().id;
    repo = res.json().localPath;
    writeTree(repo, { 'pubspec.yaml': PUBSPEC });
    await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      payload: { commands: { run: 'fvm flutter run -d web-server --web-port 8686' } },
    });
  });
  afterEach(async () => {
    process.env.PATH = path;
    await t.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('retargets flutter run, ignores the DevTools URL and hot reloads', async () => {
    expect((await t.app.inject({ url: `/api/projects/${projectId}` })).json().isFlutter).toBe(true);
    const device = { id: 'emulator-5554', name: 'Pixel 7', kind: 'android' };
    const r = await start({ device });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      device,
      command: 'fvm flutter run -d emulator-5554 --web-port 8686',
    });
    await until(() => t.ctx.runner.status(projectId).status === 'running');
    // The VM service URL isn't the app: nothing to iframe.
    expect(t.ctx.runner.status(projectId).previewUrl).toBeNull();
    // Device runs skip the "no URL yet, but it's been up a few seconds" settle timer
    // entirely — confirm that holds well past it, not just at the instant it flips to running.
    await new Promise((r) => setTimeout(r, 4200));
    expect(t.ctx.runner.status(projectId)).toMatchObject({ status: 'running', previewUrl: null });

    const reload = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/reload`,
      payload: {},
    });
    expect(reload.json()).toEqual({ key: 'r' });
    const full = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/reload`,
      payload: { full: true },
    });
    expect(full.json()).toEqual({ key: 'R' });

    // Restart keeps the device unless a new one is given.
    const again = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/restart`,
      payload: {},
    });
    expect(again.json().device).toEqual(device);
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
  });

  it('refuses a device for a run command that is not flutter run', async () => {
    await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      payload: { commands: { run: 'echo hi' } },
    });
    const r = await start({ device: { id: 'emulator-5554', name: 'Pixel', kind: 'android' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('flutter run');
  });

  it('refuses a device id with shell metacharacters before it ever reaches a command line', async () => {
    // HTTP 400 alone doesn't prove the id never reached a command line — the default
    // `commands.run` here is a real `flutter run`, so if the id ever reached `withDevice()` it
    // would actually invoke the fake `fvm` binary below.
    const log = join(root, 'fvm.log');
    writeFileSync(join(root, 'bin', 'fvm'), `#!/bin/sh\necho "args: $*" >> "${log}"\n`, {
      mode: 0o755,
    });
    const bad = await start({
      device: { id: 'x; touch /tmp/pwned-flutter-device-id; echo', name: 'Evil', kind: 'android' },
    });
    expect(bad.statusCode).toBe(400);
    expect(existsSync(log)).toBe(false);
  });

  it('refuses a device for a project that matches no registered strategy at all', async () => {
    writeFileSync(join(repo, 'pubspec.yaml'), 'name: cli\ndependencies:\n  args: any\n');
    const r = await start({ device: { id: 'emulator-5554', name: 'Pixel', kind: 'android' } });
    expect(r.statusCode).toBe(400);
    // Lists every registered strategy, not just Flutter.
    expect(r.json().error.message).toBe(
      'Running on a device is only available for Flutter/Android/React Native/iOS projects',
    );
  });

  it('refuses to reload when no Flutter app is running', async () => {
    const reload = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/run/reload`,
      payload: {},
    });
    expect(reload.statusCode).toBe(409);
    expect(reload.json().error.message).toBe('No Flutter app is running — start it first');
  });
});

describe.skipIf(process.platform === 'win32')('GET /api/mobile/android/devices', () => {
  let t: TestApp;
  let root: string;
  const path = process.env.PATH;
  const androidHomeEnv = process.env.ANDROID_HOME;
  const androidSdkRootEnv = process.env.ANDROID_SDK_ROOT;
  const homeEnv = process.env.HOME;

  beforeEach(async () => {
    root = tempDir('af-android-devices-');
    // A dev machine with Android Studio installed has a real adb at the default SDK path
    // regardless of PATH — point HOME somewhere empty so "adb missing" is actually missing.
    process.env.HOME = join(root, 'empty-home');
    delete process.env.ANDROID_HOME;
    delete process.env.ANDROID_SDK_ROOT;
    t = await createTestApp({}, { orchestrator: { autoStart: false } });
  });
  afterEach(async () => {
    process.env.PATH = path;
    if (androidHomeEnv === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = androidHomeEnv;
    if (androidSdkRootEnv === undefined) delete process.env.ANDROID_SDK_ROOT;
    else process.env.ANDROID_SDK_ROOT = androidSdkRootEnv;
    if (homeEnv === undefined) delete process.env.HOME;
    else process.env.HOME = homeEnv;
    await t.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('lists devices from a real adb binary, distinguishing emulators from physical devices', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'adb'),
      [
        '#!/bin/sh',
        'echo "List of devices attached"',
        'echo "emulator-5554 device product:sdk_gphone64 model:sdk_gphone64 device:emu64xa transport_id:1"',
        'echo "R58M31WXXXX device product:dm1q model:SM_S911U device:dm1q transport_id:2"',
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${delimiter}${path}`;
    const r = await t.app.inject({ url: '/api/mobile/android/devices' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      adb: true,
      error: null,
      emulators: [],
      devices: [
        { serial: 'emulator-5554', model: 'sdk gphone64', emulator: true },
        { serial: 'R58M31WXXXX', model: 'SM S911U', emulator: false },
      ],
    });
  });

  it('discovers Android AVDs and launches only validated AVDs with exact args', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'adb'), '#!/bin/sh\necho "List of devices attached"\n', {
      mode: 0o755,
    });
    const emuLog = join(root, 'emu.log');
    writeFileSync(
      join(bin, 'emulator'),
      [
        '#!/bin/sh',
        'if [ "$1" = "-list-avds" ]; then',
        '  echo "INFO    | Storing crashdata..."',
        '  echo "Pixel_8_API_35"',
        '  echo "Tablet_API_34"',
        '  exit 0',
        'fi',
        `echo "$*" >> "${emuLog}"`,
        'sleep 3',
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${delimiter}${path}`;

    const listRes = await t.app.inject({ url: '/api/mobile/android/devices' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().emulators).toEqual([
      { name: 'Pixel_8_API_35' },
      { name: 'Tablet_API_34' },
    ]);

    const invalidRes = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/android/emulators/NonExistent_AVD/launch',
    });
    expect(invalidRes.statusCode).toBe(400);

    const badChars = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/android/emulators/Pixel%208%3B%20rm/launch',
    });
    expect(badChars.statusCode).toBe(400);

    const launchRes = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/android/emulators/Pixel_8_API_35/launch',
    });
    expect(launchRes.statusCode).toBe(200);
    expect(launchRes.json()).toEqual({ launched: true });
    expect(readFileSync(emuLog, 'utf8').trim()).toBe('-avd Pixel_8_API_35');
  });

  it('keeps launched AVD alive when emulator writes stdout/stderr continuously after the 1.5s settle window', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'adb'), '#!/bin/sh\necho "List of devices attached"\n', {
      mode: 0o755,
    });
    const survived = join(root, 'survived.txt');
    writeFileSync(
      join(bin, 'emulator'),
      [
        '#!/bin/sh',
        'if [ "$1" = "-list-avds" ]; then',
        '  echo "Pixel_8_API_35"',
        '  exit 0',
        'fi',
        'i=0',
        'while [ "$i" -lt 22 ]; do',
        '  echo "stdout log $i"',
        '  echo "stderr log $i" >&2',
        '  sleep 0.1',
        '  i=$((i + 1))',
        'done',
        `echo "alive" > "${survived}"`,
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${delimiter}${path}`;

    const launchRes = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/android/emulators/Pixel_8_API_35/launch',
    });
    expect(launchRes.statusCode).toBe(200);
    expect(launchRes.json()).toEqual({ launched: true });

    const deadline = Date.now() + 5_000;
    while (!existsSync(survived) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(survived)).toBe(true);
    expect(readFileSync(survived, 'utf8').trim()).toBe('alive');
  });

  it('reports early non-zero emulator exit clearly during AVD launch', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'adb'), '#!/bin/sh\necho "List of devices attached"\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(bin, 'emulator'),
      [
        '#!/bin/sh',
        'if [ "$1" = "-list-avds" ]; then',
        '  echo "Pixel_8_API_35"',
        '  exit 0',
        'fi',
        'exit 1',
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${delimiter}${path}`;

    const launchRes = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/android/emulators/Pixel_8_API_35/launch',
    });
    expect(launchRes.statusCode).toBe(400);
    expect(launchRes.json().error.message).toContain('exit 1');
  });

  it('parseEmulatorAvds strips diagnostic noise and empty lines', () => {
    expect(
      parseEmulatorAvds('\nINFO | banner\nWARN | something\nPixel_7\r\nPixel_7\nFold\n'),
    ).toEqual([{ name: 'Pixel_7' }, { name: 'Fold' }]);
  });

  it('reports adb and emulator binaries missing clearly without crashing', async () => {
    process.env.PATH = '';
    const r = await t.app.inject({ url: '/api/mobile/android/devices' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ adb: false, devices: [], emulators: [] });
    expect(r.json().error).toContain('adb');

    const missEmu = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/android/emulators/Pixel_8/launch',
    });
    expect(missEmu.statusCode).toBe(412);
    expect(missEmu.json().error.code).toBe('EMULATOR_MISSING');
  });

  it('boots validated iOS Simulators via route and rejects unknown targets', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    const simctlLog = join(root, 'simctl.log');
    const simsJson = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
          { udid: 'AAAA-1111', name: 'iPhone 16', state: 'Shutdown', isAvailable: true },
          { udid: 'BBBB-2222', name: 'iPhone 16 Pro', state: 'Booted', isAvailable: true },
        ],
      },
    });
    writeFileSync(
      join(bin, 'xcrun'),
      [
        '#!/bin/sh',
        `if [ "$2" = "list" ]; then echo '${simsJson}'; exit 0; fi`,
        `echo "$*" >> "${simctlLog}"`,
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${delimiter}${path}`;

    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/ios/simulators/UNKNOWN-UDID/boot',
    });
    expect(bad.statusCode).toBe(400);

    const already = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/ios/simulators/BBBB-2222/boot',
    });
    expect(already.statusCode).toBe(200);
    expect(already.json()).toEqual({ booted: true, alreadyBooted: true });

    const boot = await t.app.inject({
      method: 'POST',
      url: '/api/mobile/ios/simulators/AAAA-1111/boot',
    });
    expect(boot.statusCode).toBe(200);
    expect(boot.json()).toEqual({ booted: true, alreadyBooted: false });
    expect(readFileSync(simctlLog, 'utf8').trim()).toBe('simctl boot AAAA-1111');
  });
});
