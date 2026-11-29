import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, cp, readFile, symlink, mkdir, access, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { LocalHarnessExecutor } from '../apps/server/src/harness-executor.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { assertSafePath, prepareRoleWorkspace, roleAllowsArtifact } from '../packages/core-guard/src/access.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';

async function setup(options: { syncDoc?: boolean } = {}): Promise<{ root: string; db: CrewDb; pack: Awaited<ReturnType<typeof loadCrewPack>>; projectId: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-test-'));
  await mkdir(path.join(root, 'crews'), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/harness-crew'), path.join(root, 'crews/harness-crew'), { recursive: true });
  if (options.syncDoc) {
    const manifestPath = path.join(root, 'crews/harness-crew/crew.yaml');
    const manifest = await readFile(manifestPath, 'utf8');
    await writeFile(manifestPath, manifest.replace('    syncFeishuDoc: false', '    syncFeishuDoc: true'));
  }
  const pack = await loadCrewPack(path.join(root, 'crews/harness-crew'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({
    title: '测试项目', demand: '明确范围并完成审批', chatId: 'chat-a', rootId: 'thread-a', ownerId: 'owner-a',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: pack.workflow.entry, budgetLimitUsd: pack.manifest.budget.defaultProjectLimitUsd,
    stepLimitUsd: pack.manifest.budget.defaultStepLimitUsd,
  });
  return { root, db, pack, projectId: project.id };
}

test('source crew manifest and full sample parse against protocol', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
  assert.equal(pack.manifest.roles.length, 5);
  assert.equal(pack.workflow.entry, 'clarify_scope');
  assert.equal(pack.workflow.nodes.at(-1)?.type, 'done');
});

test('thread uniqueness, durable gate resume, and persisted artifact survive process restart', async () => {
  const { root, db, pack, projectId } = await setup();
  const runner = new WorkflowRunner(db, root, pack, new LocalHarnessExecutor());
  assert.equal((await runner.resume(projectId)).status, 'waiting_gate');
  const same = db.createProject({
    title: '重复事件', demand: '重复', chatId: 'chat-a', rootId: 'thread-a', ownerId: 'owner-a',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: .45,
  });
  assert.equal(same.id, projectId);
  const otherThread = db.createProject({
    title: '并行项目', demand: '独立话题', chatId: 'chat-a', rootId: 'thread-b', ownerId: 'owner-a',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: .45,
  });
  assert.notEqual(otherThread.id, projectId);
  assert.match(await readFile(path.join(root, `workspace/${projectId}/artifacts/brief/scope-brief.md`), 'utf8'), /明确范围并完成审批/);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 1);
  db.close();

  const restartedDb = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const restarted = new WorkflowRunner(restartedDb, root, pack, new LocalHarnessExecutor());
  assert.equal((await restarted.resume(projectId)).status, 'waiting_gate');
  assert.throws(() => restarted.submitGate(projectId, 'intruder', 'approve'), /GATE_FORBIDDEN/);
  restarted.submitGate(projectId, 'owner-a', 'approve');
  assert.throws(() => restarted.submitGate(projectId, 'owner-a', 'approve'), /GATE_NOT_WAITING/);
  assert.equal((await restarted.resume(projectId)).status, 'done');
  assert.equal(restartedDb.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 1);
  restartedDb.close();
});

test('80 percent budget warning emits once before the hard limit', async () => {
  const { root, db, pack, projectId } = await setup();
  db.raw.prepare('UPDATE projects SET budget_limit_usd=? WHERE id=?').run(.5, projectId);
  const executor: RoleExecutor = { execute: async (input) => ({ ...(await new LocalHarnessExecutor().execute(input)), costUsd: .41 }) };
  const runner = new WorkflowRunner(db, root, pack, executor);
  assert.equal((await runner.resume(projectId)).status, 'waiting_gate');
  assert.equal((await runner.resume(projectId)).status, 'waiting_gate');
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='budget_warning'").get()!.n, 1);
  const events = db.eventsAfter(0).map((event) => event.seq);
  assert.deepEqual(events, [...events].sort((a, b) => a - b));
  db.close();
});

test('rejected gate clears prior checkpoint and re-executes the prior step', async () => {
  const { root, db, pack, projectId } = await setup();
  let calls = 0;
  const executor: RoleExecutor = { execute: async (input) => { calls++; return new LocalHarnessExecutor().execute(input); } };
  const runner = new WorkflowRunner(db, root, pack, executor);
  await runner.resume(projectId);
  runner.submitGate(projectId, 'owner-a', 'reject');
  await runner.resume(projectId);
  assert.equal(calls, 2);
  assert.equal(db.getProject(projectId)?.status, 'waiting_gate');
  db.close();
});

test('budget breaker pauses without writing a completed checkpoint', async () => {
  const { root, db, pack, projectId } = await setup();
  const executor: RoleExecutor = { execute: async (input) => ({ ...(await new LocalHarnessExecutor().execute(input)), costUsd: .5 }) };
  const runner = new WorkflowRunner(db, root, pack, executor);
  assert.equal((await runner.resume(projectId)).status, 'budget_paused');
  assert.equal(db.getProject(projectId)?.spent_usd, .5);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
  await assert.rejects(access(path.join(root, `workspace/${projectId}/artifacts/brief/scope-brief.md`)));
  db.close();
});

test('project rejects a modified in-flight pack', async () => {
  const { root, db, pack, projectId } = await setup();
  await writeFile(path.join(pack.dir, 'roles/coordinator/IDENTITY.md'), '# changed');
  await assert.rejects(new WorkflowRunner(db, root, pack, new LocalHarnessExecutor()).resume(projectId), /PACK_MISMATCH/);
  db.close();
});

test('lane semaphore never exceeds configured heavy capacity', async () => {
  const lanes = new Lanes();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const running = Array.from({ length: 8 }, () => lanes.runInLane('heavy_acp', async () => { await hold; }));
  assert.equal(lanes.snapshot().heavy_acp.active, 3);
  assert.equal(lanes.snapshot().heavy_acp.waiting, 5);
  release();
  await Promise.all(running);
  assert.equal(lanes.snapshot().heavy_acp.active, 0);
  assert.equal(lanes.snapshot().heavy_acp.waiting, 0);
});

test('aborted queued lane task is removed without running or leaking a slot', async () => {
  const lanes = new Lanes();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const busy = Array.from({ length: 3 }, () => lanes.runInLane('heavy_acp', () => hold));
  const controller = new AbortController();
  let ran = false;
  const waiting = lanes.runInLane('heavy_acp', async () => { ran = true; }, controller.signal);
  assert.equal(lanes.snapshot().heavy_acp.waiting, 1);
  controller.abort(new Error('PROJECT_STOPPED'));
  await assert.rejects(waiting, /PROJECT_STOPPED/);
  assert.equal(lanes.snapshot().heavy_acp.waiting, 0);
  release();
  await Promise.all(busy);
  assert.equal(ran, false);
  assert.equal(lanes.snapshot().heavy_acp.active, 0);
});

test('concurrent resume of the same project executes once in one runner', async () => {
  const { root, db, pack, projectId } = await setup();
  let calls = 0;
  const executor: RoleExecutor = { execute: async (input) => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new LocalHarnessExecutor().execute(input);
  } };
  const runner = new WorkflowRunner(db, root, pack, executor);
  const [a, b] = await Promise.all([runner.resume(projectId), runner.resume(projectId)]);
  assert.equal(a.status, 'waiting_gate');
  assert.equal(b.status, 'waiting_gate');
  assert.equal(calls, 1);
  db.close();
});

