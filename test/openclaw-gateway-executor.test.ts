import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { access, cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OpenClawGatewayExecutor } from '../apps/server/src/agents/openclaw-gateway-executor.js';
import { OpenClawGatewayTransport, type GatewayEvent, type GatewayRpc } from '../apps/server/src/agents/openclaw-gateway-transport.js';
import { openCodeGoPricingMetadata, priceOpenCodeGoUsage } from '../apps/server/src/agents/model-pricing.js';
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
  usageRefreshes = 0;
  policyCalls = 0;
  creationCalls = 0;
  creationKeys = new Set<string>();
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
    if (method === 'config.get') {
      if (this.scenario === 'policy_missing') return {} as T;
      const hash = this.scenario === 'policy_changed' && ++this.policyCalls > 1 ? 'changed' : 'applied-policy';
      return { valid: true, appliedConfigHash: hash,
        configRevisionHash: this.scenario === 'policy_unapplied' ? 'new-unapplied-policy' : hash, runtimeConfig: {
        agents: { defaults: { model: { primary: 'go/gpt-6-luna' }, ...(this.scenario === 'native_model_policy' ? { models: { 'provider/model': { agentRuntime: { id: 'codex' } } } } : {}), workspace: '/synthetic/agent-workspace',
          sandbox: { mode: this.scenario === 'sandbox_off' ? 'off' : 'all', scope: 'session',
          workspaceAccess: 'none', docker: { network: this.scenario === 'host_network' ? 'bridge' : 'none',
            binds: this.scenario === 'host_bind' ? ['/host:/host'] : [] } } },
          entries: { 'coordinator-gateway': this.scenario === 'agent_tools_override' ? { tools: { allow: ['exec'] } } : {} } },
        models: { mode: 'replace', providers: { go: { models: [{ id: 'gpt-6-luna' }], api: 'openai-responses', baseUrl: this.scenario === 'unknown_route' ? 'https://other.example/v1' : 'https://opencode.ai/inference/go/openai/v1' } } },
        tools: { allow: this.scenario === 'host_tools_wide' ? ['read', 'write', 'exec'] : ['read', 'write', 'edit', 'apply_patch'],
          sessions: { visibility: 'self' }, agentToAgent: { enabled: false } },
      } } as T;
    }
    if (method === 'tools.effective') {
      if (this.scenario === 'missing_effective') return {} as T;
      const ids = this.scenario === 'unsafe_effective' ? ['read', 'write', 'exec'] : ['read', 'write', 'edit', 'apply_patch'];
      return { agentId: args.agentId, groups: [{ tools: ids.map((id) => ({ id })) }],
        toolAccess: { checked: 'live-session', tools: ids.map((id) => ({ id, status: 'available' })) } } as T;
    }
    if (method === 'sessions.create') {
      this.creationCalls++;
      const oldKey = this.creationKeys.has(String(args.idempotencyKey));
      this.creationKeys.add(String(args.idempotencyKey));
      if (this.creationCalls > 1) {
        assert.equal(oldKey, false, 'policy refresh must bypass cached creation payload');
        assert.deepEqual(Object.keys(args).sort(), ['agentId', 'idempotencyKey', 'key']);
      }
      assert.equal(Object.hasOwn(args, 'toolOverrides'), false, 'operator.read/write cannot set session toolOverrides');
      assert.match(String(args.key), /^agent:coordinator-gateway:crewos:/);
      const sessionId = this.scenario === 'wrong_session'
        || (this.scenario === 'session_replaced_on_refresh' && this.creationCalls > 1) ? 'other-session' : 'session-1';
      const entry: Record<string, unknown> = { sessionId, sessionRoot: '/synthetic/agent-workspace',
        permissionMode: 'guarded', communication: { send: 'never', receive: 'never' }, delivery: { kind: 'none' },
        totalTokens: this.scenario === 'session_historical_unknown' ? 10 : 0, totalTokensFresh: true };
      if (this.scenario === 'session_sandbox_off' || (['session_unsafe_on_refresh', 'cached_stale_session'].includes(this.scenario) && this.creationCalls > 1 && !oldKey)) entry.sandboxMode = 'off';
      if (this.scenario === 'session_exec_host') entry.execHost = 'gateway';
      if (this.scenario === 'session_native_runtime') entry.agentRuntimeOverride = 'codex';
      if (this.scenario === 'session_root_changed') entry.sessionRoot = '/unapproved/host';
      return { ok: true, key: args.key, sessionId, runStarted: false,
        ...(this.scenario === 'session_missing_entry' ? {} : { entry }) } as T;
    }
    if (method === 'sessions.list') {
      const active = this.scenario === 'session_active_unknown' || (this.scenario === 'resume_baseline' && !this.waitCalls);
      return { sessions: [{ key: args.search, sessionId: 'session-1', agentId: args.agentId,
        agentRuntime: { id: this.scenario === 'native_effective_runtime' ? 'codex' : 'openclaw' },
        hasActiveRun: active, activeRunIds: active ? ['run-1'] : [] }] } as T;
    }
    if (method === 'sessions.usage') {
      if (this.scenario === 'cache_proof_missing') return { sessions: [] } as T;
      if (this.scenario === 'refresh_forever' || (this.scenario === 'refresh_then_fresh' && this.usageRefreshes++ < 2))
        return { sessions: [], cacheStatus: { status: 'refreshing' } } as T;
      const after = ++this.usageCalls > 1;
      if (!after && this.scenario !== 'resume_baseline' && this.scenario !== 'cost_only_history')
        return { sessions: [], cacheStatus: { status: 'fresh' } } as T;
      return { sessions: [{ key: args.key, sessionId: 'session-1', model: 'gpt-6-luna', modelProvider: 'go', usage: {
        input: this.scenario === 'cost_only_history' ? 0 : !after ? 50 : this.scenario === 'budget' ? 5_000_000 : 100, output: this.scenario === 'cost_only_history' ? 0 : !after ? 10 : 30, cacheRead: this.scenario === 'cost_only_history' ? 0 : !after ? 5 : 10,
        cacheWrite: this.scenario === 'cost_only_history' ? 0 : this.scenario === 'missing_cache_write' ? undefined : !after ? 20 : 40,
        totalTokens: this.scenario === 'cost_only_history' ? 0 : !after ? 85 : this.scenario === 'budget' ? 5_000_080 : 180,
        modelUsage: [{ provider: 'go', model: 'gpt-6-luna' }],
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
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, priceOpenCodeGoUsage('https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna', { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 40 })!.costUsd);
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
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, priceOpenCodeGoUsage('https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna', { input_tokens: 5_000_000, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 40 })!.costUsd);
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
      `agent:coordinator-gateway:crewos:${state.project.id}:coordinator`, 'session-1', 'coordinator-gateway', 'old-request', 'run-1', 'running',
      .001, 50, 10, 5,
      new Date().toISOString());
    state.db.emitEvent(state.project.id, 'gateway_metering_baseline', { schemaVersion: 1, usageSource: 'gateway_estimate',
      roleId: 'coordinator', sessionKey: `agent:coordinator-gateway:crewos:${state.project.id}:coordinator`, sessionId: 'session-1', requestKey: 'old-request',
      pricing: { ...openCodeGoPricingMetadata('gpt-6-luna'), providerId: 'go', model: 'gpt-6-luna', route: 'https://opencode.ai/inference/go/openai/v1' },
      usage: { costUsd: .001, inputTokens: 50, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 20, model: 'gpt-6-luna' } });
    const result = await state.execute();
    assert.equal(result.costUsd, priceOpenCodeGoUsage('https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna', { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 20 })!.costUsd);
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
      `agent:coordinator-gateway:crewos:${state.project.id}:coordinator`, 'session-1', 'coordinator-gateway', 'old-request',
      'unknown', new Date().toISOString());
    await assert.rejects(state.execute(), /GATEWAY_OUTCOME_UNKNOWN/);
    assert.equal(state.gateway.calls.filter((method) => method === 'agent').length, 0);
  } finally { state.db.close(); }
});

