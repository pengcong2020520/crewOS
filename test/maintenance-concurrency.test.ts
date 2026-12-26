import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { CrewDb } from '../apps/server/src/store/db.js';
import { runDailyMaintenance } from '../apps/server/src/store/maintenance.js';
import { DailyMaintenanceScheduler, ServiceWorkGate } from '../apps/server/src/ops/service-work-gate.js';
import { GracefulLifecycle } from '../apps/server/src/ops/graceful-lifecycle.js';

const today = new Date('2026-12-26T01:00:00Z');

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-maintenance-'));
  const filename = path.join(root, 'data/crewos.sqlite');
  const first = new CrewDb(filename);
  const second = new CrewDb(filename);
  t.after(async () => {
    first.close();
    second.close();
    await rm(root, { recursive: true, force: true });
  });
  const project = first.createProject({ title: 'completed', chatId: 'chat', rootId: 'root', demand: 'fixture',
    ownerId: 'owner', packId: 'pack', packVersion: '1', packHash: 'hash', entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4 });
  first.raw.prepare("UPDATE projects SET status='done',updated_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(project.id);
  first.emitEvent(project.id, 'old_event', { synthetic: true });
  const count = () => second.raw.prepare('SELECT COUNT(*) AS n FROM project_events').get()!.n;
  const scheduler = (db: CrewDb, current = today) => new DailyMaintenanceScheduler(db, root, new ServiceWorkGate(),
    new GracefulLifecycle({ stopAccepting() {}, releaseLeases() {}, flushStorage() {} }), undefined, () => current);
  return { first, second, root, project, scheduler, count, archiveDir: path.join(root, 'data/archives') };
}

test('concurrent maintainers share one archive and report one batch of actual changes', async t => {
  const { first, second, root, archiveDir, count } = await fixture(t);
  const results = await Promise.allSettled([first, second].map(db => runDailyMaintenance(db, root, today)));
  const outcomes = results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  assert.deepEqual(outcomes.map(r => r.archivedEvents).sort(), [0, 2]);
  const files = await readdir(archiveDir);
  assert.equal(files.length, 1);
  const rows = gunzipSync(await readFile(path.join(archiveDir, files[0]!))).toString('utf8').trim().split('\n');
  assert.deepEqual(rows.map(line => JSON.parse(line).kind), ['project_created', 'old_event']);
  assert.equal(count(), 0);
});

test('the daily success marker survives scheduler replacement while manual batches remain available', async t => {
  const { first, second, project, root, scheduler, count } = await fixture(t);
  assert.equal(await scheduler(first).tick(), true);
  first.emitEvent(project.id, 'after_first', {});
  assert.equal(await scheduler(second).tick(), false);
  assert.equal(count(), 1);
  assert.equal((await runDailyMaintenance(second, root, today)).archivedEvents, 1);
  assert.equal(await scheduler(second, new Date('2026-12-27T00:00:00Z')).tick(), true);
});

test('a project reopened during staging keeps all its events and the temp file is removed', async t => {
  const { first, second, root, archiveDir, count } = await fixture(t);
  const pending = runDailyMaintenance(first, root, today);
  second.raw.exec("UPDATE projects SET status='queued'");
  await assert.rejects(pending, /MAINTENANCE_SNAPSHOT_CHANGED/);
  assert.equal(count(), 2);
  assert.deepEqual(await readdir(archiveDir), []);
});

test('a failed file write does not consume the day or prevent immediate takeover', async t => {
  const { first, second, archiveDir, scheduler, count } = await fixture(t);
  await writeFile(archiveDir, 'fixture');
  const worker = scheduler(second);
  const failed = scheduler(first).tick();
  assert.equal(await worker.tick(), false);
  await assert.rejects(failed, /EEXIST|ENOTDIR/);
  assert.equal(count(), 2);
  await rm(archiveDir);
  assert.equal(await worker.tick(), true);
  assert.equal(count(), 0);
});

test('a stale maintenance writer cannot commit or release a replacement lease', async t => {
  const { first, second, root, archiveDir, count, scheduler } = await fixture(t);
  const pending = runDailyMaintenance(first, root, today);
  second.raw.prepare("UPDATE maintenance_state SET holder='replacement',expires_ms=? WHERE id=1").run(Date.now() + 60_000);
  await assert.rejects(pending, /MAINTENANCE_LEASE_LOST/);
  assert.equal(second.raw.prepare('SELECT holder FROM maintenance_state').get()!.holder, 'replacement');
  assert.equal(count(), 2);
  assert.deepEqual(await readdir(archiveDir), []);
  const retry = scheduler(first);
  assert.equal(await retry.tick(), false);
  second.raw.exec('UPDATE maintenance_state SET expires_ms=0');
  assert.equal(await retry.tick(), true);
  assert.equal(count(), 0);
});

test('changing the same event texts without changing their keys cancels archival', async t => {
  const { first, second, root, archiveDir, count } = await fixture(t);
  const pending = runDailyMaintenance(first, root, today);
  second.raw.exec("UPDATE project_events SET payload_json='{}' WHERE kind='old_event'");
  await assert.rejects(pending, /MAINTENANCE_SNAPSHOT_CHANGED/);
  assert.equal(count(), 2);
  assert.deepEqual(await readdir(archiveDir), []);
  assert.equal((await runDailyMaintenance(second, root, today)).archivedEvents, 2);
});