test('stop during execution prevents artifact publication and checkpoint while retaining cost', async () => {
  const { root, db, pack, projectId } = await setup();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const executor: RoleExecutor = { execute: async (input) => { started(); await hold; return { ...(await new LocalHarnessExecutor().execute(input)), costUsd: .1 }; } };
  const runner = new WorkflowRunner(db, root, pack, executor);
  const running = runner.resume(projectId);
  await entered;
  handleSlash(db, runner.lanes, { text: '/stop', chatId: 'chat-a', rootId: 'thread-a', actorId: 'owner-a' });
  release();
  assert.equal((await running).status, 'stopped');
  assert.equal(db.getProject(projectId)?.spent_usd, .1);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
  await assert.rejects(access(path.join(root, `workspace/${projectId}/artifacts/brief/scope-brief.md`)));
  db.close();
});

test('failed validator keeps the incurred cost but never publishes an invalid artifact', async () => {
  const { root, db, pack, projectId } = await setup();
  const executor: RoleExecutor = { execute: async () => ({ costUsd: .12, artifacts: { scope_brief: '   ' } }) };
  const runner = new WorkflowRunner(db, root, pack, executor);
  await assert.rejects(runner.resume(projectId), /EMPTY_OUTPUT/);
  assert.equal(db.getProject(projectId)?.status, 'failed');
  assert.equal(db.getProject(projectId)?.spent_usd, .12);
  await assert.rejects(access(path.join(root, `workspace/${projectId}/artifacts/brief/scope-brief.md`)));
  db.close();
});

