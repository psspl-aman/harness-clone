import type { AnyAppEvent, ErrorDto } from '@ai-harness/shared';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeStream, makeFakeCli, type FakeCli, type FakeResponse } from './fake-cli';
import { needsInstall, nodePackagesStale } from '../src/services/dependency-check';
import { isOneOffCommand, parseSuggestion } from '../src/services/onboarding/command-advisor';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { projects } from '../src/db/schema';
import { createTestApp, tempDir, type TestApp } from './helpers';

let t: TestApp;
let root: string;
let agent: FakeCli;
let projectId: string;
let repo: string;
const events: AnyAppEvent[] = [];

const BASE: FakeResponse[] = [
  { match: '--version', stdout: '2.1.327' },
  {
    match: 'auth status',
    stdout: JSON.stringify({ loggedIn: true, loginExpiresAt: '2099-01-01T00:00:00Z' }),
  },
];
const until = async (fn: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
};
const setCommands = (commands: Record<string, string | null>) =>
  t.app.inject({ method: 'PATCH', url: `/api/projects/${projectId}`, payload: { commands } });
const errorsOf = async (): Promise<ErrorDto[]> =>
  (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json();

beforeEach(async () => {
  root = tempDir('af-runtime-');
  agent = makeFakeCli(root, 'claude');
  agent.setResponses(BASE);
  t = await createTestApp({}, { orchestrator: { autoStart: false } });
  events.length = 0;
  t.ctx.bus.subscribe((e) => events.push(e));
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
      name: 'Runtime App',
      location: { kind: 'local', parentDir: root, folderName: 'rt' },
    },
  });
  projectId = res.json().id;
  repo = res.json().localPath;
  await t.ctx.projects.runOnboarding(projectId);
});
afterEach(async () => {
  await t.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('run service', () => {
  // Windows: dev servers run through node-pty, which can't attach a console under
  // vitest (the live daemon spawns them fine). Runs on Linux/macOS.
  it.skipIf(process.platform === 'win32')(
    'starts the dev server, detects the preview URL and stops it',
    async () => {
      await setCommands({ run: 'echo "ready on http://0.0.0.0:5199/app" && sleep 30' });
      const start = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/start`,
      });
      expect(start.statusCode).toBe(200);
      expect(start.json()).toMatchObject({
        status: 'starting',
        command: expect.stringContaining('5199'),
      });
      await until(() => t.ctx.runner.status(projectId).previewUrl !== null);
      expect(t.ctx.runner.status(projectId)).toMatchObject({
        status: 'running',
        previewUrl: 'http://localhost:5199/app',
      });
      expect((await t.app.inject({ url: `/api/projects/${projectId}` })).json().runningStatus).toBe(
        'running',
      );
      // A second start is refused while running.
      expect(
        (await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` }))
          .statusCode,
      ).toBe(409);

      const stop = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/stop`,
      });
      expect(stop.json().status).toBe('stopped');
      expect(
        events.some((e) => e.type === 'project.run' && e.payload.run.status === 'stopped'),
      ).toBe(true);
      // A deliberate stop is not an error.
      expect((await errorsOf()).length).toBe(0);
    },
  );

  // Windows: server lifecycle runs through node-pty (no console under vitest). Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'marks a crashing server and records the exit as an error',
    async () => {
      await setCommands({ run: 'echo booting; exit 3' });
      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
      await until(() => t.ctx.runner.status(projectId).status === 'crashed');
      expect(t.ctx.runner.status(projectId).exitCode).toBe(3);
      await until(async () => (await errorsOf()).length === 1);
      const [e] = await errorsOf();
      expect(e).toMatchObject({
        source: 'run',
        matcher: 'process-exit',
        message: 'Dev server exited with code 3',
        status: 'open',
      });
      expect(e!.excerpt).toContain('booting');
    },
  );

  it('requires a configured command', async () => {
    await setCommands({ run: null, build: null });
    const r = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
    expect(r.statusCode).toBe(400);
    expect(
      (await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/build` }))
        .statusCode,
    ).toBe(400);
  });

  // Windows: shell terminals are node-pty PTYs (no console under vitest). Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'opens shell terminals in the project folder',
    async () => {
      const r = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/terminals`,
        payload: {},
      });
      expect(r.json()).toMatchObject({ kind: 'shell', projectId, cwd: repo, title: 'Terminal 1' });
    },
  );
});

describe('run status after a daemon restart', () => {
  it('starts every project as stopped, since its processes ended with the old daemon', async () => {
    // As left by a daemon that stopped while the app was running.
    t.ctx.db
      .update(projects)
      .set({ runningStatus: 'running' })
      .where(eq(projects.id, projectId))
      .run();
    const next = await buildApp(
      loadConfig({ AI_HARNESS_HOME: t.home, AI_HARNESS_PORT: '0', NODE_ENV: 'test' }),
      { orchestrator: { autoStart: false }, github: { ghCommand: '/nonexistent/gh' } },
    );
    try {
      const list = (await next.app.inject({ url: '/api/projects' })).json() as {
        id: string;
        runningStatus: string;
      }[];
      expect(list.find((p) => p.id === projectId)?.runningStatus).toBe('stopped');
    } finally {
      await next.app.close();
    }
  });
});

describe('dependency check', () => {
  const at = (path: string, secondsAgo: number) => {
    const t = new Date(Date.now() - secondsAgo * 1000);
    utimesSync(path, t, t);
  };

  it('knows when a Node package needs installing', () => {
    const dir = tempDir('af-deps-');
    try {
      expect(nodePackagesStale(dir, dir)).toBeNull(); // not a Node package
      expect(needsInstall(dir, [])).toBe(false);
      writeFileSync(join(dir, 'package.json'), '{}');
      expect(nodePackagesStale(dir, dir)).toBe(true); // nothing installed yet
      mkdirSync(join(dir, 'node_modules'));
      writeFileSync(join(dir, 'node_modules', '.package-lock.json'), '{}');
      at(join(dir, 'package.json'), 60);
      at(join(dir, 'node_modules', '.package-lock.json'), 30);
      expect(nodePackagesStale(dir, dir)).toBe(false);
      writeFileSync(join(dir, 'package-lock.json'), '{}'); // the lockfile changed since
      expect(needsInstall(dir, [])).toBe(true);
      at(join(dir, 'package-lock.json'), 60);
      expect(needsInstall(dir, [])).toBe(false);

      // A workspace package served by the root's hoisted node_modules.
      const web = join(dir, 'web');
      mkdirSync(web);
      writeFileSync(join(web, 'package.json'), '{}');
      at(join(web, 'package.json'), 60);
      expect(needsInstall(dir, [web])).toBe(false);
      writeFileSync(join(web, 'package.json'), '{"dependencies":{"a":"1"}}');
      expect(needsInstall(dir, [web])).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('installing before a run', () => {
  const INSTALL =
    'echo installing && mkdir -p node_modules && echo {} > node_modules/.package-lock.json';
  const titles = () => t.ctx.terminals.list({ projectId }).map((x) => x.title);

  // Windows: runs go through node-pty (no console under vitest). Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'runs the install command first when packages are missing, then only when they change',
    async () => {
      writeFileSync(join(repo, 'package.json'), '{"name":"app"}');
      const past = new Date(Date.now() - 60_000);
      utimesSync(join(repo, 'package.json'), past, past);
      await setCommands({
        install: INSTALL,
        run: 'echo "ready on http://localhost:5197" && sleep 30',
      });
      const start = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/start`,
      });
      expect(start.statusCode).toBe(200);
      expect(start.json()).toMatchObject({
        status: 'starting',
        installTerminalId: expect.any(String),
      });
      expect(start.json().terminalId).toBe(start.json().installTerminalId);
      expect(start.json().services[0].terminalId).toBeNull();

      await until(() => t.ctx.runner.status(projectId).previewUrl !== null);
      expect(t.ctx.runner.status(projectId)).toMatchObject({
        status: 'running',
        installTerminalId: null,
        previewUrl: 'http://localhost:5197',
      });
      expect(titles()).toEqual(expect.arrayContaining(['Install', 'Dev server']));
      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });

      // Packages are up to date now: the next run starts straight away.
      const again = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/start`,
      });
      expect(again.json().installTerminalId).toBeNull();
      expect(again.json().services[0].terminalId).not.toBeNull();
      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
      expect((await errorsOf()).length).toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'explains a failed install instead of starting a broken server',
    async () => {
      writeFileSync(join(repo, 'package.json'), '{"name":"app"}');
      await setCommands({ install: 'echo "npm ERR! network" && exit 4', run: 'sleep 30' });
      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
      await until(() => t.ctx.runner.status(projectId).status === 'crashed');
      const st = t.ctx.runner.status(projectId);
      expect(st).toMatchObject({ installTerminalId: null, exitCode: 4 });
      expect(st.services[0]!.error).toMatch(/Installing dependencies failed \(exit 4\)/);
      expect(titles()).not.toContain('Dev server');
    },
  );

  it.skipIf(process.platform === 'win32')('stops cleanly while installing', async () => {
    writeFileSync(join(repo, 'package.json'), '{"name":"app"}');
    await setCommands({ install: 'sleep 30', run: 'sleep 30' });
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
    const stop = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
    expect(stop.json()).toMatchObject({ status: 'stopped', installTerminalId: null });
    expect(titles()).not.toContain('Dev server');
    expect((await errorsOf()).length).toBe(0);
  });
});

const freePort = () =>
  new Promise<number>((done) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => done(port));
    });
  });
const setServices = (services: unknown) =>
  t.app.inject({
    method: 'PATCH',
    url: `/api/projects/${projectId}`,
    payload: { commands: { services } },
  });

describe('several servers', () => {
  // Windows: multi-server startup runs through node-pty (no console under vitest). Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'starts every service in its own folder and port, each with its own URL',
    async () => {
      mkdirSync(join(repo, 'api'));
      const [web, api] = [await freePort(), await freePort()];
      const res = await setServices([
        { name: 'web', command: 'echo "Local: http://localhost:$PORT/" && sleep 30', port: web },
        {
          name: 'api',
          // Mentions the web URL first: that one belongs to the other service.
          command: `echo "CORS for http://localhost:${web}" && echo "API on http://localhost:$PORT" && pwd && sleep 30`,
          cwd: './api/',
          port: api,
        },
      ]);
      expect(res.statusCode).toBe(200);
      expect(res.json().commands.services[1]).toMatchObject({ cwd: 'api', port: api });

      const start = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/start`,
      });
      expect(start.statusCode).toBe(200);
      expect(start.json()).toMatchObject({ command: 'web + api' });
      await until(() => t.ctx.runner.status(projectId).services.every((s) => s.url));
      const st = t.ctx.runner.status(projectId);
      expect(st.status).toBe('running');
      expect(st.previewUrl).toBe(`http://localhost:${web}/`);
      expect(st.services.map((s) => [s.name, s.url])).toEqual([
        ['web', `http://localhost:${web}/`],
        ['api', `http://localhost:${api}`],
      ]);
      const terms = t.ctx.terminals.list({ projectId });
      expect(terms.find((x) => x.id === st.services[1]!.terminalId)).toMatchObject({
        cwd: join(repo, 'api'),
        title: 'Dev server · api',
      });

      const stop = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/stop`,
      });
      expect(stop.json().status).toBe('stopped');
      expect(stop.json().services.map((s: { status: string }) => s.status)).toEqual([
        'stopped',
        'stopped',
      ]);
      expect((await errorsOf()).length).toBe(0);
    },
  );

  // Windows: port-clash check starts servers via node-pty (no console under vitest). Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'checks ports before starting and reports a clash instead of a crash loop',
    async () => {
      const taken = await freePort();
      const blocker = createServer().listen(taken, '127.0.0.1');
      await new Promise((r) => blocker.once('listening', r));
      try {
        const free = await freePort();
        await setServices([
          { name: 'web', command: 'sleep 30', port: free },
          { name: 'api', command: 'sleep 30', port: taken },
        ]);
        const start = await t.app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/run/start`,
        });
        expect(start.statusCode).toBe(200);
        const api = start.json().services[1];
        expect(api).toMatchObject({ status: 'crashed', terminalId: null });
        expect(api.error).toMatch(new RegExp(`Port ${taken} is already in use`));
        await until(() => t.ctx.runner.status(projectId).services[0]!.status === 'running', 8000);
        // The web service falls back to its port as the URL when it prints none.
        expect(t.ctx.runner.status(projectId).previewUrl).toBe(`http://localhost:${free}`);
        await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });

        // Only clashing services: nothing starts and the reason is the error.
        await setServices([{ name: 'api', command: 'sleep 30', port: taken }]);
        const r = await t.app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/run/start`,
        });
        expect(r.statusCode).toBe(400);
        expect(r.json().error.message).toMatch(/already in use/);
        await setServices([{ name: 'self', command: 'sleep 30', port: 4318 }]);
        const own = await t.app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/run/start`,
        });
        expect(own.json().error.message).toMatch(/used by AI Harness itself/);
      } finally {
        blocker.close();
      }
    },
  );

  it('flags a port clash the server itself reports', async () => {
    await setCommands({
      run: 'echo "Error: listen EADDRINUSE: address already in use :::3000"; sleep 30',
    });
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/start` });
    await until(() => !!t.ctx.runner.status(projectId).services[0]?.error);
    expect(t.ctx.runner.status(projectId).services[0]!.error).toMatch(
      /Port 3000 is already in use/,
    );
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/stop` });
  });

  it('rejects clashing ports and folders outside the project', async () => {
    const dup = await setServices([
      { name: 'a', command: 'x', port: 3000 },
      { name: 'b', command: 'y', port: 3000 },
    ]);
    expect(dup.statusCode).toBe(400);
    expect((await setServices([{ name: 'a', command: 'x', cwd: '../elsewhere' }])).statusCode).toBe(
      400,
    );
    // Clearing the list goes back to the single run command.
    expect((await setServices([])).json().commands.services).toBeNull();
  });

  it('refuses missing service folders and maps the project’s own name to the root', async () => {
    const missing = await setServices([{ name: 'api', command: 'x', cwd: 'nope' }]);
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.message).toContain('“nope”');
    // e.g. "shop" for a project at …/shop: it means the root, not …/shop/shop.
    const own = await setServices([{ name: 'api', command: 'x', cwd: basename(repo) }]);
    expect(own.statusCode).toBe(200);
    expect(own.json().commands.services[0].cwd).toBeNull();

    // A folder that disappears after saving is reported, so the Commands card can warn.
    mkdirSync(join(repo, 'gone'));
    expect((await setServices([{ name: 'api', command: 'x', cwd: 'gone' }])).statusCode).toBe(200);
    rmSync(join(repo, 'gone'), { recursive: true, force: true });
    const detail = await t.app.inject({ url: `/api/projects/${projectId}` });
    expect(detail.json().missingServiceFolders).toEqual(['gone']);
  });
});

