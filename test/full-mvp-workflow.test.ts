import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import type { CardActionEvent, LarkChannel } from '@larksuiteoapi/node-sdk';
import { FeishuGateCards } from '../apps/server/src/gateway/feishu-gate-cards.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { tierAcceptance } from '../apps/server/src/eval/complexity-tiers.js';
import { WorkflowRunner, type BlackBoxProbeRunner, type DeliveryDocSink, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { DockerPreviewManager } from '../apps/server/src/preview/docker-manager.js';
import { ingestBusinessMessage, type InboundGroupMessage } from '../apps/server/src/gateway/feishu-ingress.js';
import type { NodeSandbox } from '../apps/server/src/sandbox/docker-node.js';
import { loadCrewPack, type CrewManifest, type WorkflowDefinition } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { durablePiMockExecutor } from './helpers/offline-pi.js';

const scope = '# 范围确认书\n## 核心目标\n报名页。\n## 输入清单\n自然语言需求。\n## 默认假设\n本地持久化。\n## 明确不做\n不发短信。\n## 验收标准\n重复提交不重复保存。';
const questions = JSON.stringify([{ id: 'delivery', question: '交付形态？', reason: '决定持久化范围。',
  options: [{ key: 'A', label: '静态原型' }, { key: 'B', label: '带后端' }], default_option: 'B' }]);
const spec = '# 契约\n```ts\nconst Input = z.object({name:z.string()})\n```\n```mermaid\nflowchart LR\nA-->B\n```';
const server = "import http from 'node:http';\nexport function createServer(){return http.createServer((_req,res)=>{res.end('ok')})}\n";
const html = '<!doctype html><html><body><h1>报名页</h1></body></html>';
const tests = "import {test} from 'node:test'; import {createServer} from '../app/server.mjs'; test('works',()=>{createServer().close()});";
const doc = '# 交付说明\n## 1. 结论\n五角色交付。\n```mermaid\nflowchart LR\nA-->B\n```\n';
const acceptance = JSON.stringify({ schemaVersion: 1, id: 'fullstack-acceptance', title: '全栈验收清单',
  phases: [{ name: 'initial', requests: [{ id: 'health', description: '健康检查', method: 'GET', path: '/', expect: { status: 200 } }] }] });

async function setup(blockFirstAudit = false, testCount = 8, alwaysBlock = false, probe?: BlackBoxProbeRunner,
  auditHeader?: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-full-mvp-'));
  await mkdir(path.join(root, 'crews'), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), path.join(root, 'crews/mvp-fullstack-crew'), { recursive: true });
  const pack = await loadCrewPack(path.join(root, 'crews/mvp-fullstack-crew'));
  pack.manifest.roles.find((role) => role.id === 'fullstack-builder')!.runtime = 'pi';
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '报名页', demand: '做带后端报名页', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const calls: string[] = [];
  let audits = 0;
  const auditNode = pack.workflow.nodes.find((item) => item.type === 'review')!;
  const auditedPaths = auditNode.validatorConfig?.auditor_verified_real_files?.sourceArtifacts
    ?.map((id) => pack.manifest.artifacts.find((item) => item.id === id)!.path).join('、') ?? '';
  const executor: RoleExecutor = durablePiMockExecutor(db, async ({ node }) => {
    calls.push(node.id);
    const artifacts: Record<string, string> = node.id === 'clarify_scope' ? { scope_brief: scope, clarify_questions: questions }
      : node.id === 'design_contract' ? { system_spec: spec, acceptance_spec: probe ? JSON.stringify(tierAcceptance('medium')) : acceptance }
      : node.id === 'implement_app' ? { app_server: server, app_html: html, app_tests: tests }
      : node.id === 'independent_audit' ? { audit_report: `${auditHeader ?? (alwaysBlock || (blockFirstAudit && audits++ === 0) ? 'VERDICT: BLOCK' : 'VERDICT: PASS')}\n已读取 ${auditedPaths}；沙箱退出码 0。` }
      : { delivery_handbook: doc };
    db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, tool: 'load_skill', status: 'succeeded' });
    for (const [id, content] of Object.entries(artifacts)) db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, artifactId: id,
      tool: 'write_artifact', sha256: createHash('sha256').update(content).digest('hex'), status: 'succeeded' });
    return { artifacts, costUsd: .001 };
  });
  const sandboxCalls: string[] = [];
  const sandbox: NodeSandbox = { runTests: async (dir) => { sandboxCalls.push(dir); return { exitCode: 0, output: `ℹ tests ${testCount}\nℹ pass ${testCount}\nℹ fail 0`, durationMs: 5, image: 'test-image', timedOut: false }; } };
  let docCalls = 0;
  const docSink: DeliveryDocSink = { sync: async (target, id) => {
    docCalls++;
    db.raw.prepare('INSERT OR REPLACE INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver,last_doc_rev_id) VALUES(?,?,?,?,?)')
      .run(target.id, id, 'test-doc', docCalls, docCalls);
    return { docId: 'test-doc', url: 'https://feishu.cn/docx/test-doc', revision: docCalls };
  } };
  const runner = new WorkflowRunner(db, root, pack, executor, undefined, sandbox, docSink, probe);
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
  const preview = new DockerPreviewManager(ctx.db, ctx.root, { run: async (args) => {
    if (args[0] === 'info') return JSON.stringify(args.includes('{{json .Labels}}')
      ? ['crewos.preview.dedicated=true'] : ['name=rootless']);
    if (args[0] === 'container' && args[1] === 'inspect' && args.at(-1) === 'crewos-preview-gateway') {
      return JSON.stringify({ 'crewos.kind': 'preview_gateway' });
    }
    throw new Error('DOCKER_NOT_EXPECTED_BEFORE_SOURCE_CHECK');
  } });
  const sourcePath = path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/app/server.mjs');
  const approvedSource = await readFile(sourcePath, 'utf8');
  await writeFile(sourcePath, `${approvedSource}\n// edited after real owner approval`);
  await assert.rejects(preview.launch(ctx.project.id, ctx.pack), /PREVIEW_APPROVED_SOURCE_CHANGED/);
  await writeFile(sourcePath, approvedSource);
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

