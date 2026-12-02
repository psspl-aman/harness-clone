import type { PlannerTask } from '@ai-harness/shared';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryEntries, projects } from '../src/db/schema';
import { claudeStream, makeFakeCli, type FakeCli, type FakeResponse } from './fake-cli';
import { createTestApp, tempDir, type TestApp } from './helpers';

const TOKEN = 'ghp_citesttoken_0123456789abcdef'; // gforge:allow — fake test token
let t: TestApp;
let root: string;
let agent: FakeCli;
let projectId: string;
let localPath: string;

/** CI on the fake GitHub: `fail` = the first commit asked about fails, later ones pass. */
let ci: 'fail' | 'none' = 'fail';
const seen: string[] = [];

const fetchFake = async (input: string | URL | Request): Promise<Response> => {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  if (url.pathname === '/user')
    return json(200, { login: 'octo', name: null, avatar_url: null }, { 'x-oauth-scopes': 'repo' });
  const runs = /^\/repos\/octo\/shop\/commits\/([0-9a-f]+)\/check-runs$/.exec(url.pathname);
  if (runs) {
    const sha = runs[1]!;
    if (!seen.includes(sha)) seen.push(sha);
    if (ci === 'none') return json(200, { total_count: 0, check_runs: [] });
    const failing = seen.indexOf(sha) === 0;
    return json(200, {
      total_count: 1,
      check_runs: [
        {
          id: 7,
          name: 'test (ubuntu)',
          status: 'completed',
          conclusion: failing ? 'failure' : 'success',
          html_url: 'https://github.com/octo/shop/actions/runs/7',
          output: { title: failing ? '1 test failed' : 'ok', summary: null, text: null },
        },
      ],
    });
  }
  if (/\/commits\/[0-9a-f]+\/status$/.test(url.pathname))
    return json(200, { state: 'success', statuses: [] });
  if (url.pathname === '/repos/octo/shop/check-runs/7/annotations')
    return json(200, [{ path: 'src/a.txt', start_line: 1, message: 'expected 2, got 1' }]);
  return json(404, { message: 'Not Found' });
};

const role = (name: string, text: string, extra: Partial<FakeResponse> = {}): FakeResponse => ({
  match: '-p',
  stdout: claudeStream(text),
  stdinIncludes: `# Role: ${name}`,
  ...extra,
});
const pt = (ref: string, title: string): PlannerTask => ({
  ref,
  title,
  description: title,
  type: 'feature',
  priority: 'medium',
  complexity: 's',
  acceptanceCriteria: ['works'],
  affectedAreas: [],
  dependsOn: [],
  subtasks: [],
  suggestedEngines: {},
});

