import type { DeployOverviewDto, DeploymentDto } from '@ai-harness/shared';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

    writeFileSync(join(repo, 'source.txt'), 'manual-working-copy');
    const token = 'tok_super_secret_value_123'; // gforge:allow — fake token for the redaction test
    const saved = await configure({
      target: 'custom',
      command: node(
        "console.log(require('node:fs').readFileSync('source.txt', 'utf8')); console.log(process.env.DEPLOY_TOKEN === 'tok_super_secret_value_123' ? 'token ok' : 'no token'); console.log('Production: https://deploy-app.example.dev')",
      ),
      token,
    });
    expect(saved.statusCode).toBe(200);
    expect((saved.json() as DeployOverviewDto).config).toMatchObject({
      hasToken: true,
      tokenEnv: 'DEPLOY_TOKEN',
    });

    const d = await deploy();
    expect(d).toMatchObject({
      status: 'running',
      trigger: 'manual',
      target: 'custom',
      dirty: true,
    });
    expect(await settled(d.id)).toBe('success');
    const [latest] = (await overview()).deployments;
    expect(latest).toMatchObject({ id: d.id, url: 'https://deploy-app.example.dev' });
    expect(latest!.commit).toMatch(/^[0-9a-f]{40}$/);
    const log = (await t.app.inject({ url: `/api/projects/${id}/deploy/${d.id}/log` })).json()
      .log as string;
    expect(log).toContain('token ok');
    expect(log).toContain('manual-working-copy');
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
    'keeps automatic deployments on the recorded commit (initially dirty=%s)',
    async (initiallyDirty) => {
      writeFileSync(join(repo, 'source.txt'), 'initial-release');
      writeFileSync(join(repo, 'staged.txt'), 'committed-stage');
      gitIn('add', 'source.txt', 'staged.txt');
      gitIn('commit', '-qm', 'Initial release');
      const branch = gitIn('branch', '--show-current');
      await configure({
        target: 'custom',
        command: node(
          [
            "process.stdin.once('data', () => {",
            "const fs = require('node:fs');",
            "console.log('SOURCE=' + fs.readFileSync('source.txt', 'utf8'));",
            "console.log('STAGED=' + fs.readFileSync('staged.txt', 'utf8'));",
            "console.log('SCRATCH=' + fs.existsSync('scratch.txt'));",
            'process.exit(0);',
            '});',
            'process.stdin.resume();',
          ].join(' '),
        ),
        auto: true,
        autoBranch: branch,
      });
      writeFileSync(join(repo, 'source.txt'), 'release-v2');
      gitIn('add', 'source.txt');
      gitIn('commit', '-qm', 'Commit release');
      const commit = gitIn('rev-parse', 'HEAD');
      if (initiallyDirty) writeFileSync(join(repo, 'source.txt'), 'unsaved-before-deploy');

      const d = (await t.ctx.deploys.check(id))!;
      expect(d).toMatchObject({ trigger: 'auto', branch, commit, dirty: false });
      // Edit the checkout while deployment is waiting for input to read its source.
      writeFileSync(join(repo, 'source.txt'), 'working-copy-edit');
      writeFileSync(join(repo, 'staged.txt'), 'staged-edit');
      gitIn('add', 'staged.txt');
      writeFileSync(join(repo, 'scratch.txt'), 'untracked-edit');
      const checkoutState = gitIn('status', '--porcelain');
      t.ctx.terminals.write(d.terminalId!, 'continue\r');

      expect(await settled(d.id)).toBe('success');
      const log = t.ctx.deploys.log(d.id).log;
      expect(log).toContain('SOURCE=release-v2');
      expect(log).toContain('STAGED=committed-stage');
      expect(log).toContain('SCRATCH=false');
      expect(readFileSync(join(repo, 'source.txt'), 'utf8')).toBe('working-copy-edit');
      expect(gitIn('show', ':staged.txt')).toBe('staged-edit');
      expect(gitIn('status', '--porcelain')).toBe(checkoutState);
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
