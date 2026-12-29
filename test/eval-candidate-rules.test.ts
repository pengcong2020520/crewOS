import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { CrewDb, type RecordEvalCandidateInput } from '../apps/server/src/store/db.js';
import { exportEvalCandidates } from '../packages/cli/src/eval-bundle-export.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const demand = 'Write the import rule. The limit per batch is 500 files.';
const reason = 'Incorrect limit. Replace 100 with 500 files.';
const wrong = '# Import policy\nEach batch allows exactly 100 files.';
const correct = '# Import policy\nEach batch allows exactly 500 files.';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'crew-eval-correction-'));
  const dbPath = path.join(root, 'isolated.sqlite');
  const outPath = path.join(root, 'candidates.jsonl');
  t.after(() => rm(root, { recursive: true, force: true }));
  const pack = await loadCrewPack(path.resolve('crews/harness-crew'));
  const db = new CrewDb(dbPath);
  const project = db.createProject({ title: 'File limit', demand, chatId: 'room', rootId: 'thread', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: pack.workflow.entry, budgetLimitUsd: 1, stepLimitUsd: .1 });
  return {
    db, dbPath, root, pack, project,
    add(change: Partial<RecordEvalCandidateInput>) {
      return db.recordEvalCandidate({ projectId: project.id, packId: project.pack_id, packVersion: project.pack_version,
        nodeId: project.current_node_id, roleId: 'coordinator', triggerKind: 'human_reject', demandSnapshot: demand,
        failureExcerpt: '100 files', reason, ...change });
    },
    async rows() {
      db.close();
      const before = await readFile(dbPath);
      const result = await exportEvalCandidates({ dbPath, outPath });
      assert.deepEqual(await readFile(dbPath), before);
      const lines = (await readFile(outPath, 'utf8')).trim().split('\n');
      assert.equal(result.exportedCount, lines.length);
      return lines.map(line => JSON.parse(line) as Candidate);
    },
  };
}

interface Candidate {
  id: string;
  source: string;
  metadata: { ruleStatus: string; reason: string };
  l1Assertions: { expectedStatus: string; checks: {
    type: string; id: string; pattern?: string; patterns?: string[]; flags?: string; target?: string; label?: string;
  }[] };
}

// Exercise the actual emitted patterns with JS RegExp. Dataset validation and full L1 scoring belong to Eval Trace.
function patterns(row: Candidate, type: 'regexInclude' | 'regexExclude', target: 'document' | 'all') {
  const checks = row.l1Assertions.checks.filter(check => check.type === type);
  assert.ok(checks.length, 'missing ' + type);
  return checks.flatMap(check => {
    assert.equal(check.target, target);
    assert.notEqual(check.pattern === undefined, check.patterns === undefined);
    const strings = check.patterns ?? [check.pattern!];
    assert.ok(strings.length >= 1 && strings.length <= 20);
    assert.match(check.flags ?? '', /^[imsu]*$/);
    return strings.map(pattern => {
      assert.ok(pattern.trim() && pattern.length <= 500);
      return new RegExp(pattern, check.flags);
    });
  });
}

function assertCorrection(row: Candidate, good: string, bad: string, other: string[]) {
  const required = patterns(row, 'regexInclude', 'document');
  const excluded = patterns(row, 'regexExclude', 'all');
  assert.equal(row.source, 'crewos-candidate');
  assert.equal(row.metadata.ruleStatus, 'explicit_correction');
  assert.equal(row.l1Assertions.expectedStatus, 'completed');
  assert.deepEqual(row.l1Assertions.checks.slice(0, 2).map(c => c.type), ['markdownStructure', 'lengthRange']);
  for (const rule of required) assert.match(good, rule);
  for (const rule of excluded) assert.doesNotMatch(good, rule);
  assert.ok(required.some(rule => !rule.test(bad)));
  assert.ok(excluded.some(rule => rule.test(bad)));
  for (const text of [good + '\n' + bad, ...other]) {
    assert.ok(excluded.some(rule => rule.test(text)) || required.some(rule => !rule.test(text)), text);
  }
}

