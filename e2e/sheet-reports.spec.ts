import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E } from '../playwright.config';

const WORK = join(process.env.AF_E2E_WORK!, 'sheet-reports');

async function newProject(request: APIRequestContext, name: string) {
  mkdirSync(WORK, { recursive: true });
  const res = await request.post(`${E2E.daemonUrl}/api/projects`, {
    data: {
      mode: 'scratch',
      name,
      location: { kind: 'local', parentDir: WORK, folderName: `report-${Date.now()}` },
    },
  });
  expect(res.ok()).toBe(true);
  const project = (await res.json()) as { id: string };
  await request.post(`${E2E.daemonUrl}/api/projects/${project.id}/pipeline/pause`);
  return project;
}

async function downloadReport(page: Page, link: ReturnType<Page['getByRole']>) {
  const downloading = page.waitForEvent('download');
  await link.click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^sheet-sync-report-sht_.+\.csv$/);
  expect(await download.failure()).toBeNull();
  return readFileSync((await download.path())!, 'utf8');
}

async function screenshot(page: Page, name: string) {
  if (process.env.AF_E2E_SHOTS) {
    mkdirSync(process.env.AF_E2E_SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.AF_E2E_SHOTS, `${name}.png`), fullPage: true });
  }
}

test('quoted CSV headers, complete preview counts and a downloadable sync report', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Large Sheet Report');
  const csv = join(WORK, 'large-backlog.csv');
  writeFileSync(
    csv,
    [
      'ID;"Task title, Summary, Description, Notes";Priority;Status',
      ...Array.from(
        { length: 85 },
        (_, i) => `T-${i + 1};Task ${i + 1};High;${i < 75 ? '' : 'Done'}`,
      ),
    ].join('\r\n'),
  );

  await page.goto('/integrations');
  const card = page.locator('[data-slot="card"]', { hasText: 'Spreadsheets' });
  await card.getByRole('button', { name: 'Connect sheet' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Project' }).click();
  await page.getByRole('option', { name: 'Large Sheet Report' }).click();
  await dialog.getByRole('radio', { name: /Excel or CSV file/ }).click();
  await dialog.getByLabel('File path').fill(csv);
  await dialog.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(dialog).toContainText('75 tasks to import');
  await expect(dialog).toContainText('(10 marked done/skipped)');
  await expect(dialog).toContainText('Showing the first 50 of 85 rows.');
  await expect(dialog.locator('tbody tr')).toHaveCount(50);
  await expect(dialog.locator('tbody tr').first()).toContainText('Task 1');
  await expect(dialog.locator('tbody tr').first()).toContainText('high');
  await dialog.getByLabel('Name', { exact: true }).fill('Backlog, "Démo"');
  await dialog.getByRole('switch', { name: /Start working automatically/ }).click();
  await dialog.getByRole('switch', { name: /Let the Planner detail/ }).click();
  await screenshot(page, 'spreadsheet-preview');
  await dialog.getByRole('button', { name: 'Connect & import' }).click();
  await expect(dialog).toBeHidden();

  const row = card.getByRole('listitem').filter({ hasText: 'Backlog, "Démo"' });
  await expect(row).toContainText('75 new', { timeout: 15_000 });
  const link = row.getByRole('link', { name: 'Report', exact: true });
  await expect(link).toBeVisible();
  const report = await downloadReport(page, link);
  expect(report.startsWith('\uFEFF')).toBe(true);
  expect(report).toContain('"Source","Name","Backlog, ""Démo"""');
  expect(report).toContain('"Last completed sync","Total rows","85"');
  expect(report).toContain('"Last completed sync","Created","75"');
  expect(report).toContain('"Last completed sync","Skipped","10"');
  expect(report).toContain('"Last completed sync","Started tasks","0"');

  const sources = await (
    await request.get(`${E2E.daemonUrl}/api/projects/${project.id}/sheets`)
  ).json();
  const source = sources[0] as { id: string; lastSyncedAt: number };
  const board = await (
    await request.get(`${E2E.daemonUrl}/api/projects/${project.id}/board`)
  ).json();
  expect(board.tasks).toHaveLength(75);
  expect(
    board.tasks.every(
      (task: { priority: string; status: string }) =>
        task.priority === 'high' && task.status === 'DRAFT',
    ),
  ).toBe(true);
  const afterDownload = await (
    await request.get(`${E2E.daemonUrl}/api/projects/${project.id}/sheets`)
  ).json();
  expect(afterDownload[0].lastSyncedAt).toBe(source.lastSyncedAt);

  const syncFinished = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/sheets/${source.id}/sync`) &&
      response.request().method() === 'POST',
  );
  await row.getByRole('button', { name: 'Sync', exact: true }).click();
  const synced = await syncFinished;
  expect(synced.ok()).toBe(true);
  expect(await synced.json()).toMatchObject({ created: 0, unchanged: 75, skipped: 10 });
  await expect(row.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
  const repeatedReport = await downloadReport(page, link);
  expect(repeatedReport).toContain('"Last completed sync","Created","0"');
  expect(repeatedReport).toContain('"Last completed sync","Unchanged","75"');
  await row.scrollIntoViewIfNeeded();
  await screenshot(page, 'spreadsheet-report-desktop');

  rmSync(csv);
  await row.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect(row).toContainText('File not found');
  const failedReport = await downloadReport(page, link);
  expect(failedReport).toContain('"Last completed sync","Unchanged","75"');
  expect(failedReport).toContain('"Latest attempt","Error","File not found:');

  await page.setViewportSize({ width: 390, height: 844 });
  await row.scrollIntoViewIfNeeded();
  await expect(link).toBeVisible();
  const rowBounds = await row.boundingBox();
  const linkBounds = await link.boundingBox();
  expect(rowBounds).not.toBeNull();
  expect(linkBounds).not.toBeNull();
  expect(linkBounds!.x).toBeGreaterThanOrEqual(rowBounds!.x);
  expect(linkBounds!.x + linkBounds!.width).toBeLessThanOrEqual(rowBounds!.x + rowBounds!.width);
  await screenshot(page, 'spreadsheet-report-mobile');

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/projects/${project.id}`);
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(
    page
      .getByRole('listitem')
      .filter({ hasText: 'Backlog, "Démo"' })
      .getByRole('link', { name: 'Report', exact: true }),
  ).toBeVisible();
});

test('first failed sync offers an error report without invented import counts', async ({
  page,
  request,
}) => {
  const project = await newProject(request, 'Failed Sheet Report');
  const csv = join(WORK, 'missing.csv');
  const create = await request.post(`${E2E.daemonUrl}/api/projects/${project.id}/sheets`, {
    data: {
      name: 'Missing spreadsheet',
      kind: 'file',
      location: csv,
      autoStart: false,
      autoEnrich: false,
      pollingIntervalSec: null,
    },
  });
  expect(create.status()).toBe(201);
  await page.goto('/integrations');
  const row = page.getByRole('listitem').filter({ hasText: 'Missing spreadsheet' });
  await expect(row).toContainText('File not found');
  const report = await downloadReport(page, row.getByRole('link', { name: 'Report', exact: true }));
  expect(report).toContain('"Last completed sync","Status","No completed sync"');
  expect(report).toContain('"Latest attempt","Error","File not found:');
  expect(report).not.toContain('"Created"');
});
