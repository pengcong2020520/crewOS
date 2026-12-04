import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { access, cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OpenClawGatewayExecutor } from '../apps/server/src/agents/openclaw-gateway-executor.js';
import { OpenClawGatewayTransport, type GatewayEvent, type GatewayRpc } from '../apps/server/src/agents/openclaw-gateway-transport.js';
import { priceOpenCodeGoUsage } from '../apps/server/src/agents/model-pricing.js';
import { gatewayReceiptSha256, openCodeGoPricingMetadata } from '../apps/server/src/agents/openclaw-gateway-metering.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';

import { FakeGateway } from './fixtures/fake-openclaw-gateway.js';

async function setup(scenario = 'success') {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-gateway-test-'));
  const packDir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const manifestFile = path.join(packDir, 'crew.yaml');
  await writeFile(manifestFile, (await readFile(manifestFile, 'utf8')).replace('runtime: messages-tool-use', 'runtime: openclaw'));
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  // Use the production CrewDb schema so integration cannot hide migration drift.

  const project = db.createProject({ title: 'Gateway 测试', demand: '写范围说明和空问题数组',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const node = pack.workflow.nodes.find((item) => item.id === 'clarify_scope')!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  const gateway = new FakeGateway(scenario);
  const executor = new OpenClawGatewayExecutor(db, gateway, { [`${pack.manifest.id}:${node.role}`]: 'coordinator-gateway' });
  const controller = new AbortController();
  const execute = (idempotencyKey = `${project.id}:${node.id}`) => executor.execute({ project, node, workspace, pack, idempotencyKey, signal: controller.signal });
  return { root, db, pack, project, node, workspace, gateway, executor, controller, execute };
}

test('Gateway rejects remote plaintext and URL-embedded credentials before connecting', () => {
  const config = { bootstrapToken: 'fixture', identityFile: '/tmp/identity.json', deviceTokenFile: '/tmp/device-token.json' };
  assert.throws(() => new OpenClawGatewayTransport({ ...config, url: 'ws://gateway.example.net:18789' }), /GATEWAY_CONFIG_INVALID/);
  assert.throws(() => new OpenClawGatewayTransport({ ...config, url: 'wss://user:pass@gateway.example.net' }), /GATEWAY_CONFIG_INVALID/);
  assert.doesNotThrow(() => new OpenClawGatewayTransport({ ...config, url: 'ws://127.0.0.1:18789' }));
  assert.doesNotThrow(() => new OpenClawGatewayTransport({ ...config, url: 'wss://gateway.example.net' }));
});

test('raw Gateway waits through timeout and returns exact session delta without publishing or charging a project', async () => {
  const state = await setup('timeout_then_ok');
  try {
    const result = await state.execute();
    assert.equal(state.gateway.calls.filter((method) => method === 'agent').length, 1);
    assert.equal(state.gateway.calls.filter((method) => method === 'agent.wait').length, 2);
    assert.equal(state.gateway.calls.filter((method) => method === 'sessions.files.get').length, 2);
    assert.equal(result.costUsd, priceOpenCodeGoUsage('https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna', { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 40 })!.costUsd);
    assert.deepEqual(result.artifacts, { scope_brief: 'Gateway 范围说明', clarify_questions: '[]' });
    assert.equal(result.usageProof.source, 'gateway_usage', 'Raw Gateway evidence is internal audit, not a managed supplier receipt');
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, 0);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='openclaw_agent_tool'")
      .get(state.project.id)!.n, 1);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id)!.n, 0);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM artifact_revisions WHERE project_id=?')
      .get(state.project.id)!.n, 0);
    const ledger = state.db.raw.prepare('SELECT session_id,state FROM runtime_sessions WHERE project_id=?')
      .get(state.project.id) as { session_id: string; state: string };
    assert.equal(ledger.session_id, 'session-1');
    assert.equal(ledger.state, 'completed');
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});

