import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CrewDb } from '../apps/server/src/store/db.js';
import { studioSnapshot } from '../apps/server/src/web/studio-snapshot.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { evaluationScope, packEvalPrompt, type EvalReport } from '../packages/cli/src/eval.js';
import { collectPackFiles, packContentHash, sha256 } from '../packages/cli/src/pack.js';
import { runPackHarness } from '../packages/cli/src/pack-harness.js';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-studio-report-'));
  const db = new CrewDb(path.join(root, 'data', 'state.sqlite'));
  const previousStateDir = process.env.CREWOS_EVAL_STATE_DIR;
  const stateDir = path.join(root, 'signing-fixture');
  await mkdir(stateDir, { mode: 0o700 });
  const key = randomBytes(32); await writeFile(path.join(stateDir, 'eval-signing-key'), key, { mode: 0o600 });
  process.env.CREWOS_EVAL_STATE_DIR = stateDir;
  const dir = path.join(root, 'data', 'pack-snapshots', 'formal', 'synthetic', 'crews', 'mvp-fullstack-crew');
  await cp(path.resolve('crews/mvp-fullstack-crew'), dir, { recursive: true });
  const pack = await loadCrewPack(dir), harness = await runPackHarness(pack);
  const cases = [...harness.nodes.map(node => ({ description: `node fixture ${node.nodeId}`, category: 'normal', nodeId: node.nodeId, roleId: node.roleId })),
    ...['format', 'refusal', 'unauthorized'].map(category => ({ description: `boundary fixture ${category}`, category,
      nodeId: harness.nodes[0]!.nodeId, roleId: harness.nodes[0]!.roleId }))];
  assert.equal(cases.length, 8);
  await mkdir(path.join(dir, 'evals'), { recursive: true });
  await writeFile(path.join(dir, 'evals/promptfooconfig.yaml'), JSON.stringify({ prompts: [packEvalPrompt],
    providers: [{ id: 'openai:chat:MODEL_NAME', config: { max_completion_tokens: 2048 } }],
    tests: cases.map(item => ({ description: item.description, metadata: { crewosCase: item.category, nodeId: item.nodeId },
      vars: { question: 'Synthetic declared case' }, assert: [{ type: 'contains', value: 'PASS' }] })) }));
  const files = await collectPackFiles(dir), contentHash = packContentHash(files);
  // Synthetic signed archive evidence exercises the production verifier, without a provider call.
  const body: Omit<EvalReport, 'signature'> & { privateFixture: string } = {
    schemaVersion: 2, source: 'crewpack-eval', evaluationKind: 'pack-aware', evaluationScope, toolVersion: '0.126.0',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: contentHash,
    configHash: files.find(file => file.path === 'evals/promptfooconfig.yaml')!.sha256,
    providerId: 'openai:chat:PRIVATE_PROVIDER_IDENTIFIER', providerType: 'openai-chat', cases,
    harnessVersion: 1, harnessHash: harness.harnessHash, nodeEvidence: harness.nodes, successPath: harness.successPath,
    total: 8, passed: 8, failures: 0, errors: 0, cached: 0, evaluatedAt: '2020-01-01T00:00:00.000Z',
    outputHash: sha256(Buffer.from('synthetic signed result')), modelRequests: { dispatched: 8, limit: 8 },
    privateFixture: 'PRIVATE_REPORT_BODY_MUST_NOT_BE_PROJECTED',
  };
  const report = { ...body, signature: createHmac('sha256', key).update(JSON.stringify(body)).digest('hex') };
  const originalReport = Buffer.from(JSON.stringify(report));
  const lock = { schemaVersion: 2, packId: pack.manifest.id, version: pack.manifest.version, evalPassed: true,
    packContentHash: contentHash, reportSha256: sha256(originalReport),
    files: files.map(file => ({ path: file.path, size: file.bytes.length, sha256: file.sha256 })) };
  await writeFile(path.join(dir, 'crewpack.eval.json'), originalReport);
  await writeFile(path.join(dir, 'crewpack.lock.json'), JSON.stringify(lock));
  const runtimeHash = await hashPack(dir);
  db.raw.prepare(`INSERT INTO channels(chat_id,name,default_pack_id,created_at) VALUES('allowed','业务群',?,'now'),('other','外群','other-team','now')`)
    .run(pack.manifest.id);
  db.raw.prepare(`INSERT INTO crew_packs(pack_id,version,pack_hash,storage_dir,manifest_json,anti_hollow_passed,eval_passed,eval_report_json,status)
    VALUES(?,?,?,?,?,1,1,?,'active')`).run(pack.manifest.id, pack.manifest.version, runtimeHash, dir, JSON.stringify(pack.manifest),
      JSON.stringify({ sessionId: 'old-formal-summary', archiveSha256: 'a'.repeat(64), providerId: body.providerId, modelRequests: body.modelRequests }));
  const refreshHash = async () => db.raw.prepare('UPDATE crew_packs SET pack_hash=? WHERE pack_id=?').run(await hashPack(dir), pack.manifest.id);
  const snapshot = async () => await studioSnapshot(db, root, 'allowed') as any;
  return { root, db, dir, report, lock, originalReport, snapshot, refreshHash, close: async () => {
    if (previousStateDir === undefined) delete process.env.CREWOS_EVAL_STATE_DIR; else process.env.CREWOS_EVAL_STATE_DIR = previousStateDir;
    db.close(); await rm(root, { recursive: true, force: true });
  } };
}

