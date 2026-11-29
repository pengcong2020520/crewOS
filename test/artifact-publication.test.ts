import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile, access, rm, symlink, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type DeliveryDocSink, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { Publication, publicationCommitKey } from '../apps/server/src/engine/artifact-publication.js';
import { readArtifactRevision } from '../apps/server/src/engine/artifact-revisions.js';
import { startConsoleServer } from '../apps/server/src/web/console-server.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-publish-'));
  await mkdir(path.join(root, 'crews'), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/harness-crew'), path.join(root, 'crews/harness-crew'), { recursive: true });
  const pack = await loadCrewPack(path.join(root, 'crews/harness-crew'));
  pack.manifest.artifacts.push({ id: 'second_brief', path: 'brief/second.md', syncFeishuDoc: false });
  pack.workflow.nodes[0]!.outputs!.push('second_brief');
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '发布回滚', demand: '创建两个产物', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, 'coordinator');
  const oldFile = path.join(workspace.artifactsDir, 'brief/scope-brief.md');
  const newFile = path.join(workspace.artifactsDir, 'brief/second.md');
  await mkdir(path.dirname(oldFile), { recursive: true });
  await writeFile(oldFile, '# 旧版本');
  const executor: RoleExecutor = { execute: async () => ({
    costUsd: .01, artifacts: { scope_brief: '# 新版本', second_brief: '# 第二份新文件' },
  }) };
  return { root, db, pack, project, workspace, oldFile, newFile, executor };
}

test('stop after first rename restores the old file and leaves no partial artifact or checkpoint', async () => {
  const ctx = await setup();
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor);
  const emit = ctx.db.emitEvent.bind(ctx.db);
  let moves = 0;
  ctx.db.emitEvent = (projectId, kind, payload, dedupKey) => {
    const added = emit(projectId, kind, payload, dedupKey);
    if (kind === 'artifact_publish_pending' && ++moves === 1) {
      assert.equal((payload as { path: string }).path, 'brief/scope-brief.md');
      assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
      handleSlash(ctx.db, runner.lanes, { text: '/stop', chatId: 'chat', rootId: 'root', actorId: 'owner', runner });
    }
    return added;
  };
  try {
    await assert.rejects(runner.resume(ctx.project.id), /PROJECT_STOPPED/);
    assert.equal(moves, 1);
    assert.equal(ctx.db.getProject(ctx.project.id)?.status, 'stopped');
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
    await assert.rejects(access(ctx.newFile));
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
    assert.deepEqual(await readdir(path.join(ctx.root, 'workspace', ctx.project.id, '.publication')), []);
  } finally { ctx.db.close(); }
});

test('failed document delivery keeps the local commit and retries without rerunning its node', async () => {
  const ctx = await setup();
  ctx.pack.manifest.artifacts[0]!.syncFeishuDoc = true;
  let calls = 0;
  let executions = 0;
  const executor: RoleExecutor = { execute: async (input) => { executions++; return ctx.executor.execute(input); } };
  const sink: DeliveryDocSink = { sync: async () => {
    if (++calls === 1) throw new Error('DOC_TEMPORARY_FAILURE');
    return { docId: 'test-doc', url: 'https://feishu.cn/docx/test-doc', revision: 1 };
  } };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, executor, undefined, undefined, sink);
  try {
    await assert.rejects(runner.resume(ctx.project.id), /DOC_DELIVERY_PENDING_DOC_TEMPORARY_FAILURE/);
    assert.equal(ctx.db.getProject(ctx.project.id)?.status, 'queued');
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 新版本');
    assert.equal(await readFile(ctx.newFile, 'utf8'), '# 第二份新文件');
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 1);
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='pending'").get()!.n, 1);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM artifact_revisions').get()!.n, 2);
    assert.equal((await readArtifactRevision(ctx.db, ctx.root, ctx.project.id, 'scope_brief', 1))?.content, '# 新版本');
    const revision = ctx.db.raw.prepare("SELECT content_sha256 FROM artifact_revisions WHERE project_id=? AND artifact_id='scope_brief'")
      .get(ctx.project.id) as { content_sha256: string };
    const delivery = ctx.db.raw.prepare("SELECT content_sha256 FROM doc_delivery_outbox WHERE project_id=? AND artifact_id='scope_brief'")
      .get(ctx.project.id) as { content_sha256: string };
    assert.equal(revision.content_sha256, delivery.content_sha256);
    assert.equal((await runner.resume(ctx.project.id)).status, 'waiting_gate');
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='delivered'").get()!.n, 1);
    assert.equal(calls, 2);
    assert.equal(executions, 1);
  } finally { ctx.db.close(); }
});

