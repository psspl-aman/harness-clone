import type Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';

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
 */
export function migrateByHash(sqlite: Database.Database, migrationsFolder: string): string[] {
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS "${TABLE}" (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at numeric)`,
  );
  const applied = new Set(
    (sqlite.prepare(`SELECT hash FROM "${TABLE}"`).all() as { hash: string }[]).map((r) => r.hash),
  );
  const pending = readMigrationFiles({ migrationsFolder }).filter((m) => !applied.has(m.hash));
  if (!pending.length) return [];
  const record = sqlite.prepare(`INSERT INTO "${TABLE}" (hash, created_at) VALUES (?, ?)`);
  // All or nothing, like drizzle's migrator: a failed statement leaves the database as it was.
  sqlite.transaction(() => {
    for (const m of pending) {
      for (const statement of m.sql) if (statement.trim()) sqlite.exec(statement);
      record.run(m.hash, m.folderMillis);
    }
  })();
  return pending.map((m) => m.hash);
}