test('the same Feishu retry message cannot authorize another paid repair after restart and a second audit failure', async () => {
  const ctx = await setup(false, 8, true);
  await ctx.runner.resume(ctx.project.id);
  ctx.runner.submitGate(ctx.project.id, 'owner', 'approve', { delivery: 'B' });
  assert.equal((await ctx.runner.resume(ctx.project.id)).error_message, 'AUDIT_RETRY_EXHAUSTED');

  const command: InboundGroupMessage = { domain: 'feishu', chatId: 'chat', chatType: 'group',
    messageId: 'om-retry-once', rootId: 'root', senderUnionId: 'owner',
    mentionedBusinessBot: false, text: '/retry' };
  const config = { allowedGroupChats: new Set(['chat']), pack: ctx.pack,
    packHash: ctx.project.pack_hash, runner: ctx.runner };
  const count = (db: CrewDb, kind: string) => (db.raw.prepare(
    'SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind=?').get(ctx.project.id, kind) as { n: number }).n;

  const unauthorized = ingestBusinessMessage(ctx.db, ctx.runner.lanes, config,
    { ...command, messageId: 'om-intruder', senderUnionId: 'intruder' });
  assert.equal(unauthorized.kind, 'slash');
  assert.equal(count(ctx.db, 'retry_command_received'), 0);
  assert.equal(ctx.db.getProject(ctx.project.id)?.status, 'failed');

  const first = ingestBusinessMessage(ctx.db, ctx.runner.lanes, config, command);
  assert.equal(first.kind, 'slash');
  if (first.kind === 'slash') assert.equal(first.resumeProjectId, ctx.project.id);
  assert.equal(ctx.db.getProject(ctx.project.id)?.current_node_id, 'implement_app');
  assert.equal(count(ctx.db, 'retry_command_received'), 1);
  assert.equal(count(ctx.db, 'audit_manual_repair'), 1);
  assert.equal(count(ctx.db, 'project_retry_requested'), 1);

  assert.equal((await ctx.runner.resume(ctx.project.id)).error_message, 'AUDIT_RETRY_EXHAUSTED');
  const spentAfterSecondFailure = ctx.db.getProject(ctx.project.id)!.spent_usd;
  assert.equal(count(ctx.db, 'audit_manual_repair'), 1);
  ctx.db.close();

  const reopened = new CrewDb(path.join(ctx.root, 'data/crewos.sqlite'));
  try {
    const runner = new WorkflowRunner(reopened, ctx.root, ctx.pack,
      { execute: async () => { throw new Error('duplicate must not dispatch'); } });
    const restartedConfig = { ...config, runner };
    const duplicate = ingestBusinessMessage(reopened, runner.lanes, restartedConfig, command);
    assert.equal(duplicate.kind, 'slash');
    if (duplicate.kind === 'slash') {
      assert.match(duplicate.text, /已处理/);
      assert.equal(duplicate.resumeProjectId, undefined);
    }
    assert.equal(reopened.getProject(ctx.project.id)?.status, 'failed');
    assert.equal(reopened.getProject(ctx.project.id)?.spent_usd, spentAfterSecondFailure);
    assert.equal(count(reopened, 'retry_command_received'), 1);
    assert.equal(count(reopened, 'audit_manual_repair'), 1);
    assert.equal(count(reopened, 'project_retry_requested'), 1);

    const newCommand = ingestBusinessMessage(reopened, runner.lanes, restartedConfig,
      { ...command, messageId: 'om-retry-new' });
    assert.equal(newCommand.kind, 'slash');
    if (newCommand.kind === 'slash') assert.equal(newCommand.resumeProjectId, ctx.project.id);
    assert.equal(reopened.getProject(ctx.project.id)?.status, 'queued');
    assert.equal(count(reopened, 'retry_command_received'), 2);
    assert.equal(count(reopened, 'audit_manual_repair'), 2);
    assert.equal(count(reopened, 'project_retry_requested'), 2);
  } finally { reopened.close(); }
});