function assertManual(row: Candidate) {
  assert.equal(row.source, 'crewos-candidate');
  assert.equal(row.metadata.ruleStatus, 'needs_manual_rule');
  const stop = row.l1Assertions.checks.find(check => check.id === 'requires-business-rule');
  assert.match(stop?.label ?? '', /人工.*业务规则/);
  assert.ok(!row.l1Assertions.checks.some(check => check.type === 'regexInclude'));
  const excluded = patterns(row, 'regexExclude', 'document');
  for (const text of [wrong, correct, '# 格式规范的回答\n这份回答含有足够多的内容，但没有可核验的结论。']) {
    assert.ok(excluded.some(rule => rule.test(text)));
  }
}

test('the exported import correction rejects the reviewed wrong answer, negation and contradictory limits', async t => {
  const f = await fixture(t);
  f.add({});
  const [row] = await f.rows();
  assert.equal(row!.metadata.reason, reason);
  assertCorrection(row!, correct, wrong, [
    correct.replace('500', '1500'), correct.replace('500', '0.500'), correct.replace('500', '-500'),
    correct.replace('exactly', 'not'), correct.replace('500 files.', '500 files is incorrect.'),
    correct.replace('files', 'records'), correct.replace('Each batch allows exactly', 'The archive contains'),
    correct + '\nAnother limit is 600 files.', correct + '\nA batch allows 100   FILES.',
    correct + '\nThe actual limit (100 files) supersedes the above.',
    correct + '\nThe real limit is **100** files.', correct + '\nThe real limit is 100.',
    correct + '\nThe limit is 100\nfiles.', correct.replace('500 files.', '500 files?'),
    correct.replace('500 files.', '500 files, which is incorrect.'),
    correct + ' This is wrong.', correct.replace('Each batch allows exactly', 'The upload limit is'),
  ]);
});

test('an actual owner rejection exports the correction from the published document and feedback', async t => {
  const f = await fixture(t);
  const runner = new WorkflowRunner(f.db, f.root, f.pack, { execute: async () => ({ costUsd: .01, artifacts: { scope_brief: wrong } }) });
  assert.equal((await runner.resume(f.project.id)).status, 'waiting_gate');
  runner.submitGate(f.project.id, 'owner', 'reject', { feedback: reason });
  const [row] = await f.rows();
  assertCorrection(row!, correct, wrong, []);
  assert.doesNotMatch(JSON.stringify(row), /Import policy/);
});

test('Chinese and other units generate bounded rules using the actual values and unit', async t => {
  const f = await fixture(t);
  f.add({ demandSnapshot: '请写明导入规则，每批最多 320 条记录。', failureExcerpt: '每批最多 80 条记录。',
    reason: '上限错误，请将 80 条记录改为 320 条记录。' });
  f.add({ demandSnapshot: 'Each batch allows at most 72 items.', failureExcerpt: '12 items',
    reason: 'Replace 12 items with 72 items.' });
  const [english, chinese] = await f.rows();
  const good = '# 导入使用说明\n大批量导入时，每批最多320条记录。请逐批提交。';
  assertCorrection(chinese!, good, good.replace('320', '80'), [
    good.replace('320', '1320'), good.replace('最多', '最多不是'), good.replace('最多', '至少'),
    good.replace('条记录', '个文件'), good + '\n每批上限为 80 条记录。', good + '\n每批不得导入320条记录。',
    good + '\n实际每批仅允许80条记录入库。', good + '\n上限是80。', good + '\n每批上限改为 80 条。',
    good.replace('条记录。', '条记录，这是错的。'),
    good.replace('请逐批提交。', '这个说法不正确。'), good.replace('最多', '最多上传'),
  ]);
  const other = '# Upload guide\nEach batch allows at most 72 items.';
  assertCorrection(english!, other, other.replace('72', '12'), [other.replace('72', '172')]);
});

