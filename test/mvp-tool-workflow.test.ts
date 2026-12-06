import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { DurableRuntimeExecutor } from '../apps/server/src/agents/durable-runtime-executor.js';
import { PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { OfflinePiSession, syntheticSupplierResponse } from './helpers/offline-pi.js';

const scope = '# 范围确认书\n\n## 核心目标\n做报名页。\n## 输入清单\n仅用户需求。\n## 默认假设\n单活动。\n## 明确不做\n不发短信。\n## 验收标准\n重复提交只生成一条记录。';
const questions = JSON.stringify([{ id: 'Q1', question: '报名是否需要审批？', reason: '影响状态机与权限设计。', options: [{ key: 'A', label: '不需要' }, { key: 'B', label: '需要' }], default_option: 'A' }]);
const spec = '# 架构契约\n\n```ts\nconst Submit = z.object({ name: z.string() });\n```\n\n```mermaid\nflowchart LR\nA-->B\n```\n\nGiven A When B Then C\nGiven D When E Then F\nGiven G When H Then I\nGiven J When K Then L\nGiven M When N Then O';

async function setup(options: {
  step: (session: OfflinePiSession, prompt: string, nodeId: string) => Promise<void>;
  supplier?: typeof fetch;
  onAbort?: (session: OfflinePiSession) => Promise<void>;
}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-mvp-'));
  await mkdir(path.join(root, 'crews'), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  const pack = await loadCrewPack(path.join(root, 'crews/mvp-brief-spec-crew'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '报名页', demand: '做一个报名页', chatId: 'chat-mvp', rootId: 'root-mvp', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  db.emitEvent(project.id, 'project_message', { text: project.demand_raw });
  const prompts: string[] = [];
  let brokerCalls = 0;
  const brokerFetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    brokerCalls++;
    return options.supplier ? options.supplier(url, init) : syntheticSupplierResponse(.001, { input: 50, output: 20, cached: 30 });
  }) as typeof fetch;
  const makeExecutor = (targetDb: CrewDb) => new DurableRuntimeExecutor(targetDb, 'pi', new PiAgentExecutor(targetDb, {
    providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture-only', brokerFetchImpl,
    createSession: async (factory) => new OfflinePiSession(factory, async (session, prompt) => {
      prompts.push(prompt);
      const nodeId = prompt.match(/节点 ([a-z_-]+)/)?.[1] ?? 'clarify_scope';
      await options.step(session, prompt, nodeId);
    }, options.onAbort),
  }));
  const runner = new WorkflowRunner(db, root, pack, makeExecutor(db));
  return { root, db, pack, project, runner, prompts, makeExecutor, brokerCalls: () => brokerCalls,
    dispose: async () => { try { db.close(); } catch {} await rm(root, { recursive: true, force: true }); } };
}

async function defaultNodeStep(session: OfflinePiSession, nodeId: string): Promise<void> {
  const clarify = nodeId === 'clarify_scope';
  await session.request();
  session.charge(.001);
  await session.call('load_skill', `${nodeId}-skill`, { skill: clarify ? 'scope-clarify-and-dispatch' : 'executable-prd-and-contract' });
  await session.request();
  session.charge(.001);
  await session.call('write_file', `${nodeId}-write`, { scope: 'output', artifact_id: clarify ? 'scope_brief' : 'system_spec', content: clarify ? scope : spec });
  if (clarify) {
    await session.request();
    session.charge(.001);
    await session.call('submit_questions', `${nodeId}-questions`, { questions: JSON.parse(questions) });
  }
}

test('Pi tool protocol connects two roles, files, budget, owner gate, and restart', async () => {
  const rig = await setup({ step: (session, _prompt, nodeId) => defaultNodeStep(session, nodeId) });
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'waiting_gate');
    assert.match(await readFile(path.join(rig.root, 'workspace', rig.project.id, 'artifacts/brief/scope-brief.md'), 'utf8'), /核心目标/);
    assert.ok(Number(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call'").get(rig.project.id)!.n) >= 3);
    assert.throws(() => rig.runner.submitGate(rig.project.id, 'intruder', 'approve', { Q1: 'A' }), /GATE_FORBIDDEN/);
    assert.throws(() => rig.runner.submitGate(rig.project.id, 'owner', 'approve'), /GATE_ANSWERS_REQUIRED/);
    const approved = handleSlash(rig.db, rig.runner.lanes, { text: '/approve Q1=B', chatId: 'chat-mvp', rootId: 'root-mvp', actorId: 'owner', runner: rig.runner });
    assert.equal(approved.resumeProjectId, rig.project.id);
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'done');
    assert.match(await readFile(path.join(rig.root, 'workspace', rig.project.id, 'artifacts/specs/system-contract.md'), 'utf8'), /z\.object/);
    assert.equal(rig.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(rig.project.id)!.n, 2);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution'").get(rig.project.id)!.n, 2);
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .005) < 1e-9);
    assert.equal(rig.brokerCalls(), 5);
    const checkpoint = rig.db.raw.prepare(`SELECT model_used,input_tokens,cache_read_tokens,output_tokens,cost_usd
      FROM step_checkpoints WHERE project_id=? AND node_id='clarify_scope'`).get(rig.project.id) as {
      model_used: string; input_tokens: number; cache_read_tokens: number; output_tokens: number; cost_usd: number;
    };
    assert.deepEqual({ ...checkpoint }, { model_used: 'gpt-6-luna', input_tokens: 60,
      cache_read_tokens: 90, output_tokens: 60, cost_usd: .003 });
    rig.db.close();
    const restartedDb = new CrewDb(path.join(rig.root, 'data/crewos.sqlite'));
    try {
      const restarted = new WorkflowRunner(restartedDb, rig.root, rig.pack, rig.makeExecutor(restartedDb));
      assert.equal((await restarted.resume(rig.project.id)).status, 'done');
      assert.equal(rig.brokerCalls(), 5);
    } finally { restartedDb.close(); }
  } finally { await rig.dispose(); }
});

