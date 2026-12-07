import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildExternalRoleContext } from '../apps/server/src/agents/external-role-context.js';
import { PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { WorkflowRunner, type DeliveryDocSink, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { evaluateFunctionalEvidence, readFunctionalEvidence } from '../apps/server/src/eval/functional-baseline.js';
import { ingestBusinessMessage, type InboundGroupMessage, type IngressResult } from '../apps/server/src/gateway/feishu-ingress.js';
import type { NodeSandbox } from '../apps/server/src/sandbox/docker-node.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { durablePiMockExecutor, OfflinePiSession, type PiSessionFactoryInput } from './helpers/offline-pi.js';

const feedback = '范围书缺少 CSV 导出边界，请补写为仅导出本人记录。';
const scopeFirst = '# 范围书\n## 目标\n本地记录应用。\n## 待确认\n导出格式与权限。';
const scopeRevised = '# 范围书\n## 目标\n本地记录应用。\n## 导出边界\nCSV 仅导出本人记录。';
const questions = JSON.stringify([{ id: 'export', question: '导出格式？', reason: '影响接口契约。',
  options: [{ key: 'A', label: 'JSON' }, { key: 'B', label: 'CSV' }], default_option: 'A' }]);
const spec = '# 契约\nCSV 仅导出本人记录。\n```ts\nconst Input = z.object({ owner: z.string() })\n```\n```mermaid\nflowchart LR\nA-->B\n```';
const server = "import http from 'node:http';\nexport function createServer(){return http.createServer((_req,res)=>res.end('ok'))}\n";
const html = '<!doctype html><html><body><h1>个人记录</h1></body></html>';
const tests = "import {test} from 'node:test'; import {createServer} from '../app/server.mjs'; test('works',()=>{createServer().close()});";
const handbook = '# 交付说明\nCSV 仅导出本人记录。\n```mermaid\nflowchart LR\nA-->B\n```';
const acceptance = JSON.stringify({ schemaVersion: 1, id: 'handoff-acceptance', title: '交接验收清单',
  phases: [{ name: 'initial', requests: [{ id: 'health', description: '健康检查', method: 'GET', path: '/', expect: { status: 200 } }] }] });

test('five roles carry a scope rejection through repair, BLOCK, document return and restart without duplicate work', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-f2-handoff-'));
  const packDir = path.join(root, 'crews/mvp-fullstack-crew');
  await mkdir(path.dirname(packDir), { recursive: true });
  await cp(path.resolve('crews/mvp-fullstack-crew'), packDir, { recursive: true });
  const pack = await loadCrewPack(packDir);
  pack.manifest.roles.find((role) => role.id === 'fullstack-builder')!.runtime = 'pi';
  const dbFile = path.join(root, 'data/state.sqlite');
  let db = new CrewDb(dbFile);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const project = db.createProject({ title: '合成个人记录', demand: '交付个人记录 Web 应用', chatId: 'hcn9-fixture',
    rootId: 'root-fixture', ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const calls: string[] = [];
  const contexts: Array<{ nodeId: string; prompt: string }> = [];
  const sandboxSources: string[] = [];
  let audits = 0;
  let docs = 0;
  let docSyncs = 0;
  const sandbox: NodeSandbox = { runTests: async dir => {
    sandboxSources.push(dir);
    return { exitCode: 0, output: 'ℹ tests 8\nℹ pass 8\nℹ fail 0', durationMs: 1, image: 'fixture', timedOut: false };
  } };
  const makeRunner = (current: CrewDb): WorkflowRunner => {
    const executor: RoleExecutor = durablePiMockExecutor(current, async input => {
      const context = await buildExternalRoleContext(current, input);
      calls.push(input.node.id);
      contexts.push({ nodeId: input.node.id, prompt: context.prompt });
      let artifacts: Record<string, string>;
      if (input.node.id === 'clarify_scope') {
        artifacts = { scope_brief: calls.filter(id => id === 'clarify_scope').length === 1 ? scopeFirst : scopeRevised,
          clarify_questions: questions };
      } else if (input.node.id === 'design_contract') {
        assert.match(context.prompt, /CSV 导出边界|CSV 仅导出本人记录/);
        assert.match(context.prompt, /选项=.*"export":"B"/);
        artifacts = { system_spec: spec, acceptance_spec: acceptance };
      } else if (input.node.id === 'implement_app') {
        assert.match(context.prompt, /CSV 仅导出本人记录/);
        artifacts = { app_server: server, app_html: html, app_tests: tests };
      } else if (input.node.id === 'independent_audit') {
        artifacts = { audit_report: `VERDICT: ${audits++ === 0 ? 'BLOCK' : 'PASS'}\n已读取 app/server.mjs、app/public/index.html、tests/server.test.mjs；独立复跑 8/8。` };
      } else {
        artifacts = { delivery_handbook: `${handbook}\n${docs++ ? '## 补充\nCSV 导出指引。' : ''}` };
      }
      context.assertChanged(artifacts);
      for (const [artifactId, content] of Object.entries(artifacts)) current.emitEvent(project.id, 'agent_tool_call', {
        nodeId: input.node.id, roleId: input.node.role, tool: 'write_file', status: 'succeeded', artifactId,
        sha256: createHash('sha256').update(content).digest('hex'),
      });
      return { artifacts, costUsd: .001 };
    });
    const sink: DeliveryDocSink = { sync: async (target, id) => {
      docSyncs++;
      current.raw.prepare(`INSERT INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver,last_doc_rev_id)
        VALUES (?,?,?,?,?) ON CONFLICT(project_id,artifact_id) DO UPDATE SET last_synced_ver=excluded.last_synced_ver,
        last_doc_rev_id=excluded.last_doc_rev_id`).run(target.id, id, 'fixture-doc', docSyncs, docSyncs);
      return { docId: 'fixture-doc', url: 'https://hcn9zwu8a0fz.feishu.cn/docx/fixture-doc', revision: docSyncs };
    } };
    return new WorkflowRunner(current, root, pack, executor, undefined, sandbox, sink);
  };
  let runner = makeRunner(db);
  const message = (id: string, text: string): InboundGroupMessage => ({ domain: 'feishu', chatId: 'hcn9-fixture',
    chatType: 'group', messageId: id, rootId: 'root-fixture', senderUnionId: 'owner', mentionedBusinessBot: false, text });
  const ingest = (id: string, content: string): Extract<IngressResult, { kind: 'slash' }> => {
    const result = ingestBusinessMessage(db, runner.lanes,
      { allowedGroupChats: new Set(['hcn9-fixture']), pack, packHash: project.pack_hash, runner }, message(id, content));
    assert.equal(result.kind, 'slash');
    return result as Extract<IngressResult, { kind: 'slash' }>;
  };
  const count = (kind: string) => Number((db.raw.prepare('SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind=?')
    .get(project.id, kind) as { n: number }).n);

  assert.equal((await runner.resume(project.id)).current_node_id, 'gate_kickoff');
  assert.equal(ingest('om-scope-reject', `/reject ${feedback}`).kind, 'slash');
  assert.equal(db.getProject(project.id)?.current_node_id, 'clarify_scope');
  assert.equal(count('thread_message'), 0, 'slash feedback is only in the gate ledger');

  const coordinator = pack.workflow.nodes.find(node => node.id === 'clarify_scope')!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, coordinator.role!, pack.dir);
  let captured: { factory: PiSessionFactoryInput; prompt: string } | undefined;
  const model = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture-only',
    createSession: async (factory) => new OfflinePiSession(factory, async (_session, prompt) => {
      captured = { factory, prompt };
      throw new Error('CAPTURE_ONLY');
    }) });
  await assert.rejects(model.execute({ project: db.getProject(project.id)!, node: coordinator, workspace, pack,
    idempotencyKey: 'capture-return', signal: new AbortController().signal }), /CAPTURE_ONLY/);
  assert.ok(captured);
  assert.match(captured.prompt, /CSV 导出边界/);
  assert.match(captured.factory.systemPrompt, /gate_kickoff 打回/);
  assert.equal(captured.factory.systemPrompt.includes(feedback), false, 'free text stays outside trusted instructions');
  assert.equal(captured.factory.tools.some(tool => tool.name === 'shell'), false);
  assert.ok(captured.factory.tools.some(tool => tool.name === 'write_file'));
  assert.ok(captured.factory.tools.some(tool => tool.name === 'submit_questions'));

  assert.equal((await runner.resume(project.id)).current_node_id, 'gate_kickoff');
  const returnedScopePrompt = contexts.filter(item => item.nodeId === 'clarify_scope').at(-1)!.prompt;
  assert.match(returnedScopePrompt, /CSV 导出边界/);
  assert.match(returnedScopePrompt, /声明产物 clarify_questions 的现有固定校验要求/);
  assert.match(returnedScopePrompt, /题目字段是 id，选项字段是 key，不可互换/);
  assert.match(returnedScopePrompt, /"default_option":"A"/);
  assert.match(ingest('om-scope-reject', `/reject ${feedback}`).text, /已处理/);
  assert.equal(calls.length, 2);
  const scopePath = path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md');
  await writeFile(scopePath, scopeFirst);
  assert.throws(() => runner.submitGate(project.id, 'owner', 'approve', { export: 'B' }),
    /GATE_ARTIFACT_TAMPERED: scope_brief/);
  assert.match(ingest('om-scope-approve-stale', '/approve export=B').text, /GATE_ARTIFACT_TAMPERED|关口操作失败/);
  assert.equal(db.getProject(project.id)?.status, 'waiting_gate');
  await writeFile(scopePath, scopeRevised);
  assert.equal(ingest('om-scope-approve', '/approve export=B').resumeProjectId, project.id);
  assert.equal((await runner.resume(project.id)).current_node_id, 'gate_release_accept');
  assert.equal(contexts.find(item => item.nodeId === 'design_contract')!.prompt.includes(feedback), false);
  assert.deepEqual(calls, ['clarify_scope', 'clarify_scope', 'design_contract', 'implement_app',
    'independent_audit', 'implement_app', 'independent_audit', 'compose_delivery_doc']);
  assert.equal(sandboxSources.length, 4);
  assert.equal(count('audit_blocked'), 1);
  assert.equal(docSyncs, 1);
  const sourceReceipts = db.raw.prepare(`SELECT kind,json_extract(payload_json,'$.sourceHash') AS source_hash
    FROM project_events WHERE project_id=? AND kind IN ('sandbox_test','audit_sandbox_test') ORDER BY seq`)
    .all(project.id) as Array<{ kind: string; source_hash: string }>;
  assert.equal(new Set(sourceReceipts.map(row => row.source_hash)).size, 1);
  assert.equal(sourceReceipts.length, 4);

  assert.equal(ingest('om-doc-reject', '/reject 补充 CSV 导出指引').resumeProjectId, project.id);
  assert.equal(db.getProject(project.id)?.current_node_id, 'compose_delivery_doc');
  assert.equal((await runner.resume(project.id)).current_node_id, 'gate_release_accept');
  assert.deepEqual(calls.slice(-2), ['compose_delivery_doc', 'compose_delivery_doc']);
  assert.equal(docSyncs, 2);
  const currentDoc = await readFile(path.join(root, 'workspace', project.id, 'artifacts/docs/delivery-handbook.md'));
  const docHash = createHash('sha256').update(currentDoc).digest('hex');
  const delivery = db.raw.prepare(`SELECT content_sha256,status FROM doc_delivery_outbox
    WHERE project_id=? AND artifact_id='delivery_handbook' ORDER BY rowid DESC LIMIT 1`)
    .get(project.id) as { content_sha256: string; status: string };
  assert.deepEqual({ ...delivery }, { content_sha256: docHash, status: 'delivered' });
  assert.equal((db.raw.prepare(`SELECT last_synced_ver FROM feishu_doc_bindings
    WHERE project_id=? AND artifact_id='delivery_handbook'`).get(project.id) as { last_synced_ver: number }).last_synced_ver, 2);
  const spent = db.getProject(project.id)!.spent_usd;
  const bookmarkCount = Number((db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
    .get(project.id) as { n: number }).n);
  db.close();
  db = new CrewDb(dbFile);
  runner = makeRunner(db);
  assert.match(ingest('om-doc-reject', '/reject 补充 CSV 导出指引').text, /已处理/);
  assert.equal((await runner.resume(project.id)).current_node_id, 'gate_release_accept');
  assert.equal(db.getProject(project.id)!.spent_usd, spent);
  assert.equal(Number((db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
    .get(project.id) as { n: number }).n), bookmarkCount);
  assert.equal(docSyncs, 2);
  assert.equal(calls.length, 9);
  assert.equal(ingest('om-doc-approve', '/approve').resumeProjectId, project.id);
  assert.equal((await runner.resume(project.id)).status, 'done');
  assert.equal(ingest('om-doc-approve', '/approve').text, '这条关口指令已处理。');
  assert.equal(db.getProject(project.id)!.spent_usd, spent);
  assert.equal(count('project_done'), 1);
  assert.equal(count('gate_decision'), 4);
  const evidence = readFunctionalEvidence(dbFile, project.id, path.join(root, 'workspace'));
  const run = evaluateFunctionalEvidence(evidence, 'complex');
  assert.deepEqual(run.summary, { passed: 8, failed: 0, unevaluable: 0 }, JSON.stringify(run.cases));
  assert.match(await readFile(path.join(root, 'workspace', project.id, 'artifacts/docs/delivery-handbook.md'), 'utf8'),
    /CSV 导出指引/);
});
