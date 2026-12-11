import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeployOverviewDto, DeploymentDto } from '../packages/shared/src/deploy';
import { E2E } from '../playwright.config';

test('search and combine deployment filters, clear them, and follow live status changes', async ({
  page,
  request,
}) => {
  test.skip(process.platform === 'win32', 'Deployment integration tests require a PTY');
  test.setTimeout(60_000);
  const work = join(process.env.AF_E2E_WORK!, 'deploy-history');
  mkdirSync(work, { recursive: true });
  const created = await request.post(`${E2E.daemonUrl}/api/projects`, {
    data: {
      mode: 'scratch',
      name: 'Deployment history',
      location: { kind: 'local', parentDir: work, folderName: `history-${Date.now()}` },
    },
  });
  expect(created.ok()).toBe(true);
  const project = (await created.json()) as { id: string; localPath: string };
  const url = `${E2E.daemonUrl}/api/projects/${project.id}/deploy`;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.com', ...args], {
      cwd: project.localPath,
      encoding: 'utf8',
    }).trim();
  const node = (js: string) => `${JSON.stringify(process.execPath)} -e "${js}"`;
  const overview = async () => (await (await request.get(url)).json()) as DeployOverviewDto;
  const settled = (deployment: DeploymentDto, status: DeploymentDto['status']) =>
    expect
      .poll(
        async () => (await overview()).deployments.find((d) => d.id === deployment.id)?.status,
        { timeout: 15_000 },
      )
      .toBe(status);
  const deploy = async (config: object, status: DeploymentDto['status']) => {
    expect((await request.put(`${url}/config`, { data: config })).ok()).toBe(true);
    const started = await request.post(url);
    expect(started.ok()).toBe(true);
    const deployment = (await started.json()) as DeploymentDto;
    await settled(deployment, status);
    return deployment;
  };

  await page.goto(`/projects/${project.id}`);
  await page.getByRole('tab', { name: 'Deploy', exact: true }).click();
  await expect(page.getByText('No deploys yet.', { exact: true })).toBeVisible();
  const filters = page.getByRole('search', { name: 'Deployment history filters' });
  await expect(filters).toHaveCount(0);

  const remote = mkdtempSync(join(work, 'remote-'));
  let running: DeploymentDto | undefined;
  try {
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git('remote', 'add', 'origin', remote);
    await deploy({ target: 'git', gitRemote: 'origin', gitBranch: 'live' }, 'success');
    git('switch', '-q', '-c', 'release/account');
    writeFileSync(join(project.localPath, 'account.txt'), 'account page');
    git('add', 'account.txt');
    git('commit', '-qm', 'Ship Account page');
    const account = await deploy(
      {
        target: 'custom',
        command: node("console.log('Deployment URL: https://history.example.test')"),
      },
      'success',
    );
    writeFileSync(join(project.localPath, 'checkout.txt'), 'checkout change');
    git('add', 'checkout.txt');
    git('commit', '-qm', 'Fix Checkout flow');
    await deploy(
      {
        target: 'custom',
        command: node("console.error('Fixture deployment failure'); process.exit(3)"),
      },
      'failed',
    );
    const slow = { target: 'custom', command: node('setTimeout(() => {}, 30000)') };
    const cancelled = await deploy(slow, 'running');
    expect((await request.post(`${url}/${cancelled.id}/cancel`)).ok()).toBe(true);
    await settled(cancelled, 'cancelled');

    await page.reload();
    await page.getByRole('tab', { name: 'Deploy', exact: true }).click();
    const rows = () => page.getByTestId('deployments').getByRole('listitem');
    const search = filters.getByRole('searchbox', { name: 'Search deployment history' });
    const select = async (name: string, option: string) => {
      await filters.getByRole('combobox', { name, exact: true }).click();
      await page.getByRole('option', { name: option, exact: true }).click();
    };
    await expect(rows()).toHaveCount(4);
    await expect(
      page.getByText('Showing 4 of 4 recent deployments', { exact: true }),
    ).toBeVisible();

    await search.fill('  ACCOUNT PAGE  ');
    await expect(rows()).toHaveCount(1);
    await expect(rows().first()).toContainText('Ship Account page');
    await search.fill(account.commit!.toUpperCase());
    await expect(rows()).toHaveCount(1);
    await expect(rows().first()).toContainText('Ship Account page');
    await search.fill('RELEASE/ACCOUNT');
    await expect(rows()).toHaveCount(3);

    await select('Deployment status', 'Failed');
    await expect(rows()).toHaveCount(1);
    await rows().getByRole('button', { name: 'Show output', exact: true }).click();
    const output = page.getByRole('dialog', { name: 'Deploy output' });
    await expect(output.locator('pre')).toContainText('Fixture deployment failure');
    await output.getByRole('button', { name: 'Close', exact: true }).click();
    await select('Deployment target', 'Git push');
    await expect(
      page.getByText('No deployments match your filters.', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('Showing 0 of 4 recent deployments', { exact: true }),
    ).toBeVisible();

    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await expect(search).toHaveValue('');
    await expect(
      filters.getByRole('combobox', { name: 'Deployment status', exact: true }),
    ).toContainText('All statuses');
    await expect(
      filters.getByRole('combobox', { name: 'Deployment target', exact: true }),
    ).toContainText('All targets');
    await expect(rows()).toHaveCount(4);
    await select('Deployment target', 'Git push');
    await expect(rows()).toHaveCount(1);
    await expect(rows().first()).toContainText('Git push');
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await select('Deployment status', 'Successful');
    await select('Deployment target', 'Custom command');
    await expect(rows()).toHaveCount(1);
    await expect(rows().first()).toContainText('Ship Account page');

    await page.setViewportSize({ width: 390, height: 844 });
    await filters.scrollIntoViewIfNeeded();
    await expect(filters).toBeVisible();
    expect(await filters.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await filters.screenshot({
      path: test.info().outputPath('deployment-filters-mobile.png'),
      animations: 'disabled',
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await select('Deployment status', 'Deploying');
    await expect(
      page.getByText('No deployments match your filters.', { exact: true }),
    ).toBeVisible();
    running = await deploy(slow, 'running');
    await expect(rows()).toHaveCount(1);
    await expect(rows().first()).toContainText('Deploying');
    await expect(
      page.getByText('Showing 1 of 5 recent deployments', { exact: true }),
    ).toBeVisible();
    await rows().getByRole('button', { name: 'Cancel deploy', exact: true }).click();
    await settled(running, 'cancelled');
    running = undefined;
    await expect(
      page.getByText('No deployments match your filters.', { exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await expect(rows()).toHaveCount(5);
    await filters.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('deployment-filters-desktop.png'),
      animations: 'disabled',
    });
  } finally {
    if (running) await request.post(`${url}/${running.id}/cancel`);
    rmSync(remote, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
