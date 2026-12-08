import type { MobileProjectInfo, OnboardingReport } from '@ai-harness/shared';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryEntries } from '../src/db/schema';
import { deriveIsFlutter } from '../src/services/projects';
import {
  createTestApp,
  GIT_ID,
  installFakeEngine,
  tempDir,
  writeTree,
  type TestApp,
} from './helpers';

let t: TestApp;
let root: string;
beforeEach(async () => {
  t = await createTestApp();
  root = tempDir();
});
afterEach(async () => {
  await t.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const post = (payload: object) => t.app.inject({ method: 'POST', url: '/api/projects', payload });
const gitOut = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const settle = (id: string) => t.ctx.projects.runOnboarding(id);

describe('create from scratch (local)', () => {
  it('creates the folder, initialises git with a safe .gitignore and stores the requirement', async () => {
    await installFakeEngine(t, 'codex');
    const events: string[] = [];
    t.ctx.bus.subscribe((e) => events.push(e.type));
    const res = await post({
      mode: 'scratch',
      name: 'Todo App',
      location: { kind: 'local', parentDir: root, folderName: 'todo-app' },
      stackPreferences: 'Next.js + SQLite',
      roleEngines: { reviewer: 'codex' },
      initialRequirement: 'Build a todo app with tags',
    });
    expect(res.statusCode).toBe(201);
    const p = res.json();
    const dir = join(root, 'todo-app');
    expect(p).toMatchObject({
      name: 'Todo App',
      slug: 'todo-app',
      origin: 'scratch',
      source: 'local',
      localPath: dir,
      defaultBranch: 'main',
      stackPreferences: 'Next.js + SQLite',
      roleEngines: { reviewer: 'codex' },
    });
    expect(gitOut(dir, 'log', '--oneline')).toMatch(/initialize project/);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.env');
    await settle(p.id);
    const detail = (await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}` })).json();
    expect(detail.onboardingStatus).toBe('done');
    expect(detail.onboardingReport.git.isRepo).toBe(true);
    const reqs = (
      await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}/requirements` })
    ).json();
    expect(reqs).toMatchObject([
      { author: 'user', content: 'Build a todo app with tags', intent: 'generate_plan' },
    ]);
    expect(events).toEqual(
      expect.arrayContaining(['project.created', 'project.onboarding', 'project.updated']),
    );
  });

  it('rejects duplicates, non-empty folders and bad input', async () => {
    const body = {
      mode: 'scratch',
      name: 'A',
      location: { kind: 'local', parentDir: root, folderName: 'a' },
    };
    expect((await post(body)).statusCode).toBe(201);
    const dup = await post(body);
    expect(dup.statusCode).toBe(409);
    writeTree(root, { 'b/x.txt': 'x' });
    expect(
      (await post({ ...body, location: { ...body.location, folderName: 'b' } })).json().error
        .message,
    ).toMatch(/not empty/);
    expect(
      (await post({ ...body, location: { ...body.location, folderName: '../evil' } })).statusCode,
    ).toBe(400);
    expect((await post({ mode: 'scratch', name: '', location: body.location })).statusCode).toBe(
      400,
    );
  });

  it('gives each project a unique slug', async () => {
    const mk = (folderName: string) =>
      post({
        mode: 'scratch',
        name: 'Same Name',
        location: { kind: 'local', parentDir: root, folderName },
      });
    expect((await mk('one')).json().slug).toBe('same-name');
    expect((await mk('two')).json().slug).toBe('same-name-2');
  });
});

