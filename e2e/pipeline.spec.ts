import { expect, test, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E } from '../playwright.config';

const WORK = join(process.env.AF_E2E_WORK!, 'pipeline');

/** Claude Code stream-json transcript whose final answer is `text`. */
const stream = (text: string, tool = 'Bash') => {
  const sid = '99999999-0000-4000-8000-0000000000aa';
  return [
    { type: 'system', subtype: 'init', session_id: sid, model: 'claude-haiku-5-5' },
    {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 't1', name: tool, input: { command: 'ls' } }] },
      session_id: sid,
    },
    {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false }],
      },
      session_id: sid,
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      session_id: sid,
      total_cost_usd: 0.004,
      usage: {
        input_tokens: 5,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      modelUsage: {
        'claude-haiku-5-5': {
          inputTokens: 900,
          outputTokens: 120,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0.004,
        },
      },
    },
  ].map((l) => JSON.stringify(l));
};

const task = (ref: string, title: string) => ({
  ref,
  title,
  description: `Create ${title.toLowerCase()}.`,
  type: 'feature',
  priority: 'medium',
  complexity: 'xs',
  acceptanceCriteria: [`${title} exists`],
  dependsOn: [],
});

/** One fake CLI for every role; picks a reply by the role header in the prompt and edits files like a real agent. */
function fakeAgent() {
  mkdirSync(WORK, { recursive: true });
  const path = join(WORK, 'claude');
  const roles = {
    planner: {
      text: JSON.stringify({
        type: 'plan',
        message: 'Two tiny tasks.',
        plan: { goal: 'Greeting files' },
        tasks: [task('T1', 'Hello file'), task('T2', 'Bye file')],
      }),
    },
    developer: { text: 'Implemented the file.', write: true },
    reviewer: {
      text: JSON.stringify({
        verdict: 'APPROVE',
        summary: 'Small and correct.',
        comments: [{ file: 'hello.txt', line: 1, severity: 'info', body: 'Nice and short' }],
      }),
    },
    tester: {
      text: JSON.stringify({
        passed: true,
        summary: 'File checks pass.',
        total: 1,
        failed: 0,
        commands: ['test -f'],
      }),
    },
    fixer: { text: 'Applied your change.', fix: true },
    documenter: {
      text: JSON.stringify({
        summary: 'Added the greeting file.',
        report: 'Created the greeting file at the repo root.',
        docsUpdated: [],
      }),
    },
  };
  writeFileSync(
    `${path}.roles.json`,
    JSON.stringify(
      Object.fromEntries(
        Object.entries(roles).map(([k, v]) => [k, { ...v, lines: stream(v.text) }]),
      ),
    ),
  );
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
if (args.startsWith('--version')) { console.log('2.1.327 (Claude Code)'); process.exit(0); }
if (args.startsWith('auth status')) { console.log(JSON.stringify({ loggedIn: true, loginExpiresAt: '2099-01-01T00:00:00Z' })); process.exit(0); }
let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8'); } catch {}
const roles = JSON.parse(fs.readFileSync(${JSON.stringify(`${path}.roles.json`)}, 'utf8'));
const role = stdin.includes('You are the Planner agent') ? 'planner' : (stdin.match(/# Role: (\\w+)/) || [])[1]?.toLowerCase();
const r = roles[role];
if (!r) { console.error('fake: unknown role'); process.exit(2); }
const key = (stdin.match(/## Task ([A-Z]+-\\d+)/) || [])[1] || 'X';
if (r.write) fs.writeFileSync(key.toLowerCase() + '.txt', 'Hello from ' + key + '\\n');
if (r.fix) fs.writeFileSync(key.toLowerCase() + '.txt', 'Changed by the fixer\\n');
setTimeout(() => process.stdout.write(r.lines.slice(0, 3).join('\\n') + '\\n'), 200);
setTimeout(() => { process.stdout.write(r.lines[3] + '\\n'); process.exit(0); }, 900);
`,
  );
  chmodSync(path, 0o755);
  return path;
}

async function newProject(request: APIRequestContext, name: string) {
  const p = await request.post(`${E2E.daemonUrl}/api/projects`, {
    data: {
      mode: 'scratch',
      name,
      location: {
        kind: 'local',
        parentDir: WORK,
        folderName: `${name.toLowerCase().replace(/\W+/g, '-')}-${Date.now() % 100000}`,
      },
    },
  });
  expect(p.ok()).toBe(true);
  const project = await p.json();
  await request.patch(`${E2E.daemonUrl}/api/projects/${project.id}`, {
    data: { commands: { test: 'ls *.txt' } },
  });
  return project as { id: string; localPath: string };
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request }) => {
  await request.patch(`${E2E.daemonUrl}/api/engines/claude-code`, {
    data: { binaryPath: fakeAgent(), enabled: true },
  });
  await request.post(`${E2E.daemonUrl}/api/engines/claude-code/refresh`);
  await request.patch(`${E2E.daemonUrl}/api/settings`, {
    data: {
      defaultEngines: {
        planner: 'claude-code',
        developer: 'claude-code',
        reviewer: 'claude-code',
        tester: 'claude-code',
        fixer: 'claude-code',
        documenter: 'claude-code',
      },
      pipeline: { requireHumanReviewBeforeMerge: false, maxFixLoops: 3 },
      concurrency: { maxTasksPerProject: 2 },
    },
  });
});

test('desktop notifications: alerts when a background task finishes, and opens its project', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Alerts');
  type W = Window & { shown: { title: string }[]; last?: { onclick?: () => void } };
  await page.addInitScript(() => {
    const w = window as unknown as W & { Notification: unknown };
    w.shown = [];
    w.Notification = class {
      static permission = 'granted';
      onclick?: () => void;
      constructor(title: string) {
        w.shown.push({ title });
        w.last = this;
      }
      close() {}
    };
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
    localStorage.setItem(
      'ai-harness-ui',
      JSON.stringify({
        state: {
          desktopNotify: { enabled: true, kinds: ['attention', 'approval', 'finished'] },
        },
        version: 0,
      }),
    );
  });
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('Message the Planner').fill('Two greeting files');
  await page.getByRole('button', { name: 'Send (⌘↵)' }).click();
  await expect(page.getByText('Plan v1')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /Approve all \(2\)/ }).click();
  await page.getByRole('link', { name: 'Settings' }).first().click();
  await expect(page).toHaveURL(/\/settings/);

  const titles = () => page.evaluate(() => (window as unknown as W).shown.map((n) => n.title));
  await expect.poll(titles, { timeout: 60_000 }).toHaveLength(2);
  for (const title of await titles()) expect(title).toMatch(/^\w+-\d done$/);
  await page.evaluate(() => (window as unknown as W).last?.onclick?.());
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}`));
});

test('approve a plan and watch agents build and merge it', async ({ page, request }) => {
  const project = await newProject(request, 'Greetings');
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('Message the Planner').fill('Two greeting files');
  await page.getByRole('button', { name: 'Send (⌘↵)' }).click();
  await expect(page.getByText('Plan v1')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: /Approve all \(2\)/ }).click();
  const bar = page.getByLabel('Build pipeline');
  await expect(bar.getByText('Building', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(bar.getByLabel('Live agent activity')).toContainText(
    /Developing|Reviewing|Testing|Documenting/,
  );
  // The bottom panel streams each running agent's output.
  await page.getByRole('tab', { name: 'Agents' }).click();
  await expect(page.getByTestId('agents-pane')).toContainText(/GRE-\d/, { timeout: 10_000 });
  const list = page.getByRole('list', { name: 'Tasks' });
  await expect(list.getByLabel(/^Engines: Developer Claude Code/).first()).toBeVisible();
  await expect(list.getByText('Done')).toHaveCount(2, { timeout: 60_000 });
  await expect(page.getByText('GRE-1 done').first()).toBeVisible();
  await expect(list.getByRole('progressbar', { name: 'GRE-1 progress' })).toHaveAttribute(
    'aria-valuenow',
    '100',
  );

  // Merged into the user's repo.
  expect(readFileSync(join(project.localPath, 'gre-1.txt'), 'utf8')).toBe('Hello from GRE-1\n');
  expect(
    execFileSync('git', ['log', '--merges', '--format=%s'], {
      cwd: project.localPath,
      encoding: 'utf8',
    }),
  ).toContain('Merge GRE-1: Hello file');

  // Drawer: activity, changes, review & tests, report.
  await page.getByRole('button', { name: /Hello file/ }).click();
  const d = page.getByRole('dialog');
  await d.getByRole('tab', { name: 'Activity' }).click();
  // .first(): a role can run more than once (the Reviewer reviews the code, then the tests).
  for (const verb of ['Developing', 'Reviewing', 'Testing', 'Documenting'])
    await expect(d.getByRole('button', { name: new RegExp(verb) }).first()).toBeVisible();
  await d.getByRole('tab', { name: 'Changes' }).click();
  await expect(d.getByText('gre-1.txt')).toBeVisible();
  await expect(d.getByText('+Hello from GRE-1')).toBeVisible();
  await d.getByRole('tab', { name: 'Review & tests' }).click();
  await expect(d.getByText('Reviewer: approved')).toBeVisible();
  await expect(d.getByText('Reviewer (tests): approved')).toBeVisible();
  // The fake Reviewer gives the same answer to the code review and the test review.
  await expect(d.getByText('Nice and short')).toHaveCount(2);
  await d.getByRole('button', { name: 'Show log' }).click();
  await expect(d.getByText('$ ls *.txt')).toBeVisible();
  await d.getByRole('tab', { name: 'Report' }).click();
  await expect(d.getByRole('heading', { name: 'GRE-1: Hello file' })).toBeVisible();
  await expect(d.getByText('Created the greeting file at the repo root.')).toBeVisible();
  await page.keyboard.press('Escape');

  // Code → Changes shows each task's diff.
  await page.getByRole('tab', { name: 'Code', exact: true }).click();
  await page.getByRole('tab', { name: 'Changes' }).click();
  await page.getByRole('button', { name: /GRE-1/ }).click();
  await expect(page.getByTestId('code-changes')).toContainText('gre-1.txt');
});

test('undo a merged task: revert and reopen it, rebuild it, then revert it for good', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Undo');
  const subject = () =>
    execFileSync('git', ['log', '-1', '--format=%s', 'main'], {
      cwd: project.localPath,
      encoding: 'utf8',
    }).trim();
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('Message the Planner').fill('Two greeting files');
  await page.getByRole('button', { name: 'Send (⌘↵)' }).click();
  await expect(page.getByText('Plan v1')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /Hello file/ }).click();
  const d = page.getByRole('dialog', { name: /^Hello file/ });
  await d.getByRole('button', { name: 'Approve' }).click();

  // Reopening is the default.
  const revert = d.getByRole('button', { name: 'Revert', exact: true });
  await expect(revert).toBeVisible({ timeout: 60_000 });
  const file = join(project.localPath, 'und-1.txt');
  expect(existsSync(file)).toBe(true);
  await revert.click();
  const confirm = page.getByRole('dialog', { name: 'Revert UND-1: Hello file?' });
  const reopen = confirm.getByRole('checkbox', { name: /Reopen the task/ });
  await expect(reopen).toBeChecked();
  await confirm.getByRole('button', { name: 'Revert task' }).click();
  await expect(page.getByText('UND-1 reverted').first()).toBeVisible();
  await expect(d.getByTestId('task-reverted')).toContainText(
    /Reverted on main .* edit it, then approve it to build it again/,
  );
  expect(subject()).toBe('Revert UND-1: Hello file');
  expect(existsSync(file)).toBe(false);

  // The Git tab shows where it stands.
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: 'Git', exact: true }).click();
  await page.getByRole('tab', { name: /^Work by branch/ }).click();
  const line = page
    .getByTestId('git-work-group')
    .getByRole('listitem')
    .filter({ hasText: 'UND-1' });
  await expect(line).toContainText('Reverted');
  await expect(line.getByTitle('Revert commit')).toBeVisible();

  // Edit it, approve it: agents build it from scratch and it merges again.
  await page.getByRole('tab', { name: 'Plan & Tasks' }).click();
  await page.getByRole('button', { name: /Hello file/ }).click();
  await d.getByLabel('Title').fill('Hello file, take two');
  await d.getByLabel('Title').blur();
  await d.getByRole('button', { name: 'Approve' }).click();
  await expect(revert).toBeVisible({ timeout: 60_000 });
  await expect(d.getByTestId('task-reverted')).toBeHidden();
  expect(subject()).toBe('Merge UND-1: Hello file, take two');
  expect(existsSync(file)).toBe(true);

  // Without reopening it stays done, marked as reverted.
  await revert.click();
  const again = page.getByRole('dialog', { name: /Revert UND-1/ });
  await again.getByRole('checkbox', { name: /Reopen the task/ }).click();
  await again.getByRole('button', { name: 'Revert task' }).click();
  await expect(d.getByTestId('task-reverted')).toContainText('Reverted on main');
  await expect(d.getByRole('button', { name: 'Approve' })).toBeHidden();
  expect(existsSync(file)).toBe(false);
});