test('renamed YAML nodes, artifact IDs and paths still pass sandbox, audit and release gates', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-declarative-'));
  const packDir = path.join(root, 'crews/renamed-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), packDir, { recursive: true });
  const manifest = YAML.parse(await readFile(path.join(packDir, 'crew.yaml'), 'utf8')) as CrewManifest;
  const workflow = YAML.parse(await readFile(path.join(packDir, 'workflow.yaml'), 'utf8')) as WorkflowDefinition;
  manifest.id = 'renamed-crew';
  const artifactIds: Record<string, string> = {
    scope_brief: 'scope_note', clarify_questions: 'decisions', system_spec: 'architecture',
    acceptance_spec: 'acceptance_contract',
    app_server: 'backend', app_html: 'frontend', app_tests: 'checks',
    audit_report: 'findings', delivery_handbook: 'guide',
  };
  const nodeIds: Record<string, string> = {
    clarify_scope: 'intake', gate_kickoff: 'scope_gate', design_contract: 'design',
    implement_app: 'build', independent_audit: 'review', compose_delivery_doc: 'document',
    gate_release_accept: 'release_gate', done: 'archived',
  };
  const paths: Record<string, string> = {
    scope_brief: 'brief/renamed-scope.md', clarify_questions: 'brief/renamed-decisions.json',
    system_spec: 'specs/renamed-architecture.md', acceptance_spec: 'specs/renamed-acceptance.json',
    app_server: 'app/renamed-server.mjs',
    app_html: 'app/public/renamed-home.html', app_tests: 'tests/renamed-checks.mjs',
    audit_report: 'audit/renamed-findings.md', delivery_handbook: 'docs/renamed-guide.md',
  };
  for (const item of manifest.artifacts) {
    const old = item.id;
    item.id = artifactIds[old]!;
    item.path = paths[old]!;
  }
  const mapArtifact = (id: string) => artifactIds[id]!;
  workflow.entry = nodeIds[workflow.entry]!;
  for (const node of workflow.nodes) {
    node.id = nodeIds[node.id]!;
    node.outputs = node.outputs?.map(mapArtifact);
    node.dependsOnArtifacts = node.dependsOnArtifacts?.map(mapArtifact);
    for (const key of ['next', 'onPass', 'onFailRetry', 'rejectTarget'] as const) if (node[key]) node[key] = nodeIds[node[key]!]!;
    for (const config of Object.values(node.validatorConfig ?? {})) {
      if (config.artifactId) config.artifactId = mapArtifact(config.artifactId);
      if (config.sourceNodeId) config.sourceNodeId = nodeIds[config.sourceNodeId]!;
      if (config.sourceArtifacts) config.sourceArtifacts = config.sourceArtifacts.map(mapArtifact);
      if (config.testCommand) config.testCommand = ['node', '--test', paths.app_tests!];
    }
    if (node.releaseEvidence) {
      node.releaseEvidence.sourceNodeId = nodeIds[node.releaseEvidence.sourceNodeId]!;
      node.releaseEvidence.auditNodeId = nodeIds[node.releaseEvidence.auditNodeId]!;
      node.releaseEvidence.sourceArtifacts = node.releaseEvidence.sourceArtifacts.map(mapArtifact);
      node.releaseEvidence.auditArtifactId = mapArtifact(node.releaseEvidence.auditArtifactId);
      node.releaseEvidence.documentArtifactId = mapArtifact(node.releaseEvidence.documentArtifactId);
    }
  }
  await writeFile(path.join(packDir, 'crew.yaml'), YAML.stringify(manifest));
  await writeFile(path.join(packDir, 'workflow.yaml'), YAML.stringify(workflow));
  const pack = await loadCrewPack(packDir);
  pack.manifest.roles.find((role) => role.id === 'fullstack-builder')!.runtime = 'pi';
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '通用链路', demand: '交付一个示例工具', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const contents: Record<string, string> = { scope_brief: scope, clarify_questions: questions, system_spec: spec,
    acceptance_spec: acceptance, app_server: server, app_html: html, app_tests: tests, audit_report: `VERDICT: PASS\n已读取 ${paths.app_server}、${paths.app_html}、${paths.app_tests}。`,
    delivery_handbook: doc };
  const executor: RoleExecutor = durablePiMockExecutor(db, async ({ node }) => {
    const artifacts = Object.fromEntries((node.outputs ?? []).map((id) => {
      const original = Object.keys(artifactIds).find((key) => artifactIds[key] === id)!;
      return [id, contents[original]!];
    }));
    for (const [id, content] of Object.entries(artifacts)) db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id,
      artifactId: id, sha256: createHash('sha256').update(content).digest('hex') });
    return { artifacts, costUsd: .001 };
  });
  const commands: Array<readonly string[] | undefined> = [];
  const sandbox: NodeSandbox = { runTests: async (_dir, command) => { commands.push(command); return {
    exitCode: 0, output: 'ℹ tests 8\nℹ pass 8\nℹ fail 0', durationMs: 1, image: 'test', timedOut: false,
  }; } };
  const docSink: DeliveryDocSink = { sync: async (target, id) => {
    db.raw.prepare('INSERT INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver,last_doc_rev_id) VALUES(?,?,?,?,?)')
      .run(target.id, id, 'renamed-doc', 1, 2);
    return { docId: 'renamed-doc', url: 'https://feishu.cn/docx/renamed-doc', revision: 2 };
  } };
  const runner = new WorkflowRunner(db, root, pack, executor, undefined, sandbox, docSink);
  assert.equal((await runner.resume(project.id)).current_node_id, nodeIds.gate_kickoff);
  runner.submitGate(project.id, 'owner', 'approve', { delivery: 'B' });
  assert.equal((await runner.resume(project.id)).current_node_id, nodeIds.gate_release_accept);
  assert.deepEqual(commands, [['node', '--test', paths.app_tests], ['node', '--test', paths.app_tests]]);
  runner.submitGate(project.id, 'owner', 'approve');
  assert.equal((await runner.resume(project.id)).status, 'done');
  assert.match(await readFile(path.join(root, 'workspace', project.id, `artifacts/${paths.audit_report}`), 'utf8'), /VERDICT: PASS/);
  db.close();
});

