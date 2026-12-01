import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { access, cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OpenClawGatewayExecutor } from '../apps/server/src/agents/openclaw-gateway-executor.js';
import { OpenClawGatewayTransport, type GatewayEvent, type GatewayRpc } from '../apps/server/src/agents/openclaw-gateway-transport.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

type RequestOptions = Parameters<GatewayRpc['request']>[2];
class FakeGateway implements GatewayRpc {
  readonly calls: string[] = [];
  readonly listeners = new Set<(event: GatewayEvent) => void>();
  usageCalls = 0;
  waitCalls = 0;
  constructor(readonly scenario = 'success') {}
  async connect(): Promise<void> { this.calls.push('connect'); }
  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  emit(event: GatewayEvent): void { for (const listener of this.listeners) listener(event); }
  async request<T>(method: string, params: unknown, options?: RequestOptions): Promise<T> {
    this.calls.push(method);
    const args = params as Record<string, unknown>;
    if (method === 'sessions.create') return { ok: true, key: args.key,
      sessionId: this.scenario === 'wrong_session' ? 'other-session' : 'session-1' } as T;
    if (method === 'sessions.usage') {
      const after = ++this.usageCalls > 1;
      if (!after && this.scenario !== 'resume_baseline')
        return { sessions: [], cacheStatus: { status: 'fresh' } } as T;
      return { sessions: [{ key: args.key, sessionId: 'session-1', model: 'fake-gateway-model', usage: {
        input: !after ? 50 : 100, output: !after ? 10 : 30, cacheRead: !after ? 5 : 10,
        totalCost: !after ? .001 : this.scenario === 'resume_baseline' ? .003 : this.scenario === 'budget' ? 1 : .002,
        missingCostEntries: this.scenario === 'missing_cost' ? 1 : 0,
      } }], cacheStatus: { status: 'fresh' } } as T;
    }
    if (method === 'agent') {
      this.emit({ event: 'agent', payload: { runId: 'run-1', stream: 'tool', seq: 1 } });
      this.emit({ event: 'agent', payload: { runId: 'run-1', stream: 'tool', seq: 1 } });
      return { runId: 'run-1', status: 'accepted' } as T;
    }
    if (method === 'agent.wait') {
      this.waitCalls++;
      this.emit({ event: 'agent', payload: { runId: String(args.runId), stream: 'tool', seq: 1 } });
      this.emit({ event: 'agent', payload: { runId: String(args.runId), stream: 'tool', seq: 1 } });
      if (this.scenario === 'stop') return await new Promise<T>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
      });
      return { runId: args.runId, status: this.waitCalls === 1 && this.scenario === 'timeout_then_ok' ? 'timeout' : 'ok' } as T;
    }
    if (method === 'sessions.files.get') {
      const filePath = String(args.path);
      const content = filePath.endsWith('questions.json') ? '[]' : 'Gateway 范围说明';
      return { sessionKey: args.sessionKey, file: { path: filePath, workspacePath: filePath,
        missing: false, contentEncoding: 'utf8', content,
        hash: this.scenario === 'tampered_file' ? '0'.repeat(64) : createHash('sha256').update(content).digest('hex') } } as T;
    }
    if (method === 'sessions.abort') return { status: 'aborted' } as T;
    throw new Error(`unexpected method ${method}`);
  }
}

async function setup(scenario = 'success') {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-gateway-test-'));
  const packDir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const manifestFile = path.join(packDir, 'crew.yaml');
  await writeFile(manifestFile, (await readFile(manifestFile, 'utf8')).replace('runtime: messages-tool-use', 'runtime: openclaw'));
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: 'Gateway 测试', demand: '写范围说明和空问题数组',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const node = pack.workflow.nodes.find((item) => item.id === 'clarify_scope')!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  const gateway = new FakeGateway(scenario);
  const executor = new OpenClawGatewayExecutor(db, gateway, { [`${pack.manifest.id}:${node.role}`]: 'coordinator-gateway' });
  const controller = new AbortController();
  const execute = () => executor.execute({ project, node, workspace, pack, idempotencyKey: `${project.id}:${node.id}`, signal: controller.signal });
  return { root, db, pack, project, node, workspace, gateway, executor, controller, execute };
}

