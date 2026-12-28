import { modelRequestToolDefinitions } from '../apps/server/src/agents/model-response-broker.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { convertResponsesTools } from '@earendil-works/pi-ai/api/openai-responses-shared';
import { Type } from 'typebox';
import type { AgentSession, AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { PiAgentExecutor, createPrivateSession } from '../apps/server/src/agents/pi-agent-executor.js';
import { PiAttemptMeter, readPiAttemptKnownUsage } from '../apps/server/src/agents/pi-attempt-meter.js';
import { PiGatewayClient } from '../apps/server/src/agents/pi-gateway-client.js';
import type { PiGatewayConfig } from '../apps/server/src/agents/pi-gateway-client.js';
import { DurableRuntimeExecutor, runtimeChargeDelta } from '../apps/server/src/agents/durable-runtime-executor.js';
import { RuntimeExecutorRouter } from '../apps/server/src/agents/runtime-executor-router.js';
import { serviceRuntimeCapabilities } from '../apps/server/src/agents/runtime-admission.js';
import { createExternalRuntimeAdapters } from '../apps/server/src/agents/external-runtime-factory.js';
import { EgressLeaseStore } from '../apps/server/src/gateway/egress-lease-store.js';
import { startEgressLedgerProxy } from '../apps/server/src/gateway/egress-ledger-proxy.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import { WorkflowRunner, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { RoleToolWorkspace } from '../apps/server/src/agents/role-tool-workspace.js';
import { inspectBudgetRestartDraft } from '../apps/server/src/agents/budget-restart-draft.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

type Input = Parameters<RoleExecutor['execute']>[0];
type Factory = Parameters<NonNullable<ConstructorParameters<typeof PiAgentExecutor>[1]['createSession']>>[0];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const supplierUsage = (listCost: number | null = .0003) => ({ status: 'completed', usage: {
  input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 1 }, cost: 0,
  opencode: listCost === null ? {} : { list_cost: listCost },
} });
const supplierResponse = (cost?: number | null) => new Response(JSON.stringify(supplierUsage(cost)),
  { headers: { 'content-type': 'application/json' } });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(settle => { resolve = settle; });
  return { promise, resolve };
}