test('studio projects a signed historical formal report from the exact registered snapshot despite its old registry summary', async () => {
  const f = await fixture();
  try {
    const value = await f.snapshot(), report = value.packs[0].release.report;
    assert.deepEqual(report, { total: 8, passed: 8, failures: 0, errors: 0, evaluatedAt: '2020-01-01T00:00:00.000Z', evaluationScope, signed: true });
    assert.equal(value.packs[0].release.evalPassed, true);
    assert.equal(value.packs[0].release.admission, 'verified');
    const serialized = JSON.stringify(value);
    assert.doesNotMatch(serialized, /PRIVATE_REPORT_BODY|PRIVATE_PROVIDER_IDENTIFIER|old-formal-summary/);
    assert.equal(serialized.includes(f.report.signature), false);
    assert.deepEqual((await studioSnapshot(f.db, f.root, 'other') as any).packs, []);
    assert.match(value.editing.reason, /只读.*管理员.*独立工坊/); assert.doesNotMatch(value.editing.reason, /尚未接线|https?:|4873/);
  } finally { await f.close(); }
});

test('studio rejects invalid signatures and report/source bindings even when the registered runtime hash matches', async () => {
  const f = await fixture();
  try {
    const variants = [
      { report: Buffer.from(JSON.stringify({ ...f.report, signature: '0'.repeat(64) })), lock: f.lock },
      { report: f.originalReport, lock: { ...f.lock, packContentHash: '0'.repeat(64) } },
      { report: f.originalReport, lock: { ...f.lock, reportSha256: '0'.repeat(64) }, preserveDigest: true },
    ];
    for (const variant of variants) {
      await writeFile(path.join(f.dir, 'crewpack.eval.json'), variant.report);
      await writeFile(path.join(f.dir, 'crewpack.lock.json'), JSON.stringify({ ...variant.lock,
        ...(!variant.preserveDigest ? { reportSha256: sha256(variant.report) } : {}) }));
      await f.refreshHash();
      const report = (await f.snapshot()).packs[0].release.report;
      assert.deepEqual(report, { status: 'unavailable' });
    }
    await writeFile(path.join(f.dir, 'crewpack.eval.json'), f.originalReport);
    await writeFile(path.join(f.dir, 'crewpack.lock.json'), JSON.stringify(f.lock));
    const config = path.join(f.dir, 'evals/promptfooconfig.yaml');
    await writeFile(config, Buffer.concat([await readFile(config), Buffer.from('\n')]));
    await f.refreshHash(); assert.deepEqual((await f.snapshot()).packs[0].release.report, { status: 'unavailable' });
  } finally { await f.close(); }
});

test('legacy, oversized and symlinked reports never turn request counts or untrusted files into a verified summary', async () => {
  const f = await fixture();
  try {
    await rm(path.join(f.dir, 'crewpack.eval.json')); await rm(path.join(f.dir, 'crewpack.lock.json')); await f.refreshHash();
    assert.deepEqual((await f.snapshot()).packs[0].release.report, { status: 'unavailable' });
    const oversized = Buffer.concat([f.originalReport, Buffer.alloc(256 * 1024, ' ')]);
    await writeFile(path.join(f.dir, 'crewpack.eval.json'), oversized);
    await writeFile(path.join(f.dir, 'crewpack.lock.json'), JSON.stringify({ ...f.lock, reportSha256: sha256(oversized) }));
    await f.refreshHash(); assert.deepEqual((await f.snapshot()).packs[0].release.report, { status: 'unavailable' });
    await writeFile(path.join(f.dir, 'crewpack.eval.json'), f.originalReport);
    await writeFile(path.join(f.dir, 'crewpack.lock.json'), JSON.stringify(f.lock)); await f.refreshHash();
    const outside = path.join(f.root, 'PRIVATE_REPORT_DO_NOT_READ.json'); await writeFile(outside, f.originalReport);
    await rm(path.join(f.dir, 'crewpack.eval.json')); await symlink(outside, path.join(f.dir, 'crewpack.eval.json'));
    const value = await f.snapshot(); assert.deepEqual(value.packs[0].release.report, { status: 'unavailable' });
    assert.match(value.packs[0].unavailable, /快照缺失或校验不符/); assert.doesNotMatch(JSON.stringify(value), /PRIVATE_REPORT_DO_NOT_READ/);
  } finally { await f.close(); }
});

test('a signed report, a runtime candidate and a release flag are separate evidence', async () => {
  const f = await fixture();
  try {
    for (const [status, admitted, checked, admission] of [
      ['canary', 0, 1, 'candidate'], ['canary', 1, 1, 'candidate'], ['active', 0, 1, 'unverified'],
      ['active', 1, 0, 'unverified'], ['archived', 1, 1, 'archived'],
    ] as const) {
      f.db.raw.prepare('UPDATE crew_packs SET status=?,eval_passed=?,anti_hollow_passed=?').run(status, admitted, checked);
      const { release } = (await f.snapshot()).packs[0];
      assert.equal(release.admission, admission);
      assert.equal(release.report.signed, true);
      assert.equal(release.registryEvalPassed, admitted === 1);
      assert.equal(release.evalPassed, false);
    }
    f.db.raw.prepare("UPDATE crew_packs SET status='active',eval_passed=1,anti_hollow_passed=1").run();
    await rm(path.join(f.dir, 'crewpack.eval.json'));
    await f.refreshHash();
    const { release } = (await f.snapshot()).packs[0];
    assert.equal(release.admission, 'unverified');
    assert.equal(release.registryEvalPassed, true);
    assert.equal(release.evalPassed, false);
    assert.equal(release.report.status, 'unavailable');
  } finally { await f.close(); }
});
