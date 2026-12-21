import type { SheetSourceDto } from '@ai-harness/shared';
import { badRequest } from '../../http/errors';

function csvCell(value: string | number): string {
  let text = String(value);
  // Names and errors can come from the sheet. Keep formulas literal in spreadsheet apps.
  if (/^\s*[=+\-@]|^[\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** Export the stored result without re-reading the source or starting another sync. */
export function sheetSyncReport(source: SheetSourceDto): string {
  const result = source.lastResult;
  if (!result && !source.lastError) throw badRequest('Run a sync before downloading its report');

  const rows: (string | number)[][] = [
    ['Section', 'Field', 'Value'],
    ['Source', 'ID', source.id],
    ['Source', 'Name', source.name],
    ['Source', 'Project ID', source.projectId],
    ['Source', 'Project', source.projectName],
    ['Source', 'Type', source.kind],
    ['Source', 'Location', source.location],
    ['Source', 'Worksheet', source.sheet ?? ''],
    ['Current state', 'Sync in progress', source.syncing ? 'Yes' : 'No'],
  ];

  if (result) {
    rows.push(
      ['Last completed sync', 'Started at (UTC)', new Date(result.at).toISOString()],
      [
        'Last completed sync',
        'Completed at (UTC)',
        source.lastSyncedAt === null ? '' : new Date(source.lastSyncedAt).toISOString(),
      ],
      ['Last completed sync', 'Total rows', result.total],
      ['Last completed sync', 'Created', result.created],
      ['Last completed sync', 'Updated', result.updated],
      ['Last completed sync', 'Unchanged', result.unchanged],
      ['Last completed sync', 'Skipped', result.skipped],
      ['Last completed sync', 'Conflicts', result.conflicts],
      ['Last completed sync', 'Started tasks', result.started],
      ...result.errors.map((error) => ['Last completed sync', 'Error', error]),
    );
  } else {
    rows.push(['Last completed sync', 'Status', 'No completed sync']);
  }
  // A failed read keeps the previous completed result. Label the later error separately.
  if (source.lastError) rows.push(['Latest attempt', 'Error', source.lastError]);

  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
