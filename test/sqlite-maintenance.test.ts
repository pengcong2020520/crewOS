import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { CrewDb } from '../apps/server/src/store/db.js';
import { runDailyMaintenance } from '../apps/server/src/store/maintenance.js';
import { IntakeParser } from '../apps/server/src/gateway/intake/intake-parser.js';
import { IntakeError } from '../apps/server/src/gateway/intake/types.js';

test('maintenance archives old completed events but retains active work', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-maint-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const base = { demand: 'test', ownerId: 'owner', packId: 'pack', packVersion: '1', packHash: 'hash', entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4 };
  const done = db.createProject({ ...base, title: 'done', chatId: 'chat', rootId: 'old' });
  const active = db.createProject({ ...base, title: 'active', chatId: 'chat', rootId: 'new' });
  db.raw.prepare("UPDATE projects SET status='done',updated_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(done.id);
  db.emitEvent(done.id, 'old_event', { okay: true });
  db.emitEvent(active.id, 'active_event', {});
  db.raw.prepare(`INSERT INTO media_parse_cache
    (cache_key,file_sha256,parser_id,parser_version,contract_version,mime_type,parsed_json,parsed_markdown,last_hit_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run('key', 'sha', 'test', '1', '1', 'text/plain', '{}', 'body',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  const result = await runDailyMaintenance(db, root, new Date('2026-11-29T00:00:00.000Z'));
  assert.equal(result.archivedEvents, 2); // project_created and old_event
  assert.equal(result.evictedMedia, 1);
  assert.ok(result.archivePath);
  const archive = gunzipSync(await readFile(result.archivePath!)).toString('utf8');
  assert.match(archive, /old_event/);
  assert.doesNotMatch(archive, /active_event/);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=?").get(active.id)!.n, 2);
  db.close();
});

test('maintenance retains old ready sources, evicts orphaned cache, and surfaces missing source data', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-maint-source-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({
    title: 'source retention', demand: 'Use the attached brief', chatId: 'chat', rootId: 'source-root', ownerId: 'owner',
    packId: 'pack', packVersion: '1', packHash: 'hash', entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4,
  });
  const intake = new IntakeParser(db, { snapshotRoot: path.join(root, 'data/intake'), parse: async () => ({
    kind: 'pdf', mimeType: 'application/pdf', markdown: 'Persistent brief',
    blocks: [{ kind: 'page', locator: { page: 1 }, text: 'Persistent brief' }], warnings: [],
  }) });
  const source = await intake.ingest({ projectId: project.id, messageId: 'om-old', resourceKey: 'file-old',
    fileName: 'brief.pdf', bytes: Buffer.from('%PDF-old-sample') });
  assert.equal(source.status, 'ready');
  const old = '2026-01-01T00:00:00.000Z';
  db.raw.prepare('UPDATE media_parse_cache SET last_hit_at=?').run(old);
  db.raw.prepare(`INSERT INTO media_parse_cache
    (cache_key,file_sha256,parser_id,parser_version,contract_version,mime_type,parsed_json,parsed_markdown,last_hit_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run('orphan', 'orphan-sha', 'pdf', '1', '1', 'application/pdf', '{}', 'unreferenced', old, old);

  const result = await runDailyMaintenance(db, root, new Date('2026-11-29T00:00:00.000Z'));
  assert.equal(result.evictedMedia, 1);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM media_parse_cache WHERE cache_key='orphan'").get()!.n, 0);
  assert.match(db.projectSourceContext(project.id), new RegExp(`\\[ref:${source.sourceId}\\].*Persistent brief`, 's'));
  assert.equal(intake.getParsed(project.id, source.sourceId)?.markdown, 'Persistent brief');

  db.raw.prepare('DELETE FROM media_parse_cache WHERE cache_key=?').run(source.cacheKey!);
  assert.throws(() => db.projectSourceContext(project.id), /SOURCE_PARSE_CACHE_UNAVAILABLE/);
  assert.throws(() => intake.getParsed(project.id, source.sourceId),
    (error: unknown) => error instanceof IntakeError && error.code === 'SOURCE_PARSE_CACHE_UNAVAILABLE');
  db.close();
});
