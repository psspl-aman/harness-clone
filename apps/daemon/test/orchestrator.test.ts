import type { AnyAppEvent, PlannerTask } from '@ai-harness/shared';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentRuns, documents, memoryEntries, reviewComments, testResults } from '../src/db/schema';
import {
  claudeLimitStream,
  claudeStream,
  FIXTURES,
  makeFakeCli,
  type FakeCli,
  type FakeResponse,
} from './fake-cli';
import { HandoffService } from '../src/services/handoff';
import { createTestApp, GIT_ID, installFakeEngine, tempDir, type TestApp } from './helpers';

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
const reply = (text: string, extra: Partial<FakeResponse> = {}): FakeResponse => ({
  match: '-p',
  stdout: claudeStream(text),
  ...extra,
});
const role = (name: string, text: string, extra: Partial<FakeResponse> = {}) =>
  reply(text, { stdinIncludes: `# Role: ${name}`, ...extra });

const FAKE_ENV = 'TOKEN=leak'; // gforge:allow — fake secret proving .env files are never committed
const APPROVE = JSON.stringify({ verdict: 'APPROVE', summary: 'Looks good.', comments: [] });
const CHANGES = JSON.stringify({
  verdict: 'changes requested',
  summary: 'Missing a test.',
  comments: [{ file: 'src/a.txt', line: 1, severity: 'major', body: 'Add a test' }],
});
const PASS = JSON.stringify({
  passed: true,
  summary: 'All tests pass.',
  total: 3,
  failed: 0,
  commands: ['npm test'],
});
const DOC = JSON.stringify({
  summary: 'Delivered the feature.',
  report: 'Added the feature file.',
  docsUpdated: ['README.md'],
  memory: [
    {
      kind: 'decision',
      title: 'Plain text storage',
      content: 'Features are stored as .txt files.',
    },
  ],
  limitations: ['No UI yet'],
});
const reviewer = (extra: Partial<FakeResponse> = {}) => role('Reviewer', APPROVE, extra);
const tester = () => role('Tester', PASS);
const documenter = () =>
  role('Documenter', DOC, { writeFiles: { 'README.md': '# Project\n\nNow with features.\n' } });
const developer = (key: string, files: Record<string, string>, extra: Partial<FakeResponse> = {}) =>
  role('Developer', `Implemented ${key}.`, {
    stdinIncludes: ['# Role: Developer', `Task ${key}:`],
    writeFiles: files,
    ...extra,
  });

const script = (...r: FakeResponse[]) => agent.setResponses([...BASE, ...r]);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const pt = (ref: string, title: string, dependsOn: string[] = []): PlannerTask => ({
  ref,
  title,
  description: `Implement ${title}`,
  type: 'feature',
  priority: 'medium',
  complexity: 's',
  acceptanceCriteria: [`${title} works`],
  affectedAreas: [],
  dependsOn,
  subtasks: [],
  suggestedEngines: {},
});

async function setupApp(home?: string) {
  t = await createTestApp(home ? { AI_HARNESS_HOME: home } : {}, {
    orchestrator: { autoStart: false },
  });
  events.length = 0;
  t.ctx.bus.subscribe((e) => events.push(e));
  await t.app.inject({
    method: 'PATCH',
    url: '/api/engines/claude-code',
    payload: { binaryPath: agent.path },
  });
  await t.ctx.engines.refresh('claude-code');
}

