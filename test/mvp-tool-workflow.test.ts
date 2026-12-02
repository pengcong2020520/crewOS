import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { ModelToolExecutor } from '../apps/server/src/agents/model-tool-executor.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const scope = '# 范围确认书\n\n## 核心目标\n做报名页。\n## 输入清单\n仅用户需求。\n## 默认假设\n单活动。\n## 明确不做\n不发短信。\n## 验收标准\n重复提交只生成一条记录。';
const questions = JSON.stringify([{ id: 'Q1', question: '报名是否需要审批？', reason: '影响状态机与权限设计。', options: [{ key: 'A', label: '不需要' }, { key: 'B', label: '需要' }], default_option: 'A' }]);
const spec = '# 架构契约\n\n```ts\nconst Submit = z.object({ name: z.string() });\n```\n\n```mermaid\nflowchart LR\nA-->B\n```\n\nGiven A When B Then C\nGiven D When E Then F\nGiven G When H Then I\nGiven J When K Then L\nGiven M When N Then O';

async function setup(fetchImpl: typeof fetch, roleModels?: Readonly<Record<string, string>>,
  modelOptions: { baseUrl?: string; model?: string } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-mvp-'));
  await mkdir(path.join(root, 'crews'), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  const pack = await loadCrewPack(path.join(root, 'crews/mvp-brief-spec-crew'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '报名页', demand: '做一个报名页', chatId: 'chat-mvp', rootId: 'root-mvp', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  db.emitEvent(project.id, 'project_message', { text: project.demand_raw });
  const runner = new WorkflowRunner(db, root, pack, new ModelToolExecutor(db, {
    baseUrl: modelOptions.baseUrl ?? 'https://model.test', apiKey: 'test-only', model: modelOptions.model ?? 'test-model', roleModels, fetchImpl,
  }));
  return { root, db, pack, project, runner };
}

function fakeModel(cost: number | null = .001, override?: (name: string, system: string) => unknown,
  responseModel = 'test-model'): { fetchImpl: typeof fetch; calls: () => number } {
  let count = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    count++;
    const request = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }>; system: string };
    const completed = request.messages.filter((message) => message.role === 'user' && Array.isArray(message.content)
      && (message.content as Array<{ type: string; is_error?: boolean }>).some((block) => block.type === 'tool_result' && !block.is_error)).length;
    const clarify = request.system.includes('clarify_scope');
    const actions = clarify ? ['load_skill', 'write_file', 'submit_questions'] : ['load_skill', 'write_file'];
    const name = actions[completed];
    if (!name) return new Response(JSON.stringify({ model: responseModel, stop_reason: 'end_turn', content: [{ type: 'text', text: '已完成' }],
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, ...(cost === null ? {} : { cost }) } }), { status: 200 });
    const input = override?.(name, request.system) ?? (name === 'load_skill'
      ? { skill: request.system.includes('clarify_scope') ? 'scope-clarify-and-dispatch' : 'executable-prd-and-contract' }
      : name === 'submit_questions' ? { questions: JSON.parse(questions) }
      : { scope: 'output', artifact_id: clarify ? 'scope_brief' : 'system_spec', content: clarify ? scope : spec });
    return new Response(JSON.stringify({ model: responseModel, stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: `tool-${count}`, name, input }],
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, ...(cost === null ? {} : { cost }) } }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls: () => count };
}

