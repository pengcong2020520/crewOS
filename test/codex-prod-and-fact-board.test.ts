import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ChannelDiscussion, DEFAULT_CHAT_MAX_TOKENS, DEFAULT_CHAT_TIMEOUT_MS,
  resolveChatMaxTokens, resolveChatTimeoutMs,
} from '../apps/server/src/agents/channel-discussion.js';
import { populateSandboxStage, resolveCodexMaxRepairTurns, CodexAppServerExecutor } from '../apps/server/src/agents/codex-app-server-executor.js';
import { buildExternalRoleContext } from '../apps/server/src/agents/external-role-context.js';
import { readSharedFactBoard, syncSharedFactBoard } from '../apps/server/src/agents/shared-fact-board.js';
import { parseAuditVerdict } from '../apps/server/src/engine/audit-verdict.js';
import { WorkflowRunner, type BlackBoxProbeRunner } from '../apps/server/src/engine/workflow.js';
import type { AcceptanceRunResult } from '../apps/server/src/eval/delivery-acceptance.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { durablePiMockExecutor } from './helpers/offline-pi.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const acceptance = JSON.stringify({ schemaVersion: 1, id: 'probe-acceptance', title: '黑盒验收清单',
  phases: [{ name: 'initial', requests: [{ id: 'health', description: '健康检查', method: 'GET', path: '/', expect: { status: 200, textIncludes: 'healthy' } }] }] });

async function writeSyntheticPack(root: string): Promise<string> {
  const dir = path.join(root, 'crews', 'fact-board-test-crew');
  await mkdir(path.join(dir, 'roles/auditor/wiki'), { recursive: true });
  await writeFile(path.join(dir, 'roles/auditor/IDENTITY.md'), '# Auditor\nname: 审计官\n');
  await writeFile(path.join(dir, 'roles/auditor/SOUL.md'), '只认证据。');
  await writeFile(path.join(dir, 'roles/auditor/AGENTS.md'), '输出审计报告。');
  await writeFile(path.join(dir, 'roles/auditor/wiki/WIKI.md'), '# Audit\n');
  await writeFile(path.join(dir, 'roles/auditor/wiki/index.md'), '- WIKI.md\n');
  await writeFile(path.join(dir, 'crew.yaml'), `schemaVersion: 1
id: fact-board-test-crew
name: 事实板测试团队
version: 0.1.0
executionMode: active
environmentContract:
  crewosCompat: ">=0.2.0-mvp.1"
  requiredModelCapabilities:
    default: [tool_use]
  requiredMcpTools: []
  sandboxProfile: py-node-calc
budget:
  defaultProjectLimitUsd: 2.0
  defaultStepLimitUsd: 0.5
  warnThresholdRatio: 0.8
roles:
  - id: auditor
    runtime: pi
    skills: []
    readDirs: [inputs, specs]
    writeDirs: [audit]
artifacts:
  - id: acceptance_spec
    path: specs/acceptance.json
  - id: audit_report
    path: audit/audit-verdict.md
`, 'utf8');
  await writeFile(path.join(dir, 'workflow.yaml'), `entry: audit
coordinator: auditor
maxSteps: 2
nodes:
  - id: audit
    type: review
    role: auditor
    outputs: [audit_report]
    validators: [non_empty_outputs, audit_verdict_pass]
    validatorConfig:
      audit_verdict_pass: {artifactId: audit_report}
    maxAutoRetries: 1
    onFailRetry: audit
    next: done
  - id: done
    type: done
`, 'utf8');
  return dir;
}

