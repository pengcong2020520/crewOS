import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ManagedOpenClawGatewayExecutor, OPENCLAW_NATIVE_FILE_TOOL_HASHES,
  type GatewayBrokerFactory, type GatewayBrokerReceipt } from '../apps/server/src/agents/openclaw-managed-gateway.js';
import { gatewayReceiptSha256 } from '../apps/server/src/agents/openclaw-gateway-metering.js';
import { managedGatewayConfig } from '../apps/server/src/agents/openclaw-managed-host.js';
import { loadGatewayRoleBootstrap } from '../apps/server/src/agents/openclaw-role-bootstrap.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import { DurableRuntimeExecutor } from '../apps/server/src/agents/durable-runtime-executor.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { FakeGateway } from './fixtures/fake-openclaw-gateway.js';

async function fixture(t: TestContext, scenario = 'success',
  limits: ConstructorParameters<typeof ManagedOpenClawGatewayExecutor>[1]['limits'] = { maxRequests: 3, budgetUsd: .09, maxRequestBytes: 57 * 1024 }) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-managed-gateway-'));
  const dir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.resolve('crews/mvp-brief-spec-crew'), dir, { recursive: true });
  const pack = await loadCrewPack(dir); pack.manifest.roles[0]!.runtime = 'openclaw';
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });

  const project = db.createProject({ title: '本地托管夹具', demand: '合成范围说明', chatId: 'chat', rootId: 'thread', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const node = pack.workflow.nodes.find(node => node.id === 'clarify_scope')!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, dir);
  const privatePath = path.join(root, 'managed'); await mkdir(privatePath, { mode: 0o700 });
  const privateRoot = await realpath(privatePath);
  const brokers: Array<{ options: Parameters<GatewayBrokerFactory>[0]; receipts: GatewayBrokerReceipt[]; closed: boolean }> = [];
  const gateways: FakeGateway[] = [];
  let hosts = 0; let stopped = 0; let marked = 0;
  const hostDirectories: string[] = [];
  const controller = new AbortController();
  const deadline = new AbortController();
  let enteredWait = () => {};
  const waitEntered = new Promise<void>(resolve => { enteredWait = resolve; });
  const startBroker: GatewayBrokerFactory = async options => {
    assert.equal(options.apiKey, 'supplier-secret-fixture'); await options.claimSession();
    const state = { options, receipts: [] as GatewayBrokerReceipt[], closed: false }; brokers.push(state);
    return { baseUrl: `http://127.0.0.1:${20000 + brokers.length}/v1`, capability: 'short-lived-capability',
      snapshot: () => ({ attempted: state.receipts.filter(r => r.status === 'started').length,
        completed: state.receipts.filter(r => r.status === 'completed').length,
        unknown: state.receipts.filter(r => r.status === 'unknown').length,
        ...(scenario.startsWith('round-limit') ? {lastRejection:scenario==='round-limit-busy'?'ACP_BROKER_ATTEMPT_BLOCKED':'ACP_BROKER_REQUEST_LIMIT'} : {}),
        costUsd: state.receipts.filter(r => r.status !== 'started').reduce((sum,r) => sum + (r.costUsd ?? 0),0) }),
      close: async () => { if (scenario.includes('broker-close-fails')) throw new Error('BROKER_CLOSE_UNCONFIRMED'); state.closed = true; } };
  };
  const executor = new ManagedOpenClawGatewayExecutor(db, { privateRoot, apiKey: 'supplier-secret-fixture',
    nodePath: '/fixed/node', openclawEntry: '/fixed/openclaw.mjs', dockerHost: 'unix:///fixed/docker.sock', sandboxImage: 'sha256:' + 'a'.repeat(64),
    limits, startBroker,
    ...(scenario === 'round-limit-timeout' ? { deadlineSignal: deadline.signal } : {}),
    toolDefinitions: ['read', 'write', 'edit', 'apply_patch'].map(name => ({ type: 'function', name, parameters: { type: 'object' } })),
    launchHost: async options => {
      hosts++; assert.equal(JSON.stringify(options).includes('supplier-secret-fixture'), false);
      hostDirectories.push(options.directory);
      assert.equal(options.capability, 'short-lived-capability');
      if (scenario === 'slow-start') await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 350);
        options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
        if (options.signal.aborted) { clearTimeout(timer); reject(options.signal.reason); }
      });
      const state = brokers.at(-1)!; const gateway = new FakeGateway(
        scenario === 'abort-active' ? 'stop' : scenario === 'wrong-output-dir' ? 'wrong_output_dir'
          : scenario === 'historical-session' ? 'session_historical_unknown' : 'success',
        'crewos', options.brokerBaseUrl,
        scenario === 'workspace-mismatch' ? '/different/attempt/workspace' : path.join(options.directory, 'workspace'));
      gateways.push(gateway);
      const request = gateway.request.bind(gateway);
      gateway.request = async (method, params, signal) => {
        if (method === 'agent.wait') enteredWait();
        if(method==='agent.wait' && scenario.startsWith('round-limit')) {
          if(scenario==='round-limit-abort') controller.abort();
          if(scenario==='round-limit-timeout') deadline.abort(new Error('DEADLINE_EXPIRED'));
          throw new Error('GATEWAY_RUN_FAILED');
        }
        if (method === 'sessions.usage' && gateway.agentParams.length > 0
          && ['withheld-only', 'no-meter-success'].includes(scenario)) throw new Error('GATEWAY_USAGE_UNAVAILABLE');
        if (method === 'agent') {
          state.options.markDispatched();
          if (scenario === 'zero-rejected') throw new Error('ACP_BROKER_TOOL_SCHEMA_DENIED');
          const intent: GatewayBrokerReceipt = { requestId: `vendor-request-${hosts}`, ordinal: 1, status: 'started' };
          const final: GatewayBrokerReceipt = { ...intent, status: scenario === 'unknown' ? 'unknown' : 'completed', costUsd: .0002,
            inputTokens: scenario === 'mismatch' ? 999 : 150, outputTokens: 30, cacheReadTokens: 10, usageComplete: true,
            usageSource: 'vendor_list_cost', provider: 'opencode-go', model: 'gpt-6-luna', inputTokenSemantics: 'provider-inclusive-input' };
          const only = scenario.startsWith('withheld-only');
          if (!only) {
            if (scenario === 'incomplete-bad-prefix') final.inputTokens = 999;
            if (scenario === 'incomplete-nonterminal') final.errorCode = 'ACP_BROKER_VENDOR_INCOMPLETE';
            state.receipts.push(intent); await state.options.recordReceipt(intent);
            state.receipts.push(final);
            if (scenario === 'journal-fails') throw new Error('FINAL_RECEIPT_FSYNC_FAILED');
            await state.options.recordReceipt(final);
            if (scenario === 'extra-invalid-status') {
              const corrupt = { requestId: 'unrecognized-row', ordinal: 1, status: 'invalid-status' } as unknown as GatewayBrokerReceipt;
              state.receipts.push(corrupt); await state.options.recordReceipt(corrupt);
            }
          }
          if (scenario.startsWith('incomplete') || scenario === 'limit-after-success' || only) {
            const next: GatewayBrokerReceipt = { requestId: `withheld-request-${hosts}`, ordinal: only ? 1 : 2, status: 'started' };
            const last: GatewayBrokerReceipt = { ...next, status: 'completed', costUsd: .0003, inputTokens: 100,
              outputTokens: 2048, cacheReadTokens: 50, usageComplete: true, usageSource: 'vendor_list_cost', provider:'opencode-go',
              model:'gpt-6-luna',inputTokenSemantics:'provider-inclusive-input',errorCode: scenario === 'limit-after-success'
                ? 'ACP_BROKER_VENDOR_LIMIT_BREACH' : 'ACP_BROKER_VENDOR_INCOMPLETE' };
            if (scenario === 'incomplete-unknown-code') last.errorCode = 'UNREVIEWED_ERROR';
            if (scenario === 'incomplete-missing-usage') last.usageComplete = undefined;
            if (scenario === 'incomplete-unknown-receipt') last.status = 'unknown';
            if (scenario === 'incomplete-nonterminal') delete last.errorCode;
            state.receipts.push(next); await state.options.recordReceipt(next);
            state.receipts.push(last); await state.options.recordReceipt(last);
          }
        }
        return request(method, params, signal);
      };
      return { gateway, stop: async () => { stopped++; if (scenario.includes('stop-fails')) throw new Error('HOST_EXIT_UNCONFIRMED'); } };
    } });
  const inputFor = (key = 'attempt-one') => ({ project, node, workspace, pack, idempotencyKey: key, signal: controller.signal });
  const execute = (key = 'attempt-one') => executor.execute({ ...inputFor(key),
    runtimeAttempt: { attemptId: key, markDispatched: () => { marked++; } } });
  return { root, db, project, node, pack, workspace, execute, executor, inputFor, brokers, gateways,
    hostDirectories, controller, waitEntered, counters: () => ({ hosts, stopped, marked }) };
}