test('real tool protocol connects two roles, files, budget, owner gate, and restart', async () => {
  const model = fakeModel();
  const { root, db, pack, project, runner } = await setup(model.fetchImpl);
  assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
  assert.match(await readFile(path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md'), 'utf8'), /核心目标/);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call'").get(project.id)!.n, 3);
  assert.throws(() => runner.submitGate(project.id, 'intruder', 'approve', { Q1: 'A' }), /GATE_FORBIDDEN/);
  assert.throws(() => runner.submitGate(project.id, 'owner', 'approve'), /GATE_ANSWERS_REQUIRED/);
  const approved = handleSlash(db, runner.lanes, { text: '/approve Q1=B', chatId: 'chat-mvp', rootId: 'root-mvp', actorId: 'owner', runner });
  assert.equal(approved.resumeProjectId, project.id);
  assert.equal((await runner.resume(project.id)).status, 'done');
  assert.match(await readFile(path.join(root, 'workspace', project.id, 'artifacts/specs/system-contract.md'), 'utf8'), /z\.object/);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?").get(project.id)!.n, 2);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution'").get(project.id)!.n, 2);
  assert.equal(db.getProject(project.id)!.spent_usd, .007);
  assert.equal(model.calls(), 7);
  db.close();
  const restartedDb = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const restarted = new WorkflowRunner(restartedDb, root, pack, new ModelToolExecutor(restartedDb, { baseUrl: 'https://model.test', apiKey: 'test-only', model: 'test-model', fetchImpl: model.fetchImpl }));
  assert.equal((await restarted.resume(project.id)).status, 'done');
  assert.equal(model.calls(), 7);
  restartedDb.close();
});

test('model requests select the declared role override without changing the other role', async () => {
  const fake = fakeModel();
  const requested: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requested.push((JSON.parse(String(init?.body)) as { model: string }).model);
    return fake.fetchImpl(url, init);
  }) as typeof fetch;
  const { db, project, runner } = await setup(fetchImpl, { 'spec-architect': 'strong-model' });
  try {
    assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
    runner.submitGate(project.id, 'owner', 'approve', { Q1: 'A' });
    assert.equal((await runner.resume(project.id)).status, 'done');
    assert.deepEqual(requested, ['test-model', 'test-model', 'test-model', 'test-model', 'strong-model', 'strong-model', 'strong-model']);
  } finally { db.close(); }
});

test('model request uses versioned node instructions without the previous registration demo prompt', async () => {
  const fake = fakeModel();
  const requests: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
    requests.push(body.messages[0]!.content);
    return fake.fetchImpl(url, init);
  }) as typeof fetch;
  const { db, project, pack, runner } = await setup(fetchImpl);
  try {
    assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
    assert.ok(requests.some((body) => body.includes(pack.workflow.nodes[0]!.instructions!)));
    const sent = requests.join('\n');
    assert.ok(!sent.includes('上一轮失败是首页返回 503'));
    assert.ok(!sent.includes('<script>alert(1)</script>'));
    assert.ok(!sent.includes('额外字段 `amount: -1`'));
  } finally { db.close(); }
});

test('real Messages system applies the canonical writing summary only to this node Markdown outputs', async () => {
  const fake = fakeModel();
  const captured: string[] = [];
  const { db, project, runner } = await setup((async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { system: string };
    captured.push(body.system);
    return fake.fetchImpl(url, init);
  }) as typeof fetch);
  try {
    assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
    assert.ok(captured.length > 0);
    for (const system of captured) {
      const writing = system.slice(system.indexOf('## 本节点 Markdown 产物写作指引'));
      assert.match(writing, /项目文档写作标准 v1/);
      assert.match(writing, /"artifactId":"scope_brief","path":"brief\/scope-brief.md"/);
      assert.doesNotMatch(writing, /"artifactId":"clarify_questions"|"path":"brief\/questions.json"/);
      assert.match(writing, /本节点具体格式、必需字段与验收契约优先/);
      assert.match(writing, /VERDICT 首行/);
    }
  } finally { db.close(); }
});