describe('attach existing (local)', () => {
  it('initialises git without committing secrets, analyses and writes project memory', async () => {
    const dir = join(root, 'legacy');
    writeTree(dir, {
      'package.json': JSON.stringify({
        scripts: { dev: 'vite', test: 'vitest' },
        devDependencies: { vite: '7' },
      }),
      'package-lock.json': '{}',
      'src/main.js': 'console.log(1)',
      '.env': 'API_KEY=topsecret', // gforge:allow — fake fixture
      '.env.production': 'API_KEY=prodsecret', // gforge:allow — fake fixture
      'certs/server.pem': 'PRIVATE',
    });
    const res = await post({
      mode: 'existing',
      location: { kind: 'local', path: dir, initGit: true },
    });
    expect(res.statusCode).toBe(201);
    const p = res.json();
    expect(p.name).toBe('legacy');
    const tracked = gitOut(dir, 'ls-files').split('\n');
    expect(tracked).toEqual(expect.arrayContaining(['package.json', 'src/main.js', '.gitignore']));
    expect(tracked).not.toContain('.env');
    expect(tracked).not.toContain('.env.production');
    expect(tracked).not.toContain('certs/server.pem');

    await settle(p.id);
    const d = (await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}` })).json();
    expect(d.commands).toMatchObject({
      install: 'npm ci',
      run: 'npm run dev',
      test: 'npm test',
    });
    expect(d.stack).toContain('Vite');
    expect(d.onboardingReport.envFiles).toEqual(['.env', '.env.production']);
    const mem = t.ctx.db
      .select()
      .from(memoryEntries)
      .where(eq(memoryEntries.projectId, p.id))
      .all();
    expect(mem.map((m) => m.kind)).toEqual(
      expect.arrayContaining(['stack', 'command', 'architecture', 'pitfall']),
    );
    expect(JSON.stringify(mem)).not.toContain('topsecret');
  });

  it('keeps user-edited commands when re-analysing and leaves files on delete', async () => {
    const dir = join(root, 'svc');
    writeTree(dir, { 'go.mod': 'module svc\n', 'main.go': 'package main' });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', [...GIT_ID, 'add', '-A'], { cwd: dir });
    execFileSync('git', [...GIT_ID, 'commit', '-qm', 'init'], { cwd: dir });
    const p = (
      await post({ mode: 'existing', name: 'Service', location: { kind: 'local', path: dir } })
    ).json();
    await settle(p.id);
    const upd = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${p.id}`,
      payload: { commands: { run: 'air', lint: '' } },
    });
    expect(upd.json().commands).toMatchObject({ run: 'air', lint: null, test: 'go test ./...' });
    expect(
      (await t.app.inject({ method: 'POST', url: `/api/projects/${p.id}/analyze` })).statusCode,
    ).toBe(202);
    await settle(p.id);
    const after = (await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}` })).json();
    expect(after.commands.run).toBe('air');
    expect(after.commands.lint).toBe('go vet ./...'); // cleared → refilled from detection
    const mem = t.ctx.db
      .select()
      .from(memoryEntries)
      .where(eq(memoryEntries.projectId, p.id))
      .all();
    expect(mem.filter((m) => m.kind === 'stack')).toHaveLength(1); // replaced, not duplicated

    expect(
      (await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}` })).statusCode,
    ).toBe(204);
    expect(existsSync(join(dir, 'main.go'))).toBe(true);
    expect((await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}` })).statusCode).toBe(
      404,
    );
  });

  it('requires git (or permission to initialise it)', async () => {
    const dir = join(root, 'nogit');
    writeTree(dir, { 'a.txt': 'x' });
    const res = await post({
      mode: 'existing',
      location: { kind: 'local', path: dir, initGit: false },
    });
    expect(res.statusCode).toBe(400);
    expect(existsSync(join(dir, '.git'))).toBe(false);
  });

  it('serves a static site (index.html, no run command) and blocks path traversal', async () => {
    const p = (
      await post({
        mode: 'scratch',
        name: 'Site',
        location: { kind: 'local', parentDir: root, folderName: 'site' },
      })
    ).json();
    const dir = join(root, 'site');
    writeTree(dir, {
      'index.html': '<h1>Tip Splitter</h1>',
      'css/app.css': 'body{color:red}',
    });
    const detail = (await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}` })).json();
    expect(detail.hasStaticSite).toBe(true);

    const home = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}/site/` });
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toContain('text/html');
    expect(home.body).toContain('Tip Splitter');

    const css = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${p.id}/site/css/app.css`,
    });
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toContain('text/css');

    // A real file just outside the project root must not be reachable by traversal.
    writeTree(root, { 'secret.txt': 'TOP SECRET' });
    const escape = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${p.id}/site/..%2fsecret.txt`,
    });
    expect(escape.statusCode).toBe(404);
  });

  it('stores per-project pipeline overrides and fallback engines', async () => {
    await installFakeEngine(t, 'codex');
    const p = (
      await post({
        mode: 'scratch',
        name: 'Y',
        location: { kind: 'local', parentDir: root, folderName: 'y' },
      })
    ).json();
    expect(p.pipeline).toMatchObject({
      maxConcurrentTasks: null,
      fallbackEnabled: false,
      engineFallback: {},
      paused: false,
    });
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${p.id}`,
      payload: {
        pipeline: {
          maxFixLoops: 1,
          mergeStrategy: 'pull_request',
          fallbackEnabled: true,
          engineFallback: { 'claude-code': 'codex' },
        },
      },
    });
    expect(res.json().pipeline).toMatchObject({
      maxFixLoops: 1,
      mergeStrategy: 'pull_request',
      fallbackEnabled: true,
      engineFallback: { 'claude-code': 'codex' },
    });
    const cleared = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${p.id}`,
      payload: { pipeline: { maxFixLoops: null } },
    });
    expect(cleared.json().pipeline.maxFixLoops).toBeNull();
    expect(
      (
        await t.app.inject({
          method: 'PATCH',
          url: `/api/projects/${p.id}`,
          payload: { pipeline: { maxFixLoops: 99 } },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('rejects updates with unknown fields', async () => {
    const p = (
      await post({
        mode: 'scratch',
        name: 'X',
        location: { kind: 'local', parentDir: root, folderName: 'x' },
      })
    ).json();
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${p.id}`,
      payload: { localPath: '/etc' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('attach existing — rebuild as a new codebase', () => {
  /** A committed repo on main with some old code. */
  function legacyRepo(): string {
    const dir = join(root, 'shop');
    writeTree(dir, {
      'package.json': JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '7' } }),
      'src/cart.js': 'export const total = () => 0;\n',
    });
    execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd: dir });
    execFileSync('git', [...GIT_ID, 'add', '-A'], { cwd: dir });
    execFileSync('git', [...GIT_ID, 'commit', '-qm', 'old code'], { cwd: dir });
    return dir;
  }
  const rebuild = (dir: string, approach: object) =>
    post({ mode: 'existing', location: { kind: 'local', path: dir }, approach });

  it('starts an empty branch, keeps the old code on main and plans the requirement', async () => {
    const dir = legacyRepo();
    const oldCommit = gitOut(dir, 'rev-parse', 'HEAD');
    const res = await rebuild(dir, {
      kind: 'rebuild',
      legacyAccess: 'reference',
      stackPreferences: 'Next.js',
      initialRequirement: 'Rebuild the shop in Next.js',
    });
    expect(res.statusCode).toBe(201);
    const p = res.json();
    expect(p).toMatchObject({
      origin: 'rebuild',
      defaultBranch: 'main',
      workingBranch: 'rebuild/main',
      stackPreferences: 'Next.js',
      legacy: { access: 'reference', branch: 'main', commit: oldCommit },
    });
    expect(p.legacy.report.frameworks).toContain('Vite');

    expect(gitOut(dir, 'branch', '--show-current')).toBe('rebuild/main');
    expect(gitOut(dir, 'ls-files')).toBe('.gitignore');
    expect(existsSync(join(dir, 'src/cart.js'))).toBe(false);
    expect(gitOut(dir, 'rev-parse', 'main')).toBe(oldCommit);
    // No shared history: the new branch is an orphan.
    expect(gitOut(dir, 'rev-list', '--count', 'rebuild/main')).toBe('1');

    await settle(p.id);
    const d = (await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}` })).json();
    // Onboarding sees the empty branch, so the old commands and stack never reach agents.
    expect(d.onboardingReport.notes.join(' ')).toMatch(/folder is empty/);
    expect(d.commands.run ?? null).toBeNull();
    expect(d.stack).not.toContain('Vite');
    const reqs = (
      await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}/requirements` })
    ).json();
    expect(reqs).toMatchObject([
      { content: 'Rebuild the shop in Next.js', intent: 'generate_plan' },
    ]);
  });

  it('stores no analysis when agents should ignore the old code, and honours the branch name', async () => {
    const dir = legacyRepo();
    const res = await rebuild(dir, { kind: 'rebuild', legacyAccess: 'ignore', branch: 'v2' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ workingBranch: 'v2', legacy: { access: 'ignore' } });
    expect(res.json().legacy).not.toHaveProperty('report');
    expect(gitOut(dir, 'branch', '--show-current')).toBe('v2');
  });

  it('refuses a dirty repository or an existing branch and leaves the repository as it was', async () => {
    const dir = legacyRepo();
    writeTree(dir, { 'notes.txt': 'untracked' });
    const dirty = await rebuild(dir, { kind: 'rebuild', legacyAccess: 'ignore' });
    expect(dirty.statusCode).toBe(409);
    expect(dirty.json().message ?? dirty.body).toMatch(/uncommitted or untracked/);
    rmSync(join(dir, 'notes.txt'));

    execFileSync('git', ['branch', 'rebuild/main'], { cwd: dir });
    const taken = await rebuild(dir, { kind: 'rebuild', legacyAccess: 'ignore' });
    expect(taken.statusCode).toBe(409);
    expect(gitOut(dir, 'branch', '--show-current')).toBe('main');
    expect(existsSync(join(dir, 'src/cart.js'))).toBe(true);
    expect(t.ctx.projects.listSummaries()).toHaveLength(0);
  });

  it('still extends the code when older clients send no approach', async () => {
    const dir = legacyRepo();
    const res = await post({ mode: 'existing', location: { kind: 'local', path: dir } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ origin: 'existing', workingBranch: 'main', legacy: null });
    expect(existsSync(join(dir, 'src/cart.js'))).toBe(true);
  });

  it('reports uncommitted changes in the folder check', async () => {
    const dir = legacyRepo();
    const check = (path: string) =>
      t.app
        .inject({
          method: 'GET',
          url: `/api/fs/check?path=${encodeURIComponent(path)}&mode=existing`,
        })
        .then((r) => r.json());
    expect((await check(dir)).hasUncommittedChanges).toBe(false);
    writeTree(dir, { 'notes.txt': 'untracked' });
    expect((await check(dir)).hasUncommittedChanges).toBe(true);
  });
});

