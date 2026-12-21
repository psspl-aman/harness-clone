import type { SheetSourceDto, TaskDto } from '@ai-harness/shared';
import ExcelJS from 'exceljs';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  csvUrlFor,
  parseComplexity,
  parseCsv,
  parsePriority,
  readTable,
  toRows,
} from '../src/services/sheets/read';
import { createTestApp, tempDir, type TestApp } from './helpers';

const until = async (fn: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
};

describe('sheet parsing', () => {
  it('parses quoted CSV, escaped quotes and newlines inside cells', () => {
    expect(parseCsv('a,b,c\n"x, y","say ""hi""","line1\nline2"\r\n1,2,3')).toEqual([
      ['a', 'b', 'c'],
      ['x, y', 'say "hi"', 'line1\nline2'],
      ['1', '2', '3'],
    ]);
    // Semicolon-separated (European Excel exports) is sniffed from the header.
    expect(parseCsv('Title;Priority\nLogin;High')).toEqual([
      ['Title', 'Priority'],
      ['Login', 'High'],
    ]);
  });

  it.each([
    [',', 'Task; Summary; Description; Notes'],
    [';', 'Task title, Summary, Description, Notes'],
    ['\t', 'Task title, Summary, Description, Notes; Details'],
  ])('ignores quoted punctuation when detecting %j CSV', (delimiter, header) => {
    expect(
      parseCsv(
        `ID${delimiter}"${header}"${delimiter}Priority\r\nT-1${delimiter}Fix login${delimiter}High`,
      ),
    ).toEqual([
      ['ID', header, 'Priority'],
      ['T-1', 'Fix login', 'High'],
    ]);
  });

  it('detects the delimiter across escaped quotes and a multiline header', () => {
    expect(
      parseCsv('\uFEFF"Task ""title, summary, description""\ncontinued";Priority\nFix login;High'),
    ).toEqual([
      ['Task "title, summary, description"\ncontinued', 'Priority'],
      ['Fix login', 'High'],
    ]);
    expect(parseCsv('Title;Priority\nFix login;High', ',')).toEqual([
      ['Title;Priority'],
      ['Fix login;High'],
    ]);
    expect(parseCsv('Title\rFix login')).toEqual([['Title'], ['Fix login']]);
    expect(parseCsv('')).toEqual([]);
  });

  it('turns Google Sheets links into CSV export URLs', () => {
    expect(
      csvUrlFor('https://docs.google.com/spreadsheets/d/abc_123-X/edit?usp=sharing#gid=42'),
    ).toBe('https://docs.google.com/spreadsheets/d/abc_123-X/export?format=csv&gid=42');
    const pub = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vQ'; // gforge:allow — fake sheet id
    expect(csvUrlFor(`${pub}/pubhtml`)).toBe(`${pub}/pub?output=csv`);
    expect(csvUrlFor('https://example.com/tasks.csv?output=csv')).toBe(
      'https://example.com/tasks.csv?output=csv',
    );
    expect(() => csvUrlFor('http://docs.google.com/spreadsheets/d/x')).toThrow(/https/);
  });

  it('understands words, P-levels and numbers as priorities', () => {
    expect(parsePriority('Urgent')).toEqual({ priority: 'critical', rank: 0 });
    expect(parsePriority('high')).toEqual({ priority: 'high', rank: 1 });
    expect(parsePriority('P0')).toEqual({ priority: 'critical', rank: 0 });
    expect(parsePriority('p2')).toEqual({ priority: 'medium', rank: 2 });
    expect(parsePriority('1')).toEqual({ priority: 'critical', rank: 1 });
    expect(parsePriority('3')).toEqual({ priority: 'medium', rank: 3 });
    expect(parsePriority('7')).toEqual({ priority: 'low', rank: 7 });
    expect(parsePriority('2 - High')).toEqual({ priority: 'high', rank: 1 });
    expect(parsePriority('')).toEqual({ priority: 'medium', rank: 2 });
    expect(parseComplexity('Large')).toBe('l');
    expect(parseComplexity('3 pts')).toBe('m');
    expect(parseComplexity('XS')).toBe('xs');
  });

  it('maps columns, orders rows by priority and skips finished or duplicate rows', () => {
    const p = toRows({
      headers: ['Ref', 'Task name', 'Details', 'Prio', 'State'],
      rows: [
        ['A-1', 'Polish footer', 'Spacing', 'Low', ''],
        ['A-2', 'Fix checkout crash', 'Empty cart', 'P0', 'todo'],
        ['A-3', 'Add search', '', 'High', ''],
        ['A-4', 'Old thing', '', 'High', 'Done'],
        ['A-3', 'Add search again', '', 'Low', ''],
        ['', '', '', '', ''],
      ],
      rowNumbers: [2, 3, 4, 5, 6, 7],
      sheets: [],
    });
    expect(p.columns).toMatchObject({
      id: 'Ref',
      title: 'Task name',
      description: 'Details',
      priority: 'Prio',
      status: 'State',
    });
    expect(p.rows.map((r) => [r.id, r.priority, r.skip])).toEqual([
      ['A-2', 'critical', false],
      ['A-3', 'high', false],
      ['A-1', 'low', false],
      ['A-4', 'high', true],
    ]);
    expect(p.rows[0]).toMatchObject({ type: 'bug', row: 3 });
    expect(p).toMatchObject({ total: 4, importable: 3, skipped: 1 });
    expect(p.warnings.join('\n')).toMatch(/A-3” is used twice/);
  });

  it('reads Excel workbooks, choosing the worksheet', async () => {
    const dir = tempDir('af-xlsx-');
    const file = join(dir, 'plan.xlsx');
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Notes').addRow(['nothing here']);
    const ws = wb.addWorksheet('Backlog');
    ws.addRow(['Title', 'Priority', 'Size']);
    ws.addRow(['Dark mode', 'Medium', 'S']);
    ws.addRow([{ richText: [{ text: 'Export ' }, { text: 'PDF' }] }, 1, 'XL']);
    await wb.xlsx.writeFile(file);
    try {
      const t = await readTable({ kind: 'file', location: file, sheet: 'Backlog' });
      expect(t.sheets).toEqual(['Notes', 'Backlog']);
      const p = toRows(t);
      expect(p.rows.map((r) => [r.title, r.priority, r.complexity])).toEqual([
        ['Export PDF', 'critical', 'xl'],
        ['Dark mode', 'medium', 's'],
      ]);
      await expect(readTable({ kind: 'file', location: file, sheet: 'Nope' })).rejects.toThrow(
        /No worksheet named “Nope”/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe('sheet sources', () => {
  let t: TestApp;
  let root: string;
  let projectId: string;
  let csv: string;

  const write = (rows: string[][]) =>
    writeFileSync(csv, rows.map((r) => r.map((c) => JSON.stringify(c)).join(',')).join('\n'));
  const tasks = (): TaskDto[] => t.ctx.tasks.board(projectId).tasks;
  const byTitle = (title: string) => tasks().find((x) => x.title === title);
  const sync = async (id: string) =>
    (await t.app.inject({ method: 'POST', url: `/api/sheets/${id}/sync` })).json();

  beforeEach(async () => {
    root = tempDir('af-sheets-');
    csv = join(root, 'backlog.csv');
    t = await createTestApp({}, { orchestrator: { autoStart: false } });
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: {
        mode: 'scratch',
        name: 'Sheet App',
        location: { kind: 'local', parentDir: root, folderName: 'app' },
      },
    });
    projectId = res.json().id;
  });
  afterEach(async () => {
    await t.cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it.each([
    { active: 75, finished: 0 },
    { active: 75, finished: 10 },
    { active: 0, finished: 75 },
    { active: 0, finished: 0 },
  ])(
    'previews full import/skip counts for $active active and $finished finished rows',
    async ({ active, finished }) => {
      write([
        ['ID', 'Title', 'Priority', 'Status'],
        ...Array.from({ length: active + finished }, (_, i) => [
          `T-${i + 1}`,
          `Task ${i + 1}`,
          'High',
          i < active ? '' : 'Done',
        ]),
      ]);
      const preview = await t.app.inject({
        method: 'POST',
        url: '/api/sheets/preview',
        payload: { kind: 'file', location: csv },
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({
        total: active + finished,
        importable: active,
        skipped: finished,
      });
      expect(preview.json().rows).toHaveLength(Math.min(50, active + finished));

      const source = t.ctx.sheets.create(projectId, {
        name: 'Large backlog',
        kind: 'file',
        location: csv,
        pollingIntervalSec: null,
        autoStart: false,
        autoEnrich: false,
      });
      expect(await sync(source.id)).toMatchObject({
        total: active + finished,
        created: active,
        skipped: finished,
        errors: [],
      });
      expect(tasks()).toHaveLength(active);
    },
  );

  it('imports rows as approved tasks in priority order and keeps them in sync', async () => {
    write([
      ['ID', 'Title', 'Description', 'Priority', 'Status'],
      ['T-1', 'Polish footer', 'Spacing tweaks', 'Low', ''],
      ['T-2', 'Fix checkout crash', 'Throws on empty cart', 'P0', ''],
      ['T-3', 'Old feature', '', 'High', 'Done'],
      ['T-4', 'Add search', 'Search by name', 'High', ''],
    ]);
    const preview = await t.app.inject({
      method: 'POST',
      url: '/api/sheets/preview',
      payload: { kind: 'file', location: csv },
    });
    // Highest priority first; T-3 is marked done, so it's listed last and not imported.
    expect(preview.json().rows.map((r: { id: string }) => r.id)).toEqual([
      'T-2',
      'T-4',
      'T-1',
      'T-3',
    ]);

    const created = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/sheets`,
      payload: {
        name: 'Backlog',
        kind: 'file',
        location: csv,
        pollingIntervalSec: null,
        autoStart: true,
        autoEnrich: false,
      },
    });
    expect(created.statusCode).toBe(201);
    const src = created.json() as SheetSourceDto;
    expect(src.id).toMatch(/^sht_/);
    await until(() => tasks().length === 3);
    await until(() => !t.ctx.sheets.get(src.id).syncing);
    expect(t.ctx.sheets.get(src.id).lastResult).toMatchObject({
      total: 4,
      created: 3,
      skipped: 1,
      started: 3,
    });
    const list = [...tasks()].sort((a, b) => a.orderIndex - b.orderIndex);
    expect(list.map((x) => [x.title, x.priority, x.status])).toEqual([
      ['Fix checkout crash', 'critical', 'APPROVED'],
      ['Add search', 'high', 'APPROVED'],
      ['Polish footer', 'low', 'APPROVED'],
    ]);
    expect(byTitle('Fix checkout crash')).toMatchObject({
      type: 'bug',
      external: { provider: 'sheet', id: 'T-2' },
    });
    expect(byTitle('Fix checkout crash')!.description).toContain(
      'Imported from sheet “Backlog”, row 3',
    );

    // Unchanged on the next sync; an edit to an approved task is flagged, not applied.
    expect(await sync(src.id)).toMatchObject({ created: 0, unchanged: 3, skipped: 1 });
    write([
      ['ID', 'Title', 'Description', 'Priority', 'Status'],
      ['T-1', 'Polish footer', 'Spacing tweaks', 'Low', ''],
      ['T-2', 'Fix checkout crash', 'Throws on empty cart AND on coupons', 'P0', ''],
      ['T-4', 'Add search', 'Search by name', 'High', 'Cancelled'],
      ['T-5', 'Add sorting', '', '2', ''],
    ]);
    expect(await sync(src.id)).toMatchObject({ created: 1, conflicts: 2, started: 1 });
    expect(byTitle('Fix checkout crash')!.external?.conflict).toMatchObject({
      kind: 'changed',
      description: expect.stringContaining('AND on coupons'),
    });
    expect(byTitle('Add search')!.external?.conflict).toMatchObject({ kind: 'closed' });
    expect(byTitle('Add sorting')).toMatchObject({ priority: 'high', status: 'APPROVED' });
    // Flagged once, not on every sync.
    expect(await sync(src.id)).toMatchObject({ conflicts: 2 });
    const apply = await t.app.inject({
      method: 'POST',
      url: `/api/tasks/${byTitle('Fix checkout crash')!.id}/pms-conflict`,
      payload: { action: 'dismiss' },
    });
    expect(apply.statusCode).toBe(200);
    expect(await sync(src.id)).toMatchObject({ conflicts: 1, unchanged: 3 });
  });

  it('without auto-start, rows wait as drafts that follow sheet edits', async () => {
    write([
      ['Title', 'Priority'],
      ['Write docs', 'Medium'],
    ]);
    const src = (
      await t.app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/sheets`,
        payload: {
          name: 'Ideas',
          kind: 'file',
          location: csv,
          pollingIntervalSec: null,
          autoStart: false,
          autoEnrich: false,
        },
      })
    ).json() as SheetSourceDto;
    await until(() => tasks().length === 1);
    expect(byTitle('Write docs')).toMatchObject({ status: 'DRAFT', priority: 'medium' });
    expect(byTitle('Write docs')!.external!.id).toMatch(/^row-[0-9a-f]{8}$/);
    await until(() => !t.ctx.sheets.get(src.id).syncing);

    write([
      ['Title', 'Priority', 'Description'],
      ['Write docs', 'Urgent', 'Cover install and run'],
    ]);
    expect(await sync(src.id)).toMatchObject({ updated: 1, started: 0 });
    expect(byTitle('Write docs')).toMatchObject({ status: 'DRAFT', priority: 'critical' });
    expect(byTitle('Write docs')!.description).toContain('Cover install and run');

    write([
      ['Title', 'Priority', 'Status'],
      ['Write docs', 'Urgent', "Won't do"],
    ]);
    expect(await sync(src.id)).toMatchObject({ updated: 1 });
    expect(byTitle('Write docs')!.status).toBe('CANCELLED');

    // Duplicate links are refused; unreadable files report the error on the source.
    const dup = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/sheets`,
      payload: { name: 'Again', kind: 'file', location: csv },
    });
    expect(dup.statusCode).toBe(409);
    rmSync(csv);
    const bad = await t.app.inject({ method: 'POST', url: `/api/sheets/${src.id}/sync` });
    expect(bad.statusCode).toBe(400);
    expect(t.ctx.sheets.get(src.id).lastError).toMatch(/File not found/);

    const del = await t.app.inject({ method: 'DELETE', url: `/api/sheets/${src.id}` });
    expect(del.statusCode).toBe(204);
    expect(tasks()).toHaveLength(1);
  });

  it('downloads the stored sync report and distinguishes a later failed attempt', async () => {
    write([
      ['ID', 'Title', 'Priority', 'Status'],
      ['T-1', 'Fix login', 'High', ''],
      ['T-2', 'Finished task', 'Low', 'Done'],
      ['T-1', 'Duplicate task', 'High', ''],
    ]);
    const source = t.ctx.sheets.create(projectId, {
      name: 'Backlog, "Démo"',
      kind: 'file',
      location: csv,
      pollingIntervalSec: null,
      autoStart: false,
      autoEnrich: false,
    });
    const result = await sync(source.id);
    expect(result).toMatchObject({ total: 2, created: 1, skipped: 1, started: 0 });
    const before = t.ctx.sheets.get(source.id);
    const report = await t.app.inject({ method: 'GET', url: `/api/sheets/${source.id}/report` });
    expect(report.statusCode).toBe(200);
    expect(report.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(report.headers['content-disposition']).toBe(
      `attachment; filename="sheet-sync-report-${source.id}.csv"`,
    );
    expect(report.headers['cache-control']).toBe('no-store');
    expect(report.body.startsWith('\uFEFF')).toBe(true);
    const rows = parseCsv(report.body);
    expect(rows[0]).toEqual(['Section', 'Field', 'Value']);
    expect(rows).toContainEqual(['Source', 'Name', 'Backlog, "Démo"']);
    expect(rows).toContainEqual(['Last completed sync', 'Created', '1']);
    expect(rows).toContainEqual(['Last completed sync', 'Skipped', '1']);
    expect(rows).toContainEqual(['Last completed sync', 'Error', result.errors[0]]);
    expect(rows).toContainEqual([
      'Last completed sync',
      'Completed at (UTC)',
      new Date(before.lastSyncedAt!).toISOString(),
    ]);
    // Exporting is read-only and works even when the sheet has since disappeared.
    expect(t.ctx.sheets.get(source.id)).toEqual(before);
    expect(tasks()).toHaveLength(1);
    rmSync(csv);
    const failed = await t.app.inject({ method: 'POST', url: `/api/sheets/${source.id}/sync` });
    expect(failed.statusCode).toBe(400);
    const failedReport = await t.app.inject({
      method: 'GET',
      url: `/api/sheets/${source.id}/report`,
    });
    expect(failedReport.statusCode).toBe(200);
    const failedRows = parseCsv(failedReport.body);
    expect(failedRows).toContainEqual(['Last completed sync', 'Created', '1']);
    expect(failedRows).toContainEqual([
      'Latest attempt',
      'Error',
      t.ctx.sheets.get(source.id).lastError,
    ]);
    expect(t.ctx.sheets.get(source.id).lastResult).toEqual(result);
  });

  it('exports first-attempt failures but requires a sync for a new source', async () => {
    const source = t.ctx.sheets.create(projectId, {
      name: 'Missing file',
      kind: 'file',
      location: csv,
      pollingIntervalSec: null,
      autoStart: false,
      autoEnrich: false,
    });
    const url = `/api/sheets/${source.id}/report`;
    const noReport = await t.app.inject({ method: 'GET', url });
    expect(noReport.statusCode).toBe(400);
    expect(noReport.headers['content-type']).toContain('application/json');
    expect(noReport.headers['content-disposition']).toBeUndefined();
    expect(noReport.json().error.message).toMatch(/Run a sync/);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/sheets/missing/report' })).statusCode,
    ).toBe(404);
    expect(
      (await t.app.inject({ method: 'POST', url: `/api/sheets/${source.id}/sync` })).statusCode,
    ).toBe(400);
    const report = await t.app.inject({ method: 'GET', url });
    expect(report.statusCode).toBe(200);
    const rows = parseCsv(report.body);
    expect(rows).toContainEqual(['Last completed sync', 'Status', 'No completed sync']);
    expect(rows).toContainEqual(['Latest attempt', 'Error', t.ctx.sheets.get(source.id).lastError]);
    expect(rows.some((r) => r[1] === 'Created')).toBe(false);
    t.ctx.sheets.remove(source.id);
    expect((await t.app.inject({ method: 'GET', url })).statusCode).toBe(404);
  });

  it('validates the source', async () => {
    const bad = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/sheets`,
      payload: { name: 'X', kind: 'file', location: 'relative/tasks.pdf' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toMatch(/full path|Supported files/);
  });
});
