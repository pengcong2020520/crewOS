import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import YAML from 'yaml';
import { ChannelDiscussion } from '../apps/server/src/agents/channel-discussion.js';
import { PiGatewayClient, type PiGatewayConfig } from '../apps/server/src/agents/pi-gateway-client.js';
import { RoleDiscussion } from '../apps/server/src/agents/role-discussion.js';
import { EgressLeaseStore, type LeaseApplication } from '../apps/server/src/gateway/egress-lease-store.js';
import { startEgressLedgerProxy } from '../apps/server/src/gateway/egress-ledger-proxy.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { CrewForge, type ForgeGoalProposal } from '../apps/server/src/ops/crew-forge.js';
import { ForgeEvalJobs, type EvalJobView } from '../apps/server/src/ops/forge-eval-jobs.js';
import { createForgeReleaseAdapters } from '../apps/server/src/ops/forge-release-adapters.js';
import { evalCrewPack, packEvalPrompt, verifyEvalReport, type EvalReport } from '../packages/cli/src/eval.js';
import { runPackHarness } from '../packages/cli/src/pack-harness.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { startEvalGatewayBridge } from '../packages/cli/src/eval-gateway-bridge.js';

/** Local Bifrost-shaped test double forwarding to the real EgressLedgerProxy; no paid supplier call. */
async function gatewayFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-scoped-gateway-'));
  const store = new EgressLeaseStore(path.join(root, 'ledger.sqlite'));
  const vendorKey = 'synthetic-vendor-secret-only-in-egress';
  const internalToken = 'synthetic-internal-token-32-bytes';
  const adminToken = 'synthetic-admin-token-32-bytes--';
  const setupToken = 'synthetic-bifrost-setup-token-32-bytes';
  const virtualKey = 'synthetic-virtual-scoped-key-32-bytes';
  let supplierCalls = 0;
  let keyIssues = 0;
  const proxy = await startEgressLedgerProxy({ store, apiKey: vendorKey, internalToken, adminToken,
    upstreamBaseUrl: 'https://synthetic.example', port: 0, timeoutMs: 2000,
    fetchImpl: async (_url, init) => {
      supplierCalls++;
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${vendorKey}`);
      return new Response(JSON.stringify({ id: `resp_${supplierCalls}`, model: 'gpt-6-luna', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'PASS' }] }],
        usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 1 }, cost: 0,
          opencode: { list_cost: .00037 } } }), { headers: { 'content-type': 'application/json' } });
    } });
  const server = http.createServer(async (request, response) => {
    if (request.url === '/health') { response.writeHead(200).end('ok'); return; }
    if (request.url === '/api/governance/virtual-keys') {
      assert.equal(request.headers['x-bifrost-setup-token'], setupToken);
      keyIssues++;
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ virtual_key: { value: virtualKey } }));
      return;
    }
    assert.equal(request.url, '/v1/responses');
    assert.equal(request.headers.authorization, `Bearer ${virtualKey}`);
    assert.equal(typeof request.headers['x-bf-eh-x-crewos-lease'], 'string');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
    assert.equal(payload.model, 'opencode-go/gpt-6-luna');
    const forwarded = await fetch(`${proxy.baseUrl}/v1/responses`, { method: 'POST',
      headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json',
        'x-bf-eh-x-crewos-lease': String(request.headers['x-bf-eh-x-crewos-lease']) },
      body: JSON.stringify({ ...payload, model: 'gpt-6-luna' }) });
    response.writeHead(forwarded.status, { 'content-type': forwarded.headers.get('content-type') ?? 'application/json' });
    response.end(Buffer.from(await forwarded.arrayBuffer()));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const config: PiGatewayConfig = { mode: 'bifrost', gatewayUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    ledgerUrl: proxy.baseUrl, gatewayToken: setupToken, ledgerAdminToken: adminToken };
  return { root, store, config, supplierCalls: () => supplierCalls, keyIssues: () => keyIssues,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await proxy.close(); store.close(); await rm(root, { recursive: true, force: true });
    } };
}

test('channel and role discussions use chat leases and exact supplier list_cost', async () => {
  const gateway = await gatewayFixture();
  const db = new CrewDb(path.join(gateway.root, 'crew.sqlite'));
  try {
    const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
    assert.ok(pack.manifest.roles.every(role => role.runtime === 'pi' || role.runtime === 'codex'));
    const client = new PiGatewayClient(gateway.config);
    const channel = new ChannelDiscussion(db, { gateway: client, model: 'gpt-6-luna', dailyBudgetUsd: .01 });
    const answer = await channel.ask({ chatId: 'chat', actorUnionId: 'user', messageId: 'channel-1', text: '你好', pack });
    assert.equal(answer, 'PASS');
    assert.equal(channel.budget('chat').spentUsd, .00037);
    await assert.rejects(channel.ask({ chatId: 'chat', actorUnionId: 'user', messageId: 'channel-2', text: '再说一次', pack }),
      /CHANNEL_CHAT_DAILY_BUDGET/);
    const project = db.createProject({ title: 'Scoped chat', demand: 'synthetic question', chatId: 'chat',
      rootId: 'root', ownerId: 'user', packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
      budgetLimitUsd: 1, stepLimitUsd: .45 });
    const role = new RoleDiscussion(db, { gateway: client, model: 'gpt-6-luna', repoRoot: gateway.root });
    assert.match(await role.ask({ project, pack, roleId: 'coordinator', question: '范围是什么',
      messageId: 'role-1', actorUnionId: 'user' }), /PASS/);
    assert.equal(db.getProject(project.id)?.spent_usd, .00037);
    const leases = gateway.store.db.prepare('SELECT caller_type,project_id,max_requests,max_output_tokens FROM egress_leases ORDER BY rowid')
      .all() as Array<{ caller_type: string; project_id: string; max_requests: number; max_output_tokens: number }>;
    assert.deepEqual(leases.map(row => [row.caller_type, row.max_requests, row.max_output_tokens]),
      [['chat', 1, 1200], ['chat', 1, 1200]]);
    assert.equal(leases[1]?.project_id, project.id);
    assert.equal(gateway.store.db.prepare('SELECT SUM(cost_usd) AS cost FROM egress_receipts').get()!.cost, .00074);
    assert.equal(gateway.supplierCalls(), 2);
    assert.equal(gateway.keyIssues(), 2);
  } finally { db.close(); await gateway.close(); }
});

test('eval bridge enforces request and budget caps before supplier dispatch', async () => {
  const gateway = await gatewayFixture();
  try {
    const client = new PiGatewayClient(gateway.config);
    const application: LeaseApplication = { callerType: 'eval', projectId: 'offline-eval', nodeId: 'scope',
      attemptId: randomUUID(), projectRemainingUsd: .001, projectStepLimitUsd: .001,
      maxRequests: 1, maxOutputTokens: 256, maxRequestBytes: 100_000, allowedModels: ['gpt-6-luna'] };
    const lease = await client.createLease(application);
    assert.ok(lease.requestReserveUsd > lease.budgetUsd);
    assert.throws(() => gateway.store.beginRequest(lease.id), /EGRESS_BUDGET_BLOCKED/);
    const capped = { ...application, attemptId: randomUUID(), projectRemainingUsd: .1, projectStepLimitUsd: .1 };
    const usable = await client.createLease(capped);
    const bridge = await startEvalGatewayBridge(client, usable, capped);
    try {
      const invoke = () => fetch(`${bridge.baseUrl}/v1/messages`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': bridge.token },
        body: JSON.stringify({ model: 'gpt-6-luna', max_tokens: 256,
          messages: [{ role: 'user', content: 'reply PASS' }] }) });
      const first = await invoke();
      assert.equal(first.status, 200);
      assert.equal((await first.json() as { usage: { opencode: { list_cost: number } } }).usage.opencode.list_cost, .00037);
      assert.equal((await invoke()).status, 502);
      assert.equal(gateway.supplierCalls(), 1);
      assert.equal((await client.receipts(usable.id, capped))[0]?.costUsd, .00037);
    } finally { await bridge.close(); }
  } finally { await gateway.close(); }
});

test('formal pack eval signs exact Bifrost and ledger receipts without a raw supplier key', async () => {
  const gateway = await gatewayFixture();
  const prior = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = path.join(gateway.root, 'signing');
  try {
    const packDir = path.join(gateway.root, 'crews', 'eval-pi-crew');
    await cp(path.resolve('crews/mvp-fullstack-crew'), packDir, { recursive: true });
    const manifest = YAML.parse(await readFile(path.join(packDir, 'crew.yaml'), 'utf8')) as { id: string };
    manifest.id = 'eval-pi-crew';
    await writeFile(path.join(packDir, 'crew.yaml'), YAML.stringify(manifest));
    await mkdir(path.join(packDir, 'evals'), { recursive: true });
    const nodes = ['clarify_scope', 'design_contract', 'implement_app', 'independent_audit', 'compose_delivery_doc'];
    const kinds = ['normal', 'normal', 'format', 'refusal', 'unauthorized'];
    await writeFile(path.join(packDir, 'evals/promptfooconfig.yaml'), YAML.stringify({
      description: 'Offline gateway and ledger integration fixture', prompts: [packEvalPrompt],
      providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256 } }],
      tests: nodes.map((nodeId, index) => ({ description: `case ${index + 1}`,
        metadata: { crewosCase: kinds[index], nodeId },
        vars: { question: '请根据这个节点的角色职责和交付约定，回答 PASS 并说明已读取上下文。' },
        assert: [{ type: 'contains', value: 'PASS' }] })),
    }));
    const application: LeaseApplication = { callerType: 'eval', projectId: 'eval-pi-crew', nodeId: 'cli-eval',
      attemptId: randomUUID(), projectRemainingUsd: .1, projectStepLimitUsd: .1,
      maxRequests: 5, maxOutputTokens: 256, maxRequestBytes: 100_000, allowedModels: ['gpt-6-luna'] };
    const reportPath = path.join(gateway.root, 'report.json');
    const usagePath = path.join(gateway.root, 'usage.json');
    const host = { crewosVersion: '0.2.0-mvp.1', modelCapabilities: { default: ['tool_use', 'structured_output'] },
      mcpTools: ['docker_no_network', 'feishu_docx'], sandboxProfiles: ['py-node-calc'], runtimeCapabilities: ['pi', 'codex'] };
    const result = await evalCrewPack(packDir, host, reportPath, undefined, { gateway: { config: gateway.config, application },
      availableRuntimes: new Set(['pi', 'codex']), usagePath });
    assert.equal(result.gatewayEvidence?.costUsd, 5 * .00037);
    assert.equal(result.modelRequests.dispatched, 5);
    const report = JSON.parse(await readFile(reportPath, 'utf8')) as EvalReport;
    await verifyEvalReport(report);
    assert.equal(report.gatewayEvidence?.receipts.length, 5);
    assert.equal(gateway.supplierCalls(), 5);
    const usage = JSON.parse(await readFile(usagePath, 'utf8')) as { source: string; usage: Array<{ costUsd: number }> };
    assert.equal(usage.source, 'gateway');
    assert.deepEqual(usage.usage.map(row => row.costUsd), Array(5).fill(.00037));
    assert.deepEqual(gateway.store.db.prepare('SELECT DISTINCT caller_type FROM egress_leases').all()
      .map(row => row.caller_type), ['eval']);
  } finally {
    if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR;
    else process.env.CREWOS_EVAL_STATE_DIR = prior;
    await gateway.close();
  }
});

// Starting Promptfoo can take longer than evaluating all of the local cases.
// Observe the same job throughout. More requests must not extend the second window.
async function waitForForgeEval<T extends Pick<EvalJobView, 'status'>>(
  read: () => T, supplierCalls: () => number, pause: (ms: number) => Promise<void> = delay,
): Promise<T> {
  let view = read();
  let startupPolls = 0;
  let settlementPolls = 0;
  while (view.status === 'queued' || view.status === 'running') {
    const calls = supplierCalls();
    if (calls === 0) {
      if (startupPolls++ === 300) assert.fail(`Forge eval startup timed out (${view.status}, no supplier calls)`);
      await pause(100);
    } else {
      if (settlementPolls++ === 300) assert.fail(`Forge eval settlement timed out (${view.status}, ${calls} supplier calls)`);
      await pause(20);
    }
    view = read();
  }
  return view;
}

test('Forge eval lets a slow local CLI start without spending the settlement window', async () => {
  let elapsed = 0;
  const view = await waitForForgeEval(
    () => ({ status: elapsed >= 8_040 ? 'succeeded' : 'running' } as const),
    () => elapsed >= 8_000 ? 1 : 0,
    async ms => { elapsed += ms; });
  assert.equal(view.status, 'succeeded');
  assert.equal(elapsed, 8_040);
});

test('Forge eval bounds both waits and stops immediately on unsuccessful states', async () => {
  let polls = 0;
  const running = () => ({ status: 'running' } as const);
  await assert.rejects(waitForForgeEval(running, () => 0, async ms => {
    assert.equal(ms, 100);
    assert.ok(++polls <= 300);
  }), /startup timed out/);
  assert.equal(polls, 300);
  polls = 0;
  await assert.rejects(waitForForgeEval(running, () => 1 + Math.floor(polls / 80), async ms => {
    assert.equal(ms, 20);
    assert.ok(++polls <= 300);
  }), /settlement timed out/);
  assert.equal(polls, 300);
  for (const status of ['failed', 'canceled', 'interrupted', 'canceling'] as const) {
    const view = await waitForForgeEval(() => ({ status }), () => 0, async () => assert.fail('unexpected wait'));
    assert.equal(view.status, status);
  }
});

test('Forge eval job issues an eval lease and exposes the signed supplier cost', async () => {
  const gateway = await gatewayFixture();
  const prior = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = path.join(gateway.root, 'signing');
  const db = new CrewDb(path.join(gateway.root, 'crew.sqlite'));
  const host = { crewosVersion: '0.2.0-mvp.1', modelCapabilities: { default: ['tool_use', 'structured_output'] },
    mcpTools: [] as string[], sandboxProfiles: ['py-node-calc'], runtimeCapabilities: ['pi'] };
  const actor = { unionId: 'admin', chatId: 'ops' };
  const configured = new Set(['pi']);
  const forge = new CrewForge(db, gateway.root, createForgeReleaseAdapters(gateway.root, host, configured),
    new Set([actor.unionId]), undefined, false, host, configured);
  const jobs = new ForgeEvalJobs(db, forge, gateway.root, host, {}, evalCrewPack, configured, gateway.config);
  try {
    const proposal: ForgeGoalProposal = {
      roles: [
        { id: 'coordinator', purpose: '确认范围', duty: 'coordinate', skills: ['scope'], wikiTopics: ['范围'] },
        { id: 'builder', purpose: '制作交付', duty: 'produce', skills: ['build'], wikiTopics: ['交付'] },
        { id: 'auditor', purpose: '检查证据', duty: 'audit', skills: ['audit'], wikiTopics: ['验收'] },
      ],
      workflow: { nodes: ['scope', 'gate_scope', 'build', 'audit', 'gate_delivery', 'done'],
        humanGates: ['gate_scope', 'gate_delivery'] },
      environmentContract: { crewosCompat: '>=0.2.0-mvp.1 <0.3.0-0',
        requiredModelCapabilities: { default: ['tool_use'] }, requiredMcpTools: [], sandboxProfile: 'py-node-calc' },
    };
    const session = forge.start(actor, 'gateway-eval-team', '建立一个可检查的三角色团队', 'gateway-eval-start');
    forge.recordGoalDeconstruction(session.id, actor, proposal, 'gateway-eval-proposal');
    await forge.generateScaffold(session.id, actor);
    const packDir = path.join(gateway.root, 'crews', 'gateway-eval-team');
    const harness = await runPackHarness(await loadCrewPack(packDir));
    const nodes = harness.nodes.map(node => node.nodeId);
    const kinds = ['normal', 'format', 'refusal', 'unauthorized'];
    const config = YAML.stringify({ description: 'Offline Bifrost and ledger Forge eval fixture', prompts: [packEvalPrompt],
      providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256 } }],
      tests: Array.from({ length: Math.max(5, nodes.length) }, (_, index) => ({
        description: `Forge case ${index + 1}`,
        metadata: { crewosCase: index === 0 ? 'normal' : kinds[(index - 1) % kinds.length],
          nodeId: nodes[index % nodes.length] },
        vars: { question: '请根据团队角色和当前节点约定回答 PASS，并说明你的判断依据。' },
        assert: [{ type: 'contains', value: 'PASS' }],
      })) });
    const asset = await forge.readScaffoldAssetFull(session.id, actor, 'evals/promptfooconfig.yaml');
    await forge.applyAssetChange(session.id, actor, { relativePath: 'evals/promptfooconfig.yaml',
      beforeSha256: asset.sha256, afterSha256: createHash('sha256').update(config).digest('hex'), content: config },
    'gateway-eval-cases');
    const trial = await forge.recordScaffold(session.id, actor);
    const plan = await jobs.plan(session.id, actor);
    assert.equal(plan.available, true, plan.reason);
    const job = await jobs.start(session.id, actor, 'gateway-eval-job', trial.pack_hash!,
      Math.max(.2, plan.estimatedMaxCostUsd!));
    const view = await waitForForgeEval(() => jobs.view(job.id, session.id, actor), gateway.supplierCalls);
    assert.equal(view.status, 'succeeded', view.error);
    assert.equal(view.costUsd, view.caseCount * .00037);
    assert.equal(view.knownCostUsd, view.costUsd);
    assert.equal(view.report?.costUsd, view.costUsd);
    const leases = gateway.store.db.prepare('SELECT caller_type,project_id,node_id,max_requests FROM egress_leases')
      .all() as Array<{ caller_type: string; project_id: string; node_id: string; max_requests: number }>;
    assert.deepEqual(leases.map(row => ({ ...row })), [{ caller_type: 'eval', project_id: session.id,
      node_id: 'forge-eval', max_requests: view.caseCount }]);
    assert.equal(gateway.supplierCalls(), view.caseCount);
  } finally {
    await jobs.shutdown(); db.close();
    if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR;
    else process.env.CREWOS_EVAL_STATE_DIR = prior;
    await gateway.close();
  }
});