test('Pi prompt uses versioned node instructions without the previous registration demo prompt', async () => {
  const rig = await setup({ step: (session, _prompt, nodeId) => defaultNodeStep(session, nodeId) });
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'waiting_gate');
    assert.ok(rig.prompts.some((body) => body.includes(rig.pack.workflow.nodes[0]!.instructions!)));
    const sent = rig.prompts.join('\n');
    assert.ok(!sent.includes('上一轮失败是首页返回 503'));
    assert.ok(!sent.includes('<script>alert(1)</script>'));
    assert.ok(!sent.includes('额外字段 `amount: -1`'));
  } finally { await rig.dispose(); }
});

test('Pi prompt applies the canonical writing summary only to this node Markdown outputs', async () => {
  const rig = await setup({ step: (session, _prompt, nodeId) => defaultNodeStep(session, nodeId) });
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'waiting_gate');
    assert.ok(rig.prompts.length > 0);
    const prompt = rig.prompts[0]!;
    const writing = prompt.slice(prompt.indexOf('## 本节点 Markdown 产物写作指引'));
    assert.match(writing, /项目文档写作标准 v1/);
    assert.match(writing, /"artifactId":"scope_brief","path":"brief\/scope-brief.md"/);
    assert.doesNotMatch(writing, /"artifactId":"clarify_questions"|"path":"brief\/questions.json"/);
    assert.match(writing, /本节点具体格式、必需字段与验收契约优先/);
    assert.match(writing, /VERDICT 首行/);
  } finally { await rig.dispose(); }
});

test('text-only model response is a billed failure, never a completed artifact', async () => {
  const rig = await setup({
    supplier: async () => syntheticSupplierResponse(.01, { input: 10, output: 4, cached: 0 }),
    step: async (session) => { await session.request(); session.charge(.01); },
  });
  try {
    await assert.rejects(rig.runner.resume(rig.project.id), /PI_REQUIRED_WORK_MISSING/);
    assert.equal(rig.db.getProject(rig.project.id)?.status, 'failed');
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .02) < 1e-9);
    assert.deepEqual(rig.db.modelUsage(rig.project.id), { inputTokens: 20, outputTokens: 8, replies: 1 });
    await assert.rejects(access(path.join(rig.root, 'workspace', rig.project.id, 'artifacts/brief/scope-brief.md')));
    assert.throws(() => rig.runner.retryFailed(rig.project.id, 'intruder'), /RETRY_FORBIDDEN/);
  } finally { await rig.dispose(); }
});