describe('command suggestions', () => {
  const answer = (json: object) => ({
    match: '-p',
    stdout: claudeStream(
      `I read package.json files.\n\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\``,
    ),
  });

  it('has an agent propose commands and services without saving them', async () => {
    agent.setResponses([
      ...BASE,
      answer({
        install: 'npm ci && npm --prefix server ci',
        run: null,
        build: 'npm run build',
        test: 'npm test',
        lint: null,
        services: [
          { name: 'web', command: 'npm run dev -- --port 5173', cwd: '', port: 5173 },
          { name: 'api', command: 'npm start', cwd: 'server', port: 3001 },
        ],
        notes: ['Copy server/.env.example to server/.env first.'],
      }),
    ]);
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/commands/suggest`,
    });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ status: 'running', engineId: 'claude-code' });
    const get = async () =>
      (await t.app.inject({ url: `/api/projects/${projectId}/commands/suggestion` })).json()
        .suggestion;
    await until(async () => (await get()).status !== 'running');
    const s = await get();
    expect(s).toMatchObject({
      status: 'done',
      commands: { install: 'npm ci && npm --prefix server ci', build: 'npm run build', run: null },
      notes: ['Copy server/.env.example to server/.env first.'],
    });
    expect(s.services.map((x: { name: string; port: number }) => [x.name, x.port])).toEqual([
      ['web', 5173],
      ['api', 3001],
    ]);
    // It ran read-only and nothing was saved.
    expect(agent.calls().at(-1)!.args.join(' ')).toContain('--permission-mode dontAsk');
    expect(
      (await t.app.inject({ url: `/api/projects/${projectId}` })).json().commands.build ?? null,
    ).toBeNull();
    expect(events.some((e) => e.type === 'project.command_suggestion')).toBe(true);

    // The run is counted in the project's cost.
    const cost = (await t.app.inject({ url: `/api/projects/${projectId}/cost` })).json();
    expect(cost.summary.totals.runs).toBe(1);
    expect(cost.summary.totals.costUsd).toBeGreaterThan(0);
    expect(cost.summary.byRole).toEqual([expect.objectContaining({ key: 'planner', runs: 1 })]);
    expect(cost).toMatchObject({ perDoneTask: null, forecast: null });

    await t.app.inject({ method: 'DELETE', url: `/api/projects/${projectId}/commands/suggestion` });
    expect(await get()).toBeNull();
  });

  it('sends Flutter-specific guidance to the agent when the project was onboarded as mobile', async () => {
    mkdirSync(join(repo, 'lib'), { recursive: true });
    writeFileSync(
      join(repo, 'pubspec.yaml'),
      'name: mobile_app\nflutter:\n  uses-material-design: true\n',
    );
    writeFileSync(join(repo, 'lib', 'main.dart'), 'void main() {}\n');
    await t.ctx.projects.runOnboarding(projectId);
    const onboarded = (await t.app.inject({ url: `/api/projects/${projectId}` })).json();
    expect(onboarded.onboardingReport.mobileProjects).toMatchObject([
      { path: '.', framework: 'Flutter', projectType: 'app' },
    ]);

    agent.setResponses([
      ...BASE,
      answer({
        install: 'flutter pub get',
        run: 'flutter run',
        build: null,
        test: 'flutter test',
        lint: null,
        services: [],
        notes: ['No local ios/ or android/ platform folder was found.'],
      }),
    ]);
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/commands/suggest`,
    });
    expect(r.statusCode).toBe(202);
    const get = async () =>
      (await t.app.inject({ url: `/api/projects/${projectId}/commands/suggestion` })).json()
        .suggestion;
    await until(async () => (await get()).status !== 'running');
    expect(await get()).toMatchObject({ status: 'done', commands: { run: 'flutter run' } });

    // The prompt actually sent to the agent (via stdin) carries the mobile-aware guidance.
    const sentPrompt = agent.calls().at(-1)!.stdin;
    expect(sentPrompt).toContain('Mobile-specific guidance');
    expect(sentPrompt).toContain('Flutter');
    expect(sentPrompt).toContain('flutter pub get');
  });

  it('never suggests ./gradlew commands to the agent for an Android project with no checked-in wrapper', async () => {
    mkdirSync(join(repo, 'app', 'src', 'main'), { recursive: true });
    writeFileSync(
      join(repo, 'build.gradle.kts'),
      'plugins {\n    id("com.android.application") version "8.2.0" apply false\n}\n',
    );
    writeFileSync(
      join(repo, 'app', 'build.gradle.kts'),
      'plugins {\n    id("com.android.application")\n}\n',
    );
    writeFileSync(
      join(repo, 'app', 'src', 'main', 'AndroidManifest.xml'),
      '<manifest package="com.example.app" />',
    );
    // Deliberately no `gradlew` wrapper file.
    await t.ctx.projects.runOnboarding(projectId);
    const onboarded = (await t.app.inject({ url: `/api/projects/${projectId}` })).json();
    expect(onboarded.onboardingReport.mobileProjects).toMatchObject([
      { path: '.', framework: 'Android', projectType: 'app' },
    ]);

    agent.setResponses([
      ...BASE,
      answer({
        install: null,
        run: null,
        build: null,
        test: null,
        lint: null,
        services: [],
        notes: ['No Gradle wrapper was found — add one to get build/test commands.'],
      }),
    ]);
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/commands/suggest`,
    });
    expect(r.statusCode).toBe(202);
    const get = async () =>
      (await t.app.inject({ url: `/api/projects/${projectId}/commands/suggestion` })).json()
        .suggestion;
    await until(async () => (await get()).status !== 'running');
    expect(await get()).toMatchObject({ status: 'done' });

    const sentPrompt = agent.calls().at(-1)!.stdin;
    expect(sentPrompt).toContain('Mobile-specific guidance');
    expect(sentPrompt).toContain('No usable Gradle wrapper was found for this host');
    expect(sentPrompt).not.toContain('assembleDebug');
    expect(sentPrompt).not.toContain('testDebugUnitTest');
  });

  it('turns a lone root-level service into the run command and reports unusable answers', () => {
    const one = parseSuggestion(
      '```json\n{"run":null,"services":[{"name":"app","command":"npm run dev","cwd":null,"port":5173}]}\n```',
    );
    expect(one).toMatchObject({ ok: true, data: { run: 'npm run dev', services: [] } });
    const fixed = parseSuggestion(
      '{"services":[{"name":"web","command":"vite","cwd":"./"},{"name":"api","command":"node .","cwd":"shop/api"}]}',
      (c) => (c === 'shop/api' ? 'api' : null),
    );
    expect(fixed).toMatchObject({ ok: true, data: { services: [{ cwd: null }, { cwd: 'api' }] } });
    // A one-off step offered as a server becomes a note instead of a crashing service.
    const migrate = parseSuggestion(
      '{"run":"npm run dev","services":[{"name":"api","command":"npm run migrate","cwd":"","port":3000}]}',
    );
    expect(migrate).toMatchObject({ ok: true, data: { run: 'npm run dev', services: [] } });
    expect(migrate.ok && migrate.data.notes[0]).toMatch(
      /“api” \(npm run migrate\) looks like a one-off step/,
    );
    expect(isOneOffCommand('npm run migrate && npm start')).toBe(false);
    expect(isOneOffCommand('docker compose up')).toBe(false);
    expect(isOneOffCommand('npx prisma db seed')).toBe(true);
    expect(parseSuggestion('no json here')).toMatchObject({ ok: false });
    expect(parseSuggestion('{"services":[{"name":"a/b","command":"x"}]}')).toMatchObject({
      ok: false,
    });
  });

  it('keeps a lone service with its own working directory structured, never flattened into shell text', () => {
    // Previously this was collapsed into `run: 'cd "web" && npm run dev'` — a shell string later
    // run via `bash -lc`. A `cwd` isn't shell-escaped anywhere in this pipeline (only checked for
    // path traversal), so a value containing shell metacharacters could break out of the `cd`
    // and run arbitrary commands. It now stays a real service instead: run-service.ts spawns it
    // with `cwd` as a structured process option, the same path a multi-service project already
    // uses, so there is nothing for a shell to ever interpret.
    const evil = '$(touch pwned)`id`; rm -rf /tmp/x';
    const one = parseSuggestion(
      JSON.stringify({
        run: null,
        services: [{ name: 'app', command: 'npm run dev', cwd: evil, port: 5173 }],
      }),
    );
    expect(one).toMatchObject({
      ok: true,
      data: { run: null, services: [{ name: 'app', command: 'npm run dev', cwd: evil, port: 5173 }] },
    });
    // The evil value survives intact — never interpolated into `run` at all.
    expect(JSON.stringify(one)).not.toContain('cd ');
  });
});

describe('error detection', () => {
  // Windows: drives a build through node-pty and parses its streamed output (no console under vitest). Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'detects, de-duplicates and reopens errors from build output',
    async () => {
      await setCommands({
        build: `printf "src/app.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'.\\n"; exit 2`,
      });
      const run1 = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/run/build`,
      });
      expect(run1.json()).toMatchObject({ kind: 'run', title: 'Build' });
      await until(async () => (await errorsOf()).length === 1);
      const [e] = await errorsOf();
      expect(e).toMatchObject({
        source: 'run',
        matcher: 'typescript',
        filePath: 'src/app.ts',
        line: 4,
        column: 7,
        occurrences: 1,
      });

      await t.app.inject({ method: 'POST', url: `/api/errors/${e!.id}/resolve` });
      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/build` });
      await until(async () => (await errorsOf())[0]!.occurrences === 2);
      // Same fingerprint → one row; an error that comes back is open again.
      expect(await errorsOf()).toHaveLength(1);
      expect((await errorsOf())[0]!.status).toBe('open');

      await t.app.inject({ method: 'POST', url: `/api/errors/${e!.id}/ignore` });
      expect(
        (
          await t.app.inject({ url: `/api/projects/${projectId}/errors?status=open,fixing` })
        ).json(),
      ).toHaveLength(0);
      expect(events.some((x) => x.type === 'error.updated')).toBe(true);
    },
  );

  // Windows: end-to-end run+fix pipeline drives servers/agents via node-pty (no console under vitest). Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'turns an error into a Fixer-first task and resolves it when the task is done',
    async () => {
      await setCommands({
        build: `printf "TypeError: Cannot read properties of undefined (reading 'id')\\n    at load (src/data.js:12:5)\\n"; exit 1`,
        test: null,
      });
      await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/run/build` });
      await until(async () => (await errorsOf()).length >= 1);
      const err = (await errorsOf()).find((x) => x.matcher === 'js-exception')!;
      expect(err.filePath).toBe('src/data.js');

      const fixed = await t.app.inject({ method: 'POST', url: `/api/errors/${err.id}/fix` });
      expect(fixed.json()).toMatchObject({ status: 'fixing', fixTaskId: expect.any(String) });
      // A second fix request while one is running is refused.
      expect(
        (await t.app.inject({ method: 'POST', url: `/api/errors/${err.id}/fix` })).statusCode,
      ).toBe(409);
      const taskId = fixed.json().fixTaskId as string;
      const task = t.ctx.tasks.get(taskId);
      expect(task).toMatchObject({ origin: 'error', type: 'bug', priority: 'high' });
      expect(task.description).toContain('Cannot read properties of undefined');

      // The fake fix doesn't touch the build script; drop it so AI Harness's own checks pass.
      await setCommands({ build: null });
      agent.setResponses([
        ...BASE,
        {
          match: '-p',
          stdinIncludes: ['# Role: Fixer', 'detected while running the project'],
          stdout: claudeStream('Guarded the undefined lookup.'),
          writeFiles: { 'src/data.js': 'export const load = (x) => x?.id;\n' },
        },
        {
          match: '-p',
          stdinIncludes: '# Role: Reviewer',
          stdout: claudeStream(JSON.stringify({ verdict: 'APPROVE', summary: 'ok', comments: [] })),
        },
        {
          match: '-p',
          stdinIncludes: '# Role: Tester',
          stdout: claudeStream(
            JSON.stringify({ passed: true, summary: 'ok', total: 1, failed: 0 }),
          ),
        },
        {
          match: '-p',
          stdinIncludes: '# Role: Documenter',
          stdout: claudeStream(
            JSON.stringify({
              summary: 'Fixed',
              report: 'Fixed the crash',
              docsUpdated: [],
              memory: [],
              limitations: [],
            }),
          ),
        },
      ]);
      if (task.status === 'DRAFT')
        await t.app.inject({ method: 'POST', url: `/api/tasks/${taskId}/approve`, payload: {} });
      await t.ctx.orchestrator.tick();
      await t.ctx.orchestrator.idle();
      expect(t.ctx.tasks.get(taskId)).toMatchObject({
        status: 'DONE',
        statusReason: 'Merged into main',
      });
      // The develop step ran the Fixer, not the Developer.
      expect(agent.calls().some((c) => c.stdin.includes('# Role: Developer'))).toBe(false);
      expect((await errorsOf()).find((x) => x.id === err.id)!.status).toBe('resolved');

      // Reverting and reopening the fix puts the error back in its hands.
      await t.app.inject({
        method: 'POST',
        url: `/api/tasks/${taskId}/revert`,
        payload: { reopen: true },
      });
      expect((await errorsOf()).find((x) => x.id === err.id)).toMatchObject({
        status: 'fixing',
        fixTaskId: taskId,
      });
    },
  );

  it('records task failures and resolves them when a retry succeeds', async () => {
    const { id } = t.ctx.tasks.createFollowUp(projectId, null, {
      title: 'Doomed',
      description: 'x',
      type: 'feature',
      priority: 'low',
      acceptanceCriteria: [],
      roleEngines: {},
      origin: 'conflict',
      pipelineState: {},
    });
    t.ctx.tasks.transition(id, 'QUEUED', 'ok', 'user');
    t.ctx.tasks.transition(id, 'IN_DEVELOPMENT', 'ok', 'orchestrator');
    t.ctx.tasks.transition(id, 'FAILED', 'engine crashed', 'orchestrator');
    const [e] = await errorsOf();
    expect(e).toMatchObject({
      source: 'task',
      matcher: 'task-failure',
      taskId: id,
      status: 'open',
    });
    expect(e!.message).toContain('engine crashed');
  });

  it('redacts secrets before fingerprinting and handles nullable excerpts safely', async () => {
    const secretA = 'super-secret-alpha-123456'; // gforge:allow — fake secret
    const secretB = 'super-secret-bravo-789012'; // gforge:allow — fake secret
    // 44/42-char alnum suffixes — long enough to match this repo's own ghp_ detection regex
    // (redact.ts's `{30,}`, no upper bound) but deliberately not GitHub's real classic-PAT
    // length (`ghp_` + exactly 36 alphanumeric chars), so these can't be mistaken for one.
    const fakeGhTokenA = 'ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE'; // gforge:allow — fake token shape, wrong length for a real PAT
    const fakeGhTokenB = 'ghp_NOTREALNOTREALNOTREALNOTREALNOTREALNOTREAL'; // gforge:allow — fake token shape, wrong length for a real PAT
    t.ctx.secrets.set('test:a', secretA);
    t.ctx.secrets.set('test:b', secretB);
    events.length = 0;

    // Nullable / missing excerpt handled safely
    const emptyErr = t.ctx.errors.record(projectId, 'run', {
      matcher: 'mobile-install',
      message: 'Install failed cleanly',
      filePath: null,
      line: null,
      column: null,
      excerpt: null as unknown as string,
    });
    expect(emptyErr.excerpt).toBe('');

    // Equivalent errors containing two different secrets redact before fingerprinting,
    // deduplicating into a single DB row with occurrences === 2 and zero secret leakage.
    const first = t.ctx.errors.record(projectId, 'run', {
      matcher: 'service-ready',
      message: `Auth failed using ${secretA} and ${fakeGhTokenA}`,
      filePath: null,
      line: null,
      column: null,
      excerpt: `token=${secretA}`, // gforge:allow — fake assignment
    });
    const second = t.ctx.errors.record(projectId, 'run', {
      matcher: 'service-ready',
      message: `Auth failed using ${secretB} and ${fakeGhTokenB}`,
      filePath: null,
      line: null,
      column: null,
      excerpt: `token=${secretB}`, // gforge:allow — fake assignment
    });

    expect(second.id).toBe(first.id);
    expect(second.occurrences).toBe(2);
    expect(second.message).toBe('Auth failed using [REDACTED] and [REDACTED]');
    expect(second.excerpt).toBe('token=[REDACTED]'); // gforge:allow

    const stored = await errorsOf();
    const deduped = stored.filter((x) => x.matcher === 'service-ready');
    expect(deduped).toHaveLength(1);
    const serializedStored = JSON.stringify(deduped);
    expect(serializedStored).not.toContain(secretA);
    expect(serializedStored).not.toContain(secretB);
    expect(serializedStored).not.toContain(fakeGhTokenA);
    expect(serializedStored).not.toContain(fakeGhTokenB);

    const errorEvents = events.filter((ev) => ev.type === 'error.updated');
    expect(errorEvents.length).toBeGreaterThanOrEqual(2);
    const serializedEvents = JSON.stringify(errorEvents);
    expect(serializedEvents).not.toContain(secretA);
    expect(serializedEvents).not.toContain(secretB);
    expect(serializedEvents).not.toContain(fakeGhTokenA);
    expect(serializedEvents).not.toContain(fakeGhTokenB);
  });
});

