import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { ModelToolExecutor } from '../apps/server/src/agents/model-tool-executor.js';
import { workflowGateContext } from '../apps/server/src/agents/workflow-gate-context.js';
import { RoleToolWorkspace } from '../apps/server/src/agents/role-tool-workspace.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { projectCompletionText } from '../apps/server/src/gateway/lark-channel.js';
import { FeishuGateCards, loadRoleVisual, renderGateCard } from '../apps/server/src/gateway/feishu-gate-cards.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { finalReleaseGateIds, ingestBusinessMessage } from '../apps/server/src/gateway/feishu-ingress.js';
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
  workflow: { nodes: ['scope', 'gate', 'build', 'audit', 'release_gate', 'done'],
    humanGates: ['gate', 'release_gate'] },
  environmentContract: { crewosCompat: '>=0.2.0-mvp.1 <0.3.0-0', requiredModelCapabilities: { default: ['tool_use'] },
    requiredMcpTools: [], sandboxProfile: 'py-node-calc' },
};

const scope = '# 范围说明\n仅审阅合成活动的文档设计；尚未实际演练。';
const build = '# 执行方案\n依据范围说明编写合成步骤；尚无执行记录。';
const pass = 'VERDICT: PASS\n仅文档设计通过：范围说明与执行方案一致。活动未执行，实际效果未验证。';
const block = 'VERDICT: BLOCK\n请求验收活动执行，但缺少实际运行记录；文档方案不能证明演练已完成。';

