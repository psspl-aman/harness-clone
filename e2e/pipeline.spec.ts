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
    // After a fix loop the Documenter is asked for lessons ("Problems fixed along the way").
    documenterLesson: {
      text: JSON.stringify({
        summary: 'Added the greeting file.',
        report: 'Created the greeting file at the repo root.',
        docsUpdated: [],
        memory: [
          {
            kind: 'pitfall',
            title: 'Greeting page must not throw',
            content: 'The page script runs on load; guard it so the browser check passes.',
          },
        ],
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
const r = role === 'documenter' && stdin.includes('Problems fixed along the way') ? roles.documenterLesson : roles[role];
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

  // Undo a merged task from its drawer: a revert commit on the working branch.
  await page.getByRole('tab', { name: 'Plan & Tasks' }).click();
  await page.getByRole('button', { name: /Bye file/ }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByRole('button', { name: 'Revert', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: /Revert GRE-2: Bye file\?/ });
  await confirm.getByRole('button', { name: 'Revert task' }).click();
  await expect(page.getByText('GRE-2 reverted').first()).toBeVisible();
  await expect(drawer.getByTestId('task-reverted')).toContainText('Reverted on main');
  expect(
    execFileSync('git', ['log', '-1', '--format=%s', 'main'], {
      cwd: project.localPath,
      encoding: 'utf8',
    }).trim(),
  ).toBe('Revert GRE-2: Bye file');
  expect(existsSync(join(project.localPath, 'gre-2.txt'))).toBe(false);
  await page.keyboard.press('Escape');

  // The Git tab lists it as reverted, with the revert commit.
  await page.getByRole('tab', { name: 'Git', exact: true }).click();
  await page.getByRole('tab', { name: /^Work by branch/ }).click();
  const gre2 = page
    .getByTestId('git-work-group')
    .getByRole('listitem')
    .filter({ hasText: 'GRE-2' });
  await expect(gre2).toContainText('Reverted');
  await expect(gre2.getByTitle('Revert commit')).toBeVisible();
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

test('git tab: carry agent work to a new working branch, merge it back and push it', async ({
  page,
  request,
}) => {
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

test('browser check: a page that throws goes to the Fixer, and the drawer shows the check', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Browser');
  // The app: its page throws until the Fixer has changed the task's file.
  writeFileSync(
    join(project.localPath, 'server.js'),
    `const fs = require('fs');
const fixed = () => fs.readdirSync('.').some((f) => f.endsWith('.txt') && fs.readFileSync(f, 'utf8').includes('Changed by the fixer'));
require('http').createServer((q, r) => {
  r.setHeader('content-type', 'text/html');
  r.end(fixed() ? '<h1>Greeting ok</h1>' : '<h1>Greeting</h1><script>throw new Error("greeting is broken")</script>');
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
  await expect(list.getByText('Done')).toHaveCount(2, { timeout: 120_000 });

  await page.getByRole('button', { name: /Hello file/ }).click();
  const d = page.getByRole('dialog');
  await d.getByRole('tab', { name: 'Review & tests' }).click();
  const check = d.getByTestId('browser-check');
  await expect(check).toContainText('The app loaded without errors');
  await expect(check).toContainText(/http:\/\/localhost:\d+\/ · HTTP 200/);
  const shot = check.getByRole('img', { name: 'Screenshot of the app in the browser check' });
  await expect(shot).toBeVisible();
  await expect
    .poll(() => shot.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
    .toBeGreaterThan(0);
  // The first check failed and the Fixer got the page error: its test run says so.
  await expect(
    d.getByText(/The browser check failed: Uncaught error: greeting is broken/),
  ).toBeVisible();
  await page.keyboard.press('Escape');

  // Learning memory: the fix loop became a project pitfall, tagged as a lesson.
  await page.getByRole('tab', { name: 'Memory' }).click();
  const lesson = page
    .getByTestId('memory-entry')
    .filter({ hasText: 'Greeting page must not throw' });
  await expect(lesson).toBeVisible();
  await expect(lesson).toContainText('lesson');
});

test('spend cap: a task stops at its cap and says why; the plan shows its cost estimate', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Capped');
  // Each fake run costs $0.004, so the cap is reached after the Developer.
  await request.patch(`${E2E.daemonUrl}/api/projects/${project.id}`, {
    data: { pipeline: { maxTaskCostUsd: 0.001 } },
  });
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('Message the Planner').fill('Two greeting files');
  await page.getByRole('button', { name: 'Send (⌘↵)' }).click();
  await expect(page.getByText('Plan v1')).toBeVisible({ timeout: 15_000 });

  // Earlier tests finished several tasks of this size, so the plan has a cost estimate
  // (learned medians are cached for a minute, hence the reloads).
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId('plan-cost')).toContainText(/≈ \$[\d.]+ to go/, {
      timeout: 2_000,
    });
  }).toPass({ timeout: 90_000, intervals: [5_000] });

  await page.getByRole('button', { name: /Approve all \(2\)/ }).click();
  const list = page.getByRole('list', { name: 'Tasks' });
  await expect(list.getByText('Needs you')).toHaveCount(2, { timeout: 60_000 });
  await page.getByRole('button', { name: /Hello file/ }).click();
  const d = page.getByRole('dialog');
  // Shown in the status line and in the "Needs you" banner.
  await expect(
    d.getByText(
      /Spent \$0\.0\d+, reaching its \$0\.001 spend cap — retry to allow another \$0\.001/,
    ),
  ).toHaveCount(2);
  await expect(d.getByRole('button', { name: 'Retry this step' })).toBeVisible();
  await page.keyboard.press('Escape');
});
