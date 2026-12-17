import type { BrowserCheckDto, PipelineState } from '@ai-harness/shared';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkBefore,
  discardNewChanges,
  restoreSources,
} from '../src/services/orchestrator/before-check';
import {
  createBrowserChecker,
  launchBrowser,
  notAWebPage,
  type BrowserCheckInput,
  type CheckBrowser,
  type LaunchBrowser,
} from '../src/services/orchestrator/browser-check';
import { embedScreenshots, screenshotPath } from '../src/services/screenshots';
import { claudeStream, makeFakeCli, type FakeCli, type FakeResponse } from './fake-cli';
import { createTestApp, GIT_ID, tempDir, writeTree, type TestApp } from './helpers';

const dirs: string[] = [];
const scratch = (prefix = 'af-browser-') => {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const SERVER = `const fs = require('fs');
require('http').createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(fs.readFileSync('index.html')); })
  .listen(process.env.PORT, () => console.log('  Local: http://localhost:' + process.env.PORT + '/'));`;

/** A tiny app: serves `html` on $PORT and prints its URL like a dev server would. */
function app(html = '<h1>Tic tac toe</h1>'): BrowserCheckInput {
  const cwd = scratch();
  writeTree(cwd, { 'index.html': html, 'server.js': SERVER });
  return { cwd, command: 'node server.js', screenshotPath: join(cwd, 'out', 'shot.jpg') };
}

/** A browser that "loads" the page with the given answer and reports nothing wrong. */
const fakeBrowser =
  ({ status = 200, blank = false, type = 'text/html' } = {}): LaunchBrowser =>
  async (): Promise<CheckBrowser> => ({
    newPage: async () => ({
      on: () => {},
      goto: async () => ({ status: () => status, headers: () => ({ 'content-type': type }) }),
      waitForTimeout: async () => {},
      evaluate: async <T>() => blank as T,
      screenshot: async () => undefined,
    }),
    close: async () => {},
  });

const portClosed = (url: string) =>
  new Promise<boolean>((resolve) => {
    const s = connect({ port: Number(new URL(url).port), host: 'localhost' }, () => {
      s.destroy();
      resolve(false);
    });
    s.once('error', () => resolve(true));
  });

describe('browser check', () => {
  it('passes a page that loads, then stops the app', async () => {
    const r = await createBrowserChecker(fakeBrowser())(app());
    expect(r).toMatchObject({ status: 'passed', httpStatus: 200, errors: [], screenshot: true });
    expect(r.status !== 'skipped' && (await portClosed(r.url))).toBe(true);
  });

  it('fails on HTTP 5xx, a blank page and an app that crashes before serving', async () => {
    const a = app();
    expect(await createBrowserChecker(fakeBrowser({ status: 500 }))(a)).toMatchObject({
      status: 'failed',
      errors: ['The page answered HTTP 500.'],
    });
    expect(await createBrowserChecker(fakeBrowser({ blank: true }))(a)).toMatchObject({
      status: 'failed',
      errors: ['The page rendered nothing (blank body).'],
      screenshot: false,
    });
    const crashed = await createBrowserChecker(fakeBrowser())({
      ...a,
      command: 'node -e "console.error(\'Cannot find module express\'); process.exit(1)"',
    });
    expect(crashed.status === 'failed' && crashed.errors[0]).toMatch(
      /exited before serving.*express/s,
    );
  });

  it('skips what isn’t a web page, instead of failing it', async () => {
    const a = app();
    const check = (opts: Parameters<typeof fakeBrowser>[0], input = a) =>
      createBrowserChecker(fakeBrowser(opts))(input);
    expect(await check({ status: 404 })).toMatchObject({ status: 'skipped' });
    expect(await check({ type: 'application/json' })).toMatchObject({ status: 'skipped' });
    // A command-line tool, a port someone else holds, and an app that never opens a port.
    expect(await check({}, { ...a, command: 'node -e "1"' })).toMatchObject({ status: 'skipped' });
    expect(
      await check(
        {},
        {
          ...a,
          command:
            'node -e "console.error(\'Error: listen EADDRINUSE: :::3000\'); process.exit(1)"',
        },
      ),
    ).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/port/) });
    expect(
      await check(
        {},
        {
          ...a,
          command: 'node -e "setTimeout(() => {}, 20000)"',
          startTimeoutMs: 300,
        },
      ),
    ).toMatchObject({ status: 'skipped' });
    const none = await createBrowserChecker(async () => {
      throw new Error('Executable doesn’t exist');
    })(a);
    expect(none).toMatchObject({
      status: 'skipped',
      reason: expect.stringMatching(/Chrome or Edge.*playwright install/),
    });
  });

  it('knows which projects have no single web page', () => {
    const mobile = (path: string) => ({
      path,
      framework: 'Expo' as const,
      projectType: 'app' as const,
      targetPlatforms: [],
      targetPlatformsVerified: false,
    });
    expect(notAWebPage({ run: 'npm run dev' })).toBeNull();
    expect(notAWebPage({ run: 'npm run dev' }, [mobile('apps/mobile')])).toBeNull();
    expect(notAWebPage({ run: 'npm start' }, [mobile('.')])).toMatch(/mobile/);
    expect(notAWebPage({ run: 'flutter run' })).toMatch(/mobile/);
    expect(notAWebPage({ run: 'flutter run -d web-server' })).toBeNull();
    expect(notAWebPage({ run: 'npx expo start --web' }, [mobile('.')])).toBeNull();
    expect(
      notAWebPage({ run: 'npm start', services: [{ name: 'api', command: 'npm run api' }] }),
    ).toMatch(/several servers/);
  });

  it('catches an uncaught page error in a real headless browser', async (ctx) => {
    try {
      await (await launchBrowser()).close();
    } catch {
      ctx.skip(); // no browser on this machine
    }
    const a = app(
      '<h1>Board</h1><script>window.addEventListener("load", () => { throw new Error("board is undefined") })</script>',
    );
    const r = await createBrowserChecker()(a);
    expect(r.status).toBe('failed');
    expect(r.status === 'failed' && r.errors.join(' ')).toContain('board is undefined');
    expect(existsSync(a.screenshotPath)).toBe(true);
  }, 60_000);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' }).trim();
