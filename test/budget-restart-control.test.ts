import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { DurableRuntimeExecutor } from '../apps/server/src/agents/durable-runtime-executor.js';
import { PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { ingestBusinessMessage, type InboundGroupMessage } from '../apps/server/src/gateway/feishu-ingress.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack, hashPackSync } from '../packages/protocol/src/hash.js';
import { OfflinePiSession, syntheticSupplierResponse } from './helpers/offline-pi.js';

const scope = '# 范围说明\n\n## 核心目标\n仅做合成数据报名页。\n## 输入清单\n来自测试需求。\n## 默认假设\n一场活动。\n## 明确不做\n不发短信。\n## 验收标准\n重复报名会被拦截。';

async function setup(options: { failFinalValidationOnce?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-budget-restart-'));
  await mkdir(path.join(root, 'crews'), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  const pack = await loadCrewPack(path.join(root, 'crews/mvp-brief-spec-crew'));
  const node = pack.workflow.nodes.find((item) => item.id === 'clarify_scope')!;
  node.validators!.push('sandbox_unit_tests_exit_zero');
  node.validatorConfig = { ...node.validatorConfig,
    sandbox_unit_tests_exit_zero: { sourceArtifacts: ['scope_brief'], testCommand: ['node', '--test', 'tests/server.test.mjs'], minTests: 1 } };
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '预算重启', demand: '做一页测试范围说明', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  assert.equal(hashPackSync(pack.dir), project.pack_hash);
  const requests: string[] = [];
  let modelCalls = 0;
  let sandboxCalls = 0;
  let economicalAttempt = false;
  const brokerFetchImpl = (async () => {
    modelCalls++;
    return syntheticSupplierResponse(economicalAttempt ? .001 : .12, { input: 10, output: 20, cached: 0 });
  }) as typeof fetch;
  const sandbox = { preflight: async () => {}, runTests: async () => {
    sandboxCalls++;
    const failed = options.failFinalValidationOnce && sandboxCalls === 3;
    return { exitCode: failed ? 1 : 0, timedOut: false,
      output: failed ? 'ℹ tests 1\nℹ pass 0\nℹ fail 1' : 'ℹ tests 1\nℹ pass 1\nℹ fail 0', durationMs: 1, image: 'test-image' };
  } };
  const pi = new PiAgentExecutor(db, {
    providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture-only', brokerFetchImpl, sandbox,
    createSession: async (factory) => new OfflinePiSession(factory, async (session, prompt) => {
      requests.push(prompt);
      const restarted = prompt.includes('负责人已明确提高预算并要求');
      const retried = Boolean(db.raw.prepare("SELECT 1 FROM project_events WHERE project_id=? AND kind='project_retry_requested'")
        .get(project.id));
      economicalAttempt = restarted || retried;
      const cost = economicalAttempt ? .001 : .12;
      if (!economicalAttempt) {
        await session.request(); session.charge(cost);
        await session.call('load_skill', `s-${modelCalls}`, { skill: 'scope-clarify-and-dispatch' });
        await session.call('write_file', `w-${modelCalls}`, { scope: 'output', artifact_id: 'scope_brief', content: scope });
        await session.request(); session.charge(cost);
        await session.call('submit_questions', `q-${modelCalls}`, { questions: [] });
        await session.call('test', `t-${modelCalls}`, {});
        await session.request(); session.charge(cost);
        await session.call('edit_file', `e-${modelCalls}`, { scope: 'output', artifact_id: 'scope_brief',
          before: '仅做合成数据报名页。', after: '仅做合成数据报名页，先验收。' });
        await session.request(); session.charge(cost);
        return;
      }
      await session.request(); session.charge(cost);
      await session.call('load_skill', `s-${modelCalls}`, { skill: 'scope-clarify-and-dispatch' });
      await session.request(); session.charge(cost);
      await session.call('write_file', `w-${modelCalls}`, { scope: 'output', artifact_id: 'scope_brief', content: scope });
      await session.request(); session.charge(cost);
      await session.call('submit_questions', `q-${modelCalls}`, { questions: [] });
      await session.request(); session.charge(cost);
      await session.call('test', `t-${modelCalls}`, {});
    }),
  });
  const runner = new WorkflowRunner(db, root, pack, new DurableRuntimeExecutor(db, 'pi', pi), undefined, sandbox);
  const stage = path.join(root, 'workspace', project.id, 'roles/coordinator/scratch/.agent-tools/clarify_scope');
  const base: InboundGroupMessage = { domain: 'feishu', chatId: 'chat', chatType: 'group', messageId: 'cmd',
    rootId: 'root', senderUnionId: 'owner', mentionedBusinessBot: false, text: '' };
  const ingress = (message: InboundGroupMessage) => ingestBusinessMessage(db, new Lanes(),
    { allowedGroupChats: new Set(['chat']), pack, packHash: project.pack_hash, runner }, message);
  return { root, db, pack, project, runner, stage, requests, ingress, base,
    modelCalls: () => modelCalls, sandboxCalls: () => sandboxCalls,
    dispose: async () => { try { db.close(); } catch {} await rm(root, { recursive: true, force: true }); } };
}

test('owner budget raise starts a new billable attempt with verified drafts and a fresh test', async () => {
  const rig = await setup();
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'budget_paused');
    assert.equal(rig.modelCalls(), 4);
    assert.equal(rig.sandboxCalls(), 1);
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .48) < 1e-9);
    const draft = await readFile(path.join(rig.stage, 'brief/scope-brief.md'), 'utf8');
    assert.match(draft, /先验收/);
    const request = '/budget raise step=0.80 total=2.50 restart';
    const result = rig.ingress({ ...rig.base, text: request });
    assert.equal(result.kind, 'slash');
    if (result.kind !== 'slash') return;
    assert.equal(result.resumeProjectId, rig.project.id);
    assert.match(result.text, /上一轮已计费 \$0\.4800/);
    assert.match(result.text, /重新执行/);
    const event = rig.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='budget_attempt_restarted'")
      .get(rig.project.id) as { payload_json: string };
    const audit = JSON.parse(event.payload_json) as { actorId: string; messageId: string; oldStepUsd: number;
      newStepUsd: number; oldTotalUsd: number; newTotalUsd: number; spentUsd: number; draftBytes: number };
    assert.deepEqual([audit.actorId, audit.messageId, audit.oldStepUsd, audit.newStepUsd, audit.oldTotalUsd,
      audit.newTotalUsd, Number(audit.spentUsd.toFixed(2))], ['owner', 'cmd', .45, .8, 2.5, 2.5, .48]);
    assert.ok(audit.draftBytes > 0);
    const duplicate = rig.ingress({ ...rig.base, text: request });
    assert.equal(duplicate.kind, 'slash');
    if (duplicate.kind === 'slash') assert.equal(duplicate.resumeProjectId, undefined);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='budget_attempt_restarted'").get()!.n, 1);
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'waiting_gate');
    assert.ok(rig.requests.some((prompt) => prompt.includes('负责人已明确提高预算并要求')
      && prompt.includes('scope_brief') && prompt.includes('adopt_output')));
    assert.ok(rig.requests.every((prompt) => !prompt.includes('先验收')),
      'an earlier large draft should be read from its stage, not duplicated into the new model request');
    assert.equal(rig.sandboxCalls(), 3); // Prior tool test, new tool test, final workflow verification.
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .484) < 1e-9);
  } finally { await rig.dispose(); }
});

