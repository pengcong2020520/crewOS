import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { CrewDb } from '../apps/server/src/store/db.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-schema-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return path.join(root, 'test.sqlite');
}
function schema(db: DatabaseSync) {
  return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all();
}

test('a new core database records its version and actually enables incremental vacuum before WAL', async t => {
  const file = await fixture(t);
  for (let i = 0; i < 2; i++) {
    const db = new CrewDb(file);
    try {
      assert.equal(db.raw.prepare('PRAGMA user_version').get()!.user_version, 1);
      assert.equal(db.raw.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
      assert.equal(db.raw.prepare('PRAGMA auto_vacuum').get()!.auto_vacuum, 2);
      assert.equal(db.raw.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1);
      assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
  }
});

test('a future version is refused before changing journal mode or retiring old billing records', async t => {
  const file = await fixture(t);
  const original = new DatabaseSync(file);
  original.exec("CREATE TABLE runtime_attempt_reconciliations(marker TEXT); INSERT INTO runtime_attempt_reconciliations VALUES('future'); PRAGMA user_version=987;");
  const initial = schema(original);
  const journal = original.prepare('PRAGMA journal_mode').get();
  original.close();
  assert.throws(() => new CrewDb(file).close(), /SQLITE_SCHEMA_UNSUPPORTED/);
  const db = new DatabaseSync(file);
  try {
    assert.deepEqual(schema(db), initial);
    assert.deepEqual(db.prepare('PRAGMA journal_mode').get(), journal);
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 987);
    assert.equal(db.prepare('SELECT marker FROM runtime_attempt_reconciliations').get()!.marker, 'future');
    db.exec('BEGIN EXCLUSIVE; ROLLBACK;');
  } finally { db.close(); }
});

test('legacy source keys that cannot be indexed roll back earlier DDL and can be repaired before retry', async t => {
  const file = await fixture(t);
  const original = new DatabaseSync(file);
  original.exec(`PRAGMA auto_vacuum=NONE;
    CREATE TABLE media_parse_cache(file_sha256 TEXT);
    INSERT INTO media_parse_cache VALUES('legacy');
    CREATE TABLE source_ledger(project_id TEXT,message_id TEXT,resource_key TEXT);
    INSERT INTO source_ledger VALUES('p','m','r'),('p','m','r');
    CREATE TABLE runtime_attempt_reconciliations(marker TEXT);
    INSERT INTO runtime_attempt_reconciliations VALUES('old');`);
  const initial = schema(original);
  original.close();
  assert.throws(() => new CrewDb(file).close(), /UNIQUE constraint failed/);
  const recovered = new DatabaseSync(file);
  try {
    assert.deepEqual(schema(recovered), initial);
    assert.equal(recovered.prepare('PRAGMA user_version').get()!.user_version, 0);
    assert.equal(recovered.prepare('SELECT marker FROM runtime_attempt_reconciliations').get()!.marker, 'old');
    assert.equal(recovered.prepare('SELECT file_sha256 FROM media_parse_cache').get()!.file_sha256, 'legacy');
    assert.equal(recovered.prepare('SELECT count(*) n FROM source_ledger').get()!.n, 2);
    recovered.exec('DELETE FROM source_ledger WHERE rowid=2');
  } finally { recovered.close(); }
  for (let i = 0; i < 2; i++) {
    const upgraded = new CrewDb(file);
    try {
      assert.equal(upgraded.raw.prepare('PRAGMA user_version').get()!.user_version, 1);
      assert.equal(upgraded.raw.prepare('PRAGMA auto_vacuum').get()!.auto_vacuum, 0);
      assert.equal(upgraded.raw.prepare('SELECT file_sha256 FROM media_parse_cache_legacy').get()!.file_sha256, 'legacy');
      assert.equal(upgraded.raw.prepare('SELECT count(*) n FROM source_ledger').get()!.n, 1);
      assert.equal(upgraded.raw.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    } finally { upgraded.close(); }
  }
});

test('WAL setup retries SQLITE_BUSY_RECOVERY and restores the connection timeout', async t => {
  const file = await fixture(t);
  const exec = DatabaseSync.prototype.exec;
  let attempts = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql === 'PRAGMA journal_mode = WAL' && ++attempts === 1) {
      throw Object.assign(new Error('database is locked'), { errcode: 261 });
    }
    exec.call(this, sql);
  });
  const db = new CrewDb(file);
  try {
    assert.equal(attempts, 2);
    assert.equal(db.raw.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
    assert.equal(db.raw.prepare('PRAGMA busy_timeout').get()!.timeout, 5000);
    assert.equal(db.raw.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  } finally { db.close(); }
});

test('WAL setup propagates unrelated extended busy errors without retrying', async t => {
  const file = await fixture(t);
  const exec = DatabaseSync.prototype.exec;
  const snapshot = Object.assign(new Error('database is locked'), { errcode: 517 });
  let attempts = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql === 'PRAGMA journal_mode = WAL' && ++attempts === 1) throw snapshot;
    exec.call(this, sql);
  });
  assert.throws(() => new CrewDb(file), error => error === snapshot);
  assert.equal(attempts, 1);
});

test('separate service processes can open the same unversioned cache concurrently', async t => {
  const file = await fixture(t);
  const original = new DatabaseSync(file);
  original.exec("CREATE TABLE media_parse_cache(file_sha256 TEXT); INSERT INTO media_parse_cache VALUES('legacy');");
  original.close();
  const module = new URL('../apps/server/src/store/db.js', import.meta.url);
  const script = `import { CrewDb } from ${JSON.stringify(module.href)};
    const db = new CrewDb(process.argv[1]);
    console.log(db.raw.prepare('PRAGMA user_version').get().user_version);
    db.close();`;
  const outcomes = await Promise.allSettled([1, 2, 3].map(() =>
    promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, file])));
  for (const result of outcomes) {
    if (result.status === 'rejected') throw result.reason;
    assert.equal(result.value.stdout.trim(), '1');
  }
  const reopened = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(reopened.prepare("SELECT COUNT(*) n FROM media_parse_cache_legacy WHERE file_sha256='legacy'").get()!.n, 1);
    assert.equal(reopened.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  } finally { reopened.close(); }
});