test('stop during the first document delivery preserves committed work but starts no next delivery', async () => {
  const ctx = await setup();
  for (const artifact of ctx.pack.manifest.artifacts) artifact.syncFeishuDoc = true;
  let entered!: () => void;
  const firstStarted = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[] = [];
  const sink: DeliveryDocSink = { sync: async (_project, id) => {
    calls.push(id);
    if (calls.length === 1) { entered(); await hold; }
    return { docId: id, url: `https://feishu.cn/docx/${id}`, revision: 1 };
  } };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor, undefined, undefined, sink);
  try {
    const running = runner.resume(ctx.project.id);
    await firstStarted;
    handleSlash(ctx.db, runner.lanes, { text: '/stop', chatId: 'chat', rootId: 'root', actorId: 'owner', runner });
    release();
    await assert.rejects(running, /PROJECT_STOPPED/);
    assert.deepEqual(calls, ['scope_brief']);
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 新版本');
    assert.equal(await readFile(ctx.newFile, 'utf8'), '# 第二份新文件');
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 1);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM artifact_revisions').get()!.n, 2);
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='delivered'").get()!.n, 1);
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='pending'").get()!.n, 1);
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='feishu_doc_synced'").get()!.n, 1);
  } finally { release(); ctx.db.close(); }
});

test('stop with an uncertain remote error keeps only unconfirmed deliveries pending', async () => {
  const ctx = await setup();
  for (const artifact of ctx.pack.manifest.artifacts) artifact.syncFeishuDoc = true;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const sink: DeliveryDocSink = { sync: async () => { calls++; entered(); await held; throw new Error('REMOTE_RESPONSE_UNKNOWN'); } };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor, undefined, undefined, sink);
  try {
    const running = runner.resume(ctx.project.id);
    await started;
    handleSlash(ctx.db, runner.lanes, { text: '/stop', chatId: 'chat', rootId: 'root', actorId: 'owner', runner });
    release();
    await assert.rejects(running, /REMOTE_RESPONSE_UNKNOWN/);
    assert.equal(calls, 1);
    assert.equal(ctx.db.getProject(ctx.project.id)?.status, 'stopped');
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='pending'").get()!.n, 2);
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='feishu_doc_synced'").get()!.n, 0);
  } finally { release(); ctx.db.close(); }
});

test('document outbox rejects multibyte content beyond the byte limit before remote delivery', async () => {
  const ctx = await setup();
  ctx.pack.manifest.artifacts[0]!.syncFeishuDoc = true;
  const oversized = '中'.repeat(20_001);
  const executor: RoleExecutor = { execute: async () => ({ costUsd: .01,
    artifacts: { scope_brief: oversized, second_brief: '# 第二份新文件' } }) };
  let remoteCalls = 0;
  const sink: DeliveryDocSink = { sync: async () => { remoteCalls++; return { docId: 'doc', url: 'https://feishu.cn/docx/doc', revision: 1 }; } };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, executor, undefined, undefined, sink);
  try {
    await assert.rejects(runner.resume(ctx.project.id), /DOC_DELIVERY_INPUT_INVALID/);
    assert.equal(remoteCalls, 0);
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM doc_delivery_outbox').get()!.n, 0);
  } finally { ctx.db.close(); }
});

