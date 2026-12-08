import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectHostCapabilities } from '../src/lib/host-capabilities';
import { createTestApp, tempDir, type TestApp } from './helpers';

// Fake binaries are plain shell scripts, same technique as mobile.test.ts's `fvm` fixture.
describe.skipIf(process.platform === 'win32')('detectHostCapabilities', () => {
  let dir: string;
  let androidHome: string;
  const path = process.env.PATH;
  const androidHomeEnv = process.env.ANDROID_HOME;
  const androidSdkRootEnv = process.env.ANDROID_SDK_ROOT;
  const homeEnv = process.env.HOME;

  const fakeBin = (binDir: string, name: string, script: string) => {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };

  beforeEach(() => {
    dir = tempDir('af-hostcaps-');
    androidHome = join(dir, 'android-sdk');
    process.env.PATH = '';
    delete process.env.ANDROID_HOME;
    delete process.env.ANDROID_SDK_ROOT;
    // platformToolsDirs() also checks the OS-default SDK path under the home directory —
    // a developer machine with Android Studio installed would otherwise make "nothing
    // found" tests false on this machine specifically, so point HOME somewhere empty too.
    process.env.HOME = join(dir, 'empty-home');
  });
  afterEach(() => {
    process.env.PATH = path;
    if (androidHomeEnv === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = androidHomeEnv;
    if (androidSdkRootEnv === undefined) delete process.env.ANDROID_SDK_ROOT;
    else process.env.ANDROID_SDK_ROOT = androidSdkRootEnv;
    if (homeEnv === undefined) delete process.env.HOME;
    else process.env.HOME = homeEnv;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('reports every tool missing with an actionable detail when none are on PATH', async () => {
    const caps = await detectHostCapabilities('linux');
    expect(caps.platform).toBe('linux');
    expect(caps.flutter).toEqual({
      available: false,
      version: null,
      detail: expect.stringContaining('Flutter SDK not found'),
    });
    expect(caps.adb).toMatchObject({ available: false, detail: expect.stringContaining('adb') });
    expect(caps.jdk).toMatchObject({ available: false, detail: expect.stringContaining('JDK') });
    // Not darwin: Xcode is reported unavailable for being on the wrong OS, not "not installed".
    expect(caps.xcode).toEqual({
      available: false,
      version: null,
      detail: expect.stringContaining('macOS'),
    });
  });

  it('finds flutter/java on PATH and adb under ANDROID_HOME/platform-tools', async () => {
    const bin = join(dir, 'bin');
    fakeBin(bin, 'flutter', 'echo "Flutter 3.24.0 • channel stable"');
    // java famously prints its version to stderr.
    fakeBin(bin, 'java', 'echo "openjdk version \\"21.0.1\\" 2023-10-17" >&2');
    fakeBin(
      join(androidHome, 'platform-tools'),
      'adb',
      'echo "Android Debug Bridge version 1.0.41"',
    );
    process.env.PATH = `${bin}${delimiter}`;
    process.env.ANDROID_HOME = androidHome;

    const caps = await detectHostCapabilities('linux');
    expect(caps.flutter).toMatchObject({
      available: true,
      version: expect.stringContaining('3.24.0'),
    });
    expect(caps.jdk).toMatchObject({ available: true, version: expect.stringContaining('21.0.1') });
    expect(caps.adb).toMatchObject({ available: true, version: expect.stringContaining('1.0.41') });
  });

  it('only probes Xcode on darwin, and reports it found there', async () => {
    const bin = join(dir, 'bin');
    fakeBin(bin, 'xcodebuild', 'echo "Xcode 15.4\\nBuild version 15F31d"');
    process.env.PATH = `${bin}${delimiter}`;

    expect((await detectHostCapabilities('darwin')).xcode).toMatchObject({
      available: true,
      version: expect.stringContaining('Xcode 15.4'),
    });
    // Same PATH, different platform: still not probed, matching the host it's actually on.
    expect((await detectHostCapabilities('linux')).xcode).toMatchObject({ available: false });
  });
});

describe('GET /api/mobile/host-capabilities', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await createTestApp({}, { orchestrator: { autoStart: false } });
  });
  afterEach(async () => t.cleanup());

  const assertToolShape = (tool: unknown) => {
    expect(typeof (tool as { available: unknown }).available).toBe('boolean');
    const { version, detail } = tool as { version: unknown; detail: unknown };
    expect(version === null || typeof version === 'string').toBe(true);
    expect(detail === null || typeof detail === 'string').toBe(true);
  };

  it('returns the shape the workspace UI reads, cached across repeated requests', async () => {
    const first = await t.app.inject({ url: '/api/mobile/host-capabilities' });
    expect(first.statusCode).toBe(200);
    const body = first.json();
    expect(body.platform).toBe(process.platform);
    for (const key of ['flutter', 'adb', 'jdk', 'xcode'] as const) assertToolShape(body[key]);
    // Same process, second request: served from the cached promise, not re-probed —
    // same content either way, which is what the UI actually depends on.
    const second = await t.app.inject({ url: '/api/mobile/host-capabilities' });
    expect(second.json()).toEqual(body);
  });
});