test('complete withheld terminal bills settle as failure and audit only the successfully forwarded subtotal', async t => {
  for (const scenario of ['incomplete-after-success', 'limit-after-success']) {
    const f = await fixture(t, scenario);
    await assert.rejects(f.execute(), error => {
      assert(error instanceof RuntimeExecutionError); assert.equal(error.outcome,'settled');
      assert.equal(error.incurredCostUsd,.0005); assert.equal(error.inputTokens,190);
      assert.equal(error.outputTokens,2078); assert.equal(error.cacheReadTokens,60);
      assert(error.usageProof); return true;
    });
    const event=f.db.raw.prepare("SELECT payload_json FROM project_events WHERE kind='gateway_broker_receipts'").get() as {payload_json:string};
    const p=JSON.parse(event.payload_json);assert.deepEqual(p.forwardedRequestOrdinals,[1]);assert.deepEqual(p.withheldRequestOrdinals,[2]);
    assert.equal(p.receipts.filter((r:GatewayBrokerReceipt)=>r.status==='completed').length,2);
    assert.equal(p.nativeAudit,'matched_forwarded_subtotal');assert.equal(p.gatewayBudgetAudit.outputTokens,30);
    assert.equal((f.db.raw.prepare('SELECT state FROM runtime_sessions').get() as {state:string}).state,'completed');
  }
});