test('SQLite publication failure rolls back files and outbox before any remote document call', async () => {
  const ctx = await setup();
  ctx.pack.manifest.artifacts[0]!.syncFeishuDoc = true;
  let remoteCalls = 0;
  const sink: DeliveryDocSink = { sync: async () => { remoteCalls++; return { docId: 'doc', url: 'https://feishu.cn/docx/doc', revision: 1 }; } };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor, undefined, undefined, sink);
  ctx.db.raw.exec(`CREATE TEMP TRIGGER reject_publication BEFORE INSERT ON idempotent_hooks
    BEGIN SELECT RAISE(ABORT, 'forced_publication_failure'); END`);
  try {
    await assert.rejects(runner.resume(ctx.project.id), /forced_publication_failure/);
    assert.equal(remoteCalls, 0);
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
    await assert.rejects(access(ctx.newFile));
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM doc_delivery_outbox').get()!.n, 0);
  } finally { ctx.db.close(); }
});

test('revision row failure rolls back snapshots and outbox before any remote document call', async () => {
  const ctx = await setup();
  ctx.pack.manifest.artifacts[0]!.syncFeishuDoc = true;
  let remoteCalls = 0;
  const sink: DeliveryDocSink = { sync: async () => { remoteCalls++; return { docId: 'doc', url: 'https://feishu.cn/docx/doc', revision: 1 }; } };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor, undefined, undefined, sink);
  ctx.db.raw.exec(`CREATE TEMP TRIGGER reject_revision BEFORE INSERT ON artifact_revisions
    BEGIN SELECT RAISE(ABORT, 'forced_revision_failure'); END`);
  try {
    await assert.rejects(runner.resume(ctx.project.id), /forced_revision_failure/);
    assert.equal(remoteCalls, 0);
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
    await assert.rejects(access(ctx.newFile));
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM artifact_revisions').get()!.n, 0);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM doc_delivery_outbox').get()!.n, 0);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
    for (const id of ['scope_brief', 'second_brief']) {
      assert.deepEqual(await readdir(path.join(ctx.root, 'workspace', ctx.project.id, '.revisions', id)), []);
    }
  } finally { ctx.db.close(); }
});

test('remote success and failed outbox acknowledgement replay after restart without a second visible edit', async () => {
  const ctx = await setup();
  ctx.pack.manifest.artifacts[0]!.syncFeishuDoc = true;
  const delivered = new Set<string>();
  let calls = 0;
  let visibleWrites = 0;
  let executions = 0;
  const executor: RoleExecutor = { execute: async (input) => { executions++; return ctx.executor.execute(input); } };
  const sink: DeliveryDocSink = { sync: async (_project, id, _markdown, contentHash) => {
    calls++;
    const key = `${id}:${contentHash}`;
    if (!delivered.has(key)) { delivered.add(key); visibleWrites++; }
    return { docId: 'doc', url: 'https://feishu.cn/docx/doc', revision: visibleWrites };
  } };
  let db = ctx.db;
  try {
    db.raw.exec(`CREATE TEMP TRIGGER reject_ack BEFORE UPDATE OF status ON doc_delivery_outbox
      WHEN NEW.status='delivered' BEGIN SELECT RAISE(ABORT, 'forced_ack_failure'); END`);
    const first = new WorkflowRunner(db, ctx.root, ctx.pack, executor, undefined, undefined, sink);
    await assert.rejects(first.resume(ctx.project.id), /forced_ack_failure/);
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 新版本');
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='pending'").get()!.n, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='feishu_doc_synced'").get()!.n, 0);
    db.close();
    db = new CrewDb(path.join(ctx.root, 'data/crewos.sqlite'));
    const recovered = new WorkflowRunner(db, ctx.root, ctx.pack, executor, undefined, undefined, sink);
    await recovered.recoverPendingPublications();
    assert.equal((await recovered.resume(ctx.project.id)).status, 'waiting_gate');
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='delivered'").get()!.n, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='feishu_doc_synced'").get()!.n, 1);
    assert.equal(calls, 2);
    assert.equal(visibleWrites, 1);
    assert.equal(executions, 1);
  } finally { db.close(); }
});

