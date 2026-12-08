import { classifyTestVerification } from '@ai-harness/shared';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { documents, memoryEntries, tasks, testResults } from '../src/db/schema';
import { newId } from '../src/lib/id';
import { runProjectChecks } from '../src/services/orchestrator/verify';
import {
  createTestApp,
  GIT_ID,
  installFakeEngine,
  tempDir,
  writeTree,
  type TestApp,
} from './helpers';

// Matches the `-c core.autocrlf=false -c core.eol=lf` every production git call forces (see
// git-ops.ts's own `git()` helper) — without it, a worktree this fixture creates and commits into
// picks up the *host's* autocrlf setting instead, so on a host where that defaults to true, line
// endings on disk diverge from what production's own git calls (forced to LF) expect, and its
// isClean()-style checks see a line-ending-only "change" that isn't really there.
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT_ID, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

describe('Items 4 & 10 — authoritative checkResults, report separation, and pre-persistence/PR redaction', () => {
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

  it('runProjectChecks marks unconfigured checks and post-failure skipped checks as not_executed', async () => {
    const dir = tempDir('af-verify-');
    dirs.push(dir);

    const none = await runProjectChecks(dir, {});
    expect(none.ok).toBe(true);
    expect(none.steps).toEqual([]);
    expect(none.results).toEqual([
      {
        name: 'install',
        status: 'not_executed',
        command: null,
        exitCode: null,
        reason: 'No command configured',
      },
      {
        name: 'build',
        status: 'not_executed',
        command: null,
        exitCode: null,
        reason: 'No command configured',
      },
      {
        name: 'test',
        status: 'not_executed',
        command: null,
        exitCode: null,
        reason: 'No command configured',
      },
    ]);

    const buildFails = await runProjectChecks(dir, {
      build: 'node -e "process.exit(2)"',
      test: 'node -e "process.exit(0)"',
    });
    expect(buildFails.ok).toBe(false);
    expect(buildFails.results).toEqual([
      {
        name: 'install',
        status: 'not_executed',
        command: null,
        exitCode: null,
        reason: 'No command configured',
      },
      {
        name: 'build',
        status: 'failed',
        command: 'node -e "process.exit(2)"',
        exitCode: 2,
        reason: null,
      },
      {
        name: 'test',
        status: 'not_executed',
        command: 'node -e "process.exit(0)"',
        exitCode: null,
        reason: 'Skipped because build failed',
      },
    ]);
  });

  it('preserves buildPassed separately, records not_executed checkResults, handles legacy NULL rows, separates report sections, and redacts persisted reports', async () => {
    await installFakeEngine(t, 'codex');
    const SECRET_VALUE = 'super_secret_token_987654321'; // gforge:allow — fake secret value
    t.ctx.secrets.set('api.key', SECRET_VALUE);

    const repoDir = tempDir('af-report-repo-');
    dirs.push(repoDir);
    sh(repoDir, 'init', '--initial-branch=main');
    writeTree(repoDir, {
      'README.md': '# Demo\n',
      'pubspec.yaml': 'name: demo\nflutter:\n  uses-material-design: true\n',
      'lib/main.dart': 'void main() {}\n',
    });
    sh(repoDir, 'add', '-A');
    sh(repoDir, 'commit', '-m', 'init');

    const projRes = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'existing',
        name: 'MobileDemo',
        location: { kind: 'local', path: repoDir },
      },
    });
    expect(projRes.statusCode).toBe(201);
    const projectId = projRes.json().id as string;
    await t.ctx.projects.runOnboarding(projectId);
    // Clear commands so build/test independent checks are genuinely not configured -> not_executed.
    await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      payload: { commands: { install: null, run: null, build: null, test: null, lint: null } },
    });

    const wtDir = tempDir('af-report-wt-');
    dirs.push(wtDir);
    sh(repoDir, 'worktree', 'add', '-b', 'af/md-1', wtDir, 'main');
    // Unignored untracked private file in worktree -> withheldSecrets() detects filename only.
    mkdirSync(join(wtDir, 'android'), { recursive: true });
    writeFileSync(join(wtDir, 'android', 'upload.jks'), 'PRIVATE_BINARY_DO_NOT_LEAK');

    const taskId = newId('tsk');
    t.ctx.db
      .insert(tasks)
      .values({
        id: taskId,
        projectId,
        key: 'MD-1',
        title: 'Add mobile feature',
        status: 'IN_TESTING',
        worktreePath: wtDir,
        branchName: 'af/md-1',
        baseBranch: 'main',
      })
      .run();

    // 1) Legacy NULL check_results row reads safely via testsOf()
    const legacyId = newId('test');
    t.ctx.db
      .insert(testResults)
      .values({
        id: legacyId,
        taskId,
        runId: null,
        passed: true,
        buildPassed: true,
        commands: ['flutter test'],
        summary: 'Legacy row',
        log: 'Legacy log',
      })
      .run();
    const legacyRows = t.ctx.orchestrator.testsOf(taskId);
    expect(legacyRows).toHaveLength(1);
    expect(legacyRows[0]!.checkResults).toBeNull();

    // 2) Run orchestrator.test() directly with fake role runner response
    const orch = t.ctx.orchestrator as unknown as {
      runRole: (...args: unknown[]) => Promise<{ runId: string; value: unknown }>;
      test: (
        task: typeof tasks.$inferSelect,
        driver: { controller: AbortController },
      ) => Promise<void>;
      writeReport: (
        task: typeof tasks.$inferSelect,
        project: unknown,
        doc: {
          summary: string;
          report: string;
          docsUpdated: string[];
          limitations: string[];
          manualSteps: string[];
          memory: { kind: string; title: string; content: string }[];
        },
      ) => Promise<void>;
    };
    const origRunRole = orch.runRole.bind(orch);
    orch.runRole = async (_task, _driver, role) => ({
      runId: null as unknown as string,
      value:
        role === 'reviewer'
          ? { verdict: 'APPROVE', summary: 'Tests look solid.', comments: [] }
          : {
              passed: true,
              summary: 'Tester ran local check.',
              total: 3,
              failed: 0,
              skipped: 0,
              buildPassed: true,
              commands: ['custom-cmd'],
              failures: [],
              testsAdded: [],
            },
    });
    try {
      const taskRow = t.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
      await orch.test(taskRow, { controller: new AbortController() });
    } finally {
      orch.runRole = origRunRole;
    }

    const afterTest = t.ctx.orchestrator.testsOf(taskId);
    const latest = afterTest.at(-1)!;
    expect(latest.passed).toBe(true);
    // Tester-agent self-reported buildPassed preserved untouched!
    expect(latest.buildPassed).toBe(true);
    // Authoritative Harness checkResults explicitly records not_executed for build/test!
    expect(latest.checkResults).toEqual([
      {
        name: 'install',
        status: 'not_executed',
        command: null,
        exitCode: null,
        reason: 'No command configured',
      },
      {
        name: 'build',
        status: 'not_executed',
        command: null,
        exitCode: null,
        reason: 'No command configured',
      },
      {
        name: 'test',
        status: 'not_executed',
        command: null,
        exitCode: null,
        reason: 'No command configured',
      },
    ]);
    expect(latest.log).toContain('NOT EXECUTED');
    expect(latest.summary).toContain('Independent checks NOT EXECUTED: build, test');

    // 3) Run writeReport() with secret embedded in summary/report/manualSteps/memory
    const taskRow2 = t.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
    const { projects } = await import('../src/db/schema');
    const projectRow = t.ctx.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
    await orch.writeReport(taskRow2, projectRow, {
      summary: `Delivered feature with ${SECRET_VALUE}`,
      report: `Implemented screen using token ${SECRET_VALUE}`,
      docsUpdated: ['README.md'],
      limitations: ['Needs device testing'],
      manualSteps: [`Run with ${SECRET_VALUE} locally`],
      memory: [
        {
          kind: 'decision',
          title: `Key ${SECRET_VALUE}`,
          content: `Avoid hardcoding ${SECRET_VALUE}`,
        },
      ],
    });

    const persistedDoc = t.ctx.db
      .select()
      .from(documents)
      .where(eq(documents.taskId, taskId))
      .get()!;
    expect(persistedDoc.content).not.toContain(SECRET_VALUE);
    expect(persistedDoc.content).not.toContain('PRIVATE_BINARY_DO_NOT_LEAK');
    expect(persistedDoc.content).toContain('## Verification Status (System-Verified)');
    expect(persistedDoc.content).toContain('- build: NOT EXECUTED (No command configured)');
    expect(persistedDoc.content).toContain('### Tester-Agent Self-Report');
    expect(persistedDoc.content).toContain('Self-reported build: Passed');
    expect(persistedDoc.content).toContain('## System-Detected Prerequisites (Harness-Observed)');
    expect(persistedDoc.content).toContain('`android/upload.jks`');
    expect(persistedDoc.content).toContain('`build`, `test`, `run`');
    expect(persistedDoc.content).toContain(
      '## Suggested Manual Follow-Ups (Documenter-Reported — Unverified Advisory)',
    );

    const mems = t.ctx.db
      .select()
      .from(memoryEntries)
      .where(eq(memoryEntries.projectId, projectId))
      .all();
    expect(
      mems.some((m) => m.content.includes(SECRET_VALUE) || m.title.includes(SECRET_VALUE)),
    ).toBe(false);
  });

  it('redacts PR body before github.createPullRequest for both report content and task.description fallback', async () => {
    const SECRET_VALUE = 'ghp_super_secret_pr_value_12345'; // gforge:allow — fake secret value (redacted by exact-value match, not shape regex)
    const createdPrs: { head: string; base: string; title: string; body: string }[] = [];
    const customApp = await createTestApp(
      {},
      {
        github: {
          ghCommand: '/nonexistent/gh',
        },
      },
    );
    try {
      customApp.ctx.secrets.set('deploy.token', SECRET_VALUE);
      // Spy/stub createPullRequest & push on the github service used by orchestrator.
      const gh = customApp.ctx.github as unknown as {
        push: (localPath: string, repo: string, branch: string) => Promise<void>;
        createPullRequest: (
          repo: string,
          opts: { head: string; base: string; title: string; body: string },
        ) => Promise<{ number: number; url: string }>;
      };
      gh.push = async () => {};
      gh.createPullRequest = async (_repo, opts) => {
        createdPrs.push(opts);
        return { number: 77, url: 'https://github.com/acme/app/pull/77' };
      };

      const repoDir = tempDir('af-pr-redact-');
      dirs.push(repoDir);
      sh(repoDir, 'init', '--initial-branch=main');
      writeTree(repoDir, { 'README.md': '# PR Test\n' });
      sh(repoDir, 'add', '-A');
      sh(repoDir, 'commit', '-m', 'init');

      const projRes = await customApp.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: {
          mode: 'existing',
          name: 'PrRedact',
          location: { kind: 'local', path: repoDir },
        },
      });
      const projectId = projRes.json().id as string;
      // Set githubRepo & pull_request strategy directly in DB.
      await customApp.app.inject({
        method: 'PATCH',
        url: `/api/projects/${projectId}`,
        payload: { pipeline: { mergeStrategy: 'pull_request' } },
      });
      customApp.ctx.db
        .update((await import('../src/db/schema')).projects)
        .set({ githubRepo: 'acme/app' })
        .where(eq((await import('../src/db/schema')).projects.id, projectId))
        .run();

      const doFinalize = (
        customApp.ctx.orchestrator as unknown as { doFinalize: (taskId: string) => Promise<void> }
      ).doFinalize.bind(customApp.ctx.orchestrator);

      // Case A: task_report exists and contains a secret
      const wtA = tempDir('af-wt-a-');
      dirs.push(wtA);
      sh(repoDir, 'worktree', 'add', '-b', 'af/pr-1', wtA, 'main');
      const taskA = newId('tsk');
      customApp.ctx.db
        .insert(tasks)
        .values({
          id: taskA,
          projectId,
          key: 'PR-1',
          title: 'With report',
          description: 'desc',
          status: 'DOCUMENTING',
          branchName: 'af/pr-1',
          worktreePath: wtA,
          baseBranch: 'main',
        })
        .run();
      customApp.ctx.db
        .insert(documents)
        .values({
          id: newId('doc'),
          projectId,
          taskId: taskA,
          kind: 'task_report',
          title: 'PR-1',
          content: `Report body with ${SECRET_VALUE}`,
        })
        .run();

      await doFinalize(taskA);

      // Case B: NO report -> falls back to task.description containing a secret!
      const wtB = tempDir('af-wt-b-');
      dirs.push(wtB);
      sh(repoDir, 'worktree', 'add', '-b', 'af/pr-2', wtB, 'main');
      const taskB = newId('tsk');
      customApp.ctx.db
        .insert(tasks)
        .values({
          id: taskB,
          projectId,
          key: 'PR-2',
          title: 'Without report',
          description: `Fallback description with ${SECRET_VALUE}`,
          status: 'IN_DEVELOPMENT',
          branchName: 'af/pr-2',
          worktreePath: wtB,
          baseBranch: 'main',
        })
        .run();

      await doFinalize(taskB);

      expect(createdPrs).toHaveLength(2);
      expect(createdPrs[0]!.body).not.toContain(SECRET_VALUE);
      expect(createdPrs[1]!.body).not.toContain(SECRET_VALUE);
      expect(createdPrs[1]!.body).toContain('Fallback description with');
    } finally {
      await customApp.cleanup();
    }
  });

  it('keeps buildPassed strictly self-reported, classifies checkResults accurately, redacts test_results + PR title, and fixes multi-service report', async () => {
    const customApp = await createTestApp({}, { github: { ghCommand: '/nonexistent/gh' } });
    try {
      const SECRET_VALUE = 'sk_live_very_secret_test_99887766'; // gforge:allow — fake secret value (redacted by exact-value match, not shape regex)
      customApp.ctx.secrets.set('service.secret', SECRET_VALUE);

      const createdPrs: { head: string; base: string; title: string; body: string }[] = [];
      const gh = customApp.ctx.github as unknown as {
        push: (localPath: string, repo: string, branch: string) => Promise<void>;
        createPullRequest: (
          repo: string,
          opts: { head: string; base: string; title: string; body: string },
        ) => Promise<{ number: number; url: string }>;
      };
      gh.push = async () => {};
      gh.createPullRequest = async (_repo, opts) => {
        createdPrs.push(opts);
        return { number: 88, url: 'https://github.com/acme/app/pull/88' };
      };

      const repoDir = tempDir('af-fix234-repo-');
      dirs.push(repoDir);
      sh(repoDir, 'init', '--initial-branch=main');
      writeTree(repoDir, { 'README.md': '# Multi\n' });
      sh(repoDir, 'add', '-A');
      sh(repoDir, 'commit', '-m', 'init');

      const projRes = await customApp.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: {
          mode: 'existing',
          name: 'MultiServiceProj',
          location: { kind: 'local', path: repoDir },
        },
      });
      const projectId = projRes.json().id as string;

      // Configure multi-service project (services set, run null) with real build/test node one-liners:
      // build succeeds, test fails.
      await customApp.app.inject({
        method: 'PATCH',
        url: `/api/projects/${projectId}`,
        payload: {
          commands: {
            install: null,
            run: null,
            build: 'node -e "process.exit(0)"',
            test: 'node -e "process.exit(1)"',
            services: [{ name: 'api', command: 'node -e "setTimeout(() => {}, 1000)"' }],
          },
          pipeline: { mergeStrategy: 'pull_request' },
        },
      });
      const { projects } = await import('../src/db/schema');
      customApp.ctx.db
        .update(projects)
        .set({ githubRepo: 'acme/app' })
        .where(eq(projects.id, projectId))
        .run();

      const wtDir = tempDir('af-fix234-wt-');
      dirs.push(wtDir);
      sh(repoDir, 'worktree', 'add', '-b', 'af/m4-1', wtDir, 'main');

      const taskId = newId('tsk');
      customApp.ctx.db
        .insert(tasks)
        .values({
          id: taskId,
          projectId,
          key: 'MS-1',
          title: `Ship endpoint with ${SECRET_VALUE}`,
          description: 'Endpoint work',
          status: 'IN_TESTING',
          worktreePath: wtDir,
          branchName: 'af/m4-1',
          baseBranch: 'main',
        })
        .run();

      const orch = customApp.ctx.orchestrator as unknown as {
        runRole: (...args: unknown[]) => Promise<{ runId: string; value: unknown }>;
        test: (
          task: typeof tasks.$inferSelect,
          driver: { controller: AbortController },
        ) => Promise<void>;
        writeReport: (
          task: typeof tasks.$inferSelect,
          project: unknown,
          doc: {
            summary: string;
            report: string;
            docsUpdated: string[];
            limitations: string[];
            manualSteps: string[];
            memory: { kind: string; title: string; content: string }[];
          },
        ) => Promise<void>;
        doFinalize: (taskId: string) => Promise<void>;
      };

      // Fix 2 Scenario 1 & Fix 3: build passes, test fails, Tester omits buildPassed and embeds secret
      const origRunRole = orch.runRole.bind(orch);
      orch.runRole = async () => ({
        runId: null as unknown as string,
        value: {
          passed: true,
          summary: `Tester finished cleanly for token ${SECRET_VALUE}`,
          total: 2,
          failed: 0,
          skipped: 0,
          buildPassed: null,
          commands: [`npm test --token=${SECRET_VALUE}`],
          failures: [`Unexpected mismatch with ${SECRET_VALUE}`],
          testsAdded: [],
        },
      });
      try {
        const taskRow = customApp.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
        await orch.test(taskRow, { controller: new AbortController() });
      } finally {
        orch.runRole = origRunRole;
      }

      const stored = customApp.ctx.orchestrator.testsOf(taskId).at(-1)!;
      // Fix 2 & Fix 4: buildPassed and testerPassed stay strictly self-reported.
      expect(stored.buildPassed).toBeNull();
      expect(stored.testerPassed).toBe(true);
      expect(stored.passed).toBe(false);
      expect(stored.checkResults).toEqual([
        {
          name: 'install',
          status: 'not_executed',
          command: null,
          exitCode: null,
          reason: 'No command configured',
        },
        {
          name: 'build',
          status: 'passed',
          command: 'node -e "process.exit(0)"',
          exitCode: 0,
          reason: null,
        },
        {
          name: 'test',
          status: 'failed',
          command: 'node -e "process.exit(1)"',
          exitCode: 1,
          reason: null,
        },
      ]);
      expect(classifyTestVerification(stored)).toEqual({
        state: 'failed',
        label: 'Failed',
        unverifiedRequired: [],
      });

      // Fix 3: stored test_results summary, log, and commands must redact secret while keeping readable text.
      expect(stored.summary).not.toContain(SECRET_VALUE);
      expect(stored.summary).toContain('Tester finished cleanly for token');
      expect(stored.log).not.toContain(SECRET_VALUE);
      expect(stored.log).toContain('Unexpected mismatch with');
      expect(stored.commands[0]).not.toContain(SECRET_VALUE);
      expect(stored.commands[0]).toContain('npm test --token=');

      // Fix 4: writeReport() must not flag `run` missing for multi-service project and separates gate/Harness/Tester.
      const taskRow2 = customApp.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
      const projectRow = customApp.ctx.db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .get()!;
      await orch.writeReport(taskRow2, projectRow, {
        summary: 'Summary',
        report: 'Report',
        docsUpdated: [],
        limitations: [],
        manualSteps: [],
        memory: [],
      });
      const doc = customApp.ctx.db
        .select()
        .from(documents)
        .where(eq(documents.taskId, taskId))
        .get()!;
      expect(doc.content).toContain('- Overall verification gate: Failed');
      expect(doc.content).toContain('- test: FAILED');
      expect(doc.content).toContain('- Outcome: Reported Passed');
      expect(doc.content).toContain('- Self-reported build: Not reported');
      expect(doc.content).not.toContain('Unconfigured project commands');
      expect(doc.content).not.toContain(SECRET_VALUE);

      // Fix 3: PR title must also be redacted before github.createPullRequest
      await orch.doFinalize(taskId);
      expect(createdPrs).toHaveLength(1);
      expect(createdPrs[0]!.title).not.toContain(SECRET_VALUE);
      expect(createdPrs[0]!.title).toContain('MS-1: Ship endpoint with');
      expect(createdPrs[0]!.body).not.toContain(SECRET_VALUE);
    } finally {
      await customApp.cleanup();
    }
  });

  it('classifies failed, build-failed+skipped, legacy null, missing-required, and verified checkResults accurately', () => {
    // 2. Build fails and test is skipped
    expect(
      classifyTestVerification({
        passed: false,
        checkResults: [
          {
            name: 'install',
            status: 'not_executed',
            command: null,
            exitCode: null,
            reason: 'No command configured',
          },
          { name: 'build', status: 'failed', command: 'npm run build', exitCode: 2, reason: null },
          {
            name: 'test',
            status: 'not_executed',
            command: 'npm test',
            exitCode: null,
            reason: 'Skipped because build failed',
          },
        ],
      }),
    ).toEqual({ state: 'failed', label: 'Failed', unverifiedRequired: [] });

    // 3. Legacy row with checkResults: null
    expect(
      classifyTestVerification({
        passed: true,
        checkResults: null,
      }),
    ).toEqual({
      state: 'legacy',
      label: 'Passed (independent check status not recorded)',
      unverifiedRequired: [],
    });

    // 4. Missing build or test entry never reports full verification
    expect(
      classifyTestVerification({
        passed: true,
        checkResults: [
          { name: 'build', status: 'passed', command: 'npm run build', exitCode: 0, reason: null },
        ],
      }),
    ).toEqual({
      state: 'partial',
      label: 'Partially verified (test not executed)',
      unverifiedRequired: ['test'],
    });
    expect(
      classifyTestVerification({
        passed: true,
        checkResults: [
          { name: 'install', status: 'passed', command: 'npm ci', exitCode: 0, reason: null },
        ],
      }),
    ).toEqual({
      state: 'partial',
      label: 'Partially verified (build, test not executed)',
      unverifiedRequired: ['build', 'test'],
    });

    // 5. Fully passing independent checks (build + test passed)
    expect(
      classifyTestVerification({
        passed: true,
        checkResults: [
          {
            name: 'install',
            status: 'not_executed',
            command: null,
            exitCode: null,
            reason: 'No command configured',
          },
          { name: 'build', status: 'passed', command: 'npm run build', exitCode: 0, reason: null },
          { name: 'test', status: 'passed', command: 'npm test', exitCode: 0, reason: null },
        ],
      }),
    ).toEqual({
      state: 'verified',
      label: 'Passed (independent checks verified)',
      unverifiedRequired: [],
    });
  });

  it('keeps Tester outcome, Harness checks, and overall gate distinct across failure, missed-change, and legacy-null cases', async () => {
    const customApp = await createTestApp({}, { orchestrator: { autoStart: false } });
    try {
      await customApp.app.inject({
        method: 'PATCH',
        url: '/api/settings',
        payload: { pipeline: { checkTestsFailWithoutChange: true } },
      });

      const repoDir = tempDir('af-tester-outcome-');
      dirs.push(repoDir);
      sh(repoDir, 'init', '--initial-branch=main');
      writeTree(repoDir, { 'app.js': 'export const x = 1;\n', 'README.md': '# App\n' });
      sh(repoDir, 'add', '-A');
      sh(repoDir, 'commit', '-m', 'init');

      const projRes = await customApp.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: {
          mode: 'existing',
          name: 'OutcomeSep',
          location: { kind: 'local', path: repoDir },
        },
      });
      const projectId = projRes.json().id as string;

      const { projects } = await import('../src/db/schema');
      const orch = customApp.ctx.orchestrator as unknown as {
        runRole: (...args: unknown[]) => Promise<{ runId: string; value: unknown }>;
        test: (
          task: typeof tasks.$inferSelect,
          driver: { controller: AbortController },
        ) => Promise<void>;
        writeReport: (
          task: typeof tasks.$inferSelect,
          project: unknown,
          doc: {
            summary: string;
            report: string;
            docsUpdated: string[];
            limitations: string[];
            manualSteps: string[];
            memory: { kind: string; title: string; content: string }[];
          },
        ) => Promise<void>;
      };

      // Edge Case 1: Tester returns passed=false with failed=null and buildPassed=null while Harness checks ALSO fail.
      await customApp.app.inject({
        method: 'PATCH',
        url: `/api/projects/${projectId}`,
        payload: {
          commands: {
            install: null,
            build: 'node -e "process.exit(1)"',
            test: 'node -e "process.exit(1)"',
            run: null,
          },
        },
      });
      const wt1 = tempDir('af-edge1-wt-');
      dirs.push(wt1);
      sh(repoDir, 'worktree', 'add', '-b', 'af/edge-1', wt1, 'main');
      const task1 = newId('tsk');
      customApp.ctx.db
        .insert(tasks)
        .values({
          id: task1,
          projectId,
          key: 'EDGE-1',
          title: 'Both fail',
          status: 'IN_TESTING',
          worktreePath: wt1,
          branchName: 'af/edge-1',
          baseBranch: 'main',
        })
        .run();
      orch.runRole = async (_task, _driver, role) => ({
        runId: null as unknown as string,
        value:
          role === 'reviewer'
            ? { verdict: 'APPROVE', summary: 'Tests look solid.', comments: [] }
            : {
                passed: false,
                summary: 'Tester observed failing assertions.',
                total: null,
                failed: null,
                skipped: null,
                buildPassed: null,
                commands: [],
                failures: [],
                testsAdded: [],
              },
      });
      await orch.test(customApp.ctx.db.select().from(tasks).where(eq(tasks.id, task1)).get()!, {
        controller: new AbortController(),
      });
      const stored1 = customApp.ctx.orchestrator.testsOf(task1).at(-1)!;
      expect(stored1.testerPassed).toBe(false);
      expect(stored1.passed).toBe(false);
      const proj1 = customApp.ctx.db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .get()!;
      await orch.writeReport(
        customApp.ctx.db.select().from(tasks).where(eq(tasks.id, task1)).get()!,
        proj1,
        {
          summary: 'S',
          report: 'R',
          docsUpdated: [],
          limitations: [],
          manualSteps: [],
          memory: [],
        },
      );
      const doc1 = customApp.ctx.db
        .select()
        .from(documents)
        .where(eq(documents.taskId, task1))
        .get()!;
      expect(doc1.content).toContain('- Overall verification gate: Failed');
      expect(doc1.content).toContain('- build: FAILED');
      expect(doc1.content).toContain('- Outcome: Reported Failed');

      // Edge Case 2: Tester passes & Harness build/test pass, but checkTestsCatchChange detects a missed change.
      await customApp.app.inject({
        method: 'PATCH',
        url: `/api/projects/${projectId}`,
        payload: {
          commands: {
            install: null,
            build: 'node -e "process.exit(0)"',
            test: 'node -e "process.exit(0)"',
            run: null,
          },
        },
      });
      const wt2 = tempDir('af-edge2-wt-');
      dirs.push(wt2);
      sh(repoDir, 'worktree', 'add', '-b', 'af/edge-2', wt2, 'main');
      writeFileSync(join(wt2, 'app.js'), 'export const x = 2;\n');
      sh(wt2, 'add', 'app.js');
      sh(wt2, 'commit', '-m', 'change app');
      const task2 = newId('tsk');
      customApp.ctx.db
        .insert(tasks)
        .values({
          id: task2,
          projectId,
          key: 'EDGE-2',
          title: 'Weak tests',
          status: 'IN_TESTING',
          worktreePath: wt2,
          branchName: 'af/edge-2',
          baseBranch: 'main',
        })
        .run();
      orch.runRole = async (_task, _driver, role) => ({
        runId: null as unknown as string,
        value:
          role === 'reviewer'
            ? { verdict: 'APPROVE', summary: 'Tests look solid.', comments: [] }
            : {
                passed: true,
                summary: 'Tester suite green.',
                total: 2,
                failed: 0,
                skipped: 0,
                buildPassed: true,
                commands: ['node test'],
                failures: [],
                testsAdded: [],
              },
      });
      await orch.test(customApp.ctx.db.select().from(tasks).where(eq(tasks.id, task2)).get()!, {
        controller: new AbortController(),
      });
      const stored2 = customApp.ctx.orchestrator.testsOf(task2).at(-1)!;
      expect(stored2.testerPassed).toBe(true);
      expect(stored2.passed).toBe(false);
      await orch.writeReport(
        customApp.ctx.db.select().from(tasks).where(eq(tasks.id, task2)).get()!,
        proj1,
        {
          summary: 'S',
          report: 'R',
          docsUpdated: [],
          limitations: [],
          manualSteps: [],
          memory: [],
        },
      );
      const doc2 = customApp.ctx.db
        .select()
        .from(documents)
        .where(eq(documents.taskId, task2))
        .get()!;
      expect(doc2.content).toContain('- Overall verification gate: Failed');
      expect(doc2.content).toContain('- build: PASSED');
      expect(doc2.content).toContain('- test: PASSED');
      expect(doc2.content).toContain('- Outcome: Reported Passed — 2 tests, 0 failed');

      // Edge Case 3: Legacy record with tester_passed = NULL and check_results = NULL
      const task3 = newId('tsk');
      customApp.ctx.db
        .insert(tasks)
        .values({
          id: task3,
          projectId,
          key: 'EDGE-3',
          title: 'Legacy row',
          status: 'DOCUMENTING',
          worktreePath: wt2,
          branchName: 'af/edge-2',
          baseBranch: 'main',
        })
        .run();
      customApp.ctx.db
        .insert(testResults)
        .values({
          id: newId('test'),
          taskId: task3,
          runId: null,
          passed: true,
          testerPassed: null,
          buildPassed: null,
          checkResults: null,
          commands: ['npm test'],
          summary: 'Legacy run',
          log: '',
        })
        .run();
      expect(customApp.ctx.orchestrator.testsOf(task3)[0]!.testerPassed).toBeNull();
      await orch.writeReport(
        customApp.ctx.db.select().from(tasks).where(eq(tasks.id, task3)).get()!,
        proj1,
        {
          summary: 'S',
          report: 'R',
          docsUpdated: [],
          limitations: [],
          manualSteps: [],
          memory: [],
        },
      );
      const doc3 = customApp.ctx.db
        .select()
        .from(documents)
        .where(eq(documents.taskId, task3))
        .get()!;
      expect(doc3.content).toContain('- Outcome: Not recorded (legacy test run)');
    } finally {
      await customApp.cleanup();
    }
  });

  it('redacts secrets in manual GitHub PRs, local merge commits, reviews, checkpoints, and notifications', async () => {
    const customApp = await createTestApp(
      {},
      { github: { ghCommand: '/nonexistent/gh' }, orchestrator: { autoStart: false } },
    );
    try {
      const SECRET_VALUE = 'ghp_manual_pr_and_leak_secret_123456'; // gforge:allow — fake secret value (redacted by exact-value match, not shape regex)
      customApp.ctx.secrets.set('git.pat', SECRET_VALUE);

      const createdPrs: { head: string; base: string; title: string; body: string }[] = [];
      const gh = customApp.ctx.github as unknown as {
        status: () => Promise<{ connected: boolean; username: string | null }>;
        push: (localPath: string, repo: string, branch: string) => Promise<void>;
        createPullRequest: (
          repo: string,
          opts: { head: string; base: string; title: string; body: string },
        ) => Promise<{ number: number; url: string }>;
      };
      gh.status = async () => ({ connected: true, username: 'octocat' });
      gh.push = async () => {};
      gh.createPullRequest = async (_repo, opts) => {
        createdPrs.push(opts);
        return {
          number: createdPrs.length,
          url: `https://github.com/acme/app/pull/${createdPrs.length}`,
        };
      };

      const bareRemote = tempDir('af-manual-pr-remote-');
      dirs.push(bareRemote);
      sh(bareRemote, 'init', '--bare');

      const repoDir = tempDir('af-manual-pr-redact-');
      dirs.push(repoDir);
      sh(repoDir, 'init', '--initial-branch=main');
      writeTree(repoDir, { 'README.md': '# Repo\n' });
      sh(repoDir, 'add', '-A');
      sh(repoDir, 'commit', '-m', 'init');
      sh(repoDir, 'remote', 'add', 'origin', bareRemote);
      sh(repoDir, 'push', '-u', 'origin', 'main');

      const projRes = await customApp.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: {
          mode: 'existing',
          name: 'ManualPrProj',
          location: { kind: 'local', path: repoDir },
        },
      });
      const projectId = projRes.json().id as string;
      const { checkpoints, projects, reviewComments, reviews } = await import('../src/db/schema');
      customApp.ctx.db
        .update(projects)
        .set({ githubRepo: 'acme/app' })
        .where(eq(projects.id, projectId))
        .run();

      // Create branch `af/man-1` with a change so branch exists for manual PR
      sh(repoDir, 'checkout', '-b', 'af/man-1');
      writeFileSync(join(repoDir, 'feature.txt'), 'hello\n');
      sh(repoDir, 'add', '-A');
      sh(repoDir, 'commit', '-m', 'feature commit');
      sh(repoDir, 'checkout', 'main');

      const taskId = newId('tsk');
      customApp.ctx.db
        .insert(tasks)
        .values({
          id: taskId,
          projectId,
          key: 'MAN-1',
          title: `Task title with ${SECRET_VALUE}`,
          description: `Fallback description carrying ${SECRET_VALUE}`,
          status: 'DOCUMENTING',
          branchName: 'af/man-1',
          baseBranch: 'main',
        })
        .run();

      // 1) Explicit title & body via POST /api/projects/:id/git/pull-request
      const explicitRes = await customApp.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/git/pull-request`,
        payload: {
          branch: 'af/man-1',
          base: 'main',
          title: `Explicit PR with ${SECRET_VALUE}`,
          body: `Explicit body with ${SECRET_VALUE}`,
        },
      });
      expect(explicitRes.statusCode).toBe(200);

      // 2) Fallback to task.title and task.description
      const fallbackRes = await customApp.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/git/pull-request`,
        payload: { branch: 'af/man-1', base: 'main' },
      });
      expect(fallbackRes.statusCode).toBe(200);

      expect(createdPrs).toHaveLength(2);
      expect(createdPrs[0]!.title).not.toContain(SECRET_VALUE);
      expect(createdPrs[0]!.title).toContain('Explicit PR with');
      expect(createdPrs[0]!.body).not.toContain(SECRET_VALUE);
      expect(createdPrs[0]!.body).toContain('Explicit body with');
      expect(createdPrs[1]!.title).not.toContain(SECRET_VALUE);
      expect(createdPrs[1]!.title).toContain('MAN-1: Task title with');
      expect(createdPrs[1]!.body).not.toContain(SECRET_VALUE);
      expect(createdPrs[1]!.body).toContain('Fallback description carrying');

      // 3) Orchestrator saveReview, pauseFor checkpoint + lastError, notify, and local merge commit message
      const notifications: { title: string; message?: string }[] = [];
      customApp.ctx.bus.subscribe((e) => {
        if (e.type === 'notification') {
          notifications.push(e.payload as { title: string; message?: string });
        }
      });

      const orch = customApp.ctx.orchestrator as unknown as {
        saveReview: (
          taskId: string,
          runId: string | null,
          reviewer: 'agent' | 'human',
          r: {
            verdict: 'APPROVE' | 'CHANGES_REQUESTED';
            summary: string;
            comments: {
              file?: string | null;
              line?: number | null;
              severity: 'major';
              body: string;
            }[];
          },
        ) => string;
        pauseFor: (
          task: typeof tasks.$inferSelect,
          status: 'PAUSED_QUOTA' | 'PAUSED_AUTH',
          reason: string,
          resetAt: number | null,
          detail: string,
          run: { role: 'developer'; engineId: string; sessionId: string | null; partial: string },
        ) => void;
        doFinalize: (taskId: string) => Promise<void>;
      };

      const revId = orch.saveReview(taskId, null, 'agent', {
        verdict: 'CHANGES_REQUESTED',
        summary: `Review summary leaked ${SECRET_VALUE}`,
        comments: [
          { file: 'feature.txt', line: 1, severity: 'major', body: `Fix ${SECRET_VALUE}` },
        ],
      });
      const revRow = customApp.ctx.db.select().from(reviews).where(eq(reviews.id, revId)).get()!;
      const revComment = customApp.ctx.db
        .select()
        .from(reviewComments)
        .where(eq(reviewComments.reviewId, revId))
        .get()!;
      expect(revRow.summary).not.toContain(SECRET_VALUE);
      expect(revRow.summary).toContain('Review summary leaked');
      expect(revComment.body).not.toContain(SECRET_VALUE);

      orch.pauseFor(
        customApp.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!,
        'PAUSED_AUTH',
        `Auth issue ${SECRET_VALUE}`,
        null,
        `Detail containing ${SECRET_VALUE}`,
        {
          role: 'developer',
          engineId: 'codex',
          sessionId: null,
          partial: `Partial with ${SECRET_VALUE}`,
        },
      );
      const chk = customApp.ctx.db
        .select()
        .from(checkpoints)
        .where(eq(checkpoints.taskId, taskId))
        .get()!;
      const pausedTask = customApp.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
      expect(chk.notes).not.toContain(SECRET_VALUE);
      expect(chk.notes).toContain('Partial with');
      expect(pausedTask.pipelineState.lastError?.message).not.toContain(SECRET_VALUE);
      expect(notifications.some((n) => JSON.stringify(n).includes(SECRET_VALUE))).toBe(false);

      // Local merge strategy commit message redaction
      const wtMerge = tempDir('af-merge-secret-wt-');
      dirs.push(wtMerge);
      sh(repoDir, 'worktree', 'add', '-b', 'af/man-2', wtMerge, 'main');
      writeFileSync(join(wtMerge, 'm2.txt'), 'ok\n');
      sh(wtMerge, 'add', '-A');
      sh(wtMerge, 'commit', '-m', 'm2 commit');
      const taskMergeId = newId('tsk');
      customApp.ctx.db
        .insert(tasks)
        .values({
          id: taskMergeId,
          projectId,
          key: 'MAN-2',
          title: `Local merge ${SECRET_VALUE}`,
          status: 'DOCUMENTING',
          branchName: 'af/man-2',
          worktreePath: wtMerge,
          baseBranch: 'main',
        })
        .run();
      await customApp.app.inject({
        method: 'PATCH',
        url: `/api/projects/${projectId}`,
        payload: { pipeline: { mergeStrategy: 'direct' } },
      });
      await orch.doFinalize(taskMergeId);
      const commitMsg = sh(repoDir, 'log', '-1', '--pretty=%B', 'main');
      expect(commitMsg).not.toContain(SECRET_VALUE);
      expect(commitMsg).toContain('Merge MAN-2: Local merge');
    } finally {
      await customApp.cleanup();
    }
  });
});