describe('archive and restore', () => {
  const attach = async (path: string, name?: string) => {
    const res = await post({ mode: 'existing', name, location: { kind: 'local', path } });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  };
  const inject = (method: 'GET' | 'POST' | 'DELETE', url: string) => t.app.inject({ method, url });
  const names = async (url: string) =>
    (await inject('GET', url)).json().map((p: { name: string }) => p.name);

  it('hides an archived project from the dashboard, keeps its data and restores it', async () => {
    const dir = join(root, 'shop');
    writeTree(dir, { 'index.js': 'x' });
    const id = await attach(dir, 'Shop');
    await settle(id);
    const events: string[] = [];
    t.ctx.bus.subscribe((e) => events.push(e.type));

    const archived = await inject('POST', `/api/projects/${id}/archive`);
    expect(archived.statusCode).toBe(200);
    expect(archived.json().archivedAt).toEqual(expect.any(Number));
    expect(events).toContain('project.archived');
    expect(await names('/api/projects')).toEqual([]);
    expect(await names('/api/projects?archived=true')).toEqual(['Shop']);
    // Still readable, but it can't run anything.
    expect((await inject('GET', `/api/projects/${id}`)).json().name).toBe('Shop');
    const run = await inject('POST', `/api/projects/${id}/run/start`);
    expect(run.statusCode).toBe(409);
    expect(run.json().error.message).toMatch(/archived/);
    // Archiving twice is harmless.
    expect((await inject('POST', `/api/projects/${id}/archive`)).statusCode).toBe(200);

    const restored = await inject('POST', `/api/projects/${id}/restore`);
    expect(restored.statusCode).toBe(200);
    expect(restored.json().archivedAt).toBeNull();
    expect(await names('/api/projects')).toEqual(['Shop']);
    expect(await names('/api/projects?archived=true')).toEqual([]);
    expect(existsSync(join(dir, 'index.js'))).toBe(true);
  });

  it('points to Restore when the folder is archived, and can still delete for good', async () => {
    const dir = join(root, 'shop');
    writeTree(dir, { 'index.js': 'x' });
    const id = await attach(dir, 'Shop');
    await inject('POST', `/api/projects/${id}/archive`);
    const again = await post({ mode: 'existing', location: { kind: 'local', path: dir } });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.message).toMatch(/archived AI Harness project — restore it/);

    // Delete-forever still works for archived projects; the folder stays.
    const other = join(root, 'blog');
    writeTree(other, { 'index.js': 'x' });
    const blog = await attach(other, 'Blog');
    await inject('POST', `/api/projects/${blog}/archive`);
    expect((await inject('DELETE', `/api/projects/${blog}`)).statusCode).toBe(204);
    expect((await inject('GET', `/api/projects/${blog}`)).statusCode).toBe(404);
    expect(existsSync(join(other, 'index.js'))).toBe(true);
  });
});