test('owner gate rejects a published artifact changed after tool execution', async () => {
  const rig = await setup({ step: (session, _prompt, nodeId) => defaultNodeStep(session, nodeId) });
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'waiting_gate');
    await writeFile(path.join(rig.root, 'workspace', rig.project.id, 'artifacts/brief/scope-brief.md'), 'tampered');
    assert.throws(() => rig.runner.submitGate(rig.project.id, 'owner', 'approve', { Q1: 'A' }), /GATE_ARTIFACT_TAMPERED/);
    assert.equal(rig.db.getProject(rig.project.id)?.status, 'waiting_gate');
  } finally { await rig.dispose(); }
});

test('undeclared output is denied and a priced over-budget step publishes nothing', async () => {
  const first = await setup({
    supplier: async () => syntheticSupplierResponse(.01),
    step: async (session) => {
      await session.request(); session.charge(.01);
      await session.call('load_skill', 't1', { skill: 'scope-clarify-and-dispatch' });
      await session.request(); session.charge(.01);
      await session.call('write_file', 't2', { scope: 'output', artifact_id: 'secret_file', content: 'bad' });
    },
  });
  try {
    await assert.rejects(first.runner.resume(first.project.id), /TOOL_OUTPUT_NOT_DECLARED|PI_REQUIRED_WORK_MISSING/);
    assert.ok(first.db.getProject(first.project.id)!.spent_usd > 0);
    assert.ok(Number(first.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.status')='failed'").get(first.project.id)!.n) >= 1);
    await assert.rejects(access(path.join(first.root, 'workspace', first.project.id, 'artifacts/brief/scope-brief.md')));
  } finally { await first.dispose(); }

  const second = await setup({
    supplier: async () => syntheticSupplierResponse(.3),
    step: async (session) => {
      await session.request(); session.charge(.3);
      await session.call('load_skill', 't1', { skill: 'scope-clarify-and-dispatch' });
      await session.request(); session.charge(.3);
    },
  });
  try {
    assert.equal((await second.runner.resume(second.project.id)).status, 'budget_paused');
    assert.ok(Math.abs(second.db.getProject(second.project.id)!.spent_usd - .6) < 1e-9);
    assert.equal(second.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_budget_paused'").get(second.project.id)!.n, 1);
    assert.equal(second.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(second.project.id)!.n, 0);
    assert.equal(second.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(second.project.id)!.n, 0);
    assert.throws(() => second.runner.retryFailed(second.project.id, 'owner'), /RETRY_NOT_FAILED/);
    await assert.rejects(access(path.join(second.root, 'workspace', second.project.id, 'artifacts/brief/scope-brief.md')));
  } finally { await second.dispose(); }
});

test('project total cap pauses the loop before tool execution and cannot enter failure retry', async () => {
  let id = 0;
  const rig = await setup({
    supplier: async () => syntheticSupplierResponse(.04),
    step: async (session) => {
      const first = await session.request();
      if (!first.ok) return;
      session.charge(.04);
      await session.call('load_skill', `cap-${++id}`, { skill: 'scope-clarify-and-dispatch' });
      await session.request();
    },
  });
  rig.db.raw.prepare('UPDATE projects SET budget_limit_usd=? WHERE id=?').run(.07, rig.project.id);
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'budget_paused');
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .04) < 1e-9);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_budget_paused'").get(rig.project.id)!.n, 1);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(rig.project.id)!.n, 0);
    assert.throws(() => rig.runner.retryFailed(rig.project.id, 'owner'), /RETRY_NOT_FAILED/);
    assert.equal(rig.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(rig.project.id)!.n, 0);
    await assert.rejects(access(path.join(rig.root, 'workspace', rig.project.id, 'artifacts/brief/scope-brief.md')));
  } finally { await rig.dispose(); }
});