class FakePiSession {
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  private readonly requestController = new AbortController();
  readonly state = {} as AgentSession['state'];
  private pending?: Promise<void>;
  constructor(readonly factory: Factory, readonly run: (session: FakePiSession) => Promise<void>) {}
  subscribe(listener: (event: AgentSessionEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(event: AgentSessionEvent) { for (const listener of this.listeners) listener(event); }
  async prompt(): Promise<void> { this.pending = this.run(this); await this.pending; }
  async abort(): Promise<void> {
    this.requestController.abort(new Error('PI_REQUEST_ABORTED'));
    await this.pending?.catch(() => {});
  }
  dispose(): void {}
  async request(): Promise<Response> {
    assert.ok(this.factory.baseUrl);
    const definitions = convertResponsesTools(this.factory.tools, { supportsStrictMode: false,
      supportsOpenAIGrammarTools: false });
    return fetch(`${this.factory.baseUrl}/responses`, { method: 'POST', signal: this.requestController.signal,
      headers: { authorization: `Bearer ${this.factory.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6-luna', stream: true, store: false,
        input: [{ type: 'additional_tools', role: 'developer', tools: definitions },
          { type: 'message', role: 'user', content: 'synthetic' }] }) });
  }
  charge(): void {
    // Deliberately different from supplier list_cost: durable settlement must ignore this estimate.
    this.emit({ type: 'message_end', message: { role: 'assistant', model: 'gpt-6-luna', stopReason: 'stop',
      usage: { input: 10, output: 2, cacheRead: 1, cacheWrite: 0,
        cost: { total: .1, totalFromProvider: false } } } } as AgentSessionEvent);
  }
  async tool(name: string, id: string, args: Record<string, unknown>): Promise<void> {
    this.emit({ type: 'tool_execution_start', toolName: name, toolCallId: id, args } as AgentSessionEvent);
    const definition = this.factory.tools.find(item => item.name === name);
    assert.ok(definition);
    await definition.execute(id, args, new AbortController().signal, undefined, {} as never);
  }
}

async function fixture(options: { run?: (session: FakePiSession) => Promise<void>;
  supplier?: typeof fetch; gateway?: PiGatewayConfig; realSession?: boolean;
  sourcePack?: 'mvp-fullstack-crew'; modelId?: string } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-durable-'));
  const packName = options.sourcePack ?? 'harness-crew';
  const packDir = path.join(root, 'crews', packName);
  await cp(path.join(process.cwd(), 'crews', packName), packDir, { recursive: true });
  const roleDir = path.join(packDir, 'roles/coordinator');
  if (!options.sourcePack) {
    await writeFile(path.join(roleDir, 'SOUL.md'), 'Synthetic role principles');
    await writeFile(path.join(roleDir, 'AGENTS.md'), 'Synthetic role instructions');
    await mkdir(path.join(roleDir, 'wiki'));
  }
  const pack = await loadCrewPack(packDir);
  const node = pack.workflow.nodes[0]!;
  pack.manifest.roles[0]!.runtime = 'pi';
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  const project = db.createProject({ title: 'Pi durable fixture', demand: 'synthetic', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: node.id, budgetLimitUsd: 2, stepLimitUsd: .45 });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  const input: Input = { project, node, pack, workspace, idempotencyKey: 'stable-pi-lineage',
    signal: new AbortController().signal };
  let sessions = 0;
  const inner = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: options.modelId ?? 'gpt-6-luna',
    ...(options.gateway ? { gateway: options.gateway }
      : { apiKey: 'synthetic-parent-only', brokerFetchImpl: options.supplier ?? (async () => supplierResponse()) }), // privacy-check: allow credential synthetic fixture
    ...(options.realSession ? {} : { createSession: async (factory: Factory) => {
      sessions++;
      return new FakePiSession(factory, options.run ?? (async session => {
        const response = await session.request(); assert.equal(response.status, 200);
        session.charge();
        await session.tool('write_file', 'write-1', { scope: 'output', artifact_id: 'scope_brief', content: 'Pi verified output' });
      })) as unknown as AgentSession;
    } }) });
  const durable = new DurableRuntimeExecutor(db, 'pi', inner);
  const charge = (attemptId: string | undefined, costUsd: number) => db.transaction(() =>
    db.addCost(project.id, runtimeChargeDelta(db, { projectId: project.id, nodeId: node.id,
      roleId: node.role!, runtime: 'pi', packHash: project.pack_hash, attemptId, costUsd })));
  return { root, db, input, inner, durable, charge, sessions: () => sessions,
    close: async () => { try { db.close(); } catch {} await rm(root, { recursive: true, force: true }); } };
}

async function failed(call: () => Promise<unknown>): Promise<RuntimeExecutionError> {
  try { await call(); assert.fail('expected a runtime error'); }
  catch (error) { assert.ok(error instanceof RuntimeExecutionError); return error; }
}

async function runPiToolRound(modelId: string, topLevel: boolean) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-real-broker-'));
  const scratch = path.join(root, 'scratch'); await mkdir(scratch);
  let toolCalls = 0;
  const tool: ToolDefinition = { name: 'declared_only', label: 'declared_only', description: 'Synthetic tool',
    parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
    execute: async () => { toolCalls++; return { content: [{ type: 'text' as const, text: 'x'.repeat(70_000) }], details: undefined }; } };
  const usage = supplierUsage(.0003).usage;
  const sse = (ordinal: number) => {
    const output = ordinal === 1
      ? [{ id: 'fc_fixture', type: 'function_call', call_id: 'call_fixture', name: 'declared_only',
        arguments: '{"value":"x"}', status: 'completed' }]
      : [{ id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'hello', annotations: [] }] }];
    const response = { id: `resp_${ordinal}`, object: 'response', created_at: 1,
      model: modelId, status: 'completed', output, usage };
    return (ordinal === 1
      ? `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added',
        output_index: 0, item: { ...output[0], arguments: '' } })}\n\n`
        + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done',
          output_index: 0, item: output[0] })}\n\n` : '')
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`;
  };
  let session: AgentSession | undefined; let meter: PiAttemptMeter | undefined; let dispatches = 0;
  const requestBytes: number[] = [];
  try {
    meter = await PiAttemptMeter.start({ scratchDir: scratch, attemptId: '00000000-0000-0000-0000-000000000001',
      requestKey: 'a'.repeat(64), tools: [tool], apiKey: 'synthetic-parent-only', budgetUsd: .2, maxRounds: 2, // privacy-check: allow credential synthetic fixture
      modelId, wireApi: 'openai-responses',
      markDispatched: () => { dispatches++; }, fetchImpl: async (_url, init) => {
        requestBytes.push(Buffer.byteLength(String(init?.body), 'utf8'));
        const body = JSON.parse(String(init?.body)) as {
          input: Array<{ type: string; tools?: unknown[] }>; tools?: unknown[];
        };
        if (topLevel) {
          assert.equal(body.tools?.length, 1);
          assert.ok(!body.input.some(entry => entry.type === 'additional_tools'));
        } else {
          assert.equal(body.input[0]?.type, 'additional_tools');
          assert.equal(body.input[0]?.tools?.length, 1);
          assert.equal(body.tools, undefined);
        }
        return new Response(sse(dispatches), { headers: { 'content-type': 'text/event-stream' } });
      } });
    session = await createPrivateSession({ cwd: root, agentDir: path.join(root, 'agent'), systemPrompt: 'Synthetic',
      tools: [tool], providerId: 'opencode-go', modelId, wireApi: 'openai-responses', apiKey: meter.broker.capability,
      baseUrl: meter.broker.baseUrl, signal: AbortSignal.timeout(5_000) });
    let sdkCost: number | undefined;
    session.subscribe(event => { if (event.type === 'message_end' && event.message.role === 'assistant') {
      sdkCost = event.message.usage.cost.total;
    } });
    await session.prompt('Hello', { expandPromptTemplates: false });
    await session.abort(); await meter.close();
    assert.equal(dispatches, 2);
    assert.ok(requestBytes[1]! > 64 * 1024, `second request contained only ${requestBytes[1]} bytes`);
    assert.ok(requestBytes[1]! <= 256 * 1024);
    assert.equal(toolCalls, 1);
    assert.equal(meter.totals().costUsd, .0006);
    assert.notEqual(sdkCost, meter.totals().costUsd);
    assert.equal(meter.totals().inputTokens, 18);
    assert.equal((await meter.settledProof())?.source, 'broker_receipts');
  } finally { session?.dispose(); await meter?.close(); await rm(root, { recursive: true, force: true }); }
}

test('real Pi SDK completes with history over 64 KiB and settles supplier list_cost', () =>
  runPiToolRound('gpt-6-luna', false));

test('custom Pi Responses model completes a top-level tool round with the same settlement rules', () =>
  runPiToolRound('deepseek-v4.1-flash', true));

test('Pi rejects ambiguous, malformed, duplicate and out-of-range tool declarations', () => {
  const tool = { type: 'function', name: 'read_file' };
  const additional = { type: 'additional_tools', role: 'developer', tools: [tool] };
  const extract = (input: unknown[], tools?: unknown) =>
    modelRequestToolDefinitions({ input, tools }, 'pi-responses');
  assert.deepEqual(extract([additional]), [tool]);
  assert.deepEqual(extract([{ role: 'user' }], [tool]), [tool]);
  assert.throws(() => extract([additional], [tool]), /ADDITIONAL_TOOLS_DENIED/);
  assert.throws(() => extract([additional, additional]), /ADDITIONAL_TOOLS_DENIED/);
  assert.throws(() => extract([{ role: 'user' }, additional]), /ADDITIONAL_TOOLS_DENIED/);
  for (const invalid of [undefined, null, [], [tool, tool], [{ type: 'function' }], [{ type: 'web_search' }],
    Array.from({ length: 33 }, (_, i) => ({ ...tool, name: 'read_' + i }))]) {
    assert.throws(() => extract([], invalid), /ADDITIONAL_TOOLS_DENIED/);
    assert.throws(() => extract([{ ...additional, tools: invalid }]), /ADDITIONAL_TOOLS_DENIED/);
  }
});

test('Pi requires a durable runtime attempt before using its real session path', async () => {
  const f = await fixture();
  try {
    const standalone = new PiAgentExecutor(f.db, { providerId: 'unsupported-offline-provider',
      modelId: 'fixture', apiKey: 'synthetic-parent-only' }); // privacy-check: allow credential synthetic fixture
    const error = await failed(() => standalone.execute(f.input));
    assert.equal(error.message, 'PI_RUNTIME_ATTEMPT_REQUIRED');
    assert.equal((f.db.raw.prepare('SELECT count(*) AS n FROM runtime_attempts').get() as { n: number }).n, 0);
  } finally { await f.close(); }
});

async function ledgerFixture(supplier: typeof fetch) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-ledger-'));
  const store = new EgressLeaseStore(path.join(root, 'ledger.sqlite'));
  const vendorKey = 'synthetic-vendor-secret-only-in-egress';
  const internalToken = 'synthetic-internal-token-32-bytes';
  const adminToken = 'synthetic-admin-token-32-bytes--';
  const proxy = await startEgressLedgerProxy({ store, apiKey: vendorKey, internalToken, adminToken,
    upstreamBaseUrl: 'https://synthetic.example', fetchImpl: supplier, port: 0, timeoutMs: 2000 });
  const gateway: PiGatewayConfig = { mode: 'direct', gatewayUrl: proxy.baseUrl,
    ledgerUrl: proxy.baseUrl, gatewayToken: internalToken, ledgerAdminToken: adminToken };
  return { root, store, proxy, gateway, vendorKey, close: async () => {
    await proxy.close(); store.close(); await rm(root, { recursive: true, force: true });
  } };
}

test('Pi router settles exact JSON and SSE ledger receipts without exposing the vendor key', async () => {
  for (const stream of [false, true]) {
    let calls = 0;
    let ledger: Awaited<ReturnType<typeof ledgerFixture>> | undefined;
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      ledger = await ledgerFixture(async (_url, init) => {
        calls++;
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${ledger!.vendorKey}`);
        const running = ledger!.store.db.prepare("SELECT status,dispatched FROM egress_receipts").get() as
          { status: string; dispatched: number };
        assert.equal(running.status, 'started');
        assert.equal(running.dispatched, 1);
        const body = { id: 'resp_synthetic', model: 'gpt-6-luna', ...supplierUsage(.35), output: [] };
        return stream ? new Response(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: body })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } })
          : new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
      });
      f = await fixture({ gateway: ledger.gateway, run: async session => {
        assert.notEqual(session.factory.apiKey, ledger!.vendorKey);
        const response = await session.request();
        if (response.status !== 200) throw new Error(`TEST_GATEWAY_HTTP_${response.status}: ${await response.text()}`);
        session.charge();
        await session.tool('write_file', 'write-1', { scope: 'output', artifact_id: 'scope_brief',
          content: 'Pi gateway output' });
      } });
      assert.equal(f.inner.options.apiKey, undefined);
      const router = new RuntimeExecutorRouter({ pi: f.durable }, true);
      assert.deepEqual([...serviceRuntimeCapabilities(undefined, router.availableRuntimeIds())],
        ['pi']);
      const result = await router.execute(f.input);
      assert.equal(result.costUsd, .35); // Above the retired $0.30 Pi cap.
      assert.equal(result.inputTokens, 9);
      assert.equal(result.usageProof?.source, 'broker_receipts');
      f.charge(result.attemptId, result.costUsd);
      assert.equal(f.db.getProject(f.input.project.id)!.spent_usd, .35);
      const lease = ledger.store.db.prepare('SELECT id FROM egress_leases').get() as { id: string };
      assert.equal(ledger.store.receipts(lease.id)[0]?.costUsd, .35);
      assert.equal(ledger.store.receipts(lease.id)[0]?.status, 'completed');
      assert.equal(calls, 1);
      const replay = await router.execute(f.input);
      assert.equal(replay.replayed, true);
      assert.equal(calls, 1);
    } finally { await f?.close(); await ledger?.close(); }
  }
});