beforeEach(async () => {
  root = tempDir('af-orch-');
  agent = makeFakeCli(root, 'claude');
  script();
  await setupApp();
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
});
afterEach(async () => {
  await t.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function plan(...items: PlannerTask[]) {
  const p = t.ctx.tasks.createPlan(projectId, null, {
    goal: 'Ship',
    scope: '',
    outOfScope: '',
    architectureNotes: '',
    risks: [],
    assumptions: [],
  });
  const created = t.ctx.tasks.createFromPlanner(projectId, p.id, null, items);
  return { planId: p.id, tasks: created };
}
const approveAll = (planId: string) =>
  t.app.inject({ method: 'POST', url: `/api/plans/${planId}/approve`, payload: {} });
const task = (id: string) => t.ctx.tasks.get(id);
const statuses = (id: string) => t.ctx.tasks.history(id).map((h) => h.to);
const setProject = (payload: object) =>
  t.app.inject({ method: 'PATCH', url: `/api/projects/${projectId}`, payload });
const waitFor = async (fn: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await t.ctx.orchestrator.tick();
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe('pipeline: happy path', () => {
  // Windows: a multi-task pipeline spawning many engine CLIs through cmd.exe shims exceeds the test
  // budget (each spawn carries cmd.exe cold-start cost). The daemon runs it fine. Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'builds dependent tasks in worktrees and merges them into the working branch',
    async () => {
      script(
        developer('SA-1', { 'src/a.txt': 'feature a\n' }),
        developer('SA-2', { 'src/b.txt': 'feature b\n' }),
        reviewer(),
        tester(),
        documenter(),
      );
      const { planId, tasks } = plan(pt('T1', 'Feature A'), pt('T2', 'Feature B', ['T1']));
      await approveAll(planId);
      await t.ctx.orchestrator.tick();
      expect(task(tasks[1]!.id)).toMatchObject({
        status: 'BLOCKED',
        statusReason: 'Waiting for SA-1',
      });
      await t.ctx.orchestrator.idle();

      for (const x of tasks) expect(task(x.id).status).toBe('DONE');
      expect(statuses(tasks[0]!.id)).toEqual([
        'DRAFT',
        'APPROVED',
        'QUEUED',
        'IN_DEVELOPMENT',
        'IN_REVIEW',
        'IN_TESTING',
        'DOCUMENTING',
        'DONE',
      ]);
      expect(statuses(tasks[1]!.id)).toContain('BLOCKED');
      // Both changes landed on main through no-ff merges; the user's checkout is clean.
      expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('feature a\n');
      expect(readFileSync(join(repo, 'src/b.txt'), 'utf8')).toBe('feature b\n');
      expect(git(repo, 'log', '--merges', '--format=%s')).toMatch(
        /Merge SA-2: Feature B\nMerge SA-1: Feature A/,
      );
      expect(git(repo, 'status', '--porcelain')).toBe('');
      // Worktrees and task branches are cleaned up.
      expect(git(repo, 'branch', '--list', 'af/*')).toBe('');
      expect(existsSync(join(t.home, 'worktrees', projectId, 'SA-1'))).toBe(false);
      // SA-2's developer saw SA-1's work (its worktree branched from the updated main).
      const dev2 = agent
        .calls()
        .find((c) => c.stdin.includes('Task SA-2:') && c.stdin.includes('# Role: Developer'))!;
      expect(dev2.stdin).toContain('## Already completed dependencies\n- SA-1 Feature A');
      expect(dev2.args).toEqual(
        expect.arrayContaining(['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash']),
      );
      expect(agent.calls().find((c) => c.stdin.includes('# Role: Reviewer'))!.args).toEqual(
        expect.arrayContaining(['--permission-mode', 'dontAsk']),
      );

      // Records: runs per role, review, tests, report and memory.
      const runs = t.ctx.db
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.taskId, tasks[0]!.id))
        .all();
      // The second Reviewer run is the test review, after the tests pass.
      expect(runs.map((r) => r.role)).toEqual([
        'developer',
        'reviewer',
        'tester',
        'reviewer',
        'documenter',
      ]);
      expect(runs[0]!.filesChanged).toEqual(['src/a.txt']);
      expect(runs[0]!.diff).toContain('+feature a');
      const report = (
        await t.app.inject({ method: 'GET', url: `/api/tasks/${tasks[0]!.id}/report` })
      ).json();
      expect(report.content).toContain('# SA-1: Feature A');
      expect(report.content).toContain('`src/a.txt` — added, +1 −0');
      expect(report.content).toContain('| developer | 1 |');
      expect(report.content).toContain('No UI yet');
      expect(
        t.ctx.db
          .select()
          .from(memoryEntries)
          .where(eq(memoryEntries.source, 'documenter'))
          .all()
          .map((m) => m.title),
      ).toEqual(expect.arrayContaining(['SA-1: Feature A', 'Plain text storage']));
      // Task memory carries the summary, decisions, files touched and limitations.
      const taskMem = t.ctx.db
        .select()
        .from(memoryEntries)
        .where(eq(memoryEntries.scope, 'task'))
        .all()
        .find((m) => m.title === 'SA-1: Feature A')!;
      expect(taskMem.content).toContain('Delivered the feature.');
      expect(taskMem.content).toContain(
        'Decisions:\n- Plain text storage: Features are stored as .txt files.',
      );
      expect(taskMem.content).toMatch(/Files touched: .*src\/a\.txt/);
      expect(taskMem.content).toContain('Known limitations: No UI yet');
      const diff = (
        await t.app.inject({ method: 'GET', url: `/api/tasks/${tasks[0]!.id}/diff` })
      ).json();
      expect(diff.files.map((f: { path: string }) => f.path).sort()).toEqual([
        'README.md',
        'src/a.txt',
      ]);
      expect(task(tasks[0]!.id).pipeline.tokens).toBeGreaterThan(0);
      expect(events.some((e) => e.type === 'notification' && e.payload.title === 'SA-1 done')).toBe(
        true,
      );
    },
  );

  it('never commits secret files the agent creates, and tells the Reviewer why', async () => {
    script(
      developer('SA-1', {
        'src/a.txt': 'a',
        // A .gitignore without secret rules: only AI Harness's commit filter stops them.
        '.gitignore': 'node_modules/\n',
        '.env': FAKE_ENV,
        '.env.example': 'TOKEN=\n',
        'id.pem': 'KEY',
      }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('DONE');
    const tracked = git(repo, 'ls-files').split('\n');
    expect(tracked).toContain('.env.example');
    expect(tracked).not.toContain('.env');
    expect(tracked).not.toContain('id.pem');
    expect(existsSync(join(repo, '.env'))).toBe(false);

    const review = agent.calls().find((c) => c.stdin.includes('# Role: Reviewer\n'))!.stdin;
    expect(review).toContain('## Files withheld from git by AI Harness\n');
    expect(review).toMatch(/^- \.env$/m);
    expect(review).toMatch(/^- id\.pem$/m);
    expect(review).not.toMatch(/^- \.env\.example$/m);
  });
});

describe('pipeline: fix loops', () => {
  it('sends review feedback to the Fixer and re-reviews', async () => {
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      reviewer({ stdout: claudeStream(CHANGES), once: true }),
      reviewer(),
      role('Fixer', 'Added the test.', { writeFiles: { 'test/a.test.txt': 'ok' } }),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id)).toMatchObject({ status: 'DONE', pipeline: { fixLoops: 1 } });
    expect(statuses(id)).toEqual([
      'DRAFT',
      'APPROVED',
      'QUEUED',
      'IN_DEVELOPMENT',
      'IN_REVIEW',
      'FIXING',
      'IN_REVIEW',
      'IN_TESTING',
      'DOCUMENTING',
      'DONE',
    ]);
    const fixer = agent.calls().find((c) => c.stdin.includes('# Role: Fixer'))!;
    expect(fixer.stdin).toContain('[major] src/a.txt:1 Add a test');
    expect(t.ctx.db.select().from(reviewComments).all()).toMatchObject([
      { severity: 'major', body: 'Add a test' },
    ]);
    expect(existsSync(join(repo, 'test/a.test.txt'))).toBe(true);
  });

  it("verifies with the project's own commands, not just the Tester's word", async () => {
    await setProject({ commands: { test: 'test -f src/fixed.txt && echo verified' } });
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      reviewer(),
      tester(),
      role('Fixer', 'Created the missing file.', { writeFiles: { 'src/fixed.txt': 'ok' } }),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(statuses(id)).toEqual([
      'DRAFT',
      'APPROVED',
      'QUEUED',
      'IN_DEVELOPMENT',
      'IN_REVIEW',
      'IN_TESTING',
      'FIXING',
      'IN_TESTING',
      'DOCUMENTING',
      'DONE',
    ]);
    const results = t.ctx.db.select().from(testResults).where(eq(testResults.taskId, id)).all();
    expect(results.map((r) => r.passed)).toEqual([false, true]);
    expect(results[0]!.summary).toMatch(/AI Harness's own checks failed/);
    expect(results[0]!.log).toContain('$ test -f src/fixed.txt && echo verified');
    expect(results[1]!.log).toContain('verified');
    expect(agent.calls().find((c) => c.stdin.includes('# Role: Fixer'))!.stdin).toContain(
      "Output of AI Harness's own checks",
    );
  });

  it('escalates to you after the fix-loop limit, and retry grants another round', async () => {
    await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { pipeline: { maxFixLoops: 1 } },
    });
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      role('Reviewer', CHANGES),
      role('Fixer', 'Tried.'),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id)).toMatchObject({ status: 'NEEDS_HUMAN', pipeline: { fixLoops: 1 } });
    expect(task(id).statusReason).toMatch(/Still failing after 1 fix attempt: Missing a test/);
    script(role('Fixer', 'Fixed for real.'), reviewer(), tester(), documenter());
    await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/retry` });
    await t.ctx.orchestrator.idle();
    expect(task(id).status).toBe('DONE');
  });
});

describe('subtasks and timing', () => {
  it('ticks subtasks the agents report, completes the rest when done, and tracks time', async () => {
    await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { pipeline: { requireHumanReviewBeforeMerge: true } },
    });
    script(
      role('Developer', 'Implemented SA-1.\n\nSubtasks done: 1', {
        stdinIncludes: ['# Role: Developer', 'Task SA-1:'],
        writeFiles: { 'src/a.txt': 'a' },
      }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan({
      ...pt('T1', 'Feature A'),
      subtasks: ['Write the parser', 'Wire it into the CLI'],
    });
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id).status).toBe('NEEDS_HUMAN');
    // The developer said it finished the first one.
    expect(task(id).subtasks.map((x) => x.done)).toEqual([true, false]);
    const dev = agent.calls().find((c) => c.stdin.includes('# Role: Developer'))!;
    expect(dev.stdin).toContain('1. [ ] Write the parser\n2. [ ] Wire it into the CLI');
    expect(dev.stdin).toContain('`Subtasks done: <numbers>`');

    await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/approve-merge` });
    await t.ctx.orchestrator.idle();
    const done = task(id);
    expect(done.status).toBe('DONE');
    expect(done.subtasks.map((x) => x.done)).toEqual([true, true]);
    expect(done.timing.spentMs).toBeGreaterThan(0);
    expect(done.timing.runningSince).toBeNull();
    expect(done.timing.startedAt).toBeLessThanOrEqual(done.timing.finishedAt!);
  }, 30_000);
});