function resultProbe(blocks: number): BlackBoxProbeRunner {
  return { run: async ({ spec, sourceHash }) => {
    assert.match(sourceHash!, /^v2:[a-f0-9]{64}$/);
    const block = blocks-- > 0;
    return { schemaVersion: 1, specId: spec.id, title: spec.title, verdict: block ? 'failed' : 'passed',
      checks: spec.phases.flatMap(phase => phase.requests.map(r => ({
        id: r.id, description: r.description, phase: phase.name, required: r.required !== false,
        status: block && r.id === 'delete_forbidden' ? 'failed' as const : 'passed' as const,
        reasonCode: block && r.id === 'delete_forbidden' ? 'STATUS_MISMATCH' : 'ACCEPTANCE_CHECK_PASSED',
        observed: { method: r.method, path: r.path, status: 200, durationMs: 1, sample: 'PRIVATE_RESPONSE' },
      }))),
      failedRequired: block ? ['delete_forbidden'] : [],
      app: { entry: 'app/server.mjs', restarts: 1, stdoutTail: 'PRIVATE_LOG' } };
  } };
}

test('a failing external check gates the reviewer, hands off a bound defect, and requires a fresh receipt at release', async t => {
  const ctx = await setup(false, 8, false, resultProbe(1));
  t.after(() => ctx.db.close());
  const id = ctx.project.id;
  await ctx.runner.resume(id);
  ctx.runner.submitGate(id, 'owner', 'approve', { delivery: 'B' });
  assert.equal((await ctx.runner.resume(id)).current_node_id, 'gate_release_accept');
  assert.deepEqual(ctx.calls, ['clarify_scope', 'design_contract', 'implement_app', 'implement_app',
    'independent_audit', 'compose_delivery_doc']);
  const events = ctx.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='blackbox_acceptance_probe' ORDER BY seq").all(id);
  const receipts = events.map(row => JSON.parse(String(row.payload_json)));
  assert.deepEqual(receipts.map(r => r.verdict), ['failed', 'passed']);
  assert.doesNotMatch(JSON.stringify(receipts), /PRIVATE_RESPONSE|PRIVATE_LOG/);
  const block = ctx.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='audit_blocked'").get(id)!;
  const defect = JSON.parse(String(block.payload_json));
  assert.equal(defect.sourceHash, receipts[0].sourceHash);
  assert.equal(defect.specHash, receipts[0].specHash);
  assert.equal(defect.defects[0].id, 'delete_forbidden');
  const specPath = path.join(ctx.root, 'workspace', id, 'artifacts/specs/acceptance.json');
  const original = await readFile(specPath);
  await writeFile(specPath, '{}');
  assert.throws(() => ctx.runner.submitGate(id, 'owner', 'approve'), /RELEASE_ACCEPTANCE_SPEC_CHANGED/);
  await writeFile(specPath, original);
  ctx.db.emitEvent(id, 'blackbox_acceptance_probe', { ...receipts[1], sourceHash: 'stale' });
  assert.throws(() => ctx.runner.submitGate(id, 'owner', 'approve'), /RELEASE_ACCEPTANCE_MISSING/);
  ctx.db.emitEvent(id, 'blackbox_acceptance_probe', receipts[1]);
  ctx.runner.submitGate(id, 'owner', 'approve');
  assert.equal((await ctx.runner.resume(id)).status, 'done');
});

