import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeployOverviewDto, DeploymentDto } from '../packages/shared/src/deploy';
import { E2E } from '../playwright.config';

test('roll back from deployment history and preserve local edits', async ({ page, request }) => {
  // node-pty cannot attach a Windows console under the test runner.
  test.skip(process.platform === 'win32', 'Deployment integration tests require a PTY');
  const work = join(process.env.AF_E2E_WORK!, 'deploy');
  mkdirSync(work, { recursive: true });
  const created = await request.post(`${E2E.daemonUrl}/api/projects`, {
    data: {
      mode: 'scratch',
      name: 'Rollback demo',
      location: { kind: 'local', parentDir: work, folderName: `rollback-${Date.now()}` },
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
  const overview = async () => (await (await request.get(url)).json()) as DeployOverviewDto;
  const waitForSuccess = async (id: string) => {
    await expect
      .poll(async () => (await overview()).deployments.find((d) => d.id === id)?.status)
      .toBe('success');
  };

  writeFileSync(join(project.localPath, 'release.txt'), 'release-one');
  git('add', '.');
  git('commit', '-qm', 'First release');
  const saved = await request.put(`${url}/config`, {
    data: {
      target: 'custom',
      command: `${JSON.stringify(process.execPath)} -e "console.log(require('node:fs').readFileSync('release.txt', 'utf8'))"`,
    },
  });
  expect(saved.ok()).toBe(true);
  const source = (await (await request.post(url)).json()) as DeploymentDto;
  await waitForSuccess(source.id);
  writeFileSync(join(project.localPath, 'release.txt'), 'release-two');
  git('add', '.');
  git('commit', '-qm', 'Second release');
  const newer = (await (await request.post(url)).json()) as DeploymentDto;
  await waitForSuccess(newer.id);
  writeFileSync(join(project.localPath, 'release.txt'), 'local-working-edit');
  const head = git('rev-parse', 'HEAD');

  await page.goto(`/projects/${project.id}`);
  await page.getByRole('tab', { name: 'Deploy', exact: true }).click();
  const history = page.getByTestId('deployments');
  const sourceRow = history.getByRole('listitem').filter({ hasText: 'First release' });
  const openRollback = () =>
    sourceRow.getByRole('button', { name: `Roll back to ${source.commit!.slice(0, 7)}` }).click();
  await openRollback();
  const dialog = page.getByRole('dialog', { name: 'Roll back deployment?' });
  await expect(dialog).toContainText(source.commit!.slice(0, 7));
  await page.screenshot({
    path: test.info().outputPath('rollback-confirmation.png'),
    animations: 'disabled',
  });
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect((await overview()).deployments).toHaveLength(2);

  await openRollback();
  const response = page.waitForResponse(
    (res) => res.url() === `${url}/${source.id}/rollback` && res.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: 'Roll back', exact: true }).click();
  const started = await response;
  expect(started.ok()).toBe(true);
  const restored = (await started.json()) as DeploymentDto;
  await expect(dialog).toBeHidden();
  await waitForSuccess(restored.id);
  await expect(history.getByText('Rollback', { exact: true })).toBeVisible();
  const rollbackRow = history
    .getByRole('listitem')
    .filter({ has: page.getByText('Rollback', { exact: true }) });
  await expect(rollbackRow.getByLabel('Live', { exact: true })).toBeVisible();
  await rollbackRow.getByRole('button', { name: 'Show output', exact: true }).click();
  const output = page.getByRole('dialog', { name: 'Deploy output' });
  await expect(output.locator('pre')).toContainText('release-one');
  await expect(output.locator('pre')).not.toContainText('release-two');
  expect(readFileSync(join(project.localPath, 'release.txt'), 'utf8')).toBe('local-working-edit');
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect((await overview()).deployments).toHaveLength(3);
});