test('default five-role pack runs its first Pi node through the gateway and ledger harness', async () => {
  const ledger = await ledgerFixture(async () => new Response(JSON.stringify({ id: 'resp_default_pack',
    model: 'gpt-6-luna', ...supplierUsage(.0005), output: [] }),
  { headers: { 'content-type': 'application/json' } }));
  const f = await fixture({ sourcePack: 'mvp-fullstack-crew', gateway: ledger.gateway, run: async session => {
    assert.equal((await session.request()).status, 200);
    session.charge();
    await session.tool('load_skill', 'skill-1', { skill: 'scope-clarify-and-dispatch' });
    await session.tool('write_file', 'scope-1', { scope: 'output', artifact_id: 'scope_brief',
      content: '离线 Pi 范围说明' });
    await session.tool('submit_questions', 'questions-1', { questions: [] });
  } });
  try {
    assert.ok(f.input.pack.manifest.roles.every(role => role.runtime === 'pi' || role.runtime === 'codex'));
    assert.equal(f.input.pack.manifest.roles.find(role => role.id === 'fullstack-builder')?.runtime, 'codex');
    const result = await new RuntimeExecutorRouter({ pi: f.durable }, true).execute(f.input);
    assert.equal(result.artifacts.scope_brief, '离线 Pi 范围说明');
    assert.equal(result.artifacts.clarify_questions, '[]');
    assert.equal(result.costUsd, .0005);
    const lease = ledger.store.db.prepare('SELECT id,caller_type FROM egress_leases').get() as
      { id: string; caller_type: string };
    assert.equal(lease.caller_type, 'attempt');
    assert.equal(ledger.store.receipts(lease.id)[0]?.costUsd, .0005);
  } finally { await f.close(); await ledger.close(); }
});