test('two database connections serialize a project across model execution and failed Docx acknowledgement', async () => {
  const ctx = await setup();
  ctx.pack.manifest.artifacts[0]!.syncFeishuDoc = true;
  const secondDb = new CrewDb(path.join(ctx.root, 'data/crewos.sqlite'));
  let releaseModel!: () => void;
  const modelHeld = new Promise<void>((resolve) => { releaseModel = resolve; });
  let modelStarted!: () => void;
  const enteredModel = new Promise<void>((resolve) => { modelStarted = resolve; });
  let executions = 0;
  const executor: RoleExecutor = { execute: async (input) => {
    executions++;
    modelStarted();
    await modelHeld;
    return ctx.executor.execute(input);
  } };
  const delivered = new Set<string>();
  let calls = 0;
  let visibleWrites = 0;
  const sink: DeliveryDocSink = { sync: async (_project, id, _markdown, contentHash) => {
    calls++;
    const key = `${id}:${contentHash}`;
    if (!delivered.has(key)) { delivered.add(key); visibleWrites++; }
    return { docId: 'doc', url: 'https://feishu.cn/docx/doc', revision: visibleWrites };
  } };
  const first = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, executor, undefined, undefined, sink);
  const second = new WorkflowRunner(secondDb, ctx.root, ctx.pack, executor, undefined, undefined, sink);
  ctx.db.raw.exec(`CREATE TRIGGER reject_concurrent_ack BEFORE UPDATE OF status ON doc_delivery_outbox
    WHEN NEW.status='delivered' BEGIN SELECT RAISE(ABORT, 'forced_ack_failure'); END`);
  try {
    const firstRun = first.resume(ctx.project.id);
    await enteredModel;
    const secondRun = second.resume(ctx.project.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(executions, 1);
    assert.equal(calls, 0);
    releaseModel();
    await assert.rejects(firstRun, /forced_ack_failure/);
    await assert.rejects(secondRun, /forced_ack_failure/);
    assert.equal(executions, 1);
    assert.equal(calls, 2);
    assert.equal(visibleWrites, 1);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM doc_delivery_outbox').get()!.n, 1);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 1);
    ctx.db.raw.exec('DROP TRIGGER reject_concurrent_ack');
    assert.equal((await first.resume(ctx.project.id)).status, 'waiting_gate');
    assert.equal(calls, 3);
    assert.equal(visibleWrites, 1);
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE status='delivered'").get()!.n, 1);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM project_execution_leases').get()!.n, 0);
  } finally { releaseModel(); secondDb.close(); ctx.db.close(); }
});

test('expired project execution lease is reclaimed after a crashed owner', async () => {
  const ctx = await setup();
  ctx.db.raw.prepare('INSERT INTO project_execution_leases (project_id,owner_token,expires_at_ms) VALUES (?,?,?)')
    .run(ctx.project.id, 'crashed-owner', Date.now() - 1);
  try {
    assert.equal((await new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor).resume(ctx.project.id)).status, 'waiting_gate');
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM project_execution_leases').get()!.n, 0);
  } finally { ctx.db.close(); }
});

test('a cancelled waiter never runs a model or takes another runner\'s live lease', async () => {
  const ctx = await setup();
  const secondDb = new CrewDb(path.join(ctx.root, 'data/crewos.sqlite'));
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let executions = 0;
  const executor: RoleExecutor = { execute: async (input) => {
    executions++;
    entered();
    await held;
    return ctx.executor.execute(input);
  } };
  const first = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, executor);
  const second = new WorkflowRunner(secondDb, ctx.root, ctx.pack, executor);
  try {
    const firstRun = first.resume(ctx.project.id);
    await started;
    const waiting = second.resume(ctx.project.id);
    second.abort(ctx.project.id);
    await assert.rejects(waiting);
    assert.equal(executions, 1);
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM project_execution_leases').get()!.n, 1);
    release();
    assert.equal((await firstRun).status, 'waiting_gate');
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM project_execution_leases').get()!.n, 0);
  } finally { release(); secondDb.close(); ctx.db.close(); }
});

