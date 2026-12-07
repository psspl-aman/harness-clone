import type { DeployOverviewDto, DeploymentDto } from '@ai-harness/shared';
import { eq } from 'drizzle-orm';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deployments } from '../src/db/schema';
import { deployCommand, deployDefaults, findDeployUrl } from '../src/services/deploy-service';
import { createTestApp, GIT_ID, tempDir, type TestApp } from './helpers';

const BINS = { vercel: 'vercel', firebase: 'npx --yes firebase-tools@latest' };
const NODE = JSON.stringify(process.execPath);
/** A cross-platform one-liner: `node -e "<js>"`. */
const node = (js: string) => `${NODE} -e "${js}"`;

describe('deploy helpers', () => {
  it('finds the live URL in Vercel and Firebase output', () => {
    expect(
      findDeployUrl(`Vercel CLI 41.0.0
🔍  Inspect: https://vercel.com/acme/app/9xK2 [2s]
✅  Production: https://app-abc123-acme.vercel.app [12s]
🔗  Aliased: https://app.vercel.app [12s]`),
    ).toBe('https://app.vercel.app');
    expect(
      findDeployUrl(`✔  Deploy complete!

Project Console: https://console.firebase.google.com/project/demo/overview
Hosting URL: https://demo.web.app`),
    ).toBe('https://demo.web.app');
    // Unlabelled: any URL that isn't a dashboard, docs or localhost…
    expect(findDeployUrl('see https://vercel.com/docs then https://my-site.netlify.app.')).toBe(
      'https://my-site.netlify.app',
    );
    // …but only at the end of a deploy, not while it runs.
    expect(findDeployUrl('https://my-site.netlify.app', false)).toBeNull();
    expect(findDeployUrl('listening on http://localhost:3000')).toBeNull();
  });

  it('builds the deploy command per target', () => {
    const commands = { install: 'npm ci', build: 'npm run build', test: 'npm test' };
    const d = deployDefaults({ commands, isFlutter: false });
    expect(deployCommand(d.vercel, commands, BINS)).toBe('vercel deploy --yes --prod');
    expect(deployCommand({ ...d.vercel, production: false, runTests: true }, commands, BINS)).toBe(
      'npm test && vercel deploy --yes',
    );
    expect(deployCommand({ ...d.firebase, firebaseProject: 'demo-1' }, commands, BINS)).toBe(
      'npm run build && npx --yes firebase-tools@latest deploy --only hosting --project demo-1 --non-interactive',
    );
    expect(deployCommand(d.git, commands, BINS, { install: true })).toBe(
      'npm ci && git push origin HEAD:refs/heads/production',
    );
    expect(deployCommand(d.git, commands, BINS, { gitLease: 'abc123' })).toBe(
      'git push --force-with-lease=refs/heads/production:abc123 origin HEAD:refs/heads/production',
    );
    // A Flutter app is built here and its web output uploaded.
    const flutter = deployDefaults({
      commands: { build: 'flutter build web' },
      isFlutter: true,
    }).vercel;
    expect(deployCommand(flutter, { build: 'flutter build web' }, BINS)).toBe(
      'flutter build web && vercel deploy "build/web" --yes --prod',
    );
    expect(() => deployCommand(d.custom, commands, BINS)).toThrow(/deploy command/);
  });
});