test('black box and model findings share one bounded retry allowance', async t => {
  const ctx = await setup(false, 8, true, resultProbe(2));
  t.after(() => ctx.db.close());
  await ctx.runner.resume(ctx.project.id);
  ctx.runner.submitGate(ctx.project.id, 'owner', 'approve', { delivery: 'B' });
  const result = await ctx.runner.resume(ctx.project.id);
  assert.equal(result.status, 'failed');
  assert.equal(result.error_message, 'AUDIT_RETRY_EXHAUSTED');
  assert.equal(ctx.calls.filter(n => n === 'independent_audit').length, 1);
  assert.equal(ctx.getDocCalls(), 0);
});

test('probe infrastructure failures and empty pass receipts never authorize review or automatic repair', async t => {
  for (const empty of [false, true]) {
    const ctx = await setup(false, 8, false, { run: async input => {
      if (!empty) throw new Error('SECRET_IN_DOCKER_STDERR');
      return { ...await resultProbe(0).run(input), checks: [] };
    } });
    t.after(() => ctx.db.close());
    await ctx.runner.resume(ctx.project.id);
    ctx.runner.submitGate(ctx.project.id, 'owner', 'approve', { delivery: 'B' });
    await assert.rejects(ctx.runner.resume(ctx.project.id), /ACCEPTANCE_PROBE_FAILED|ACCEPTANCE_RECEIPT_INVALID/);
    assert.equal(ctx.db.getProject(ctx.project.id)?.status, 'failed');
    assert.deepEqual(ctx.calls, ['clarify_scope', 'design_contract', 'implement_app']);
    const event = ctx.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='blackbox_acceptance_probe'").get(ctx.project.id)!;
    assert.equal(JSON.parse(String(event.payload_json)).verdict, 'unevaluable');
    assert.doesNotMatch(String(event.payload_json), /SECRET_IN_DOCKER_STDERR/);
  }
});