describe('handoff notes', () => {
  it('keeps PROJECT.md and per-task notes, out of git, and shows them to every agent', async () => {
    script(
      developer(
        'SA-1',
        { 'src/a.txt': 'a\n' },
        // The agent can read its task's notes inside the worktree.
        { shell: 'cp .ai-harness/tasks/SA-1.md seen-by-agent.md' },
      ),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const a = tasks[0]!.id;
    expect(task(a).status).toBe('DONE');

    // What the developer saw: the task spec in the worktree copy.
    expect(readFileSync(join(repo, 'seen-by-agent.md'), 'utf8')).toContain('# SA-1: Feature A');
    const dev = agent.calls().find((c) => c.stdin.includes('# Role: Developer'))!;
    expect(dev.stdin).toContain('## Handoff notes');
    expect(dev.stdin).toContain('`.ai-harness/tasks/SA-1.md`');
    expect(dev.stdin).not.toContain('You are taking over');

    // Never committed: neither in the merged history nor as a tracked file.
    expect(git(repo, 'ls-files')).not.toMatch(/\.ai-harness/);

    // Files in the project folder reflect the finished pipeline.
    await waitFor(() =>
      readFileSync(join(repo, '.ai-harness/PROJECT.md'), 'utf8').includes('| SA-1 | DONE'),
    );
    const project = readFileSync(join(repo, '.ai-harness/PROJECT.md'), 'utf8');
    expect(project).toContain('# Shop App — project handoff');
    expect(project).toContain('[notes](tasks/SA-1.md)');
    await waitFor(() =>
      readFileSync(join(repo, '.ai-harness/tasks/SA-1.md'), 'utf8').includes('## Report'),
    );
    const notes = readFileSync(join(repo, '.ai-harness/tasks/SA-1.md'), 'utf8');
    expect(notes).toContain('- **Status:** DONE');
    expect(notes).toContain('## Agent runs (oldest first)');
    expect(notes).toMatch(/· Developer · .* · succeeded/);
    expect(notes).toContain('Implemented SA-1.');
    expect(notes).toContain('## Latest test review — approved');
    expect(notes).toContain('## Latest tests — passed');
    expect(notes).toContain('Delivered the feature.');

    // A different engine taking over gets what earlier agents did, inline.
    const handoff = new HandoffService({
      db: t.ctx.db,
      bus: t.ctx.bus,
      settings: t.ctx.settings,
      tasks: t.ctx.tasks,
      engines: t.ctx.engines,
      log: t.app.log,
    });
    handoff.setSource(t.ctx.orchestrator);
    const takeover = handoff.prepareRun(a, 'fixer', 'codex', repo);
    expect(takeover).toContain('## You are taking over (Fixer on OpenAI Codex)');
    expect(takeover).toContain('Implemented SA-1.');
    expect(takeover).toContain('Latest review: approved');
    expect(handoff.prepareRun(a, 'fixer', 'claude-code', repo)).not.toContain('taking over');

    // Turning it off removes the files.
    await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { memory: { handoffFiles: false } },
    });
    await waitFor(() => !existsSync(join(repo, '.ai-harness/PROJECT.md')));
    expect(existsSync(join(repo, '.ai-harness/tasks'))).toBe(false);
    expect(handoff.prepareRun(a, 'developer', 'claude-code', repo)).toBe('');
  }, 30_000);
});