test('raw Gateway rejects missing-cost or changed-file output and preserves known paid cost', async () => {
  for (const scenario of ['missing_cost', 'tampered_file']) {
    const state = await setup(scenario);
    try {
      await assert.rejects(state.execute(), error => {
        assert.ok(error instanceof RuntimeExecutionError);
        assert.equal(error.message, scenario === 'missing_cost' ? 'GATEWAY_COST_UNKNOWN' : 'GATEWAY_OUTPUT_INVALID');
        assert.equal(error.outcome, scenario === 'missing_cost' ? 'unknown' : 'settled');
        if (scenario === 'missing_cost') assert.equal(error.usageProof, undefined);
        else {
          assert.equal(error.incurredCostUsd, priceOpenCodeGoUsage('https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna', { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 40 })!.costUsd);
          assert.equal(error.usageProof?.source, 'gateway_usage');
        }
        return true;
      });
      assert.equal(state.db.getProject(state.project.id)?.spent_usd, 0);
      assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(state.project.id)!.n, 0);
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});

test('raw Gateway budget crossing returns known paid cost without a project charge or checkpoint', async () => {
  const state = await setup('budget');
  try {
    await assert.rejects(state.execute(), error => {
      assert.ok(error instanceof RuntimeExecutionError);
      assert.equal(error.message, 'BUDGET_CIRCUIT_OPEN');
      assert.equal(error.outcome, 'settled');
      assert.equal(error.incurredCostUsd, priceOpenCodeGoUsage('https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna', { input_tokens: 5_000_000, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 40 })!.costUsd);
      assert.equal(error.usageProof?.source, 'gateway_usage');
      return true;
    });
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, 0);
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
    const result = await state.execute('old-request');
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
    'host_tools_wide', 'tool_search_on', 'agent_tools_override', 'native_model_policy', 'policy_changed', 'missing_effective', 'unsafe_effective']) {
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
    const result = await state.execute('old-request');
    assert.equal(result.costUsd, priceOpenCodeGoUsage('https://opencode.ai/inference/go/openai/v1', 'gpt-6-luna', { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 40 })!.costUsd);
    assert.equal(state.gateway.usageRefreshes, 4);
    const row = state.db.raw.prepare('SELECT session_key FROM runtime_sessions WHERE project_id=?')
      .get(state.project.id) as { session_key: string };
    assert.equal(row.session_key, `agent:coordinator-gateway:crewos:${state.project.id}:coordinator`);
  } finally { state.db.close(); }
});

