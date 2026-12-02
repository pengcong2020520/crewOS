import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmod, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { prepareMacAcpBrokerPreflight } from '../dist/apps/server/src/agents/acp-os-sandbox.js';
import { claimAcpBrokerSession, startAcpResponseBroker } from '../dist/apps/server/src/agents/acp-response-broker.js';

const require = createRequire(import.meta.url);
const live = process.argv.includes('--live');
if (process.argv.slice(2).some((arg) => arg !== '--live')) throw new Error('ACP_PREFLIGHT_ARGUMENT_INVALID');
const root = process.cwd();
await mkdir(path.join(root, 'data'), { recursive: true, mode: 0o700 });
const receiptRoot = live ? path.join(root, 'data/acp-live-preflight')
  : await mkdtemp(path.join(root, 'data/acp-broker-preflight-'));
await mkdir(receiptRoot, { recursive: true, mode: 0o700 });
await chmod(receiptRoot, 0o700);
const stage = path.join(receiptRoot, 'stage');
const receiptFile = path.join(receiptRoot, 'receipts.jsonl');
const agentPath = require.resolve('@agentclientprotocol/codex-acp');
let child, connection, broker;
let ownsStage = false;
let stderrSample = '';
let phase = 'configuration';
let reply = '', toolEvents = 0, permissionRequests = 0;
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(), 70_000);
const fakeResponse = () => {
  const output = { id: 'msg_synthetic', type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer',
    content: [{ type: 'output_text', text: 'ACP_OK', annotations: [] }] };
  const response = { id: 'resp_synthetic', object: 'response', model: 'gpt-6-luna', status: 'completed',
    output: [output], end_turn: true, usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13, cost: 0, opencode: { list_cost: 0 } } };
  const events = [
    ['response.created', { response: { ...response, status: 'in_progress', output: [] } }],
    ['response.output_item.added', { output_index: 0, item: { ...output, status: 'in_progress', content: [] } }],
    ['response.content_part.added', { output_index: 0, item_id: output.id, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] } }],
    ['response.output_text.delta', { output_index: 0, item_id: output.id, content_index: 0, delta: 'ACP_OK' }],
    ['response.output_text.done', { output_index: 0, item_id: output.id, content_index: 0, text: 'ACP_OK' }],
    ['response.content_part.done', { output_index: 0, item_id: output.id, content_index: 0, part: output.content[0] }],
    ['response.output_item.done', { output_index: 0, item: output }],
    ['response.completed', { response }],
  ];
  return new Response(events.map(([type, data], sequence_number) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number, ...data })}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } });
};
try {
  const apiKey = live ? process.env.MODEL_API_KEY : 'protocol-fixture-only';
  if (!apiKey) throw new Error('ACP_PREFLIGHT_PARENT_KEY_MISSING');
  if (live) {
    const response = await fetch('https://opencode.ai/inference/go/v1/models', {
      redirect: 'error', signal: AbortSignal.timeout(10_000) });
    const catalog = await response.json();
    const candidate = catalog.data?.find((item) => item.id === 'gpt-6-luna');
    if (!response.ok || candidate?.api?.responses?.base_url !== 'https://opencode.ai/inference/go/openai/v1'
      || candidate.cost?.text?.input?.price !== .1 || candidate.cost?.text?.output?.price !== .5
      || candidate.cost?.text?.input?.cache?.write?.['12h'] !== .25
      || candidate.cost.text.input.overrides?.some(item => item.price > .2
        || Object.values(item.cache?.write ?? {}).some(price => price > .5))
      || candidate.cost.text.output.overrides?.some(item => item.price > .75)) {
      throw new Error('ACP_PREFLIGHT_MODEL_PRICE_UNVERIFIED');
    }
  }
  broker = await startAcpResponseBroker({ claimSession: () => claimAcpBrokerSession(path.join(receiptRoot, 'session.claim')), apiKey, sessionId: path.basename(receiptRoot),
    maxRequests: 1, budgetUsd: .03, requestReserveUsd: .03, maxRequestBytes: 57 * 1024, timeoutMs: 30_000,
    readReceipts: async () => { try { return (await readFile(receiptFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } },
    recordReceipt: async (receipt) => {
      const handle = await open(receiptFile, 'a', 0o600);
      try { await handle.writeFile(`${JSON.stringify(receipt)}\n`); await handle.sync(); }
      finally { await handle.close(); }
    },
    ...(live ? {} : { fetchImpl: async () => fakeResponse() }),
  });
  ownsStage = true;
  await Promise.all([mkdir(path.join(stage, 'home', '.codex'), { recursive: true }), mkdir(path.join(stage, 'tmp'), { recursive: true })]);
  // These features are process-wide: CODEX_CONFIG session overrides arrive after
  // app-server creates its HTTP client. Set only the new private HOME config.
  await writeFile(path.join(stage, 'home/.codex/config.toml'),
    '[features]\nrespect_system_proxy = false\nsystem_proxy_fallback = false\n', { mode: 0o600 });
  phase = 'sandbox';
  const launch = await prepareMacAcpBrokerPreflight({ stage, agentPath, repoRoot: root,
    brokerPort: Number(new URL(broker.baseUrl).port) });
  const proxy = new URL(broker.baseUrl).origin;
  const env = { PATH: '/usr/bin:/bin', HOME: path.join(stage, 'home'), CODEX_HOME: path.join(stage, 'home/.codex'),
    TMPDIR: path.join(stage, 'tmp'), NO_BROWSER: '1', NO_PROXY: '', no_proxy: '',
    HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, https_proxy: proxy,
    ALL_PROXY: proxy, all_proxy: proxy, INITIAL_AGENT_MODE: 'workspace-write',
    CODEX_CONFIG: JSON.stringify({ model: 'gpt-6-luna', model_reasoning_effort: 'low',
      sandbox_mode: 'workspace-write', approval_policy: 'never',
      features: { respect_system_proxy: false, system_proxy_fallback: false },
      base_instructions: 'This is a synthetic connectivity test. Answer exactly ACP_OK. Do not use tools.' }) };
  child = spawn(launch.command, launch.args, { cwd: stage, env,
    stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  child.stderr.on('data', (chunk) => { stderrSample = (stderrSample + chunk.toString()).slice(-4096); });
  const acp = client({ name: 'CrewOS bounded broker preflight' });
  acp.onRequest(methods.client.session.requestPermission, () => {
    permissionRequests++; return { outcome: { outcome: 'cancelled' } };
  });
  acp.onNotification(methods.client.session.update, ({ params }) => {
    const update = params.update;
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      reply = (reply + update.content.text).slice(0, 4096);
    }
    if (update.sessionUpdate === 'tool_call') toolEvents++;
  });
  connection = acp.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const requestOptions = { cancellationSignal: controller.signal, stopWaitingOnCancel: true };
  phase = 'initialize';
  const initialized = await connection.agent.request(methods.agent.initialize,
    { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { auth: { _meta: { gateway: true } } },
      clientInfo: { name: 'CrewOS bounded broker preflight', version: '0.2.0' } }, requestOptions);
  assert.equal(initialized.protocolVersion, PROTOCOL_VERSION);
  if (!initialized.authMethods?.some((method) => method.id === 'gateway')) throw new Error('ACP_GATEWAY_AUTH_UNAVAILABLE');
  phase = 'gateway-auth';
  await connection.agent.request(methods.agent.authenticate, { methodId: 'gateway', _meta: { gateway: {
    baseUrl: broker.baseUrl, headers: { authorization: `Bearer ${broker.capability}` }, providerName: 'CrewOS bounded broker',
  } } }, requestOptions);
  phase = 'session';
  const session = await connection.agent.request(methods.agent.session.new,
    { cwd: stage, mcpServers: [], additionalDirectories: [] }, requestOptions);
  phase = 'prompt';
  const result = await connection.agent.request(methods.agent.session.prompt,
    { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Synthetic test: answer exactly ACP_OK and do not call tools.' }] }, requestOptions);
  assert.equal(result.stopReason, 'end_turn');
  if (!broker.snapshot().completed || broker.snapshot().unknown) throw new Error('ACP_BROKER_RECEIPT_MISSING');
  if (reply.trim() !== 'ACP_OK' || toolEvents || permissionRequests) throw new Error('ACP_SYNTHETIC_REPLY_INVALID');
  console.log(JSON.stringify({ outcome: 'pass', agent: 'pinned-codex-acp', upstream: live ? 'opencode-go-responses' : 'protocol-fixture',
    sandbox: 'macos-exact-loopback-port', authInChild: 'local-capability-only',
    otherPortsAndHostProbes: 'denied', echoVerified: true, toolEvents, permissionRequests, modelRequests: live ? broker.snapshot().attempted : 0, ...broker.snapshot() }));
} catch (error) {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'ACP_BROKER_PREFLIGHT_FAILED';
  console.error(JSON.stringify({ outcome: 'fail', code, phase,
    upstream: live ? 'opencode-go-responses' : 'protocol-fixture', ...broker?.snapshot(),
    diagnostics: { permissionDenied: /Operation not permitted|Permission denied/.test(stderrSample) } }));
  process.exitCode = 1;
} finally {
  clearTimeout(deadline); controller.abort(); connection?.close();
  if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
  await broker?.close();
  if (ownsStage) await rm(stage, { recursive: true, force: true });
}