describe('pipeline: failures and pauses', () => {
  it('pauses on a usage limit with the reset time, and resumes the same step', async () => {
    const resetSec = Math.floor(Date.now() / 1000) + 3600;
    script(
      {
        match: '-p',
        stdinIncludes: '# Role: Developer',
        stdout: claudeLimitStream(resetSec),
        exitCode: 1,
        once: true,
      },
      developer('SA-1', { 'src/a.txt': 'a' }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id)).toMatchObject({
      status: 'PAUSED_QUOTA',
      pipeline: { resumeAt: resetSec * 1000 },
    });
    expect(task(id).statusReason).toMatch(/Claude Code usage limit reached — resumes at/);
    await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/resume` });
    expect(task(id).status).toBe('IN_DEVELOPMENT');
    await t.ctx.orchestrator.idle();
    expect(task(id).status).toBe('DONE');
  });

  it('"Fix with agent" on a failed task sends it to the Fixer, then review and tests', async () => {
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      role('Reviewer', '', { stdout: '', stderr: 'segfault', exitCode: 1 }),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id)).toMatchObject({ status: 'FAILED', openErrors: 1 });

    // The failure shows up in the Errors panel; fixing it fixes the task in place.
    const err = (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json()[0];
    expect(err).toMatchObject({ source: 'task', taskId: id });
    script(
      role('Fixer', 'Fixed the crash.', {
        stdinIncludes: ['# Role: Fixer', 'The pipeline failed on this task', 'segfault'],
        writeFiles: { 'src/a.txt': 'a fixed' },
      }),
      reviewer(),
      tester(),
      documenter(),
    );
    const fixed = await t.app.inject({ method: 'POST', url: `/api/errors/${err.id}/fix` });
    expect(fixed.json()).toMatchObject({ status: 'fixing', fixTaskId: id });
    expect(task(id).status).toBe('FIXING');
    await t.ctx.orchestrator.idle();
    expect(task(id)).toMatchObject({ status: 'DONE', openErrors: 0 });
    expect(statuses(id).slice(-6)).toEqual([
      'FAILED',
      'FIXING',
      'IN_REVIEW',
      'IN_TESTING',
      'DOCUMENTING',
      'DONE',
    ]);
    expect(
      (await t.app.inject({ url: `/api/projects/${projectId}/errors` })).json()[0].status,
    ).toBe('resolved');
    // Not available for tasks that haven't failed.
    expect((await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/fix` })).statusCode).toBe(
      409,
    );
  });

  it('retries a crashed step once, then fails; retry resumes at that step', async () => {
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      role('Reviewer', '', { stdout: '', stderr: 'segfault', exitCode: 1 }),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id).status).toBe('FAILED');
    expect(task(id).pipeline.lastError).toMatch(/reviewer failed on Claude Code/);
    expect(
      t.ctx.db.select().from(agentRuns).where(eq(agentRuns.role, 'reviewer')).all(),
    ).toHaveLength(2);
    script(reviewer(), tester(), documenter());
    await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/retry` });
    expect(task(id).status).toBe('IN_REVIEW');
    await t.ctx.orchestrator.idle();
    expect(task(id).status).toBe('DONE');
  });

  it('gives a transient network failure an extra retry (3 attempts) and recovers', async () => {
    // A network error (ECONNRESET) gets up to 3 attempts; a hard error would fail after 2. Two
    // network failures then a success proves the extra, transient-only retry.
    const netFail = {
      match: '-p',
      stdinIncludes: '# Role: Developer',
      stdout: '',
      stderr: 'read ECONNRESET',
      exitCode: 1,
      once: true,
    };
    script(
      netFail,
      netFail,
      developer('SA-1', { 'src/a.txt': 'recovered\n' }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    const id = tasks[0]!.id;
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    expect(task(id).status).toBe('DONE');
    // Three developer attempts were recorded (two transient failures, then success).
    const devRuns = t.ctx.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.taskId, id))
      .all()
      .filter((r) => r.role === 'developer');
    expect(devRuns).toHaveLength(3);
  });

  it('pauses, resumes and cancels running tasks', async () => {
    script(
      developer('SA-1', { 'src/a.txt': 'a' }, { sleepMs: 4000, once: true }),
      developer('SA-1', { 'src/a.txt': 'a' }),
      reviewer(),
      tester(),
      documenter(),
      developer('SA-2', {}, { sleepMs: 10_000 }),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'), pt('T2', 'Feature B'));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const [a, b] = [tasks[0]!.id, tasks[1]!.id];
    await waitFor(() => task(a).pipeline.activeRole === 'developer');
    await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/pause` });
    expect(task(a)).toMatchObject({ status: 'PAUSED_MANUAL' });
    await t.app.inject({ method: 'POST', url: `/api/tasks/${b}/cancel` });
    expect(task(b).status).toBe('CANCELLED');
    await t.ctx.orchestrator.idle();
    expect(task(a).status).toBe('PAUSED_MANUAL');
    await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/resume` });
    await t.ctx.orchestrator.idle();
    expect(task(a).status).toBe('DONE');
    expect(existsSync(join(t.home, 'worktrees', projectId, 'SA-2'))).toBe(false);
  }, 30_000); // several real CLI processes; slow under a fully loaded test run

  it('drops a cancelled dependency so its dependents still build, and can restore it', async () => {
    script(
      developer('SA-1', { 'src/a.txt': 'half done' }, { sleepMs: 10_000 }),
      developer('SA-2', { 'src/b.txt': 'b' }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'), pt('T2', 'Feature B', ['T1']));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const [a, b] = [tasks[0]!.id, tasks[1]!.id];
    await waitFor(() => task(a).pipeline.activeRole === 'developer');
    expect(task(b)).toMatchObject({ status: 'BLOCKED', statusReason: 'Waiting for SA-1' });
    await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/cancel` });
    await t.ctx.orchestrator.idle();
    expect(task(a).status).toBe('CANCELLED');
    expect(task(b).status).toBe('DONE');
    // The cancelled task's partial work was not merged in along with its dependent.
    expect(existsSync(join(repo, 'src/a.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'src/b.txt'), 'utf8')).toBe('b');

    const restored = await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/unapprove` });
    expect(restored.json()).toMatchObject({ status: 'DRAFT' });
  }, 30_000);

  it('resumes a cancelled task at its step, keeping its work', async () => {
    script(
      developer('SA-1', { 'src/a.txt': 'part one\n' }, { sleepMs: 10_000, once: true }),
      developer('SA-1', { 'src/a2.txt': 'part two\n' }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const a = tasks[0]!.id;
    await waitFor(() => task(a).pipeline.activeRole === 'developer');
    // Let the fake agent write its file before we cancel mid-run.
    await waitFor(() => existsSync(join(t.home, 'worktrees', projectId, 'SA-1', 'src/a.txt')));
    await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/cancel` });
    await t.ctx.orchestrator.idle();
    expect(task(a).status).toBe('CANCELLED');
    // The partial work was saved on the branch before the worktree was removed.
    const branch = task(a).pipeline.branch!;
    expect(git(repo, 'show', `${branch}:src/a.txt`)).toBe('part one');

    const res = await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/resume` });
    expect(res.json()).toMatchObject({ status: 'IN_DEVELOPMENT', statusReason: 'Resumed by you' });
    await t.ctx.orchestrator.idle();
    expect(task(a).status).toBe('DONE');
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('part one\n');
    expect(readFileSync(join(repo, 'src/a2.txt'), 'utf8')).toBe('part two\n');
  }, 30_000);

  it('restarts a cancelled task from scratch, discarding its branch', async () => {
    script(
      developer('SA-1', { 'src/old.txt': 'old\n' }, { sleepMs: 10_000, once: true }),
      developer('SA-1', { 'src/new.txt': 'new\n' }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const a = tasks[0]!.id;
    await waitFor(() => existsSync(join(t.home, 'worktrees', projectId, 'SA-1', 'src/old.txt')));
    await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/cancel` });
    await t.ctx.orchestrator.idle();
    const branch = task(a).pipeline.branch!;

    const res = await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/restart` });
    expect(res.statusCode).toBe(200);
    expect(git(repo, 'branch', '--list', branch)).toBe('');
    await t.ctx.orchestrator.idle();
    expect(task(a).status).toBe('DONE');
    expect(existsSync(join(repo, 'src/old.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'src/new.txt'), 'utf8')).toBe('new\n');
    expect(statuses(a).join(' ')).toContain('CANCELLED APPROVED QUEUED IN_DEVELOPMENT');
    // Restart is only for cancelled tasks.
    expect(
      (await t.app.inject({ method: 'POST', url: `/api/tasks/${a}/restart` })).statusCode,
    ).toBe(409);
  }, 30_000);

  it('delivers your message to the running agent by resuming its session', async () => {
    script(
      developer('SA-1', {}, { sleepMs: 3000, once: true }),
      reply('Done, with tabs.', {
        stdinIncludes: 'Message from the user',
        writeFiles: { 'src/a.txt': 'tabs' },
      }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const id = tasks[0]!.id;
    await waitFor(() => task(id).pipeline.activeRole === 'developer');
    await new Promise((r) => setTimeout(r, 300)); // let the CLI start
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: `/api/tasks/${id}/steer`,
          payload: { message: 'Use tabs, not spaces' },
        })
      ).statusCode,
    ).toBe(200);
    await t.ctx.orchestrator.idle();
    expect(task(id).status).toBe('DONE');
    const steered = agent.calls().find((c) => c.stdin.includes('Message from the user'))!;
    expect(steered.stdin).toContain('- Use tabs, not spaces');
    expect(steered.args).toEqual(
      expect.arrayContaining(['--resume', '11111111-2222-3333-4444-555555555555']),
    );
  });

  it('limits concurrent tasks per project', async () => {
    await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { concurrency: { maxTasksPerProject: 1 } },
    });
    script(role('Developer', 'done', { sleepMs: 300 }), reviewer(), tester(), documenter());
    const { planId, tasks } = plan(pt('T1', 'A'), pt('T2', 'B'), pt('T3', 'C'));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    expect(tasks.map((x) => task(x.id).status).filter((s) => s === 'IN_DEVELOPMENT')).toHaveLength(
      1,
    );
    await t.ctx.orchestrator.idle(90_000);
    const devs = t.ctx.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.role, 'developer'))
      .all()
      .sort((x, y) => x.startedAt - y.startedAt);
    for (let i = 1; i < devs.length; i++)
      expect(devs[i]!.startedAt).toBeGreaterThanOrEqual(devs[i - 1]!.finishedAt!);
    expect(
      (await t.app.inject({ method: 'GET', url: `/api/projects/${projectId}/pipeline` })).json(),
    ).toMatchObject({ limit: 1, running: [], queued: 0 });
  });

  it('holds new work while the project pipeline is paused', async () => {
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/pipeline/pause` });
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('APPROVED'); // paused: approved work stays put
    script(developer('SA-1', { 'a.txt': 'a' }), reviewer(), tester(), documenter());
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/pipeline/resume` });
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('DONE');
  });

  it('lets you switch a role’s engine while the task runs', async () => {
    // Codex is installed but its runs fail, so the switch is visible in the error.
    await installFakeEngine(t, 'codex', [
      { match: 'exec', stdout: '{"type":"error","message":"codex is broken here"}\n', exitCode: 1 },
    ]);
    script(developer('SA-1', {}, { sleepMs: 1500 }), reviewer(), tester(), documenter());
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${tasks[0]!.id}`,
      payload: { roleEngines: { reviewer: 'codex' } },
    });
    expect(res.statusCode).toBe(200);
    expect(
      (
        await t.app.inject({
          method: 'PATCH',
          url: `/api/tasks/${tasks[0]!.id}`,
          payload: { title: 'x' },
        })
      ).statusCode,
    ).toBe(409);
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('FAILED');
    expect(task(tasks[0]!.id).pipeline.lastError).toMatch(/reviewer failed on OpenAI Codex/);
  });

  it('skips an engine that is no longer installed and uses the next one', async () => {
    script(developer('SA-1', { 'src/a.txt': 'a\n' }), reviewer(), tester(), documenter());
    const { planId, tasks } = plan(pt('T1', 'A'));
    // Set before it was uninstalled (the API refuses it now): the service has no check.
    t.ctx.tasks.update(tasks[0]!.id, { roleEngines: { reviewer: 'codex', tester: 'gemini-cli' } });
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('DONE');
    const runs = t.ctx.db.select().from(agentRuns).where(eq(agentRuns.taskId, tasks[0]!.id)).all();
    expect(new Set(runs.map((r) => r.engineId))).toEqual(new Set(['claude-code']));
  });
});