async function recoveredCards(ctx: Awaited<ReturnType<typeof setup>>) {
  const { db, pack, runner, project } = ctx;
  const cards: object[] = [];
  const channel = {
    on() {}, async connect() {}, async disconnect() {}, async updateCard() {},
    async send(_chat: string, input: { card?: object }) {
      if (input.card) cards.push(input.card);
      return { messageId: 'synthetic-' + cards.length };
    },
  } as unknown as LarkChannel;
  const session = await connectBusinessChannel({ db, runner, lanes: runner.lanes, gateCardsEnabled: true,
    appId: 'synthetic', appSecret: 'fixture-only', domain: 'feishu', channelFactory: () => channel,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash: project.pack_hash } });
  try { await session.drain(); } finally { await session.disconnect(); }
  return cards;
}

function approveRecoveredCard(ctx: Awaited<ReturnType<typeof setup>>, card: object) {
  let value: object | undefined;
  JSON.stringify(card, (_key, item) => {
    if (item?.action === 'crewos_gate' && item.decision === 'approve') value = item;
    return item;
  });
  assert.ok(value);
  const event: CardActionEvent = { chatId: 'chat', messageId: 'synthetic-1', operator: { openId: 'open-owner' },
    action: { tag: 'button', value }, raw: { operator: { union_id: 'owner' } } };
  return new FeishuGateCards(ctx.db, 'synthetic', ctx.root).handle(event, ctx.runner);
}

function useDirectReview(ctx: Awaited<ReturnType<typeof setup>>) {
  const { pack } = ctx;
  const review = pack.workflow.nodes.find(node => node.id === 'independent_audit')!;
  const gate = pack.workflow.nodes.find(node => node.id === 'gate_release_accept')!;
  review.onPass = gate.id;
  pack.workflow.nodes.find(node => node.id === 'compose_delivery_doc')!.next = 'done';
  gate.rejectTarget = review.onFailRetry;
  delete gate.releaseEvidence;
  for (const artifact of pack.manifest.artifacts) artifact.syncFeishuDoc = false;
}

for (const topology of ['direct review', 'release document']) {
  for (const header of ['VERDICT: PASS', 'VERDICT: BLOCK\n```json\n{"p0Defects":[],"p1Defects":[],"p2Suggestions":["改善命名"]}\n```']) {
    test(`Feishu and the workflow agree on ${topology} with ${header.includes('BLOCK') ? 'P2 only' : 'plain pass'}`, async t => {
      const ctx = await setup(false, 8, false, undefined, header);
      const { db, project, runner } = ctx;
      t.after(async () => { db.close(); await rm(ctx.root, { recursive: true, force: true }); });
      if (topology === 'direct review') useDirectReview(ctx);
      await runner.resume(project.id);
      runner.submitGate(project.id, 'owner', 'approve', { delivery: 'B' });
      assert.equal((await runner.resume(project.id)).current_node_id, 'gate_release_accept');
      const cards = await recoveredCards(ctx);
      assert.equal(cards.length, 1);
      assert.match(JSON.stringify(cards), /确认交付/);
      assert.doesNotMatch(JSON.stringify(cards), /请勿批准|证据未齐|缺少文档/);
      if (header.includes('BLOCK')) assert.match(JSON.stringify(cards), /建议/);
      assert.equal(approveRecoveredCard(ctx, cards[0]!).accepted, true);
      assert.equal(approveRecoveredCard(ctx, cards[0]!).accepted, false);
      assert.equal((await runner.resume(project.id)).status, 'done');
    });
  }

  test(`Feishu rejects a historical ${topology} wait whose authenticated PASS report has a severe defect`, async t => {
    const ctx = await setup();
    const { db, project, runner, pack, root } = ctx;
    t.after(async () => { db.close(); await rm(ctx.root, { recursive: true, force: true }); });
    if (topology === 'direct review') useDirectReview(ctx);
    await runner.resume(project.id);
    runner.submitGate(project.id, 'owner', 'approve', { delivery: 'B' });
    assert.equal((await runner.resume(project.id)).current_node_id, 'gate_release_accept');
    // Replay an old wait from before rounds existed. All byte proofs agree
    // so that only the normalized severity can prevent issuing the button.
    const artifact = pack.manifest.artifacts.find(a => a.id === 'audit_report')!;
    const file = path.join(root, 'workspace', project.id, 'artifacts', artifact.path);
    const body = await readFile(file, 'utf8') + (topology === 'direct review' ? '\nP0: 越权' : '\nP1: 契约不符');
    await writeFile(file, body);
    const hash = createHash('sha256').update(body).digest('hex');
    db.raw.prepare('UPDATE artifact_revisions SET content_sha256=? WHERE project_id=? AND artifact_id=?')
      .run(hash, project.id, artifact.id);
    db.raw.prepare('UPDATE projects SET gate_round=0,gate_artifact_sha256=NULL WHERE id=?').run(project.id);
    db.emitEvent(project.id, 'agent_tool_call', { nodeId: 'independent_audit', artifactId: artifact.id, sha256: hash });
    assert.throws(() => runner.submitGate(project.id, 'owner', 'approve'), /AUDIT_NOT_PASSED|REVIEW_NOT_PASSED/);
    assert.equal((await recoveredCards(ctx)).length, 0);
    assert.equal(db.getProject(project.id)?.status, 'waiting_gate');
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM feishu_gate_cards WHERE project_id=?").get(project.id)?.n, 0);
  });
}