test('the drawer shows a followed pull request: state, checks, review and follow-up', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Followed');
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('Message the Planner').fill('Two greeting files');
  await page.getByRole('button', { name: 'Send (⌘↵)' }).click();
  await expect(page.getByText('Plan v1')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /Approve all \(2\)/ }).click();
  const list = page.getByRole('list', { name: 'Tasks' });
  await expect(list.getByText('Done')).toHaveCount(2, { timeout: 60_000 });

  // The test never talks to GitHub, so the pull request is added to the daemon's answer.
  let pr: Record<string, unknown> = {
    number: 12,
    url: 'https://github.com/octo/shop/pull/12',
    state: 'open',
    ci: {
      status: 'failed',
      sha: 'abc1234',
      at: Date.now(),
      checks: [
        { name: 'lint', conclusion: 'success', url: null, details: null },
        {
          name: 'test (ubuntu)',
          conclusion: 'failure',
          url: 'https://github.com/octo/shop/actions/runs/5',
          details: 'expected 2, got 1',
        },
      ],
    },
    review: 'changes_requested',
    rounds: 1,
    updates: 1,
    feedback: '2 review comments',
    waiting: 'Building is paused for this project',
    error: null,
  };
  await page.route(`**/api/projects/${project.id}/board`, async (route) => {
    const res = await route.fetch();
    const board = await res.json();
    Object.assign(board.tasks[0].pipeline, { pr, pullRequestUrl: pr.url });
    await route.fulfill({ response: res, json: board });
  });
  await page.reload();
  await page.getByRole('button', { name: /Hello file/ }).click();
  const card = page.getByRole('dialog').getByTestId('pull-request');
  await expect(card.getByRole('link', { name: 'Pull request #12' })).toHaveAttribute(
    'href',
    'https://github.com/octo/shop/pull/12',
  );
  await expect(card).toContainText('Open');
  await expect(card).toContainText('1 of 2 checks failed · Changes requested');
  await expect(card).toContainText('Latest follow-up: 2 review comments · updated 1 time');
  await expect(card).toContainText('Follow-up not started: Building is paused for this project');
  await card.getByText('2 checks', { exact: true }).click();
  await expect(card.getByText('expected 2, got 1')).toBeVisible();

  pr = { ...pr, state: 'merged', waiting: null };
  await page.reload();
  await expect(list.getByRole('link', { name: 'PR merged' })).toBeVisible();
  await page.getByRole('button', { name: /Hello file/ }).click();
  await expect(card).toContainText('Merged');
  await expect(card).not.toContainText('checks failed');
});