test('Gateway accepts a native fresh zero baseline without model metadata, but never fills missing usage or ignores wrong models', async () => {
  for (const scenario of ['zero', 'missing-token', 'historical-cost', 'wrong-model']) {
    const state = await setup();
    const request = state.gateway.request.bind(state.gateway);
    let sampled = false;
    state.gateway.request = async <T>(method: string, params: unknown,
      options?: Parameters<GatewayRpc['request']>[2]): Promise<T> => {
      const value = await request<T>(method, params, options);
      if (method !== 'sessions.usage' || sampled) return value;
      sampled = true;
      return { cacheStatus: { status: 'fresh' }, sessions: [{ key: (params as { key: string }).key,
        sessionId: 'session-1', ...(scenario === 'wrong-model' ? { model: 'other-model' } : {}),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: scenario === 'missing-token' ? undefined : 0,
          totalTokens: 0, totalCost: scenario === 'historical-cost' ? .001 : 0, missingCostEntries: 0 } }] } as T;
    };
    try {
      if (scenario === 'zero') {
        const result = await state.execute();
        assert.ok(result.costUsd > 0);
        assert.equal(state.gateway.agentParams.length, 1);
      } else {
        await assert.rejects(state.execute(), scenario === 'missing-token' ? /GATEWAY_COST_UNKNOWN/ : /GATEWAY_PRICING_UNVERIFIED/);
        assert.equal(state.gateway.agentParams.length, 0);
      }
    } finally { state.db.close(); }
  }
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


test('raw Gateway snapshots four token classes and pricing without creating a formal project charge', async () => {
  const state = await setup();
  try {
    const result = await state.execute();
    const rows = state.db.raw.prepare("SELECT kind,payload_json FROM project_events WHERE project_id=? AND kind IN ('gateway_metering_baseline','gateway_metering_final','agent_execution') ORDER BY seq").all(state.project.id) as Array<{ kind: string; payload_json: string }>;
    assert.deepEqual(rows.map((row) => row.kind), ['gateway_metering_baseline','gateway_metering_final','agent_execution']);
    const final = JSON.parse(rows[1]!.payload_json);
    assert.equal(final.schemaVersion, 1);
    assert.equal(final.usage.cacheWriteTokens, 40);
    assert.equal(final.budget.cacheWriteTokens, 40);
    assert.equal(final.budget.usageSource, 'gateway_estimate');
    assert.equal(final.budget.actualCostVerified, false);
    assert.equal(result.costUsd, final.budget.costUsd);
    assert.equal(result.usageProof.source, 'gateway_usage');
    assert.equal(state.db.getProject(state.project.id)!.spent_usd, 0);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?').get(state.project.id)!.n, 0);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM artifact_revisions WHERE project_id=?').get(state.project.id)!.n, 0);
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
      await assert.rejects(executor.execute({project:state.project,node:state.node,workspace:state.workspace,pack:state.pack,idempotencyKey:'old-request',signal:state.controller.signal}),/GATEWAY_METERING_BASELINE_UNKNOWN/);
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

test('Gateway uses the durable attempt key and a fresh stable output namespace, not an older run file', async () => {
  const state = await setup();
  try {
    await state.execute();
    const request = state.gateway.agentParams[0]!;
    const prefix = createHash('sha256').update(`attempt:${state.project.id}:${state.node.id}`).digest('hex');
    assert.equal(request.idempotencyKey, `${state.project.id}:${state.node.id}`);
    assert.ok(state.gateway.collectedPaths.length > 0);
    for (const file of state.gateway.collectedPaths) assert.ok(file.startsWith(`outputs/${prefix}/`));
    assert.ok(String(request.message).includes(`outputs/${prefix}/brief/scope-brief.md`));
    assert.match(String(request.message), /项目文档写作标准 v1/);
    assert.match(String(request.message), /非检索结果/);
    assert.equal((state.db.raw.prepare('SELECT request_key FROM runtime_sessions WHERE project_id=?')
      .get(state.project.id) as { request_key: string }).request_key, request.idempotencyKey);
  } finally { state.db.close(); }
});

test('a generic Gateway cannot enable managed short paths without a broker or a canonical trusted workspace', async () => {
  const state = await setup();
  try {
    const brokerBinding = { expectedLocalBaseUrl: 'http://127.0.0.1:23123/v1',
      pricingOrigin: 'https://opencode.ai/inference/go/openai/v1' as const };
    for (const options of [
      { managedExpectedWorkspace: '/synthetic/workspace' },
      { managedExpectedWorkspace: '/synthetic/../synthetic/workspace', brokerBinding },
      { managedExpectedWorkspace: '/synthetic/agent-workspace', brokerBinding },
    ]) {
      const executor = new OpenClawGatewayExecutor(state.db, state.gateway,
        { [`${state.pack.manifest.id}:${state.node.role}`]: 'coordinator-gateway' }, options);
      await assert.rejects(executor.execute({ project: state.project, node: state.node, workspace: state.workspace,
        pack: state.pack, idempotencyKey: 'short-path-unauthorized', signal: state.controller.signal }),
      /GATEWAY_MANAGED_WORKSPACE_UNVERIFIED/);
    }
    assert.equal(state.gateway.agentParams.length, 0);
  } finally { state.db.close(); }
});

test('Gateway classifies preflight, confirmed cancellation and incomplete cancellation distinctly', async () => {
  for (const [scenario, expected] of [['policy_missing', 'not_started'], ['stop', 'settled'],
    ['stop_not_idle', 'unknown'], ['stop_missing_usage', 'unknown'], ['ack_lost', 'unknown']] as const) {
    const state = await setup(scenario);
    try {
      const running = state.execute();
      const timer = scenario.startsWith('stop') ? setTimeout(() => state.controller.abort(), 40) : undefined;
      await assert.rejects(running, error => {
        assert.ok(error instanceof RuntimeExecutionError);
        assert.equal(error.outcome, expected, scenario);
        if (scenario === 'stop') {
          assert.ok(error.incurredCostUsd > 0);
          assert.equal(error.usageProof?.source, 'gateway_usage');
          assert.equal(error.usageProof?.usageComplete, true);
          assert.equal(error.usageProof?.settled, true);
        } else assert.equal(error.usageProof, undefined);
        return true;
      });
      if (timer) clearTimeout(timer);
      if (expected === 'unknown') {
        assert.equal((state.db.raw.prepare('SELECT state FROM runtime_sessions WHERE project_id=?')
          .get(state.project.id) as { state: string }).state, 'unknown');
        const count = state.gateway.agentParams.length;
        const executor = new OpenClawGatewayExecutor(state.db, state.gateway,
          { [`${state.pack.manifest.id}:${state.node.role}`]: 'coordinator-gateway' });
        await assert.rejects(executor.execute({ project: state.project, node: state.node, pack: state.pack,
          workspace: state.workspace, signal: new AbortController().signal, idempotencyKey: 'manual-new-attempt' }),
        (error: unknown) => error instanceof RuntimeExecutionError && error.outcome === 'unknown');
        assert.equal(state.gateway.agentParams.length, count);
      }
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});

test('Gateway recovery database failure preserves paid cost and unknown intent instead of pretending no model started', async () => {
  const state = await setup();
  try {
    state.db.raw.exec(`CREATE TRIGGER deny_gateway_completed BEFORE UPDATE ON runtime_sessions
      WHEN new.state='completed' BEGIN SELECT RAISE(ABORT,'injected completion write failure'); END`);
    await assert.rejects(state.execute(), error => {
      assert.ok(error instanceof RuntimeExecutionError);
      assert.equal(error.message, 'GATEWAY_RECOVERY_LEDGER_FAILED');
      assert.equal(error.outcome, 'unknown');
      assert.ok(error.incurredCostUsd > 0);
      return true;
    });
    assert.equal(state.gateway.agentParams.length, 1);
    assert.equal((state.db.raw.prepare('SELECT state FROM runtime_sessions WHERE project_id=?')
      .get(state.project.id) as { state: string }).state, 'unknown');
    await assert.rejects(state.execute(), /GATEWAY_OUTCOME_UNKNOWN/);
    assert.equal(state.gateway.agentParams.length, 1);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});

test('Gateway marks the paid boundary synchronously and proves the exact persisted final receipt', async () => {
  const state = await setup();
  try {
    let marked = 0;
    const result = await state.executor.execute({ project: state.project, node: state.node, pack: state.pack,
      workspace: state.workspace, idempotencyKey: 'stable-external-attempt', signal: state.controller.signal,
      runtimeAttempt: { attemptId: 'outer-attempt', markDispatched: () => {
        assert.equal(state.gateway.agentParams.length, 0);
        assert.equal((state.db.raw.prepare('SELECT state FROM runtime_sessions WHERE project_id=?')
          .get(state.project.id) as { state: string }).state, 'dispatching');
        marked++;
      } } });
    assert.equal(marked, 1);
    assert.deepEqual(Object.keys(result.usageProof).sort(), ['receiptSha256', 'requestKey', 'settled', 'source', 'usageComplete']);
    assert.equal(result.usageProof.source, 'gateway_usage');
    assert.equal(result.usageProof.requestKey, 'stable-external-attempt');
    assert.equal(result.usageProof.settled, true);
    assert.equal(result.usageProof.usageComplete, true);
    const row = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='gateway_metering_final'")
      .get(state.project.id) as { payload_json: string };
    assert.equal(result.usageProof.receiptSha256, gatewayReceiptSha256(JSON.parse(row.payload_json)));
    assert.equal(JSON.parse(row.payload_json).requestKey, result.usageProof.requestKey);
  } finally { state.db.close(); }
});

test('Gateway cannot pay when markDispatched fails and cannot attest a final receipt that did not persist', async () => {
  for (const scenario of ['marker', 'receipt']) {
    const state = await setup();
    try {
      if (scenario === 'receipt') state.db.raw.exec(`CREATE TRIGGER ignore_gateway_receipt BEFORE INSERT ON project_events
        WHEN new.kind='gateway_metering_final' BEGIN SELECT RAISE(IGNORE); END`);
      await assert.rejects(state.executor.execute({ project: state.project, node: state.node, pack: state.pack,
        workspace: state.workspace, idempotencyKey: 'explicit-attempt', signal: state.controller.signal,
        runtimeAttempt: { attemptId: 'outer-attempt', markDispatched: () => {
          if (scenario === 'marker') throw new Error('OUTER_MARK_FAILED');
        } } }), error => {
        assert.ok(error instanceof RuntimeExecutionError);
        assert.equal(error.attemptId, 'outer-attempt');
        assert.equal(error.outcome, scenario === 'marker' ? 'not_started' : 'unknown');
        assert.equal(error.usageProof, undefined);
        if (scenario === 'receipt') assert.ok(error.incurredCostUsd > 0);
        return true;
      });
      assert.equal(state.gateway.agentParams.length, scenario === 'marker' ? 0 : 1);
    } finally { state.db.close(); }
  }
});