test('real Pi SDK stops a repeated clarification at the first complete submission and bills only three calls', async () => {
  const model = 'deepseek-v4.1-flash';
  const choice = { id: 'title', question: '请选择标题', reason: '决定页面标题',
    options: [{ key: 'A', label: '交班便签' }, { key: 'B', label: '下一班请看' }], default_option: 'A' };
  let calls = 0;
  const ledger = await ledgerFixture(async () => {
    // An extra request would submit the same question again. Bound the fixture independently.
    const n = ++calls;
    const tool = n === 1 ? { name: 'load_skill', arguments: { skill: 'scope-clarify-and-dispatch' } }
      : n === 2 ? { name: 'write_file', arguments: { scope: 'output', artifact_id: 'scope_brief', content: '标题待选' } }
        : { name: 'submit_questions', arguments: { questions: [choice] } };
    const item = { id: 'fc_' + n, type: 'function_call', call_id: 'call_' + n, name: tool.name,
      arguments: JSON.stringify(tool.arguments), status: 'completed' };
    const response = { id: 'resp_' + n, object: 'response', created_at: 1, model, ...supplierUsage(.001),
      output: n <= 4 ? [item] : [] };
    const event = (type: string, fields: object) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n';
    const events = n <= 4 ? event('response.output_item.added', { output_index: 0, item: { ...item, arguments: '' } })
      + event('response.output_item.done', { output_index: 0, item }) : '';
    return new Response(events + event('response.completed', { response }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const f = await fixture({ sourcePack: 'mvp-fullstack-crew', modelId: model,
    gateway: { ...ledger.gateway, wireApi: 'responses' }, realSession: true });
  try {
    const runner = new WorkflowRunner(f.db, f.root, f.input.pack, f.durable);
    const project = await runner.resume(f.input.project.id);
    assert.equal(project.status, 'waiting_gate', project.error_message ?? '');
    assert.equal(project.current_node_id, 'gate_kickoff');
    assert.equal(calls, 3);
    assert.equal(project.spent_usd, .003);
    const lease = ledger.store.db.prepare('SELECT id FROM egress_leases').get() as { id: string };
    assert.deepEqual(ledger.store.receipts(lease.id).map(row => row.costUsd), [.001, .001, .001]);
    const file = f.input.pack.manifest.artifacts.find(a => a.id === 'clarify_questions')!;
    assert.deepEqual(JSON.parse(await readFile(path.join(f.input.workspace.artifactsDir, file.path), 'utf8')), [choice]);
  } finally { await f.close(); await ledger.close(); }
});

test('Pi Bifrost mode issues an attempt key and forwards the exact lease header and model alias', async () => {
  const ledger = await ledgerFixture(async () => new Response(JSON.stringify({ id: 'resp_bifrost',
    model: 'gpt-6-luna', ...supplierUsage(.021), output: [] }),
  { headers: { 'content-type': 'application/json' } }));
  const setupToken = 'synthetic-bifrost-setup-token-32-bytes';
  const virtualKey = 'synthetic-virtual-attempt-key-32-bytes';
  let keyIssues = 0;
  let inferences = 0;
  const gatewayServer = http.createServer(async (req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
    if (req.url === '/api/governance/virtual-keys') {
      assert.equal(req.headers['x-bifrost-setup-token'], setupToken);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { provider_configs: unknown[] };
      assert.deepEqual(body.provider_configs, [{ provider: 'opencode-go', allowed_models: ['gpt-6-luna'], key_ids: ['*'] }]);
      keyIssues++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ virtual_key: { value: virtualKey } })); return;
    }
    assert.equal(req.url, '/v1/responses');
    assert.equal(req.headers.authorization, `Bearer ${virtualKey}`);
    assert.equal(typeof req.headers['x-bf-eh-x-crewos-lease'], 'string');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
    assert.equal(body.model, 'opencode-go/gpt-6-luna');
    inferences++;
    const forwarded = await fetch(`${ledger.proxy.baseUrl}/v1/responses`, { method: 'POST',
      headers: { authorization: `Bearer ${ledger.gateway.gatewayToken}`, 'content-type': 'application/json',
        'x-bf-eh-x-crewos-lease': String(req.headers['x-bf-eh-x-crewos-lease']) },
      body: JSON.stringify({ ...body, model: 'gpt-6-luna' }) });
    res.writeHead(forwarded.status, { 'content-type': forwarded.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await forwarded.arrayBuffer()));
  });
  await new Promise<void>(resolve => gatewayServer.listen(0, '127.0.0.1', resolve));
  const port = (gatewayServer.address() as { port: number }).port;
  const config: PiGatewayConfig = { mode: 'bifrost', gatewayUrl: `http://127.0.0.1:${port}`,
    ledgerUrl: ledger.proxy.baseUrl, gatewayToken: setupToken,
    ledgerAdminToken: ledger.gateway.ledgerAdminToken };
  const f = await fixture({ gateway: config });
  try {
    await new PiGatewayClient(config).preflight();
    const admitted = await createExternalRuntimeAdapters(f.db, { env: {
      CREWOS_EXTERNAL_RUNTIMES: 'pi', CREWOS_PI_GATEWAY_URL: config.gatewayUrl,
      CREWOS_PI_LEDGER_URL: config.ledgerUrl, BIFROST_SETUP_TOKEN: setupToken,
      CREWOS_EGRESS_ADMIN_TOKEN: config.ledgerAdminToken,
    } });
    assert.equal(admitted.piGatewayReady, true);
    assert.deepEqual([...serviceRuntimeCapabilities(undefined, admitted.availableRuntimeIds)],
      ['pi']);
    const result = await new RuntimeExecutorRouter({ pi: f.durable }, true).execute(f.input);
    assert.equal(result.costUsd, .021);
    assert.equal(keyIssues, 1);
    assert.equal(inferences, 1);
    const lease = ledger.store.db.prepare('SELECT id FROM egress_leases').get() as { id: string };
    assert.equal(ledger.store.receipts(lease.id)[0]?.costUsd, .021);
  } finally {
    await f.close();
    gatewayServer.closeAllConnections();
    await new Promise<void>(resolve => gatewayServer.close(() => resolve()));
    await ledger.close();
  }
});

test('real Pi SDK completes a tool round through the leased egress proxy', async () => {
  let calls = 0;
  const ledger = await ledgerFixture(async () => {
    calls++;
    const output = calls === 1
      ? [{ id: 'fc_write', type: 'function_call', call_id: 'call_write', name: 'write_file',
        arguments: JSON.stringify({ scope: 'output', artifact_id: 'scope_brief', content: 'Real Pi gateway output' }),
        status: 'completed' }]
      : [{ id: 'msg_final', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Completed.', annotations: [] }] }];
    const response = { id: `resp_${calls}`, object: 'response', created_at: 1,
      model: 'gpt-6-luna', status: 'completed', output, usage: supplierUsage(.011).usage };
    const events = calls === 1
      ? `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added',
        output_index: 0, item: { ...output[0], arguments: '' } })}\n\n`
        + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done',
          output_index: 0, item: output[0] })}\n\n` : '';
    return new Response(events + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const f = await fixture({ gateway: ledger.gateway, realSession: true });
  try {
    const result = await new RuntimeExecutorRouter({ pi: f.durable }, true).execute(f.input);
    assert.equal(result.artifacts.scope_brief, 'Real Pi gateway output');
    assert.equal(result.costUsd, .022);
    assert.equal(calls, 2);
    const lease = ledger.store.db.prepare('SELECT id FROM egress_leases').get() as { id: string };
    assert.deepEqual(ledger.store.receipts(lease.id).map(row => row.costUsd), [.011, .011]);
  } finally { await f.close(); await ledger.close(); }
});

test('Pi gateway budget reservation blocks dispatch before a lease or vendor request', async () => {
  let calls = 0;
  const ledger = await ledgerFixture(async () => { calls++; return supplierResponse(); });
  const f = await fixture({ gateway: ledger.gateway });
  try {
    f.input.project.step_limit_usd = .01;
    const error = await failed(() => new RuntimeExecutorRouter({ pi: f.durable }, true).execute(f.input));
    assert.equal(error.message, 'BUDGET_CIRCUIT_OPEN');
    assert.equal(error.outcome, 'not_started');
    assert.equal(calls, 0);
    assert.equal((ledger.store.db.prepare('SELECT count(*) AS n FROM egress_leases').get() as { n: number }).n, 0);
  } finally { await f.close(); await ledger.close(); }
});

test('Pi EOF and upstream 502 remain unknown, preserve prior receipts, and never redispatch', async () => {
  for (const mode of ['eof', 'upstream-502'] as const) {
    let calls = 0;
    const ledger = await ledgerFixture(async () => {
      calls++;
      if (mode === 'eof') throw new Error('synthetic EOF');
      return new Response('synthetic upstream error', { status: 502 });
    });
    const f = await fixture({ gateway: ledger.gateway, run: async session => {
      assert.equal((await session.request()).status, 502);
    } });
    try {
      const router = new RuntimeExecutorRouter({ pi: f.durable }, true);
      const error = await failed(() => router.execute(f.input));
      assert.equal(error.outcome, 'unknown');
      const lease = ledger.store.db.prepare('SELECT id FROM egress_leases').get() as { id: string };
      assert.equal(ledger.store.receipts(lease.id)[0]?.status, 'unknown');
      assert.equal(ledger.store.getLease(lease.id)?.lockedReason?.startsWith('EGRESS_'), true);
      f.db.emitEvent(f.input.project.id, 'project_retry_requested', { nodeId: f.input.node.id });
      await assert.rejects(router.execute(f.input), /RUNTIME_OUTCOME_UNKNOWN/);
      assert.equal(calls, 1);
    } finally { await f.close(); await ledger.close(); }
  }
});

test('aborting Pi mid-stream locks the lease and does not treat the request as free', async () => {
  let arrived!: () => void;
  const dispatched = new Promise<void>(resolve => { arrived = resolve; });
  const ledger = await ledgerFixture(async (_url, init) => {
    arrived();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('synthetic upstream abort')), { once: true });
    });
  });
  const f = await fixture({ gateway: ledger.gateway, run: async session => {
    await session.request().catch(() => undefined);
  } });
  try {
    const controller = new AbortController();
    f.input.signal = controller.signal;
    const router = new RuntimeExecutorRouter({ pi: f.durable }, true);
    const pending = router.execute(f.input);
    await dispatched;
    controller.abort(new Error('synthetic stop'));
    const error = await failed(() => pending);
    assert.equal(error.outcome, 'unknown');
    const lease = ledger.store.db.prepare('SELECT id FROM egress_leases').get() as { id: string };
    assert.equal(ledger.store.receipts(lease.id)[0]?.status, 'unknown');
    assert.equal(ledger.store.getLease(lease.id)?.lockedReason?.startsWith('EGRESS_'), true);
    await assert.rejects(router.execute(f.input), /RUNTIME_OUTCOME_UNKNOWN|synthetic stop/);
  } finally { await f.close(); await ledger.close(); }
});

test('Pi recovery reads a completed ledger receipt even when the local final line was lost', async () => {
  const ledger = await ledgerFixture(async () => new Response(JSON.stringify({ id: 'resp_recovery',
    model: 'gpt-6-luna', ...supplierUsage(.025), output: [] }),
  { headers: { 'content-type': 'application/json' } }));
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-ledger-recovery-'));
  const scratch = path.join(root, 'scratch');
  const attemptId = randomUUID();
  const runDir = path.join(scratch, '.pi-attempts', attemptId, randomUUID());
  try {
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const client = new PiGatewayClient(ledger.gateway);
    const lease = await client.createLease({ callerType: 'attempt', projectId: 'P-REC', nodeId: 'build',
      attemptId, projectStepLimitUsd: .45, projectRemainingUsd: 1, maxRequests: 1,
      maxOutputTokens: 8192, maxRequestBytes: 256 * 1024, allowedModels: ['gpt-6-luna'] });
    const response = await fetch(lease.inferenceUrl, { method: 'POST',
      headers: { authorization: `Bearer ${lease.inferenceToken}`, 'content-type': 'application/json',
        [lease.leaseHeader]: lease.token }, body: JSON.stringify({ model: 'gpt-6-luna', input: 'synthetic' }) });
    assert.equal(response.status, 200); await response.body?.cancel();
    await writeFile(path.join(runDir, 'lease.json'), JSON.stringify({ id: lease.id }), { mode: 0o600 });
    await writeFile(path.join(runDir, 'receipts.jsonl'), `${JSON.stringify({ requestId: randomUUID(),
      ordinal: 1, status: 'started', provider: 'opencode-go', model: 'gpt-6-luna' })}\n`, { mode: 0o600 });
    assert.deepEqual(await readPiAttemptKnownUsage(scratch, attemptId, ledger.gateway,
      { projectId: 'P-REC', nodeId: 'build' }),
    { costUsd: .025, inputTokens: 9, outputTokens: 2, cacheReadTokens: 1 });
    const priorRun = path.join(scratch, '.pi-attempts', attemptId, randomUUID());
    await mkdir(priorRun, { mode: 0o700 });
    await writeFile(path.join(priorRun, 'lease.json'), JSON.stringify({ id: lease.id }), { mode: 0o600 });
    await mkdir(path.join(scratch, '.pi-attempts', attemptId, randomUUID()), { mode: 0o700 });
    assert.deepEqual(await readPiAttemptKnownUsage(scratch, attemptId, ledger.gateway,
      { projectId: 'P-REC', nodeId: 'build' }),
    { costUsd: .025, inputTokens: 9, outputTokens: 2, cacheReadTokens: 1 });
  } finally { await ledger.close(); await rm(root, { recursive: true, force: true }); }
});

test('Pi broker rejects a forged tool schema before supplier dispatch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-tool-fence-'));
  const scratch = path.join(root, 'scratch'); await mkdir(scratch);
  const tool: ToolDefinition = { name: 'declared_only', label: 'declared_only', description: 'Allowed',
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => ({ content: [], details: undefined }) };
  let supplierCalls = 0;
  const meter = await PiAttemptMeter.start({ scratchDir: scratch,
    attemptId: '00000000-0000-0000-0000-000000000002', requestKey: 'b'.repeat(64),
    tools: [tool], apiKey: 'synthetic-parent-only', budgetUsd: .2, maxRounds: 2, // privacy-check: allow credential synthetic fixture
    markDispatched: () => { assert.fail('forged tool must not dispatch'); },
    fetchImpl: async () => { supplierCalls++; return supplierResponse(); } });
  try {
    const forged = { type: 'function', name: 'undeclared_shell', description: 'Run shell',
      parameters: { type: 'object', properties: {} } };
    const user = { type: 'message', role: 'user', content: 'synthetic' };
    for (const payload of [
      { input: [{ type: 'additional_tools', role: 'developer', tools: [forged] }, user] },
      { input: [user], tools: [forged] },
    ]) {
      const response = await fetch(`${meter.broker.baseUrl}/responses`, { method: 'POST',
        headers: { authorization: `Bearer ${meter.broker.capability}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6-luna', ...payload }) });
      assert.equal(response.status, 400);
      assert.equal((await response.json() as { error: { code: string } }).error.code, 'ACP_BROKER_TOOL_SCHEMA_DENIED');
    }
    assert.equal(meter.broker.snapshot().attempted, 0);
    assert.equal(supplierCalls, 0);
  } finally { await meter.close(); await rm(root, { recursive: true, force: true }); }
});

