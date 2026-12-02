import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { analyzeProject } from '../src/services/onboarding/analyzer';
import {
  isFlutterProject,
  parseDevices,
  parseEmulators,
  withDevice,
} from '../src/services/mobile/flutter';
import { escapeInputText } from '../src/services/mobile/mobile-service';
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
    // A device id with shell metacharacters never reaches a command line.
    const bad = await start({ device: { id: 'x; rm -rf /', name: 'Evil', kind: 'android' } });
    expect(bad.statusCode).toBe(400);
  });
});