test('a release card cannot approve a different reviewed contract even when code, report and document are unchanged', async t => {
  const ctx = await setup();
  const { db, runner, project, pack, root } = ctx;
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  await runner.resume(project.id);
  runner.submitGate(project.id, 'owner', 'approve', { delivery: 'B' });
  await runner.resume(project.id);
  const cards = await recoveredCards(ctx);
  assert.equal(cards.length, 1);
  const item = pack.manifest.artifacts.find(a => a.id === 'system_spec')!;
  const file = path.join(root, 'workspace', project.id, 'artifacts', item.path);
  const changed = await readFile(file, 'utf8') + '\n新增接口';
  await writeFile(file, changed);
  db.raw.prepare(`INSERT INTO artifact_revisions
    SELECT project_id,artifact_id,version+1,rel_path,?,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at
      FROM artifact_revisions WHERE project_id=? AND artifact_id=?`)
    .run(createHash('sha256').update(changed).digest('hex'), project.id, item.id);
  assert.equal(approveRecoveredCard(ctx, cards[0]!).accepted, false);
  assert.equal(db.getProject(project.id)?.status, 'waiting_gate');
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='gate_decision'").get()?.n, 1);
});

test('a static summary cannot bypass a severe report with missing legacy audit checkpoint', async t => {
  const ctx = await setup();
  const { db, runner, project, pack, root } = ctx;
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  await runner.resume(project.id);
  runner.submitGate(project.id, 'owner', 'approve', { delivery: 'B' });
  await runner.resume(project.id);
  const report = pack.manifest.artifacts.find(a => a.id === 'audit_report')!;
  const file = path.join(root, 'workspace', project.id, 'artifacts', report.path);
  const body = 'VERDICT: PASS\nP0: 合成阻塞缺陷';
  await writeFile(file, body);
  db.raw.prepare("DELETE FROM step_checkpoints WHERE node_id='independent_audit'").run();
  db.raw.prepare("DELETE FROM artifact_revisions WHERE artifact_id='audit_report'").run();
  db.raw.prepare("UPDATE projects SET gate_round=0,gate_artifact_sha256=NULL WHERE id=?").run(project.id);
  let sends = 0;
  const remote = { send: async () => { sends++; return { messageId: 'unexpected' }; } } as Pick<LarkChannel, 'send'>;
  await assert.rejects(new FeishuGateCards(db, 'synthetic', root).publish(project.id, pack, '请确认交付',
    remote, { replyTo: 'root', replyInThread: true }), /GATE_CARD_REVIEW_NOT_PASSED/);
  assert.equal(sends, 0);
});
