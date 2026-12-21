import type { SheetSourceDto } from '@ai-harness/shared';
import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/services/sheets/read';
import { sheetSyncReport } from '../src/services/sheets/report';

const source: SheetSourceDto = {
  id: 'sht_report',
  projectId: 'prj_report',
  projectName: 'Report project',
  name: 'Plan, "Démo"\nSprint 2',
  kind: 'google',
  location: 'https://example.com/tasks.csv',
  sheet: null,
  columns: {},
  pollingIntervalSec: null,
  autoStart: false,
  autoEnrich: false,
  syncing: false,
  lastSyncedAt: 1734771601000,
  lastError: null,
  lastResult: {
    at: 1734771600000,
    total: 20,
    created: 1,
    updated: 2,
    unchanged: 3,
    skipped: 4,
    conflicts: 5,
    started: 1,
    errors: ['Row 8: "Bad, value"\nTry again'],
  },
  createdAt: 1734771600000,
  updatedAt: 1734771601000,
};

describe('spreadsheet sync report', () => {
  it('exports all stored counters, UTC timestamps and escaped Unicode text', () => {
    const csv = sheetSyncReport(source);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv).toContain('"Plan, ""Démo""\nSprint 2"');
    expect(csv).toContain('"Row 8: ""Bad, value""\nTry again"');
    const rows = parseCsv(csv);
    expect(rows).toContainEqual(['Source', 'Name', source.name]);
    expect(rows).toContainEqual(['Source', 'Type', 'google']);
    expect(rows).toContainEqual(['Source', 'Worksheet', '']);
    expect(rows).toContainEqual(['Current state', 'Sync in progress', 'No']);
    expect(rows).toContainEqual([
      'Last completed sync',
      'Started at (UTC)',
      new Date(source.lastResult!.at).toISOString(),
    ]);
    expect(rows).toContainEqual([
      'Last completed sync',
      'Completed at (UTC)',
      new Date(source.lastSyncedAt!).toISOString(),
    ]);
    for (const [field, value] of [
      ['Total rows', '20'],
      ['Created', '1'],
      ['Updated', '2'],
      ['Unchanged', '3'],
      ['Skipped', '4'],
      ['Conflicts', '5'],
      ['Started tasks', '1'],
    ])
      expect(rows).toContainEqual(['Last completed sync', field, value]);
    expect(rows).toContainEqual(['Last completed sync', 'Error', source.lastResult!.errors[0]]);
    expect(rows.some((r) => r[0] === 'Latest attempt')).toBe(false);
  });

  it.each(['=1+1', '+SUM(A1)', '-1+2', '@SUM(A1)', '  =1+1', '\t=1+1'])(
    'exports %j as literal text',
    (name) => {
      const csv = sheetSyncReport({ ...source, name, lastError: name });
      expect(parseCsv(csv)).toContainEqual(['Source', 'Name', `'${name}`]);
      expect(parseCsv(csv)).toContainEqual(['Latest attempt', 'Error', `'${name}`]);
    },
  );

  it('exports a previous result while a sync is running and leaves missing completion time blank', () => {
    const rows = parseCsv(sheetSyncReport({ ...source, syncing: true, lastSyncedAt: null }));
    expect(rows).toContainEqual(['Current state', 'Sync in progress', 'Yes']);
    expect(rows).toContainEqual(['Last completed sync', 'Created', '1']);
    expect(rows).toContainEqual(['Last completed sync', 'Completed at (UTC)', '']);
  });

  it('includes zero counters for a completed empty sheet', () => {
    const rows = parseCsv(
      sheetSyncReport({
        ...source,
        lastResult: {
          at: source.lastResult!.at,
          total: 0,
          created: 0,
          updated: 0,
          unchanged: 0,
          skipped: 0,
          conflicts: 0,
          started: 0,
          errors: [],
        },
      }),
    );
    expect(rows).toContainEqual(['Last completed sync', 'Total rows', '0']);
    expect(rows).toContainEqual(['Last completed sync', 'Created', '0']);
    expect(rows).toContainEqual(['Last completed sync', 'Started tasks', '0']);
  });
});