beforeEach(async () => {
  root = tempDir('af-ci-');
  ci = 'fail';
  seen.length = 0;
  t = await createTestApp(
    {},
    {
      orchestrator: { autoStart: false, ciPollMs: 10, ciNoChecksMs: 200 },
      github: {
        fetch: fetchFake as typeof fetch,
        baseUrl: 'https://api.github.test',
        cloneUrlFor: (n) => join(root, 'remotes', `${n}.git`),
      },
    },
  );
  agent = makeFakeCli(root, 'claude');
  agent.setResponses([
    { match: '--version', stdout: '2.1.327' },
    {
      match: 'auth status',
      stdout: JSON.stringify({ loggedIn: true, loginExpiresAt: '2099-01-01T00:00:00Z' }),
    },
    role('Developer', 'Built A.', { writeFiles: { 'src/a.txt': '1' } }),
    role('Fixer', 'Fixed the off-by-one.', { writeFiles: { 'src/a.txt': '2' } }),
    role('Reviewer', JSON.stringify({ verdict: 'APPROVE', summary: 'ok', comments: [] })),
    role('Tester', JSON.stringify({ passed: true, summary: 'ok' })),
    // After a fix loop the Documenter is asked for lessons: it records one.
    role(
      'Documenter',
      JSON.stringify({
        summary: 'Delivered.',
        report: 'Report.',
        memory: [
          {
            kind: 'pitfall',
            title: 'Counters start at 2',
            content: 'CI expects counters to start at 2; check the fixture before changing them.',
          },
        ],
      }),
      { stdinIncludes: ['# Role: Documenter', 'Problems fixed along the way'] },
    ),
    role('Documenter', JSON.stringify({ summary: 'Delivered.', report: 'Report.' })),
  ]);
  await t.app.inject({
    method: 'PATCH',
    url: '/api/engines/claude-code',
    payload: { binaryPath: agent.path },
  });
  await t.ctx.engines.refresh('claude-code');
  await t.app.inject({ method: 'POST', url: '/api/github/connect', payload: { token: TOKEN } });

  const res = await t.app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: {
      mode: 'scratch',
      name: 'Shop',
      location: { kind: 'local', parentDir: root, folderName: 'shop' },
    },
  });
  ({ id: projectId, localPath } = res.json());
  await t.ctx.projects.runOnboarding(projectId);
  mkdirSync(join(root, 'remotes/octo'), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', localPath, join(root, 'remotes/octo/shop.git')]);
  t.ctx.db
    .update(projects)
    .set({ source: 'github', githubRepo: 'octo/shop' })
    .where(eq(projects.id, projectId))
    .run();
  await t.app.inject({
    method: 'PATCH',
    url: `/api/projects/${projectId}`,
    payload: { pipeline: { ciGate: true } },
  });
});
afterEach(async () => {
  await t.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function runOneTask(): Promise<string> {
  const plan = t.ctx.tasks.createPlan(projectId, null, {
    goal: 'g',
    scope: '',
    outOfScope: '',
    architectureNotes: '',
    risks: [],
    assumptions: [],
  });
  const [task] = t.ctx.tasks.createFromPlanner(projectId, plan.id, null, [pt('T1', 'Counter')]);
  await t.app.inject({ method: 'POST', url: `/api/plans/${plan.id}/approve`, payload: {} });
  await t.ctx.orchestrator.idle();
  return task!.id;
}

// POSIX: the pipeline spawns many engine CLIs (see orchestrator-pr.test.ts).
describe.skipIf(process.platform === 'win32')('CI gate', () => {
  it('sends a CI failure to the Fixer, then merges once CI passes, and learns from it', async () => {
    const id = await runOneTask();
    const task = t.ctx.tasks.get(id);
    expect(task).toMatchObject({
      status: 'DONE',
      pipeline: { fixLoops: 1, ci: { status: 'passed' } },
    });
    expect(t.ctx.tasks.history(id).map((h) => h.reason)).toContain('CI failed on GitHub');
    // The branch went to GitHub, and the merge has the fixed code.
    expect(
      execFileSync('git', ['branch', '--list'], {
        cwd: join(root, 'remotes/octo/shop.git'),
        encoding: 'utf8',
      }),
    ).toContain(task.pipeline.branch!);
    expect(
      execFileSync('git', ['show', 'main:src/a.txt'], { cwd: localPath, encoding: 'utf8' }),
    ).toBe('2');
    // The Fixer got the failing check with its annotation.
    const fixer = agent.calls().find((c) => c.stdin.includes('# Role: Fixer'))!;
    expect(fixer.stdin).toContain('### test (ubuntu) — failure');
    expect(fixer.stdin).toContain('src/a.txt:1 expected 2, got 1');
    // Learning memory: the CI failure became a project pitfall, tagged as a lesson.
    const docs = agent.calls().filter((c) => c.stdin.includes('# Role: Documenter'));
    expect(docs.at(-1)!.stdin).toContain('## Problems fixed along the way');
    expect(docs.at(-1)!.stdin).toContain('CI failed on GitHub');
    const lessons = t.ctx.db
      .select()
      .from(memoryEntries)
      .where(eq(memoryEntries.kind, 'pitfall'))
      .all();
    expect(lessons).toMatchObject([{ title: 'Counters start at 2', tags: [task.key, 'lesson'] }]);
  });

  it('merges without waiting when the branch has no CI checks', async () => {
    ci = 'none';
    const id = await runOneTask();
    expect(t.ctx.tasks.get(id)).toMatchObject({
      status: 'DONE',
      pipeline: { fixLoops: 0, ci: { status: 'none', checks: [] } },
    });
    // No fix loop, so no lessons were asked for.
    const docs = agent.calls().filter((c) => c.stdin.includes('# Role: Documenter'));
    expect(docs.every((c) => !c.stdin.includes('Problems fixed along the way'))).toBe(true);
  });
});