describe('pipeline: merging', () => {
  // Windows: this pipeline spawns engine CLIs through cmd.exe shims; under parallel forks the
  // added cold-start cost makes the task finish differently within the budget. Runs on POSIX.
  it.skipIf(process.platform === 'win32')(
    'creates a conflict-resolution task when main moved underneath',
    async () => {
      const commitOnMain = `cd ${repo} && printf 'main side\\n' > shared.txt && git add shared.txt && git ${GIT_ID.join(' ')} commit -qm 'main change'`;
      const resolve = `git ${GIT_ID.join(' ')} merge main -q || true; printf 'resolved\\n' > shared.txt; git add shared.txt; git ${GIT_ID.join(' ')} commit -q --no-edit`;
      script(
        developer('SA-1', { 'shared.txt': 'task side\n' }, { shell: commitOnMain }),
        role('Developer', 'Resolved conflicts.', {
          stdinIncludes: 'You resolve merge conflicts',
          shell: resolve,
        }),
        reviewer(),
        tester(),
        documenter(),
      );
      const { planId, tasks } = plan(pt('T1', 'Shared file'));
      await approveAll(planId);
      await t.ctx.orchestrator.idle();
      const original = task(tasks[0]!.id);
      expect(original.status).toBe('DONE');
      expect(statuses(original.id)).toContain('BLOCKED');
      const follow = t.ctx.tasks.board(projectId).tasks.find((x) => x.origin === 'conflict')!;
      expect(follow).toMatchObject({
        key: 'SA-2',
        title: 'Resolve merge conflicts for SA-1',
        status: 'DONE',
      });
      expect(t.ctx.tasks.history(original.id).at(-1)!.reason).toBe(
        'Merged via SA-2 (conflict resolution)',
      );
      expect(
        agent.calls().find((c) => c.stdin.includes('You resolve merge conflicts'))!.stdin,
      ).toContain('conflict in: shared.txt');
      expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('resolved\n');
      expect(git(repo, 'branch', '--list', 'af/*')).toBe('');

      // One merge carried both tasks: it is undone from the original, for both.
      const undo = (id: string) =>
        t.app.inject({ method: 'POST', url: `/api/tasks/${id}/revert`, payload: { reopen: true } });
      expect((await undo(follow.id)).statusCode).toBe(409);
      expect((await undo(original.id)).json().status).toBe('DRAFT');
      expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('main side\n');
      expect(task(follow.id)).toMatchObject({
        status: 'DONE',
        pipeline: { reverted: { branch: 'main' } },
      });
    },
  );

  it('waits for your review before merging, and handles requested changes', async () => {
    await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { pipeline: { requireHumanReviewBeforeMerge: true } },
    });
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      reviewer(),
      tester(),
      documenter(),
      role('Fixer', 'Renamed.', { writeFiles: { 'src/a.txt': 'renamed' } }),
    );
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id)).toMatchObject({
      status: 'NEEDS_HUMAN',
      pipeline: { awaitingMergeReview: true },
    });
    expect(existsSync(join(repo, 'src/a.txt'))).toBe(false);
    await t.app.inject({
      method: 'POST',
      url: `/api/tasks/${id}/request-changes`,
      payload: { comments: 'Please rename the content' },
    });
    await t.ctx.orchestrator.idle();
    expect(agent.calls().find((c) => c.stdin.includes('# Role: Fixer'))!.stdin).toContain(
      'The user reviewed the change and asked for:\nPlease rename the content',
    );
    expect(task(id).status).toBe('NEEDS_HUMAN');
    expect(
      (await t.app.inject({ method: 'GET', url: `/api/tasks/${id}/reviews` }))
        .json()
        .map((r: { reviewer: string; scope: string }) => `${r.reviewer}:${r.scope}`),
    ).toEqual(['agent:code', 'agent:tests', 'human:code', 'agent:code', 'agent:tests']);
    await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/approve-merge` });
    expect(task(id).status).toBe('DONE');
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('renamed');
  });

  it('never merges over uncommitted work in your checkout', async () => {
    script(developer('SA-1', { 'src/a.txt': 'a' }), reviewer(), tester(), documenter());
    // One file the task also writes, one it doesn't.
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/a.txt'), 'my unsaved work');
    writeFileSync(join(repo, 'notes.txt'), 'unrelated');
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id).status).toBe('NEEDS_HUMAN');
    expect(task(id).statusReason).toMatch(/uncommitted changes to src\/a\.txt/);
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('my unsaved work');
    rmSync(join(repo, 'src/a.txt'));
    await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/approve-merge` });
    expect(task(id).status).toBe('DONE');
    // The unrelated file didn't block the merge and is left as it was.
    expect(readFileSync(join(repo, 'notes.txt'), 'utf8')).toBe('unrelated');
  });

  it('merges past uncommitted files the task doesn’t touch, such as a rewritten lockfile', async () => {
    writeFileSync(join(repo, 'package-lock.json'), '{"rewritten":true}');
    script(developer('SA-1', { 'src/a.txt': 'a' }), reviewer(), tester(), documenter());
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('DONE');
    expect(git(repo, 'show', 'main:src/a.txt')).toBe('a');
    expect(readFileSync(join(repo, 'package-lock.json'), 'utf8')).toBe('{"rewritten":true}');
  });

  it('pushes the working branch after a merge when auto-push is on', async () => {
    const remote = tempDir('af-orch-remote-');
    git(remote, 'init', '-q', '--bare');
    git(repo, 'remote', 'add', 'origin', remote);
    const remoteHas = (path: string) => {
      try {
        return git(remote, 'show', `main:${path}`) !== null;
      } catch {
        return false;
      }
    };
    expect((await setProject({ pipeline: { autoPush: true } })).json().pipeline.autoPush).toBe(
      true,
    );
    script(developer('SA-1', { 'src/a.txt': 'a' }), reviewer(), tester(), documenter());
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('DONE');
    await waitFor(() => remoteHas('src/a.txt'));
    expect(git(remote, 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'main'));
  });

  it('merges without touching your files when the working branch is not checked out', async () => {
    git(repo, 'checkout', '-q', '-b', 'my-experiment');
    writeFileSync(join(repo, 'scratch.txt'), 'mine');
    script(developer('SA-1', { 'src/a.txt': 'a' }), reviewer(), tester(), documenter());
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('DONE');
    expect(git(repo, 'show', 'main:src/a.txt')).toBe('a');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('my-experiment');
    expect(readFileSync(join(repo, 'scratch.txt'), 'utf8')).toBe('mine');
  });
});

