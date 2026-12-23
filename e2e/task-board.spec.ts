import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E } from '../playwright.config';

type Task = {
  id: string;
  key: string;
  title: string;
  priority: string;
  status: string;
  roleModels: Record<string, string>;
  effort: string | null;
};
const WORK = join(process.env.AF_E2E_WORK!, 'task-board');

async function board(request: APIRequestContext, id: string): Promise<{ tasks: Task[] }> {
  const response = await request.get(`${E2E.daemonUrl}/api/projects/${id}/board`);
  expect(response.ok()).toBe(true);
  return response.json();
}

async function setup(request: APIRequestContext, count = 3) {
  mkdirSync(WORK, { recursive: true });
  const response = await request.post(`${E2E.daemonUrl}/api/projects`, {
    data: {
      mode: 'scratch',
      name: 'Task Board Demo',
      location: { kind: 'local', parentDir: WORK, folderName: `board-${Date.now()}` },
    },
  });
  expect(response.status()).toBe(201);
  const project = (await response.json()) as { id: string };
  expect(
    (await request.post(`${E2E.daemonUrl}/api/projects/${project.id}/pipeline/pause`)).ok(),
  ).toBe(true);
  const csv = join(WORK, `${project.id}.csv`);
  writeFileSync(
    csv,
    [
      'ID,Title,Priority',
      ...Array.from({ length: count }, (_, i) => `T-${i + 1},Task ${i + 1},Medium`),
    ].join('\n'),
  );
  const imported = await request.post(`${E2E.daemonUrl}/api/projects/${project.id}/sheets`, {
    data: {
      name: 'Backlog',
      kind: 'file',
      location: csv,
      autoStart: false,
      autoEnrich: false,
      pollingIntervalSec: null,
    },
  });
  expect(imported.status()).toBe(201);
  await expect.poll(async () => (await board(request, project.id)).tasks.length).toBe(count);
  return { ...project, tasks: (await board(request, project.id)).tasks };
}

async function openTasks(page: Page, projectId: string) {
  await page.goto(`/projects/${projectId}`);
  await page.getByRole('tab', { name: 'Plan & Tasks', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Tasks', exact: true })).toBeVisible();
}

async function shot(page: Page, name: string) {
  if (process.env.AF_E2E_SHOTS) {
    mkdirSync(process.env.AF_E2E_SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.AF_E2E_SHOTS, `${name}.png`), fullPage: true });
  }
}

test('bulk priority selection, retry, persisted values and mobile layout', async ({
  page,
  request,
}) => {
  const project = await setup(request);
  await openTasks(page, project.id);
  const list = page.getByRole('list', { name: 'Tasks', exact: true });
  const actions = page.getByRole('group', { name: 'Selected task actions' });
  await expect(actions).toHaveCount(0);
  for (const task of project.tasks.slice(0, 2))
    await list.getByRole('checkbox', { name: `Select ${task.key}`, exact: true }).check();
  await expect(actions).toContainText('2 selected');
  const priority = actions.getByRole('combobox', { name: 'Set selected tasks priority' });
  await priority.click();
  await expect(page.getByRole('option')).toHaveCount(4);
  await shot(page, 'bulk-priority-desktop');
  await page.getByRole('option', { name: 'critical', exact: true }).click();
  await expect(actions).toHaveCount(0);
  await expect(list.getByRole('listitem').nth(0)).toContainText('critical');
  await expect(list.getByRole('listitem').nth(1)).toContainText('critical');
  await expect(list.getByRole('listitem').nth(2)).toContainText('medium');
  expect((await board(request, project.id)).tasks.map((task) => task.priority)).toEqual([
    'critical',
    'critical',
    'medium',
  ]);
  await page.reload();
  await expect(list.getByRole('listitem').nth(0)).toContainText('critical');

  await list
    .getByRole('checkbox', { name: `Select ${project.tasks[0]!.key}`, exact: true })
    .check();
  const url = `**/api/projects/${project.id}/tasks/priority`;
  // A failed request must keep the selection available for retry.
  await page.route(url, (route) =>
    route.fulfill({
      status: 409,
      json: { error: { code: 'CONFLICT', message: 'Task became active; try again' } },
    }),
  );
  await priority.click();
  await page.getByRole('option', { name: 'low', exact: true }).click();
  await expect(page.getByText('Could not update priorities', { exact: true })).toBeVisible();
  await expect(actions).toContainText('1 selected');
  await expect(list.getByRole('listitem').nth(0)).toContainText('critical');
  await page.unroute(url);
  await priority.click();
  await page.getByRole('option', { name: 'low', exact: true }).click();
  await expect(actions).toHaveCount(0);
  await expect(list.getByRole('listitem').nth(0)).toContainText('low');

  await page.setViewportSize({ width: 390, height: 844 });
  for (const task of project.tasks.slice(0, 2))
    await list.getByRole('checkbox', { name: `Select ${task.key}`, exact: true }).check();
  await priority.scrollIntoViewIfNeeded();
  await expect(priority).toBeVisible();
  const bounds = await actions.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await shot(page, 'bulk-priority-mobile');
  await priority.click();
  await page.getByRole('option', { name: 'high', exact: true }).click();
  await expect(actions).toHaveCount(0);
  expect((await board(request, project.id)).tasks.map((task) => task.priority)).toEqual([
    'high',
    'high',
    'medium',
  ]);
});