test('two document deliveries acknowledge independently and resume only the failed item', async () => {
  const ctx = await setup();
  for (const artifact of ctx.pack.manifest.artifacts) artifact.syncFeishuDoc = true;
  const calls: string[] = [];
  let failSecond = true;
  const sink: DeliveryDocSink = { sync: async (_project, id) => {
    calls.push(id);
    if (id === 'second_brief' && failSecond) { failSecond = false; throw new Error('DOC_TEMPORARY_FAILURE'); }
    return { docId: id, url: `https://feishu.cn/docx/${id}`, revision: 1 };
  } };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor, undefined, undefined, sink);
  try {
    await assert.rejects(runner.resume(ctx.project.id), /DOC_DELIVERY_PENDING_DOC_TEMPORARY_FAILURE/);
    const rows = ctx.db.raw.prepare('SELECT artifact_id,status FROM doc_delivery_outbox ORDER BY rowid').all() as
      Array<{ artifact_id: string; status: string }>;
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { artifact_id: 'scope_brief', status: 'delivered' },
      { artifact_id: 'second_brief', status: 'pending' },
    ]);
    assert.equal((await runner.resume(ctx.project.id)).status, 'waiting_gate');
    assert.deepEqual(calls, ['scope_brief', 'second_brief', 'second_brief']);
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='feishu_doc_synced'").get()!.n, 2);
  } finally { ctx.db.close(); }
});

test('startup recovery rolls back uncommitted publication and preserves committed publication', async () => {
  const ctx = await setup();
  const staged = path.join(ctx.workspace.scratchDir, 'crash-stage');
  await mkdir(path.join(staged, 'brief'), { recursive: true });
  const firstSource = path.join(staged, 'brief/scope-brief.md');
  const secondSource = path.join(staged, 'brief/second.md');
  const files = [
    { relativePath: 'brief/scope-brief.md', source: firstSource, target: ctx.oldFile },
    { relativePath: 'brief/second.md', source: secondSource, target: ctx.newFile },
  ];
  const writeStage = async () => {
    await writeFile(firstSource, '# 新版本');
    await writeFile(secondSource, '# 第二份新文件');
  };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor);
  try {
    await writeStage();
    const abandoned = await Publication.prepare(ctx.workspace.artifactsDir, ctx.project.id, 'clarify_scope', files);
    await abandoned.publish(new AbortController().signal);
    await runner.recoverPendingPublications();
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
    await assert.rejects(access(ctx.newFile));
    await writeStage();
    const committed = await Publication.prepare(ctx.workspace.artifactsDir, ctx.project.id, 'clarify_scope', files);
    await committed.publish(new AbortController().signal);
    ctx.db.raw.prepare(`INSERT INTO idempotent_hooks(idempotency_key,project_id,hook_name,result_json,executed_at)
      VALUES (?,?,?,?,?)`).run(publicationCommitKey(ctx.project.id, committed.id), ctx.project.id,
      'artifact_publish_committed', '{}', new Date().toISOString());
    await runner.recoverPendingPublications();
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 新版本');
    assert.equal(await readFile(ctx.newFile, 'utf8'), '# 第二份新文件');
    assert.deepEqual(await readdir(path.join(ctx.root, 'workspace', ctx.project.id, '.publication')), []);
  } finally { ctx.db.close(); }
});

