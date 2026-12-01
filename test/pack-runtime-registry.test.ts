import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';

const briefId = 'mvp-brief-spec-crew';
const fullId = 'mvp-fullstack-crew';

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-packs-'));
  for (const id of [briefId, fullId]) {
    await cp(path.resolve('crews', id), path.join(root, 'crews', id), { recursive: true });
  }
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  let created = 0;
  const registry = new PackRuntimeRegistry(db, root, (pack) => ({ id: pack.manifest.id, instance: ++created }));
  registry.seedChannel('chat-brief', 'feishu', 'Brief team', briefId, 3, 0.5);
  registry.seedChannel('chat-full', 'feishu', 'Full team', fullId, 6, 1);
  return { root, db, registry, getCreated: () => created };
}

test('different chats select declared packs and changing default leaves pinned project on the original snapshot', async () => {
  const { root, db, registry, getCreated } = await setup();
  try {
    const brief = await registry.forChat('chat-brief');
    const full = await registry.forChat('chat-full');
    assert.equal(brief.pack.manifest.id, briefId);
    assert.equal(full.pack.manifest.id, fullId);
    assert.equal(brief.channel.default_budget_usd, 3);
    assert.equal(full.channel.step_budget_usd, 1);
    assert.equal(getCreated(), 2);
    const project = db.createProject({
      title: 'Pinned brief', demand: 'Write a brief', chatId: 'chat-brief', rootId: 'root', ownerId: 'owner',
      packId: briefId, packVersion: brief.pack.manifest.version, packHash: brief.packHash,
      entryNodeId: brief.pack.workflow.entry, budgetLimitUsd: 3, stepLimitUsd: 0.5,
    });
    db.raw.prepare('UPDATE channels SET default_pack_id=? WHERE chat_id=?').run(fullId, 'chat-brief');
    assert.equal((await registry.forChat('chat-brief')).runner, full.runner);

    // A new pack release can replace the canonical tree without changing a
    // running project's exact id/version/hash reference.
    const source = path.join(root, 'crews', briefId, 'crew.yaml');
    await writeFile(source, `${await readFile(source, 'utf8')}\n# newer local release\n`);
    const pinned = await registry.forProject(project.id);
    assert.equal(pinned.packHash, brief.packHash);
    assert.equal(pinned.runner, brief.runner);
    assert.equal(pinned.pack.dir, brief.pack.dir);
    const row = db.raw.prepare('SELECT status,eval_passed,storage_dir FROM crew_packs WHERE pack_id=? AND pack_hash=?')
      .get(briefId, brief.packHash) as { status: string; eval_passed: number; storage_dir: string };
    assert.equal(row.status, 'canary');
    assert.equal(row.eval_passed, 0);
    assert.equal(row.storage_dir, brief.pack.dir);
    const oldIdentity = await readFile(path.join(brief.pack.dir, 'roles', 'coordinator', 'IDENTITY.md'), 'utf8');
    await writeFile(path.join(root, 'crews', briefId, 'roles', 'coordinator', 'IDENTITY.md'), 'New identity');
    let capturedTemplate = '';
    const runner = new WorkflowRunner(db, root, pinned.pack, { execute: async ({ workspace }) => {
      capturedTemplate = workspace.templateDir;
      throw new Error('CAPTURED_TEMPLATE');
    } });
    await assert.rejects(runner.resume(project.id), /CAPTURED_TEMPLATE/);
    assert.equal(capturedTemplate, await realpath(path.join(brief.pack.dir, 'roles', 'coordinator')));
    assert.equal(await readFile(path.join(capturedTemplate, 'IDENTITY.md'), 'utf8'), oldIdentity);
  } finally { db.close(); }
});

test('rejects a tampered pinned snapshot and a reference-only pack', async () => {
  const { root, db, registry } = await setup();
  try {
    const brief = await registry.forChat('chat-brief');
    const project = db.createProject({
      title: 'Pinned brief', demand: 'Write a brief', chatId: 'chat-brief', rootId: 'root', ownerId: 'owner',
      packId: briefId, packVersion: brief.pack.manifest.version, packHash: brief.packHash,
      entryNodeId: brief.pack.workflow.entry, budgetLimitUsd: 3, stepLimitUsd: 0.5,
    });
    const workflowFile = path.join(brief.pack.dir, 'workflow.yaml');
    await writeFile(workflowFile, `${await readFile(workflowFile, 'utf8')}\n# tampered\n`);
    await assert.rejects(registry.forProject(project.id), /PACK_PIN_MISMATCH/);
    await cp(path.resolve('crews/fullstack-product-crew'), path.join(root, 'crews/fullstack-product-crew'), { recursive: true });
    registry.seedChannel('chat-reference', 'feishu', 'Reference', 'fullstack-product-crew', 3, 0.5);
    await assert.rejects(registry.forChat('chat-reference'), /PACK_NOT_EXECUTABLE/);
  } finally { db.close(); }
});

test('resident registry rejects offline harness and scopes opt-in runtimes to one test chat', async () => {
  const { root, db, registry } = await setup();
  try {
    const manifestFile = path.join(root, 'crews', briefId, 'crew.yaml');
    const original = await readFile(manifestFile, 'utf8');
    await writeFile(manifestFile, original.replace('runtime: messages-tool-use', 'runtime: harness'));
    await assert.rejects(registry.forChat('chat-brief'), /harness 仅供 CLI eval/);

    await writeFile(manifestFile, original.replace('runtime: messages-tool-use', 'runtime: pi'));
    await assert.rejects(registry.forChat('chat-brief'), /外部验收尚未完成/);
    const testRegistry = new PackRuntimeRegistry(db, root, (pack) => ({ id: pack.manifest.id }), undefined,
      { chatId: 'chat-brief', availableRuntimes: new Set(['messages-tool-use', 'pi']) });
    const runtime = await testRegistry.forChat('chat-brief');
    assert.equal(runtime.pack.manifest.roles[0]?.runtime, 'pi');
    await assert.rejects(testRegistry.forChat('chat-full'), /RUNTIME_TEST_CHAT_SCOPE_INVALID/);
    await assert.rejects(Promise.resolve().then(() => testRegistry.seedChannel('chat-other', 'feishu', 'Other', briefId, 3, 0.5)),
      /RUNTIME_TEST_CHAT_SCOPE_INVALID/);
    const project = db.createProject({
      title: 'Foreign chat', demand: 'Synthetic', chatId: 'chat-full', rootId: 'root', ownerId: 'owner',
      packId: briefId, packVersion: runtime.pack.manifest.version, packHash: runtime.packHash,
      entryNodeId: runtime.pack.workflow.entry, budgetLimitUsd: 3, stepLimitUsd: 0.5,
    });
    await assert.rejects(testRegistry.forProject(project.id), /RUNTIME_TEST_CHAT_SCOPE_INVALID/);
    const disabled = new PackRuntimeRegistry(db, root, (pack) => ({ id: pack.manifest.id }), undefined,
      { chatId: 'chat-brief', availableRuntimes: new Set(['messages-tool-use']) });
    await assert.rejects(disabled.forChat('chat-brief'), /pi 未在候选服务中启用/);
  } finally { db.close(); }
});