test('text-only model response is a billed failure, never a completed artifact', async () => {
  const fake = (async () => new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: '我已完成' }], usage: { input_tokens: 10, output_tokens: 4, cost: .01 } }), { status: 200 })) as typeof fetch;
  const { root, db, project, runner } = await setup(fake);
  await assert.rejects(runner.resume(project.id), /MODEL_TOOL_REQUIRED/);
  assert.equal(db.getProject(project.id)?.status, 'failed');
  assert.equal(db.getProject(project.id)?.spent_usd, .01);
  assert.deepEqual(db.modelUsage(project.id), { inputTokens: 10, outputTokens: 4, replies: 1 });
  await assert.rejects(access(path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md')));
  assert.throws(() => runner.retryFailed(project.id, 'intruder'), /RETRY_FORBIDDEN/);
  db.close();
});

test('owner gate rejects a published artifact changed after tool execution', async () => {
  const { root, db, project, runner } = await setup(fakeModel().fetchImpl);
  assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
  await writeFile(path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md'), 'tampered');
  assert.throws(() => runner.submitGate(project.id, 'owner', 'approve', { Q1: 'A' }), /GATE_ARTIFACT_TAMPERED/);
  assert.equal(db.getProject(project.id)?.status, 'waiting_gate');
  db.close();
});

test('undeclared output is denied and a priced over-budget step publishes nothing', async () => {
  const malformed = fakeModel(.01, (name) => name === 'load_skill' ? { skill: 'scope-clarify-and-dispatch' }
    : { scope: 'output', artifact_id: 'secret_file', content: 'bad' });
  const first = await setup(malformed.fetchImpl);
  await assert.rejects(first.runner.resume(first.project.id), /TOOL_OUTPUT_NOT_DECLARED/);
  assert.equal(first.db.getProject(first.project.id)?.spent_usd, .02);
  assert.equal(first.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_rejected'").get(first.project.id)!.n, 1);
  await assert.rejects(access(path.join(first.root, 'workspace', first.project.id, 'artifacts/brief/scope-brief.md')));
  first.db.close();

  const costly = fakeModel(.3);
  const second = await setup(costly.fetchImpl);
  assert.equal((await second.runner.resume(second.project.id)).status, 'budget_paused');
  assert.ok(Math.abs(second.db.getProject(second.project.id)!.spent_usd - .6) < 1e-9);
  assert.equal(second.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_budget_paused'").get(second.project.id)!.n, 1);
  assert.equal(second.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(second.project.id)!.n, 0);
  assert.equal(second.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(second.project.id)!.n, 0);
  assert.throws(() => second.runner.retryFailed(second.project.id, 'owner'), /RETRY_NOT_FAILED/);
  await assert.rejects(access(path.join(second.root, 'workspace', second.project.id, 'artifacts/brief/scope-brief.md')));
  second.db.close();
});

test('project total cap pauses the loop before tool execution and cannot enter failure retry', async () => {
  const model = fakeModel(.01);
  const { root, db, project, runner } = await setup(model.fetchImpl);
  db.raw.prepare('UPDATE projects SET budget_limit_usd=? WHERE id=?').run(.015, project.id);
  try {
    assert.equal((await runner.resume(project.id)).status, 'budget_paused');
    assert.equal(db.getProject(project.id)!.spent_usd, .02);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_budget_paused'").get(project.id)!.n, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(project.id)!.n, 0);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call'").get(project.id)!.n, 1);
    assert.deepEqual(db.modelUsage(project.id), { inputTokens: 20, outputTokens: 40, replies: 1 });
    assert.throws(() => runner.retryFailed(project.id, 'owner'), /RETRY_NOT_FAILED/);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(project.id)!.n, 0);
    await assert.rejects(access(path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md')));
  } finally { db.close(); }
});

test('one invalid artifact tool call is corrected in the same billed role execution', async () => {
  let writes = 0;
  const model = fakeModel(.01, (name) => name === 'write_file' && writes++ === 0
    ? { scope: 'output', artifact_id: 'scope_brief', content: '' } : undefined);
  const { root, db, project, runner } = await setup(model.fetchImpl);
  assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
  assert.match(await readFile(path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md'), 'utf8'), /核心目标/);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_rejected'").get(project.id)!.n, 1);
  assert.equal(db.getProject(project.id)!.spent_usd, .05);
  db.close();
});

test('OpenCode Go fallback records cost and checkpoint model, input, output and cache tokens', async () => {
  const fake = fakeModel(null, undefined, 'gpt-6-luna');
  const { db, project, runner } = await setup(fake.fetchImpl, undefined,
    { baseUrl: 'https://opencode.ai/inference/go/anthropic', model: 'gpt-6-luna' });
  try {
    assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
    const each = (10 * .1 + 20 * .5 + 30 * .01) / 1_000_000;
    assert.ok(Math.abs(db.getProject(project.id)!.spent_usd - each * 4) < 1e-12);
    const checkpoint = db.raw.prepare(`SELECT model_used,input_tokens,cache_read_tokens,output_tokens,cost_usd
      FROM step_checkpoints WHERE project_id=? AND node_id='clarify_scope'`).get(project.id) as {
      model_used: string; input_tokens: number; cache_read_tokens: number; output_tokens: number; cost_usd: number;
    };
    assert.deepEqual({ ...checkpoint }, { model_used: 'gpt-6-luna', input_tokens: 40,
      cache_read_tokens: 120, output_tokens: 80, cost_usd: each * 4 });
    assert.equal(fake.calls(), 4);
  } finally { db.close(); }
});

test('unpriced unknown model fails closed and emits an audit event', async () => {
  const fake = fakeModel(null, undefined, 'unlisted-model');
  const { root, db, project, runner } = await setup(fake.fetchImpl, undefined,
    { baseUrl: 'https://opencode.ai/inference/go/anthropic', model: 'unlisted-model' });
  try {
    await assert.rejects(runner.resume(project.id), /MODEL_COST_UNKNOWN/);
    assert.equal(db.getProject(project.id)?.status, 'failed');
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='model_cost_unpriced'").get(project.id)!.n, 1);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(project.id)!.n, 0);
    await assert.rejects(access(path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md')));
  } finally { db.close(); }
});

test('/stop aborts an in-flight model request and cannot be overwritten by failure', async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    entered();
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  })) as typeof fetch;
  const { root, db, project, runner } = await setup(fetchImpl);
  try {
    const running = runner.resume(project.id);
    await started;
    assert.match(handleSlash(db, runner.lanes,
      { text: '/stop', chatId: 'chat-mvp', rootId: 'root-mvp', actorId: 'owner', runner }).text!, /已停止/);
    await assert.rejects(running, /MODEL_ABORTED/);
    assert.equal(db.getProject(project.id)?.status, 'stopped');
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(project.id)!.n, 0);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_cancelled'").get(project.id)!.n, 1);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(project.id)!.n, 0);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='step_cancelled'").get(project.id)!.n, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_cancelled'").get(project.id)!.n, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(project.id)!.n, 0);
    await assert.rejects(access(path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md')));
  } finally { db.close(); }
});

test('/stop keeps fees from a completed model call when the next call is cancelled', async () => {
  const first = fakeModel(.001);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let calls = 0;
  const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
    if (++calls === 1) return first.fetchImpl(url, init);
    return new Promise<Response>((_resolve, reject) => {
      entered();
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  }) as typeof fetch;
  const { db, project, runner } = await setup(fetchImpl);
  try {
    const running = runner.resume(project.id);
    await started;
    handleSlash(db, runner.lanes, { text: '/stop', chatId: 'chat-mvp', rootId: 'root-mvp', actorId: 'owner', runner });
    await assert.rejects(running, /MODEL_ABORTED/);
    assert.equal(db.getProject(project.id)?.status, 'stopped');
    assert.equal(db.getProject(project.id)?.spent_usd, .001);
    assert.deepEqual(db.modelUsage(project.id), { inputTokens: 10, outputTokens: 20, replies: 1 });
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_cancelled'").get(project.id)!.n, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_failed'").get(project.id)!.n, 0);
  } finally { db.close(); }
});