test('Pi durable attempt settles once, replays without supplier dispatch, and requires attempt for positive charge', async () => {
  const f = await fixture(); let supplierCalls = 0;
  // Rebuild only the supplier fixture to assert the durable mark is committed before fetch.
  const inner = new PiAgentExecutor(f.db, { providerId: 'opencode-go', modelId: 'gpt-6-luna',
    apiKey: 'synthetic-parent-only', brokerFetchImpl: async () => { // privacy-check: allow credential synthetic fixture
      supplierCalls++;
      assert.equal((f.db.raw.prepare('SELECT state FROM runtime_attempts').get() as { state: string }).state, 'running');
      return supplierResponse();
    }, createSession: async factory => new FakePiSession(factory, async session => {
      assert.equal((await session.request()).status, 200);
      session.charge();
      await session.tool('write_file', 'write-1', { scope: 'output', artifact_id: 'scope_brief', content: 'Pi verified output' });
    }) as unknown as AgentSession });
  try {
    const durable = new DurableRuntimeExecutor(f.db, 'pi', inner);
    const first = await durable.execute(f.input);
    assert.equal(first.costUsd, .0003); assert.equal(first.inputTokens, 9);
    assert.equal(first.usageProof?.source, 'broker_receipts');
    assert.equal(supplierCalls, 1);
    assert.throws(() => runtimeChargeDelta(f.db, { projectId: f.input.project.id, nodeId: f.input.node.id,
      roleId: f.input.node.role!, runtime: 'pi', packHash: f.input.project.pack_hash, costUsd: .0003 }), /RUNTIME_ATTEMPT_REQUIRED/);
    f.charge(first.attemptId, first.costUsd);
    const replay = await durable.execute(f.input);
    f.charge(replay.attemptId, replay.costUsd);
    assert.equal(replay.replayed, true); assert.equal(supplierCalls, 1);
    assert.equal(f.db.getProject(f.input.project.id)!.spent_usd, .0003);
    assert.equal((f.db.raw.prepare('SELECT charged_usd FROM runtime_attempts').get() as { charged_usd: number }).charged_usd, .0003);
  } finally { await f.close(); }
});

