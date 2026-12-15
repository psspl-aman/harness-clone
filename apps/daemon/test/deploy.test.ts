import { checkPrivateKey, type DeployOverviewDto, type DeploymentDto } from '@ai-harness/shared';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deployCommand, deployDefaults, findDeployUrl } from '../src/services/deploy-service';
import { createTestApp, GIT_ID, tempDir, type TestApp } from './helpers';

const BINS = { vercel: 'vercel', firebase: 'npx --yes firebase-tools@latest' };
const NODE = JSON.stringify(process.execPath);
/** A cross-platform one-liner: `node -e "<js>"`. */
const node = (js: string) => `${NODE} -e "${js}"`;
/** A stand-in OpenSSH private key (the real format's header; `cipher` none = no passphrase). */
const fakeKey = (cipher = 'none') => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(cipher.length);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    len,
    Buffer.from(cipher),
    Buffer.alloc(24),
  ]);
  const kind = 'OPENSSH ' + 'PRIVATE KEY'; // gforge:allow — a fake key for tests
  return `-----BEGIN ${kind}-----\n${body.toString('base64')}\n-----END ${kind}-----`;
};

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

  it('builds SSH deploys: upload, pull on the server, a key file, Windows quoting', () => {
    const commands = { build: 'npm run build' };
    const ssh = {
      ...deployDefaults({ commands, isFlutter: false, defaultBranch: 'main' }).ssh,
      sshHost: 'example.com',
      sshUser: 'deploy',
      sshPath: '/var/www/app',
      sshCommand: 'pm2 restart "app" && echo $HOME',
    };
    const base =
      'ssh -p 22 -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20';
    expect(deployCommand(ssh, commands, BINS, { archiveFile: 'upload.tar.gz' })).toBe(
      `tar -czf "upload.tar.gz" --exclude=.git --exclude=node_modules --exclude=.env* --exclude=.dart_tool -C "." . && ${base} deploy@example.com "mkdir -p '/var/www/app' && tar -xzf - -C '/var/www/app' && cd '/var/www/app' && pm2 restart \\"app\\" && echo \\$HOME" < "upload.tar.gz"`,
    );
    // Windows (cmd.exe): only the double quotes need escaping.
    expect(deployCommand(ssh, commands, BINS, { windows: true })).toContain(
      `pm2 restart \\"app\\" && echo $HOME"`,
    );
    const windowsArchive = 'C:\\Deploy files\\upload.tar.gz';
    const windowsCommand = deployCommand(ssh, commands, BINS, {
      windows: true,
      archiveFile: windowsArchive,
    });
    expect(windowsCommand).toContain(`tar -czf "${windowsArchive}"`);
    expect(windowsCommand).toContain(`. && ${base}`);
    expect(windowsCommand).toContain(`< "${windowsArchive}"`);
    const pull = {
      ...ssh,
      sshStrategy: 'pull' as const,
      sshPath: '~/apps/shop',
      sshCommand: null,
      sshPort: 2222,
    };
    expect(deployCommand(pull, commands, BINS, { keyFile: '/keys/k1' })).toBe(
      `git push origin HEAD:refs/heads/main && ssh -p 2222 -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -i "/keys/k1" -o IdentitiesOnly=yes deploy@example.com "cd ~/'apps/shop' && git pull --ff-only origin main"`,
    );
    // A saved password / passphrase: ssh may ask once (answered by the askpass helper).
    const byPassword = deployCommand({ ...ssh, sshAuth: 'password' }, commands, BINS, {
      keyFile: '/keys/k1',
      askpass: true,
    });
    expect(byPassword).toContain(
      'ssh -p 22 -o BatchMode=no -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -o NumberOfPasswordPrompts=1 -o PreferredAuthentications=keyboard-interactive,password -o PubkeyAuthentication=no deploy@example.com',
    );
    expect(byPassword).not.toContain('/keys/k1');
    expect(deployCommand(pull, commands, BINS, { keyFile: '/keys/k1', askpass: true })).toContain(
      '-o BatchMode=no -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -o NumberOfPasswordPrompts=1 -i "/keys/k1" -o IdentitiesOnly=yes',
    );
    expect(() => deployCommand({ ...ssh, sshHost: null }, commands, BINS)).toThrow(/server/);
    expect(() => deployCommand({ ...ssh, sshPath: null }, commands, BINS)).toThrow(/folder/);
  });

  it('checks private keys: public keys, PuTTY keys, passphrases', () => {
    expect(checkPrivateKey(fakeKey())).toEqual({ error: null, encrypted: false });
    expect(checkPrivateKey(fakeKey('aes256-ctr'))).toEqual({ error: null, encrypted: true });
    const pem = 'RSA ' + 'PRIVATE KEY'; // gforge:allow — fake
    expect(
      checkPrivateKey(`-----BEGIN ${pem}-----\nProc-Type: 4,ENCRYPTED\nabc\n-----END ${pem}-----`)
        .encrypted,
    ).toBe(true);
    expect(checkPrivateKey(`-----BEGIN ${pem}-----\nabc\n-----END ${pem}-----`).error).toBeNull();
    expect(checkPrivateKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA me@laptop').error).toMatch(
      /public key/,
    );
    expect(checkPrivateKey('PuTTY-User-Key-File-3: ssh-ed25519\n').error).toMatch(/PuTTYgen/);
    expect(checkPrivateKey('hello').error).toMatch(/Not a private key/);
  });

  it('a pipeline deploy pushes to the branch the pipeline runs on', () => {
    const d = deployDefaults({
      commands: {},
      isFlutter: false,
      pipelines: [
        {
          path: '.github/workflows/deploy.yml',
          kind: 'github-actions',
          label: 'GitHub Actions',
          name: 'Deploy',
          branches: ['release'],
          manual: false,
          deploys: true,
          runsOnPush: true,
          error: null,
        },
      ],
    }).pipeline;
    expect(d).toMatchObject({ pipelineFile: '.github/workflows/deploy.yml', gitBranch: 'release' });
    expect(deployCommand(d, {}, BINS)).toBe('git push origin HEAD:refs/heads/release');
    const commit = 'a'.repeat(40);
    expect(deployCommand(d, {}, BINS, { commit })).toBe(
      `git push origin ${commit}:refs/heads/release`,
    );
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

  let apps = 0;
  const start = async (opts: Parameters<typeof createTestApp>[1] = {}) => {
    t = await createTestApp({}, { orchestrator: { autoStart: false }, ...opts });
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Deploy App',
        location: { kind: 'local', parentDir: root, folderName: `app${++apps}` },
      },
    });
    id = res.json().id;
    repo = res.json().localPath;
  };
  beforeEach(async () => {
    root = tempDir('af-deploy-');
    await start();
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
  it('ssh target uploads the files and runs the command on the server, with a saved key', async () => {
    const bin = tempDir('af-fakessh-');
    const server = tempDir('af-server-');
    const PATH = process.env.PATH;
    // A stand-in for ssh: notes the key it was given, then runs the remote command right here.
    writeFileSync(
      join(bin, 'ssh'),
      '#!/bin/sh\nkey=""\nwhile [ $# -gt 1 ]; do\n  if [ "$1" = "-i" ]; then key="$2"; fi\n  shift\ndone\n' +
        'if [ -n "$key" ] && grep -q BEGIN "$key"; then echo "key ok"; fi\nexec sh -c "$1"\n',
    );
    chmodSync(join(bin, 'ssh'), 0o755);
    process.env.PATH = `${bin}:${PATH}`;
    try {
      writeFileSync(join(repo, 'index.html'), '<h1>hi</h1>');
      writeFileSync(join(repo, '.env'), 'SECRET=local'); // gforge:allow — not a secret
      mkdirSync(join(repo, 'node_modules', 'left-pad'), { recursive: true });
      writeFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), '');
      const key = fakeKey();
      const saved = await configure({
        target: 'ssh',
        sshHost: 'example.test',
        sshUser: 'deploy',
        sshPath: server,
        sshCommand: 'echo restarted > restarted.txt',
        token: key,
      });
      expect(saved.statusCode).toBe(200);
      expect((saved.json() as DeployOverviewDto).config?.commandPreview).toContain(
        '-i "<saved key>"',
      );
      const d = await deploy();
      expect(await settled(d.id)).toBe('success');
      expect(readFileSync(join(server, 'index.html'), 'utf8')).toBe('<h1>hi</h1>');
      expect(existsSync(join(server, 'restarted.txt'))).toBe(true);
      // Never uploaded: dependencies, git data, local secrets.
      expect(existsSync(join(server, 'node_modules'))).toBe(false);
      expect(existsSync(join(server, '.git'))).toBe(false);
      expect(existsSync(join(server, '.env'))).toBe(false);
      expect(t.ctx.deploys.log(d.id).log).toContain('key ok');
      // The key file only exists during the deploy.
      expect(
        readdirSync(join(t.home, 'deploys', id)).filter(
          (f) => f.startsWith('ssh-key') || f.endsWith('.tar.gz'),
        ),
      ).toEqual([]);

      await configure({
        target: 'ssh',
        sshHost: 'example.test',
        sshUser: 'deploy',
        sshPath: server,
        sshCommand: node('console.log(123); setTimeout(() => {}, 30000)'),
      });
      const cancelled = await deploy();
      const deadline = Date.now() + 5_000;
      while (!t.ctx.deploys.log(cancelled.id).log.includes('123')) {
        if (Date.now() > deadline) throw new Error('SSH command did not start');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(readdirSync(join(t.home, 'deploys', id)).some((f) => f.endsWith('.tar.gz'))).toBe(
        true,
      );
      await t.app.inject({
        method: 'POST',
        url: `/api/projects/${id}/deploy/${cancelled.id}/cancel`,
      });
      expect(await settled(cancelled.id)).toBe('cancelled');
      expect(
        readdirSync(join(t.home, 'deploys', id)).filter(
          (f) => f.startsWith('ssh-key') || f.endsWith('.tar.gz'),
        ),
      ).toEqual([]);

      // A failed archive must stop before the remote command can restart the app.
      rmSync(join(server, 'restarted.txt'));
      await configure({
        target: 'ssh',
        sshHost: 'example.test',
        sshUser: 'deploy',
        sshPath: server,
        sshCommand: 'echo restarted > restarted.txt',
        dir: 'missing-build-output',
      });
      const failed = await deploy();
      expect(await settled(failed.id)).toBe('failed');
      expect(t.ctx.deploys.log(failed.id).log).toContain('missing-build-output');
      expect(existsSync(join(server, 'restarted.txt'))).toBe(false);
      expect(
        readdirSync(join(t.home, 'deploys', id)).filter(
          (f) => f.startsWith('ssh-key') || f.endsWith('.tar.gz'),
        ),
      ).toEqual([]);
    } finally {
      process.env.PATH = PATH;
      rmSync(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      rmSync(server, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it.skipIf(!existsSync('/usr/bin/ssh'))(
    'tests an SSH connection and explains failures',
    async () => {
      const r = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${id}/deploy/ssh/test`,
        payload: { sshHost: 'no-such-host.invalid', sshPath: '/srv/app' },
      });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ ok: false, message: 'Unknown host — check the server name.' });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'ssh target logs in with a saved password, answered only for ssh’s own prompt',
    async () => {
      const bin = tempDir('af-fakessh-');
      const server = tempDir('af-server-');
      const PATH = process.env.PATH;
      const password = `pa'ss "w$rd`; // gforge:allow — fake password for the test
      // A stand-in for ssh: asks for the password like ssh does (via SSH_ASKPASS), checks git's
      // https prompt gets nothing, then runs the remote command here.
      writeFileSync(join(bin, 'expected'), password);
      writeFileSync(
        join(bin, 'ssh'),
        '#!/bin/sh\n' +
          `pw=$("$SSH_ASKPASS" "deploy@example.test's password: ")\n` + // gforge:allow — not a secret
          `if [ "$pw" = "$(cat '${join(bin, 'expected')}')" ]; then echo "password ok"; fi\n` +
          `if "$SSH_ASKPASS" "Password for 'https://me@github.com': " >/dev/null; then echo leaked; fi\n` +
          'case "$*" in *PubkeyAuthentication=no*) echo "no key";; esac\n' +
          'while [ $# -gt 1 ]; do shift; done\nexec sh -c "$1"\n',
      );
      chmodSync(join(bin, 'ssh'), 0o755);
      process.env.PATH = `${bin}:${PATH}`;
      try {
        writeFileSync(join(repo, 'index.html'), '<h1>pw</h1>');
        const base = {
          target: 'ssh',
          sshHost: 'example.test',
          sshUser: 'deploy',
          sshPath: server,
          sshAuth: 'password',
        };
        const missing = await configure(base);
        expect(missing.statusCode).toBe(400);
        expect(missing.json().error.message).toMatch(/password/);
        const saved = await configure({ ...base, password });
        expect(saved.statusCode).toBe(200);
        const o = saved.json() as DeployOverviewDto;
        expect(o.config?.hasPassword).toBe(true);
        expect(JSON.stringify(o)).not.toContain(password);
        const d = await deploy();
        expect(await settled(d.id)).toBe('success');
        const log = t.ctx.deploys.log(d.id).log;
        expect(log).toContain('password ok');
        expect(log).toContain('no key');
        expect(log).not.toContain('leaked');
        expect(log).not.toContain(password);
        expect(readFileSync(join(server, 'index.html'), 'utf8')).toBe('<h1>pw</h1>');

        // A key protected by a passphrase needs one; with it, the key is used.
        const locked = await configure({
          ...base,
          sshAuth: 'key',
          token: fakeKey('aes256-ctr'),
          password: null,
        });
        expect(locked.statusCode).toBe(400);
        expect(locked.json().error.message).toMatch(/passphrase/);
        const bad = await configure({
          ...base,
          sshAuth: 'key',
          token: 'ssh-ed25519 AAAAC3Nz me@pc', // gforge:allow — not a secret
        });
        expect(bad.json().error.message).toMatch(/public key/);
        const ok = await configure({
          ...base,
          sshAuth: 'key',
          token: fakeKey('aes256-ctr'),
          password: 'unlock', // gforge:allow — not a secret
        });
        expect(ok.statusCode).toBe(200);
        expect((ok.json() as DeployOverviewDto).config?.commandPreview).toContain(
          '-o BatchMode=no -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -o NumberOfPasswordPrompts=1 -i "<saved key>"',
        );
      } finally {
        process.env.PATH = PATH;
        rmSync(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        rmSync(server, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
  );

  it('ssh target needs a server and a folder', async () => {
    const r = await configure({ target: 'ssh', sshHost: 'example.test' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('folder');
  });

  it.each(['success', 'failure'] as const)(
    'pipeline target validates the pushed commit and follows its branch (%s)',
    async (conclusion) => {
      const calls: string[] = [];
      const runs = [
        [],
        [{ status: 'in_progress', conclusion: null }],
        [{ status: 'completed', conclusion }],
      ];
      const fetch = async (input: string | URL | Request): Promise<Response> => {
        const url = String(input instanceof Request ? input.url : input);
        calls.push(url);
        const step = runs[Math.min(calls.length - 1, runs.length - 1)]!;
        return new Response(
          JSON.stringify({
            total_count: step.length,
            workflow_runs: [
              {
                name: 'Deploy',
                path: '.github/workflows/deploy.yml',
                run_number: 99,
                head_branch: 'another-branch',
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                html_url: 'https://github.com/acme/shop/actions/runs/99',
              },
              {
                name: 'Deploy',
                path: '.github/workflows/deploy.yml',
                run_number: 100,
                head_branch: 'main',
                event: 'pull_request',
                status: 'completed',
                conclusion: 'success',
                html_url: 'https://github.com/acme/shop/actions/runs/100',
              },
              ...step.map((r) => ({
                ...r,
                name: 'Deploy',
                path: '.github/workflows/deploy.yml',
                run_number: 7,
                head_branch: 'main',
                event: 'push',
                html_url: 'https://github.com/acme/shop/actions/runs/1',
              })),
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };
      await t.cleanup();
      await start({
        github: { fetch: fetch as typeof globalThis.fetch },
        deploy: { follow: { everyMs: 30, noRunMs: 5_000, timeoutMs: 10_000 } },
      });
      t.ctx.secrets.set('github.token', 'test-github-token-value');
      const bare = tempDir('af-remote-');
      try {
        execFileSync('git', ['init', '-q', '--bare', bare]);
        mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
        const wf = join(repo, '.github', 'workflows', 'deploy.yml');
        writeFileSync(
          wf,
          'name: Deploy\non:\n  push:\n    branches: [main]\njobs:\n  d:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./deploy.sh\n',
        );
        gitIn('add', '.');
        gitIn('commit', '-q', '-m', 'Add deploy workflow');
        // Fetch URL on GitHub (to follow the run); pushes go to a local bare repo.
        gitIn('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
        gitIn('config', 'remote.origin.pushurl', bare);

        const o = await overview();
        expect(o.suggested).toBe('pipeline');
        expect(o.pipelines[0]).toMatchObject({
          path: '.github/workflows/deploy.yml',
          branches: ['main'],
        });
        const saved = await configure({ target: 'pipeline', gitBranch: 'main' });
        expect((saved.json() as DeployOverviewDto).config).toMatchObject({
          pipelineFile: '.github/workflows/deploy.yml',
          commandPreview: 'git push origin HEAD:refs/heads/main',
        });

        // A local repair must not let a malformed committed workflow reach the remote.
        writeFileSync(wf, 'on:\n  push:\n branches: [main]\n  x: [\n');
        gitIn('add', '.github/workflows/deploy.yml');
        gitIn('commit', '-qm', 'Break committed workflow');
        writeFileSync(wf, gitIn('show', 'HEAD^:.github/workflows/deploy.yml') + '\n');
        const refused = await t.app.inject({ method: 'POST', url: `/api/projects/${id}/deploy` });
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error.message).toMatch(
          /Fix \.github\/workflows\/deploy\.yml first — Line \d+/,
        );
        gitIn('add', '.github/workflows/deploy.yml');
        gitIn('commit', '-qm', 'Repair committed workflow');
        // Validation and following use the committed workflow even with a broken local edit.
        writeFileSync(wf, 'on: [\n');

        const d = await deploy();
        expect(await settled(d.id)).toBe(conclusion === 'success' ? 'success' : 'failed');
        const [latest] = (await overview()).deployments;
        expect(latest!.pipelineRun).toMatchObject({
          name: 'Deploy',
          number: 7,
          conclusion,
        });
        expect(d.command).toBe(`git push origin ${d.commit}:refs/heads/main`);
        expect(
          execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8' }).trim(),
        ).toBe(gitIn('rev-parse', 'HEAD'));
        expect(calls[0]).toContain(
          `/repos/acme/shop/actions/runs?head_sha=${gitIn('rev-parse', 'HEAD')}`,
        );
        expect(new URL(calls[0]!).searchParams.get('branch')).toBe('main');
        expect(new URL(calls[0]!).searchParams.get('event')).toBe('push');
        expect(t.ctx.deploys.log(d.id).log).toContain(`Deploy #7: ${conclusion}`);
      } finally {
        rmSync(bare, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
  );

  it('keeps the validated commit and pipeline settings when they change during the build', async () => {
    const calls: string[] = [];
    await t.cleanup();
    await start({
      github: {
        fetch: async (input) => {
          calls.push(String(input instanceof Request ? input.url : input));
          return new Response(
            JSON.stringify({
              workflow_runs: [
                {
                  name: 'Deploy',
                  path: '.github/workflows/deploy.yml',
                  run_number: 8,
                  head_branch: 'production',
                  event: 'push',
                  status: 'completed',
                  conclusion: 'success',
                  html_url: 'https://github.com/acme/shop/actions/runs/8',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
      deploy: { follow: { everyMs: 30, noRunMs: 5_000, timeoutMs: 10_000 } },
    });
    t.ctx.secrets.set('github.token', 'test-github-token-value');
    const remote = tempDir('af-remote-');
    try {
      execFileSync('git', ['init', '-q', '--bare', remote]);
      gitIn('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
      gitIn('config', 'remote.origin.pushurl', remote);
      mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
      const workflow = '.github/workflows/deploy.yml';
      writeFileSync(join(repo, workflow), 'name: Deploy\non: push\njobs: {}\n');
      gitIn('add', workflow);
      gitIn('commit', '-qm', 'Add valid pipeline');
      const commit = gitIn('rev-parse', 'HEAD');
      writeFileSync(
        join(repo, 'advance-build.cjs'),
        [
          "const fs = require('node:fs');",
          "const { execFileSync } = require('node:child_process');",
          `fs.writeFileSync(${JSON.stringify(workflow)}, 'on: [\\n');`,
          `execFileSync('git', ${JSON.stringify([...GIT_ID, 'add', workflow])});`,
          `execFileSync('git', ${JSON.stringify([...GIT_ID, 'commit', '-qm', 'Build advances HEAD'])});`,
          "console.log('BUILD_READY');",
          "process.stdin.once('data', () => process.exit(0));",
          'process.stdin.resume();',
        ].join('\n'),
      );
      const updated = await t.app.inject({
        method: 'PATCH',
        url: `/api/projects/${id}`,
        payload: { commands: { build: `${NODE} advance-build.cjs` } },
      });
      expect(updated.statusCode).toBe(200);
      const configured = await configure({
        target: 'pipeline',
        gitBranch: 'production',
        runBuild: true,
      });
      expect(configured.statusCode).toBe(200);
      const deployment = await deploy();
      const deadline = Date.now() + 5_000;
      while (!t.ctx.deploys.log(deployment.id).log.includes('BUILD_READY')) {
        if (Date.now() > deadline) throw new Error('Build did not advance HEAD');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(gitIn('rev-parse', 'HEAD')).not.toBe(commit);
      // The active deployment keeps following its original pipeline after a config edit.
      const changed = await configure({ target: 'custom', command: node('process.exit(0)') });
      expect(changed.statusCode).toBe(200);
      t.ctx.terminals.write(deployment.terminalId!, 'continue\r');
      expect(await settled(deployment.id)).toBe('success');
      expect((await overview()).deployments[0]!.pipelineRun?.number).toBe(8);
      expect(
        execFileSync('git', ['rev-parse', 'production'], { cwd: remote, encoding: 'utf8' }).trim(),
      ).toBe(commit);
      expect(new URL(calls[0]!).searchParams.get('head_sha')).toBe(commit);
      expect(new URL(calls[0]!).searchParams.get('branch')).toBe('production');
    } finally {
      rmSync(remote, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('validates an automatic pipeline deployment on its watched branch', async () => {
    const remote = tempDir('af-remote-');
    try {
      execFileSync('git', ['init', '-q', '--bare', remote]);
      gitIn('remote', 'add', 'origin', remote);
      mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
      const workflow = join(repo, '.github', 'workflows', 'deploy.yml');
      writeFileSync(workflow, 'name: Deploy\non: push\njobs: {}\n');
      gitIn('add', '.github/workflows/deploy.yml');
      gitIn('commit', '-qm', 'Add valid workflow');
      const current = gitIn('branch', '--show-current');
      gitIn('branch', 'release');
      const saved = await configure({
        target: 'pipeline',
        gitBranch: 'production',
        auto: true,
        autoBranch: 'release',
      });
      expect(saved.statusCode).toBe(200);
      gitIn('checkout', '-q', 'release');
      writeFileSync(workflow, 'on: [\n');
      gitIn('add', '.github/workflows/deploy.yml');
      gitIn('commit', '-qm', 'Break release workflow');
      gitIn('checkout', '-q', current);

      const deployment = await t.ctx.deploys.check(id);
      expect(deployment).toMatchObject({ status: 'failed', trigger: 'auto', branch: 'release' });
      expect(deployment!.error).toContain('Fix .github/workflows/deploy.yml first');
      expect(
        execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/heads'], {
          cwd: remote,
          encoding: 'utf8',
        }).trim(),
      ).toBe('');
    } finally {
      rmSync(remote, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