test('review before merge: request changes, then approve the merge', async ({ page, request }) => {
  await request.patch(`${E2E.daemonUrl}/api/settings`, {
    data: { pipeline: { requireHumanReviewBeforeMerge: true } },
  });
  const project = await newProject(request, 'Reviewed');
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('Message the Planner').fill('Two greeting files');
  await page.getByRole('button', { name: 'Send (⌘↵)' }).click();
  await expect(page.getByText('Plan v1')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /Hello file/ }).click();
  const d = page.getByRole('dialog');
  await d.getByRole('button', { name: 'Approve' }).click();
  const merge = d.getByRole('button', { name: 'Approve & merge' });
  await expect(merge).toBeVisible({ timeout: 60_000 });
  expect(() => readFileSync(join(project.localPath, 'rev-1.txt'))).toThrow(); // not merged yet

  await d.getByLabel('Requested changes').fill('Make the greeting say it was changed');
  await d.getByRole('button', { name: 'Request changes' }).click();
  await expect(merge).toBeHidden(); // back in the pipeline: Fixer → Review → Test → Document
  await expect(merge).toBeVisible({ timeout: 60_000 });
  await d.getByRole('tab', { name: 'Review & tests' }).click();
  await expect(d.getByText('You: changes requested')).toBeVisible();
  await merge.click();
  await expect(d.getByText('Done', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  expect(readFileSync(join(project.localPath, 'rev-1.txt'), 'utf8')).toBe('Changed by the fixer\n');
  await request.patch(`${E2E.daemonUrl}/api/settings`, {
    data: { pipeline: { requireHumanReviewBeforeMerge: false } },
  });
});

test('browser check: page errors go to the Fixer, and before/after screenshots are kept', async ({
  page,
  request,
}) => {
  test.setTimeout(200_000);
  const project = await newProject(request, 'Browser');
  // The app lists the greeting files; its page throws while a task's file isn't fixed yet.
  writeFileSync(
    join(project.localPath, 'server.js'),
    `const fs = require('fs');
require('http').createServer((q, r) => {
  const files = fs.readdirSync('.').filter((f) => f.endsWith('.txt'));
  const broken = files.some((f) => fs.readFileSync(f, 'utf8').startsWith('Hello from'));
  r.setHeader('content-type', 'text/html');
  r.end('<body style="font:24px sans-serif;background:' + (files.length ? '#dcfce7' : '#fee2e2') + '"><h1>Greetings</h1>' +
    (files.length ? '<ul><li>' + files.join('<li>') + '</ul>' : '<p>No greetings yet</p>') +
    (broken ? '<script>throw new Error("greeting is broken")</script>' : ''));
}).listen(process.env.PORT, () => console.log('Local: http://localhost:' + process.env.PORT + '/'));
`,
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: project.localPath, encoding: 'utf8' });
  git('add', 'server.js');
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@example.com', 'commit', '-qm', 'Add app');
  await request.patch(`${E2E.daemonUrl}/api/projects/${project.id}`, {
    data: { commands: { test: 'ls *.txt', run: 'node server.js' } },
  });

  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('Message the Planner').fill('Two greeting files');
  await page.getByRole('button', { name: 'Send (⌘↵)' }).click();
  await expect(page.getByText('Plan v1')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /Approve all \(2\)/ }).click();
  const list = page.getByRole('list', { name: 'Tasks' });
  await expect(list.getByText('Done')).toHaveCount(2, { timeout: 150_000 });

  await page.getByRole('button', { name: /Hello file/ }).click();
  const d = page.getByRole('dialog');
  await d.getByRole('tab', { name: 'Review & tests' }).click();
  const check = d.getByTestId('browser-check');
  await expect(check).toContainText('The app loaded without errors');
  await expect(check).toContainText(/http:\/\/localhost:\d+\/ · HTTP 200/);
  const loaded = async (name: RegExp, scope = check) => {
    const img = scope.getByRole('img', { name });
    await img.scrollIntoViewIfNeeded();
    await expect
      .poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth))
      .toBe(1280);
  };
  await loaded(/^The app before BRO-1$/);
  await loaded(/^The app after BRO-1$/);
  // The first check failed and the Fixer got the page error: its test run says so.
  await expect(
    d.getByText(/The browser check failed: Uncaught error: greeting is broken/),
  ).toBeVisible();

  await d.getByRole('tab', { name: 'Report' }).click();
  await loaded(/^The app before BRO-1$/, d.getByTestId('screenshots'));
  await expect(d.getByRole('heading', { name: 'Browser check' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Docs shows the report with both pictures in it, and so does the export.
  await page.getByRole('tab', { name: 'Docs' }).click();
  await page.getByRole('button', { name: /BRO-1: Hello file/ }).click();
  const doc = page.getByTestId('doc-content');
  await loaded(/^Before this task$/, doc);
  await loaded(/^After this task$/, doc);
  const all = await request.get(`${E2E.daemonUrl}/api/projects/${project.id}/docs/export`);
  expect((await all.text()).match(/data:image\/jpeg;base64/g)).toHaveLength(4);
  // Running the app left nothing behind in the repo.
  expect(git('status', '--porcelain')).toBe('');
});

test('git tab: carry agent work to a new working branch, merge it back and push it', async ({
  page,
  request,
}) => {
  test.slow(); // builds two tasks first, then walks through every branch action
  const project = await newProject(request, 'Branches');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: project.localPath, encoding: 'utf8' }).trim();
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('Message the Planner').fill('Two greeting files');
  await page.getByRole('button', { name: 'Send (⌘↵)' }).click();
  await expect(page.getByText('Plan v1')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /Approve all \(2\)/ }).click();
  await expect(page.getByRole('list', { name: 'Tasks' }).getByText('Done')).toHaveCount(2, {
    timeout: 60_000,
  });

  // Two branches from before the agents' work.
  const root = git('rev-list', '--max-parents=0', 'HEAD');
  git('branch', 'develop', root);
  git('branch', 'release', root);
  await page.getByRole('tab', { name: 'Git', exact: true }).click();
  const pickWorking = async (branch: string) => {
    await page.getByLabel('Working branch').click();
    await page.getByRole('option', { name: branch, exact: true }).click();
  };

  // Moving off main asks first; switching without the work warns that it was left behind.
  await pickWorking('develop');
  let dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Bring agent work over to develop?');
  await expect(dialog).toContainText('from 2 finished tasks');
  await dialog.getByRole('button', { name: 'Switch without it' }).click();
  await expect(page.getByLabel('Working branch')).toHaveText('develop');
  const work = page.getByTestId('git-notice-work');
  await expect(work).toContainText('2 finished tasks merged into main, not develop');
  await work.getByRole('button', { name: 'Merge main into develop' }).click();
  await expect(work).toBeHidden();
  // develop started empty, so after the merge its files match main's exactly.
  expect(git('diff', '--name-only', 'main', 'develop')).toBe('');

  // Back to main (nothing to carry), then to release, bringing the work along.
  await pickWorking('main');
  await expect(page.getByLabel('Working branch')).toHaveText('main');
  await pickWorking('release');
  dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Bring it over and switch' }).click();
  await expect(page.getByText('Brought main into release; agents now use release')).toBeVisible();
  expect(git('diff', '--name-only', 'main', 'release')).toBe('');

  // With a remote, unpushed agent work is called out and can be pushed from the warning.
  const remote = join(WORK, `remote-${Date.now() % 100000}.git`);
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git('remote', 'add', 'origin', remote);
  await page.getByRole('button', { name: 'Fetch' }).click();
  const unpushed = page.getByTestId('git-notice-unpushed').filter({ hasText: 'main' });
  await expect(unpushed).toContainText('Agent work on main is only on this machine');
  await unpushed.getByRole('button', { name: 'Push main' }).click();
  await expect(unpushed).toBeHidden();
  expect(execFileSync('git', ['rev-parse', 'main'], { cwd: remote, encoding: 'utf8' }).trim()).toBe(
    git('rev-parse', 'main'),
  );
});