test('a first withheld response can settle complete bills without fabricating unavailable native usage', async t => {
  const f=await fixture(t,'withheld-only');
  await assert.rejects(f.execute(), error=>{
    assert(error instanceof RuntimeExecutionError);assert.equal(error.outcome,'settled');assert.equal(error.incurredCostUsd,.0003);
    assert.equal(error.inputTokens,50);assert.equal(error.outputTokens,2048);assert.equal(error.cacheReadTokens,50);assert(error.usageProof);return true;
  });
  const p=JSON.parse((f.db.raw.prepare("SELECT payload_json FROM project_events WHERE kind='gateway_broker_receipts'").get() as {payload_json:string}).payload_json);
  assert.equal(p.nativeAudit,'unavailable_no_forwarded_response');assert.equal(p.gatewayMetering,null);assert.equal(p.gatewayBudgetAudit,null);
  assert.deepEqual(p.forwardedRequestOrdinals,[]);assert.deepEqual(p.withheldRequestOrdinals,[1]);
});

test('withheld classification cannot excuse unknown usage, unreviewed errors, nonterminal failures or a mismatched prefix', async t => {
  for(const scenario of ['incomplete-unknown-code','incomplete-missing-usage','incomplete-unknown-receipt',
    'incomplete-nonterminal','incomplete-bad-prefix','withheld-only-nonzero-meter','no-meter-success','extra-invalid-status',
    'incomplete-stop-fails','incomplete-broker-close-fails']){
    const f=await fixture(t,scenario);
    await assert.rejects(f.execute(),error=>{assert(error instanceof RuntimeExecutionError);assert.equal(error.outcome,'unknown');assert.equal(error.usageProof,undefined);return true;});
    assert.equal((f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='gateway_broker_receipts'").get() as {n:number}).n,0);
  }
});

test('durable replay of a settled withheld failure keeps the billed attempt and does not launch a new model route',async t=>{
  const f=await fixture(t,'incomplete-after-success');const durable=new DurableRuntimeExecutor(f.db,'openclaw',f.executor);
  for(let i=0;i<2;i++)await assert.rejects(durable.execute(f.inputFor('one-owner-intent')),error=>{
    assert(error instanceof RuntimeExecutionError);assert.equal(error.outcome,'settled');assert.equal(error.incurredCostUsd,.0005);return true;
  });
  assert.equal(f.counters().hosts,1);const row=f.db.raw.prepare('SELECT state,cost_known,cost_usd FROM runtime_attempts').get() as {state:string;cost_known:number;cost_usd:number};
  assert.equal(row.state,'settled');assert.equal(row.cost_known,1);assert.equal(row.cost_usd,.0005);
  assert.equal((f.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get() as {n:number}).n,0);
});

test('managed Gateway binds each attempt to a private cap and bills the durable supplier receipt once', async t => {
  const f = await fixture(t); const result = await f.execute();
  assert.equal(result.costUsd, .0002);
  assert.equal(result.usageProof.source, 'gateway_broker_receipts');
  assert.equal(result.usageProof.requestKey, 'attempt-one');
  assert.match(result.usageProof.receiptSha256, /^[a-f0-9]{64}$/);
  assert.equal(f.brokers[0]!.options.maxRequests, 3);
  assert.equal(f.brokers[0]!.options.budgetUsd, .09);
  assert.equal(f.brokers[0]!.options.policy.toolDefinitionHashes.length, 4);
  assert.equal(f.brokers[0]!.closed, true);
  assert.deepEqual(f.counters(), { hosts: 1, stopped: 1, marked: 1 });
  assert.equal(f.db.getProject(f.project.id)!.spent_usd, 0, 'Only the outer durable workflow may add project cost');
  await f.execute('attempt-two');
  assert.notEqual(f.hostDirectories[0], f.hostDirectories[1], 'Each short path is rooted in a different private host');
  assert.deepEqual(f.gateways.map(gateway => gateway.collectedPaths), [
    ['outputs/current/brief/scope-brief.md', 'outputs/current/brief/questions.json'],
    ['outputs/current/brief/scope-brief.md', 'outputs/current/brief/questions.json']]);
  assert.ok(f.gateways.every(gateway => String(gateway.agentParams[0]?.message)
    .includes('outputs/current/brief/scope-brief.md')));
  assert.equal((f.db.raw.prepare("SELECT count(*) n FROM project_events WHERE kind='gateway_runtime_session_archived'").get() as { n: number }).n, 1);
  await assert.rejects(f.execute('attempt-two'), /EEXIST/);
  assert.equal(f.counters().hosts, 2);
});

test('managed short paths require the exact fresh host workspace before any model dispatch', async t => {
  for (const scenario of ['workspace-mismatch', 'historical-session']) {
    const f = await fixture(t, scenario);
    await assert.rejects(f.execute(), error => error instanceof RuntimeExecutionError
      && error.outcome === 'not_started' && error.incurredCostUsd === 0);
    assert.equal(f.gateways[0]?.agentParams.length, 0);
    assert.equal(f.counters().marked, 0);
    assert.equal(f.brokers[0]?.closed, true);
    assert.equal((f.db.raw.prepare("SELECT count(*) n FROM project_events WHERE kind='gateway_output_collect'").get() as { n: number }).n, 0);
  }
});

test('managed collection rejects a file returned from a near-miss output directory', async t => {
  const f = await fixture(t, 'wrong-output-dir');
  await assert.rejects(f.execute(), error => error instanceof RuntimeExecutionError
    && error.outcome === 'settled' && error.incurredCostUsd === .0002);
  assert.deepEqual(f.gateways[0]?.collectedPaths, ['outputs/current/brief/scope-brief.md']);
  assert.equal((f.db.raw.prepare("SELECT count(*) n FROM project_events WHERE kind='gateway_output_collect'").get() as { n: number }).n, 0);
  assert.equal((f.db.raw.prepare('SELECT count(*) n FROM step_checkpoints').get() as { n: number }).n, 0);
});

test('unknown receipts, mismatched token totals and unconfirmed host exit retain cost and never return accepted output', async t => {
  for (const scenario of ['unknown', 'mismatch', 'stop-fails', 'journal-fails']) {
    const f = await fixture(t, scenario);
    await assert.rejects(f.execute(), error => {
      assert.ok(error instanceof RuntimeExecutionError); assert.equal(error.outcome, 'unknown');
      assert.equal(error.incurredCostUsd, .0002); assert.equal(error.usageProof, undefined); return true;
    });
    assert.equal(f.brokers[0]!.closed, true);
    assert.equal((f.db.raw.prepare("SELECT count(*) n FROM project_events WHERE kind='gateway_broker_receipts'").get() as { n: number }).n, 0);
  }
});

test('a previous unresolved physical session cannot be archived or replaced with another Gateway', async t => {
  const f = await fixture(t);
  f.db.raw.prepare(`INSERT INTO runtime_sessions(project_id,role_id,runtime_kind,session_key,session_id,state,updated_at)
    VALUES (?,?,'openclaw','old-key','old-id','unknown',?)`).run(f.project.id, f.node.role!, new Date().toISOString());
  await assert.rejects(f.execute(), error => error instanceof RuntimeExecutionError && error.outcome === 'unknown');
  assert.equal(f.brokers.length, 0); assert.equal(f.counters().hosts, 0);
  assert.equal((f.db.raw.prepare('SELECT session_id FROM runtime_sessions').get() as { session_id: string }).session_id, 'old-id');
});

test('a closed parent broker with zero external attempts proves zero fee after a local rejection, permitting explicit retry', async t => {
  const f = await fixture(t, 'zero-rejected');
  for (const key of ['zero-one', 'zero-owner-retry']) {
    await assert.rejects(f.execute(key), error => {
      assert.ok(error instanceof RuntimeExecutionError);
      assert.equal(error.outcome, 'settled'); assert.equal(error.incurredCostUsd, 0);
      assert.equal(error.usageProof?.source, 'gateway_broker_receipts');
      assert.equal(error.usageProof?.requestKey, key); return true;
    });
  }
  assert.equal(f.counters().hosts, 2);
  const row = f.db.raw.prepare("SELECT payload_json FROM project_events WHERE kind='gateway_broker_receipts' ORDER BY seq LIMIT 1")
    .get() as { payload_json: string };
  const proof = JSON.parse(row.payload_json);
  assert.equal(proof.vendorNeverDispatched, true);
  assert.equal(proof.snapshot.attempted, 0); assert.deepEqual(proof.receipts, []);
  assert.equal(proof.gatewayMeteringSha256, null);
});

test('native host config has no provider fallback, ambient credential or unsafe file tool', async t => {
  const f = await fixture(t);
  const roleBootstrap = await loadGatewayRoleBootstrap(f.pack, f.project, f.node);
  const config = managedGatewayConfig({ directory: '/private/attempt', nodePath: '/node', openclawEntry: '/openclaw.mjs',
    dockerHost: 'unix:///docker.sock', sandboxImage: 'sha256:' + 'a'.repeat(64), brokerBaseUrl: 'http://127.0.0.1:22222/v1',
    capability: 'short-cap', roleBootstrap, signal: new AbortController().signal }, 33333, 'private-gateway-token');
  assert.equal(config.models.providers.go.apiKey, 'short-cap');
  assert.equal(config.models.providers.go.baseUrl, 'http://127.0.0.1:22222/v1');
  assert.deepEqual(config.tools.allow, ['read', 'write', 'edit', 'apply_patch']);
  assert.equal(config.tools.toolSearch, false); assert.equal(config.tools.codeMode, false);
  assert.equal(config.agents.defaults.sandbox.docker.network, 'none');
  assert.equal(config.agents.defaults.sandbox.workspaceAccess, 'none');
  assert.equal(config.agents.defaults.sandbox.docker.user, '0:0', 'Rootless UID 0 maps to the unprivileged host owner');
  assert.equal(config.agents.defaults.models['go/gpt-6-luna'].agentRuntime.id, 'openclaw');
  assert.deepEqual(config.agents.defaults.skipOptionalBootstrapFiles, ['USER.md']);
  assert.deepEqual(config.agents.entries.crewos.skills, f.node.skills);
});

test('the default broker whitelist matches the real pinned Responses file tools, not the implicit installed-skill alias', async () => {
  const definitions = JSON.parse(await readFile(path.resolve('test/fixtures/openclaw-tools-2026.11.12.json'), 'utf8')) as Array<{ type: string; name: string }>;
  assert.deepEqual(definitions.map(tool => tool.name), ['apply_patch', 'edit', 'read', 'write']);
  assert.ok(definitions.every(tool => tool.type === 'function'));
  assert.deepEqual(definitions.map(gatewayReceiptSha256), [...OPENCLAW_NATIVE_FILE_TOOL_HASHES]);
});

test('owner abort closes the parent supplier outlet immediately while retaining a completely billed cancelled turn', async t => {
  const f = await fixture(t, 'abort-active');
  const outcome = f.execute().then(() => undefined, (error: unknown) => error);
  await f.waitEntered;
  f.controller.abort();
  assert.equal(f.brokers[0]!.closed, true, 'The parent outlet must close before remote reconciliation finishes');
  assert.equal(f.counters().stopped, 1, 'Host stop must start synchronously, without waiting for agent.wait to settle');
  const error = await outcome;
  assert.ok(error instanceof RuntimeExecutionError);
  assert.equal(error.incurredCostUsd, .0002);
  assert.equal(error.outcome, 'settled');
  assert.equal(error.usageProof?.source, 'gateway_broker_receipts');
  assert.equal(f.counters().stopped, 1);
});

test('trusted large-context limits reserve each request conservatively without reducing the total turn count', async t => {
  const f = await fixture(t, 'success', { maxRequests: 8, budgetUsd: .3, maxRequestBytes: 256 * 1024, maxOutputTokens: 2048 });
  await f.execute();
  const options = f.brokers[0]!.options;
  assert.equal(options.maxRequests, 8);
  assert.equal(options.maxRequestBytes, 256 * 1024);
  assert.equal(options.maxOutputTokens, 2048);
  assert.equal(options.requestReserveUsd, .132608);
  for (const invalid of [{ maxRequestBytes: 256 * 1024 + 1, maxOutputTokens: 2048 },
    { maxRequestBytes: 256 * 1024, maxOutputTokens: 4097 }, { maxRequestBytes: 256 * 1024, maxOutputTokens: 0 }]) {
    const denied = await fixture(t, 'success', { ...invalid, maxRequests: 8, budgetUsd: .3 });
    await assert.rejects(denied.execute(), /GATEWAY_MANAGED_BUDGET_INVALID/);
    assert.equal(denied.brokers.length, 0);
  }
});

test('the actual configured 4096 response bound reaches the native catalog and chunked file-writing prompt', async t => {
  const f=await fixture(t,'success',{maxRequests:8,budgetUsd:.3,maxRequestBytes:256*1024,maxOutputTokens:4096});
  await f.execute();assert.equal(f.brokers[0]!.options.maxOutputTokens,4096);assert.equal(f.brokers[0]!.options.requestReserveUsd,.134144);
  const message=String(f.gateways[0]!.agentParams[0]!.message);assert.match(message,/4096 output tokens/);assert.match(message,/分块 write\/edit/);
});

test('declarative request rounds tighten the host cap while unsupported native tool-count limits fail before dispatch', async t => {
  const f = await fixture(t);
  f.node.agentLimits = { maxRounds: 1 };
  await f.execute();
  assert.equal(f.brokers[0]!.options.maxRequests, 1);
  const unsupported = await fixture(t);
  unsupported.node.agentLimits = { maxToolCalls: 24 };
  await assert.rejects(unsupported.execute(), /GATEWAY_MAX_TOOL_CALLS_UNSUPPORTED/);
  assert.equal(unsupported.brokers.length, 0);
});

test('managed host accepts 24 rounds, rejects 25 before claiming a broker, and nodes can only tighten the cap',async t=>{
  for(const nodeRounds of [undefined,5]) {
    const f=await fixture(t,'success',{maxRequests:24,budgetUsd:.3,maxRequestBytes:256*1024,maxOutputTokens:4096});
    if(nodeRounds!==undefined) f.node.agentLimits={maxRounds:nodeRounds};
    await f.execute();assert.equal(f.brokers[0]!.options.maxRequests,nodeRounds??24);
    assert.equal(f.brokers[0]!.options.budgetUsd,.3);assert.equal(f.brokers[0]!.options.timeoutMs,180_000);
  }
  const denied=await fixture(t,'success',{maxRequests:25,budgetUsd:.3,maxRequestBytes:256*1024,maxOutputTokens:4096});
  denied.node.agentLimits={maxRounds:1};
  await assert.rejects(denied.execute(),/GATEWAY_MANAGED_BUDGET_INVALID/);assert.equal(denied.brokers.length,0);
});

test('round-limit failure keeps complete settled bills, while owner stop, total timeout and other denials retain priority',async t=>{
  for(const [scenario,expected] of [['round-limit','GATEWAY_REQUEST_LIMIT'],['round-limit-abort','GATEWAY_ABORTED'],
    ['round-limit-timeout','GATEWAY_TIME_LIMIT'],['round-limit-busy','GATEWAY_RUN_FAILED'],['round-limit-below','GATEWAY_RUN_FAILED']]) {
    const f=await fixture(t,scenario!,{maxRequests:scenario==='round-limit-below'?3:1,budgetUsd:.09,maxRequestBytes:57*1024});
    await assert.rejects(f.execute(),error=>{
      assert(error instanceof RuntimeExecutionError);assert.equal(error.message,expected);
      assert.equal(error.outcome,'settled');assert.equal(error.incurredCostUsd,.0002);assert(error.usageProof);return true;
    });
    assert.equal(f.brokers[0]!.closed,true);assert.equal(f.counters().stopped,1);
    assert.equal((f.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints').get() as {n:number}).n,0);
  }
});

test('the node total deadline covers host startup before any supplier request, not only the later model turn', async t => {
  const f = await fixture(t, 'slow-start');
  f.node.agentLimits = { maxDurationMs: 100 };
  await assert.rejects(f.execute(), error => {
    assert.ok(error instanceof RuntimeExecutionError); assert.equal(error.message, 'GATEWAY_TIME_LIMIT');
    assert.equal(error.outcome, 'not_started'); assert.equal(error.incurredCostUsd, 0); return true;
  });
  assert.equal(f.counters().marked, 0);
  assert.ok(f.brokers.every(broker => broker.closed));
});
