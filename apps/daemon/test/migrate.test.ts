import Database from 'better-sqlite3';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDb, backupDir, KEEP_BACKUPS } from '../src/db/backup';
import { DatabaseStartupError, openDb } from '../src/db/client';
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
afterEach(() => {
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
  return new Database(join(dir, 'test.db'));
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
    expect(tables(db)).toContain('schedules');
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

  it('starts on a database that ran a migration before a merge regenerated it', () => {
    // What broke `dev`: a branch added tester_passed and check_results in two migrations of its
    // own, and the merge replaced them with one new file adding both.
    const db = database();
    migrateByHash(
      db,
      folderWith((e) => e.tag !== '0017_true_unicorn'),
    );
    db.exec('ALTER TABLE `test_results` ADD `check_results` text');
    db.exec('ALTER TABLE `test_results` ADD `tester_passed` integer');
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run('old', 1);

    expect(migrateByHash(db, REAL)).toHaveLength(1);
    expect(columns(db, 'test_results').filter((c) => c === 'tester_passed')).toHaveLength(1);
    expect(migrateByHash(db, REAL)).toEqual([]);
  });

  it('adds only what is missing when a migration was half there', () => {
    const db = database();
    migrateByHash(
      db,
      folderWith((e) => e.tag !== '0017_true_unicorn'),
    );
    db.exec('ALTER TABLE `test_results` ADD `tester_passed` integer');
    migrateByHash(db, REAL);
    expect(columns(db, 'test_results')).toEqual(
      expect.arrayContaining(['tester_passed', 'check_results']),
    );
  });

  it('re-runs every migration on a complete database without changing it', () => {
    const db = database();
    migrateByHash(db, REAL);
    const schema = () => db.prepare('select type, name, sql from sqlite_master').all();
    const before = schema();
    db.exec('DELETE FROM __drizzle_migrations');
    expect(migrateByHash(db, REAL)).toHaveLength(journal.entries.length);
    expect(schema()).toEqual(before);
  });

  it('still fails, changing nothing, when a table of the same name is a different one', () => {
    const db = database();
    migrateByHash(
      db,
      folderWith((e) => e.tag < '0012_deploys'),
    );
    db.exec('CREATE TABLE deployments (id text)');
    expect(() => migrateByHash(db, REAL)).toThrow(/deployments.*already exists/);
    expect(tables(db)).not.toContain('deploy_configs');
  });
});

describe('opening the database', () => {
  const REST = (e: Entry) => e.tag !== '0017_true_unicorn';

  it('backs up an existing database before updating it, and only then', () => {
    const dir = tempDir('af-open-');
    dirs.push(dir);
    const path = join(dir, 'app.db');
    const fresh = openDb(path, folderWith(REST));
    expect(fresh.backup).toBeNull(); // new database: nothing to lose
    fresh.sqlite.exec("INSERT INTO settings (key, value, updated_at) VALUES ('k', '1', 1)");
    fresh.close();

    const updated = openDb(path);
    expect(updated.backup).not.toBeNull();
    expect(columns(updated.sqlite, 'test_results')).toContain('tester_passed');
    updated.close();
    const copy = new Database(updated.backup!, { readonly: true });
    expect(copy.prepare("select value from settings where key = 'k'").get()).toBeTruthy();
    expect(columns(copy, 'test_results')).not.toContain('tester_passed');
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    copy.close();

    const again = openDb(path);
    expect(again.backup).toBeNull(); // up to date
    again.close();
    expect(readdirSync(backupDir(path))).toHaveLength(1);
  });

  it('keeps the newest backups and leaves other files alone', () => {
    const dir = tempDir('af-prune-');
    dirs.push(dir);
    const path = join(dir, 'app.db');
    const db = new Database(path);
    mkdirSync(backupDir(path));
    writeFileSync(join(backupDir(path), 'app-mine.db'), 'keep');
    const made = Array.from({ length: KEEP_BACKUPS + 2 }, (_, i) =>
      backupDb(db, path, new Date(Date.UTC(2026, 0, i + 1))),
    );
    db.close();
    expect(readdirSync(backupDir(path)).sort()).toEqual(
      [...made.slice(-KEEP_BACKUPS).map((f) => basename(f)), 'app-mine.db'].sort(),
    );
  });

  it('reports a failed update with the backup, leaving the database as it was', () => {
    const dir = tempDir('af-fail-');
    dirs.push(dir);
    const path = join(dir, 'app.db');
    openDb(path, folderWith(REST)).close();
    const broken = folderWith(() => true);
    writeFileSync(join(broken, '0017_true_unicorn.sql'), 'ALTER TABLE nope ADD x integer;');
    let error: unknown;
    try {
      openDb(path, broken);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(DatabaseStartupError);
    expect((error as DatabaseStartupError).message).toContain('no such table: nope');
    expect(existsSync((error as DatabaseStartupError).backup!)).toBe(true);
    openDb(path).close(); // the real migrations still run
  });
});