test('crash recovery removes only unreferenced verified snapshots from declared artifact directories', async () => {
  const ctx = await setup();
  const stage = path.join(ctx.workspace.scratchDir, 'crash-revision-stage');
  await mkdir(path.join(stage, 'brief'), { recursive: true });
  const source = path.join(stage, 'brief/scope-brief.md');
  const next = '# 崩溃前的新版本';
  await writeFile(source, next);
  const publication = await Publication.prepare(ctx.workspace.artifactsDir, ctx.project.id, 'clarify_scope', [
    { relativePath: 'brief/scope-brief.md', source, target: ctx.oldFile },
  ]);
  await publication.publish(new AbortController().signal);
  const projectRoot = path.join(ctx.root, 'workspace', ctx.project.id);
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const orphanRel = `.revisions/scope_brief/${digest(next)}.txt`;
  const keptRel = `.revisions/scope_brief/${digest('# 已入库旧版')}.txt`;
  const unknownRel = `.revisions/not_declared/${digest('unknown')}.txt`;
  for (const rel of [orphanRel, keptRel, unknownRel]) await mkdir(path.dirname(path.join(projectRoot, rel)), { recursive: true });
  await writeFile(path.join(projectRoot, orphanRel), next);
  await writeFile(path.join(projectRoot, keptRel), '# 已入库旧版');
  await writeFile(path.join(projectRoot, unknownRel), 'unknown');
  ctx.db.raw.prepare(`INSERT INTO artifact_revisions
    (project_id,artifact_id,version,rel_path,content_sha256,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(ctx.project.id, 'scope_brief', 1, 'brief/scope-brief.md',
    digest('# 已入库旧版'), keptRel, '{}', 'coordinator', 'prior', new Date().toISOString());
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor);
  try {
    await runner.recoverPendingPublications();
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
    await assert.rejects(access(path.join(projectRoot, orphanRel)));
    assert.equal(await readFile(path.join(projectRoot, keptRel), 'utf8'), '# 已入库旧版');
    assert.equal(await readFile(path.join(projectRoot, unknownRel), 'utf8'), 'unknown');
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM artifact_revisions').get()!.n, 1);
  } finally { ctx.db.close(); }
});

test('snapshot recovery fails closed on a symlink in a declared directory', async () => {
  const ctx = await setup();
  const projectRoot = path.join(ctx.root, 'workspace', ctx.project.id);
  const digest = createHash('sha256').update('# 旧版本').digest('hex');
  const symlinkPath = path.join(projectRoot, `.revisions/scope_brief/${digest}.txt`);
  await mkdir(path.dirname(symlinkPath), { recursive: true });
  await symlink(ctx.oldFile, symlinkPath);
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor);
  try {
    await assert.rejects(runner.recoverPendingPublications(), /SYMLINK_PATH|ARTIFACT_REVISION_RECOVERY_PATH_INVALID/);
    assert.equal((await lstat(symlinkPath)).isSymbolicLink(), true);
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
  } finally { ctx.db.close(); }
});

test('a different pack runner preserves private snapshots until the pinned runner recovers', async () => {
  const ctx = await setup();
  const projectRoot = path.join(ctx.root, 'workspace', ctx.project.id);
  const content = '# 未入库快照';
  const hash = createHash('sha256').update(content).digest('hex');
  const snapshot = path.join(projectRoot, `.revisions/scope_brief/${hash}.txt`);
  await mkdir(path.dirname(snapshot), { recursive: true });
  await writeFile(snapshot, content);
  const otherPack = await loadCrewPack(path.resolve('crews/mvp-brief-spec-crew'));
  try {
    await new WorkflowRunner(ctx.db, ctx.root, otherPack, ctx.executor).recoverPendingPublications();
    assert.equal(await readFile(snapshot, 'utf8'), content);
    await new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor).recoverPendingPublications();
    await assert.rejects(access(snapshot));
  } finally { ctx.db.close(); }
});

test('formal revisions survive a second publication, ignore identical replay and reject tampered snapshots', async () => {
  const ctx = await setup();
  let scope = '# 第一版';
  const executor: RoleExecutor = { execute: async () => ({ costUsd: .01,
    artifacts: { scope_brief: scope, second_brief: '# 一直不变' } }) };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, executor);
  const route = (version: number) => `/api/projects/${ctx.project.id}/artifacts/scope_brief/revisions/${version}`;
  try {
    assert.equal((await runner.resume(ctx.project.id)).status, 'waiting_gate');
    const first = await readArtifactRevision(ctx.db, ctx.root, ctx.project.id, 'scope_brief', 1);
    assert.equal(first?.content, '# 第一版');
    runner.submitGate(ctx.project.id, 'owner', 'reject');
    scope = '# 第二版';
    assert.equal((await runner.resume(ctx.project.id)).status, 'waiting_gate');
    const second = await readArtifactRevision(ctx.db, ctx.root, ctx.project.id, 'scope_brief', 2);
    assert.equal(second?.content, '# 第二版');
    assert.equal((await readArtifactRevision(ctx.db, ctx.root, ctx.project.id, 'scope_brief', 1))?.content, '# 第一版');
    runner.submitGate(ctx.project.id, 'owner', 'reject');
    assert.equal((await runner.resume(ctx.project.id)).status, 'waiting_gate');
    const counts = ctx.db.raw.prepare('SELECT artifact_id,count(*) AS n FROM artifact_revisions GROUP BY artifact_id ORDER BY artifact_id')
      .all() as Array<{ artifact_id: string; n: number }>;
    assert.deepEqual(counts.map((row) => ({ artifact_id: row.artifact_id, n: row.n })),
      [{ artifact_id: 'scope_brief', n: 2 }, { artifact_id: 'second_brief', n: 1 }]);
    const server = await startConsoleServer({ db: ctx.db, repoRoot: ctx.root, allowedChatIds: new Set(['chat']), port: 0 });
    try {
      const response = await fetch(`${server.address}${route(2)}`);
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { content: string }).content, '# 第二版');
      assert.equal((await fetch(`${server.address}${route(3)}`)).status, 404);
      const secret = '# undeclared private content';
      const secretHash = createHash('sha256').update(secret).digest('hex');
      const secretPath = `.revisions/secret/${secretHash}.txt`;
      await mkdir(path.dirname(path.join(ctx.root, 'workspace', ctx.project.id, secretPath)), { recursive: true });
      await writeFile(path.join(ctx.root, 'workspace', ctx.project.id, secretPath), secret);
      ctx.db.raw.prepare(`INSERT INTO artifact_revisions
        (project_id,artifact_id,version,rel_path,content_sha256,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(ctx.project.id, 'secret', 1, 'private/secret.txt', secretHash,
        secretPath, '{}', 'coordinator', 'test', new Date().toISOString());
      assert.equal((await fetch(`${server.address}/api/projects/${ctx.project.id}/artifacts/secret/revisions/1`)).status, 404);
      ctx.db.raw.prepare(`UPDATE artifact_revisions SET rel_path='private/secret.txt'
        WHERE project_id=? AND artifact_id='scope_brief' AND version=2`).run(ctx.project.id);
      assert.equal((await fetch(`${server.address}${route(2)}`)).status, 409);
      ctx.db.raw.prepare(`UPDATE artifact_revisions SET rel_path='brief/scope-brief.md'
        WHERE project_id=? AND artifact_id='scope_brief' AND version=2`).run(ctx.project.id);
      const row = ctx.db.raw.prepare(`SELECT snapshot_path FROM artifact_revisions
        WHERE project_id=? AND artifact_id='scope_brief' AND version=2`).get(ctx.project.id) as { snapshot_path: string };
      const snapshot = path.join(ctx.root, 'workspace', ctx.project.id, row.snapshot_path);
      await rm(snapshot);
      await symlink(ctx.oldFile, snapshot);
      assert.equal((await fetch(`${server.address}${route(2)}`)).status, 409);
      await rm(snapshot);
      await writeFile(snapshot, '# 损坏');
      assert.equal((await fetch(`${server.address}${route(2)}`)).status, 409);
    } finally { await server.close(); }
    const denied = await startConsoleServer({ db: ctx.db, repoRoot: ctx.root, allowedChatIds: new Set(), port: 0 });
    try { assert.equal((await fetch(`${denied.address}${route(1)}`)).status, 404); }
    finally { await denied.close(); }
  } finally { ctx.db.close(); }
});