test('budget command denies missing confirmation, other actors, crossed threads, reductions and unsafe drafts', async () => {
  const rig = await setup();
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'budget_paused');
    const command = '/budget raise step=0.80 total=2.50 restart';
    const denied = [
      { ...rig.base, messageId: 'no-restart', text: command.replace(' restart', '') },
      { ...rig.base, messageId: 'other', senderUnionId: 'other', text: command },
      { ...rig.base, messageId: 'reduce', text: '/budget raise step=0.44 total=2.50 restart' },
      { ...rig.base, messageId: 'max', text: '/budget raise step=2.01 total=10.01 restart' },
      { ...rig.base, messageId: 'main', rootId: undefined, text: command },
    ];
    for (const input of denied) {
      const response = rig.ingress(input);
      assert.equal(response.kind, 'slash');
      if (response.kind === 'slash') assert.equal(response.resumeProjectId, undefined);
    }
    rig.db.raw.prepare('INSERT INTO project_execution_leases (project_id,owner_token,expires_at_ms) VALUES (?,?,?)')
      .run(rig.project.id, 'overlapping-process', Date.now() + 15_000);
    const leased = rig.ingress({ ...rig.base, messageId: 'leased', text: command });
    assert.equal(leased.kind, 'slash');
    if (leased.kind === 'slash') assert.match(leased.text, /仍在退出中/);
    rig.db.raw.prepare('DELETE FROM project_execution_leases WHERE project_id=?').run(rig.project.id);
    const other = rig.db.createProject({ title: '另一个项目', demand: '不串话题', chatId: 'chat', rootId: 'other-root', ownerId: 'owner',
      packId: rig.pack.manifest.id, packVersion: rig.pack.manifest.version, packHash: rig.project.pack_hash,
      entryNodeId: rig.pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: .45 });
    const cross = rig.ingress({ ...rig.base, messageId: 'cross', text: `/budget raise ${rig.db.projectCode(other.id)} step=0.80 total=2.50 restart` });
    assert.equal(cross.kind, 'slash');
    if (cross.kind === 'slash') assert.match(cross.text, /本话题只处理所属项目/);
    assert.equal(rig.db.getProject(rig.project.id)?.step_limit_usd, .45);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='budget_attempt_restarted'").get()!.n, 0);
    await writeFile(path.join(rig.stage, 'brief/scope-brief.md'), 'x'.repeat(55_000));
    await writeFile(path.join(rig.stage, 'brief/questions.json'), 'y'.repeat(30_000));
    const tooLarge = rig.ingress({ ...rig.base, messageId: 'too-large', text: command });
    assert.equal(tooLarge.kind, 'slash');
    if (tooLarge.kind === 'slash') assert.match(tooLarge.text, /80 KB/);
    await rm(path.join(rig.stage, 'brief/scope-brief.md'));
    await symlink(path.join(rig.stage, 'brief/questions.json'), path.join(rig.stage, 'brief/scope-brief.md'));
    const linked = rig.ingress({ ...rig.base, messageId: 'symlink', text: command });
    assert.equal(linked.kind, 'slash');
    if (linked.kind === 'slash') assert.match(linked.text, /路径不安全/);
    await rm(path.join(rig.stage, 'brief/scope-brief.md'));
    await writeFile(path.join(rig.stage, 'brief/unlisted.txt'), 'unexpected');
    const extra = rig.ingress({ ...rig.base, messageId: 'unlisted', text: command });
    assert.equal(extra.kind, 'slash');
    if (extra.kind === 'slash') assert.match(extra.text, /路径不安全/);
    assert.equal(rig.db.getProject(rig.project.id)?.status, 'budget_paused');
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .48) < 1e-9);
  } finally { await rig.dispose(); }
});

