import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { CrewDb } from '../apps/server/src/store/db.js';
import { ensureGateRound } from '../apps/server/src/engine/gate-round.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

test('final audit cards expire when any reviewed publication input changes, even with an unchanged verdict', async t => {
  const pack = await loadCrewPack('crews/self-media-studio');
  const root = mkdtempSync(join(tmpdir(), 'review-round-'));
  const db = new CrewDb(join(root, 'test.sqlite'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const gate = 'gate_publish_confirm';
  const p = db.createProject({ title: '验收', demand: '合成', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: gate, budgetLimitUsd: 2, stepLimitUsd: .5 });
  db.setProjectState(p.id, gate, 'waiting_gate');
  const fingerprint = () => db.transaction(() => ensureGateRound(db, root, db.getProject(p.id)!, pack));
  const files = ['wechat_draft_md', 'wechat_publish_spec', 'video_edl', 'audit_report'].map(id => {
    const file = join(root, 'workspace', p.id, 'artifacts', pack.manifest.artifacts.find(a => a.id === id)!.path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'first');
    return file;
  });
  const initial = fingerprint();
  for (const file of files) {
    writeFileSync(file, 'second');
    assert.throws(fingerprint, /GATE_ROUND_CHANGED/);
    writeFileSync(file, 'first');
    assert.deepEqual(fingerprint(), initial);
  }
});
