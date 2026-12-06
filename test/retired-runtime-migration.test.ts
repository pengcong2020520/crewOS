import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';

test('startup removes the retired private session table without touching projects and can repeat', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-retired-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.sqlite');
  const first = new CrewDb(file);
  const project = first.createProject({ title: 'kept project', demand: 'fixture', chatId: 'chat',
    rootId: 'thread', ownerId: 'owner', packId: 'harness-crew', packVersion: '1.0.0',
    packHash: 'a'.repeat(64), entryNodeId: 'start', budgetLimitUsd: 1, stepLimitUsd: .5 });
  first.close();

  const table = 'runtime_' + 'sessions';
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE ${table} (project_id TEXT NOT NULL REFERENCES projects(id), marker TEXT)`);
  legacy.prepare(`INSERT INTO ${table}(project_id,marker) VALUES (?,?)`).run(project.id, 'old');
  legacy.close();

  for (let n = 0; n < 2; n++) {
    const db = new CrewDb(file);
    assert.equal(db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table), undefined);
    assert.equal(db.getProject(project.id)?.title, 'kept project');
    db.close();
  }
});
