import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E } from '../playwright.config';

async function createProject(request: APIRequestContext, name: string) {
  const created = await request.post(`${E2E.daemonUrl}/api/projects`, {
    data: {
      mode: 'scratch',
      name,
      location: { kind: 'local', parentDir: process.env.AF_E2E_WORK, folderName: name },
    },
  });
  expect(created.ok()).toBe(true);
  const { id, localPath } = await created.json();
  const base = `${E2E.daemonUrl}/api/projects/${id}`;
  await request.post(`${base}/pipeline/pause`);
  const file = join(localPath, 'tasks.csv');
  writeFileSync(
    file,
    'Title,Priority\nLogin page,High\nLogin tests,High\nLogin docs,Low\nBilling,High',
  );
  const source = await request.post(`${base}/sheets`, {
    data: {
      name: 'Tasks',
      kind: 'file',
      location: file,
      autoStart: false,
      autoEnrich: false,
      pollingIntervalSec: null,
    },
  });
  expect(source.ok()).toBe(true);
  const getTasks = async () => (await (await request.get(`${base}/board`)).json()).tasks;
  await expect.poll(async () => (await getTasks()).length).toBe(4);
  const tasks = await getTasks();
  const tests = tasks.find((t: { title: string }) => t.title === 'Login tests');
  const pageTask = tasks.find((t: { title: string }) => t.title === 'Login page');
  expect(
    (
      await request.put(`${E2E.daemonUrl}/api/tasks/${tests.id}/dependencies`, {
        data: { dependsOn: [pageTask.id] },
      })
    ).ok(),
  ).toBe(true);
  expect((await request.post(`${E2E.daemonUrl}/api/tasks/${tests.id}/approve`)).ok()).toBe(true);
  return { id, tests, pageTask, getTasks };
}

async function openPlan(page: Page, id: string) {
  await page.goto(`/projects/${id}`);
  await page.getByRole('tab', { name: 'Plan & Tasks', exact: true }).click();
  await expect(page.getByRole('searchbox', { name: 'Search tasks' })).toBeVisible();
}

test('combine filters across views, keep dependencies visible and restore project preferences', async ({
  page,
  request,
}) => {
  const project = await createProject(request, 'FilterOne');
  const other = await createProject(request, 'FilterTwo');
  await openPlan(page, project.id);
  const search = page.getByRole('searchbox', { name: 'Search tasks' });
  const count = page.getByRole('status', { name: 'Task matches' });
  const list = page.getByRole('list', { name: 'Tasks', exact: true });
  const status = page.getByRole('combobox', { name: 'Filter by task status' });
  const priority = page.getByRole('combobox', { name: 'Filter by task priority' });
  const clear = page.getByRole('button', { name: 'Clear filters' });
  await list.getByRole('checkbox', { name: `Select ${project.pageTask.key}` }).check();
  await search.fill('  LoGiN  ');
  await expect(count).toHaveText('Showing 3 of 4 tasks');
  await expect(page.getByText('1 selected')).toHaveCount(0);
  await priority.click();
  await page.getByRole('option', { name: 'high', exact: true }).click();
  await expect(count).toHaveText('Showing 2 of 4 tasks');
  await status.click();
  await page.getByRole('option', { name: 'Approved', exact: true }).click();
  await expect(count).toHaveText('Showing 1 of 4 tasks');
  await expect(list).toContainText(`after ${project.pageTask.key}`);
  await expect(list.getByRole('button', { name: /Reorder/ })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Board', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Approved' })).toContainText('Login tests');
  await expect(page.getByRole('region', { name: 'Draft' })).not.toContainText('Login page');
  await page.getByRole('tab', { name: 'Graph', exact: true }).click();
  await expect(
    page.getByRole('img', { name: 'Task dependency graph' }).getByRole('button'),
  ).toHaveCount(4);
  await openPlan(page, other.id);
  await expect(count).toHaveText('Showing 4 of 4 tasks');
  await openPlan(page, project.id);
  await expect(search).toHaveValue('  LoGiN  ');
  await expect(count).toHaveText('Showing 1 of 4 tasks');
  await expect(status).toHaveText('Approved');
  await expect(priority).toHaveText('high');
  await search.fill('missing');
  await expect(page.getByText('No tasks match your filters.')).toBeVisible();
  await clear.click();
  await expect(count).toHaveText('Showing 4 of 4 tasks');
  await expect(list.getByRole('button', { name: /Reorder/ })).toHaveCount(4);
  await search.fill(project.tests.key.toLowerCase());
  await expect(list).toContainText('Login tests');
  await expect(count).toHaveText('Showing 1 of 4 tasks');
  await clear.click();
  await page.reload();
  await expect(search).toHaveValue('');
  await expect(count).toHaveText('Showing 4 of 4 tasks');
});

test('mobile filters tolerate invalid saved settings and respond to live task changes', async ({
  page,
  request,
}) => {
  const project = await createProject(request, 'MobileFilter');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(
    (id) =>
      localStorage.setItem(
        `ai-harness.task-filters.${id}`,
        '{"status":"invalid","query":42,"priority":"low"}',
      ),
    project.id,
  );
  await openPlan(page, project.id);
  const bar = page.getByRole('search', { name: 'Filter tasks' });
  const count = page.getByRole('status', { name: 'Task matches' });
  await expect(count).toHaveText('Showing 1 of 4 tasks');
  await expect(bar.getByRole('searchbox')).toHaveValue('');
  await expect(bar.getByRole('combobox').first()).toHaveText('All statuses');
  expect(await bar.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await bar.screenshot({ path: test.info().outputPath('mobile-filters.png') });
  expect(
    (
      await request.patch(`${E2E.daemonUrl}/api/tasks/${project.pageTask.id}`, {
        data: { priority: 'low' },
      })
    ).ok(),
  ).toBe(true);
  await expect(count).toHaveText('Showing 2 of 4 tasks');
  await bar.getByRole('button', { name: 'Clear filters' }).click();
  await expect(count).toHaveText('Showing 4 of 4 tasks');
});