test('direct executor cannot publish a false document-delivery claim or touch the remote sink', async () => {
  const { root, db, pack, projectId } = await setup({ syncDoc: true });
  let remoteCalls = 0;
  const docSink = { sync: async () => { remoteCalls++; return { docId: 'test-doc', url: 'https://feishu.test/docx/test-doc', revision: 1 }; } };
  const executor: RoleExecutor = { execute: async () => ({ costUsd: .01,
    artifacts: { scope_brief: '# 范围说明\n本次未访问或修改任何外部文档系统。' } }) };
  try {
    await assert.rejects(new WorkflowRunner(db, root, pack, executor, new Lanes(), undefined, docSink).resume(projectId),
      /DOC_DELIVERY_STATUS_CLAIM: scope_brief/);
    assert.equal(db.getProject(projectId)?.status, 'failed');
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM artifact_revisions').get()!.n, 0);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM doc_delivery_outbox').get()!.n, 0);
    assert.equal(remoteCalls, 0);
    await assert.rejects(access(path.join(root, `workspace/${projectId}/artifacts/brief/scope-brief.md`)));
  } finally { db.close(); }
});

test('document guard permits a business scope exclusion and leaves delivery to the sink', async () => {
  const { root, db, pack, projectId } = await setup({ syncDoc: true });
  let remoteCalls = 0;
  const docSink = { sync: async () => { remoteCalls++; return { docId: 'test-doc', url: 'https://feishu.test/docx/test-doc', revision: 1 }; } };
  const executor: RoleExecutor = { execute: async () => ({ costUsd: .01,
    artifacts: { scope_brief: '# 范围说明\n首期不接入第三方平台。' } }) };
  try {
    assert.equal((await new WorkflowRunner(db, root, pack, executor, new Lanes(), undefined, docSink).resume(projectId)).status, 'waiting_gate');
    assert.equal(remoteCalls, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='delivered'").get()!.n, 1);
  } finally { db.close(); }
});

test('clarification count validator rejects an absent questions artifact instead of silently passing', async () => {
  const { root, db, pack, projectId } = await setup();
  pack.manifest.artifacts.push({ id: 'clarify_questions', path: 'brief/questions.json' });
  pack.workflow.nodes[0]!.outputs!.push('clarify_questions');
  pack.workflow.nodes[0]!.validators = ['max_three_clarify_questions'];
  pack.workflow.nodes[0]!.validatorConfig = { max_three_clarify_questions: { artifactId: 'clarify_questions' } };
  const runner = new WorkflowRunner(db, root, pack, new LocalHarnessExecutor());
  await assert.rejects(runner.resume(projectId), /CLARIFY_QUESTIONS_MISSING/);
  assert.equal(db.getProject(projectId)?.status, 'failed');
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
  db.close();
});

test('application path guard denies traversal and symlink, and roles get separate scratch', async () => {
  const { root, db, projectId } = await setup();
  const coordinator = await prepareRoleWorkspace(root, 'harness-crew', projectId, 'coordinator');
  assert.notEqual(coordinator.scratchDir, path.join(root, `workspace/${projectId}/roles/other/scratch`));
  await assert.rejects(assertSafePath(coordinator.artifactsDir, '../leak.txt'), /UNSAFE_PATH/);
  await symlink(tmpdir(), path.join(coordinator.artifactsDir, 'escape'));
  await assert.rejects(assertSafePath(coordinator.artifactsDir, 'escape/leak.txt'), /SYMLINK_PATH/);
  db.close();
});

test('artifact read and write grants accept only declared relative directories', () => {
  assert.equal(roleAllowsArtifact(['artifacts/brief', 'context'], 'brief/scope-brief.md'), true);
  assert.equal(roleAllowsArtifact(['brief'], 'brief/scope-brief.md'), true);
  assert.equal(roleAllowsArtifact(['brief'], 'briefing/leak.md'), false);
  assert.equal(roleAllowsArtifact(['audit'], 'app/index.ts'), false);
});

test('slash commands read local state with no executor and enforce owner on stop', async () => {
  const { db, projectId } = await setup();
  const lanes = new Lanes();
  assert.match(handleSlash(db, lanes, { text: '/status', chatId: 'chat-a', actorId: 'guest' }).text!, /1 个活动项目/);
  assert.match(handleSlash(db, lanes, { text: '/budget', chatId: 'chat-a', rootId: 'thread-a', actorId: 'guest' }).text!, /\$0.000/);
  assert.match(handleSlash(db, lanes, { text: '/stop', chatId: 'chat-a', rootId: 'thread-a', actorId: 'guest' }).text!, /只有项目负责人/);
  assert.match(handleSlash(db, lanes, { text: '/stop', chatId: 'chat-a', rootId: 'thread-a', actorId: 'owner-a' }).text!, /已停止/);
  assert.equal(db.getProject(projectId)?.status, 'stopped');
  db.close();
});