test('locked selections disable bulk priority and recover after deselection', async ({
  page,
  request,
}) => {
  const project = await setup(request);
  // Model an already-running task in the read response; the server-side lock is covered by API tests.
  await page.route(`**/api/projects/${project.id}/board`, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.tasks[1].status = 'IN_DEVELOPMENT';
    await route.fulfill({ response, json: data });
  });
  await openTasks(page, project.id);
  const list = page.getByRole('list', { name: 'Tasks', exact: true });
  for (const task of project.tasks.slice(0, 2))
    await list.getByRole('checkbox', { name: `Select ${task.key}`, exact: true }).check();
  const actions = page.getByRole('group', { name: 'Selected task actions' });
  const priority = actions.getByRole('combobox', { name: 'Set selected tasks priority' });
  await expect(priority).toBeDisabled();
  await expect(actions).toContainText('Deselect active or completed tasks to set priority.');
  await list
    .getByRole('checkbox', { name: `Select ${project.tasks[1]!.key}`, exact: true })
    .uncheck();
  await expect(priority).toBeEnabled();
});

test('splitting from the drawer preserves model and effort settings', async ({ page, request }) => {
  const project = await setup(request, 1);
  const task = project.tasks[0]!;
  expect(
    (
      await request.patch(`${E2E.daemonUrl}/api/tasks/${task.id}`, {
        data: { roleModels: { developer: 'opus' }, effort: 'high' },
      })
    ).ok(),
  ).toBe(true);
  await openTasks(page, project.id);
  await page
    .getByRole('list', { name: 'Tasks', exact: true })
    .getByRole('button', { name: /Task 1/ })
    .click();
  const drawer = page.getByRole('dialog', { name: 'Task 1', exact: true });
  await drawer.getByRole('button', { name: 'Split', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Split ${task.key}`, exact: true });
  await dialog.getByRole('button', { name: 'Split into 2', exact: true }).click();
  await expect.poll(async () => (await board(request, project.id)).tasks.length).toBe(2);
  for (const part of (await board(request, project.id)).tasks) {
    expect(part.roleModels).toEqual({ developer: 'opus' });
    expect(part.effort).toBe('high');
  }
});

test('drag reordering works with more than 200 tasks and survives reload', async ({
  page,
  request,
}) => {
  const project = await setup(request, 201);
  await openTasks(page, project.id);
  const list = page.getByRole('list', { name: 'Tasks', exact: true });
  await expect(list.getByRole('listitem')).toHaveCount(201);
  const handle = list.getByRole('button', {
    name: `Reorder ${project.tasks[0]!.key}`,
    exact: true,
  });
  await handle.scrollIntoViewIfNeeded();
  const first = await handle.boundingBox();
  const second = await list
    .getByRole('button', { name: `Reorder ${project.tasks[1]!.key}`, exact: true })
    .boundingBox();
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  const x = first!.x + first!.width / 2;
  const y = first!.y + first!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y, { steps: 3 });
  await expect(handle).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.move(x, second!.y + second!.height / 2, { steps: 8 });
  await expect(
    page.getByText(
      `Draggable item ${project.tasks[0]!.id} was moved over droppable area ${project.tasks[1]!.id}.`,
      { exact: true },
    ),
  ).toBeAttached();
  const reordered = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/projects/${project.id}/tasks/reorder`) &&
      response.request().method() === 'POST',
  );
  await page.mouse.up();
  const response = await reordered;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON().taskIds).toHaveLength(201);
  const expected = [
    project.tasks[1]!.id,
    project.tasks[0]!.id,
    ...project.tasks.slice(2).map((task) => task.id),
  ];
  expect((await board(request, project.id)).tasks.map((task) => task.id)).toEqual(expected);
  await page.reload();
  await expect(list.getByRole('listitem').first()).toContainText(project.tasks[1]!.key);
});
