import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type DeliveryDocSink, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import type { NodeSandbox } from '../apps/server/src/sandbox/docker-node.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const scope = '# 范围确认书\n## 核心目标\n报名页。\n## 输入清单\n自然语言需求。\n## 默认假设\n本地持久化。\n## 明确不做\n不发短信。\n## 验收标准\n重复提交不重复保存。';
const questions = JSON.stringify([{ id: 'delivery', question: '交付形态？', reason: '决定持久化范围。',
  options: [{ key: 'A', label: '静态原型' }, { key: 'B', label: '带后端' }], default_option: 'B' }]);
const spec = '# 契约\n```ts\nconst Input = z.object({name:z.string()})\n```\n```mermaid\nflowchart LR\nA-->B\n```';
const server = "import http from 'node:http';\nexport function createServer(){return http.createServer((_req,res)=>{res.end('ok')})}\n";
const html = '<!doctype html><html><body><h1>报名页</h1></body></html>';
const tests = "import {test} from 'node:test'; import {createServer} from '../app/server.mjs'; test('works',()=>{createServer().close()});";
const doc = '# 交付说明\n## 1. 结论\n五角色交付。\n```mermaid\nflowchart LR\nA-->B\n```\n';

async function setup(blockFirstAudit = false, testCount = 8, alwaysBlock = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-full-mvp-'));
  await mkdir(path.join(root, 'crews'), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), path.join(root, 'crews/mvp-fullstack-crew'), { recursive: true });
  const pack = await loadCrewPack(path.join(root, 'crews/mvp-fullstack-crew'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '报名页', demand: '做带后端报名页', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const calls: string[] = [];
  let audits = 0;
  const executor: RoleExecutor = { execute: async ({ node }) => {
    calls.push(node.id);
    const artifacts: Record<string, string> = node.id === 'clarify_scope' ? { scope_brief: scope, clarify_questions: questions }
      : node.id === 'design_contract' ? { system_spec: spec }
      : node.id === 'implement_app' ? { app_server: server, app_html: html, app_tests: tests }
      : node.id === 'independent_audit' ? { audit_report: `VERDICT: ${alwaysBlock || (blockFirstAudit && audits++ === 0) ? 'BLOCK' : 'PASS'}\n已读取 app/server.mjs 与 tests/server.test.mjs；沙箱退出码 0。` }
      : { delivery_handbook: doc };
    db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, tool: 'load_skill', status: 'succeeded' });
    for (const [id, content] of Object.entries(artifacts)) db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, artifactId: id,
      tool: 'write_artifact', sha256: createHash('sha256').update(content).digest('hex'), status: 'succeeded' });
    return { artifacts, costUsd: .001 };
  } };
  const sandboxCalls: string[] = [];
  const sandbox: NodeSandbox = { runTests: async (dir) => { sandboxCalls.push(dir); return { exitCode: 0, output: `ℹ tests ${testCount}\nℹ pass ${testCount}\nℹ fail 0`, durationMs: 5, image: 'test-image', timedOut: false }; } };
  let docCalls = 0;
  const docSink: DeliveryDocSink = { sync: async (target, id) => {
    docCalls++;
    db.raw.prepare('INSERT OR REPLACE INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver,last_doc_rev_id) VALUES(?,?,?,?,?)')
      .run(target.id, id, 'test-doc', docCalls, docCalls);
    return { docId: 'test-doc', url: 'https://feishu.cn/docx/test-doc', revision: docCalls };
  } };
  const runner = new WorkflowRunner(db, root, pack, executor, undefined, sandbox, docSink);
  return { root, pack, db, project, runner, calls, sandboxCalls, getDocCalls: () => docCalls };
}

test('five roles deliver real files through sandbox, audit, document and two owner gates', async () => {
  const ctx = await setup();
  assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate_kickoff');
  assert.throws(() => ctx.runner.submitGate(ctx.project.id, 'owner', 'approve'), /GATE_ANSWERS_REQUIRED/);
  ctx.runner.submitGate(ctx.project.id, 'owner', 'approve', { delivery: 'B' });
  assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate_release_accept');
  assert.deepEqual(ctx.calls, ['clarify_scope', 'design_contract', 'implement_app', 'independent_audit', 'compose_delivery_doc']);
  assert.equal(ctx.sandboxCalls.length, 2);
  assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_sandbox_test'").get(ctx.project.id)!.n, 1);
  assert.equal(ctx.getDocCalls(), 1);
  assert.match(await readFile(path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/app/server.mjs'), 'utf8'), /createServer/);
  assert.throws(() => ctx.runner.submitGate(ctx.project.id, 'intruder', 'approve'), /GATE_FORBIDDEN/);
  ctx.runner.submitGate(ctx.project.id, 'owner', 'approve');
  assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'done');
  assert.equal(ctx.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(ctx.project.id)!.n, 5);
  ctx.db.close();
  const restarted = new CrewDb(path.join(ctx.root, 'data/crewos.sqlite'));
  const runner = new WorkflowRunner(restarted, ctx.root, ctx.pack, { execute: async () => { throw new Error('must not run'); } });
  assert.equal((await runner.resume(ctx.project.id)).status, 'done');
  restarted.close();
});

test('a BLOCK audit returns to builder, reruns code and only then allows the final gate', async () => {
  const ctx = await setup(true);
  await ctx.runner.resume(ctx.project.id);
  ctx.runner.submitGate(ctx.project.id, 'owner', 'approve', { delivery: 'B' });
  assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate_release_accept');
  assert.deepEqual(ctx.calls.filter((call) => call === 'implement_app'), ['implement_app', 'implement_app']);
  assert.deepEqual(ctx.calls.filter((call) => call === 'independent_audit'), ['independent_audit', 'independent_audit']);
  assert.equal(ctx.sandboxCalls.length, 4);
  assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_blocked'").get(ctx.project.id)!.n, 1);
  ctx.runner.submitGate(ctx.project.id, 'owner', 'approve');
  assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'done');
  ctx.db.close();
});

test('a single passing test cannot publish the full-stack artifact', async () => {
  const ctx = await setup(false, 1);
  await ctx.runner.resume(ctx.project.id);
  ctx.runner.submitGate(ctx.project.id, 'owner', 'approve', { delivery: 'B' });
  await assert.rejects(ctx.runner.resume(ctx.project.id), /SANDBOX_COVERAGE_INSUFFICIENT/);
  assert.equal(ctx.db.getProject(ctx.project.id)?.current_node_id, 'implement_app');
  assert.equal(ctx.db.getProject(ctx.project.id)?.status, 'failed');
  ctx.db.close();
});

test('audit exhaustion stops automatic repair until the owner explicitly retries', async () => {
  const ctx = await setup(false, 8, true);
  await ctx.runner.resume(ctx.project.id);
  ctx.runner.submitGate(ctx.project.id, 'owner', 'approve', { delivery: 'B' });
  assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'failed');
  assert.equal(ctx.db.getProject(ctx.project.id)?.error_message, 'AUDIT_RETRY_EXHAUSTED');
  assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_blocked'").get(ctx.project.id)!.n, 2);
  assert.throws(() => ctx.runner.retryFailed(ctx.project.id, 'intruder'), /RETRY_FORBIDDEN/);
  assert.equal(ctx.runner.retryFailed(ctx.project.id, 'owner').current_node_id, 'implement_app');
  assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_manual_repair'").get(ctx.project.id)!.n, 1);
  assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'failed');
  assert.equal(ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_blocked'").get(ctx.project.id)!.n, 4);
  ctx.db.close();
});
