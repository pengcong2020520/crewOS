import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type DeliveryDocSink, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { Publication, publicationCommitKey } from '../apps/server/src/engine/artifact-publication.js';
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

test('failed document sync rolls back existing files and retry publishes a complete version', async () => {
  const ctx = await setup();
  ctx.pack.manifest.artifacts[0]!.syncFeishuDoc = true;
  let calls = 0;
  const sink: DeliveryDocSink = { sync: async () => {
    if (++calls === 1) throw new Error('DOC_TEMPORARY_FAILURE');
    return { docId: 'test-doc', url: 'https://feishu.cn/docx/test-doc', revision: 1 };
  } };
  const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, ctx.executor, undefined, undefined, sink);
  try {
    await assert.rejects(runner.resume(ctx.project.id), /DOC_TEMPORARY_FAILURE/);
    assert.equal(ctx.db.getProject(ctx.project.id)?.status, 'failed');
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
    await assert.rejects(access(ctx.newFile));
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
    runner.retryFailed(ctx.project.id, 'owner');
    assert.equal((await runner.resume(ctx.project.id)).status, 'waiting_gate');
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 新版本');
    assert.equal(await readFile(ctx.newFile, 'utf8'), '# 第二份新文件');
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 1);
    assert.equal(calls, 2);
  } finally { ctx.db.close(); }
});

test('stop during the first document sync prevents the next sync and rolls back local files', async () => {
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
    assert.equal(await readFile(ctx.oldFile, 'utf8'), '# 旧版本');
    await assert.rejects(access(ctx.newFile));
    assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
    assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='feishu_doc_synced'").get()!.n, 0);
  } finally { release(); ctx.db.close(); }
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