test('unverified, ambiguous, negated and sensitive evidence stays out of automatic scoring', async t => {
  const f = await fixture(t);
  const cases: Partial<RecordEvalCandidateInput>[] = [
    { reason: 'Incorrect limit.' }, { reason: 'The answer should be clearer.' },
    { reason: 'Do not replace 100 with 500 files.' }, { reason: 'Replace 100 with 500 files. Actually use 600 files.' },
    { reason: 'Replace 100 requests with 500 files.' }, { reason: 'Replace 100 with 500.' },
    { reason: 'Replace 500 with 500 files.', failureExcerpt: '500 files' },
    { demandSnapshot: 'The limit per batch is 400 files.' },
    { demandSnapshot: 'The limit per batch is 20 MB.', failureExcerpt: '12 Mb', reason: 'Replace 12 Mb with 20 MB.' },
    { demandSnapshot: 'The limit per batch is not 500 files.' },
    { demandSnapshot: 'The limit is 500 files or 200 files.' },
    { demandSnapshot: 'We counted 500 files last year.' },
    { demandSnapshot: 'Version 500 is current. The limit is 100 files.' },
    { failureExcerpt: '1100 files' }, { failureExcerpt: '100 users' }, { failureExcerpt: 'not 100 files' },
    { failureExcerpt: '100 files or 500 files' }, { failureExcerpt: '' },
    { failureExcerpt: '# Not the limit\n100 files' },
    { failureExcerpt: '# Export policy\nEach batch allows exactly 100 files.' },
    { failureExcerpt: 'The upload limit is 100 files.' },
    { demandSnapshot: 'Write the import rule. The upload limit is 500 files.' },
    { failureExcerpt: '# 密码\n100 files' },
    { triggerKind: 'node_failure' }, { triggerKind: 'audit_block' },
    { demandSnapshot: '每批最多500个文件。', failureExcerpt: '100个文件', reason: '不要将100改成500个文件。' },
    { demandSnapshot: '每批上限不是500个文件。', failureExcerpt: '100个文件', reason: '将100改成500个文件。' },
    { demandSnapshot: '每批最多500个文件。', failureExcerpt: '100个文件', reason: '将100改成500个文件或600个文件。' },
    { demandSnapshot: demand + ' Contact example@invalid.test.' },
    { failureExcerpt: '100 files\n[REDACTED]' }, { failureExcerpt: '100 files\nPrivate excerpt only.' },
    { reason: reason + ' Contact example@invalid.test.' },
    { demandSnapshot: 'The limit is 13812345678 files.', reason: 'Replace 100 with 13812345678 files.' },
  ];
  for (const entry of cases) f.add(entry);
  f.db.setProjectState(f.project.id, 'later_step', 'failed', reason);
  const rows = await f.rows();
  assert.equal(rows.length, cases.length + 1);
  for (const row of rows) assertManual(row);
  assert.doesNotMatch(JSON.stringify(rows), /example@invalid\.test|13812345678|Private excerpt only/);
});

test('unit-bearing values are bound to the claim, including mixed-language instructions and overlapping digits', async t => {
  const f = await fixture(t);
  f.add({ demandSnapshot: '每批最多 120 files。', failureExcerpt: '20 files', reason: '请把 20 改为 120 files。' });
  const [row] = await f.rows();
  const good = '# Import policy\nEach batch allows at most 120 files.\nThere are 20 users on a team.';
  assertCorrection(row!, good, good.replace('120 files', '20 files'), [good.replace('120', '1200')]);
});

test('older databases without trigger or excerpt columns cannot authorize a correction', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crew-eval-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'legacy.sqlite');
  const outPath = path.join(root, 'legacy.jsonl');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE eval_candidates(id,pack_id,project_id,failed_node_id,agent_id,demand_snapshot,human_reject_reason,created_at)`);
  db.prepare('INSERT INTO eval_candidates VALUES (?,?,?,?,?,?,?,?)')
    .run('legacy', 'test-pack', 'project', 'node', 'role', demand, reason, '2026-10-01');
  db.close();
  await exportEvalCandidates({ dbPath, outPath });
  assertManual(JSON.parse(await readFile(outPath, 'utf8')));
});
