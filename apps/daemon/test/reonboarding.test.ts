import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { maybeReonboardAfterTaskDone, shouldReonboardForPaths } from '../src/app';
import { tasks } from '../src/db/schema';
import { newId } from '../src/lib/id';
import { ProjectService } from '../src/services/projects';
import { createTestApp, GIT_ID, tempDir, writeTree, type TestApp } from './helpers';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' }).trim();

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Item 1 — onboarding concurrency & re-onboarding gating', () => {
  let t: TestApp;
  const dirs: string[] = [];

  beforeEach(async () => {
    t = await createTestApp();
  });

  afterEach(async () => {
    await t.cleanup();
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('clears in-flight before launching queued trailing run, preserves 3rd updates, and drains all runs', async () => {
    const errors: unknown[] = [];
    const svc = new ProjectService({
      db: t.ctx.db,
      bus: t.ctx.bus,
      fs: t.ctx.fs,
      github: t.ctx.github,
      attachments: t.ctx.attachments,
      workspaceRoot: () => t.home,
      log: { warn: () => {}, error: (o, m) => errors.push({ o, m }) },
    });

    const gates = [deferred(), deferred(), deferred()];
    let call = 0;
    const oldClearedBeforeLaunch: boolean[] = [];

    // Spy on private doOnboarding to deterministically observe in-flight & queued transitions.
    vi.spyOn(
      svc as unknown as { doOnboarding: (id: string) => Promise<void> },
      'doOnboarding',
    ).mockImplementation(async () => {
      const idx = call++;
      const map = (svc as unknown as { onboardingInFlight: Map<string, Promise<void>> })
        .onboardingInFlight;
      // At synchronous entry of runOnboarding -> doOnboarding, onboardingInFlight has not yet had
      // the new promise set, so the previous promise MUST already have been deleted!
      oldClearedBeforeLaunch.push(!map.has('p1'));
      await gates[idx]!.promise;
    });

    const p1 = svc.runOnboarding('p1');
    // Request arriving during run #1 with queueIfRunning queues run #2 without dropping.
    const p1Queued = svc.runOnboarding('p1', { queueIfRunning: true });
    expect(p1Queued).toBe(p1);

    let drained = false;
    const drainPromise = svc.drain().then(() => {
      drained = true;
    });

    gates[0]!.resolve();
    await p1;
    // Allow trailing run #2 to register in onboardingInFlight.
    await Promise.resolve();
    expect(call).toBe(2);
    expect(drained).toBe(false);

    // Request arriving DURING trailing run #2 must enqueue run #3 cleanly!
    const p2InFlight = svc.runOnboarding('p1', { queueIfRunning: true });
    expect(p2InFlight).not.toBe(p1);

    gates[1]!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(call).toBe(3);
    expect(drained).toBe(false);

    gates[2]!.resolve();
    await drainPromise;
    expect(drained).toBe(true);
    expect(oldClearedBeforeLaunch).toEqual([true, true, true]);
    expect(errors).toEqual([]);
  });

  it('logs errors from queued trailing failures and keeps queue/in-flight state consistent', async () => {
    const errors: { o: unknown; m: string }[] = [];
    const svc = new ProjectService({
      db: t.ctx.db,
      bus: t.ctx.bus,
      fs: t.ctx.fs,
      github: t.ctx.github,
      attachments: t.ctx.attachments,
      workspaceRoot: () => t.home,
      log: { warn: () => {}, error: (o, m) => errors.push({ o, m }) },
    });

    const g1 = deferred();
    const g2 = deferred();
    let calls = 0;
    vi.spyOn(
      svc as unknown as { doOnboarding: (id: string) => Promise<void> },
      'doOnboarding',
    ).mockImplementation(async () => {
      const idx = calls++;
      if (idx === 0) return g1.promise;
      if (idx === 1) return g2.promise;
    });

    const first = svc.runOnboarding('p1');
    void svc.runOnboarding('p1', { queueIfRunning: true });
    g1.resolve();
    await first;
    await Promise.resolve();
    expect(calls).toBe(2);

    g2.reject(new Error('boom trailing failure'));
    await svc.drain();

    expect(errors).toHaveLength(1);
    expect(errors[0]!.m).toBe('queued onboarding failed');
    // Subsequent runs still execute cleanly with no wedged state.
    await svc.runOnboarding('p1', { queueIfRunning: true });
    expect(calls).toBe(3);
  });

  it('preserves user-configured commands when re-onboarding fills newly detected gaps', async () => {
    const parent = tempDir('af-reonboard-parent-');
    dirs.push(parent);
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'PreserveCmds',
        location: { kind: 'local', parentDir: parent, folderName: 'app' },
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    await t.ctx.projects.runOnboarding(id);

    // User sets a custom test command before code lands.
    await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}`,
      payload: { commands: { test: 'npm run custom-test' } },
    });

    writeTree(join(parent, 'app'), {
      'package.json': JSON.stringify({
        name: 'app',
        scripts: { dev: 'vite', test: 'vitest run' },
      }),
    });
    await t.ctx.projects.runOnboarding(id, { queueIfRunning: true });
    const updated = t.ctx.projects.get(id);
    expect(updated.commands.run).toBe('npm run dev');
    expect(updated.commands.test).toBe('npm run custom-test');
  });

  it('shouldReonboardForPaths matches root & monorepo manifests/native roots only', () => {
    expect(shouldReonboardForPaths(['index.html', 'src/main.ts', 'README.md'])).toBe(false);
    expect(shouldReonboardForPaths(['package.json'])).toBe(true);
    expect(shouldReonboardForPaths(['apps/mobile/pubspec.yaml'])).toBe(true);
    expect(shouldReonboardForPaths(['ios/Podfile'])).toBe(true);
    expect(shouldReonboardForPaths(['android/app/build.gradle.kts'])).toBe(true);
    expect(shouldReonboardForPaths(['apps/mobile/ios/App.xcodeproj/project.pbxproj'])).toBe(true);
    expect(shouldReonboardForPaths(['app.config.ts'])).toBe(true);
    expect(shouldReonboardForPaths(['gradlew'])).toBe(true);
  });

  it('detects manifests across real 2-parent --no-ff and merge-tree/commit-tree merges without looping on static HTML scratch repos', async () => {
    const parent = tempDir('af-merge-reonboard-');
    dirs.push(parent);
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'StaticScratch',
        location: { kind: 'local', parentDir: parent, folderName: 'site' },
      },
    });
    expect(created.statusCode).toBe(201);
    const projectId = created.json().id as string;
    const repoDir = join(parent, 'site');
    await t.ctx.projects.runOnboarding(projectId);

    const recordTaskWithMerge = (key: string, mergeCommit: string) => {
      const taskId = newId('tsk');
      t.ctx.db
        .insert(tasks)
        .values({
          id: taskId,
          projectId,
          key,
          title: `Task ${key}`,
          status: 'DONE',
          pipelineState: { mergeCommit },
        })
        .run();
      return taskId;
    };

    // 1) Task 1 lands static index.html via real `git merge --no-ff` on previously empty scratch repo.
    const spy = vi.spyOn(t.ctx.projects, 'runOnboarding');
    sh(repoDir, 'checkout', '-b', 'af/t1');
    writeTree(repoDir, { 'index.html': '<h1>Hi</h1>\n' });
    sh(repoDir, 'add', '-A');
    sh(repoDir, 'commit', '-m', 'add index.html');
    sh(repoDir, 'checkout', 'main');
    sh(repoDir, 'merge', '--no-ff', '--no-edit', 'af/t1');
    const merge1 = sh(repoDir, 'rev-parse', 'HEAD');
    const task1 = recordTaskWithMerge('T-1', merge1);

    expect(await maybeReonboardAfterTaskDone(t.ctx.db, t.ctx.projects, projectId, task1)).toBe(
      true,
    );
    expect(spy).toHaveBeenCalledTimes(1);

    // After onboarding index.html, build/test/run remain legitimately unset.
    expect(t.ctx.projects.get(projectId).commands.run).toBeUndefined();

    // 2) Task 2 edits index.html & adds styles.css (no manifests) -> MUST NOT repeatedly re-onboard!
    sh(repoDir, 'checkout', '-b', 'af/t2');
    writeTree(repoDir, { 'index.html': '<h1>Updated</h1>\n', 'style.css': 'body {}\n' });
    sh(repoDir, 'add', '-A');
    sh(repoDir, 'commit', '-m', 'update html');
    sh(repoDir, 'checkout', 'main');
    sh(repoDir, 'merge', '--no-ff', '--no-edit', 'af/t2');
    const merge2 = sh(repoDir, 'rev-parse', 'HEAD');
    const task2 = recordTaskWithMerge('T-2', merge2);

    expect(await maybeReonboardAfterTaskDone(t.ctx.db, t.ctx.projects, projectId, task2)).toBe(
      false,
    );
    expect(spy).toHaveBeenCalledTimes(1);

    // 3) Task 3 adds nested android/app/build.gradle.kts via synthetic 2-parent merge-tree + commit-tree
    //    (matching Orchestrator's ref-advancing merge path) -> MUST detect via mergeCommit^1 and re-onboard!
    const oldMain = sh(repoDir, 'rev-parse', 'refs/heads/main');
    sh(repoDir, 'checkout', '-b', 'af/t3', oldMain);
    mkdirSync(join(repoDir, 'apps', 'mobile', 'android', 'app'), { recursive: true });
    writeTree(repoDir, {
      'apps/mobile/android/app/build.gradle.kts': 'plugins { id("com.android.application") }\n',
    });
    sh(repoDir, 'add', '-A');
    sh(repoDir, 'commit', '-m', 'add nested gradle');
    const branchHead = sh(repoDir, 'rev-parse', 'HEAD');
    sh(repoDir, 'checkout', 'main');
    const tree = sh(repoDir, 'merge-tree', '--write-tree', oldMain, branchHead).split('\n')[0]!;
    const merge3 = sh(
      repoDir,
      'commit-tree',
      tree,
      '-p',
      oldMain,
      '-p',
      branchHead,
      '-m',
      'Merge T-3 via merge-tree',
    );
    sh(repoDir, 'update-ref', 'refs/heads/main', merge3, oldMain);
    const task3 = recordTaskWithMerge('T-3', merge3);

    expect(await maybeReonboardAfterTaskDone(t.ctx.db, t.ctx.projects, projectId, task3)).toBe(
      true,
    );
    expect(spy).toHaveBeenCalledTimes(2);
    // Double check DB pipelineState still intact
    expect(
      t.ctx.db.select().from(tasks).where(eq(tasks.id, task3)).get()?.pipelineState.mergeCommit,
    ).toBe(merge3);
  });
});