test('generated three-to-five role identities render distinct readable gate-card headers without changing role IDs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-role-visual-'));
  try {
    const variants: Array<{ id: string; proposal: ForgeProposal; expected: string[] }> = [
      { id: 'visual-three-team', proposal, expected: ['团队协调官', '方案执行官', '独立审计官'] },
      { id: 'visual-five-team', proposal: {
        ...proposal,
        roles: [proposal.roles[0]!, proposal.roles[1]!,
          { id: 'writer', purpose: '编写文档', duty: 'produce', skills: ['write'], wikiTopics: ['文档'] },
          { id: 'reviewer', purpose: '整理材料', duty: 'produce', skills: ['summarize'], wikiTopics: ['来源'] },
          proposal.roles[2]!],
        workflow: { nodes: ['scope', 'gate', 'build', 'write', 'summarize', 'audit', 'release_gate', 'done'],
          humanGates: ['gate', 'release_gate'] },
      }, expected: ['团队协调官', '方案执行官 1', '方案执行官 2', '方案执行官 3', '独立审计官'] },
    ];
    for (const variant of variants) {
      const packDir = path.join(root, 'crews', variant.id);
      for (const [relative, content] of Object.entries(generatedPackFiles(variant.id, goal, variant.proposal))) {
        const file = path.join(packDir, relative);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
      }
      const pack = await loadCrewPack(packDir);
      assert.deepEqual(pack.manifest.roles.map((role) => role.id), variant.proposal.roles.map((role) => role.id));
      const visuals = await Promise.all(pack.manifest.roles.map((role) => loadRoleVisual(pack, role.id)));
      assert.deepEqual(visuals.map((visual) => visual.name), variant.expected);
      assert.equal(new Set(visuals.map((visual) => visual.emoji)).size, visuals.length);
      assert.equal(new Set(visuals.map((visual) => visual.color)).size, visuals.length);
      for (const visual of visuals) {
        assert.notEqual(visual.emoji, '🤖');
        assert.notEqual(visual.name, visual.roleId);
        const card = renderGateCard({ project: { id: 'synthetic-project', current_node_id: 'gate' } as
          Parameters<typeof renderGateCard>[0]['project'], projectLabel: 'P-TEST', summary: '范围待确认',
          visual, token: 'synthetic-token', questions: [] }) as { header: { title: { content: string }; template: string } };
        assert.equal(card.header.title.content, `${visual.emoji} ${visual.name} · 待确认`);
        assert.equal(card.header.template, visual.color);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function setup(verdict: 'pass' | 'block', twoGates = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-workflow-'));
  const packDir = path.join(root, 'crews', 'generated-review-team');
  const spec = twoGates ? { ...proposal,
    workflow: { nodes: ['scope', 'gate', 'build', 'review_gate', 'audit', 'release_gate', 'done'],
      humanGates: ['gate', 'review_gate', 'release_gate'] } } : proposal;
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
  const roleSystems: Record<string, string[]> = {};
  const docCalls: string[] = [];
  let currentVerdict = verdict;
  let currentAuditText: string | undefined;
  let currentScope = scope;
  let currentBuild = build;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { system: string; messages: Array<{ role: string; content: unknown }> };
    const node = request.system.match(/当前正式节点是 ([a-z_-]+)/)?.[1];
    assert.ok(node && ['scope', 'build', 'audit'].includes(node));
    (rolePrompts[node] ??= []).push(String(request.messages[0]?.content));
    (roleSystems[node] ??= []).push(request.system);
    const toolResults = request.messages.filter((message) => message.role === 'user' && Array.isArray(message.content))
      .flatMap((message) => message.content as Array<{ type: string; content?: string }>).filter((item) => item.type === 'tool_result');
    if (node === 'audit') {
      auditPrompts.push(String(request.messages[0]?.content));
      assert.match(String(request.messages[0]?.content), /result_scope/);
      assert.match(String(request.messages[0]?.content), /result_build/);
    }
    const actions = node === 'scope'
      ? [{ name: 'load_skill', input: { skill: 'scope' } },
        { name: 'write_file', input: { scope: 'output', artifact_id: 'result_scope', content: currentScope } }]
      : node === 'build'
      ? [{ name: 'load_skill', input: { skill: 'build' } },
        { name: 'read_file', input: { scope: 'input', artifact_id: 'result_scope' } },
        { name: 'write_file', input: { scope: 'output', artifact_id: 'result_build', content: currentBuild } }]
      : [{ name: 'load_skill', input: { skill: 'review' } },
        { name: 'read_file', input: { scope: 'input', artifact_id: 'result_scope' } },
        { name: 'read_file', input: { scope: 'input', artifact_id: 'result_build' } },
        { name: 'write_file', input: { scope: 'output', artifact_id: 'result_audit',
          content: currentAuditText ?? (currentVerdict === 'pass' ? pass : block) } }];
    const next = actions[toolResults.length];
    return new Response(JSON.stringify({ model: 'synthetic-tool-model', stop_reason: next ? 'tool_use' : 'end_turn',
      content: next ? [{ type: 'tool_use', id: `tool-${node}-${toolResults.length}`, ...next }]
        : [{ type: 'text', text: 'done' }], usage: { cost: 0.001, input_tokens: 10, output_tokens: 20 } }),
    { status: 200 });
  }) as typeof fetch;
  const sink = { sync: async (_project: typeof project, artifactId: string) => {
    docCalls.push(artifactId);
    const docId = `synthetic-${artifactId}`;
    db.raw.prepare(`INSERT INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver)
      VALUES (?,?,?,1) ON CONFLICT(project_id,artifact_id) DO UPDATE SET last_synced_ver=last_synced_ver+1`)
      .run(project.id, artifactId, docId);
    return { docId, url: `https://feishu.cn/docx/${docId}`, revision: docCalls.length };
  } };
  const runner = new WorkflowRunner(db, root, pack, new ModelToolExecutor(db,
    { baseUrl: 'https://model.test', apiKey: 'synthetic', model: 'synthetic-tool-model', fetchImpl }), undefined, undefined, sink);
  return { root, pack, db, project, runner, auditPrompts, rolePrompts, roleSystems, docCalls, fetchImpl,
    setVerdict: (next: 'pass' | 'block') => { currentVerdict = next; },
    setAuditText: (next: string) => { currentAuditText = next; },
    setScope: (next: string) => { currentScope = next; },
    setBuild: (next: string) => { currentBuild = next; } };
}

test('generated auditor reads both scope and build, and can pass document design without claiming execution', async () => {
  const ctx = await setup('pass');
  try {
    const auditNode = ctx.pack.workflow.nodes.find((node) => node.id === 'audit')!;
    assert.deepEqual(auditNode.dependsOnArtifacts, ['result_scope', 'result_build']);
    assert.deepEqual(ctx.pack.manifest.artifacts.filter((artifact) => artifact.syncFeishuDoc).map((artifact) => artifact.id),
      ['result_scope', 'result_build', 'result_audit']);
    assert.match(auditNode.instructions!, /文档\/方案设计通过只证明文档质量/);
    const skill = await readFile(path.join(ctx.pack.dir, 'roles/auditor/skills/review/SKILL.md'), 'utf8');
    assert.match(skill, /若用户只要求文档或方案设计验收/);
    assert.match(proposalSamples(goal, proposal)[0].demand, /不代表活动已执行/);
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'waiting_gate');
    assert.deepEqual(ctx.docCalls, ['result_scope']);
    assert.throws(() => ctx.runner.submitGate(ctx.project.id, 'other-owner', 'approve'), /GATE_FORBIDDEN/);
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    assert.deepEqual(ctx.docCalls, ['result_scope', 'result_build', 'result_audit']);
    assert.equal((ctx.db.raw.prepare("SELECT count(*) AS n FROM doc_delivery_outbox WHERE project_id=? AND status='delivered'")
      .get(ctx.project.id) as { n: number }).n, 3);
    const finalApproval = handleSlash(ctx.db, new Lanes(), { text: '/approve', chatId: 'local-chat',
      rootId: 'local-root', actorId: 'local-owner', runner: ctx.runner,
      releaseGateIds: finalReleaseGateIds(ctx.pack) });
    assert.match(finalApproval.text!, /交付已由负责人批准/);
    assert.doesNotMatch(finalApproval.text!, /范围已确认/);
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'done');
    const completion = projectCompletionText(ctx.db, ctx.db.getProject(ctx.project.id)!, ctx.pack, ctx.root);
    for (const artifact of ctx.pack.manifest.artifacts) assert.match(completion, new RegExp(`synthetic-${artifact.id}`));
    assert.match(completion, /本轮文档交付已获负责人验收/);
    assert.doesNotMatch(completion, /活动实际效果已验证/);
    const noFinalGate = { ...ctx.pack, workflow: { ...ctx.pack.workflow,
      nodes: ctx.pack.workflow.nodes.filter((node) => node.id !== 'release_gate') } };
    assert.doesNotMatch(projectCompletionText(ctx.db, ctx.db.getProject(ctx.project.id)!, noFinalGate, ctx.root),
      /已获负责人验收/);
    const legacy = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
    assert.ok(finalReleaseGateIds(legacy).has('gate_release_accept'));
    // Keep this vocabulary check independent of the legacy pack's document delivery fixture.
    const legacyWithoutDocs = { ...legacy, manifest: { ...legacy.manifest,
      artifacts: legacy.manifest.artifacts.map((artifact) => ({ ...artifact, syncFeishuDoc: false })) } };
    ctx.db.emitEvent(ctx.project.id, 'gate_decision',
      { nodeId: 'gate_release_accept', decision: 'approve', answers: {} });
    assert.match(projectCompletionText(ctx.db, ctx.db.getProject(ctx.project.id)!, legacyWithoutDocs, ctx.root),
      /本轮文档交付已获负责人验收/);
    await writeFile(path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/outputs/build.md'), '# 未同步的外部改动');
    assert.match(projectCompletionText(ctx.db, ctx.db.getProject(ctx.project.id)!, ctx.pack, ctx.root),
      /云文档同步证据未核实：result_build/);
    await writeFile(path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/outputs/build.md'), build);
    ctx.db.raw.prepare("UPDATE doc_delivery_outbox SET status='pending' WHERE project_id=? AND artifact_id='result_build'")
      .run(ctx.project.id);
    assert.match(projectCompletionText(ctx.db, ctx.db.getProject(ctx.project.id)!, ctx.pack, ctx.root),
      /云文档同步证据未核实：result_build/);
    ctx.db.raw.prepare("UPDATE doc_delivery_outbox SET status='delivered' WHERE project_id=? AND artifact_id='result_build'")
      .run(ctx.project.id);
    ctx.db.raw.prepare("UPDATE project_events SET payload_json=json_set(payload_json,'$.docId','wrong-doc') WHERE project_id=? AND kind='feishu_doc_synced' AND json_extract(payload_json,'$.artifactId')='result_build'")
      .run(ctx.project.id);
    assert.match(projectCompletionText(ctx.db, ctx.db.getProject(ctx.project.id)!, ctx.pack, ctx.root),
      /云文档同步证据未核实：result_build/);
    ctx.db.raw.prepare("UPDATE project_events SET payload_json=json_set(payload_json,'$.docId','synthetic-result_build') WHERE project_id=? AND kind='feishu_doc_synced' AND json_extract(payload_json,'$.artifactId')='result_build'")
      .run(ctx.project.id);
    ctx.db.raw.prepare('DELETE FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?').run(ctx.project.id, 'result_build');
    assert.match(projectCompletionText(ctx.db, ctx.db.getProject(ctx.project.id)!, ctx.pack, ctx.root), /云文档同步证据未核实：result_build/);
    assert.match(ctx.roleSystems.build![0]!, /已在人工关口 gate 批准继续执行/);
    assert.match(ctx.roleSystems.audit![0]!, /已在人工关口 gate 批准继续执行/);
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

test('system gate evidence follows the scope draft and keeps false document attribution reviewable', async () => {
  const ctx = await setup('pass');
  try {
    ctx.setScope('# 范围说明\n合成文档设计范围已写明，仍待负责人在后续关口确认。');
    ctx.setBuild('# 执行方案\n流程放行依据为 CrewOS gate_decision 账本；范围说明在此前形成，未记载后来批准。');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    const completed = ctx.db.raw.prepare(`SELECT seq FROM project_events WHERE project_id=? AND kind='step_completed'
      AND json_extract(payload_json,'$.nodeId')='scope' ORDER BY seq DESC LIMIT 1`)
      .get(ctx.project.id) as { seq: number };
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    const decision = ctx.db.raw.prepare(`SELECT seq,payload_json FROM project_events WHERE project_id=? AND kind='gate_decision'
      ORDER BY seq DESC LIMIT 1`).get(ctx.project.id) as { seq: number; payload_json: string };
    assert.ok(decision.seq > completed.seq);
    assert.equal((JSON.parse(decision.payload_json) as { nodeId: string; decision: string }).nodeId, 'gate');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    for (const node of ['build', 'audit']) {
      const system = ctx.roleSystems[node]![0]!;
      assert.match(system, new RegExp(`project_events\\.gate_decision（序号 ${decision.seq}）`));
      assert.match(system, /不是用户转述，也不是上游文档原文/);
      assert.match(system, /待负责人确认.*未记载后来批准属于正常时间顺序/);
      assert.match(system, /若方案错误归因仍应阻断/);
      assert.doesNotMatch(ctx.rolePrompts[node]![0]!, /已在人工关口 gate 批准继续执行/);
    }
    assert.match(ctx.rolePrompts.audit![0]!, /流程放行依据为 CrewOS gate_decision 账本/);
    assert.match(await readFile(path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/outputs/audit.md'), 'utf8'),
      /^VERDICT: PASS/);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }

  const incorrect = await setup('pass');
  try {
    incorrect.setScope('# 范围说明\n待负责人后续关口批准。');
    incorrect.setBuild('# 执行方案\n已核实依据：上游范围说明记录了负责人对 gate 的批准。');
    incorrect.setAuditText('VERDICT: BLOCK\n方案错误归因：较早的范围说明并未记录后来发生的 gate 批准。');
    assert.equal((await incorrect.runner.resume(incorrect.project.id)).current_node_id, 'gate');
    incorrect.runner.submitGate(incorrect.project.id, 'local-owner', 'approve');
    assert.equal((await incorrect.runner.resume(incorrect.project.id)).status, 'failed');
    assert.equal(incorrect.db.getProject(incorrect.project.id)?.current_node_id, 'audit');
    assert.match(await readFile(path.join(incorrect.root, 'workspace', incorrect.project.id, 'artifacts/outputs/audit.md'), 'utf8'),
      /^VERDICT: BLOCK\n方案错误归因/);
  } finally { incorrect.db.close(); await rm(incorrect.root, { recursive: true, force: true }); }
});

test('generated document delivery fails closed when no real sink is connected', async () => {
  const ctx = await setup('pass');
  try {
    const runner = new WorkflowRunner(ctx.db, ctx.root, ctx.pack, new ModelToolExecutor(ctx.db,
      { baseUrl: 'https://model.test', apiKey: 'synthetic', model: 'synthetic-tool-model', fetchImpl: ctx.fetchImpl }));
    await assert.rejects(runner.resume(ctx.project.id), /FEISHU_DOC_SINK_NOT_CONFIGURED/);
    assert.equal((ctx.db.raw.prepare('SELECT count(*) AS n FROM doc_delivery_outbox WHERE project_id=?')
      .get(ctx.project.id) as { n: number }).n, 0);
    await assert.rejects(readFile(path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/outputs/scope.md')),
      /ENOENT/);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('pre-outbox completed projects retain a verified historical document link without unlocking a new gate', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-legacy-doc-proof-'));
  const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  try {
    const project = db.createProject({ title: '历史合成项目', demand: '只读历史文档',
      chatId: 'legacy-chat', rootId: 'legacy-root', ownerId: 'legacy-owner',
      packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
      entryNodeId: pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: 1 });
    db.setProjectState(project.id, 'done', 'done');
    const document = '# 历史交付手册\n仅做只读兼容测试。';
    const artifact = pack.manifest.artifacts.find((item) => item.id === 'delivery_handbook')!;
    const file = path.join(root, 'workspace', project.id, 'artifacts', artifact.path);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, document);
    const hash = createHash('sha256').update(document).digest('hex');
    db.raw.prepare('INSERT INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver) VALUES (?,?,?,1)')
      .run(project.id, artifact.id, 'legacy-doc');
    db.emitEvent(project.id, 'feishu_doc_synced', { artifactId: artifact.id, docId: 'legacy-doc', contentHash: hash });
    db.emitEvent(project.id, 'gate_decision', { nodeId: 'gate_release_accept', decision: 'approve', answers: {} });
    const completed = db.getProject(project.id)!;
    assert.match(projectCompletionText(db, completed, pack, root), /https:\/\/feishu.cn\/docx\/legacy-doc/);
    assert.match(projectCompletionText(db, completed, pack, root), /已获负责人验收/);
    await writeFile(file, '# 未经审计的改动');
    assert.match(projectCompletionText(db, completed, pack, root), /云文档同步证据未核实/);
    await writeFile(file, document);
    db.raw.prepare(`INSERT INTO doc_delivery_outbox
      (publication_id,project_id,node_id,artifact_id,content_sha256,markdown,created_at)
      VALUES (?,?,?,?,?,?,?)`).run('new-pending', project.id, 'compose_delivery_doc', artifact.id,
      hash, document, new Date().toISOString());
    assert.match(projectCompletionText(db, completed, pack, root), /云文档同步证据未核实/,
      'the historical fallback must not override a newer unconfirmed delivery');
    db.raw.prepare("DELETE FROM doc_delivery_outbox WHERE publication_id='new-pending'").run();
    db.setProjectState(project.id, 'gate_release_accept', 'waiting_gate');
    db.saveCheckpoint(project.id, 'compose_delivery_doc', 'legacy-lineage',
      'docs-growth-specialist', 'messages-tool-use', 0, 1);
    const cards = new FeishuGateCards(db, 'legacy-business-app', root);
    let card: object | undefined;
    const channel = { send: async (_chatId: string, payload: { card: object }) => {
      card = payload.card; return { messageId: 'legacy-card' };
    } } as unknown as Pick<LarkChannel, 'send'>;
    assert.equal(await cards.publish(project.id, pack, '历史文档待负责人确认', channel,
      { replyTo: 'legacy-root', replyInThread: true }), 'sent');
    assert.match(JSON.stringify(card), /https:\/\/feishu.cn\/docx\/legacy-doc/);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('scope and final cards expose verified document links; slash rejection revises all three in place', async () => {
  const ctx = await setup('pass');
  try {
    const cards = new FeishuGateCards(ctx.db, 'business-app', ctx.root);
    const sent: Array<{ messageId: string; card: object }> = [];
    const channel = { send: async (_chatId: string, payload: { card: object }) => {
      const messageId = `card-${sent.length + 1}`;
      sent.push({ messageId, card: payload.card });
      return { messageId };
    } } as unknown as Pick<LarkChannel, 'send'>;
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    assert.equal(await cards.publish(ctx.project.id, ctx.pack, 'P-0001：' + '范围摘录'.repeat(90), channel,
      { replyTo: 'local-root', replyInThread: true }), 'sent');
    const firstCard = JSON.stringify(sent[0]!.card);
    assert.match(firstCard, /https:\/\/feishu.cn\/docx\/synthetic-result_scope/);
    assert.match(firstCard, /待确认范围文档/);
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    ctx.db.raw.prepare("UPDATE doc_delivery_outbox SET status='pending' WHERE project_id=? AND artifact_id='result_build'")
      .run(ctx.project.id);
    await assert.rejects(cards.publish(ctx.project.id, ctx.pack, '待终审', channel,
      { replyTo: 'local-root', replyInThread: true }), /GATE_CARD_DOCUMENT_NOT_SYNCED/);
    assert.equal(sent.length, 1);
    ctx.db.raw.prepare("UPDATE doc_delivery_outbox SET status='delivered' WHERE project_id=? AND artifact_id='result_build'")
      .run(ctx.project.id);
    ctx.db.raw.prepare("UPDATE project_events SET payload_json=json_set(payload_json,'$.docId','wrong-doc') WHERE project_id=? AND kind='feishu_doc_synced' AND json_extract(payload_json,'$.artifactId')='result_build'")
      .run(ctx.project.id);
    await assert.rejects(cards.publish(ctx.project.id, ctx.pack, '待终审', channel,
      { replyTo: 'local-root', replyInThread: true }), /GATE_CARD_DOCUMENT_NOT_SYNCED/);
    assert.throws(() => ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve'),
      /GATE_DOCUMENT_NOT_SYNCED/);
    ctx.db.raw.prepare("UPDATE project_events SET payload_json=json_set(payload_json,'$.docId','synthetic-result_build') WHERE project_id=? AND kind='feishu_doc_synced' AND json_extract(payload_json,'$.artifactId')='result_build'")
      .run(ctx.project.id);
    assert.equal(await cards.publish(ctx.project.id, ctx.pack, '待终审', channel,
      { replyTo: 'local-root', replyInThread: true }), 'sent');
    const finalCard = JSON.stringify(sent[1]!.card);
    for (const id of ['result_scope', 'result_build', 'result_audit']) {
      assert.match(finalCard, new RegExp(`https:\\/\\/feishu.cn\\/docx\\/synthetic-${id}`));
    }
    assert.match(finalCard, /\/reject 具体修改意见/);
    assert.doesNotMatch(finalCard, /gate_reject|填写意见并打回/);
    const reject = (feedback: string) => handleSlash(ctx.db, new Lanes(), { text: `/reject ${feedback}`,
      chatId: 'local-chat', rootId: 'local-root', actorId: 'local-owner', runner: ctx.runner,
      releaseGateIds: finalReleaseGateIds(ctx.pack) });
    assert.match(reject('').text!, /需要写明修改意见/);
    assert.equal(ctx.db.getProject(ctx.project.id)?.current_node_id, 'release_gate');
    ctx.setScope('# 修订范围说明\n增加合成项目的边界与风险说明，活动仍未演练。');
    ctx.setBuild('# 修订执行方案\n依据修订范围补充风险应对与验收标准，尚无执行记录。');
    const routed = ingestBusinessMessage(ctx.db, new Lanes(), { allowedGroupChats: new Set(['local-chat']),
      pack: ctx.pack, packHash: ctx.project.pack_hash, runner: ctx.runner },
    { domain: 'feishu', chatId: 'local-chat', chatType: 'group', messageId: 'multi-line-reject',
      rootId: 'local-root', senderUnionId: 'local-owner', mentionedBusinessBot: false,
      text: '/reject 请补充范围边界、\n风险应对与验收标准。' });
    assert.equal(routed.kind, 'slash');
    if (routed.kind !== 'slash') throw new Error('EXPECTED_SLASH');
    assert.equal(routed.resumeProjectId, ctx.project.id);
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    assert.equal(ctx.docCalls.filter((id) => id === 'result_scope').length, 2);
    assert.match(ctx.rolePrompts.scope![3]!, /请补充范围边界、\n风险应对与验收标准/);
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    assert.equal(ctx.docCalls.filter((id) => id === 'result_build').length, 2);
    assert.equal(ctx.docCalls.filter((id) => id === 'result_audit').length, 2);
    assert.match(ctx.rolePrompts.build![4]!, /请补充范围边界、\n风险应对与验收标准/);
    assert.doesNotMatch(ctx.rolePrompts.build![4]!, /独立审计上次阻断意见.*VERDICT: PASS/s);
    assert.match(await readFile(path.join(ctx.root, 'workspace', ctx.project.id, 'artifacts/outputs/scope.md'), 'utf8'),
      /修订范围说明/);
    assert.equal((ctx.db.raw.prepare("SELECT feishu_doc_id,last_synced_ver FROM feishu_doc_bindings WHERE project_id=? AND artifact_id='result_build'")
      .get(ctx.project.id) as { feishu_doc_id: string; last_synced_ver: number }).feishu_doc_id,
    'synthetic-result_build');
    assert.equal((ctx.db.raw.prepare("SELECT feishu_doc_id,last_synced_ver FROM feishu_doc_bindings WHERE project_id=? AND artifact_id='result_scope'")
      .get(ctx.project.id) as { feishu_doc_id: string; last_synced_ver: number }).feishu_doc_id,
    'synthetic-result_scope');
    reject('请把方案中的交付术语统一。');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    assert.match(ctx.rolePrompts.scope![6]!, /请把方案中的交付术语统一/);
    assert.doesNotMatch(ctx.rolePrompts.scope![6]!, /请补充范围边界、\n风险应对与验收标准/);
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    assert.match(ctx.rolePrompts.build![8]!, /请把方案中的交付术语统一/);
    assert.doesNotMatch(ctx.rolePrompts.build![8]!, /请补充范围边界、\n风险应对与验收标准/);
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'done');
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('a later owner rejection sets the current document baseline through audit retries', async () => {
  const feedback = '请把拟议时长从 30 分钟改为 20 分钟，方案议程各段合计 20 分钟；只修改文档，不举办活动。';
  const initialScope = '# 范围说明\n原拟议时长 30 分钟，仅作文档设计。';
  const initialBuild = '# 执行方案\n原议程合计 30 分钟，仅作文档设计。';
  const revisedScope = '# 范围说明\n本轮拟议时长 20 分钟；原 30 分钟是历史输入。';
  const revisedBuild = '# 执行方案\n本轮议程 4+4+8+2+2=20 分钟；原 30 分钟不再是当前基线。';
  const reject = (ctx: Awaited<ReturnType<typeof setup>>) => handleSlash(ctx.db, new Lanes(), {
    text: `/reject ${feedback}`, chatId: 'local-chat', rootId: 'local-root', actorId: 'local-owner',
    runner: ctx.runner, releaseGateIds: finalReleaseGateIds(ctx.pack),
  });
  const accepted = await setup('pass');
  try {
    accepted.db.raw.prepare('UPDATE projects SET demand_raw=? WHERE id=?')
      .run('为合成活动编写 30 分钟范围和议程；只做文档设计。', accepted.project.id);
    accepted.setScope(initialScope);
    accepted.setBuild(initialBuild);
    assert.equal((await accepted.runner.resume(accepted.project.id)).current_node_id, 'gate');
    accepted.runner.submitGate(accepted.project.id, 'local-owner', 'approve');
    assert.equal((await accepted.runner.resume(accepted.project.id)).current_node_id, 'release_gate');
    assert.equal(reject(accepted).resumeProjectId, accepted.project.id);
    const decision = accepted.db.raw.prepare(`SELECT seq FROM project_events WHERE project_id=? AND kind='gate_decision'
      AND json_extract(payload_json,'$.nodeId')='release_gate' ORDER BY seq DESC LIMIT 1`)
      .get(accepted.project.id) as { seq: number };
    accepted.setScope(revisedScope);
    accepted.setBuild(revisedBuild);
    assert.equal((await accepted.runner.resume(accepted.project.id)).current_node_id, 'gate');
    assert.match(accepted.roleSystems.scope!.at(-1)!, new RegExp(`project_events\\.gate_decision（序号 ${decision.seq}）`));
    assert.match(accepted.roleSystems.scope!.at(-1)!, /最终交付关口 release_gate 打回/);
    assert.match(accepted.roleSystems.scope!.at(-1)!, /较晚的负责人意见作为本轮文档基线/);
    assert.doesNotMatch(accepted.roleSystems.scope!.at(-1)!, /20 分钟/);
    assert.match(accepted.rolePrompts.scope!.at(-1)!, /拟议时长从 30 分钟改为 20 分钟/);
    accepted.runner.submitGate(accepted.project.id, 'local-owner', 'approve');
    assert.equal((await accepted.runner.resume(accepted.project.id)).current_node_id, 'release_gate');
    assert.match(accepted.roleSystems.build!.at(-1)!, new RegExp(`project_events\\.gate_decision（序号 ${decision.seq}）`));
    assert.match(accepted.rolePrompts.build!.at(-1)!, /议程各段合计 20 分钟/);
    assert.equal(await readFile(path.join(accepted.root, 'workspace', accepted.project.id,
      'artifacts/outputs/build.md'), 'utf8'), revisedBuild);
    assert.match(await readFile(path.join(accepted.root, 'workspace', accepted.project.id,
      'artifacts/outputs/audit.md'), 'utf8'), /^VERDICT: PASS/);
  } finally { accepted.db.close(); await rm(accepted.root, { recursive: true, force: true }); }

  const inconsistent = await setup('pass');
  try {
    inconsistent.db.raw.prepare('UPDATE projects SET demand_raw=? WHERE id=?')
      .run('为合成活动编写 30 分钟范围和议程；只做文档设计。', inconsistent.project.id);
    inconsistent.setScope(initialScope);
    inconsistent.setBuild(initialBuild);
    assert.equal((await inconsistent.runner.resume(inconsistent.project.id)).current_node_id, 'gate');
    inconsistent.runner.submitGate(inconsistent.project.id, 'local-owner', 'approve');
    assert.equal((await inconsistent.runner.resume(inconsistent.project.id)).current_node_id, 'release_gate');
    reject(inconsistent);
    const decision = inconsistent.db.raw.prepare(`SELECT seq FROM project_events WHERE project_id=? AND kind='gate_decision'
      AND json_extract(payload_json,'$.nodeId')='release_gate' ORDER BY seq DESC LIMIT 1`)
      .get(inconsistent.project.id) as { seq: number };
    inconsistent.setScope(revisedScope);
    inconsistent.setBuild('# 执行方案\n仍按原始需求编排 30 分钟议程，与本轮范围 20 分钟冲突。');
    inconsistent.setAuditText('VERDICT: BLOCK\n范围为 20 分钟，方案仍是 30 分钟；本轮负责人修改意见未落实。');
    assert.equal((await inconsistent.runner.resume(inconsistent.project.id)).current_node_id, 'gate');
    inconsistent.runner.submitGate(inconsistent.project.id, 'local-owner', 'approve');
    assert.equal((await inconsistent.runner.resume(inconsistent.project.id)).status, 'failed');
    assert.equal(inconsistent.db.getProject(inconsistent.project.id)?.error_message, 'AUDIT_RETRY_EXHAUSTED');
    assert.match(inconsistent.roleSystems.build!.at(-1)!,
      new RegExp(`project_events\\.gate_decision（序号 ${decision.seq}）`));
    assert.match(inconsistent.rolePrompts.build!.at(-1)!, /议程各段合计 20 分钟/);
    assert.match(await readFile(path.join(inconsistent.root, 'workspace', inconsistent.project.id,
      'artifacts/outputs/audit.md'), 'utf8'), /^VERDICT: BLOCK.*20 分钟.*30 分钟/s);
  } finally { inconsistent.db.close(); await rm(inconsistent.root, { recursive: true, force: true }); }
});

test('a forged final rejection actor cannot become trusted model context', async () => {
  const ctx = await setup('pass');
  try {
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    handleSlash(ctx.db, new Lanes(), { text: '/reject 修改当前文档。', chatId: 'local-chat',
      rootId: 'local-root', actorId: 'local-owner', runner: ctx.runner,
      releaseGateIds: finalReleaseGateIds(ctx.pack) });
    ctx.db.raw.prepare(`UPDATE project_events SET payload_json=json_set(payload_json,'$.actorId','intruder')
      WHERE project_id=? AND kind='gate_decision' AND json_extract(payload_json,'$.nodeId')='release_gate'`)
      .run(ctx.project.id);
    await assert.rejects(ctx.runner.resume(ctx.project.id), /RETURN_GATE_CONTEXT_INVALID/);
    assert.doesNotMatch(ctx.roleSystems.scope!.at(-1)!, /最终交付关口 release_gate 打回/);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('final review rejection starts a fresh audit retry window', async () => {
  const ctx = await setup('pass');
  try {
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    ctx.db.emitEvent(ctx.project.id, 'audit_blocked', { nodeId: 'audit', retryNode: 'build', attempt: 1 });
    ctx.db.emitEvent(ctx.project.id, 'audit_blocked', { nodeId: 'audit', retryNode: 'build', attempt: 2 });
    ctx.setVerdict('block');
    const reject = (text: string) => handleSlash(ctx.db, new Lanes(), { text, chatId: 'local-chat',
      rootId: 'local-root', actorId: 'local-owner', runner: ctx.runner,
      releaseGateIds: finalReleaseGateIds(ctx.pack) });
    assert.match(reject('/reject').text!, /需要写明修改意见/);
    assert.equal(ctx.db.getProject(ctx.project.id)?.current_node_id, 'release_gate');
    const result = reject('/reject 请补充可以复核的执行证据。');
    assert.equal(result.resumeProjectId, ctx.project.id);
    assert.match(result.text!, /交付文档已打回/);
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'failed');
    const manual = ctx.db.raw.prepare("SELECT seq FROM project_events WHERE project_id=? AND kind='audit_manual_repair' ORDER BY seq DESC LIMIT 1")
      .get(ctx.project.id) as { seq: number };
    assert.equal((ctx.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_blocked' AND seq>?")
      .get(ctx.project.id, manual.seq) as { n: number }).n, 2);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('latest gate rejection removes an older approval from model context', async () => {
  const ctx = await setup('pass');
  try {
    ctx.db.emitEvent(ctx.project.id, 'gate_decision', { nodeId: 'gate', decision: 'approve', answers: { scope: 'A' } });
    ctx.db.emitEvent(ctx.project.id, 'gate_decision', { nodeId: 'gate', decision: 'reject', answers: {} });
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'waiting_gate');
    assert.doesNotMatch(ctx.roleSystems.scope![0]!, /已在人工关口 gate 批准继续执行|scope.*A/);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('multiple gates keep earlier approval for a returned builder and bind audit to the nearer approval', async () => {
  const ctx = await setup('pass', true);
  try {
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'review_gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'reject');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'review_gate');
    assert.equal(ctx.rolePrompts.build!.length, 8);
    for (const prompt of ctx.roleSystems.build!) {
      assert.match(prompt, /已在人工关口 gate 批准继续执行/);
      assert.doesNotMatch(prompt, /已在人工关口 review_gate/);
    }
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'release_gate');
    assert.match(ctx.roleSystems.audit![0]!, /已在人工关口 review_gate 批准继续执行/);
    assert.doesNotMatch(ctx.roleSystems.audit![0]!, /已在人工关口 gate 批准继续执行/);
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'done');
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('a rejected related gate stops an inconsistent downstream audit before model use', async () => {
  const ctx = await setup('pass', true);
  try {
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).current_node_id, 'review_gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'reject');
    ctx.db.setProjectState(ctx.project.id, 'audit', 'queued');
    await assert.rejects(ctx.runner.resume(ctx.project.id), /GATE_CONTEXT_REJECTED: review_gate/);
    assert.equal(ctx.auditPrompts.length, 0);
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});

test('generated auditor blocks actual activity acceptance without execution evidence', async () => {
  const ctx = await setup('block');
  try {
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'waiting_gate');
    ctx.runner.submitGate(ctx.project.id, 'local-owner', 'approve');
    assert.equal((await ctx.runner.resume(ctx.project.id)).status, 'failed');
    assert.deepEqual(ctx.docCalls, ['result_scope', 'result_build', 'result_audit', 'result_build', 'result_audit',
      'result_build', 'result_audit']);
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

test('shared runtime context retains a final rejection through audit rework and expires it on a newer decision', async () => {
  const ctx = await setup('pass');
  try {
    const node = ctx.pack.workflow.nodes.find((item) => item.role === 'builder')!;
    const gate = ctx.pack.workflow.nodes.find((item) => item.type === 'human_gate' && item.next === node.id)!;
    const final = ctx.pack.workflow.nodes.find((item) => item.type === 'human_gate' && item.id !== gate.id)!;
    ctx.db.emitEvent(ctx.project.id, 'gate_decision', {
      nodeId: gate.id, actorId: 'local-owner', decision: 'approve', answers: {},
    });
    const feedback = '仅修正文档为20分钟，不能新增工具权限';
    ctx.db.emitEvent(ctx.project.id, 'gate_decision', {
      nodeId: final.id, actorId: 'local-owner', decision: 'reject', answers: { feedback },
    });
    ctx.db.emitEvent(ctx.project.id, 'step_completed', { nodeId: node.id, next: 'audit' });
    ctx.db.emitEvent(ctx.project.id, 'audit_blocked', { nodeId: 'audit', retryNode: node.id });
    const workspace = await prepareRoleWorkspace(ctx.root, ctx.pack.manifest.id, ctx.project.id, node.role!, ctx.pack.dir);
    const input = { project: ctx.project, node, workspace, pack: ctx.pack,
      idempotencyKey: 'context-regression', signal: new AbortController().signal };
    const active = workflowGateContext(ctx.db, input);
    assert.equal(active.returnFeedback, feedback);
    assert.match(active.trustedReturnContext, /自动审计返工期间该意见持续有效/);
    assert.doesNotMatch(active.trustedReturnContext, /仅修正文档为20分钟/);
    ctx.db.emitEvent(ctx.project.id, 'gate_decision', {
      nodeId: final.id, actorId: 'local-owner', decision: 'approve', answers: {},
    });
    const expired = workflowGateContext(ctx.db, input);
    assert.equal(expired.returnFeedback, undefined);
    assert.equal(expired.trustedReturnContext, '');
  } finally { ctx.db.close(); await rm(ctx.root, { recursive: true, force: true }); }
});