test('Gateway rejects remote plaintext and URL-embedded credentials before connecting', () => {
  const config = { bootstrapToken: 'fixture', identityFile: '/tmp/identity.json', deviceTokenFile: '/tmp/device-token.json' };
  assert.throws(() => new OpenClawGatewayTransport({ ...config, url: 'ws://gateway.example.net:18789' }), /GATEWAY_CONFIG_INVALID/);
  assert.throws(() => new OpenClawGatewayTransport({ ...config, url: 'wss://user:pass@gateway.example.net' }), /GATEWAY_CONFIG_INVALID/);
  assert.doesNotThrow(() => new OpenClawGatewayTransport({ ...config, url: 'ws://127.0.0.1:18789' }));
  assert.doesNotThrow(() => new OpenClawGatewayTransport({ ...config, url: 'wss://gateway.example.net' }));
});

test('Gateway runs one remote turn, waits through timeout, bills exact session delta, and gates collected files', async () => {
  const state = await setup('timeout_then_ok');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'waiting_gate');
    assert.equal(state.gateway.calls.filter((method) => method === 'agent').length, 1);
    assert.equal(state.gateway.calls.filter((method) => method === 'agent.wait').length, 2);
    assert.equal(state.gateway.calls.filter((method) => method === 'sessions.files.get').length, 2);
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, .002);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='openclaw_agent_tool'")
      .get(state.project.id)!.n, 1);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id)!.n, 1);
    const ledger = state.db.raw.prepare('SELECT session_id,state FROM runtime_sessions WHERE project_id=?')
      .get(state.project.id) as { session_id: string; state: string };
    assert.equal(ledger.session_id, 'session-1');
    assert.equal(ledger.state, 'completed');
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md'), 'utf8'), /Gateway/);
  } finally { state.db.close(); }
});

test('Gateway never publishes missing-cost or changed-file output', async () => {
  for (const scenario of ['missing_cost', 'tampered_file']) {
    const state = await setup(scenario);
    try {
      const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
      await assert.rejects(runner.resume(state.project.id), scenario === 'missing_cost' ? /GATEWAY_COST_UNKNOWN/ : /GATEWAY_OUTPUT_INVALID/);
      assert.equal(state.db.getProject(state.project.id)?.status, 'failed');
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});

test('Gateway budget crossing retains known cost and creates no checkpoint', async () => {
  const state = await setup('budget');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'budget_paused');
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, 1);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id)!.n, 0);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});

test('Gateway stop aborts the specific remote run and does not publish files', async () => {
  const state = await setup('stop');
  try {
    setTimeout(() => state.controller.abort(new Error('PROJECT_STOPPED')), 50);
    await assert.rejects(state.execute(), /GATEWAY_ABORTED/);
    assert.ok(state.gateway.calls.includes('sessions.abort'));
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});

test('Gateway restart reconciles a persisted run ID without dispatching a second agent request', async () => {
  const state = await setup('resume_baseline');
  try {
    state.db.raw.prepare(`INSERT INTO runtime_sessions
      (project_id,role_id,runtime_kind,session_key,session_id,agent_id,request_key,active_run_id,state,
       baseline_cost_usd,baseline_input_tokens,baseline_output_tokens,baseline_cache_read_tokens,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(state.project.id, 'coordinator', 'openclaw',
      `crewos:${state.project.id}:coordinator`, 'session-1', 'coordinator-gateway', 'old-request', 'run-1', 'running',
      .001, 50, 10, 5,
      new Date().toISOString());
    const result = await state.execute();
    assert.equal(result.costUsd, .002);
    assert.equal(result.inputTokens, 50);
    assert.equal(result.outputTokens, 20);
    assert.equal(result.cacheReadTokens, 5);
    assert.equal(state.gateway.calls.filter((method) => method === 'agent').length, 0);
    assert.equal(state.gateway.calls.filter((method) => method === 'agent.wait').length, 1);
  } finally { state.db.close(); }
});

test('Gateway unknown dispatch outcome never sends a second agent request', async () => {
  const state = await setup();
  try {
    state.db.raw.prepare(`INSERT INTO runtime_sessions
      (project_id,role_id,runtime_kind,session_key,session_id,agent_id,request_key,state,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(state.project.id, 'coordinator', 'openclaw',
      `crewos:${state.project.id}:coordinator`, 'session-1', 'coordinator-gateway', 'old-request',
      'unknown', new Date().toISOString());
    await assert.rejects(state.execute(), /GATEWAY_OUTCOME_UNKNOWN/);
    assert.equal(state.gateway.calls.filter((method) => method === 'agent').length, 0);
  } finally { state.db.close(); }
});