test('WorkflowRunner can settle a Pi attempt without admitting Pi in the service router', async () => {
  let supplierCalls = 0;
  const f = await fixture({ supplier: async () => { supplierCalls++; return supplierResponse(.001); } });
  try {
    const runner = new WorkflowRunner(f.db, f.root, f.input.pack, f.durable);
    const project = await runner.resume(f.input.project.id);
    assert.equal(project.status, 'waiting_gate');
    assert.equal(project.spent_usd, .001);
    assert.equal(supplierCalls, 1);
    const row = f.db.raw.prepare('SELECT state,cost_usd,charged_usd,usage_proof_json FROM runtime_attempts').get() as {
      state: string; cost_usd: number; charged_usd: number; usage_proof_json: string;
    };
    assert.equal(row.state, 'settled');
    assert.equal(row.cost_usd, .001);
    assert.equal(row.charged_usd, .001);
    assert.equal((JSON.parse(row.usage_proof_json) as { source: string }).source, 'broker_receipts');
  } finally { await f.close(); }
});

test('WorkflowRunner rejects a Pi result without its durable attempt even at zero cost', async () => {
  const f = await fixture();
  let executions = 0;
  try {
    const runner = new WorkflowRunner(f.db, f.root, f.input.pack, { execute: async () => {
      executions++;
      return { costUsd: 0, artifacts: { scope_brief: 'untrusted attemptless output' } };
    } });
    await assert.rejects(runner.resume(f.input.project.id), /RUNTIME_ATTEMPT_REQUIRED/);
    assert.equal(executions, 1);
    assert.equal((f.db.raw.prepare('SELECT count(*) AS n FROM artifact_revisions').get() as { n: number }).n, 0);
  } finally { await f.close(); }
});