const commit = (cwd: string, files: Record<string, string>) => {
  writeTree(cwd, files);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'x');
  return git(cwd, 'rev-parse', 'HEAD');
};
const shot = (patch: Partial<Extract<BrowserCheckDto, { status: 'passed' | 'failed' }>> = {}) =>
  ({
    status: 'passed',
    url: 'http://localhost:1/',
    httpStatus: 200,
    errors: [],
    consoleErrors: [],
    screenshot: true,
    at: 1,
    ...patch,
  }) as BrowserCheckDto;

describe('before check', () => {
  let dir: string;
  beforeEach(() => {
    dir = scratch('af-before-');
    git(dir, 'init', '-q', '-b', 'main');
  });

  it('checks the old source files, then puts the task’s files back', async () => {
    const base = commit(dir, { 'index.html': 'old', 'gone.js': 'old', 'package.json': '{}' });
    rmSync(join(dir, 'gone.js'));
    commit(dir, { 'index.html': 'new', 'added.js': 'new', 'package.json': '{"v":2}' });
    const swaps: (string | null)[] = [];
    let seen: unknown;
    const r = await checkBefore(
      dir,
      base,
      async () => {
        seen = [
          readFileSync(join(dir, 'index.html'), 'utf8'),
          existsSync(join(dir, 'gone.js')),
          existsSync(join(dir, 'added.js')),
          readFileSync(join(dir, 'package.json'), 'utf8'),
        ];
        return shot();
      },
      (c) => swaps.push(c),
    );
    expect(seen).toEqual(['old', true, false, '{"v":2}']);
    expect(r).toMatchObject({ commit: base, screenshot: true, reason: null });
    expect(swaps).toEqual([base, null]);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('never fails: a check that throws becomes a reason, and the files are restored', async () => {
    const base = commit(dir, { 'index.html': 'old' });
    commit(dir, { 'index.html': 'new' });
    const r = await checkBefore(dir, base, async () => {
      throw new Error('boom');
    });
    expect(r).toMatchObject({ screenshot: false, reason: expect.stringContaining('boom') });
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('says why when there was no app, or the app didn’t change', async () => {
    const empty = commit(dir, { 'README.md': '# New', '.gitignore': 'x' });
    const never = async () => {
      throw new Error('should not run');
    };
    const withApp = commit(dir, { 'index.html': 'app' });
    expect((await checkBefore(dir, empty, never)).reason).toBe(
      'There was no app before this task.',
    );
    commit(dir, { 'test/a.test.js': 'test' });
    expect((await checkBefore(dir, withApp, never)).reason).toMatch(/didn’t change the app/);
  });

  it('restores a worktree left on the old files by a crash, and drops what the app wrote', async () => {
    const base = commit(dir, { 'index.html': 'old' });
    commit(dir, { 'index.html': 'new' });
    writeFileSync(join(dir, 'index.html'), 'old');
    await restoreSources(dir, base);
    expect(readFileSync(join(dir, 'index.html'), 'utf8')).toBe('new');

    writeTree(dir, { 'mine.txt': 'kept', 'data/app.db': 'written by the app' });
    await discardNewChanges(dir, ['mine.txt']);
    expect(git(dir, 'status', '--porcelain')).toBe('?? mine.txt');
  });
});

describe('screenshots in reports', () => {
  const REPORT = '# T\n\n## Browser check\nPassed.\n\n## Token usage\nnone';
  const embed = (state: PipelineState, files: ('before' | 'after')[]) => {
    const home = scratch();
    for (const kind of files) {
      const p = screenshotPath(home, 'p', 't', kind);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, kind);
    }
    return embedScreenshots(REPORT, home, { id: 't', projectId: 'p', pipelineState: state });
  };
  const before = { commit: 'c', screenshot: true, reason: null, errors: [], at: 1 };

  it('embeds both side by side, only “after” with the reason, or nothing', () => {
    const both = embed({ browserCheck: shot(), browserBefore: before }, ['before', 'after']);
    expect(both).toMatch(
      /Passed\.\n\n\| Before \| After \|\n\|---\|---\|\n\| !\[.*\]\(data:image\/jpeg;base64,\S+\) \| !\[.*\]\(data:\S+\) \|\n\n## Token usage/,
    );
    const only = embed(
      {
        browserCheck: shot(),
        browserBefore: { ...before, screenshot: false, reason: 'There was no app.' },
      },
      ['after'],
    );
    expect(only).toContain(
      '_No “before” screenshot: There was no app._\n\n![After this task](data:',
    );
    // The file is gone, or the check was skipped: no broken image.
    expect(embed({ browserCheck: shot(), browserBefore: before }, [])).toBe(REPORT);
    expect(embed({ browserCheck: { status: 'skipped', reason: 'x', at: 1 } }, ['after'])).toBe(
      REPORT,
    );
  });
});

// Windows: a pipeline spawning engine CLIs through cmd.exe shims exceeds the test budget.
describe.skipIf(process.platform === 'win32')('browser check in the pipeline', () => {
  let t: TestApp;
  let agent: FakeCli;
  let projectId: string;
  let repo: string;
  /** What the checker returns, in order, and what it was asked to open. */
  let results: BrowserCheckDto[];
  let opened: { page: string; kind: string }[];

  const role = (
    name: string,
    result: unknown,
    extra: Partial<FakeResponse> = {},
  ): FakeResponse => ({
    match: '-p',
    stdinIncludes: `# Role: ${name}`,
    stdout: claudeStream(typeof result === 'string' ? result : JSON.stringify(result)),
    ...extra,
  });
  const BASE: FakeResponse[] = [
    { match: '--version', stdout: '2.1.327' },
    {
      match: 'auth status',
      stdout: JSON.stringify({ loggedIn: true, loginExpiresAt: '2099-01-01T00:00:00Z' }),
    },
  ];

  beforeEach(async () => {
    const root = scratch('af-browser-pipe-');
    results = [];
    opened = [];
    agent = makeFakeCli(root, 'claude');
    agent.setResponses([
      ...BASE,
      role('Developer', 'Done.', { writeFiles: { 'index.html': 'new page' } }),
      role('Fixer', 'Fixed.', { writeFiles: { 'index.html': 'fixed page' } }),
      role('Reviewer', { verdict: 'APPROVE', summary: 'ok', comments: [] }),
      role('Tester', { passed: true, summary: 'ok', commands: [] }),
      role('Documenter', { summary: 'ok', report: 'Changed the page.', docsUpdated: [] }),
    ]);
    t = await createTestApp(
      {},
      {
        orchestrator: {
          autoStart: false,
          browserCheck: async (input) => {
            const kind = input.screenshotPath.includes('-before') ? 'before' : 'after';
            opened.push({ page: readFileSync(join(input.cwd, 'index.html'), 'utf8'), kind });
            writeFileSync(join(input.cwd, 'app.db'), 'written while running');
            mkdirSync(dirname(input.screenshotPath), { recursive: true });
            writeFileSync(input.screenshotPath, `${kind} shot`);
            return results.shift() ?? shot();
          },
        },
      },
    );
    await t.app.inject({
      method: 'PATCH',
      url: '/api/engines/claude-code',
      payload: { binaryPath: agent.path },
    });
    await t.ctx.engines.refresh('claude-code');
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Shop App',
        location: { kind: 'local', parentDir: root, folderName: 'shop' },
      },
    });
    projectId = res.json().id;
    repo = res.json().localPath;
    await t.ctx.projects.runOnboarding(projectId);
    commit(repo, { 'index.html': 'old page' });
    await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      payload: { commands: { run: 'npm run dev' } },
    });
  });
  afterEach(() => t.cleanup());

  async function build() {
    const p = t.ctx.tasks.createPlan(projectId, null, {
      goal: 'Ship',
      scope: '',
      outOfScope: '',
      architectureNotes: '',
      risks: [],
      assumptions: [],
    });
    const [task] = t.ctx.tasks.createFromPlanner(projectId, p.id, null, [
      {
        ref: 'T1',
        title: 'New page',
        description: 'Change the page',
        type: 'feature',
        priority: 'medium',
        complexity: 's',
        acceptanceCriteria: ['It changed'],
        affectedAreas: [],
        dependsOn: [],
        subtasks: [],
        suggestedEngines: {},
      },
    ]);
    await t.app.inject({ method: 'POST', url: `/api/plans/${p.id}/approve`, payload: {} });
    await t.ctx.orchestrator.idle();
    return t.ctx.tasks.get(task!.id);
  }

  it('keeps before and after screenshots, and shows them in the drawer, docs and export', async () => {
    const task = await build();
    expect(task).toMatchObject({
      status: 'DONE',
      pipeline: {
        browserCheck: { status: 'passed', screenshot: true },
        browserBefore: { screenshot: true, reason: null },
      },
    });
    expect(opened).toEqual([
      { page: 'new page', kind: 'after' },
      { page: 'old page', kind: 'before' },
    ]);
    // The task's change was merged, and nothing the running app wrote came along.
    expect(git(repo, 'show', 'main:index.html')).toBe('new page');
    expect(git(repo, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('app.db');

    for (const kind of ['before', 'after']) {
      const res = await t.app.inject({ url: `/api/tasks/${task.id}/screenshots/${kind}` });
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.body).toBe(`${kind} shot`);
    }
    // The stored report (also used as a pull request body) is text; reading it adds the images.
    const report = t.ctx.orchestrator.report(task.id)!;
    expect(report.content).toContain('## Browser check\nPassed');
    expect(report.content).not.toContain('data:image');
    const doc = await t.ctx.docs.get(projectId, report.id);
    expect(doc.content.match(/data:image\/jpeg/g)).toHaveLength(2);
    const all = await t.ctx.docs.exportAll(projectId);
    expect(all.content.match(/data:image\/jpeg/g)).toHaveLength(2);

    await t.app.inject({ method: 'DELETE', url: `/api/projects/${projectId}` });
    expect(existsSync(join(t.home, 'artifacts', 'screenshots', projectId))).toBe(false);
  });

  it('sends a page that fails to the Fixer with the errors, and checks “before” only once', async () => {
    const broken = shot({ status: 'failed', errors: ['Uncaught error: board is undefined'] });
    results = [broken, shot(), shot()];
    const task = await build();
    expect(task).toMatchObject({
      status: 'DONE',
      pipeline: { fixLoops: 1, browserCheck: { status: 'passed' } },
    });
    expect(opened.map((o) => o.kind)).toEqual(['after', 'before', 'after']);
    expect(t.ctx.tasks.history(task.id).map((h) => h.reason)).toContain(
      'The app failed the browser check',
    );
    const fixer = agent.calls().find((c) => c.stdin.includes('# Role: Fixer'))!;
    expect(fixer.stdin).toContain('Uncaught error: board is undefined');
  });

  it('starts over with new screenshots when a reverted task is rebuilt', async () => {
    const { id } = await build();
    const revert = await t.app.inject({
      method: 'POST',
      url: `/api/tasks/${id}/revert`,
      payload: { reopen: true },
    });
    expect(revert.json()).toMatchObject({
      status: 'DRAFT',
      pipeline: { browserCheck: null, browserBefore: null },
    });
    expect(git(repo, 'show', 'main:index.html')).toBe('old page');

    // The page changed in the meantime, so "before" has to be taken again.
    commit(repo, { 'index.html': 'page in between' });
    opened = [];
    await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/approve`, payload: {} });
    await t.ctx.orchestrator.idle();
    expect(t.ctx.tasks.get(id)).toMatchObject({
      status: 'DONE',
      pipeline: { reverted: null, browserCheck: { status: 'passed' } },
    });
    expect(opened).toEqual([
      { page: 'new page', kind: 'after' },
      { page: 'page in between', kind: 'before' },
    ]);
    expect(git(repo, 'show', 'main:index.html')).toBe('new page');
  });

  it('doesn’t blame the task for a failure the app already had', async () => {
    const down = (port: number) =>
      shot({
        status: 'failed',
        url: '',
        screenshot: false,
        errors: [`The run command exited before serving the app.\nECONNREFUSED :${port}`],
      });
    results = [down(5432), down(5433)];
    const task = await build();
    expect(task).toMatchObject({
      status: 'DONE',
      pipeline: {
        fixLoops: 0,
        browserCheck: { status: 'skipped', reason: expect.stringMatching(/same way without/) },
      },
    });
  });

  it('doesn’t run when turned off, and explains itself for several servers', async () => {
    const patch = (url: string, payload: object) => t.app.inject({ method: 'PATCH', url, payload });
    await patch('/api/settings', { pipeline: { browserCheck: false } });
    expect((await build()).pipeline.browserCheck).toBeNull();
    await patch('/api/settings', { pipeline: { browserCheck: true } });
    await patch(`/api/projects/${projectId}`, {
      commands: {
        run: 'npm run dev',
        services: [
          { name: 'web', command: 'npm run web' },
          { name: 'api', command: 'npm run api' },
        ],
      },
    });
    agent.setResponses([
      ...BASE,
      role('Developer', 'Done.', { writeFiles: { 'b.html': 'b' } }),
      role('Reviewer', { verdict: 'APPROVE', summary: 'ok', comments: [] }),
      role('Tester', { passed: true, summary: 'ok', commands: [] }),
      role('Documenter', { summary: 'ok', report: 'b', docsUpdated: [] }),
    ]);
    expect((await build()).pipeline.browserCheck).toMatchObject({
      status: 'skipped',
      reason: expect.stringMatching(/several servers/),
    });
    expect(opened).toEqual([]);
  });
});