function createSyntheticProject(db: CrewDb, pack: Awaited<ReturnType<typeof loadCrewPack>>,
  packHash: string, entry = pack.workflow.entry) {
  return db.createProject({ title: '合成审计项目', demand: '交付一个可审计的合成应用', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version, packHash,
    entryNodeId: entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
}

async function writeArtifact(root: string, projectId: string, relativePath: string, content: string) {
  const target = path.join(root, 'workspace', projectId, 'artifacts', relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return target;
}

function verdictReport(verdict: 'PASS' | 'BLOCK', metadata: Record<string, unknown>): string {
  return `VERDICT: ${verdict}\n审计正文。\n\`\`\`json\n${JSON.stringify(metadata)}\n\`\`\`\n`;
}

test('SharedFactBoard records decisions, ready sources, active P0/P1 defects and artifacts, and feeds Pi and Codex role prompts', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-fact-board-'));
  const dir = path.join(root, 'crews/mvp-fullstack-crew');
  await cp(path.resolve('crews/mvp-fullstack-crew'), dir, { recursive: true });
  const pack = await loadCrewPack(dir);
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const project = db.createProject({ title: '事实板', demand: '共享事实板夹具', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  for (const artifact of pack.manifest.artifacts) {
    await writeArtifact(root, project.id, artifact.path, artifact.id === 'clarify_questions' ? '[]' : `# ${artifact.id}`);
  }
  db.emitEvent(project.id, 'gate_decision', { nodeId: 'gate_kickoff', actorId: 'owner', decision: 'approve',
    answers: { scope: 'approved-scope' } });
  db.raw.prepare(`INSERT INTO media_parse_cache
    (cache_key,file_sha256,parser_id,parser_version,contract_version,mime_type,parsed_json,parsed_markdown,last_hit_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run('cache_demo', 'a'.repeat(64), 'fixture', '1', '1', 'text/markdown',
    '{}', '需求附件摘要', new Date().toISOString(), new Date().toISOString());
  db.raw.prepare(`INSERT INTO source_ledger
    (source_id,project_id,kind,locator,content_sha256,snapshot_path,fetched_at,original_name,detected_mime,cache_key,status)
    VALUES (?,?,?,?,?,?,?,?,?,?,'ready')`).run('src_demo', project.id, 'file', 'uploads/demo.md',
    'a'.repeat(64), 'workspace/source/demo.md', new Date().toISOString(), '需求附件.md', 'text/markdown', 'cache_demo');
  db.emitEvent(project.id, 'audit_blocked', { nodeId: 'independent_audit', defects: [
    { id: 'P0-1', severity: 'P0', summary: '未授权删除仍可执行', path: 'app/server.mjs' },
    { id: 'P1-1', severity: 'P1', summary: '契约缺少 404 断言' },
    { id: 'P2-1', severity: 'P2', summary: '命名建议' },
  ], summary: '阻断' });
  const content = '# 契约已发布';
  await writeArtifact(root, project.id, 'specs/system-contract.md', content);
  db.raw.prepare(`INSERT INTO artifact_revisions
    (project_id,artifact_id,version,rel_path,content_sha256,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(project.id, 'system_spec', 1, 'specs/system-contract.md', sha(content),
    '.revisions/system_spec/v1', '{}', 'spec-architect', 'workflow:design_contract', new Date().toISOString());

  const board = await syncSharedFactBoard(db, root, project.id, pack);
  const stored = await readSharedFactBoard(root, project.id);
  assert.equal(stored?.approvedDecisions[0]?.answers.scope, 'approved-scope');
  assert.equal(stored?.sourceIndex[0]?.sourceId, 'src_demo');
  assert.deepEqual(stored?.activeDefects.map((defect) => defect.id), ['P0-1', 'P1-1']);
  assert.equal(stored?.artifactManifest.find((item) => item.id === 'system_spec')?.bytes, Buffer.byteLength(content));
  assert.equal(board.blackBoxProbe, undefined);

  for (const [nodeId, roleRuntime] of [['design_contract', 'pi'], ['implement_app', 'codex']] as const) {
    const node = pack.workflow.nodes.find((item) => item.id === nodeId)!;
    const role = pack.manifest.roles.find((item) => item.id === node.role)!;
    role.runtime = roleRuntime;
    const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
    const context = await buildExternalRoleContext(db, { project: db.getProject(project.id)!, node, workspace, pack,
      idempotencyKey: `fact-board:${nodeId}`, signal: new AbortController().signal });
    assert.match(context.prompt, /共享事实板/);
    assert.match(context.prompt, /approved-scope/);
    assert.match(context.prompt, /需求附件\.md/);
    assert.match(context.prompt, /未授权删除仍可执行/);
    assert.match(context.prompt, /specs\/system-contract\.md@r1/);
  }
});

test('Codex production defaults align repair turns, draft-restart mode and export the configurable repair budget', () => {
  assert.equal(resolveCodexMaxRepairTurns(undefined, {}), 4);
  assert.equal(resolveCodexMaxRepairTurns(undefined, { CREWOS_CODEX_MAX_REPAIR_TURNS: '7' }), 7);
  assert.equal(resolveCodexMaxRepairTurns(2, { CREWOS_CODEX_MAX_REPAIR_TURNS: '7' }), 2);
  assert.throws(() => resolveCodexMaxRepairTurns(undefined, { CREWOS_CODEX_MAX_REPAIR_TURNS: '-1' }),
    /CODEX_MAX_REPAIR_TURNS_INVALID/);

  const root = path.join(tmpdir(), `crewos-codex-config-${process.pid}-${Date.now()}`);
  const db = new CrewDb(path.join(root, 'state.sqlite'));
  try {
    const executor = new CodexAppServerExecutor(db, { maxRepairTurns: 4 });
    assert.equal(executor.budgetRestartMode, 'new-attempt-with-draft');
  } finally {
    db.close();
    void rm(root, { recursive: true, force: true });
  }
});

test('severity-gated audit converges P2-only recommendations to PASS and records eval_candidates for P0/P1 blocks', async t => {
  assert.equal(parseAuditVerdict(verdictReport('BLOCK', { p0Defects: [], p1Defects: [], p2Suggestions: ['样式建议'] }))
    .effectiveVerdict, 'PASS');
  const p0 = parseAuditVerdict(verdictReport('BLOCK', { p0Defects: [{ summary: '越权删除' }], p1Defects: [], p2Suggestions: [] }));
  assert.equal(p0.effectiveVerdict, 'BLOCK');
  assert.equal(p0.p0Defects.length, 1);

  const root = await mkdtemp(path.join(tmpdir(), 'crewos-severity-'));
  const packDir = await writeSyntheticPack(root);
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const project = createSyntheticProject(db, pack, await hashPack(packDir));
  await writeArtifact(root, project.id, 'specs/acceptance.json', acceptance);
  const executor = durablePiMockExecutor(db, async () => ({
    artifacts: { audit_report: verdictReport('BLOCK', {
      p0Defects: [{ id: 'P0-1', summary: '未认证删除可执行', path: 'app/server.mjs', reproduction: 'DELETE /items/1' }],
      p1Defects: [], p2Suggestions: [],
    }) }, costUsd: .001,
  }));
  const runner = new WorkflowRunner(db, root, pack, executor);
  assert.equal((await runner.resume(project.id)).status, 'failed');
  const candidates = db.listEvalCandidates(project.id);
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every((candidate) => candidate.trigger_kind === 'audit_block'));
  assert.equal(candidates[0]?.trigger_kind, 'audit_block');
  assert.match(candidates[0]?.bad_output_excerpt ?? '', /未认证删除可执行/);
  assert.match(candidates[0]?.human_reject_reason ?? '', /P0/);

  const convergeRoot = await mkdtemp(path.join(tmpdir(), 'crewos-converge-'));
  const convergePackDir = await writeSyntheticPack(convergeRoot);
  const convergePack = await loadCrewPack(convergePackDir);
  const convergeDb = new CrewDb(path.join(convergeRoot, 'data/state.sqlite'));
  t.after(async () => { convergeDb.close(); await rm(convergeRoot, { recursive: true, force: true }); });
  const convergeProject = createSyntheticProject(convergeDb, convergePack, await hashPack(convergePackDir));
  await writeArtifact(convergeRoot, convergeProject.id, 'specs/acceptance.json', acceptance);
  const convergeRunner = new WorkflowRunner(convergeDb, convergeRoot, convergePack, durablePiMockExecutor(convergeDb,
    async () => ({ artifacts: { audit_report: verdictReport('BLOCK', {
      p0Defects: [], p1Defects: [], p2Suggestions: ['仅风格建议'],
    }) }, costUsd: .001 })));
  assert.equal((await convergeRunner.resume(convergeProject.id)).status, 'done');
  assert.equal(convergeDb.listEvalCandidates(convergeProject.id).length, 0);
  assert.equal(convergeDb.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_p2_converged'")
    .get(convergeProject.id)!.n, 1);
});

test('pre-audit black-box acceptance probe persists objective evidence and feeds the review fact board', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-probe-'));
  const packDir = await writeSyntheticPack(root);
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const project = createSyntheticProject(db, pack, await hashPack(packDir));
  await writeArtifact(root, project.id, 'specs/acceptance.json', acceptance);
  const probe: BlackBoxProbeRunner = {
    run: async () => ({
      schemaVersion: 1, specId: 'probe-acceptance', title: '黑盒验收清单', verdict: 'failed',
      failedRequired: ['delete_without_auth'], app: { entry: 'app/server.mjs', restarts: 1, stdoutTail: '' },
      checks: [{ id: 'delete_without_auth', phase: 'initial', description: '未授权删除必须拒绝', required: true,
        status: 'failed', reasonCode: 'STATUS_MISMATCH',
        observed: { method: 'DELETE', path: '/items/1', status: 200, durationMs: 3 } }],
    } satisfies AcceptanceRunResult),
  };
  let calls = 0;
  const runner = new WorkflowRunner(db, root, pack, { execute: async () => { calls++; throw new Error('unexpected'); } },
    undefined, undefined, undefined, probe);
  assert.equal((await runner.resume(project.id)).status, 'failed');
  assert.equal(calls, 0);
  const event = JSON.parse((db.raw.prepare(`SELECT payload_json FROM project_events
    WHERE project_id=? AND kind='blackbox_acceptance_probe'`).get(project.id) as { payload_json: string }).payload_json) as
    { verdict: string; failedRequired: string[] };
  assert.equal(event.verdict, 'failed');
  assert.deepEqual(event.failedRequired, ['delete_without_auth']);
  const board = await readSharedFactBoard(root, project.id);
  assert.equal(board?.blackBoxProbe?.verdict, 'failed');
  const node = pack.workflow.nodes.find((item) => item.id === 'audit')!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  const context = await buildExternalRoleContext(db, { project: db.getProject(project.id)!, node, workspace, pack,
    idempotencyKey: 'probe-context', signal: new AbortController().signal });
  assert.match(context.prompt, /blackBoxProbe.*verdict=failed/s);
  assert.match(context.prompt, /delete_without_auth/);
});

test('ChannelDiscussion and RoleDiscussion share configurable timeout and output-token defaults from the environment', async t => {
  assert.equal(DEFAULT_CHAT_TIMEOUT_MS, 60_000);
  assert.equal(DEFAULT_CHAT_MAX_TOKENS, 1200);
  assert.equal(resolveChatTimeoutMs(undefined, { CREWOS_CHAT_TIMEOUT_MS: '9000' }), 9000);
  assert.equal(resolveChatMaxTokens(undefined, { CREWOS_CHAT_MAX_TOKENS: '2048' }), 2048);
  assert.throws(() => resolveChatTimeoutMs(undefined, { CREWOS_CHAT_TIMEOUT_MS: '0' }), /CHANNEL_CHAT_LIMIT_INVALID/);

  const root = await mkdtemp(path.join(tmpdir(), 'crewos-chat-env-'));
  const db = new CrewDb(path.join(root, 'state.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const pack = await loadCrewPack(path.resolve('crews/mvp-brief-spec-crew'));
  let observed: { timeoutMs?: number; maxOutputTokens?: number } = {};
  const chat = new ChannelDiscussion(db, {
    baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'synthetic', model: 'gpt-6-luna',
    env: { CREWOS_CHAT_TIMEOUT_MS: '1234', CREWOS_CHAT_MAX_TOKENS: '4321' },
    execute: async (_profile, _turns, options) => {
      observed = { timeoutMs: options.timeoutMs, maxOutputTokens: options.maxOutputTokens };
      return { text: '答复', inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
        usageKnown: true, model: 'gpt-6-luna', estimatedCostUsd: .0001 };
    },
  });
  assert.equal(await chat.ask({ chatId: 'env-chat', actorUnionId: 'actor', messageId: 'env-msg', text: '你好', pack }), '答复');
  assert.deepEqual(observed, { timeoutMs: 1234, maxOutputTokens: 4321 });
});

test('populateSandboxStage sets 0755/0644 modes for unprivileged DockerNodeSandbox reads while parent stageDir stays 0700', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-codex-stage-perm-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const sandboxStageDir = path.join(root, 'sandbox-work');
  const declaredOutputs = [
    { id: 'app_server', path: 'app/server.mjs' },
    { id: 'app_html', path: 'app/public/index.html' },
    { id: 'app_tests', path: 'tests/server.test.mjs' },
  ];
  await populateSandboxStage(sandboxStageDir, declaredOutputs, {
    app_server: 'export const ok = true;\n',
    app_html: '<!doctype html><title>ok</title>\n',
    app_tests: 'import test from "node:test"; test("ok", () => {});\n',
  });
  if (process.platform !== 'win32') {
    assert.equal((await stat(sandboxStageDir)).mode & 0o777, 0o755);
    assert.equal((await stat(path.join(sandboxStageDir, 'app'))).mode & 0o777, 0o755);
    assert.equal((await stat(path.join(sandboxStageDir, 'app', 'public'))).mode & 0o777, 0o755);
    assert.equal((await stat(path.join(sandboxStageDir, 'tests'))).mode & 0o777, 0o755);
    assert.equal((await stat(path.join(sandboxStageDir, 'app', 'server.mjs'))).mode & 0o777, 0o644);
    assert.equal((await stat(path.join(sandboxStageDir, 'app', 'public', 'index.html'))).mode & 0o777, 0o644);
    assert.equal((await stat(path.join(sandboxStageDir, 'tests', 'server.test.mjs'))).mode & 0o777, 0o644);
  }
});
