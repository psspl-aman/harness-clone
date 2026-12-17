import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupDb } from './backup';
import { migrateByHash } from './migrate';
import * as schema from './schema';

export type Db = BetterSQLite3Database<typeof schema>;

export interface DbHandle {
  db: Db;
  sqlite: Database.Database;
  /** Backup taken before this start's migrations; null when nothing had to change. */
  backup: string | null;
  close(): void;
}

/** The database couldn't be opened or updated. Says where the backup is, if one was made. */
export class DatabaseStartupError extends Error {
  constructor(
    cause: unknown,
    readonly dbPath: string,
    readonly backup: string | null,
  ) {
    super(
      `Could not open or update the database: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = 'DatabaseStartupError';
  }
}

/** Locate the SQL migrations folder in both dev (src/) and bundled (dist/) layouts. */
function migrationsFolder(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, '../../drizzle'), join(here, '../drizzle')]) {
    if (existsSync(join(candidate, 'meta/_journal.json'))) return candidate;
  }
  throw new Error(`Could not find drizzle migrations folder near ${here}`);
}

/**
 * Open (or create) the SQLite database and apply pending migrations. An existing database is
 * backed up first; if the backup can't be written, the migrations don't run.
 */
export function openDb(path: string, migrations = migrationsFolder()): DbHandle {
  let sqlite: Database.Database | undefined;
  let backup: string | null = null;
  try {
    sqlite = new Database(path);
    const conn = sqlite;
    conn.pragma('journal_mode = WAL');
    conn.pragma('synchronous = NORMAL');
    conn.pragma('foreign_keys = ON');
    conn.pragma('busy_timeout = 5000');
    const db = drizzle(conn, { schema });
    migrateByHash(conn, migrations, () => {
      backup = backupDb(conn, path);
    });
    return { db, sqlite: conn, backup, close: () => conn.close() };
  } catch (err) {
    sqlite?.close();
    throw new DatabaseStartupError(err, path, backup);
  }
}
