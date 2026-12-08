import Database from 'better-sqlite3';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateByHash } from '../src/db/migrate';
import { tempDir } from './helpers';

const REAL = join(import.meta.dirname, '../drizzle');
interface Entry {
  idx: number;
  tag: string;
  when: number;
}
const journal = JSON.parse(readFileSync(join(REAL, 'meta/_journal.json'), 'utf8')) as {
  entries: Entry[];
};

const dirs: string[] = [];
const dbs: Database.Database[] = [];
afterEach(() => {
  // Close every handle `database()` opened before removing its directory — on Windows an open
  // sqlite file keeps its directory locked, and `rmSync` can't delete it out from under it.
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

/** A migrations folder holding only the chosen migrations, as an older or parallel branch had. */
function folderWith(keep: (e: Entry) => boolean): string {
  const dir = tempDir('af-migrations-');
  dirs.push(dir);
  mkdirSync(join(dir, 'meta'));
  const entries = journal.entries.filter(keep);
  for (const e of entries) copyFileSync(join(REAL, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
  writeFileSync(join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  return dir;
}

function database(): Database.Database {
  const dir = tempDir('af-db-');
  dirs.push(dir);
  const db = new Database(join(dir, 'test.db'));
  dbs.push(db);
  return db;
}

const tables = (db: Database.Database) =>
  (db.prepare("select name from sqlite_master where type='table'").all() as { name: string }[]).map(
    (r) => r.name,
  );
const columns = (db: Database.Database, table: string) =>
  (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

describe('migrations by hash', () => {
  it('runs a parallel branch’s older migrations that a timestamp check would skip', () => {
    // A database from dev: up to the deploy tables, without this branch's later migrations.
    const db = database();
    migrateByHash(
      db,
      folderWith((e) => e.tag <= '0012_deploys'),
    );
    expect(tables(db)).toContain('deployments');
    expect(tables(db)).not.toContain('project_secrets');

    const ran = migrateByHash(db, REAL);
    expect(ran).toHaveLength(journal.entries.filter((e) => e.tag > '0012_deploys').length);
    expect(tables(db)).toContain('project_secrets');
    expect(columns(db, 'projects')).toContain('legacy');
    expect(columns(db, 'project_settings')).toContain('auto_push');
    expect(columns(db, 'test_results')).toContain('check_results');
    expect(columns(db, 'test_results')).toContain('tester_passed');
    expect(columns(db, 'deployments')).toContain('pipeline_run');
  });

  it('runs a migration merged in later even though newer ones already ran', () => {
    // A database from this branch: its migrations applied, dev's deploy tables not (nor the
    // later migration that extends them).
    const db = database();
    const extendsDeploys = (e: Entry) => e.tag === '0016_deploy_pipeline_run';
    migrateByHash(
      db,
      folderWith((e) => e.tag !== '0012_deploys' && !extendsDeploys(e)),
    );
    expect(tables(db)).not.toContain('deployments');

    expect(migrateByHash(db, REAL)).toHaveLength(2);
    expect(tables(db)).toEqual(expect.arrayContaining(['deployments', 'deploy_configs']));
    // Nothing left to do afterwards.
    expect(migrateByHash(db, REAL)).toEqual([]);
  });
});
