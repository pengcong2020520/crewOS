import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { CodexAppServerExecutor } from '../apps/server/src/agents/codex-app-server-executor.js';
import { CodexJsonRpcClient, resolveCodexBinary, verifyCodexBinary } from '../apps/server/src/agents/codex-jsonrpc-client.js';
import { DurableRuntimeExecutor, runtimeChargeDelta } from '../apps/server/src/agents/durable-runtime-executor.js';
import { createExternalRuntimeAdapters } from '../apps/server/src/agents/external-runtime-factory.js';
import type { PiGatewayConfig } from '../apps/server/src/agents/pi-gateway-client.js';
import { serviceRuntimeCapabilities } from '../apps/server/src/agents/runtime-admission.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import { RuntimeExecutorRouter } from '../apps/server/src/agents/runtime-executor-router.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { WorkflowRunner, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { startEgressLedgerProxy } from '../apps/server/src/gateway/egress-ledger-proxy.js';
import { EgressLeaseStore } from '../apps/server/src/gateway/egress-lease-store.js';
import { publicFailureSummary } from '../apps/server/src/gateway/public-error.js';
import type { NodeSandbox } from '../apps/server/src/sandbox/docker-node.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { doctorCheckEnv, doctorCheckExecution, runtimeCapabilities, type HostEnvironment } from '../packages/cli/src/doctor.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const execFileAsync = promisify(execFile);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const supplierUsage = (listCost: number | null = 0.042) => ({
  status: 'completed',
  usage: {
    input_tokens: 120,
    output_tokens: 45,
    input_tokens_details: { cached_tokens: 20 },
    cost: 0,
    opencode: listCost === null ? {} : { list_cost: listCost },
  },
});

async function startBifrostAndLedger(supplier: typeof fetch) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-codex-gw-'));
  const store = new EgressLeaseStore(path.join(root, 'ledger.sqlite'));
  const vendorKey = 'synthetic-vendor-secret-codex-only-egress';
  const internalToken = 'synthetic-codex-internal-token-32b';
  const adminToken = 'synthetic-codex-admin-token-32bytes';
  const setupToken = 'synthetic-codex-bifrost-setup-32b';
  const virtualKey = 'synthetic-codex-virtual-key-32bytes';
  let keyIssues = 0;
  let bifrostInferences = 0;

  const proxy = await startEgressLedgerProxy({
    store,
    apiKey: vendorKey,
    internalToken,
    adminToken,
    upstreamBaseUrl: 'https://synthetic.example',
    fetchImpl: async (url, init) => {
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${vendorKey}`);
      return supplier(url, init);
    },
    port: 0,
    timeoutMs: 3_000,
  });

  const bifrost = http.createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200);
      res.end('ok');
      return;
    }
    if (req.url === '/api/governance/virtual-keys') {
      assert.equal(req.headers['x-bifrost-setup-token'], setupToken);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { provider_configs: unknown[] };
      assert.deepEqual(body.provider_configs, [{ provider: 'opencode-go', allowed_models: ['gpt-6-luna'], key_ids: ['*'] }]);
      keyIssues++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ virtual_key: { value: virtualKey } }));
      return;
    }
    assert.equal(req.url, '/v1/responses');
    assert.equal(req.headers.authorization, `Bearer ${virtualKey}`);
    const leaseHeader = req.headers['x-bf-eh-x-crewos-lease'];
    assert.equal(typeof leaseHeader, 'string');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
    assert.equal(body.model, 'opencode-go/gpt-6-luna');
    bifrostInferences++;
    const forwarded = await fetch(`${proxy.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${internalToken}`,
        'content-type': 'application/json',
        'x-bf-eh-x-crewos-lease': String(leaseHeader),
      },
      body: JSON.stringify({ ...body, model: 'gpt-6-luna' }),
    });
    res.writeHead(forwarded.status, { 'content-type': forwarded.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await forwarded.arrayBuffer()));
  });

  await new Promise<void>((resolve) => bifrost.listen(0, '127.0.0.1', resolve));
  const port = (bifrost.address() as { port: number }).port;
  const gateway: PiGatewayConfig = {
    mode: 'bifrost',
    gatewayUrl: `http://127.0.0.1:${port}`,
    ledgerUrl: proxy.baseUrl,
    gatewayToken: setupToken,
    ledgerAdminToken: adminToken,
  };

  return {
    root,
    store,
    proxy,
    gateway,
    secrets: { vendorKey, internalToken, adminToken, setupToken, virtualKey },
    counts: () => ({ keyIssues, bifrostInferences }),
    close: async () => {
      bifrost.closeAllConnections();
      await new Promise<void>((resolve) => bifrost.close(() => resolve()));
      await proxy.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function writeMockCodexServer(dir: string, scriptBody: string): Promise<string> {
  const file = path.join(dir, 'mock-codex-app-server.mjs');
  await writeFile(file, scriptBody, 'utf8');
  return file;
}

const STANDARD_MOCK_SERVER = `
import { readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const mode = process.argv[2] ?? 'ok';
const recordPath = process.argv[3] ?? '';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let turnCount = 0;
let activeTimer;

const record = (entry) => {
  if (!recordPath) return;
  const existing = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) : [];
  existing.push(entry);
  writeFileSync(recordPath, JSON.stringify(existing, null, 2));
};

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    record({
      event: 'initialize',
      cwd: process.cwd(),
      envKeys: Object.keys(process.env).sort(),
      openaiBaseUrl: process.env.OPENAI_BASE_URL ?? null,
      openaiApiKey: process.env.OPENAI_API_KEY ?? null,
    });
    send({ id: msg.id, result: { userAgent: 'mock-codex/0.172.0' } });
    return;
  }
  if (msg.method === 'initialized') return;
  if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thr_mock_1' } } });
    return;
  }
  if (msg.method === 'turn/interrupt') {
    if (activeTimer) clearTimeout(activeTimer);
    record({ event: 'turn/interrupt', params: msg.params });
    send({ id: msg.id, result: {} });
    send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted', items: [], error: null } } });
    return;
  }
  if (msg.method === 'turn/start') {
    turnCount++;
    const turnId = 'turn_mock_' + turnCount;
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'inProgress', items: [], error: null } } });

    // Check staged read-only inputs / wiki if present
    const cwd = process.cwd();
    const promptText = msg.params.input?.[0]?.text ?? '';
    let inputReadOnly = null;
    const inputFile = path.join(cwd, 'inputs', 'brief', 'scope-brief.md');
    if (existsSync(inputFile)) {
      try { writeFileSync(inputFile, 'mutated'); inputReadOnly = false; }
      catch { inputReadOnly = true; }
    }
    record({
      event: 'turn/start',
      turn: turnCount,
      inputReadOnly,
      hasWikiFile: existsSync(path.join(cwd, 'wiki', 'WIKI.md')),
      hasSkillFile: existsSync(path.join(cwd, 'skills', 'tdd-slice-implementation', 'SKILL.md')),
      hasSkillReference: existsSync(path.join(cwd, 'skills', 'tdd-slice-implementation', 'references', 'guide.md')),
      hasLegacyReference: existsSync(path.join(cwd, 'skills', 'tdd-slice-implementation', 'references', 'unread-legacy.md')),
      stagedGuideHex: readFileSync(path.join(cwd, 'skills', 'tdd-slice-implementation', 'references', 'guide.md')).toString('hex'),
      stagedLegacyHex: readFileSync(path.join(cwd, 'skills', 'tdd-slice-implementation', 'references', 'unread-legacy.md')).toString('hex'),
      promptContainsWikiRef: promptText.includes('source SHA-256'),
      dockerHandoff: promptText.includes('CREWOS_TEST_TMP') && promptText.includes('不要在编辑环境')
        && promptText.includes('结束当前回合') && promptText.includes('Docker'),
      recovering: promptText.includes('本轮已挂载全部草稿'),
      obsoleteInstruction: promptText.includes('完成后重新运行验证'),
    });

    const callModel = async (input) => {
      const res = await fetch(process.env.OPENAI_BASE_URL + '/responses', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + process.env.OPENAI_API_KEY,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-6-luna',
          input: Array.isArray(input) ? input : [{ role: 'user', content: input ?? 'turn ' + turnCount }],
          max_output_tokens: 512,
        }),
      });
      return { status: res.status, text: await res.text() };
    };

    if (['oversized', 'spoof-limit', 'size-then-valid'].includes(mode)) {
      await callModel();
      if (mode !== 'spoof-limit') {
        const rejected = await callModel('x'.repeat(256 * 1024));
        record({ event: 'over-limit', status: rejected.status });
        if (mode === 'size-then-valid') await callModel();
      }
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId,
        turn: { id: turnId, status: 'failed', items: [], error: { message: 'CODEX_RELAY_BODY_TOO_LARGE: private input' } } } });
      return;
    }

    if (mode === 'handoff') {
      const ready = existsSync(path.join(cwd, 'app/server.mjs')) && existsSync(path.join(cwd, 'tests/server.test.mjs'));
      await callModel();
      send({ method: 'item/completed', params: { threadId: msg.params.threadId, turnId,
        item: { type: 'commandExecution', id: 'local-check', command: 'node --test', status: 'failed' } } });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId,
        turn: { id: turnId, status: ready ? 'completed' : 'failed', items: [], error: null } } });
      return;
    }

    if (mode === 'hang-after-request') {
      await callModel();
      activeTimer = setTimeout(() => {
        send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed', items: [], error: null } } });
      }, 60_000);
      return;
    }

    if (mode === 'hang-inflight') {
      void callModel().catch(() => {});
      activeTimer = setTimeout(() => {}, 60_000);
      return;
    }

    if (mode === 'two-requests-second-fails') {
      const r1 = await callModel();
      const r2 = await callModel();
      record({ event: 'two-requests', statuses: [r1.status, r2.status] });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'failed', items: [], error: { message: 'upstream failed' } } } });
      return;
    }

    if (mode === 'exceed-rounds') {
      const r1 = await callModel();
      const r2 = await callModel();
      record({ event: 'exceed-rounds', statuses: [r1.status, r2.status] });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'failed', items: [], error: { message: 'round limit' } } } });
      return;
    }

    const modelRes = mode === 'large-history' ? await callModel([
        { role: 'developer', content: 'Keep the gate' },
        { role: 'user', content: '验收要求' },
        { type: 'function_call', name: 'exec_command', call_id: 'first', arguments: '{"cmd":"cat inputs/spec"}' },
        { type: 'function_call_output', call_id: 'first', output: 'Process exited with code 0\\nOutput:\\nBEGIN' + '中'.repeat(88000) + 'END' },
        { type: 'function_call', name: 'exec_command', call_id: 'last', arguments: '{"cmd":"ls"}' },
        { type: 'function_call_output', call_id: 'last', output: 'recent output' },
      ]) : await callModel();
    if (modelRes.status !== 200) {
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'failed', items: [], error: { message: modelRes.text } } } });
      return;
    }

    const truncated = JSON.parse(modelRes.text).status === 'incomplete';
    if (truncated || mode === 'turn-fails') {
      if (mode === 'truncated-then-clean') await callModel();
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId,
        turn: { id: turnId, status: mode === 'interrupted' ? 'interrupted' : 'failed', items: [], error: null } } });
      return;
    }

    const outDir = cwd;
    mkdirSync(path.join(outDir, 'app'), { recursive: true });
    if (mode !== 'repair-acceptance') mkdirSync(path.join(outDir, 'tests'), { recursive: true });

    if (mode === 'repair-acceptance') {
      mkdirSync(path.join(outDir, 'specs'), { recursive: true });
      writeFileSync(path.join(outDir, 'app', 'server.mjs'), 'export const ok = true;');
      const revised = turnCount > 1 && promptText.includes('ACCEPTANCE_COVERAGE_MISSING')
        && promptText.includes('具体业务值');
      writeFileSync(path.join(outDir, 'specs', 'acceptance.json'), JSON.stringify({
        schemaVersion: 1, id: 'read-value', title: 'Read a value',
        phases: [{ name: 'read', requests: [{
          id: 'read', description: 'read value', method: 'GET', path: '/item',
          expect: { status: 200, ...(revised ? { textIncludes: 'validated' } : {}) },
        }] }],
      }));
    } else if (mode === 'symlink-output') {
      symlinkSync('/etc/hosts', path.join(outDir, 'app', 'server.mjs'));
    } else if (mode === 'undeclared-output') {
      writeFileSync(path.join(outDir, 'app', 'server.mjs'), 'export const ok = true;\\n');
      writeFileSync(path.join(outDir, 'app', 'extra.mjs'), 'export const sneaky = true;\\n');
    } else if (mode === 'repair-once') {
      const code = turnCount === 1
        ? 'export const value = 0;\\n'
        : 'export const value = 42;\\n';
      writeFileSync(path.join(outDir, 'app', 'server.mjs'), code);
      writeFileSync(path.join(outDir, 'tests', 'server.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(42, 42);\\n');
    } else {
      writeFileSync(path.join(outDir, 'app', 'server.mjs'), 'export const appName = "codex-built";\\n');
      writeFileSync(path.join(outDir, 'tests', 'server.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(1, 1);\\n');
    }

    send({ method: 'item/completed', params: { threadId: msg.params.threadId, turnId, item: { type: 'fileChange', id: 'fc_' + turnCount, status: 'completed', changes: [{ path: 'outputs/app/server.mjs' }] } } });
    send({ method: 'item/completed', params: { threadId: msg.params.threadId, turnId, item: { type: 'commandExecution', id: 'cmd_' + turnCount, status: 'completed', command: 'node --check outputs/app/server.mjs' } } });
    send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed', items: [], error: null } } });
  }
});
`;

async function createCodexWorkflowFixture(options: {
  supplier: typeof fetch;
  mockMode: string;
  sandbox?: NodeSandbox;
  maxRounds?: number;
  maxRepairTurns?: number;
  maxDurationMs?: number;
  includeTestsValidator?: boolean;
}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-codex-e2e-'));
  const gw = await startBifrostAndLedger(options.supplier);
  const packDir = path.join(root, 'crews', 'codex-test-crew');
  await mkdir(path.join(packDir, 'roles/builder/skills/tdd-slice-implementation'), { recursive: true });
  await mkdir(path.join(packDir, 'roles/builder/wiki'), { recursive: true });
  await writeFile(path.join(packDir, 'roles/builder/IDENTITY.md'), '# Builder\nname: 研发\n');
  await writeFile(path.join(packDir, 'roles/builder/SOUL.md'), 'Deterministic coding builder.');
  await writeFile(path.join(packDir, 'roles/builder/AGENTS.md'), 'Write clean code into outputs/.');
  await writeFile(path.join(packDir, 'roles/builder/wiki/WIKI.md'), '# Builder Wiki\nCodex heavy-lane architecture reference.\n');
  await writeFile(path.join(packDir, 'roles/builder/wiki/index.md'), '- WIKI.md\n');
  await writeFile(path.join(packDir, 'roles/builder/skills/tdd-slice-implementation/SKILL.md'),
    `# TDD\n## 触发条件\n研发阶段\n## 执行步骤\n编写实现与测试\n## 正反例对照\n正例通过\n## 交付验收清单\n通过测试\n${'内容说明'.repeat(140)}`);
  await mkdir(path.join(packDir, 'roles/builder/skills/tdd-slice-implementation/references'));
  await writeFile(path.join(packDir, 'roles/builder/skills/tdd-slice-implementation/references/guide.md'), 'Scoped skill reference.\n');
  await writeFile(path.join(packDir, 'roles/builder/skills/tdd-slice-implementation/references/unread-legacy.md'), Buffer.from([0xff]));

  const validators = options.includeTestsValidator === false
    ? ['non_empty_outputs']
    : ['non_empty_outputs', 'sandbox_unit_tests_exit_zero'];
  const validatorConfig = options.includeTestsValidator === false
    ? {}
    : {
      sandbox_unit_tests_exit_zero: {
        sourceArtifacts: ['app_server', 'app_tests'],
        testCommand: ['node', '--test', 'tests/server.test.mjs'],
        minTests: 1,
      },
    };
  const agentLimits = {
    ...(options.maxRounds !== undefined ? { maxRounds: options.maxRounds } : {}),
    ...(options.maxDurationMs !== undefined ? { maxDurationMs: options.maxDurationMs } : {}),
  };

  await writeFile(path.join(packDir, 'crew.yaml'), `
schemaVersion: 1
id: codex-test-crew
name: Codex Test Crew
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
    skills: [tdd-slice-implementation]
    readDirs: [brief]
    writeDirs: ${options.mockMode === 'repair-acceptance' ? '[app, specs]' : '[app, tests]'}
artifacts:
  - id: scope_brief
    path: brief/scope-brief.md
  - id: app_server
    path: app/server.mjs
  - id: app_tests
    path: ${options.mockMode === 'repair-acceptance' ? 'specs/acceptance.json' : 'tests/server.test.mjs'}
`, 'utf8');

  await writeFile(path.join(packDir, 'workflow.yaml'), `
entry: implement_app
coordinator: builder
maxSteps: 10
nodes:
  - id: implement_app
    type: task
    role: builder
    skills: [tdd-slice-implementation]
    dependsOnArtifacts: [scope_brief]
    outputs: [app_server, app_tests]
    validators: ${JSON.stringify(validators)}
    ${Object.keys(validatorConfig).length ? `validatorConfig: ${JSON.stringify(validatorConfig)}` : ''}
    ${Object.keys(agentLimits).length ? `agentLimits: ${JSON.stringify(agentLimits)}` : ''}
    next: gate_done
  - id: gate_done
    type: human_gate
    role: builder
    next: done
    rejectTarget: implement_app
  - id: done
    type: done
`, 'utf8');

  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  const project = db.createProject({
    title: 'Codex Heavy Task',
    demand: 'Build the codex heavy-lane reference module',
    chatId: 'chat-codex',
    rootId: 'root-codex',
    ownerId: 'owner-1',
    packId: pack.manifest.id,
    packVersion: pack.manifest.version,
    packHash: await hashPack(packDir),
    entryNodeId: 'implement_app',
    budgetLimitUsd: 2.0,
    stepLimitUsd: 0.5,
  });

  // Seed upstream brief artifact
  const artifactsDir = path.join(root, 'workspace', project.id, 'artifacts');
  await mkdir(path.join(artifactsDir, 'brief'), { recursive: true });
  await writeFile(path.join(artifactsDir, 'brief/scope-brief.md'), '# Scope Brief\nBuild codex app.\n', 'utf8');

  const recordPath = path.join(root, 'mock-codex-record.json');
  const mockScript = await writeMockCodexServer(root, STANDARD_MOCK_SERVER);

  const defaultSandbox: NodeSandbox = options.sandbox ?? {
    runTests: async () => ({
      exitCode: 0,
      timedOut: false,
      output: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\n',
      durationMs: 1,
      image: 'synthetic-sandbox',
    }),
  };

  const codexInner = new CodexAppServerExecutor(db, {
    gateway: gw.gateway,
    modelId: 'gpt-6-luna',
    sandbox: defaultSandbox,
    command: process.execPath,
    args: [mockScript, options.mockMode, recordPath],
    maxRepairTurns: options.maxRepairTurns,
  });
  const durable = new DurableRuntimeExecutor(db, 'codex', codexInner);
  const router = new RuntimeExecutorRouter({ codex: durable }, true);
  const lanes = new Lanes();
  const runner = new WorkflowRunner(db, root, pack, router, lanes, defaultSandbox);

  return {
    root,
    gw,
    db,
    pack,
    project,
    lanes,
    durable,
    codexInner,
    router,
    runner,
    recordPath,
    close: async () => {
      try { db.close(); } catch { /* ignore */ }
      await gw.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('CodexAppServerExecutor runs on heavy lane, scrubs secrets, stages wiki/inputs, settles Bifrost+Ledger list_cost and commits tamper-proof revisions', async () => {
  const secretBackup = {
    BIFROST_SETUP_TOKEN: process.env.BIFROST_SETUP_TOKEN,
    CREWOS_EGRESS_ADMIN_TOKEN: process.env.CREWOS_EGRESS_ADMIN_TOKEN,
    FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET,
    MODEL_API_KEY: process.env.MODEL_API_KEY,
    OPENCODE_GO_API_KEY: process.env.OPENCODE_GO_API_KEY,
  };
  process.env.BIFROST_SETUP_TOKEN = 'host-bifrost-secret-must-not-leak';
  process.env.CREWOS_EGRESS_ADMIN_TOKEN = 'host-egress-admin-must-not-leak';
  process.env.FEISHU_APP_SECRET = 'host-feishu-secret-must-not-leak';
  process.env.MODEL_API_KEY = 'host-model-key-must-not-leak';
  process.env.OPENCODE_GO_API_KEY = 'host-vendor-key-must-not-leak';

  let observedHeavyActive = 0;
  let observedStandardActive = 0;

  const f = await createCodexWorkflowFixture({
    mockMode: 'ok',
    supplier: async () => new Response(JSON.stringify({
      id: 'resp_codex_1',
      model: 'gpt-6-luna',
      ...supplierUsage(0.042),
      output: [],
    }), { headers: { 'content-type': 'application/json' } }),
  });

  const unsubscribe = f.lanes.subscribe(() => {
    const snap = f.lanes.snapshot();
    if (snap.heavy.active > observedHeavyActive) observedHeavyActive = snap.heavy.active;
    if (snap.standard.active > observedStandardActive) observedStandardActive = snap.standard.active;
  });

  try {
    const finalProject = await f.runner.resume(f.project.id);
    assert.equal(finalProject.status, 'waiting_gate');
    assert.equal(finalProject.current_node_id, 'gate_done');
    assert.equal(observedHeavyActive, 1, 'codex node must acquire heavy lane');
    assert.equal(observedStandardActive, 0, 'codex node must not acquire standard lane');

    // Verify exact Bifrost + Egress Ledger settlement
    assert.equal(f.gw.counts().keyIssues, 1);
    assert.equal(f.gw.counts().bifrostInferences, 1);
    assert.equal(finalProject.spent_usd, 0.042);

    const attempt = f.db.raw.prepare('SELECT state,cost_known,cost_usd,charged_usd,runtime_kind,input_tokens,output_tokens,cache_read_tokens FROM runtime_attempts WHERE project_id=?')
      .get(f.project.id) as Record<string, unknown>;
    assert.equal(attempt.state, 'settled');
    assert.equal(attempt.cost_known, 1);
    assert.equal(attempt.cost_usd, 0.042);
    assert.equal(attempt.charged_usd, 0.042);
    assert.equal(attempt.runtime_kind, 'codex');
    assert.equal(attempt.input_tokens, 100); // 120 - 20 cached
    assert.equal(attempt.output_tokens, 45);
    assert.equal(attempt.cache_read_tokens, 20);

    // Verify scrubbed child environment & staged read-only inputs/skills/wiki
    const records = JSON.parse(await readFile(f.recordPath, 'utf8')) as Array<Record<string, unknown>>;
    const initRecord = records.find((item) => item.event === 'initialize')!;
    const envKeys = initRecord.envKeys as string[];
    for (const forbidden of ['BIFROST_SETUP_TOKEN', 'CREWOS_EGRESS_ADMIN_TOKEN', 'FEISHU_APP_SECRET', 'MODEL_API_KEY', 'OPENCODE_GO_API_KEY']) {
      assert.equal(envKeys.includes(forbidden), false, `child env must not contain ${forbidden}`);
    }
    assert.match(String(initRecord.openaiBaseUrl), /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.notEqual(initRecord.openaiApiKey, f.gw.secrets.vendorKey);
    assert.notEqual(initRecord.openaiApiKey, f.gw.secrets.setupToken);
    assert.notEqual(initRecord.openaiApiKey, f.gw.secrets.adminToken);
    assert.notEqual(initRecord.openaiApiKey, f.gw.secrets.internalToken);
    assert.notEqual(initRecord.openaiApiKey, f.gw.secrets.virtualKey);

    const turnRecord = records.find((item) => item.event === 'turn/start')!;
    assert.equal(turnRecord.inputReadOnly, true, 'staged inputs/ must be read-only');
    assert.equal(turnRecord.hasWikiFile, true, 'staged wiki/ must exist');
    assert.equal(turnRecord.hasSkillFile, true, 'staged skills/ must exist');
    assert.equal(turnRecord.hasSkillReference, true, 'staged skill references must exist');
    assert.equal(turnRecord.hasLegacyReference, true, 'staging must not decode an unused locked reference');
    assert.equal(turnRecord.stagedGuideHex, Buffer.from('Scoped skill reference.\n').toString('hex'));
    assert.equal(turnRecord.stagedLegacyHex, 'ff', 'staging must preserve non-UTF-8 reference bytes');
    assert.equal(turnRecord.promptContainsWikiRef, true, 'external role wiki citation must be injected');

    const wikiEvents = f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='external_wiki_retrieval'")
      .get(f.project.id) as { n: number };
    assert.equal(wikiEvents.n, 1);

    // Verify published artifacts and tamper-proof artifact_revisions gate enforcement
    const publishedServer = path.join(f.root, 'workspace', f.project.id, 'artifacts/app/server.mjs');
    assert.equal(await readFile(publishedServer, 'utf8'), 'export const appName = "codex-built";\n');
    const revisions = f.db.raw.prepare('SELECT artifact_id,content_sha256,created_by_agent FROM artifact_revisions WHERE project_id=? ORDER BY artifact_id')
      .all(f.project.id) as Array<{ artifact_id: string; content_sha256: string; created_by_agent: string }>;
    assert.equal(revisions.length, 2);
    assert.equal(revisions[0]!.artifact_id, 'app_server');
    assert.equal(revisions[0]!.content_sha256, sha('export const appName = "codex-built";\n'));

    // Tampering with published output must block human gate approval
    await writeFile(publishedServer, 'export const appName = "tampered";\n', 'utf8');
    assert.throws(() => f.runner.submitGate(f.project.id, 'owner-1', 'approve'), /GATE_ARTIFACT_TAMPERED/);
    await writeFile(publishedServer, 'export const appName = "codex-built";\n', 'utf8');
    assert.equal(f.runner.submitGate(f.project.id, 'owner-1', 'approve').current_node_id, 'done');
  } finally {
    unsubscribe();
    for (const [k, v] of Object.entries(secretBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await f.close();
  }
});

test('CodexAppServerExecutor repairs failed sandbox tests on a follow-up turn and bills both rounds accurately', async () => {
  let sandboxRuns = 0;
  const sandbox: NodeSandbox = {
    runTests: async (stageDir) => {
      sandboxRuns++;
      const serverCode = await readFile(path.join(stageDir, 'app/server.mjs'), 'utf8');
      if (serverCode.includes('value = 0')) {
        return { exitCode: 1, timedOut: false, output: 'AssertionError: expected 42 got 0', durationMs: 1, image: 'synthetic-sandbox' };
      }
      return { exitCode: 0, timedOut: false, output: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n', durationMs: 1, image: 'synthetic-sandbox' };
    },
  };
  const f = await createCodexWorkflowFixture({
    mockMode: 'repair-once',
    sandbox,
    supplier: async () => new Response(JSON.stringify({
      id: 'resp_repair',
      model: 'gpt-6-luna',
      ...supplierUsage(0.015),
      output: [],
    }), { headers: { 'content-type': 'application/json' } }),
  });
  try {
    const done = await f.runner.resume(f.project.id);
    assert.equal(done.status, 'waiting_gate');
    assert.equal(sandboxRuns, 3); // 2 inside CodexAppServerExecutor (fail + pass) + 1 in WorkflowRunner.validate
    assert.equal(f.gw.counts().bifrostInferences, 2);
    assert.ok(Math.abs(done.spent_usd - 0.03) < 1e-9);
    const published = await readFile(path.join(f.root, 'workspace', f.project.id, 'artifacts/app/server.mjs'), 'utf8');
    assert.match(published, /value = 42/);
  } finally {
    await f.close();
  }
});

function billedTurn(truncated: boolean): Response {
  return Response.json({ id: 'resp_bounded', model: 'gpt-6-luna', output: [], ...supplierUsage(.015),
    ...(truncated ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } : {}) });
}

test('Codex hands restored files to both Docker checks even when an editor command failed', async () => {
  const files = { 'app/server.mjs': 'export const value = 42;', 'tests/server.test.mjs': 'import "node:test";' };
  let runs = 0;
  const f = await createCodexWorkflowFixture({
    mockMode: 'handoff', supplier: async () => billedTurn(false),
    sandbox: { runTests: async (dir) => {
      for (const [relative, expected] of Object.entries(files)) {
        assert.equal(await readFile(path.join(dir, relative), 'utf8'), expected);
      }
      runs++;
      return { exitCode: 0, timedOut: false, output: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n', durationMs: 1, image: 'synthetic' };
    } },
  });
  try {
    const draft = path.join(f.root, 'workspace', f.project.id, 'roles/builder/scratch/.agent-tools/implement_app');
    for (const [name, value] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(draft, name)), { recursive: true });
      await writeFile(path.join(draft, name), value);
    }
    assert.equal((await f.runner.resume(f.project.id)).status, 'waiting_gate');
    assert.equal(runs, 2);
    assert.equal(f.gw.counts().bifrostInferences, 1);
    const records = JSON.parse(await readFile(f.recordPath, 'utf8')) as Array<Record<string, unknown>>;
    const first = records.find((r) => r.event === 'turn/start')!;
    assert.equal(first.dockerHandoff, true);
    assert.equal(first.recovering, true);
    assert.equal(first.obsoleteInstruction, false);
  } finally { await f.close(); }
});

test('Codex reports only a locally verified oversized request and settles the earlier call', async () => {
  for (const mode of ['oversized', 'spoof-limit', 'size-then-valid']) {
    const f = await createCodexWorkflowFixture({ mockMode: mode, supplier: async () => billedTurn(false) });
    try {
      const code = mode === 'oversized' ? 'CODEX_RELAY_BODY_TOO_LARGE' : 'CODEX_TURN_FAILED';
      await assert.rejects(f.runner.resume(f.project.id), new RegExp(code));
      const sent = mode === 'size-then-valid' ? 2 : 1;
      assert.equal(f.gw.counts().bifrostInferences, sent);
      const row = f.db.raw.prepare('SELECT state, cost_known, charged_usd, error_code FROM runtime_attempts WHERE project_id=?')
        .get(f.project.id) as Record<string, unknown>;
      assert.equal(row.error_code, code);
      assert.equal(row.state, 'settled');
      assert.equal(row.cost_known, 1);
      assert.equal(row.charged_usd, sent * .015);
      assert.equal(f.db.raw.prepare('SELECT 1 FROM artifact_revisions WHERE project_id=?').get(f.project.id), undefined);
    } finally { await f.close(); }
  }
});

test('the workflow sends probe requirements to Codex and repairs only inside its billed attempt', async () => {
  let requests = 0;
  const f = await createCodexWorkflowFixture({ mockMode: 'repair-acceptance', maxRepairTurns: 1,
    maxRounds: 2, includeTestsValidator: false, supplier: async () => { requests++; return billedTurn(false); } });
  try {
    const runner = new WorkflowRunner(f.db, f.root, f.pack, f.router, f.lanes, undefined, undefined,
      { async run() { throw new Error('an author cannot invoke the independent audit'); } });
    const result = await runner.resume(f.project.id);
    assert.equal(result.status, 'waiting_gate');
    const records = JSON.parse(await readFile(f.recordPath, 'utf8')) as Array<Record<string, unknown>>;
    assert.equal(records.find((r) => r.event === 'turn/start')?.dockerHandoff, false);
    assert.equal(requests, 2);
    const attempts = f.db.raw.prepare('SELECT state, cost_known FROM runtime_attempts WHERE project_id=?').all(f.project.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.state, 'settled');
    assert.equal(attempts[0]!.cost_known, 1);
    const events = f.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_draft_rejected'").all(f.project.id);
    assert.equal(events.length, 1);
    assert.match(String(events[0]!.payload_json), /ACCEPTANCE_COVERAGE_MISSING: app_tests/);
    const saved = await readFile(path.join(f.root, 'workspace', f.project.id, 'artifacts/specs/acceptance.json'), 'utf8');
    assert.equal(JSON.parse(saved).phases[0].requests[0].expect.textIncludes, 'validated');
  } finally { await f.close(); }
});

test('Codex only continues a settled output truncation within the original turn and cost caps', async () => {
  let calls = 0;
  const f = await createCodexWorkflowFixture({
    mockMode: 'ok', maxRepairTurns: 1, maxRounds: 2, supplier: async () => billedTurn(++calls === 1),
  });
  try {
    const done = await f.runner.resume(f.project.id);
    assert.equal(done.status, 'waiting_gate');
    assert.equal(f.gw.counts().bifrostInferences, 2);
    assert.ok(Math.abs(done.spent_usd - .03) < 1e-9);
    const attempts = f.db.raw.prepare('SELECT state, cost_known, charged_usd FROM runtime_attempts WHERE project_id=?')
      .all(f.project.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.state, 'settled');
    assert.equal(attempts[0]!.cost_known, 1);
    assert.equal(attempts[0]!.charged_usd, done.spent_usd);
    const events = f.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_output_truncated'")
      .all(f.project.id);
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(String(events[0]!.payload_json)).runtime, 'codex');
    assert.match(await readFile(path.join(f.root, 'workspace', f.project.id, 'artifacts/app/server.mjs'), 'utf8'), /codex-built/);
  } finally { await f.close(); }
});

test('Codex truncation stops on exhaustion, interruption, normal failure or a later clean receipt', async () => {
  for (const [mode, repairs, maxRounds, calls, expected] of [
    ['ok', 1, 4, 2, /CODEX_OUTPUT_TRUNCATED_LIMIT/],
    ['ok', 0, 4, 1, /CODEX_OUTPUT_TRUNCATED_LIMIT/],
    ['ok', 2, 1, 1, /CODEX_ROUND_LIMIT/],
    ['interrupted', 2, 4, 1, /CODEX_ABORTED/],
    ['turn-fails', 2, 4, 1, /CODEX_TURN_FAILED/],
    ['truncated-then-clean', 2, 4, 2, /CODEX_TURN_FAILED/],
  ] as const) {
    let ordinal = 0;
    const f = await createCodexWorkflowFixture({
      mockMode: mode, maxRepairTurns: repairs, maxRounds,
      supplier: async () => billedTurn(mode !== 'turn-fails' && (mode !== 'truncated-then-clean' || ++ordinal === 1)),
    });
    try {
      await assert.rejects(f.runner.resume(f.project.id), expected);
      assert.equal(f.gw.counts().bifrostInferences, calls);
      assert.ok(Math.abs(f.db.getProject(f.project.id)!.spent_usd - calls * .015) < 1e-9);
      const published = f.db.raw.prepare("SELECT * FROM artifact_revisions WHERE project_id=? AND rel_path='app/server.mjs'")
        .all(f.project.id);
      assert.equal(published.length, 0);
    } finally { await f.close(); }
  }
});

test('CodexAppServerExecutor cancellation sends turn/interrupt, terminates child, locks lease, and reconciles settled cost', async () => {
  const f = await createCodexWorkflowFixture({
    mockMode: 'hang-after-request',
    includeTestsValidator: false,
    supplier: async () => new Response(JSON.stringify({
      id: 'resp_cancel_1',
      model: 'gpt-6-luna',
      ...supplierUsage(0.025),
      output: [],
    }), { headers: { 'content-type': 'application/json' } }),
  });
  try {
    const controller = new AbortController();
    const workspace = await prepareRoleWorkspace(f.root, f.pack.manifest.id, f.project.id, 'builder', f.pack.dir);
    const node = f.pack.workflow.nodes[0]!;
    const runPromise = f.durable.execute({
      project: f.project,
      node,
      workspace,
      pack: f.pack,
      idempotencyKey: 'cancel-lineage',
      signal: controller.signal,
    });

    // Wait until the first request settles in Egress Ledger, then abort mid-turn.
    for (let i = 0; i < 60; i++) {
      if (f.gw.counts().bifrostInferences >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(f.gw.counts().bifrostInferences, 1);
    controller.abort(new Error('USER_STOP'));

    let caught: unknown;
    try { await runPromise; assert.fail('expected cancellation error'); }
    catch (error) { caught = error; }
    assert.ok(caught instanceof RuntimeExecutionError);
    assert.equal(caught.message, 'CODEX_ABORTED');
    assert.equal(caught.incurredCostUsd, 0.025);
    assert.equal(caught.outcome, 'settled');

    const records = JSON.parse(await readFile(f.recordPath, 'utf8')) as Array<Record<string, unknown>>;
    assert.ok(records.some((item) => item.event === 'turn/interrupt'), 'abort must send turn/interrupt');

    const lease = f.gw.store.db.prepare('SELECT locked_reason FROM egress_leases').get() as { locked_reason: string | null };
    assert.equal(lease.locked_reason, 'EGRESS_CANCELLED');
  } finally {
    await f.close();
  }
});

test('unsettled Egress Ledger receipt fails closed as unknown, preserves known cost, and blocks retryFailed', async () => {
  let supplierCalls = 0;
  const f = await createCodexWorkflowFixture({
    mockMode: 'two-requests-second-fails',
    includeTestsValidator: false,
    supplier: async () => {
      supplierCalls++;
      if (supplierCalls === 1) {
        return new Response(JSON.stringify({
          id: 'resp_ok_1',
          model: 'gpt-6-luna',
          ...supplierUsage(0.015),
          output: [],
        }), { headers: { 'content-type': 'application/json' } });
      }
      // Second response omits list_cost -> Egress Ledger finalizes as unknown!
      return new Response(JSON.stringify({
        id: 'resp_bad_2',
        model: 'gpt-6-luna',
        ...supplierUsage(null),
        output: [],
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    await assert.rejects(f.runner.resume(f.project.id), /CODEX_COST_UNKNOWN|CODEX_TURN_FAILED/);
    const project = f.db.getProject(f.project.id)!;
    assert.equal(project.status, 'failed');
    assert.equal(project.spent_usd, 0.015);
    const attempt = f.db.raw.prepare('SELECT state,cost_known,cost_usd,charged_usd FROM runtime_attempts WHERE project_id=?')
      .get(f.project.id) as { state: string; cost_known: number; cost_usd: number; charged_usd: number };
    assert.equal(attempt.state, 'unknown');
    assert.equal(attempt.cost_known, 0);
    assert.equal(attempt.cost_usd, 0.015);
    assert.equal(attempt.charged_usd, 0.015);

    assert.throws(() => f.runner.retryFailed(f.project.id, 'owner-1'), /RETRY_RUNTIME_UNSETTLED/);
  } finally {
    await f.close();
  }
});

test('CodexAppServerExecutor rejects symlinks, undeclared files, maxRounds breach, and missing runtimeAttempt', async () => {
  for (const [mode, expected] of [
    ['symlink-output', /CODEX_OUTPUT_UNSAFE/],
    ['undeclared-output', /CODEX_UNDECLARED_OUTPUT/],
    ['exceed-rounds', /CODEX_ROUND_LIMIT/],
  ] as const) {
    const f = await createCodexWorkflowFixture({
      mockMode: mode,
      maxRounds: mode === 'exceed-rounds' ? 1 : 4,
      includeTestsValidator: false,
      supplier: async () => new Response(JSON.stringify({
        id: 'resp_guard',
        model: 'gpt-6-luna',
        ...supplierUsage(0.005),
        output: [],
      }), { headers: { 'content-type': 'application/json' } }),
    });
    try {
      await assert.rejects(f.runner.resume(f.project.id), expected);
    } finally {
      await f.close();
    }
  }

  // Standalone execution without DurableRuntimeExecutor attemptId must fail closed.
  const f = await createCodexWorkflowFixture({
    mockMode: 'ok',
    includeTestsValidator: false,
    supplier: async () => new Response(JSON.stringify({
      id: 'resp_unused',
      model: 'gpt-6-luna',
      ...supplierUsage(0.005),
      output: [],
    }), { headers: { 'content-type': 'application/json' } }),
  });
  try {
    const workspace = await prepareRoleWorkspace(f.root, f.pack.manifest.id, f.project.id, 'builder', f.pack.dir);
    await assert.rejects(f.codexInner.execute({
      project: f.project,
      node: f.pack.workflow.nodes[0]!,
      workspace,
      pack: f.pack,
      idempotencyKey: 'no-attempt',
      signal: new AbortController().signal,
    }), /CODEX_RUNTIME_ATTEMPT_REQUIRED/);

    // WorkflowRunner also enforces RUNTIME_ATTEMPT_REQUIRED for codex roles
    const rawRunner = new WorkflowRunner(f.db, f.root, f.pack, {
      execute: async () => ({
        costUsd: 0.01,
        artifacts: { app_server: 'x', app_tests: 'y' },
      }),
    });
    await assert.rejects(rawRunner.resume(f.project.id), /RUNTIME_ATTEMPT_REQUIRED/);
    assert.throws(() => runtimeChargeDelta(f.db, {
      projectId: f.project.id,
      nodeId: 'implement_app',
      roleId: 'builder',
      runtime: 'codex',
      packHash: f.project.pack_hash,
      costUsd: 0.01,
    }), /RUNTIME_ATTEMPT_REQUIRED/);
  } finally {
    await f.close();
  }
});

test('pinned @openai/codex@0.172.0 binary passes offline version verification and JSON-RPC initialize handshake with zero network calls', async () => {
  const binary = resolveCodexBinary();
  assert.equal(await verifyCodexBinary(binary), binary);
  const home = await mkdtemp(path.join(tmpdir(), 'crewos-codex-real-hs-'));
  const client = new CodexJsonRpcClient({
    command: binary,
    args: [
      'app-server', '--listen', 'stdio://',
      '-c', 'model_provider="crewos_gateway"',
      '-c', 'model="gpt-6-luna"',
      '-c', 'model_providers.crewos_gateway.name="CrewOS Unified Gateway"',
      '-c', 'model_providers.crewos_gateway.base_url="http://127.0.0.1:1/v1"',
      '-c', 'model_providers.crewos_gateway.env_key="OPENAI_API_KEY"',
      '-c', 'model_providers.crewos_gateway.wire_api="responses"',
      '-c', 'model_providers.crewos_gateway.requires_openai_auth=false',
      '-c', 'approval_policy="never"',
      '-c', 'sandbox_mode="workspace-write"',
      '-c', 'web_search="disabled"',
      '-c', 'analytics.enabled=false',
    ],
    cwd: home,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      HOME: home,
      CODEX_HOME: home,
      CODEX_SQLITE_HOME: home,
      OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
      OPENAI_API_KEY: 'offline-handshake-only',
    },
  });
  try {
    const init = await client.open();
    assert.match(String(init.userAgent ?? ''), /crewos\/0\.172\.0/);
  } finally {
    await client.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('pack validation, doctor, serviceRuntimeCapabilities, factory, public errors, and entrypoints admit pi + codex consistently', async () => {
  const referencePack = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
  assert.equal(referencePack.manifest.version, '1.0.4');
  assert.equal(referencePack.manifest.executionMode, 'reference-only');
  assert.equal(referencePack.manifest.roles.find((r) => r.id === 'fullstack-builder')?.runtime, 'codex');

  const mvpPack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-fullstack-crew'));
  assert.ok(mvpPack.manifest.roles.every((r) => r.runtime === 'pi' || r.runtime === 'codex'));
  assert.equal(mvpPack.manifest.roles.find((r) => r.id === 'fullstack-builder')?.runtime, 'codex');

  // doctor rejects maxToolCalls on codex nodes
  const codexPack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
  codexPack.manifest.roles[0]!.runtime = 'codex';
  const taskNode = codexPack.workflow.nodes.find((n) => n.type === 'task' && n.role === codexPack.manifest.roles[0]!.id)!;
  taskNode.agentLimits = { maxToolCalls: 4 };
  const doctorWithToolLimit = doctorCheckExecution(codexPack, new Set(['pi', 'codex']));
  assert.equal(doctorWithToolLimit.ok, false);
  assert.ok(doctorWithToolLimit.issues.some((issue) => issue.includes('CODEX_TOOL_CALL_LIMIT_UNSUPPORTED')));
  delete taskNode.agentLimits;
  assert.deepEqual(doctorCheckExecution(codexPack, new Set(['pi', 'codex'])), { ok: true, issues: [] });
  assert.equal(doctorCheckExecution(codexPack, new Set(['pi'])).ok, false);

  // Host inventory & service admission intersection
  const hostBoth: HostEnvironment = {
    crewosVersion: '0.2.0-mvp.1',
    modelCapabilities: { default: ['tool_use'] },
    mcpTools: [],
    sandboxProfiles: [],
    runtimeCapabilities: ['pi', 'codex'],
  };
  assert.deepEqual([...runtimeCapabilities(hostBoth)], ['harness', 'pi', 'codex']);
  assert.deepEqual(doctorCheckEnv({ crewosCompat: '>=0.2.0-mvp.1', requiredModelCapabilities: { default: ['tool_use'] }, requiredMcpTools: [] }, hostBoth), { ok: true, issues: [] });
  assert.deepEqual([...serviceRuntimeCapabilities(hostBoth, new Set(['pi']))], ['pi']);
  assert.deepEqual([...serviceRuntimeCapabilities({ ...hostBoth, runtimeCapabilities: ['pi'] }, new Set(['pi', 'codex']))], ['pi']);
  assert.deepEqual([...serviceRuntimeCapabilities(hostBoth, new Set(['pi', 'codex']))], ['pi', 'codex']);

  // Factory wires both pi and codex via shared gateway without calling any model
  const gw = await startBifrostAndLedger(async () => { throw new Error('MUST_NOT_CALL_SUPPLIER'); });
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-codex-factory-'));
  const db = new CrewDb(path.join(dir, 'state.sqlite'));
  try {
    const admitted = await createExternalRuntimeAdapters(db, {
      env: {
        CREWOS_EXTERNAL_RUNTIMES: 'pi,codex',
        CREWOS_PI_GATEWAY_URL: gw.gateway.gatewayUrl,
        CREWOS_PI_LEDGER_URL: gw.gateway.ledgerUrl,
        BIFROST_SETUP_TOKEN: gw.gateway.gatewayToken,
        CREWOS_EGRESS_ADMIN_TOKEN: gw.gateway.ledgerAdminToken,
      },
    });
    assert.equal(admitted.piGatewayReady, true);
    assert.deepEqual([...admitted.availableRuntimeIds].sort(), ['codex', 'pi']);
    assert.ok(admitted.executors.codex instanceof DurableRuntimeExecutor);
    assert.ok(admitted.executors.pi instanceof DurableRuntimeExecutor);
    assert.equal(gw.counts().keyIssues, 0);
    assert.equal(gw.counts().bifrostInferences, 0);

    // Fails closed when Codex binary verification fails
    await assert.rejects(createExternalRuntimeAdapters(db, {
      env: {
        CREWOS_EXTERNAL_RUNTIMES: 'pi,codex',
        CREWOS_PI_GATEWAY_URL: gw.gateway.gatewayUrl,
        CREWOS_PI_LEDGER_URL: gw.gateway.ledgerUrl,
        BIFROST_SETUP_TOKEN: gw.gateway.gatewayToken,
        CREWOS_EGRESS_ADMIN_TOKEN: gw.gateway.ledgerAdminToken,
      },
      verifyCodex: async () => { throw new Error('CODEX_BINARY_UNAVAILABLE'); },
    }), /CODEX_BINARY_UNAVAILABLE/);

    // Verify publicFailureSummary maps CODEX_* codes cleanly
    assert.equal(publicFailureSummary('RuntimeExecutionError: CODEX_RELAY_BODY_TOO_LARGE: private input'),
      'CODEX_RELAY_BODY_TOO_LARGE: Codex 请求内容超过中转上限');
    assert.equal(publicFailureSummary('RuntimeExecutionError: CODEX_UNLISTED: private input'),
      'WORKFLOW_FAILED: 处理未完成');
    assert.match(publicFailureSummary(new Error('CODEX_ROUND_LIMIT')), /^CODEX_ROUND_LIMIT:/);
    assert.match(publicFailureSummary(new Error('CODEX_TIME_LIMIT')), /^CODEX_TIME_LIMIT:/);
    assert.match(publicFailureSummary(new Error('CODEX_ABORTED')), /^CODEX_ABORTED:/);
    assert.match(publicFailureSummary(new Error('CODEX_PROTOCOL_ERROR')), /^CODEX_PROTOCOL_ERROR:/);
    assert.match(publicFailureSummary(new Error('CODEX_SANDBOX_TEST_FAILED')), /^CODEX_SANDBOX_TEST_FAILED:/);

    // Verify feishu-dev and admin-dev accept host JSON with runtimeCapabilities: ['pi', 'codex']
    const hostFile = path.join(dir, 'host.json');
    await writeFile(hostFile, JSON.stringify(hostBoth), 'utf8');
    const feishuOut = await execFileAsync(process.execPath, [path.resolve('dist/apps/server/src/feishu-dev.js')], {
      env: {
        PATH: process.env.PATH,
        FEISHU_APP_ID: 'cli_test',
        FEISHU_APP_SECRET: 'secret_test',
        FEISHU_TEST_CHAT_ID: 'oc_test',
        CREWOS_HOST_ENVIRONMENT_FILE: hostFile,
        CREWOS_DB_PATH: path.join(dir, 'feishu-probe.sqlite'),
        CREWOS_EXTERNAL_RUNTIMES: 'pi,codex',
      },
    }).catch((err) => err as { stderr?: string });
    assert.match(String(feishuOut.stderr ?? ''), /PI_GATEWAY_CONFIG_MISSING/);
    assert.doesNotMatch(String(feishuOut.stderr ?? ''), /CREWOS_HOST_ENVIRONMENT_INVALID/);

    const adminOut = await execFileAsync(process.execPath, [path.resolve('dist/apps/server/src/admin-dev.js')], {
      env: {
        PATH: process.env.PATH,
        FEISHU_APP_ID: 'cli_biz',
        FEISHU_ADMIN_APP_ID: 'cli_admin',
        FEISHU_ADMIN_APP_SECRET: 'secret_admin',
        FEISHU_ADMIN_NOTIFY_CHAT_ID: 'oc_ops',
        FEISHU_ADMIN_OPS_CHAT_IDS: 'oc_ops',
        FEISHU_ADMIN_UNION_IDS: 'on_admin',
        CREWOS_HOST_ENVIRONMENT_FILE: hostFile,
        CREWOS_DB_PATH: path.join(dir, 'admin-probe.sqlite'),
        CREWOS_EXTERNAL_RUNTIMES: 'pi,codex',
      },
    }).catch((err) => err as { stderr?: string });
    assert.match(String(adminOut.stderr ?? ''), /PI_GATEWAY_CONFIG_MISSING/);
    assert.doesNotMatch(String(adminOut.stderr ?? ''), /CREWOS_HOST_ENVIRONMENT_INVALID/);
  } finally {
    db.close();
    await gw.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex admits one metered request after bounding a large prior shell result', async () => {
  let forwarded = '';
  const f = await createCodexWorkflowFixture({ mockMode: 'large-history', supplier: async (_url, init) => {
    forwarded = Buffer.from(init!.body as Uint8Array).toString('utf8');
    return billedTurn(false);
  } });
  try {
    assert.equal((await f.runner.resume(f.project.id)).status, 'waiting_gate');
    assert.equal(f.gw.counts().bifrostInferences, 1);
    assert.ok(Buffer.byteLength(forwarded) <= 256 * 1024);
    const { input } = JSON.parse(forwarded);
    assert.equal(input.length, 6);
    assert.equal(input[0].content, 'Keep the gate');
    assert.equal(input[1].content, '验收要求');
    assert.equal(input[2].arguments, '{"cmd":"cat inputs/spec"}');
    assert.equal(input[3].call_id, 'first');
    assert.match(input[3].output, /BEGIN.*CrewOS.*END/s);
    assert.equal(input[5].output, 'recent output');
    const [row] = f.db.raw.prepare('SELECT state, charged_usd FROM runtime_attempts').all();
    assert.equal(row!.state, 'settled');
    assert.equal(row!.charged_usd, .015);
  } finally { await f.close(); }
});