test('Gateway refuses missing, broad, changed, or non-effective host policy before model dispatch', async () => {
  for (const scenario of ['policy_missing', 'policy_unapplied', 'sandbox_off', 'host_network', 'host_bind',
    'host_tools_wide', 'agent_tools_override', 'native_model_policy', 'policy_changed', 'missing_effective', 'unsafe_effective']) {
    const state = await setup(scenario);
    try {
      await assert.rejects(state.execute(), /GATEWAY_HOST_POLICY_UNVERIFIED/);
      assert.equal(state.gateway.calls.includes('agent'), false);
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});

test('Gateway legacy unqualified session is not replaced with a new remote session', async () => {
  const state = await setup();
  try {
    state.db.raw.prepare(`INSERT INTO runtime_sessions
      (project_id,role_id,runtime_kind,session_key,session_id,agent_id,state,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(state.project.id, 'coordinator', 'openclaw',
      `crewos:${state.project.id}:coordinator`, 'session-1', 'coordinator-gateway', 'running', new Date().toISOString());
    await assert.rejects(state.execute(), /GATEWAY_SESSION_CHANGED/);
    assert.equal(state.gateway.calls.includes('sessions.create'), false);
    assert.equal(state.gateway.calls.includes('agent'), false);
  } finally { state.db.close(); }
});

test('Gateway waits for a fresh usage cache and keeps the canonical session in its ledger', async () => {
  const state = await setup('refresh_then_fresh');
  try {
    const result = await state.execute();
    assert.equal(result.costUsd, priceOpenCodeGoUsage('https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna', { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 40 })!.costUsd);
    assert.equal(state.gateway.usageRefreshes, 4);
    const row = state.db.raw.prepare('SELECT session_key FROM runtime_sessions WHERE project_id=?')
      .get(state.project.id) as { session_key: string };
    assert.equal(row.session_key, `agent:coordinator-gateway:crewos:${state.project.id}:coordinator`);
  } finally { state.db.close(); }
});

test('Gateway usage readiness respects owner cancellation and the node total duration', async () => {
  for (const external of [true, false]) {
    const state = await setup('refresh_forever');
    try {
      if (external) setTimeout(() => state.controller.abort(new Error('PROJECT_STOPPED')), 30);
      else state.node.agentLimits = { ...state.node.agentLimits, maxDurationMs: 30 };
      await assert.rejects(state.execute(), external ? /GATEWAY_ABORTED/ : /GATEWAY_TIME_LIMIT/);
      assert.equal(state.gateway.calls.includes('agent'), false);
      assert.ok(state.gateway.calls.filter((method) => method === 'sessions.usage').length <= 1);
    } finally { state.db.close(); }
  }
});

test('Gateway permanently refreshing usage stops after a bounded number of reads with no model dispatch', async () => {
  const state = await setup('refresh_forever');
  try {
    await assert.rejects(state.execute(), /GATEWAY_USAGE_STALE/);
    assert.equal(state.gateway.calls.filter((method) => method === 'sessions.usage').length, 8);
    assert.equal(state.gateway.calls.includes('agent'), false);
  } finally { state.db.close(); }
});

test('Gateway cannot assume a missing usage-cache readiness proof means zero cost', async () => {
  const state = await setup('cache_proof_missing');
  try {
    await assert.rejects(state.execute(), /GATEWAY_USAGE_STALE/);
    assert.equal(state.gateway.calls.includes('agent'), false);
  } finally { state.db.close(); }
});

test('Gateway checks a fresh physical session entry and refuses host or native execution overrides', async () => {
  for (const scenario of ['session_sandbox_off', 'session_exec_host', 'session_native_runtime',
    'session_root_changed', 'session_missing_entry', 'session_unsafe_on_refresh', 'cached_stale_session', 'session_replaced_on_refresh', 'native_effective_runtime']) {
    const state = await setup(scenario);
    try {
      await assert.rejects(state.execute(), /GATEWAY_SESSION_POLICY_UNVERIFIED/);
      assert.equal(state.gateway.calls.includes('agent'), false);
    } finally { state.db.close(); }
  }
});

test('Gateway cannot adopt an unowned remote active run or historical paid session as a fresh baseline', async () => {
  for (const scenario of ['session_active_unknown', 'session_historical_unknown']) {
    const state = await setup(scenario);
    try {
      await assert.rejects(state.execute(), /GATEWAY_OUTCOME_UNKNOWN/);
      assert.equal(state.gateway.calls.includes('agent'), false);
    } finally { state.db.close(); }
  }
});

test('Gateway completed local ledger must still match remote usage before another dispatch', async () => {
  const state = await setup('resume_baseline');
  try {
    state.db.raw.prepare(`INSERT INTO runtime_sessions
      (project_id,role_id,runtime_kind,session_key,session_id,agent_id,state,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(state.project.id, 'coordinator', 'openclaw',
      `agent:coordinator-gateway:crewos:${state.project.id}:coordinator`, 'session-1', 'coordinator-gateway', 'completed', new Date().toISOString());
    await assert.rejects(state.execute(), /GATEWAY_METERING_BASELINE_UNKNOWN/);
    assert.equal(state.gateway.calls.includes('agent'), false);
  } finally { state.db.close(); }
});

test('Gateway request cancellation during a shared reconnect cannot dispatch a late RPC', async () => {
  const transport = new OpenClawGatewayTransport({ url: 'ws://127.0.0.1:18789', bootstrapToken: 'fixture',
    identityFile: '/tmp/fixture-identity', deviceTokenFile: '/tmp/fixture-token' });
  let connected!: () => void;
  transport.connect = () => new Promise<void>((resolve) => { connected = resolve; });
  let rpcCalls = 0;
  Object.assign(transport, { client: { request: async () => { rpcCalls++; return {}; } } });
  const controller = new AbortController();
  const pending = transport.request('sessions.usage', {}, { signal: controller.signal });
  controller.abort(new Error('OWNER_STOPPED'));
  await assert.rejects(pending, /OWNER_STOPPED/);
  connected();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(rpcCalls, 0);
});

test('Gateway request deadline includes reconnect time and still refuses a late RPC', async () => {
  const transport = new OpenClawGatewayTransport({ url: 'ws://127.0.0.1:18789', bootstrapToken: 'fixture',
    identityFile: '/tmp/fixture-identity', deviceTokenFile: '/tmp/fixture-token' });
  let connected!: () => void;
  transport.connect = () => new Promise<void>((resolve) => { connected = resolve; });
  let rpcCalls = 0;
  Object.assign(transport, { client: { request: async () => { rpcCalls++; return {}; } } });
  const timeout = AbortSignal.timeout(30);
  const hold = setTimeout(() => {}, 100);
  try { await assert.rejects(transport.request('sessions.usage', {}, { signal: timeout }), { name: 'TimeoutError' }); }
  finally { clearTimeout(hold); }
  connected();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(rpcCalls, 0);
});


test('Gateway executor owner cancellation includes its first connection wait and cannot issue a late RPC', async () => {
  const state = await setup();
  const transport = new OpenClawGatewayTransport({ url: 'ws://127.0.0.1:18789', bootstrapToken: 'fixture',
    identityFile: '/tmp/fixture-identity', deviceTokenFile: '/tmp/fixture-token' });
  let connected!: () => void;
  transport.connect = () => new Promise<void>((resolve) => { connected = resolve; });
  let rpcCalls = 0;
  Object.assign(transport, { client: { request: async () => { rpcCalls++; return {}; } } });
  const executor = new OpenClawGatewayExecutor(state.db, transport, { [`${state.pack.manifest.id}:${state.node.role}`]: 'coordinator-gateway' });
  try {
    const pending = executor.execute({ project: state.project, node: state.node, workspace: state.workspace,
      pack: state.pack, idempotencyKey: 'cancel-connect', signal: state.controller.signal });
    const timer = setTimeout(() => state.controller.abort(new Error('OWNER_STOPPED')), 30);
    await assert.rejects(pending, /GATEWAY_ABORTED/);
    clearTimeout(timer);
    connected();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(rpcCalls, 0);
  } finally { state.db.close(); }
});


test('Gateway snapshots four token classes and pricing without a second budget entry', async () => {
  const state = await setup();
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    await runner.resume(state.project.id);
    const rows = state.db.raw.prepare("SELECT kind,payload_json FROM project_events WHERE project_id=? AND kind IN ('gateway_metering_baseline','gateway_metering_final','agent_execution') ORDER BY seq").all(state.project.id) as Array<{ kind: string; payload_json: string }>;
    assert.deepEqual(rows.map((row) => row.kind), ['gateway_metering_baseline','gateway_metering_final','agent_execution']);
    const final = JSON.parse(rows[1]!.payload_json);
    assert.equal(final.schemaVersion, 1);
    assert.equal(final.usage.cacheWriteTokens, 40);
    assert.equal(final.budget.cacheWriteTokens, 40);
    assert.equal(final.budget.usageSource, 'gateway_estimate');
    assert.equal(final.budget.actualCostVerified, false);
    assert.equal(state.db.getProject(state.project.id)!.spent_usd, final.budget.costUsd);
    assert.equal(JSON.parse(rows[2]!.payload_json).cacheWriteTokens, 40);
  } finally { state.db.close(); }
});

test('Gateway baseline and dispatch marker commit atomically before remote dispatch', async () => {
  const state = await setup();
  try {
    state.db.raw.exec("CREATE TRIGGER deny_gateway_baseline BEFORE INSERT ON project_events WHEN new.kind='gateway_metering_baseline' BEGIN SELECT RAISE(ABORT,'injected baseline write failure'); END");
    await assert.rejects(state.execute(), /GATEWAY_RUNTIME_FAILED/);
    assert.equal(state.gateway.calls.includes('agent'), false);
    const row = state.db.raw.prepare('SELECT state,request_key FROM runtime_sessions WHERE project_id=?').get(state.project.id);
    assert.equal(row!.state, 'idle');
    assert.equal(row!.request_key, null);
  } finally { state.db.close(); }
});

test('Gateway refuses unknown route and missing cache-write count without publishing', async () => {
  for (const scenario of ['unknown_route','missing_cache_write']) {
    const state = await setup(scenario);
    try {
      await assert.rejects(state.execute(), scenario === 'unknown_route' ? /GATEWAY_PRICING_UNVERIFIED/ : /GATEWAY_COST_UNKNOWN/);
      if (scenario === 'unknown_route') assert.equal(state.gateway.calls.includes('agent'), false);
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});

test('Gateway restarted running session with missing or changed pricing baseline cannot redispatch', async () => {
  for (const scenario of ['missing','changed']) {
    const state = await setup('resume_baseline');
    const sessionKey = `agent:coordinator-gateway:crewos:${state.project.id}:coordinator`;
    state.db.raw.prepare(`INSERT INTO runtime_sessions
      (project_id,role_id,runtime_kind,session_key,session_id,agent_id,request_key,active_run_id,state,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(state.project.id,'coordinator','openclaw',sessionKey,'session-1','coordinator-gateway','old-request','run-1','running',new Date().toISOString());
    if(scenario==='changed')state.db.emitEvent(state.project.id,'gateway_metering_baseline',{schemaVersion:1,usageSource:'gateway_estimate',roleId:'coordinator',sessionKey,sessionId:'session-1',requestKey:'old-request',pricing:{...openCodeGoPricingMetadata('gpt-6-luna'),rateHash:'old-price',providerId:'go',model:'gpt-6-luna',route:'https://opencode.ai/inference/go/openai/v1'},usage:{costUsd:.001,inputTokens:50,outputTokens:10,cacheReadTokens:5,cacheWriteTokens:20}});
    state.db.close();
    const db = new CrewDb(path.join(state.root,'data/crewos.sqlite'));
    const gateway = new FakeGateway('resume_baseline');
    const executor = new OpenClawGatewayExecutor(db,gateway,{[`${state.pack.manifest.id}:${state.node.role}`]:'coordinator-gateway'});
    try {
      await assert.rejects(executor.execute({project:state.project,node:state.node,workspace:state.workspace,pack:state.pack,idempotencyKey:'resume',signal:state.controller.signal}),/GATEWAY_METERING_BASELINE_UNKNOWN/);
      assert.equal(gateway.calls.includes('agent'), false);
    } finally { db.close(); }
  }
});


test('Gateway cannot adopt a zero-token legacy session with nonzero reported historical cost', async () => {
  for (const status of ['idle','completed']) {
    const state = await setup('cost_only_history');
    try {
      state.db.raw.prepare(`INSERT INTO runtime_sessions (project_id,role_id,runtime_kind,session_key,session_id,agent_id,state,updated_at) VALUES (?,?,?,?,?,?,?,?)`).run(state.project.id,'coordinator','openclaw',`agent:coordinator-gateway:crewos:${state.project.id}:coordinator`,'session-1','coordinator-gateway',status,new Date().toISOString());
      await assert.rejects(state.execute(), /GATEWAY_METERING_BASELINE_UNKNOWN/);
      assert.equal(state.gateway.calls.includes('agent'), false);
    } finally { state.db.close(); }
  }
});