test('missing supplier list_cost leaves Pi attempt unknown with no automatic redispatch', async () => {
  let calls = 0;
  const f = await fixture({ supplier: async () => { calls++; return supplierResponse(null); },
    run: async session => { assert.equal((await session.request()).status, 502); } });
  try {
    const error = await failed(() => f.durable.execute(f.input));
    assert.equal(error.outcome, 'unknown');
    assert.equal(error.incurredCostUsd, 0);
    assert.equal((f.db.raw.prepare('SELECT state,cost_known FROM runtime_attempts').get() as { state: string; cost_known: number }).state, 'unknown');
    f.db.emitEvent(f.input.project.id, 'project_retry_requested', { nodeId: f.input.node.id });
    await assert.rejects(f.durable.execute(f.input), /RUNTIME_OUTCOME_UNKNOWN/);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test('Pi recovery keeps complete receipts when SIGKILL tears only the final JSONL line', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-torn-receipt-'));
  const scratch = path.join(root, 'scratch');
  const attemptId = randomUUID();
  const runDir = path.join(scratch, '.pi-attempts', attemptId, randomUUID());
  const requestId = randomUUID();
  const started = { requestId, ordinal: 1, status: 'started', provider: 'opencode-go',
    model: 'gpt-6-luna', inputTokenSemantics: 'provider-inclusive-input' };
  const completed = { ...started, status: 'completed', costUsd: .004, inputTokens: 10,
    outputTokens: 2, cacheReadTokens: 1, usageSource: 'vendor_list_cost', usageComplete: true };
  try {
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const file = path.join(runDir, 'receipts.jsonl');
    await writeFile(file, `${JSON.stringify(started)}\n${JSON.stringify(completed)}\n{"requestId":"torn`, { mode: 0o600 });
    assert.deepEqual(await readPiAttemptKnownUsage(scratch, attemptId), {
      costUsd: .004, inputTokens: 9, outputTokens: 2, cacheReadTokens: 1,
    });
    await writeFile(file, `${JSON.stringify(started)}\nnot-json\n${JSON.stringify(completed)}\n{"requestId":"torn`);
    assert.equal(await readPiAttemptKnownUsage(scratch, attemptId), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Pi reserves enough for one request and pauses before dispatch when budget cannot cover it', async () => {
  let supplierCalls = 0;
  const f = await fixture({ supplier: async () => { supplierCalls++; return supplierResponse(); } });
  try {
    f.input.project.step_limit_usd = .01;
    const error = await failed(() => f.durable.execute(f.input));
    assert.equal(error.message, 'BUDGET_CIRCUIT_OPEN');
    assert.equal(error.outcome, 'not_started');
    assert.equal(error.incurredCostUsd, 0);
    assert.equal(supplierCalls, 0);
  } finally { await f.close(); }
});

test('Pi pauses a supplier over-budget response while settling its full charged receipt', async () => {
  const f = await fixture({ supplier: async () => supplierResponse(.5),
    run: async session => { assert.equal((await session.request()).status, 502); } });
  try {
    const error = await failed(() => f.durable.execute(f.input));
    assert.equal(error.message, 'BUDGET_CIRCUIT_OPEN');
    assert.equal(error.outcome, 'settled');
    assert.equal(error.incurredCostUsd, .5);
    f.charge(error.attemptId, error.incurredCostUsd);
    assert.equal(f.db.getProject(f.input.project.id)!.spent_usd, .5);
  } finally { await f.close(); }
});

test('SIGKILL after Pi dispatch leaves a durable unknown that restart never redispatches', async () => {
  const f = await fixture();
  const dbFile = path.join(f.root, 'data/state.sqlite');
  f.db.close();
  const durableUrl = new URL('../apps/server/src/agents/durable-runtime-executor.js', import.meta.url).href;
  const meterUrl = new URL('../apps/server/src/agents/pi-attempt-meter.js', import.meta.url).href;
  const dbUrl = new URL('../apps/server/src/store/db.js', import.meta.url).href;
  const packUrl = new URL('../packages/protocol/src/crew.js', import.meta.url).href;
  const workspaceUrl = new URL('../packages/core-guard/src/access.js', import.meta.url).href;
  const childCode = `
    import { DurableRuntimeExecutor } from ${JSON.stringify(durableUrl)};
    import { PiAttemptMeter } from ${JSON.stringify(meterUrl)};
    import { writeFile } from 'node:fs/promises';
    import path from 'node:path';
    import { CrewDb } from ${JSON.stringify(dbUrl)};
    import { loadCrewPack } from ${JSON.stringify(packUrl)};
    import { prepareRoleWorkspace } from ${JSON.stringify(workspaceUrl)};
    const [dbFile, packDir, root, projectId] = process.argv.slice(1);
    const db = new CrewDb(dbFile);
    const pack = await loadCrewPack(packDir); pack.manifest.roles[0].runtime = 'pi';
    const project = db.getProject(projectId), node = pack.workflow.nodes[0];
    const workspace = await prepareRoleWorkspace(root, pack.manifest.id, projectId, node.role, packDir);
    await new DurableRuntimeExecutor(db, 'pi', { execute: async input => {
      const tool = { name: 'declared_only', label: 'declared_only', description: 'Synthetic',
        parameters: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => ({ content: [] }) };
      let supplierCalls = 0;
      const meter = await PiAttemptMeter.start({ scratchDir: workspace.scratchDir,
        attemptId: input.runtimeAttempt.attemptId, requestKey: input.idempotencyKey,
        tools: [tool], apiKey: 'synthetic-parent-only', budgetUsd: .2, maxRounds: 2, // privacy-check: allow credential synthetic fixture
        markDispatched: input.runtimeAttempt.markDispatched,
        fetchImpl: async () => {
          if (++supplierCalls === 1) return new Response(JSON.stringify({ status: 'completed', usage: {
            input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 1 },
            cost: 0, opencode: { list_cost: .004 } } }), { headers: { 'content-type': 'application/json' } });
          await writeFile(path.join(root, 'second-in-flight'), 'ready');
          await new Promise(() => { setInterval(() => {}, 1000); });
          throw new Error('UNREACHABLE');
        } });
      const request = () => fetch(meter.broker.baseUrl + '/responses', { method: 'POST',
        headers: { authorization: 'Bearer ' + meter.broker.capability, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6-luna', input: [
          { type: 'additional_tools', role: 'developer', tools: [{ type: 'function',
            name: 'declared_only', description: 'Synthetic',
            parameters: { type: 'object', properties: {}, additionalProperties: false } }] },
          { type: 'message', role: 'user', content: 'fixture' } ], stream: true, store: false }) });
      const response = await request();
      if (response.status !== 200) throw new Error('FIXTURE_BROKER_REJECTED');
      await response.text();
      await request();
    } }).execute({ project, node, pack, workspace, signal: new AbortController().signal,
      idempotencyKey: 'stable-pi-lineage' });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childCode,
    dbFile, f.input.pack.dir, f.root, f.input.project.id], { stdio: 'ignore' });
  let reopened: CrewDb | undefined;
  try {
    reopened = new CrewDb(dbFile);
    let running = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      const state = reopened.raw.prepare('SELECT state FROM runtime_attempts').get() as { state: string } | undefined;
      if (state?.state === 'running' && await readFile(path.join(f.root, 'second-in-flight')).then(() => true).catch(() => false)) {
        running = true; break;
      }
      if (child.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(running, true, 'child did not persist dispatch before kill');
    child.kill('SIGKILL');
    await once(child, 'exit');
    let redispatched = 0;
    const next = new DurableRuntimeExecutor(reopened, 'pi', { execute: async () => {
      redispatched++;
      throw new Error('SHOULD_NOT_DISPATCH');
    } });
    const error = await failed(() => next.execute(f.input));
    assert.equal(error.outcome, 'unknown');
    assert.equal(error.message, 'RUNTIME_OUTCOME_UNKNOWN');
    assert.equal(error.incurredCostUsd, .004);
    assert.equal(redispatched, 0);
    const receiptDir = path.join(f.input.workspace.scratchDir, '.pi-attempts', error.attemptId!);
    const runDirs = await readdir(receiptDir);
    assert.equal(runDirs.length, 1);
    const receiptText = await readFile(path.join(receiptDir, runDirs[0]!, 'receipts.jsonl'), 'utf8');
    const completeLines = receiptText.slice(0, receiptText.lastIndexOf('\n')).split('\n');
    assert.deepEqual(completeLines.map(line => (JSON.parse(line) as { status: string }).status),
      ['started', 'completed', 'started']);
    assert.equal((reopened.raw.prepare('SELECT state FROM runtime_attempts').get() as { state: string }).state, 'unknown');
    const context = { projectId: f.input.project.id, nodeId: f.input.node.id,
      roleId: f.input.node.role!, runtime: 'pi', packHash: f.input.project.pack_hash,
      attemptId: error.attemptId, costUsd: error.incurredCostUsd };
    const runner = new WorkflowRunner(reopened, f.root, f.input.pack, next);
    await assert.rejects(runner.resume(context.projectId), /RUNTIME_OUTCOME_UNKNOWN/);
    assert.equal(reopened.transaction(() => runtimeChargeDelta(reopened!, context)), 0);
    assert.equal(reopened.getProject(context.projectId)!.spent_usd, .004);
  } finally {
    child.kill('SIGKILL');
    reopened?.close();
    await f.close();
  }
});

test('Pi cancellation marks an in-flight request unknown and bills only prior receipts once', async () => {
  const started = deferred(); let supplierCalls = 0;
  const controller = new AbortController();
  const f = await fixture({ supplier: async (_url, init) => {
    if (++supplierCalls === 1) return supplierResponse(.004);
    started.resolve();
    await new Promise<void>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) { reject(new Error('FIXTURE_SIGNAL_MISSING')); return; }
      if (signal.aborted) { reject(signal.reason); return; }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    throw new Error('UNREACHABLE');
  }, run: async session => {
    assert.equal((await session.request()).status, 200);
    session.charge();
    await session.request();
  } });
  f.input.signal = controller.signal;
  try {
    const run = f.durable.execute(f.input);
    await started.promise;
    controller.abort(new Error('PROJECT_STOPPED'));
    const error = await failed(() => run);
    assert.equal(error.message, 'PI_ABORTED');
    assert.equal(error.outcome, 'unknown');
    assert.equal(error.incurredCostUsd, .004);
    assert.equal(supplierCalls, 2);
    f.charge(error.attemptId, error.incurredCostUsd);
    f.charge(error.attemptId, error.incurredCostUsd);
    assert.equal(f.db.getProject(f.input.project.id)!.spent_usd, .004);
  } finally { await f.close(); }
});

test('Pi budget restart checks pinned draft before dispatch and requires explicit adoption', async () => {
  let dispatched = 0;
  const f = await fixture({ supplier: async () => { dispatched++; return supplierResponse(); },
    run: async session => {
      assert.equal((await session.request()).status, 200);
      session.charge();
      await session.tool('adopt_output', 'adopt-1', { artifact_id: 'scope_brief',
        expected_sha256: sha('Old unpublished draft') });
    } });
  try {
    assert.equal(f.durable.budgetRestartMode, 'new-attempt-with-draft');
    const workspace = new RoleToolWorkspace(f.input.workspace, f.input.pack, f.input.node);
    await workspace.prepare();
    await workspace.writeOutput('scope_brief', 'Old unpublished draft');
    const draft = inspectBudgetRestartDraft(f.root, f.input.project.id, f.input.node, f.input.pack);
    f.db.setProjectState(f.input.project.id, f.input.node.id, 'budget_paused');
    f.db.emitEvent(f.input.project.id, 'agent_execution_budget_paused', { nodeId: f.input.node.id, costUsd: .02 });
    const restarted = new WorkflowRunner(f.db, f.root, f.input.pack, f.durable)
      .restartBudgetPaused(f.input.project.id, 'owner', 80, 250, 'synthetic-message');
    assert.equal(restarted.duplicate, false);
    assert.equal(restarted.priorAttemptCostUsd, .02);
    const event = f.db.raw.prepare("SELECT payload_json FROM project_events WHERE kind='budget_attempt_restarted'").get() as { payload_json: string };
    assert.equal((JSON.parse(event.payload_json) as { draftSha256: string }).draftSha256, draft.sha256);
    await workspace.writeOutput('scope_brief', 'Tampered draft');
    const blocked = await failed(() => f.durable.execute(f.input));
    assert.equal(blocked.outcome, 'not_started'); assert.equal(dispatched, 0);
    await workspace.writeOutput('scope_brief', 'Old unpublished draft');
    const result = await f.durable.execute(f.input);
    assert.equal(result.artifacts.scope_brief, 'Old unpublished draft'); assert.equal(dispatched, 1);
  } finally { await f.close(); }
});
