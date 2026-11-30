import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { ModelToolExecutor } from '../apps/server/src/agents/model-tool-executor.js';
import { RoleToolWorkspace } from '../apps/server/src/agents/role-tool-workspace.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { generatedPackFiles, proposalSamples } from '../apps/server/src/ops/forge-generator.js';
import type { ForgeProposal } from '../apps/server/src/ops/crew-forge.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const goal = '为合成活动交付范围说明、执行方案和独立审阅';
const proposal: ForgeProposal = {
  source: { kind: 'goal', locator: '管理员目标', revision: '1',
    contentSha256: createHash('sha256').update(goal).digest('hex') },
  roles: [
    { id: 'coordinator', purpose: '收敛范围', duty: 'coordinate', skills: ['scope'], wikiTopics: ['边界'] },
    { id: 'builder', purpose: '编写执行方案', duty: 'produce', skills: ['build'], wikiTopics: ['步骤'] },
    { id: 'auditor', purpose: '独立审阅', duty: 'audit', skills: ['review'], wikiTopics: ['验收'] },
  ],
  workflow: { nodes: ['scope', 'gate', 'build', 'audit', 'done'], humanGates: ['gate'] },
  environmentContract: { crewosCompat: '>=0.2.0-mvp.1 <0.3.0-0', requiredModelCapabilities: { default: ['tool_use'] },
    requiredMcpTools: [], sandboxProfile: 'py-node-calc' },
};

const scope = '# 范围说明\n仅审阅合成活动的文档设计；尚未实际演练。';
const build = '# 执行方案\n依据范围说明编写合成步骤；尚无执行记录。';
const pass = 'VERDICT: PASS\n仅文档设计通过：范围说明与执行方案一致。活动未执行，实际效果未验证。';
const block = 'VERDICT: BLOCK\n请求验收活动执行，但缺少实际运行记录；文档方案不能证明演练已完成。';

async function setup(verdict: 'pass' | 'block', twoGates = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-workflow-'));
  const packDir = path.join(root, 'crews', 'generated-review-team');
  const spec = twoGates ? { ...proposal,
    workflow: { nodes: ['scope', 'gate', 'build', 'release_gate', 'audit', 'done'],
      humanGates: ['gate', 'release_gate'] } } : proposal;
  for (const [relative, content] of Object.entries(generatedPackFiles('generated-review-team', goal, spec))) {
    const file = path.join(packDir, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '合成文档审阅', demand: verdict === 'pass'
    ? '只审阅范围说明与方案设计质量；尚未执行活动，不要求实际效果验收。'
    : '验收活动实际执行结果；不能以方案文本代替运行记录。',
    chatId: 'local-chat', rootId: 'local-root', ownerId: 'local-owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2, stepLimitUsd: 0.4 });
  const auditPrompts: string[] = [];
  const rolePrompts: Record<string, string[]> = {};
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { system: string; messages: Array<{ role: string; content: unknown }> };
    const node = request.system.match(/当前正式节点是 ([a-z_-]+)/)?.[1];
    assert.ok(node && ['scope', 'build', 'audit'].includes(node));
    (rolePrompts[node] ??= []).push(String(request.messages[0]?.content));
    const toolResults = request.messages.filter((message) => message.role === 'user' && Array.isArray(message.content))
      .flatMap((message) => message.content as Array<{ type: string; content?: string }>).filter((item) => item.type === 'tool_result');
    if (node === 'audit') {
      auditPrompts.push(String(request.messages[0]?.content));
      assert.match(String(request.messages[0]?.content), /result_scope/);
      assert.match(String(request.messages[0]?.content), /result_build/);
    }
    const actions = node === 'scope'
      ? [{ name: 'load_skill', input: { skill: 'scope' } },
        { name: 'write_file', input: { scope: 'output', artifact_id: 'result_scope', content: scope } }]
      : node === 'build'
      ? [{ name: 'load_skill', input: { skill: 'build' } },
        { name: 'read_file', input: { scope: 'input', artifact_id: 'result_scope' } },
        { name: 'write_file', input: { scope: 'output', artifact_id: 'result_build', content: build } }]
      : [{ name: 'load_skill', input: { skill: 'review' } },
        { name: 'read_file', input: { scope: 'input', artifact_id: 'result_scope' } },
        { name: 'read_file', input: { scope: 'input', artifact_id: 'result_build' } },
        { name: 'write_file', input: { scope: 'output', artifact_id: 'result_audit', content: verdict === 'pass' ? pass : block } }];
    const next = actions[toolResults.length];
    return new Response(JSON.stringify({ model: 'synthetic-tool-model', stop_reason: next ? 'tool_use' : 'end_turn',
      content: next ? [{ type: 'tool_use', id: `tool-${node}-${toolResults.length}`, ...next }]
        : [{ type: 'text', text: 'done' }], usage: { cost: 0.001, input_tokens: 10, output_tokens: 20 } }),
    { status: 200 });
  }) as typeof fetch;
  const runner = new WorkflowRunner(db, root, pack, new ModelToolExecutor(db,
    { baseUrl: 'https://model.test', apiKey: 'synthetic', model: 'synthetic-tool-model', fetchImpl }));
  return { root, pack, db, project, runner, auditPrompts, rolePrompts };
}