test('changed draft after approved budget command stops before another model request', async () => {
  const rig = await setup();
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'budget_paused');
    const accepted = rig.ingress({ ...rig.base, text: '/budget raise step=0.80 total=2.50 restart' });
    assert.equal(accepted.kind, 'slash');
    const calls = rig.modelCalls();
    await writeFile(path.join(rig.stage, 'brief/scope-brief.md'), 'tampered draft');
    await assert.rejects(rig.runner.resume(rig.project.id), /BUDGET_RESTART_DRAFT_CHANGED/);
    assert.equal(rig.modelCalls(), calls);
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .48) < 1e-9);
    assert.equal(rig.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get()!.n, 0);
  } finally { await rig.dispose(); }
});

test('a failed restarted attempt can be retried after it changed staged drafts', async () => {
  const rig = await setup({ failFinalValidationOnce: true });
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'budget_paused');
    assert.equal(rig.ingress({ ...rig.base, text: '/budget raise step=0.80 total=2.50 restart' }).kind, 'slash');
    await assert.rejects(rig.runner.resume(rig.project.id), /SANDBOX_TEST_FAILED/);
    assert.equal(rig.db.getProject(rig.project.id)?.status, 'failed');
    assert.equal(await readFile(path.join(rig.stage, 'brief/scope-brief.md'), 'utf8'), scope);
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .484) < 1e-9);
    const beforeRetryCalls = rig.modelCalls();
    rig.runner.retryFailed(rig.project.id, 'owner');
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'waiting_gate');
    assert.equal(rig.modelCalls(), beforeRetryCalls + 4);
    assert.equal(rig.sandboxCalls(), 5);
    assert.ok(!rig.requests.at(-1)?.includes('负责人已明确提高预算并要求'));
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .488) < 1e-9);
  } finally { await rig.dispose(); }
});

test('changed pinned pack content rejects a budget raise before the limits change', async () => {
  const rig = await setup();
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'budget_paused');
    const manifestPath = path.join(rig.pack.dir, 'crew.yaml');
    await writeFile(manifestPath, `${await readFile(manifestPath, 'utf8')}\n# changed after pinning\n`);
    assert.notEqual(hashPackSync(rig.pack.dir), rig.project.pack_hash);
    const response = rig.ingress({ ...rig.base, text: '/budget raise step=0.80 total=2.50 restart' });
    assert.equal(response.kind, 'slash');
    if (response.kind === 'slash') {
      assert.equal(response.resumeProjectId, undefined);
      assert.match(response.text, /团队包内容已变化；额度没有改变/);
    }
    const project = rig.db.getProject(rig.project.id)!;
    assert.equal(project.status, 'budget_paused');
    assert.equal(project.step_limit_usd, .45);
    assert.equal(project.budget_limit_usd, 2.5);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='budget_attempt_restarted'").get()!.n, 0);
  } finally { await rig.dispose(); }
});

test('group main budget command requires and routes an explicit project number', async () => {
  const rig = await setup();
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'budget_paused');
    const command = `/budget raise ${rig.db.projectCode(rig.project.id)} step=0.80 total=2.50 restart`;
    const response = rig.ingress({ ...rig.base, rootId: undefined, messageId: 'main-raise', text: command });
    assert.equal(response.kind, 'slash');
    if (response.kind === 'slash') assert.equal(response.resumeProjectId, rig.project.id);
    assert.equal(rig.db.getProject(rig.project.id)?.step_limit_usd, .8);
    const event = rig.db.raw.prepare("SELECT payload_json FROM project_events WHERE kind='budget_attempt_restarted'")
      .get() as { payload_json: string };
    assert.equal((JSON.parse(event.payload_json) as { messageId: string }).messageId, 'main-raise');
  } finally { await rig.dispose(); }
});
