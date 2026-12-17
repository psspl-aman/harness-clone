import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { E2E } from '../playwright.config';

const GUARDED = join(process.cwd(), 'apps/daemon/test/fixtures/fake-claude-guarded.mjs');

type Shown = { title: string; body?: string; tag?: string };
type Stubbed = Window & { shown: Shown[]; looking: boolean; clickLast(): void };

/** Replace the browser's Notification with a recorder, and control whether the tab is visible. */
async function stubNotifications(page: Page, answer: 'granted' | 'denied' = 'granted') {
  await page.addInitScript((reply) => {
    const w = window as unknown as Stubbed & { Notification: unknown };
    w.shown = [];
    w.looking = true;
    let last: { onclick?: () => void } | undefined;
    w.clickLast = () => last?.onclick?.();
    const KEY = 'stub-permission';
    w.Notification = class {
      static get permission() {
        return localStorage.getItem(KEY) ?? 'default';
      }
      static async requestPermission() {
        localStorage.setItem(KEY, reply);
        return reply;
      }
      onclick?: () => void;
      constructor(title: string, o: { body?: string; tag?: string }) {
        w.shown.push({ title, ...o });
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        last = this;
      }
      close() {}
    };
    Object.defineProperty(document, 'visibilityState', {
      get: () => (w.looking ? 'visible' : 'hidden'),
    });
  }, answer);
}
const shown = (page: Page) => page.evaluate(() => (window as unknown as Stubbed).shown);
const look = (page: Page, on: boolean) =>
  page.evaluate((v) => void ((window as unknown as Stubbed).looking = v), on);

test('desktop notifications: turn on, test, and get alerted in the background only', async ({
  page,
  request,
}) => {
  await request.patch(`${E2E.daemonUrl}/api/engines/claude-code`, {
    data: { binaryPath: GUARDED, enabled: true },
  });
  await request.post(`${E2E.daemonUrl}/api/engines/claude-code/refresh`);
  await stubNotifications(page);
  await page.goto('/settings');
  const toggle = page.getByRole('switch', { name: 'Desktop notifications' });
  await expect(toggle).not.toBeChecked(); // off until you ask for it
  await toggle.click();
  await expect(toggle).toBeChecked();
  await page.getByRole('button', { name: 'Send a test' }).click();
  expect(await shown(page)).toMatchObject([{ title: 'AI Harness notifications work' }]);

  // Saved for this browser.
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(page.getByRole('status', { name: 'Daemon connection: Live' })).toBeVisible();

  const card = page.getByTestId('safety-approval');
  const askApproval = async () => {
    const res = await request.post(`${E2E.daemonUrl}/api/engines/claude-code/test`, {
      data: { prompt: 'RUN: cat .env' },
    });
    expect(res.status()).toBe(202);
    await expect(card).toBeVisible({ timeout: 10_000 });
  };

  // Looking at the page: the card is enough.
  await askApproval();
  expect(await shown(page)).toEqual([]);
  await card.getByRole('button', { name: 'Deny' }).click();
  await expect(card).toHaveCount(0);

  // In another tab: one alert, and answering it doesn't raise another.
  await look(page, false);
  await askApproval();
  await expect.poll(() => shown(page)).toHaveLength(1);
  expect((await shown(page))[0]).toMatchObject({ title: 'An agent needs your OK' });
  expect((await shown(page))[0]!.body).toContain('cat .env');
  await card.getByRole('button', { name: 'Deny' }).click();
  await expect(card).toHaveCount(0);
  expect(await shown(page)).toHaveLength(1);

  // With that kind unticked: nothing.
  await page.getByLabel('An agent is waiting for your approval').click();
  await askApproval();
  await card.getByRole('button', { name: 'Deny' }).click();
  await expect(card).toHaveCount(0);
  expect(await shown(page)).toHaveLength(1);
});

test('desktop notifications: stays off and says why when the browser blocks them', async ({
  page,
}) => {
  await stubNotifications(page, 'denied');
  await page.goto('/settings');
  const toggle = page.getByRole('switch', { name: 'Desktop notifications' });
  await toggle.click();
  await expect(page.getByText('Notifications are blocked')).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByText(/Blocked in your browser/)).toBeVisible();
});
