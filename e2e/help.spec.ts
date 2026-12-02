import { expect, test } from '@playwright/test';

test('help center explains features and can be searched', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('status', { name: 'Daemon connection: Live' })).toBeVisible();
  await page.keyboard.press('?');
  await expect(page).toHaveURL(/\/help$/);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Help', level: 1 })).toBeVisible();
  await expect(main.getByRole('heading', { name: 'Quick start' })).toBeVisible();
  await expect(main.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible();

  const search = main.getByRole('searchbox', { name: 'Search help' });
  await search.fill('firebase');
  await expect(main.getByRole('heading', { name: 'Deploy', level: 3 })).toBeVisible();
  await expect(main.getByRole('heading', { name: 'Quick start' })).toBeHidden();
  await search.fill('no-such-feature-anywhere');
  await expect(main.getByText('Nothing matches')).toBeVisible();
});

test('the welcome tour walks through the app from the Help menu', async ({ page }) => {
  await page.goto('/help');
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Welcome tour' }).click();
  await expect(page).toHaveURL(/\/$/);

  const tour = page.getByRole('dialog');
  await expect(tour.getByRole('heading', { name: 'Welcome to AI Harness' })).toBeVisible();
  await tour.getByRole('button', { name: 'Next' }).click();
  await expect(tour.getByRole('heading', { name: 'Main sections' })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(tour.getByRole('heading', { name: 'Connect an AI tool first' })).toBeVisible();
  await tour.getByRole('button', { name: 'Back' }).click();
  await expect(tour.getByRole('heading', { name: 'Main sections' })).toBeVisible();
  for (let i = 0; i < 5; i++) await tour.getByRole('button', { name: 'Next' }).click();
  await expect(tour.getByRole('heading', { name: 'Help is always here' })).toBeVisible();
  await tour.getByRole('button', { name: 'Done' }).click();
  await expect(tour).toBeHidden();

  // Escape closes it early.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('dialog').getByPlaceholder('Type a command or search…').fill('welcome tour');
  await page.keyboard.press('Enter');
  await expect(tour.getByRole('heading', { name: 'Welcome to AI Harness' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tour).toBeHidden();
});
