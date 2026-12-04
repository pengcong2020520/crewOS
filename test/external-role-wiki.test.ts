import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { createExternalRoleWiki } from '../apps/server/src/agents/external-role-wiki.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

test('external Wiki binds project, role and source bytes with bounded citations; unsafe scope and changed source fail', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-external-wiki-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packDir = path.join(root, 'pack');
  await cp(path.resolve('crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const page = path.join(packDir, 'roles/coordinator/wiki/WIKI.md');
  await writeFile(page, '# 范围核对\nWIKEY-CANARY 只做原型。\nPRIVATE_REFERENCE_BODY\n');
  const pack = await loadCrewPack(packDir);
  const packHash = await hashPack(packDir);
  const db = new CrewDb(':memory:');
  t.after(() => db.close());
  const project = db.createProject({ title:'Wiki scope fixture', chatId:'chat', rootId:'root',
    ownerId:'owner', demand:'PRIVATE_DEMAND', packId:pack.manifest.id,
    packVersion:pack.manifest.version, packHash, entryNodeId:pack.workflow.entry,
    budgetLimitUsd:1, stepLimitUsd:.3 });
  const provider = createExternalRoleWiki(db);
  const input = { pack, packHash, roleId:'coordinator', projectId:project.id,
    query:'WIKEY-CANARY\n' + '预算'.repeat(300), maxBytes:12_000, signal:new AbortController().signal };
  const result = await provider(input);
  const canary = result.snippets.find(hit => hit.text.includes('WIKEY-CANARY'))!;
  assert.ok(canary);
  assert.ok(result.snippets.length <= 5);
  assert.match(canary.refId, /^wiki:[a-f0-9]{64}$/);
  assert.equal(canary.path, 'wiki/WIKI.md');
  const event = db.raw.prepare("SELECT payload_json FROM project_events WHERE kind='external_wiki_retrieval'").get() as {payload_json:string};
  assert.doesNotMatch(event.payload_json, /PRIVATE_DEMAND|PRIVATE_REFERENCE_BODY/);
  assert.equal(JSON.parse(event.payload_json).hits[0].refId, result.snippets[0]!.refId);
  assert.deepEqual((await provider({...input,maxBytes:1})).snippets, []);
  assert.deepEqual((await provider({...input,query:'\n\u0000'})).snippets, []);
  await assert.rejects(provider({...input,projectId:'other'}), /WIKI_PROJECT_SCOPE_MISMATCH/);
  await assert.rejects(provider({...input,packHash:'a'.repeat(64)}), /WIKI_PROJECT_SCOPE_MISMATCH/);
  await assert.rejects(provider({...input,roleId:'../coordinator'}), /ROLE_NOT_FOUND/);
  await writeFile(page, '# 篡改后的源\nWIKEY-CANARY');
  await assert.rejects(provider(input), /WIKI_PACK_PIN_MISMATCH/);
});
