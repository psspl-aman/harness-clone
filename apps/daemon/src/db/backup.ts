import type Database from 'better-sqlite3';
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

/** How many automatic backups are kept; older ones are deleted. */
export const KEEP_BACKUPS = 5;

/** Automatic backups live next to the database, in `backups/`. */
export const backupDir = (dbPath: string): string => join(dirname(dbPath), 'backups');

/**
 * Copy the open database to `backups/<name>-<time>.db` and drop all but the newest few.
 * `VACUUM INTO` writes one consistent file (including what's still in the WAL) without
 * blocking on the app. Returns the new file's path.
 */
export function backupDb(sqlite: Database.Database, dbPath: string, now = new Date()): string {
  const dir = backupDir(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = basename(dbPath, extname(dbPath));
  // No ":" in file names on Windows; this form also sorts by time.
  const file = join(dir, `${name}-${now.toISOString().replace(/[:.]/g, '-')}.db`);
  sqlite.prepare('VACUUM INTO ?').run(file);
  chmodSync(file, 0o600); // no-op on Windows
  pruneBackups(dir, name);
  return file;
}

function pruneBackups(dir: string, name: string): void {
  // Only files named like ours, so a copy you saved here yourself is never deleted.
  const stamp = /^-\d{4}-\d\d-\d\dT[\d-]+Z\.db$/;
  const old = readdirSync(dir)
    .filter((f) => f.startsWith(name) && stamp.test(f.slice(name.length)))
    .sort()
    .slice(0, -KEEP_BACKUPS);
  for (const f of old) rmSync(join(dir, f), { force: true, maxRetries: 3, retryDelay: 50 });
}