describe('undo a merged task', () => {
  const revert = (id: string, payload?: object) =>
    t.app.inject({ method: 'POST', url: `/api/tasks/${id}/revert`, payload });
  const approve = (id: string) => t.app.inject({ method: 'POST', url: `/api/tasks/${id}/approve` });
  const work = async () => {
    const o = (await t.app.inject({ url: `/api/projects/${projectId}/git` })).json();
    return o.work.flatMap((g: { branch: string; tasks: object[] }) =>
      g.tasks.map((x) => ({ ...x, group: g.branch })),
    );
  };
  /** Build and merge SA-1, which writes src/a.txt. */
  const build = async (...more: PlannerTask[]) => {
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      developer('SA-2', { 'src/b.txt': 'b' }),
      reviewer(),
      tester(),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'A'), ...more);
    const first = tasks[0]!.id;
    await t.app.inject({
      method: 'POST',
      url: `/api/plans/${planId}/approve`,
      payload: { taskIds: [first] },
    });
    await t.ctx.orchestrator.idle();
    expect(task(first)).toMatchObject({ status: 'DONE', pipeline: { revertible: true } });
    return tasks.map((x) => x.id);
  };

  it('undoes the merge with a revert commit, keeping unrelated uncommitted and staged work', async () => {
    const [id] = await build();
    const merge = git(repo, 'rev-parse', 'main');
    writeFileSync(join(repo, 'notes.txt'), 'mine');
    writeFileSync(join(repo, 'staged.txt'), 'staged');
    git(repo, 'add', 'staged.txt');
    expect(t.ctx.memory.list({ projectId }).some((m) => m.taskId === id)).toBe(true);

    const res = await revert(id!);
    expect(res.statusCode).toBe(200);
    const commit = git(repo, 'rev-parse', 'main');
    expect(res.json()).toMatchObject({
      status: 'DONE',
      pipeline: { revertible: false, reverted: { branch: 'main', commit, mergeCommit: merge } },
    });
    expect(git(repo, 'log', '-1', '--format=%s', 'main')).toBe('Revert SA-1: A');
    expect(git(repo, 'rev-parse', 'main^')).toBe(merge);
    expect(existsSync(join(repo, 'src/a.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'notes.txt'), 'utf8')).toBe('mine');
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('staged.txt');
    // Agents no longer hear about it, and the Git tab lists it as reverted.
    expect(t.ctx.memory.list({ projectId }).some((m) => m.taskId === id)).toBe(false);
    expect(await work()).toMatchObject([
      { key: 'SA-1', group: 'main', state: 'reverted', mergeCommit: merge, revertCommit: commit },
    ]);
    expect((await revert(id!)).statusCode).toBe(409);
  });

  it('moves the branch without touching your files when it is not checked out', async () => {
    const [id] = await build();
    git(repo, 'checkout', '-q', '-b', 'my-experiment');
    expect((await revert(id!)).statusCode).toBe(200);
    expect(git(repo, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('src/a.txt');
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('a');
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses when later work builds on it or your uncommitted files overlap', async () => {
    const [id] = await build();
    writeFileSync(join(repo, 'src/a.txt'), 'my edit');
    const dirty = await revert(id!, { reopen: true });
    expect(dirty.statusCode).toBe(409);
    expect(dirty.json().error.message).toContain('src/a.txt');
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('my edit');

    git(repo, ...GIT_ID, 'commit', '-qam', 'build on A');
    const later = git(repo, 'rev-parse', 'main');
    const conflicting = await revert(id!, { reopen: true });
    expect(conflicting.statusCode).toBe(409);
    expect(conflicting.json().error.code).toBe('REVERT_CONFLICT');
    expect(git(repo, 'rev-parse', 'main')).toBe(later);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(task(id!)).toMatchObject({ status: 'DONE', pipeline: { revertible: true } });
  });

  it('accepts a merge you already reverted by hand, without adding a commit', async () => {
    const [id] = await build();
    git(repo, ...GIT_ID, 'revert', '-m', '1', '--no-edit', 'HEAD');
    const head = git(repo, 'rev-parse', 'main');
    expect((await revert(id!, { reopen: true })).json().status).toBe('DRAFT');
    expect(git(repo, 'rev-parse', 'main')).toBe(head);
  });

  it('reopens as a draft, waits for approval, then rebuilds and merges the same files again', async () => {
    const [id] = await build();
    const firstRuns = t.ctx.orchestrator.runsOf(id!).length;
    const res = await revert(id!, { reopen: true });
    expect(res.json()).toMatchObject({
      status: 'DRAFT',
      pipeline: { branch: null, fixLoops: 0, revertible: false, reverted: { branch: 'main' } },
    });
    expect(git(repo, 'branch', '--list', 'af/*')).toBe('');
    // Its history stays: runs, the report and the change that was undone.
    expect(t.ctx.orchestrator.runsOf(id!)).toHaveLength(firstRuns);
    expect(t.ctx.orchestrator.report(id!)).not.toBeNull();
    expect((await t.ctx.orchestrator.diffOf(id!)).files.map((f) => f.path)).toContain('src/a.txt');
    expect(await work()).toMatchObject([{ key: 'SA-1', group: 'main', state: 'reverted' }]);

    // Nothing is built until you approve it, and a new plan doesn't drop it.
    await t.ctx.orchestrator.tick();
    plan();
    await t.ctx.orchestrator.idle();
    expect(task(id!).status).toBe('DRAFT');
    expect(t.ctx.orchestrator.runsOf(id!)).toHaveLength(firstRuns);

    const edited = await t.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${id}`,
      payload: { title: 'A, again' },
    });
    expect(edited.statusCode).toBe(200);
    // The rebuild produces exactly the file that was reverted: it must land again.
    expect((await approve(id!)).statusCode).toBe(200);
    await t.ctx.orchestrator.idle();
    expect(task(id!)).toMatchObject({
      status: 'DONE',
      pipeline: { reverted: null, revertible: true },
    });
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('a');
    expect(git(repo, 'log', '-1', '--format=%s', 'main')).toBe('Merge SA-1: A, again');
    expect(t.ctx.orchestrator.runsOf(id!).length).toBe(firstRuns * 2);
    expect((await t.ctx.orchestrator.diffOf(id!)).files.map((f) => f.path)).toContain('src/a.txt');
    expect(await work()).toMatchObject([{ key: 'SA-1', state: 'merged', revertCommit: null }]);

    // And it can be undone once more.
    expect((await revert(id!)).statusCode).toBe(200);
    expect(existsSync(join(repo, 'src/a.txt'))).toBe(false);
  });

  it('rebuilds on a new branch when the old one is still around', async () => {
    const [id] = await build();
    // You kept the task's branch and have it checked out elsewhere, so it can't be deleted.
    const branch = task(id!).pipeline.branch!;
    git(repo, 'branch', branch, 'main^2');
    git(repo, 'worktree', 'add', '-q', join(root, 'mine'), branch);
    await revert(id!, { reopen: true });
    await approve(id!);
    await t.ctx.orchestrator.idle();
    expect(task(id!)).toMatchObject({ status: 'DONE', pipeline: { branch: `${branch}-2` } });
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('a');
    expect(git(repo, 'branch', '--list', branch)).toContain(branch);
  });

  it('makes waiting dependents wait again, and refuses while one is being built', async () => {
    const [first, second] = await build(pt('T2', 'B', ['T1']));
    await revert(first!, { reopen: true });
    await approve(second!);
    await t.ctx.orchestrator.tick();
    expect(task(second!)).toMatchObject({ status: 'BLOCKED', statusReason: 'Waiting for SA-1' });

    // Rebuilding SA-1 releases SA-2, which then stops half-way (the Reviewer is missing).
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      developer('SA-2', { 'src/b.txt': 'b' }),
      reviewer({ stdinIncludes: ['# Role: Reviewer', 'Task SA-1:'] }),
      tester(),
      documenter(),
    );
    await approve(first!);
    await t.ctx.orchestrator.idle();
    expect(task(first!).status).toBe('DONE');
    expect(task(second!).status).toBe('FAILED');
    const refused = await revert(first!, { reopen: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toMatch(/SA-2 is being built on top of SA-1/);

    await t.app.inject({ method: 'POST', url: `/api/tasks/${second}/cancel` });
    expect((await revert(first!)).statusCode).toBe(200);
  });

  it('never undoes someone else’s merge for a task that changed nothing', async () => {
    script(
      role('Developer', 'Nothing to do.'),
      reviewer(),
      tester(),
      role('Documenter', DOC), // no files either
    );
    const { planId, tasks } = plan(pt('T1', 'Nothing'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('DONE');
    const head = git(repo, 'rev-parse', 'main');
    const res = await revert(tasks[0]!.id);
    expect(res.statusCode).toBe(409);
    expect(git(repo, 'rev-parse', 'main')).toBe(head);
  });

  it('can only be reopened by reverting it', async () => {
    const [id] = await build();
    const res = await t.app.inject({ method: 'POST', url: `/api/tasks/${id}/unapprove` });
    expect(res.statusCode).toBe(409);
    expect(task(id!).status).toBe('DONE');
  });
});

describe('pipeline: test quality', () => {
  const testReviewer = (verdict: string, extra: Partial<FakeResponse> = {}) =>
    role('Reviewer (tests)', verdict, extra);
  const TEST_CHANGES = JSON.stringify({
    verdict: 'CHANGES_REQUESTED',
    summary: 'The error path is untested.',
    comments: [{ file: 'test/a.test.txt', severity: 'major', body: 'Test an empty input' }],
  });

  it('sends tests that pass without the change back to be strengthened', async () => {
    // Passes at the base commit until a test checks the feature file exists.
    await setProject({ commands: { test: 'test ! -f test/strong.txt || test -f src/a.txt' } });
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      reviewer(),
      tester(),
      role('Fixer', 'Added a real test.', { writeFiles: { 'test/strong.txt': 'checks a' } }),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(statuses(id)).toEqual([
      'DRAFT',
      'APPROVED',
      'QUEUED',
      'IN_DEVELOPMENT',
      'IN_REVIEW',
      'IN_TESTING',
      'FIXING',
      'IN_TESTING',
      'DOCUMENTING',
      'DONE',
    ]);
    expect(t.ctx.tasks.history(id)[6]!.reason).toBe(
      'Tests pass without the change — they need to test it',
    );
    const results = t.ctx.db.select().from(testResults).where(eq(testResults.taskId, id)).all();
    expect(results.map((r) => r.passed)).toEqual([false, true]);
    expect(results[0]!.summary).toMatch(/also pass without this task's change/);
    expect(results[0]!.log).toContain('Failed: the tests still pass without the change');
    expect(results[1]!.log).toContain('Passed: the tests fail without the change');
    const fixer = agent.calls().find((c) => c.stdin.includes('# Role: Fixer'))!;
    expect(fixer.stdin).toContain('Change only test files');
    // The test review saw the fail-before result.
    expect(
      agent
        .calls()
        .filter((c) => c.stdin.includes('# Role: Reviewer (tests)'))
        .at(-1)!.stdin,
    ).toContain('Passed: the tests fail without the change');
    // The worktree was restored: the feature file reached main.
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('a');
  });

  it('has the Reviewer check the tests, and fixes go back to testing', async () => {
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      testReviewer(TEST_CHANGES, { once: true }),
      testReviewer(APPROVE),
      reviewer(),
      tester(),
      role('Fixer', 'Added the empty-input test.', {
        writeFiles: { 'test/a.test.txt': 'empty input' },
      }),
      documenter(),
    );
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    // A test-review fix returns to testing, not to the code review.
    expect(statuses(id).slice(3)).toEqual([
      'IN_DEVELOPMENT',
      'IN_REVIEW',
      'IN_TESTING',
      'FIXING',
      'IN_TESTING',
      'DOCUMENTING',
      'DONE',
    ]);
    const fixer = agent.calls().find((c) => c.stdin.includes('# Role: Fixer'))!;
    expect(fixer.stdin).toContain('The Reviewer checked the tests and asked for better ones');
    expect(fixer.stdin).toContain('[major] test/a.test.txt Test an empty input');
    const reviews = (await t.app.inject({ method: 'GET', url: `/api/tasks/${id}/reviews` })).json();
    expect(
      reviews.map((r: { scope: string; verdict: string }) => `${r.scope}:${r.verdict}`),
    ).toEqual(['code:APPROVE', 'tests:CHANGES_REQUESTED', 'tests:APPROVE']);
    const report = (await t.app.inject({ method: 'GET', url: `/api/tasks/${id}/report` })).json();
    expect(report.content).toContain('Reviewer (tests): **changes requested**');
  });

  it('can turn both checks off in Settings', async () => {
    await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { pipeline: { checkTestsFailWithoutChange: false, reviewTests: false } },
    });
    await setProject({ commands: { test: 'true' } });
    script(developer('SA-1', { 'src/a.txt': 'a' }), reviewer(), tester(), documenter());
    const { planId, tasks } = plan(pt('T1', 'Feature A'));
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    const id = tasks[0]!.id;
    expect(task(id).status).toBe('DONE');
    const runs = t.ctx.db.select().from(agentRuns).where(eq(agentRuns.taskId, id)).all();
    expect(runs.map((r) => r.role)).toEqual(['developer', 'reviewer', 'tester', 'documenter']);
    const results = t.ctx.db.select().from(testResults).where(eq(testResults.taskId, id)).all();
    expect(results[0]!.log).not.toContain('Fail-before check');
  });

  it('resumes a pending test review without running the Tester again', async () => {
    script(
      developer('SA-1', { 'src/a.txt': 'a' }),
      testReviewer(APPROVE, { sleepMs: 10_000 }),
      reviewer(),
      tester(),
    );
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const id = tasks[0]!.id;
    await waitFor(() =>
      t.ctx.db
        .select()
        .from(agentRuns)
        .all()
        .some((r) => r.taskId === id && r.role === 'reviewer' && r.prompt.includes('(tests)')),
    );
    const home = t.home;
    await t.app.close(); // daemon stops mid test review
    script(testReviewer(APPROVE), documenter());
    await setupApp(home);
    expect(task(id).status).toBe('IN_TESTING');
    await t.ctx.orchestrator.idle();
    expect(task(id).status).toBe('DONE');
    const testerRuns = t.ctx.db
      .select()
      .from(agentRuns)
      .all()
      .filter((r) => r.taskId === id && r.role === 'tester');
    expect(testerRuns).toHaveLength(1);
  });
});

describe('pipeline: archived projects', () => {
  it('stops agents when archived, runs nothing meanwhile, and continues after a restore', async () => {
    script(developer('SA-1', { 'src/a.txt': 'a' }), reviewer({ sleepMs: 10_000 }));
    const { planId, tasks } = plan(pt('T1', 'A'), pt('T2', 'B', ['T1']));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const id = tasks[0]!.id;
    await waitFor(() =>
      t.ctx.db
        .select()
        .from(agentRuns)
        .all()
        .some((r) => r.taskId === id && r.role === 'reviewer' && !!r.sessionId),
    );

    const res = await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/archive` });
    expect(res.statusCode).toBe(200);
    // The running review was stopped; the task keeps its step for later.
    expect(task(id)).toMatchObject({ status: 'IN_REVIEW', pipeline: { activeRole: null } });
    const callsWhileArchived = agent.calls().length;
    for (let i = 0; i < 5; i++) await t.ctx.orchestrator.tick();
    expect(agent.calls()).toHaveLength(callsWhileArchived);
    expect(task(id).status).toBe('IN_REVIEW');

    script(
      reply(APPROVE, { stdinIncludes: 'Continue exactly where you left off' }),
      developer('SA-2', { 'src/b.txt': 'b' }),
      reviewer(),
      tester(),
      documenter(),
    );
    await t.app.inject({ method: 'POST', url: `/api/projects/${projectId}/restore` });
    await t.ctx.orchestrator.idle();
    for (const x of tasks) expect(task(x.id).status).toBe('DONE');
    // The interrupted review continued its CLI session.
    const resumed = agent.calls().find((c) => c.stdin.includes('Continue exactly where'))!;
    expect(resumed.args).toContain('--resume');
    expect(t.ctx.orchestrator.checkpointsOf(id)).toEqual([
      expect.objectContaining({ role: 'reviewer', sessionId: expect.any(String) }),
    ]);
  });
});

describe('pipeline: restart recovery', () => {
  it('resumes a task at its current step after the daemon restarts', async () => {
    script(developer('SA-1', { 'src/a.txt': 'a' }), reviewer({ sleepMs: 10_000 }));
    const { planId, tasks } = plan(pt('T1', 'A'));
    await approveAll(planId);
    await t.ctx.orchestrator.tick();
    const id = tasks[0]!.id;
    await waitFor(() => task(id).pipeline.activeRole === 'reviewer');
    // Wait until the reviewer's CLI session has started.
    await waitFor(() =>
      t.ctx.db
        .select()
        .from(agentRuns)
        .all()
        .some((r) => r.taskId === id && r.role === 'reviewer' && !!r.sessionId),
    );
    const home = t.home;
    await t.app.close(); // daemon stops mid-review
    // The interrupted review continues its CLI session with a "continue" prompt.
    script(
      reply(APPROVE, { stdinIncludes: 'an AI Harness restart' }),
      tester(),
      role('Reviewer (tests)', APPROVE),
      documenter(),
    );
    await setupApp(home);
    expect(task(id).status).toBe('IN_REVIEW');
    expect(task(id).pipeline.activeRole).toBeNull();
    await t.ctx.orchestrator.idle();
    expect(task(id).status).toBe('DONE');
    expect(t.ctx.db.select().from(documents).all()).toHaveLength(1);
    const resumed = agent.calls().find((c) => c.stdin.includes('an AI Harness restart'))!;
    expect(resumed.args).toContain('--resume');
    expect(t.ctx.orchestrator.checkpointsOf(id)).toEqual([
      expect.objectContaining({ role: 'reviewer', sessionId: expect.any(String) }),
    ]);
  });
});

describe('pipeline: complexity routing & model selection', () => {
  const liteRouting = {
    enabled: true,
    profiles: {
      xs: { pipeline: 'lite', model: 'haiku' },
      s: { pipeline: 'lite', model: 'haiku' },
      m: { pipeline: 'full', model: null },
      l: { pipeline: 'full', model: 'opus' },
      xl: { pipeline: 'full', model: null },
    },
  };

  it('routes small tasks through the LITE pipeline (Develop → Merge) with the routed model', async () => {
    script(developer('SA-1', { 'src/a.txt': 'lite\n' }));
    await setProject({ pipeline: { routing: liteRouting } });
    const { planId, tasks } = plan(pt('T1', 'Small feature')); // pt() uses complexity "s" → lite
    const id = tasks[0]!.id;
    await approveAll(planId);
    await t.ctx.orchestrator.idle();

    expect(task(id).status).toBe('DONE');
    // Review, Test and Document are skipped entirely.
    expect(statuses(id)).toEqual(['DRAFT', 'APPROVED', 'QUEUED', 'IN_DEVELOPMENT', 'DONE']);
    const runs = t.ctx.db.select().from(agentRuns).where(eq(agentRuns.taskId, id)).all();
    expect(runs.map((r) => r.role)).toEqual(['developer']);
    expect(t.ctx.db.select().from(documents).all()).toHaveLength(0);
    // The change still merged into the working branch (ignore CRLF on Windows checkouts).
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('lite\n');
    // The routing model was handed to the engine (Claude offers "haiku").
    const dev = agent.calls().find((c) => c.stdin.includes('# Role: Developer'))!;
    expect(dev.args).toEqual(expect.arrayContaining(['--model', 'haiku']));
  });

  it('applies a routing effort for the task’s complexity when nothing more specific is set', async () => {
    script(developer('SA-1', { 'src/a.txt': 'lite\n' }));
    await setProject({
      pipeline: {
        routing: {
          ...liteRouting,
          profiles: {
            ...liteRouting.profiles,
            s: { pipeline: 'lite', model: 'haiku', effort: 'low' },
          },
        },
      },
    });
    const { planId, tasks } = plan(pt('T1', 'Small feature')); // complexity "s"
    await approveAll(planId);
    await t.ctx.orchestrator.idle();
    expect(task(tasks[0]!.id).status).toBe('DONE');
    const dev = agent.calls().find((c) => c.stdin.includes('# Role: Developer'))!;
    // Claude Code takes `--effort <level>`.
    expect(dev.args).toEqual(expect.arrayContaining(['--effort', 'low']));
  });

  it('runs the full pipeline for a complexity routed to "full", even with routing enabled', async () => {
    script(developer('SA-1', { 'src/a.txt': 'full\n' }), reviewer(), tester(), documenter());
    // Route "s" tasks to the full pipeline while routing is on.
    await setProject({
      pipeline: {
        routing: {
          ...liteRouting,
          profiles: { ...liteRouting.profiles, s: { pipeline: 'full', model: null } },
        },
      },
    });
    const { planId, tasks } = plan(pt('T1', 'Feature'));
    const id = tasks[0]!.id;
    await approveAll(planId);
    await t.ctx.orchestrator.idle();

    expect(task(id).status).toBe('DONE');
    const roles = t.ctx.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.taskId, id))
      .all()
      .map((r) => r.role);
    // Full pipeline, including the test review after the tests pass.
    expect(roles).toEqual(['developer', 'reviewer', 'tester', 'reviewer', 'documenter']);
  });

  it('threads a per-task role model through to the engine, leaving other roles on the default', async () => {
    script(developer('SA-1', { 'src/a.txt': 'x\n' }), reviewer(), tester(), documenter());
    const { planId, tasks } = plan(pt('T1', 'Feature'));
    const id = tasks[0]!.id;
    t.ctx.tasks.update(id, { roleModels: { developer: 'sonnet' } });
    await approveAll(planId);
    await t.ctx.orchestrator.idle();

    expect(task(id).status).toBe('DONE');
    const dev = agent.calls().find((c) => c.stdin.includes('# Role: Developer'))!;
    expect(dev.args).toEqual(expect.arrayContaining(['--model', 'sonnet']));
    // A role without an override uses the engine default — no explicit --model flag.
    const rev = agent.calls().find((c) => c.stdin.includes('# Role: Reviewer'))!;
    expect(rev.args).not.toContain('--model');
  });

  it('skips a project model the task’s engine doesn’t offer (Haiku on Codex → Codex default)', async () => {
    const codex = await installFakeEngine(t, 'codex', [
      {
        match: 'exec',
        stdoutFile: join(FIXTURES, 'codex-success.jsonl'),
        writeFiles: { 'src/a.txt': 'codex\n' },
      },
    ]);
    script(reviewer(), tester(), role('Reviewer (tests)', APPROVE), documenter());
    await setProject({ roleModels: { developer: 'haiku', reviewer: 'haiku' } });
    const { planId, tasks } = plan(pt('T1', 'Feature'));
    const id = tasks[0]!.id;
    t.ctx.tasks.update(id, { roleEngines: { developer: 'codex' } });
    await approveAll(planId);
    await t.ctx.orchestrator.idle();

    const dev = codex.calls().find((c) => c.args[0] === 'exec')!;
    expect(dev).toBeDefined();
    expect(dev.args).not.toContain('haiku');
    expect(dev.args).not.toContain('-m');
    // Claude still gets the project model for the roles it runs.
    const rev = agent.calls().find((c) => c.stdin.includes('# Role: Reviewer'))!;
    expect(rev.args).toEqual(expect.arrayContaining(['--model', 'haiku']));
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'notification',
        payload: expect.objectContaining({ title: 'Haiku isn’t available on OpenAI Codex' }),
      }),
    );
  });
});
