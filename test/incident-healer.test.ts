import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { IncidentHealer, type IncidentNotice } from '../apps/server/src/ops/incident-healer.js';

test('incidents aggregate in ten minutes and create a new window afterwards', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-incident-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const notices: IncidentNotice[] = [];
  let minute = 0;
  const healer = new IncidentHealer(db, root, { upsert: async (notice) => { notices.push(notice); return notice.cardId ?? `card-${notices.length}`; } }, () => new Date(Date.UTC(2026, 10, 29, 0, minute)));
  const input = { severity: 'P1' as const, module: 'workflow', packId: 'pack', projectId: 'p1', nodeId: 'n1', errorCode: 'E1', errorDetail: 'Bearer secret123 sk-abcdefghijklmnop' };
  const first = await healer.report(input);
  minute = 5;
  const second = await healer.report(input);
  assert.equal(second.deduplicated, true);
  assert.equal(second.occurrenceCount, 2);
  assert.equal(first.cardId, second.cardId);
  assert.equal(notices[0]?.idempotencyKey, notices[1]?.idempotencyKey);
  const row = db.raw.prepare('SELECT bundle_path,occurrence_count FROM incident_alerts WHERE fingerprint=?').get(first.fingerprint) as { bundle_path: string; occurrence_count: number };
  assert.equal(row.occurrence_count, 2);
  const bundle = await readFile(row.bundle_path, 'utf8');
  assert.doesNotMatch(bundle, /secret123|sk-abcdefghijklmnop/);
  minute = 15;
  const third = await healer.report(input);
  assert.equal(third.deduplicated, false);
  assert.equal(third.occurrenceCount, 1);
  assert.notEqual(notices[2]?.idempotencyKey, notices[1]?.idempotencyKey);
  db.close();
});

test('only real occurrences slide the window, across migration, restarts, review edits and equal timestamps', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-slide-'));
  const file = path.join(root, 'data/crewos.sqlite');
  let db = new CrewDb(file);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const notices: IncidentNotice[] = [];
  let minute = 0;
  function connect() {
    return new IncidentHealer(db, root, { upsert: async notice => {
      notices.push(notice);
      return notice.cardId ?? notice.idempotencyKey;
    } }, () => new Date(Date.UTC(2026, 0, 1, 0, minute)));
  }
  const input = { severity: 'P1' as const, module: 'workflow', packId: 'pack', projectId: 'p',
    nodeId: 'n', errorCode: 'E1', errorDetail: 'synthetic' };
  const first = await connect().report(input);
  db.raw.exec('ALTER TABLE incident_alerts DROP COLUMN last_occurrence_at');
  db.close();
  db = new CrewDb(file);
  minute = 9;
  assert.equal((await connect().report(input)).cardId, first.cardId);
  db.close();
  db = new CrewDb(file);
  minute = 18;
  const batch = await Promise.all([connect().report(input), connect().report(input)]);
  assert.deepEqual(batch.map(n => n.occurrenceCount), [3, 4]);
  minute = 19;
  assert.equal((await connect().report(input)).occurrenceCount, 5);
  assert.equal(new Set(notices.map(n => n.idempotencyKey)).size, 1);
  assert.equal((await readdir(path.join(root, 'data/incidents'))).length, 1);
  db.raw.exec("UPDATE incident_alerts SET updated_at='2026-01-01T00:28:00.000Z', proposed_patch_json='{}', heal_status='patch_ready'");
  minute = 29;
  const next = await connect().report(input);
  assert.equal(next.occurrenceCount, 1);
  assert.notEqual(next.cardId, first.cardId);
  assert.equal((await readdir(path.join(root, 'data/incidents'))).length, 2);
  assert.equal(db.raw.prepare('SELECT proposed_patch_json FROM incident_alerts').get()?.proposed_patch_json, null);
});

test('on-disk diagnostics scrub private data in every field without losing error context', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-private-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const healer = new IncidentHealer(db, root, { upsert: async () => 'card' });
  const marker = 'sensitiveFixture';
  const text = [
    'E_SCHEMA field missing',
    '-----BEGIN ' + 'RSA PRIVATE KEY-----', marker, '-----END RSA PRIVATE KEY-----',
    'https://user:' + marker + '@example.org/api?signature=' + marker + '&foo=bar',
    'x-api-key: ' + marker, 'Bearer ' + marker, 'password="hello ' + marker + '"',
    JSON.stringify({ secret: marker, access_token: marker }), 'github_pat_' + marker,
    'ghs_' + marker, '/Users/' + marker + '/foo', '/home/' + marker + '/work',
    'oc_' + marker, 'at ' + 'C:\\Users\\' + marker + '\\app',
    '-----BEGIN ' + 'PRIVATE KEY-----\n' + marker,
  ].join('\n');
  await healer.report({ severity: 'P1', module: 'workflow', packId: 'pack', projectId: 'p',
    nodeId: 'n', errorCode: 'token=' + marker, errorDetail: text });
  const file = db.raw.prepare('SELECT bundle_path FROM incident_alerts').get()?.bundle_path;
  assert.equal(typeof file, 'string');
  const data = await readFile(String(file), 'utf8');
  assert.equal(data.includes(marker), false);
  assert.match(JSON.parse(data).errorDetail, /E_SCHEMA field missing/);
  assert.equal((await stat(String(file))).mode & 0o777, 0o600);
});
