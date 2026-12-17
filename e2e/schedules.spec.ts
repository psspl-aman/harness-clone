import { expect, test, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E } from '../playwright.config';

const WORK = join(process.env.AF_E2E_WORK!, 'schedules');

async function newProject(request: APIRequestContext, name: string) {
  mkdirSync(WORK, { recursive: true });
  const created = await request.post(`${E2E.daemonUrl}/api/projects`, {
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
  expect(created.ok()).toBe(true);
  const project = (await created.json()) as { id: string; localPath: string };
  // Keep agents out of these tests: approved tasks just wait.
  await request.post(`${E2E.daemonUrl}/api/projects/${project.id}/pipeline/pause`);
  return project;
}

test('schedule a task: add, run now, open it, edit, turn off and delete', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Timetable');
  await page.goto(`/projects/${project.id}`);
  await page.getByRole('tab', { name: 'Overview' }).click();
  const card = page.getByTestId('schedules');
  await expect(card).toContainText('Nothing is scheduled yet.');
  // Checks need a build or test command first.
  await expect(card.getByRole('button', { name: 'Nightly checks' })).toBeDisabled();

  await card.getByRole('button', { name: 'Add schedule' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Task title').fill('Refresh sample data');
  await dialog.getByLabel('Task description').fill('Regenerate the fixtures.');
  await dialog.getByRole('button', { name: 'Weekdays' }).click();
  await dialog.getByLabel('Time', { exact: true }).fill('07:30');
  await dialog.getByRole('button', { name: 'Add schedule' }).click();
  await expect(dialog).toBeHidden();

  const row = card.getByTestId('schedule');
  await expect(row).toContainText('Refresh sample data');
  await expect(row).toContainText('Weekdays at 07:30 · creates a task');
  await expect(row).toContainText('Next: ');

  await row.getByRole('button', { name: 'Run now' }).click();
  await expect(row).toContainText(/TIM-1 created as a draft/);
  // A second run doesn't add another while the first is open.
  await row.getByRole('button', { name: 'Run now' }).click();
  await expect(row).toContainText('TIM-1 from the last run is still open');

  await row.getByRole('button', { name: 'Edit Refresh sample data' }).click();
  await dialog.getByRole('button', { name: 'Every day' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(row).toContainText('Every day at 07:30');
  await row.getByRole('switch', { name: 'Refresh sample data on' }).click();
  await expect(row).toContainText('Off');

  await row.getByRole('button', { name: /TIM-1/ }).click();
  await expect(page.getByRole('dialog')).toContainText('Regenerate the fixtures.');
  await page.keyboard.press('Escape');

  await page.getByRole('tab', { name: 'Overview' }).click();
  await row.getByRole('button', { name: 'Delete Refresh sample data' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(card).toContainText('Nothing is scheduled yet.');
});

test('nightly checks: a failing test becomes a bug task, in a separate copy of the project', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Nightly');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: project.localPath, encoding: 'utf8' });
  writeFileSync(
    join(project.localPath, 'check.js'),
    `require('fs').writeFileSync('left-behind.txt', ''); console.log('total should be 3'); process.exit(1);`,
  );
  git('add', 'check.js');
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@example.com', 'commit', '-qm', 'Add checks');
  await request.patch(`${E2E.daemonUrl}/api/projects/${project.id}`, {
    data: { commands: { test: 'node check.js' } },
  });

  await page.goto(`/projects/${project.id}`);
  await page.getByRole('tab', { name: 'Overview' }).click();
  const card = page.getByTestId('schedules');
  await card.getByRole('button', { name: 'Nightly checks' }).click();
  const row = card.getByTestId('schedule');
  await expect(row).toContainText('Every day at 02:00 · runs the build and tests');
  await row.getByRole('button', { name: 'Run now' }).click();
  await expect(row).toContainText(/The test command exited with code 1; NIG-1 created as a draft/, {
    timeout: 20_000,
  });
  if (process.env.AF_E2E_SHOTS)
    await card.screenshot({ path: join(process.env.AF_E2E_SHOTS, 'schedules.png') });
  expect(git('status', '--porcelain')).not.toContain('left-behind.txt');

  await row.getByRole('button', { name: /NIG-1/ }).click();
  await expect(page.getByRole('dialog')).toContainText('total should be 3');
});
