import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, tempDir, type TestApp } from './helpers';

let t: TestApp;
let root: string;
let projectId: string;
let repo: string;

beforeEach(async () => {
  root = tempDir('af-attachment-test-');
  t = await createTestApp({}, { orchestrator: { autoStart: false } });
  const response = await t.app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: {
      mode: 'scratch',
      name: 'Attachment test',
      location: { kind: 'local', parentDir: root, folderName: 'project' },
    },
  });
  projectId = response.json().id;
  repo = response.json().localPath;
});

afterEach(async () => {
  await t.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const upload = (
  filename: string,
  data: Buffer,
  mime = 'application/octet-stream',
  staged = false,
) => {
  const boundary = '----attachment-test';
  return t.app.inject({
    method: 'POST',
    url: staged ? '/api/attachments/staged' : `/api/projects/${projectId}/attachments`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
      ),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
};

describe('attachment storage', () => {
  it.each(['meta.json', 'META.JSON', 'Meta.Json'])(
    'preserves an uploaded %s and its staged copy',
    async (name) => {
      const data = Buffer.from('{"requirement":"Keep these original bytes"}');
      const uploaded = await upload(name, data, 'application/json');
      expect(uploaded.statusCode).toBe(201);
      const [attachment] = uploaded.json();
      expect(attachment.name).toBe(name);
      expect(readFileSync(attachment.path)).toEqual(data);
      expect(t.ctx.attachments.load(repo, attachment.id)).toMatchObject({
        name,
        size: data.length,
      });

      const staged = await upload(name, data, 'application/json', true);
      expect(staged.statusCode).toBe(201);
      const claimed = await t.ctx.attachments.claim(repo, [staged.json()[0].id]);
      expect(claimed[0]!.name).toBe(name);
      expect(readFileSync(claimed[0]!.path)).toEqual(data);
    },
  );
});

describe('Code file paths', () => {
  it('returns readable tracked and untracked Unicode paths', async () => {
    const names = ['résumé.ts', 'specs/日本語.md', 'file name.txt'];
    for (const name of names) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), `Content of ${name}`);
    }
    execFileSync('git', ['config', 'core.quotepath', 'true'], { cwd: repo });
    execFileSync('git', ['add', names[0]!], { cwd: repo });
    const tree = (await t.app.inject({ url: `/api/projects/${projectId}/files` })).json();
    expect(tree.files.map((name: string) => name.normalize('NFC'))).toEqual(
      expect.arrayContaining(names),
    );
    for (const name of names) {
      const response = await t.app.inject({
        url: `/api/projects/${projectId}/file?${new URLSearchParams({ path: name })}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().content).toBe(`Content of ${name}`);
    }
  });
});

describe('attachment preview and download API', () => {
  it('previews extracted Word text when the project uses an aliased directory', async () => {
    const alias = join(root, 'project-alias');
    symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const zip = new JSZip();
    zip.file(
      'word/document.xml',
      '<w:document><w:p><w:r><w:t>Aliased project document</w:t></w:r></w:p></w:document>',
    );
    const file = await t.ctx.attachments.saveToProject(alias, {
      filename: 'brief.docx',
      mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: await zip.generateAsync({ type: 'nodebuffer' }),
    });
    expect(await t.ctx.attachments.preview(alias, file.id)).toEqual({
      kind: 'text',
      text: 'Aliased project document',
      truncated: false,
    });
    rmSync(file.textPath!);
    expect((await t.ctx.attachments.preview(alias, file.id)).text).toBe('Aliased project document');
  });
  it.each([false, true])(
    'previews JSON and downloads original bytes (staged=%s)',
    async (staged) => {
      const bytes = Buffer.from('{"html":"<script>example</script>","title":"Original upload"}');
      const response = await upload('meta.json', bytes, 'application/json', staged);
      const [file] = response.json();
      const url = staged
        ? `/api/attachments/staged/${file.id}`
        : `/api/projects/${projectId}/attachments/${file.id}`;
      const preview = await t.app.inject({ url: `${url}/preview` });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toEqual({ kind: 'text', text: bytes.toString(), truncated: false });
      const download = await t.app.inject({ url: `${url}?download=1` });
      expect(download.statusCode).toBe(200);
      expect(download.rawPayload).toEqual(bytes);
      expect(download.headers['content-disposition']).toContain(
        "attachment; filename*=UTF-8''meta.json",
      );
      expect(download.headers['content-type']).toContain('application/octet-stream');
      expect(download.headers['cache-control']).toBe('no-store');
      expect(download.headers['x-content-type-options']).toBe('nosniff');
    },
  );

  it.each([false, true])(
    'previews Word text and downloads its original document (staged=%s)',
    async (staged) => {
      const zip = new JSZip();
      zip.file(
        'word/document.xml',
        '<w:document><w:body><w:p><w:r><w:t>Requirement document</w:t></w:r></w:p></w:body></w:document>',
      );
      const bytes = await zip.generateAsync({ type: 'nodebuffer' });
      const response = await upload(
        'requirements.docx',
        bytes,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        staged,
      );
      const [file] = response.json();
      const url = staged
        ? `/api/attachments/staged/${file.id}`
        : `/api/projects/${projectId}/attachments/${file.id}`;
      expect((await t.app.inject({ url: `${url}/preview` })).json()).toEqual({
        kind: 'text',
        text: 'Requirement document',
        truncated: false,
      });
      expect((await t.app.inject({ url: `${url}?download=1` })).rawPayload).toEqual(bytes);
    },
  );

  it.each([
    { name: 'design.png', kind: 'image', mime: 'image/png' },
    { name: 'brief.pdf', kind: 'pdf', mime: 'application/pdf' },
    { name: 'archive.zip', kind: 'unsupported', mime: 'application/octet-stream' },
  ])('serves $name with its preview type and download', async ({ name, kind, mime }) => {
    const bytes = Buffer.from([1, 2, 0, 3, 4]);
    const [file] = (await upload(name, bytes)).json();
    const url = `/api/projects/${projectId}/attachments/${file.id}`;
    expect((await t.app.inject({ url: `${url}/preview` })).json()).toEqual({
      kind,
      text: null,
      truncated: false,
    });
    const content = await t.app.inject({ url });
    expect(content.headers['content-type']).toContain(mime);
    expect(content.rawPayload).toEqual(bytes);
    expect(content.headers['content-disposition']).toContain(
      kind === 'unsupported' ? 'attachment;' : 'inline;',
    );
    expect(
      (await t.app.inject({ url: `${url}?download=1` })).headers['content-disposition'],
    ).toContain('attachment;');
  });

  it('limits text previews while retaining the complete download', async () => {
    const bytes = Buffer.alloc(1024 * 1024 + 64, 'x');
    const [file] = (await upload('large.txt', bytes, 'text/plain')).json();
    const url = `/api/projects/${projectId}/attachments/${file.id}`;
    const preview = (await t.app.inject({ url: `${url}/preview` })).json();
    expect(preview.kind).toBe('text');
    expect(preview.truncated).toBe(true);
    expect(preview.text.length).toBe(1024 * 1024);
    expect((await t.app.inject({ url: `${url}?download=1` })).rawPayload).toEqual(bytes);
  });

  it('handles empty files and binary content uploaded as text', async () => {
    const [empty] = (await upload('empty.txt', Buffer.alloc(0), 'text/plain')).json();
    expect(
      (
        await t.app.inject({ url: `/api/projects/${projectId}/attachments/${empty.id}/preview` })
      ).json(),
    ).toEqual({ kind: 'text', text: '', truncated: false });
    const [binary] = (await upload('binary.txt', Buffer.from([0, 1, 2]), 'text/plain')).json();
    expect(
      (
        await t.app.inject({ url: `/api/projects/${projectId}/attachments/${binary.id}/preview` })
      ).json().kind,
    ).toBe('unsupported');
  });

  it('reads project and staged attachments saved in the existing layout', async () => {
    const projectDir = join(repo, '.ai-harness', 'attachments', 'att_legacy');
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, 'old.txt');
    writeFileSync(path, 'Existing project attachment');
    writeFileSync(
      join(projectDir, 'meta.json'),
      JSON.stringify({ id: 'att_legacy', name: 'old.txt', mime: 'text/plain', size: 27, path }),
    );
    expect(
      (
        await t.app.inject({ url: `/api/projects/${projectId}/attachments/att_legacy/preview` })
      ).json().text,
    ).toBe('Existing project attachment');
    const stagedDir = join(t.home, 'attachments', 'staging', 'stg_legacy');
    mkdirSync(stagedDir, { recursive: true });
    writeFileSync(join(stagedDir, 'old.txt'), 'Existing staged attachment');
    writeFileSync(
      join(stagedDir, 'meta.json'),
      JSON.stringify({
        id: 'stg_legacy',
        name: 'old.txt',
        mime: 'text/plain',
        size: 26,
        file: 'old.txt',
        stagedAt: Date.now(),
      }),
    );
    expect(
      (await t.app.inject({ url: '/api/attachments/staged/stg_legacy/preview' })).json().text,
    ).toBe('Existing staged attachment');
    const claimed = await t.ctx.attachments.claim(repo, ['stg_legacy']);
    expect(readFileSync(claimed[0]!.path, 'utf8')).toBe('Existing staged attachment');
    expect((await t.app.inject({ url: '/api/attachments/staged/stg_legacy' })).statusCode).toBe(
      400,
    );
  });

  it('rejects unknown projects, invalid IDs, and metadata pointing outside its upload directory', async () => {
    const [file] = (await upload('spec.txt', Buffer.from('Spec'), 'text/plain')).json();
    expect(
      (await t.app.inject({ url: `/api/projects/no-such-project/attachments/${file.id}` }))
        .statusCode,
    ).toBe(404);
    expect(
      (await t.app.inject({ url: `/api/projects/${projectId}/attachments/not-an-attachment` }))
        .statusCode,
    ).toBe(400);
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'Outside the attachment store');
    writeFileSync(
      join(dirname(file.path), 'meta.json'),
      JSON.stringify({ ...file, path: outside }),
    );
    expect(
      (await t.app.inject({ url: `/api/projects/${projectId}/attachments/${file.id}` })).statusCode,
    ).toBe(400);
  });
});