describe('deriveIsFlutter', () => {
  const dirs: string[] = [];
  afterEach(() =>
    dirs
      .splice(0)
      .forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
  const mobileInfo = (overrides: Partial<MobileProjectInfo>): MobileProjectInfo => ({
    path: '.',
    framework: 'Flutter',
    projectType: 'app',
    targetPlatforms: [],
    targetPlatformsVerified: true,
    ...overrides,
  });
  const report = (mobileProjects: MobileProjectInfo[]): OnboardingReport =>
    ({ mobileProjects }) as OnboardingReport;

  it('is true for a root Flutter app', () => {
    expect(deriveIsFlutter(report([mobileInfo({ projectType: 'app' })]), '/does-not-matter')).toBe(
      true,
    );
  });

  it('is false for a root Flutter library — never made to look like a runnable app', () => {
    expect(
      deriveIsFlutter(report([mobileInfo({ projectType: 'library' })]), '/does-not-matter'),
    ).toBe(false);
  });

  it('is false for a non-Flutter root, even with an unrelated nested Flutter app', () => {
    const r = report([
      mobileInfo({ path: '.', framework: 'Android', projectType: 'app' }),
      mobileInfo({ path: 'mobile', framework: 'Flutter', projectType: 'app' }),
    ]);
    expect(deriveIsFlutter(r, '/does-not-matter')).toBe(false);
  });

  it('falls back to the live filesystem check when there is no mobileProjects metadata at all (backward compatibility)', () => {
    const dir = tempDir();
    dirs.push(dir);
    writeTree(dir, { 'pubspec.yaml': 'name: legacy\nflutter:\n  uses-material-design: true\n' });
    // No onboardingReport (e.g. a project onboarded before mobile detection existed).
    expect(deriveIsFlutter(null, dir)).toBe(true);
    expect(deriveIsFlutter(undefined, dir)).toBe(true);
    expect(deriveIsFlutter({ mobileProjects: undefined } as OnboardingReport, dir)).toBe(true);
  });

  it('falls back to false when there is no mobileProjects metadata and the project genuinely is not Flutter', () => {
    const dir = tempDir();
    dirs.push(dir);
    writeTree(dir, { 'index.js': 'console.log(1)' });
    expect(deriveIsFlutter(null, dir)).toBe(false);
  });
});
