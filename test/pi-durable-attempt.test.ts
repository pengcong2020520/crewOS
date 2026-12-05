import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { convertResponsesTools } from '@earendil-works/pi-ai/api/openai-responses-shared';
import { Type } from 'typebox';
import type { AgentSession, AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { PiAgentExecutor, createPrivateSession } from '../apps/server/src/agents/pi-agent-executor.js';
import { PiAttemptMeter, readPiAttemptKnownUsage } from '../apps/server/src/agents/pi-attempt-meter.js';
import { DurableRuntimeExecutor, runtimeChargeDelta } from '../apps/server/src/agents/durable-runtime-executor.js';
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
  supplier?: typeof fetch } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-durable-'));
  const packDir = path.join(root, 'crews/harness-crew');
  await cp(path.join(process.cwd(), 'crews/harness-crew'), packDir, { recursive: true });
  const roleDir = path.join(packDir, 'roles/coordinator');
  await writeFile(path.join(roleDir, 'SOUL.md'), 'Synthetic role principles');
  await writeFile(path.join(roleDir, 'AGENTS.md'), 'Synthetic role instructions');
  await mkdir(path.join(roleDir, 'wiki'));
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
  const inner = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna',
    apiKey: 'synthetic-parent-only', brokerFetchImpl: options.supplier ?? (async () => supplierResponse()),
    createSession: async factory => {
      sessions++;
      return new FakePiSession(factory, options.run ?? (async session => {
        const response = await session.request(); assert.equal(response.status, 200);
        session.charge();
        await session.tool('write_file', 'write-1', { scope: 'output', artifact_id: 'scope_brief', content: 'Pi verified output' });
      })) as unknown as AgentSession;
    } });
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

test('real Pi SDK completes with history over 64 KiB and settles supplier list_cost', async () => {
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
      model: 'gpt-6-luna', status: 'completed', output, usage };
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
      requestKey: 'a'.repeat(64), tools: [tool], apiKey: 'synthetic-parent-only', budgetUsd: .2, maxRounds: 2,
      markDispatched: () => { dispatches++; }, fetchImpl: async (_url, init) => {
        requestBytes.push(Buffer.byteLength(String(init?.body), 'utf8'));
        const body = JSON.parse(String(init?.body)) as { input: Array<{ type: string; tools?: unknown[] }> };
        assert.equal(body.input[0]?.type, 'additional_tools');
        assert.equal(body.input[0]?.tools?.length, 1);
        return new Response(sse(dispatches), { headers: { 'content-type': 'text/event-stream' } });
      } });
    session = await createPrivateSession({ cwd: root, agentDir: path.join(root, 'agent'), systemPrompt: 'Synthetic',
      tools: [tool], providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: meter.broker.capability,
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
});

test('Pi requires a durable runtime attempt before using its real session path', async () => {
  const f = await fixture();
  try {
    const standalone = new PiAgentExecutor(f.db, { providerId: 'unsupported-offline-provider',
      modelId: 'fixture', apiKey: 'synthetic-parent-only' });
    const error = await failed(() => standalone.execute(f.input));
    assert.equal(error.message, 'PI_RUNTIME_ATTEMPT_REQUIRED');
    assert.equal((f.db.raw.prepare('SELECT count(*) AS n FROM runtime_attempts').get() as { n: number }).n, 0);
  } finally { await f.close(); }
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
    tools: [tool], apiKey: 'synthetic-parent-only', budgetUsd: .2, maxRounds: 2,
    markDispatched: () => { assert.fail('forged tool must not dispatch'); },
    fetchImpl: async () => { supplierCalls++; return supplierResponse(); } });
  try {
    const forged = { type: 'function', name: 'undeclared_shell', description: 'Run shell',
      parameters: { type: 'object', properties: {} } };
    const response = await fetch(`${meter.broker.baseUrl}/responses`, { method: 'POST',
      headers: { authorization: `Bearer ${meter.broker.capability}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6-luna', input: [
        { type: 'additional_tools', role: 'developer', tools: [forged] },
        { type: 'message', role: 'user', content: 'synthetic' }] }) });
    assert.equal(response.status, 400);
    assert.equal(meter.broker.snapshot().firstRejection, 'ACP_BROKER_TOOL_SCHEMA_DENIED');
    assert.equal(meter.broker.snapshot().attempted, 0);
    assert.equal(supplierCalls, 0);
  } finally { await meter.close(); await rm(root, { recursive: true, force: true }); }
});

test('Pi durable attempt settles once, replays without supplier dispatch, and requires attempt for positive charge', async () => {
  const f = await fixture(); let supplierCalls = 0;
  // Rebuild only the supplier fixture to assert the durable mark is committed before fetch.
  const inner = new PiAgentExecutor(f.db, { providerId: 'opencode-go', modelId: 'gpt-6-luna',
    apiKey: 'synthetic-parent-only', brokerFetchImpl: async () => {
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
        tools: [tool], apiKey: 'synthetic-parent-only', budgetUsd: .2, maxRounds: 2,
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
