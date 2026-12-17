import type Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';

type MigrationFile = ReturnType<typeof readMigrationFiles>[number];

/** Same table drizzle's own migrator uses, so existing databases carry straight over. */
const TABLE = '__drizzle_migrations';

/**
 * Apply every migration this database hasn't run yet, matched by content hash.
 *
 * Drizzle's stock migrator only runs migrations newer than the last one recorded. Branches
 * merged in parallel each add migrations, so a database could skip one from the other branch
 * whose timestamp is older (e.g. `dev`'s deploy tables on a database that already ran this
 * branch's later migrations). Matching by hash runs exactly what's missing, in journal order.
 * Migrations are additive and independent, so the order across branches doesn't matter.
 *
 * Never edit an applied migration file: a changed hash makes it look new and it would run again.
 * When that happens anyway (a merge regenerated a migration a branch had already run), the
 * columns, tables and indexes it adds that already exist are skipped instead of failing.
 *
 * `beforeRun` is called once, only when an existing database is about to change (for a backup).
 */
export function migrateByHash(
  sqlite: Database.Database,
  migrationsFolder: string,
  beforeRun?: () => void,
): string[] {
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS "${TABLE}" (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at numeric)`,
  );
  const applied = new Set(
    (sqlite.prepare(`SELECT hash FROM "${TABLE}"`).all() as { hash: string }[]).map((r) => r.hash),
  );
  const pending = readMigrationFiles({ migrationsFolder }).filter((m) => !applied.has(m.hash));
  if (!pending.length) return [];
  if (applied.size) beforeRun?.();
  const record = sqlite.prepare(`INSERT INTO "${TABLE}" (hash, created_at) VALUES (?, ?)`);
  // All or nothing, like drizzle's migrator: a failed statement leaves the database as it was.
  sqlite.transaction(() => {
    for (const m of pending) {
      runMigration(sqlite, m);
      record.run(m.hash, m.folderMillis);
    }
  })();
  return pending.map((m) => m.hash);
}

function runMigration(sqlite: Database.Database, m: MigrationFile): void {
  for (const statement of m.sql)
    if (statement.trim() && !alreadyThere(sqlite, statement)) sqlite.exec(statement);
}

const ADD_COLUMN = /^ALTER TABLE [`"]?(\w+)[`"]? ADD (?:COLUMN )?[`"]?(\w+)[`"]?/i;
/** A column definition in drizzle's generated CREATE TABLE: one per line, name first. */
const COLUMN_LINE = /^\s+[`"](\w+)[`"] /gm;
const CREATE = /^CREATE (?:UNIQUE )?(TABLE|INDEX) [`"]?(\w+)[`"]?/i;

/** True when the column, table or index this statement adds already exists. */
function alreadyThere(sqlite: Database.Database, statement: string): boolean {
  const sql = statement.trim();
  const column = ADD_COLUMN.exec(sql);
  if (column)
    return !!sqlite
      .prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ? COLLATE NOCASE')
      .get(column[1], column[2]);
  const object = CREATE.exec(sql);
  if (!object) return false;
  const exists = !!sqlite
    .prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ? COLLATE NOCASE')
    .get(object[1]!.toLowerCase(), object[2]);
  if (!exists || object[1]!.toUpperCase() === 'INDEX') return exists;
  // A table with the same name but missing columns isn't the same table: let CREATE fail.
  const has = new Set(
    (
      sqlite.prepare('SELECT name FROM pragma_table_info(?)').all(object[2]) as { name: string }[]
    ).map((c) => c.name),
  );
  return [...sql.matchAll(COLUMN_LINE)].every((m) => has.has(m[1]!));
}
