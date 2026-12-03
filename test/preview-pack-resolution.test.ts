import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { loadProjectPack } from '../apps/server/src/preview/auto-launch.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

test('preview resolves the registered formal snapshot and rejects mutation or an escaped storage path', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-preview-pin-'));
  const dir = path.join(root, 'data/pack-snapshots/formal/session/crews/mvp-fullstack-crew');
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  try {
    await cp(path.resolve('crews/mvp-fullstack-crew'), dir, { recursive: true });
    const pack = await loadCrewPack(dir);
    const project = { pack_id: pack.manifest.id, pack_version: pack.manifest.version, pack_hash: await hashPack(dir) };
    db.raw.prepare('INSERT INTO crew_packs(pack_id,version,pack_hash,storage_dir,manifest_json) VALUES(?,?,?,?,?)')
      .run(project.pack_id, project.pack_version, project.pack_hash, dir, JSON.stringify(pack.manifest));
    assert.equal((await loadProjectPack(root, project, db)).dir, dir);
    await writeFile(path.join(dir, 'crew.yaml'), await readFile(path.join(dir, 'crew.yaml'), 'utf8') + '\n# changed\n');
    await assert.rejects(loadProjectPack(root, project, db), /PREVIEW_PINNED_PACK_UNAVAILABLE/);
    db.raw.prepare('UPDATE crew_packs SET storage_dir=?').run('/tmp/foreign-pack');
    await assert.rejects(loadProjectPack(root, project, db), /PREVIEW_PACK_STORAGE_PATH_INVALID/);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('preview sharing only grants a dedicated UID read access to snapshots and traversal of their ancestors', async () => {
  const { previewSnapshotAclPlan } = await import('../apps/server/src/engine/share-preview-snapshot.js');
  const root = '/srv/crewos';
  const snapshot = root + '/data/pack-snapshots/formal/session/crews/team';
  const plan = previewSnapshotAclPlan(root, snapshot, '1000');
  assert.deepEqual(plan.at(-1), [snapshot, 'u:1000:rX']);
  assert.deepEqual(plan[0], [root + '/data/pack-snapshots', 'u:1000:--x']);
  assert.ok(plan.slice(1, -1).every(([target, rule]) => target.startsWith(root + '/data/pack-snapshots/') && rule === 'u:1000:--x'));
  for (const uid of ['0', '501', '-1', '1000,rwx', '60001']) assert.throws(() => previewSnapshotAclPlan(root, snapshot, uid));
  for (const target of [root + '/.env.local', root + '/crews/team', root + '/data/pack-snapshots/../../env', root + '/data/pack-snapshots'])
    assert.throws(() => previewSnapshotAclPlan(root, target, '1000'), /SCOPE_INVALID/);
});
