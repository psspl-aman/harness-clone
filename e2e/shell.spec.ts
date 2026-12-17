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

test('settings: following up on pull requests is on by default and can be turned off', async ({
  page,
  request,
}) => {
  await page.goto('/settings');
  const follow = page.getByRole('switch', { name: 'Follow up on pull requests' });
  await expect(follow).toBeChecked();
  for (const on of [false, true]) {
    await follow.click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Unsaved changes')).toBeHidden();
    await page.reload();
    await expect(follow).toBeChecked({ checked: on });
    const saved = await (await request.get(`${E2E.daemonUrl}/api/settings`)).json();
    expect(saved.pipeline.followUpPullRequests).toBe(on);
  }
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

test('a daemon that can’t start shows why, and recovers on its own', async ({ page }) => {
  let broken = true;
  await page.route(`${E2E.daemonUrl}/api/system`, (route) =>
    broken
      ? route.fulfill({
          status: 503,
          headers: { 'access-control-allow-origin': '*' },
          json: {
            error: {
              code: 'STARTUP_FAILED',
              message: 'Could not open or update the database: duplicate column name: x',
              details: {
                message: 'Could not open or update the database: duplicate column name: x',
                homeDir: '/data',
                dbPath: '/data/ai-harness.db',
                backup: '/data/backups/ai-harness-1.db',
              },
            },
          },
        })
      : route.continue(),
  );
  await page.goto('/');
  const banner = page.getByRole('alert').filter({ hasText: 'couldn’t start' });
  await expect(banner).toContainText('duplicate column name: x');
  await expect(banner).toContainText('Database: /data/ai-harness.db');
  await expect(banner).toContainText('Backup: /data/backups/ai-harness-1.db');
  broken = false;
  await expect(banner).toBeHidden({ timeout: 10_000 });
});

test('settings: the browser check is on by default and can be turned off', async ({
  page,
  request,
}) => {
  const check = page.getByRole('switch', { name: 'Check the app in a browser' });
  const save = async () => {
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Settings saved').first()).toBeVisible();
    return (await request.get(`${E2E.daemonUrl}/api/settings`)).json();
  };
  await page.goto('/settings');
  await expect(check).toBeChecked();
  await check.click();
  expect(await save()).toMatchObject({ pipeline: { browserCheck: false } });
  await page.reload();
  await expect(check).not.toBeChecked();
  await check.click(); // back on for later tests
  await expect.poll(async () => (await save()).pipeline.browserCheck).toBe(true);
});