test('one invalid artifact tool call is corrected in the same billed role execution', async () => {
  const rig = await setup({
    supplier: async () => syntheticSupplierResponse(.01),
    step: async (session) => {
      await session.request(); session.charge(.01);
      await session.call('load_skill', 't1', { skill: 'scope-clarify-and-dispatch' });
      await session.request(); session.charge(.01);
      await session.call('write_file', 't2', { scope: 'output', artifact_id: 'scope_brief', content: '' }).catch(() => {});
      await session.request(); session.charge(.01);
      await session.call('write_file', 't3', { scope: 'output', artifact_id: 'scope_brief', content: scope });
      await session.request(); session.charge(.01);
      await session.call('submit_questions', 't4', { questions: JSON.parse(questions) });
    },
  });
  try {
    assert.equal((await rig.runner.resume(rig.project.id)).status, 'waiting_gate');
    assert.match(await readFile(path.join(rig.root, 'workspace', rig.project.id, 'artifacts/brief/scope-brief.md'), 'utf8'), /核心目标/);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.status')='failed'").get(rig.project.id)!.n, 1);
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .04) < 1e-9);
  } finally { await rig.dispose(); }
});

test('unpriced supplier receipt fails closed without publishing artifacts', async () => {
  const rig = await setup({
    supplier: async () => syntheticSupplierResponse(null),
    step: async (session) => {
      await session.request(); session.charge(.01);
    },
  });
  try {
    await assert.rejects(rig.runner.resume(rig.project.id), /PI_COST_UNKNOWN|PI_USAGE_PROOF_REQUIRED/);
    assert.equal(rig.db.getProject(rig.project.id)?.status, 'failed');
    assert.equal(rig.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(rig.project.id)!.n, 0);
    await assert.rejects(access(path.join(rig.root, 'workspace', rig.project.id, 'artifacts/brief/scope-brief.md')));
  } finally { await rig.dispose(); }
});

test('/stop aborts an in-flight Pi request and cannot be overwritten by failure', async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const rig = await setup({
    supplier: ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      entered();
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    })) as typeof fetch,
    step: async (session) => { await session.request(); },
  });
  try {
    const running = rig.runner.resume(rig.project.id);
    await started;
    assert.match(handleSlash(rig.db, rig.runner.lanes,
      { text: '/stop', chatId: 'chat-mvp', rootId: 'root-mvp', actorId: 'owner', runner: rig.runner }).text!, /已停止/);
    await assert.rejects(running, /PI_ABORTED/);
    assert.equal(rig.db.getProject(rig.project.id)?.status, 'stopped');
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(rig.project.id)!.n, 0);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_cancelled'").get(rig.project.id)!.n, 1);
    assert.equal(rig.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(rig.project.id)!.n, 0);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='step_cancelled'").get(rig.project.id)!.n, 1);
    await assert.rejects(access(path.join(rig.root, 'workspace', rig.project.id, 'artifacts/brief/scope-brief.md')));
  } finally { await rig.dispose(); }
});

test('/stop keeps fees from a completed Pi request when the next request is cancelled', async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let calls = 0;
  const rig = await setup({
    supplier: ((_url: string | URL | Request, init?: RequestInit) => {
      if (++calls === 1) return Promise.resolve(syntheticSupplierResponse(.001, { input: 10, output: 20, cached: 0 }));
      return new Promise<Response>((_resolve, reject) => {
        entered();
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }) as typeof fetch,
    step: async (session) => {
      await session.request(); session.charge(.001);
      await session.call('load_skill', 't1', { skill: 'scope-clarify-and-dispatch' });
      await session.request();
    },
  });
  try {
    const running = rig.runner.resume(rig.project.id);
    await started;
    handleSlash(rig.db, rig.runner.lanes, { text: '/stop', chatId: 'chat-mvp', rootId: 'root-mvp', actorId: 'owner', runner: rig.runner });
    await assert.rejects(running, /PI_ABORTED/);
    assert.equal(rig.db.getProject(rig.project.id)?.status, 'stopped');
    assert.ok(Math.abs(rig.db.getProject(rig.project.id)!.spent_usd - .001) < 1e-9);
    assert.deepEqual(rig.db.modelUsage(rig.project.id), { inputTokens: 10, outputTokens: 20, replies: 1 });
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_cancelled'").get(rig.project.id)!.n, 1);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(rig.project.id)!.n, 0);
  } finally { await rig.dispose(); }
});