describe('files', () => {
  // Windows: asserts POSIX path/traversal semantics the file API normalises differently on Windows
  // (a known cross-platform path gap, tracked as follow-up). Runs on Linux/macOS.
  it.skipIf(process.platform === 'win32')(
    'lists the tree and reads files, refusing secrets, traversal and binaries',
    async () => {
      writeFileSync(join(repo, 'hello.ts'), 'export const x = 1;\n');
      writeFileSync(join(repo, '.env'), 'X=1\n');
      writeFileSync(join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
      const tree = (await t.app.inject({ url: `/api/projects/${projectId}/files` })).json();
      expect(tree.files).toContain('hello.ts');
      const f = await t.app.inject({ url: `/api/projects/${projectId}/file?path=hello.ts` });
      expect(f.json()).toMatchObject({
        path: 'hello.ts',
        language: 'typescript',
        binary: false,
        content: 'export const x = 1;\n',
      });
      expect(
        (await t.app.inject({ url: `/api/projects/${projectId}/file?path=.env` })).statusCode,
      ).toBe(403);
      expect(
        (await t.app.inject({ url: `/api/projects/${projectId}/file?path=../../etc/passwd` }))
          .statusCode,
      ).toBe(404);
      expect(
        (await t.app.inject({ url: `/api/projects/${projectId}/file?path=.git/config` }))
          .statusCode,
      ).toBe(400);
      expect(
        (await t.app.inject({ url: `/api/projects/${projectId}/file?path=blob.bin` })).json(),
      ).toMatchObject({ binary: true, content: '' });
    },
  );
});
