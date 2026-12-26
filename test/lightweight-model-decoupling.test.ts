import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CodexAppServerExecutor } from '../apps/server/src/agents/codex-app-server-executor.js';
import { DurableRuntimeExecutor } from '../apps/server/src/agents/durable-runtime-executor.js';
import { createExternalRuntimeAdapters } from '../apps/server/src/agents/external-runtime-factory.js';
import { runRoleChat } from '../apps/server/src/agents/model-chat.js';
import { PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { PiGatewayClient, piGatewayConfigFromEnv } from '../apps/server/src/agents/pi-gateway-client.js';
import { loadRoleProfile } from '../apps/server/src/agents/role-profile.js';
import { RuntimeExecutorRouter } from '../apps/server/src/agents/runtime-executor-router.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { startEgressLedgerProxy } from '../apps/server/src/gateway/egress-ledger-proxy.js';
import { EgressLeaseStore } from '../apps/server/src/gateway/egress-lease-store.js';
import { redactSandboxFailureExcerpt, type NodeSandbox } from '../apps/server/src/sandbox/docker-node.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { buildBifrostArtifacts } from '../packages/protocol/src/model-gateway-config.js';
import {
  configuredRatesFromEnv,
  resolveThreeTupleModelConfig,
  selectModelForRole,
} from '../packages/protocol/src/model-manifest.js';

const internalToken = 'synthetic-decoupled-internal-32b';
const adminToken = 'synthetic-decoupled-admin-32byte';

async function startStandardOpenAiMock(handler: (req: {
  url: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}) => { status?: number; contentType?: string; body: string }) {
  const hits: Array<{ url: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    const entry = { url: req.url ?? '', auth: req.headers.authorization, body: parsed };
    hits.push(entry);
    const out = handler(entry);
    res.writeHead(out.status ?? 200, { 'content-type': out.contentType ?? 'application/json' });
    res.end(out.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    hits,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('3-tuple config + per-purpose overrides resolve coding, critic, and vision cleanly without vendor lock-in', () => {
  const resolved = resolveThreeTupleModelConfig({
    MODEL_BASE_URL: 'http://127.0.0.1:11434/v1',
    MODEL_API_KEY: 'ollama',
    MODEL_NAME: 'qwen3:8b-local',
    MODEL_CODING_NAME: 'qwen3-coder:30b',
    MODEL_CRITIC_NAME: 'deepseek-r1:14b',
    MODEL_VISION_NAME: 'qwen3-vl:2b-instruct',
  });
  assert.equal(resolved.providerId, 'custom');
  assert.equal(resolved.modelId, 'qwen3:8b-local');
  assert.equal(resolved.wireApi, 'chat_completions');
  assert.equal(selectModelForRole(resolved.manifest, { roleId: 'coordinator' }).modelId, 'qwen3:8b-local');
  assert.equal(selectModelForRole(resolved.manifest, { roleId: 'fullstack-builder' }).modelId, 'qwen3-coder:30b');
  assert.equal(selectModelForRole(resolved.manifest, { roleId: 'qa-security-auditor', nodeType: 'review' }).modelId, 'deepseek-r1:14b');
  assert.equal(selectModelForRole(resolved.manifest, { roleId: 'spec-architect', visionAccess: true }).modelId, 'qwen3-vl:2b-instruct');

  const artifacts = buildBifrostArtifacts(resolved.manifest, {}, { useLedgerEgress: true });
  const providers = artifacts.config.providers as Record<string, { keys: Array<{ models: string[]; value: string }> }>;
  assert.deepEqual(Object.keys(providers), ['custom']);
  assert.equal(providers.custom!.keys[0]!.value, 'env.CREWOS_EGRESS_INTERNAL_TOKEN');
  assert.deepEqual(providers.custom!.keys[0]!.models.sort(), [
    'deepseek-r1:14b', 'qwen3-coder:30b', 'qwen3-vl:2b-instruct', 'qwen3:8b-local',
  ]);
});

test('3-tuple PiAgentExecutor + EgressLedgerProxy run real Pi SDK over /v1/chat/completions with unpriced_tokens ($0) and configured_rate', async () => {
  for (const mode of ['unpriced_tokens', 'configured_rate'] as const) {
    const root = await mkdtemp(path.join(tmpdir(), `crewos-decoupled-pi-${mode}-`));
    let callCount = 0;
    const mock = await startStandardOpenAiMock(({ url, auth, body }) => {
      assert.equal(url, '/v1/chat/completions');
      assert.equal(auth, 'Bearer local');
      assert.equal(body.model, 'qwen3:8b-local');
      callCount++;
      if (callCount === 1) {
        const sse = [
          `data: ${JSON.stringify({
            id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model: 'qwen3:8b-local',
            choices: [{ index: 0, delta: {
              role: 'assistant',
              tool_calls: [{
                index: 0, id: 'call_write_1', type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ scope: 'output', artifact_id: 'scope_brief', content: 'Local Qwen decoupled artifact' }),
                },
              }],
            }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model: 'qwen3:8b-local',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 100 } },
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return { contentType: 'text/event-stream', body: sse };
      }
      const sse = [
        `data: ${JSON.stringify({
          id: 'chatcmpl_2', object: 'chat.completion.chunk', created: 1, model: 'qwen3:8b-local',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Artifact written cleanly.' }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: 'chatcmpl_2', object: 'chat.completion.chunk', created: 1, model: 'qwen3:8b-local',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 100 } },
        })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
      return { contentType: 'text/event-stream', body: sse };
    });
    const store = new EgressLeaseStore(path.join(root, 'ledger.sqlite'));
    const rates = mode === 'configured_rate'
      ? configuredRatesFromEnv({
        MODEL_INPUT_COST_PER_MILLION: '2',
        MODEL_OUTPUT_COST_PER_MILLION: '6',
        MODEL_CACHE_READ_COST_PER_MILLION: '0.5',
      })
      : undefined;
    // Keyless loopback: empty apiKey automatically defaults to 'local' inside EgressLedgerProxy.
    const proxy = await startEgressLedgerProxy({
      store,
      apiKey: '',
      internalToken,
      adminToken,
      upstreamBaseUrl: mock.baseUrl,
      configuredRates: rates,
      port: 0,
      timeoutMs: 5_000,
    });
    const db = new CrewDb(path.join(root, 'crew.sqlite'));
    try {
      const env: NodeJS.ProcessEnv = {
        CREWOS_EXTERNAL_RUNTIMES: 'pi',
        CREWOS_PI_GATEWAY_MODE: 'direct',
        CREWOS_PI_LEDGER_URL: proxy.baseUrl,
        CREWOS_EGRESS_INTERNAL_TOKEN: internalToken,
        CREWOS_EGRESS_ADMIN_TOKEN: adminToken,
        MODEL_BASE_URL: mock.baseUrl,
        MODEL_NAME: 'qwen3:8b-local',
      };
      const admitted = await createExternalRuntimeAdapters(db, { env });
      assert.equal(admitted.piGatewayReady, true);

      const packDir = path.join(root, 'crews', 'harness-crew');
      await cp(path.join(process.cwd(), 'crews', 'harness-crew'), packDir, { recursive: true });
      await writeFile(path.join(packDir, 'roles/coordinator/SOUL.md'), 'Local Qwen coordinator.');
      await writeFile(path.join(packDir, 'roles/coordinator/AGENTS.md'), 'Write scope_brief.');
      await mkdir(path.join(packDir, 'roles/coordinator/wiki'), { recursive: true });
      const pack = await loadCrewPack(packDir);
      pack.manifest.roles[0]!.runtime = 'pi';
      const project = db.createProject({
        title: 'Decoupled Pi', demand: 'Generate brief with local model', chatId: 'chat', rootId: 'root',
        ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
        packHash: await hashPack(packDir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: 0.45,
      });
      const router = new RuntimeExecutorRouter(admitted.executors, true);
      const runner = new WorkflowRunner(db, root, pack, router, new Lanes());
      const done = await runner.resume(project.id);
      assert.equal(done.status, 'waiting_gate');
      const published = await readFile(path.join(root, 'workspace', project.id, 'artifacts/brief/scope-brief.md'), 'utf8');
      assert.equal(published, 'Local Qwen decoupled artifact');

      // Per request: uncached input = 900 * $2/1M = 0.0018, cached = 100 * $0.5/1M = 0.00005, output = 200 * $6/1M = 0.0012 -> 0.00305 * 2 = 0.0061
      const expectedCost = mode === 'configured_rate' ? 0.0061 : 0;
      assert.ok(Math.abs(done.spent_usd - expectedCost) < 1e-9, `expected ${expectedCost}, got ${done.spent_usd}`);
      const leaseRow = store.db.prepare('SELECT id FROM egress_leases').get() as { id: string };
      const receipts = store.receipts(leaseRow.id);
      assert.equal(receipts.length, 2);
      assert.deepEqual(receipts.map((r) => r.costSource), [mode, mode]);
      assert.deepEqual(receipts.map((r) => r.finishReason), ['tool_calls', 'stop']);
      assert.equal(receipts[0]!.inputTokens, 1000);
      assert.equal(receipts[0]!.outputTokens, 200);
      assert.equal(receipts[0]!.cacheReadTokens, 100);
    } finally {
      db.close();
      await proxy.close();
      store.close();
      await mock.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('broken /v1/chat/completions SSE stream without finish_reason still fails closed as unknown', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-broken-sse-'));
  const mock = await startStandardOpenAiMock(() => ({
    contentType: 'text/event-stream',
    body: `data: ${JSON.stringify({
      id: 'chatcmpl_broken', object: 'chat.completion.chunk', created: 1, model: 'qwen3:8b-local',
      choices: [{ index: 0, delta: { content: 'partial...' }, finish_reason: null }],
    })}\n\n`,
  }));
  const store = new EgressLeaseStore(path.join(root, 'ledger.sqlite'));
  const proxy = await startEgressLedgerProxy({
    store, apiKey: 'ollama', internalToken, adminToken, upstreamBaseUrl: mock.baseUrl, port: 0, timeoutMs: 2_000,
  });
  try {
    const gw = new PiGatewayClient(piGatewayConfigFromEnv({
      CREWOS_PI_GATEWAY_MODE: 'direct',
      CREWOS_PI_LEDGER_URL: proxy.baseUrl,
      CREWOS_EGRESS_INTERNAL_TOKEN: internalToken,
      CREWOS_EGRESS_ADMIN_TOKEN: adminToken,
      MODEL_BASE_URL: mock.baseUrl,
      MODEL_NAME: 'qwen3:8b-local',
    }));
    const lease = await gw.createLease({
      callerType: 'chat', projectId: 'P-BROKEN', nodeId: 'chat', attemptId: 'broken-1',
      projectRemainingUsd: 1, maxRequests: 1, maxOutputTokens: 256, maxRequestBytes: 4096,
      allowedModels: ['qwen3:8b-local'],
    });
    const res = await fetch(lease.chatCompletionsUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${lease.inferenceToken}`, 'content-type': 'application/json', [lease.leaseHeader]: lease.token },
      body: JSON.stringify({ model: 'qwen3:8b-local', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    assert.equal(res.status, 502);
    assert.match(await res.text(), /EGRESS_VENDOR_INCOMPLETE/);
    const receipts = await gw.receipts(lease.id);
    assert.equal(receipts[0]?.status, 'unknown');
  } finally {
    await proxy.close();
    store.close();
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('model-chat works over /v1/chat/completions through EgressLedgerProxy and direct keyless loopback', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-decoupled-chat-'));
  const mock = await startStandardOpenAiMock(({ url, body }) => {
    assert.equal(url, '/v1/chat/completions');
    assert.equal(body.model, 'qwen3:8b-local');
    return {
      body: JSON.stringify({
        id: 'chatcmpl_ok', object: 'chat.completion', model: 'qwen3:8b-local',
        choices: [{ index: 0, message: { role: 'assistant', content: '本地千问回复正常。' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
      }),
    };
  });
  const store = new EgressLeaseStore(path.join(root, 'ledger.sqlite'));
  const proxy = await startEgressLedgerProxy({
    store, apiKey: 'ollama', internalToken, adminToken, upstreamBaseUrl: mock.baseUrl, port: 0, timeoutMs: 2_000,
  });
  try {
    const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
    const profile = await loadRoleProfile(pack, 'coordinator');

    // 1. Direct keyless loopback chat completions
    const direct = await runRoleChat(profile, [{ role: 'user', content: '你好' }], {
      baseUrl: mock.baseUrl,
      model: 'qwen3:8b-local',
      wireApi: 'chat_completions',
    });
    assert.equal(direct.text, '本地千问回复正常。');
    assert.equal(direct.inputTokens, 40);
    assert.equal(direct.outputTokens, 12);
    assert.equal(direct.estimatedCostUsd, 0);
    assert.equal(direct.costSource, 'unpriced_tokens');

    // 2. Gateway chat completions via direct EgressLedgerProxy
    const client = new PiGatewayClient(piGatewayConfigFromEnv({
      CREWOS_PI_GATEWAY_MODE: 'direct',
      CREWOS_PI_LEDGER_URL: proxy.baseUrl,
      CREWOS_EGRESS_INTERNAL_TOKEN: internalToken,
      CREWOS_EGRESS_ADMIN_TOKEN: adminToken,
      MODEL_BASE_URL: mock.baseUrl,
      MODEL_NAME: 'qwen3:8b-local',
    }));
    const viaGateway = await runRoleChat(profile, [{ role: 'user', content: '网关你好' }], {
      model: 'qwen3:8b-local',
      maxOutputTokens: 400,
      gateway: {
        client,
        application: {
          callerType: 'chat', projectId: 'P-CHAT', nodeId: 'discussion', attemptId: 'chat-attempt-1',
          projectRemainingUsd: 1, maxRequests: 1, maxOutputTokens: 400, maxRequestBytes: 16 * 1024,
          allowedModels: ['qwen3:8b-local'],
        },
      },
    });
    assert.equal(viaGateway.text, '本地千问回复正常。');
    assert.equal(viaGateway.costSource, 'unpriced_tokens');
    assert.equal(viaGateway.estimatedCostUsd, 0);
  } finally {
    await proxy.close();
    store.close();
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('CodexAppServerExecutor settles standard OpenAI /v1/responses, recovers from max_output_tokens incomplete truncation, and emits redacted <=4KB failureExcerpt on sandbox failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-decoupled-codex-'));
  let responseCall = 0;
  const mock = await startStandardOpenAiMock(({ url, body }) => {
    assert.equal(url, '/v1/responses');
    assert.equal(body.model, 'qwen3:8b-local');
    responseCall++;
    if (responseCall === 1) {
      // First response hits max_output_tokens cleanly (recoverable truncation — must NOT kill attempt!)
      return {
        contentType: 'text/event-stream',
        body: `event: response.incomplete\ndata: ${JSON.stringify({
          type: 'response.incomplete',
          response: {
            id: 'resp_trunc_1', object: 'response', model: 'qwen3:8b-local',
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }],
            usage: { input_tokens: 500, output_tokens: 512, input_tokens_details: { cached_tokens: 0 } },
          },
        })}\n\n`,
      };
    }
    return {
      body: JSON.stringify({
        id: `resp_ok_${responseCall}`, object: 'response', model: 'qwen3:8b-local', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
        usage: { input_tokens: 500, output_tokens: 100 },
      }),
    };
  });
  const store = new EgressLeaseStore(path.join(root, 'ledger.sqlite'));
  const proxy = await startEgressLedgerProxy({
    store,
    apiKey: 'ollama',
    internalToken,
    adminToken,
    upstreamBaseUrl: mock.baseUrl,
    configuredRates: { inputCostPerMillion: 1, outputCostPerMillion: 2 },
    port: 0,
    timeoutMs: 5_000,
  });

  const mockCodexScript = path.join(root, 'mock-codex.mjs');
  await writeFile(mockCodexScript, `
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let turn = 0;
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ id: msg.id, result: { userAgent: 'mock-codex/0.172.0' } }); return; }
  if (msg.method === 'initialized') return;
  if (msg.method === 'thread/start') { send({ id: msg.id, result: { thread: { id: 'thr_1' } } }); return; }
  if (msg.method === 'turn/start') {
    turn++;
    const turnId = 'turn_' + turn;
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } });
    send({ method: 'turn/started', params: { threadId: 'thr_1', turn: { id: turnId, status: 'inProgress', items: [], error: null } } });
    const call = () => fetch(process.env.OPENAI_BASE_URL + '/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3:8b-local', input: 'turn ' + turn, max_output_tokens: 512 }),
    });
    if (turn === 1) {
      // Call 1 returns incomplete(max_output_tokens), then Call 2 continues in the same attempt!
      const r1 = await call();
      if (r1.status !== 200) throw new Error('FIRST_CALL_FAILED_' + r1.status);
      await r1.text();
      const r2 = await call();
      if (r2.status !== 200) throw new Error('SECOND_CALL_FAILED_' + r2.status);
      await r2.text();
    } else {
      const r = await call();
      if (r.status !== 200) throw new Error('REPAIR_CALL_FAILED_' + r.status);
      await r.text();
    }
    const outDir = process.cwd();
    mkdirSync(path.join(outDir, 'app'), { recursive: true });
    mkdirSync(path.join(outDir, 'tests'), { recursive: true });
    writeFileSync(path.join(outDir, 'app/server.mjs'), turn === 1 ? 'export const v = 0;\\n' : 'export const v = 42;\\n');
    writeFileSync(path.join(outDir, 'tests/server.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(1, 1);\\n');
    send({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: turnId, status: 'completed', items: [], error: null } } });
  }
});
`, 'utf8');

  const packDir = path.join(root, 'crews', 'codex-decoupled');
  await mkdir(path.join(packDir, 'roles/builder/skills/impl'), { recursive: true });
  await mkdir(path.join(packDir, 'roles/builder/wiki'), { recursive: true });
  await writeFile(path.join(packDir, 'roles/builder/IDENTITY.md'), '# Builder\nname: 研发\n');
  await writeFile(path.join(packDir, 'roles/builder/SOUL.md'), 'Deterministic builder.');
  await writeFile(path.join(packDir, 'roles/builder/AGENTS.md'), 'Write outputs.');
  await writeFile(path.join(packDir, 'roles/builder/wiki/WIKI.md'), '# Wiki\nDecoupled test.\n');
  await writeFile(path.join(packDir, 'roles/builder/wiki/index.md'), '- WIKI.md\n');
  await writeFile(path.join(packDir, 'roles/builder/skills/impl/SKILL.md'),
    `# Impl\n## 触发条件\n研发\n## 执行步骤\n编码\n## 正反例对照\n正例\n## 交付验收清单\n通过\n${'内容'.repeat(200)}`);
  await writeFile(path.join(packDir, 'crew.yaml'), `
schemaVersion: 1
id: codex-decoupled
name: Codex Decoupled
version: 0.1.0
executionMode: active
environmentContract:
  crewosCompat: ">=0.2.0-mvp.1"
  requiredModelCapabilities:
    default: [tool_use]
  requiredMcpTools: []
  sandboxProfile: py-node-calc
budget:
  defaultProjectLimitUsd: 2.0
  defaultStepLimitUsd: 0.5
  warnThresholdRatio: 0.8
roles:
  - id: builder
    runtime: codex
    skills: [impl]
    readDirs: []
    writeDirs: [app, tests]
artifacts:
  - id: app_server
    path: app/server.mjs
  - id: app_tests
    path: tests/server.test.mjs
`, 'utf8');
  await writeFile(path.join(packDir, 'workflow.yaml'), `
entry: build
coordinator: builder
maxSteps: 10
nodes:
  - id: build
    type: task
    role: builder
    skills: [impl]
    outputs: [app_server, app_tests]
    validators: [non_empty_outputs, sandbox_unit_tests_exit_zero]
    validatorConfig:
      sandbox_unit_tests_exit_zero:
        sourceArtifacts: [app_server, app_tests]
        testCommand: [node, --test, tests/server.test.mjs]
        minTests: 1
    next: done
  - id: done
    type: done
`, 'utf8');

  const db = new CrewDb(path.join(root, 'state.sqlite'));
  try {
    const pack = await loadCrewPack(packDir);
    const project = db.createProject({
      title: 'Codex Truncation & Excerpt', demand: 'Test decoupled codex', chatId: 'chat', rootId: 'root',
      ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: await hashPack(packDir), entryNodeId: 'build', budgetLimitUsd: 2, stepLimitUsd: 0.5,
    });
    const longOutput = `${'X'.repeat(6000)}\nAuthorization: Bearer super-secret-value\n/Users/alice/private/file.ts\nAssertionError: expected 42 got 0`; // privacy-check: allow home-path synthetic fixture
    const sandbox: NodeSandbox = {
      runTests: async (dir) => {
        const code = await readFile(path.join(dir, 'app/server.mjs'), 'utf8');
        if (code.includes('v = 0')) {
          return { exitCode: 1, timedOut: false, output: longOutput, durationMs: 5, image: 'synthetic' };
        }
        return { exitCode: 0, timedOut: false, output: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n', durationMs: 5, image: 'synthetic' };
      },
    };
    const gwConfig = piGatewayConfigFromEnv({
      CREWOS_PI_GATEWAY_MODE: 'direct',
      CREWOS_PI_LEDGER_URL: proxy.baseUrl,
      CREWOS_EGRESS_INTERNAL_TOKEN: internalToken,
      CREWOS_EGRESS_ADMIN_TOKEN: adminToken,
      MODEL_BASE_URL: mock.baseUrl,
      MODEL_NAME: 'qwen3:8b-local',
    });
    const inner = new CodexAppServerExecutor(db, {
      gateway: gwConfig,
      providerId: 'custom',
      modelId: 'qwen3:8b-local',
      sandbox,
      command: process.execPath,
      args: [mockCodexScript],
    });
    const durable = new DurableRuntimeExecutor(db, 'codex', inner);
    const runner = new WorkflowRunner(db, root, pack, new RuntimeExecutorRouter({ codex: durable }, true), new Lanes(), sandbox);
    const done = await runner.resume(project.id);
    assert.equal(done.status, 'done');
    assert.equal(responseCall, 3); // 1 truncated + 1 continuation + 1 sandbox repair

    // Check ledger receipts persisted finish_reason & incomplete_reason & configured_rate
    const lease = store.db.prepare('SELECT id FROM egress_leases').get() as { id: string };
    const receipts = store.receipts(lease.id);
    assert.equal(receipts.length, 3);
    assert.equal(receipts[0]!.status, 'completed');
    assert.equal(receipts[0]!.finishReason, 'length');
    assert.equal(receipts[0]!.incompleteReason, 'max_output_tokens');
    assert.equal(receipts[0]!.costSource, 'configured_rate');
    assert.equal(receipts[1]!.finishReason, 'stop');
    assert.equal(receipts[1]!.incompleteReason, null);

    // Check redacted <= 4096 char failureExcerpt emitted in project_events for sandbox test failure
    const failEvent = db.raw.prepare(
      "SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='codex_sandbox_test' AND json_extract(payload_json,'$.status')='failed'",
    ).get(project.id) as { payload_json: string } | undefined;
    assert.ok(failEvent, 'expected codex_sandbox_test failure event');
    const payload = JSON.parse(failEvent.payload_json) as { failureExcerpt: string };
    assert.ok(payload.failureExcerpt.length > 0 && payload.failureExcerpt.length <= 4096);
    assert.match(payload.failureExcerpt, /AssertionError: expected 42 got 0/);
    assert.doesNotMatch(payload.failureExcerpt, /super-secret-value/);
    assert.doesNotMatch(payload.failureExcerpt, /\/Users\/alice/);
    assert.match(payload.failureExcerpt, /\[REDACTED\]/);
    assert.match(payload.failureExcerpt, /\[HOST_PATH\]/);

    // Verify WorkflowRunner sandbox_test failure also emits failureExcerpt
    const excerpt = redactSandboxFailureExcerpt(longOutput);
    assert.ok(excerpt.length <= 4096);
    assert.doesNotMatch(excerpt, /super-secret-value|\/Users\/alice/);
  } finally {
    db.close();
    await proxy.close();
    store.close();
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('WorkflowRunner and PiAgentExecutor emit redacted <= 4096 char failureExcerpt on sandbox test failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-sandbox-excerpt-'));
  const db = new CrewDb(path.join(root, 'state.sqlite'));
  try {
    const packDir = path.join(root, 'crews', 'excerpt-crew');
    await mkdir(path.join(packDir, 'roles/builder/wiki'), { recursive: true });
    await writeFile(path.join(packDir, 'roles/builder/IDENTITY.md'), '# Builder\nname: 研发\n');
    await writeFile(path.join(packDir, 'roles/builder/SOUL.md'), 'Builder.');
    await writeFile(path.join(packDir, 'roles/builder/AGENTS.md'), 'Build.');
    await writeFile(path.join(packDir, 'crew.yaml'), `
schemaVersion: 1
id: excerpt-crew
name: Excerpt Crew
version: 0.1.0
executionMode: active
environmentContract:
  crewosCompat: ">=0.2.0-mvp.1"
  requiredModelCapabilities:
    default: [tool_use]
  requiredMcpTools: []
  sandboxProfile: py-node-calc
budget:
  defaultProjectLimitUsd: 2.0
  defaultStepLimitUsd: 0.5
  warnThresholdRatio: 0.8
roles:
  - id: builder
    runtime: harness
    skills: []
    readDirs: []
    writeDirs: [app, tests]
artifacts:
  - id: app_server
    path: app/server.mjs
  - id: app_tests
    path: tests/server.test.mjs
`, 'utf8');
    await writeFile(path.join(packDir, 'workflow.yaml'), `
entry: build
coordinator: builder
maxSteps: 5
nodes:
  - id: build
    type: task
    role: builder
    outputs: [app_server, app_tests]
    validators: [non_empty_outputs, sandbox_unit_tests_exit_zero]
    validatorConfig:
      sandbox_unit_tests_exit_zero:
        sourceArtifacts: [app_server, app_tests]
        testCommand: [node, --test, tests/server.test.mjs]
        minTests: 1
    next: done
  - id: done
    type: done
`, 'utf8');
    const pack = await loadCrewPack(packDir);
    const project = db.createProject({
      title: 'Sandbox Excerpt', demand: 'test failure diagnostic', chatId: 'chat', rootId: 'root',
      ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: await hashPack(packDir), entryNodeId: 'build', budgetLimitUsd: 2, stepLimitUsd: 0.5,
    });
    const secretOutput = `${'A'.repeat(5000)}\napi_key=top-secret-key-999\n/home/dev/app.js\n✖ failing test case`; // privacy-check: allow home-path synthetic fixture
    const failingSandbox: NodeSandbox = {
      runTests: async () => ({ exitCode: 1, timedOut: false, output: secretOutput, durationMs: 3, image: 'synthetic' }),
    };
    const runner = new WorkflowRunner(db, root, pack, {
      execute: async () => ({
        costUsd: 0,
        artifacts: { app_server: 'export const x = 1;', app_tests: 'throw new Error("boom");' },
      }),
    }, new Lanes(), failingSandbox);
    await assert.rejects(runner.resume(project.id), /SANDBOX_TEST_FAILED/);
    const row = db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='sandbox_test'")
      .get(project.id) as { payload_json: string } | undefined;
    assert.ok(row);
    const payload = JSON.parse(row.payload_json) as { failureExcerpt?: string };
    assert.ok(typeof payload.failureExcerpt === 'string');
    assert.ok(payload.failureExcerpt.length <= 4096);
    assert.match(payload.failureExcerpt, /✖ failing test case/);
    assert.doesNotMatch(payload.failureExcerpt, /top-secret-key-999/);
    assert.doesNotMatch(payload.failureExcerpt, /\/home\/dev/);

    // Also verify PiAgentExecutor emits failureExcerpt when its test tool fails
    pack.manifest.roles[0]!.runtime = 'pi';
    const piProject = db.createProject({
      title: 'Pi Excerpt', demand: 'pi test failure', chatId: 'chat', rootId: 'root',
      ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: await hashPack(packDir), entryNodeId: 'build', budgetLimitUsd: 2, stepLimitUsd: 0.5,
    });
    const piExec = new PiAgentExecutor(db, {
      providerId: 'custom',
      modelId: 'qwen3:8b-local',
      apiKey: 'top-secret-key-999',
      sandbox: failingSandbox,
      createSession: async (factory) => {
        const listeners = new Set<(event: never) => void>();
        return {
          state: {} as never,
          subscribe: (fn) => { listeners.add(fn as never); return () => listeners.delete(fn as never); },
          abort: async () => {},
          dispose: () => {},
          prompt: async () => {
            const testTool = factory.tools.find((t) => t.name === 'test')!;
            await assert.rejects(testTool.execute('call_test_1', {}, new AbortController().signal, undefined, {} as never), /TOOL_TEST_FAILED/);
            throw new Error('STOP_AFTER_TEST_FAIL');
          },
        };
      },
    });
    const ws = await (await import('../packages/core-guard/src/access.js')).prepareRoleWorkspace(root, pack.manifest.id, piProject.id, 'builder', pack.dir);
    await assert.rejects(piExec.execute({
      project: piProject, node: pack.workflow.nodes[0]!, workspace: ws, pack, idempotencyKey: 'pi-excerpt', signal: new AbortController().signal,
    }));
    const piRow = db.raw.prepare(
      "SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='test' AND json_extract(payload_json,'$.status')='failed'",
    ).get(piProject.id) as { payload_json: string } | undefined;
    assert.ok(piRow, 'expected Pi failed test tool event');
    const piPayload = JSON.parse(piRow.payload_json) as { failureExcerpt?: string };
    assert.ok(typeof piPayload.failureExcerpt === 'string' && piPayload.failureExcerpt.length <= 4096);
    assert.match(piPayload.failureExcerpt, /✖ failing test case/);
    assert.doesNotMatch(piPayload.failureExcerpt, /top-secret-key-999/);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