// Windows: deploys run through node-pty, which can't attach a console under vitest.
describe.skipIf(process.platform === 'win32')('deploying a project', () => {
  let t: TestApp;
  let root: string;
  let id: string;
  let repo: string;

  const overview = async () =>
    (await t.app.inject({ url: `/api/projects/${id}/deploy` })).json() as DeployOverviewDto;
  const configure = (payload: Record<string, unknown>) =>
    t.app.inject({ method: 'PUT', url: `/api/projects/${id}/deploy/config`, payload });
  const deploy = async () =>
    (
      await t.app.inject({ method: 'POST', url: `/api/projects/${id}/deploy` })
    ).json() as DeploymentDto;
  const rollback = (deploymentId: string, projectId = id) =>
    t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/deploy/${deploymentId}/rollback`,
    });
  const settled = async (depId: string) => {
    const end = Date.now() + 15_000;
    for (;;) {
      const d = (await overview()).deployments.find((x) => x.id === depId);
      if (d && d.status !== 'running') return d.status;
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const gitIn = (...args: string[]) =>
    execFileSync('git', [...GIT_ID, ...args], { cwd: repo, encoding: 'utf8' }).trim();

  beforeEach(async () => {
    root = tempDir('af-deploy-');
    t = await createTestApp({}, { orchestrator: { autoStart: false } });
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Deploy App',
        location: { kind: 'local', parentDir: root, folderName: 'app' },
      },
    });
    id = res.json().id;
    repo = res.json().localPath;
  });
  afterEach(async () => {
    await t.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('runs a manual deploy, finds its URL and passes the token in the env', async () => {
    expect((await overview()).config).toBeNull();
    expect((await deploy()) as unknown).toMatchObject({ error: { code: 'BAD_REQUEST' } });

    const token = 'tok_super_secret_value_123'; // gforge:allow — fake token for the redaction test
    const saved = await configure({
      target: 'custom',
      command: node(
        "console.log(process.env.DEPLOY_TOKEN === 'tok_super_secret_value_123' ? 'token ok' : 'no token'); console.log('Production: https://deploy-app.example.dev')",
      ),
      token,
    });
    expect(saved.statusCode).toBe(200);
    expect((saved.json() as DeployOverviewDto).config).toMatchObject({
      hasToken: true,
      tokenEnv: 'DEPLOY_TOKEN',
    });

    const d = await deploy();
    expect(d).toMatchObject({ status: 'running', trigger: 'manual', target: 'custom' });
    expect(await settled(d.id)).toBe('success');
    const [latest] = (await overview()).deployments;
    expect(latest).toMatchObject({ id: d.id, url: 'https://deploy-app.example.dev' });
    expect(latest!.commit).toMatch(/^[0-9a-f]{40}$/);
    const log = (await t.app.inject({ url: `/api/projects/${id}/deploy/${d.id}/log` })).json()
      .log as string;
    expect(log).toContain('token ok');
    expect(log).not.toContain(token);
  });

  it('reports failures and can cancel a running deploy', async () => {
    await configure({ target: 'custom', command: node("console.log('boom'); process.exit(3)") });
    const failed = await deploy();
    expect(await settled(failed.id)).toBe('failed');
    expect((await overview()).deployments[0]!.error).toMatch(/code 3.*boom/);

    await configure({ target: 'custom', command: node('setTimeout(() => {}, 30000)') });
    const slow = await deploy();
    const again = await t.app.inject({ method: 'POST', url: `/api/projects/${id}/deploy` });
    expect(again.statusCode).toBe(409);
    await t.app.inject({ method: 'POST', url: `/api/projects/${id}/deploy/${slow.id}/cancel` });
    expect(await settled(slow.id)).toBe('cancelled');
  });

  it('git target pushes the code to the deploy branch', async () => {
    const remote = tempDir('af-remote-');
    try {
      execFileSync('git', ['init', '-q', '--bare', remote]);
      gitIn('remote', 'add', 'origin', remote);
      const saved = await configure({ target: 'git', gitRemote: 'origin', gitBranch: 'live' });
      expect((saved.json() as DeployOverviewDto).config?.commandPreview).toBe(
        'git push origin HEAD:refs/heads/live',
      );
      const d = await deploy();
      expect(await settled(d.id)).toBe('success');
      expect(
        execFileSync('git', ['rev-parse', 'live'], { cwd: remote, encoding: 'utf8' }).trim(),
      ).toBe(gitIn('rev-parse', 'HEAD'));
    } finally {
      rmSync(remote, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('refuses a build step without a build command', async () => {
    const r = await configure({ target: 'vercel', runBuild: true });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('build command');
  });

  it.each([true, false])(
    'restores committed source without changing working files (source is HEAD=%s)',
    async (sourceIsHead) => {
      writeFileSync(join(repo, 'source.txt'), 'release-one');
      writeFileSync(join(repo, 'staged.txt'), 'original');
      gitIn('add', '.');
      gitIn('commit', '-qm', 'Release one');
      const branch = gitIn('branch', '--show-current');
      await configure({
        target: 'custom',
        command: node(
          "console.log('SOURCE=' + require('node:fs').readFileSync('source.txt', 'utf8'))",
        ),
        auto: true,
        autoBranch: branch,
      });
      const source = await deploy();
      expect(await settled(source.id)).toBe('success');
      if (!sourceIsHead) {
        writeFileSync(join(repo, 'source.txt'), 'release-two');
        gitIn('add', 'source.txt');
        gitIn('commit', '-qm', 'Release two');
        const newer = await t.ctx.deploys.check(id);
        expect(await settled(newer!.id)).toBe('success');
      }

      // Rollback uses the saved settings, including install, tests, build and token.
      await t.app.inject({
        method: 'PATCH',
        url: `/api/projects/${id}`,
        payload: {
          commands: {
            install: node("console.log('INSTALL')"),
            test: node("console.log('TEST')"),
            build: node("console.log('BUILD')"),
          },
        },
      });
      await configure({
        target: 'custom',
        runTests: true,
        runBuild: true,
        command: node(
          [
            "const fs = require('node:fs');",
            "console.log('SOURCE=' + fs.readFileSync('source.txt', 'utf8'));",
            "console.log('ARTIFACT=' + fs.existsSync('artifact.txt'));",
            "console.log(process.env.DEPLOY_TOKEN === 'rollback-test-token' ? 'TOKEN_OK' : 'NO_TOKEN');",
            "console.log('Live URL: https://rollback.example.dev');",
          ].join(' '),
        ),
        token: 'rollback-test-token',
        auto: true,
        autoBranch: branch,
      });
      const head = gitIn('rev-parse', 'HEAD');
      writeFileSync(join(repo, 'source.txt'), 'working-edit');
      writeFileSync(join(repo, 'staged.txt'), 'staged-edit');
      gitIn('add', 'staged.txt');
      writeFileSync(join(repo, 'scratch.txt'), 'untracked-edit');
      const state = gitIn('status', '--porcelain');

      const res = await rollback(source.id);
      expect(res.statusCode).toBe(200);
      const restored = res.json() as DeploymentDto;
      expect(restored).toMatchObject({
        trigger: 'rollback',
        status: 'running',
        commit: source.commit,
        commitMessage: 'Release one',
        branch,
        dirty: false,
      });
      expect(restored.id).not.toBe(source.id);
      expect(await settled(restored.id)).toBe('success');
      const log = t.ctx.deploys.log(restored.id).log;
      for (const expected of [
        'INSTALL',
        'TEST',
        'BUILD',
        'SOURCE=release-one',
        'ARTIFACT=false',
        'TOKEN_OK',
      ])
        expect(log).toContain(expected);
      expect(log).not.toContain('rollback-test-token');
      expect(gitIn('rev-parse', 'HEAD')).toBe(head);
      expect(gitIn('branch', '--show-current')).toBe(branch);
      expect(gitIn('status', '--porcelain')).toBe(state);
      expect(readFileSync(join(repo, 'source.txt'), 'utf8')).toBe('working-edit');
      expect(gitIn('show', ':staged.txt')).toBe('staged-edit');
      expect(readFileSync(join(repo, 'scratch.txt'), 'utf8')).toBe('untracked-edit');
      expect((await overview()).deployments.find((d) => d.id === source.id)).toMatchObject({
        status: 'success',
      });
      expect((await overview()).deployments.find((d) => d.id === restored.id)?.url).toBe(
        'https://rollback.example.dev',
      );
      expect(await t.ctx.deploys.check(id)).toBeNull();

      // The reused checkout must discard untracked build output before another rollback.
      writeFileSync(join(t.home, 'deploys', id, basename(repo), 'artifact.txt'), 'stale-output');
      const repeated = (await rollback(source.id)).json() as DeploymentDto;
      expect(await settled(repeated.id)).toBe('success');
      expect(t.ctx.deploys.log(repeated.id).log).toContain('ARTIFACT=false');
    },
  );

  it('rejects unrestorable deployments and deployments belonging to another project', async () => {
    await configure({ target: 'custom', command: node('process.exit(0)') });
    const source = await deploy();
    expect(await settled(source.id)).toBe('success');
    for (const patch of [
      { dirty: true },
      { commit: null },
      { status: 'failed' as const },
      { status: 'cancelled' as const },
      { status: 'running' as const },
    ]) {
      t.ctx.db
        .update(deployments)
        .set({ dirty: false, commit: source.commit, status: 'success', ...patch })
        .where(eq(deployments.id, source.id))
        .run();
      expect((await rollback(source.id)).statusCode).toBe(400);
    }
    t.ctx.db
      .update(deployments)
      .set({ status: 'success' })
      .where(eq(deployments.id, source.id))
      .run();
    const other = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Other project',
        location: { kind: 'local', parentDir: root, folderName: 'other' },
      },
    });
    expect((await rollback(source.id, other.json().id)).statusCode).toBe(404);
    expect((await rollback('dep_missing')).statusCode).toBe(404);
    await configure({ target: 'vercel' });
    expect((await rollback(source.id)).statusCode).toBe(400);
    await t.app.inject({ method: 'DELETE', url: `/api/projects/${id}/deploy/config` });
    expect((await rollback(source.id)).statusCode).toBe(400);
    expect((await overview()).deployments).toHaveLength(1);
  });

  it('releases the startup guard when the recorded commit is unavailable', async () => {
    await configure({ target: 'custom', command: node('process.exit(0)') });
    const source = await deploy();
    expect(await settled(source.id)).toBe('success');
    t.ctx.db
      .update(deployments)
      .set({ commit: '0'.repeat(40) })
      .where(eq(deployments.id, source.id))
      .run();
    const res = await rollback(source.id);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('no longer available');
    const next = await deploy();
    expect(await settled(next.id)).toBe('success');
  });

  it('serializes rollback startup with other deploy requests and supports cancellation', async () => {
    await configure({ target: 'custom', command: node('process.exit(0)') });
    const source = await deploy();
    expect(await settled(source.id)).toBe('success');
    await configure({ target: 'custom', command: node('setTimeout(() => {}, 30000)') });
    const responses = await Promise.all([
      rollback(source.id),
      rollback(source.id),
      t.app.inject({ method: 'POST', url: `/api/projects/${id}/deploy` }),
    ]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
    const active = responses.find((r) => r.statusCode === 200)!.json() as DeploymentDto;
    expect(active.trigger).toBe('rollback');
    await t.app.inject({ method: 'POST', url: `/api/projects/${id}/deploy/${active.id}/cancel` });
    expect(await settled(active.id)).toBe('cancelled');
  });

  it.each([false, true])(
    'rolls back a git deployment with a lease (remote changes=%s)',
    async (remoteChanges) => {
      const remote = tempDir('af-rollback-remote-');
      const remoteHead = () =>
        execFileSync('git', ['rev-parse', 'live'], { cwd: remote, encoding: 'utf8' }).trim();
      try {
        execFileSync('git', ['init', '-q', '--bare', remote]);
        gitIn('remote', 'add', 'origin', remote);
        await configure({ target: 'git', gitRemote: 'origin', gitBranch: 'live' });
        const source = await deploy();
        expect(await settled(source.id)).toBe('success');
        writeFileSync(join(repo, 'release.txt'), 'release-two');
        gitIn('add', '.');
        gitIn('commit', '-qm', 'Release two');
        const second = await deploy();
        expect(await settled(second.id)).toBe('success');
        const lease = remoteHead();
        await t.app.inject({
          method: 'PATCH',
          url: `/api/projects/${id}`,
          payload: {
            commands: {
              install: node(
                "process.stdin.once('data', () => process.exit(0)); process.stdin.resume()",
              ),
            },
          },
        });
        const res = await rollback(source.id);
        expect(res.statusCode).toBe(200);
        const restored = res.json() as DeploymentDto;
        expect(restored.command).toContain(`--force-with-lease=refs/heads/live:${lease}`);
        if (remoteChanges) {
          writeFileSync(join(repo, 'release.txt'), 'release-three');
          gitIn('add', '.');
          gitIn('commit', '-qm', 'Concurrent release');
          gitIn('push', '-q', 'origin', 'HEAD:refs/heads/live');
        }
        const head = gitIn('rev-parse', 'HEAD');
        t.ctx.terminals.write(restored.terminalId!, 'continue\r');
        expect(await settled(restored.id)).toBe(remoteChanges ? 'failed' : 'success');
        expect(remoteHead()).toBe(remoteChanges ? head : source.commit);
        expect(gitIn('rev-parse', 'HEAD')).toBe(head);
      } finally {
        rmSync(remote, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
  );

  it('auto deploys new commits on the watched branch', async () => {
    gitIn('branch', 'release');
    await configure({
      target: 'custom',
      command: node('console.log(process.cwd())'),
      auto: true,
      autoBranch: 'release',
    });
    // Nothing new yet: switching it on only records where the branch is.
    expect(await t.ctx.deploys.check(id)).toBeNull();
    expect((await overview()).deployments).toHaveLength(0);

    // A commit lands on `release` (not checked out): it deploys from a separate checkout.
    const tree = gitIn('rev-parse', 'release^{tree}');
    const commit = gitIn('commit-tree', tree, '-p', 'release', '-m', 'Ship it');
    gitIn('update-ref', 'refs/heads/release', commit);
    const d = await t.ctx.deploys.check(id);
    expect(d).toMatchObject({
      trigger: 'auto',
      branch: 'release',
      commit,
      commitMessage: 'Ship it',
    });
    expect(await settled(d!.id)).toBe('success');
    const log = t.ctx.deploys.log(d!.id).log;
    expect(log).toContain('deploys');
    // Seen: no second deploy of the same commit.
    expect(await t.ctx.deploys.check(id)).toBeNull();
  });
});
