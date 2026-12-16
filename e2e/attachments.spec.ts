import { expect, test } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E } from '../playwright.config';

const WORK = join(process.env.AF_E2E_WORK!, 'attachments');
let previousEngines: { id: string; enabled: boolean }[] = [];

test.afterEach(async ({ request }) => {
  for (const engine of previousEngines) {
    await request.patch(`${E2E.daemonUrl}/api/engines/${engine.id}`, {
      data: { enabled: engine.enabled },
    });
  }
  previousEngines = [];
});

/** A one-page PDF fixture for the browser's native document viewer. */
function pdfDocument(): Buffer {
  const content = 'BT /F1 12 Tf 24 100 Td (PDF attachment preview) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let document = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(document));
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(document);
  document += 'xref\n0 6\n0000000000 65535 f \n';
  document += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  document += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(document);
}

test('wizard attachments can be previewed and downloaded before project creation', async ({
  page,
}, testInfo) => {
  mkdirSync(WORK, { recursive: true });
  await page.goto('/projects/new?mode=scratch');
  await page.getByLabel('Project name').fill(`Attachment preview ${Date.now()}`);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByLabel('Parent folder').fill(WORK);
  await expect(page.getByText('Folder will be created')).toBeVisible();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  const bytes = Buffer.from(
    '# Requirement brief\nPreview a staged upload before creating a project.',
  );
  await page
    .getByLabel('Attach requirement documents')
    .setInputFiles({ name: 'brief.md', mimeType: 'text/markdown', buffer: bytes });
  await page.getByRole('button', { name: 'Preview brief.md', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('attachment-text')).toHaveText(bytes.toString());
  const downloading = page.waitForEvent('download');
  await dialog.getByRole('link', { name: 'Download brief.md' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('brief.md');
  expect(readFileSync((await download.path())!)).toEqual(bytes);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog).toBeVisible();
  const bounds = await dialog.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await page.screenshot({
    path: testInfo.outputPath('staged-preview-mobile.png'),
    animations: 'disabled',
  });
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Remove brief.md' }).click();
  await expect(page.getByRole('button', { name: 'Preview brief.md', exact: true })).toHaveCount(0);
});

test('chat previews preserve uploads, remain available in history, and Code opens Unicode files', async ({
  page,
  request,
}, testInfo) => {
  mkdirSync(WORK, { recursive: true });
  // This test exercises attachments without starting an AI CLI.
  const engines = await (await request.get(`${E2E.daemonUrl}/api/engines`)).json();
  previousEngines = engines;
  for (const engine of engines) {
    const disabled = await request.patch(`${E2E.daemonUrl}/api/engines/${engine.id}`, {
      data: { enabled: false },
    });
    expect(disabled.ok()).toBe(true);
  }
  const created = await request.post(`${E2E.daemonUrl}/api/projects`, {
    data: {
      mode: 'scratch',
      name: 'Attachment workspace',
      location: { kind: 'local', parentDir: WORK, folderName: `project-${Date.now()}` },
    },
  });
  expect(created.ok()).toBe(true);
  const project = await created.json();
  const unicodeName = 'résumé.ts';
  writeFileSync(join(project.localPath, unicodeName), 'export const fileOpened = true;\n');
  await page.goto(`/projects/${project.id}`);
  const original = Buffer.from(
    '{"title":"Keep this original JSON","details":"Attachment previews and downloads"}',
  );
  await page
    .locator('input[type=file][aria-label="Attach files"]')
    .setInputFiles({ name: 'meta.json', mimeType: 'application/json', buffer: original });
  await page.getByRole('button', { name: 'Preview meta.json', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('attachment-text')).toHaveText(original.toString());
  const downloading = page.waitForEvent('download');
  await dialog.getByRole('link', { name: 'Download meta.json' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('meta.json');
  expect(readFileSync((await download.path())!)).toEqual(original);
  await page.screenshot({
    path: testInfo.outputPath('attachment-preview-desktop.png'),
    animations: 'disabled',
  });
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  // Save a sent requirement through the API. With engines disabled, planning cannot start.
  const uploaded = await request.post(`${E2E.daemonUrl}/api/projects/${project.id}/attachments`, {
    multipart: {
      file: {
        name: 'history.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Saved requirement attachment'),
      },
    },
  });
  const [attachment] = await uploaded.json();
  await request.post(`${E2E.daemonUrl}/api/projects/${project.id}/chat`, {
    data: {
      content: 'Review this attached specification.',
      intent: 'discuss',
      attachmentIds: [attachment.id],
    },
  });
  await page.reload();
  await page.getByRole('button', { name: 'Preview history.txt', exact: true }).click();
  await expect(dialog.getByTestId('attachment-text')).toHaveText('Saved requirement attachment');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  await page.locator('input[type=file][aria-label="Attach files"]').setInputFiles([
    {
      name: 'pixel.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=',
        'base64',
      ),
    },
    { name: 'archive.zip', mimeType: 'application/zip', buffer: Buffer.from([0, 1, 2, 3]) },
    { name: 'brief.pdf', mimeType: 'application/pdf', buffer: pdfDocument() },
  ]);
  await page.getByRole('button', { name: 'Preview pixel.png', exact: true }).click();
  const image = dialog.getByRole('img', { name: 'pixel.png' });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(1);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Preview archive.zip', exact: true }).click();
  await expect(dialog.getByText('Download this file to view it.')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Download archive.zip' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  const pdfResponse = page.waitForResponse(
    (response) =>
      response.url().startsWith(`${E2E.daemonUrl}/api/projects/${project.id}/attachments/`) &&
      response.headers()['content-type'] === 'application/pdf',
  );
  await page.getByRole('button', { name: 'Preview brief.pdf', exact: true }).click();
  await expect(dialog.locator('iframe[title="Preview of brief.pdf"]')).toBeVisible();
  const loadedPdf = await pdfResponse;
  expect(loadedPdf.ok()).toBe(true);
  await loadedPdf.finished();
  const viewerUrl = /^chrome-extension:\/\/[^/]+\/index\.html$/;
  await expect.poll(() => page.frame({ url: viewerUrl }) !== null).toBe(true);
  const viewer = page.frame({ url: viewerUrl })!;
  await expect(viewer.locator('pdf-viewer')).toBeVisible();
  await expect(viewer.locator('viewer-page-selector')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('pdf-preview.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('tab', { name: 'Code', exact: true }).click();
  await page.getByRole('treeitem', { name: unicodeName, exact: true }).click();
  await expect(page.locator('.monaco-editor')).toContainText('fileOpened');
});