test('generated auditor reads both scope and build, and can pass document design without claiming execution', async () => {
  const ctx = await setup('pass');
  try {
    const auditNode = ctx.pack.workflow.nodes.find((node) => node.id === 'audit')!;
    assert.deepEqual(auditNode.dependsOnArtifacts, ['result_scope', 'result_build']);
    assert.match(auditNode.instructions!, /文档\/方案设计通过只证明文档质量/);
    const skill = await readFile(path.join(ctx.pack.dir, 'roles/auditor/skills/review/SKILL.md'), 'utf8');
    assert.match(skill, /若用户只要求文档或方案设计验收/);
    assert.match(proposalSamples(goal, proposal)[0].demand, /不代表活动已执行/);
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'waiting_gate');
    assert.throws(() => ctx.runner.submitGate(ctx.project.id, 'other-owner', 'approve'), /GATE_FORBIDDEN/);
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'done');
    assert.match(ctx.rolePrompts.build![0]!, /已在人工关口 gate 批准继续执行/);
    assert.match(ctx.rolePrompts.audit![0]!, /已在人工关口 gate 批准继续执行/);
    assert.doesNotMatch(ctx.rolePrompts.build![0]!, /确认的选项：\{\}/);
    assert.ok(ctx.auditPrompts.length >= 4);
    assert.match(await readFile(path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/outputs/audit.md'), 'utf8'),
      /^VERDICT: PASS.*活动未执行/s);
    const auditReads = ctx.db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call'
      AND json_extract(payload_json,'$.nodeId')='audit' AND json_extract(payload_json,'$.tool')='read_file'
      AND json_extract(payload_json,'$.status')='succeeded'`).get(ctx.project.id) as { n: number };
    assert.equal(auditReads.n, 2);
    const workspace = await prepareRoleWorkspace(ctx.root, ctx.pack.manifest.id, ctx.project.id, 'auditor', ctx.pack.dir);
    const toolWorkspace = new RoleToolWorkspace(workspace, ctx.pack, auditNode);
    await assert.rejects(toolWorkspace.readInput('result_audit'), /TOOL_INPUT_NOT_DECLARED/);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('latest gate rejection removes an older approval from model context', async () => {
  const ctx = await setup('pass');
  try {
    ctx.db.emitEvent(ctx.project.id, 'gate_decision', { nodeId: 'gate', decision: 'approve', answers: { scope: 'A' } });
    ctx.db.emitEvent(ctx.project.id, 'gate_decision', { nodeId: 'gate', decision: 'reject', answers: {} });
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'waiting_gate');
    assert.doesNotMatch(ctx.rolePrompts.scope![0]!, /已在人工关口 gate 批准继续执行|scope.*A/);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('two gates keep earlier approval for a returned builder and bind audit to the later approval', async () => {
  const ctx = await setup('pass', true);
  try {
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'reject');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    assert.equal(ctx.rolePrompts.build!.length, 8);
    for (const prompt of ctx.rolePrompts.build!) {
      assert.match(prompt, /已在人工关口 gate 批准继续执行/);
      assert.doesNotMatch(prompt, /已在人工关口 release_gate/);
    }
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'done');
    assert.match(ctx.rolePrompts.audit![0]!, /已在人工关口 release_gate 批准继续执行/);
    assert.doesNotMatch(ctx.rolePrompts.audit![0]!, /已在人工关口 gate 批准继续执行/);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('a rejected related gate stops an inconsistent downstream audit before model use', async () => {
  const ctx = await setup('pass', true);
  try {
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'reject');
    ctx.db.setProjectState(ctx.project.id, 'audit', 'queued');
    await assert.rejects(ctx.runner.resume(ctx.project.id), /GATE_CONTEXT_REJECTED: release_gate/);
    assert.equal(ctx.auditPrompts.length, 0);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('generated auditor blocks actual activity acceptance without execution evidence', async () => {
  const ctx = await setup('block');
  try {
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'waiting_gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'failed');
    assert.equal(ctx.db.getProject(ctx.project.id)?.error_message, 'AUDIT_RETRY_EXHAUSTED');
    assert.match(await readFile(path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/outputs/audit.md'), 'utf8'),
      /^VERDICT: BLOCK.*缺少实际运行记录/s);
    const blocks = ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_blocked'")
      .get(ctx.project.id) as { n: number };
    assert.equal(blocks.n, 2);
    assert.equal((ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='project_done'")
      .get(ctx.project.id) as { n: number }).n, 0);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});
