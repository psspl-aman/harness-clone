import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  const until = async (fn: () => boolean | Promise<boolean>, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 30));
    }
  };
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
    expect(r.json().command).toContain('assembleDebug');
    expect(r.json().command).not.toContain(':app:'); // RN's android/ is its own Gradle root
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
    expect(r.json().command).toContain('assembleDebug');
  });

  it('refuses iOS as not-yet-implemented, rather than silently failing or guessing', async () => {
    writeBareReactNative();
    await t.ctx.projects.runOnboarding(projectId);
    const r = await start({ id: 'simulator-1', name: 'iPhone 15', kind: 'ios' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('isn’t implemented yet');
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
    await t.ctx.projects.runOnboarding(projectId);
    const r = await start({ id: 'x; rm -rf /', name: 'Evil', kind: 'android' });
    expect(r.statusCode).toBe(400);
  });
});
