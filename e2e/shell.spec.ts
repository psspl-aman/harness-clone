import { expect, test } from '@playwright/test';
import { E2E } from '../playwright.config';

test.beforeEach(async ({ request }) => {
  // Start from an empty project registry (removes DB rows only; test folders stay in tmp).
  const projects = (await (await request.get(`${E2E.daemonUrl}/api/projects`)).json()) as {
    id: string;
  }[];
  for (const p of projects) await request.delete(`${E2E.daemonUrl}/api/projects/${p.id}`);
  // Reset settings touched by tests to defaults.
  await request.patch(`${E2E.daemonUrl}/api/settings`, {
    data: { pipeline: { maxFixLoops: 3, requireHumanReviewBeforeMerge: false } },
  });
});

test('shell loads, connects live and shows the empty dashboard', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Daemon connection: Live' })).toBeVisible();
  await expect(page.getByText('No projects yet')).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: 'Attach existing' })).toHaveCount(
    2,
  ); // header + empty state
});

test('command palette navigates and keyboard shortcuts work', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('status', { name: 'Daemon connection: Live' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder('Type a command or search…').fill('settings');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await page.keyboard.press('g');
  await page.keyboard.press('p');
  await expect(page).toHaveURL(/\/$/);
});

test('settings save persists and validates', async ({ page, request }) => {
  await page.goto('/settings');
  const loops = page.getByLabel('Max fix loops per task');
  await expect(loops).toHaveValue('3');

  await loops.fill('42');
  await expect(page.getByText(/pipeline\.maxFixLoops/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();

  await loops.fill('5');
  await page.getByRole('switch', { name: 'Require my review before merge' }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  await expect(page.getByText('Unsaved changes')).toBeHidden();

  const saved = await (await request.get(`${E2E.daemonUrl}/api/settings`)).json();
  expect(saved.pipeline).toMatchObject({ maxFixLoops: 5, requireHumanReviewBeforeMerge: true });

  await page.reload();
  await expect(page.getByLabel('Max fix loops per task')).toHaveValue('5');
});

test('changes made elsewhere stream into the open page', async ({ page, request }) => {
  await page.goto('/settings');
  await expect(page.getByRole('status', { name: 'Daemon connection: Live' })).toBeVisible();
  await expect(page.getByLabel('Max fix loops per task')).toHaveValue('3');
  await request.patch(`${E2E.daemonUrl}/api/settings`, { data: { pipeline: { maxFixLoops: 7 } } });
  await expect(page.getByLabel('Max fix loops per task')).toHaveValue('7');
});

test('theme toggle switches to dark mode', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Change theme' }).click();
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
});

test('settings: per-task spend cap and the browser check', async ({ page, request }) => {
  await page.goto('/settings');
  const browser = page.getByRole('switch', { name: 'Check the app in a browser' });
  await expect(browser).toBeChecked(); // on by default
  // CI gate off and learning on by default; the CI time limit defaults to 30 minutes.
  await expect(
    page.getByRole('switch', { name: 'Wait for CI on GitHub before merging' }),
  ).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'Learn from fixes' })).toBeChecked();
  await expect(page.getByLabel('CI time limit')).toHaveValue('30');
  await page.getByLabel('Spend cap per task').fill('3');
  await browser.click();
  await page.getByRole('switch', { name: 'Wait for CI on GitHub before merging' }).click();
  await page.getByLabel('CI time limit').fill('45');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  const saved = await (await request.get(`${E2E.daemonUrl}/api/settings`)).json();
  expect(saved).toMatchObject({
    maxTaskCostUsd: 3,
    pipeline: { browserCheck: false, ciGate: true, ciTimeoutMin: 45 },
  });

  await page.reload();
  await expect(page.getByLabel('Spend cap per task')).toHaveValue('3');
  await expect(page.getByRole('switch', { name: 'Check the app in a browser' })).not.toBeChecked();

  // 0 turns the cap off again; restore the defaults for later tests.
  await page.getByLabel('Spend cap per task').fill('0');
  await page.getByRole('switch', { name: 'Check the app in a browser' }).click();
  await page.getByRole('switch', { name: 'Wait for CI on GitHub before merging' }).click();
  await page.getByLabel('CI time limit').fill('30');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  const restored = await (await request.get(`${E2E.daemonUrl}/api/settings`)).json();
  expect(restored).toMatchObject({
    maxTaskCostUsd: null,
    pipeline: { browserCheck: true, ciGate: false, ciTimeoutMin: 30 },
  });
});
