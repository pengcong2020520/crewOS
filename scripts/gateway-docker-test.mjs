// CI-only: pinned Bifrost, real ledger container, synthetic credentials and local fake supplier.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildBifrostArtifacts, serializeBifrostArtifacts } from '../dist/packages/protocol/src/model-gateway-config.js';
import { checkLiveGateway } from './gateway-check.mjs';

const project = `crewos-ledger-ci-${process.pid}`;
const supplierKey = 'synthetic-supplier-key';
const setupToken = 'synthetic-setup-token';
const internalToken = 'synthetic-internal-token-32-bytes';
const adminToken = 'synthetic-admin-token-32-bytes--';
const dir = await mkdtemp(path.join(os.tmpdir(), 'crewos-ledger-ci-'));
await chmod(dir, 0o755); // Bifrost's non-root UID must traverse this synthetic bind mount.
const compose = path.resolve('deploy/model-gateway.compose.yaml');
const override = path.join(dir, 'test.compose.yaml');
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp',
  ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
  CREWOS_GATEWAY_CONFIG_DIR: dir, OPENCODE_GO_API_KEY: supplierKey,
  BIFROST_SETUP_TOKEN: setupToken, CREWOS_EGRESS_INTERNAL_TOKEN: internalToken,
  CREWOS_EGRESS_ADMIN_TOKEN: adminToken };
const composeArgs = ['compose', '--env-file', '/dev/null', '-p', project, '-f', compose, '-f', override];
let stage = 'startup';
function sanitize(value) {
  return String(value ?? '').replaceAll(supplierKey, '[KEY]').replaceAll(setupToken, '[SETUP]')
    .replaceAll(internalToken, '[INTERNAL]').replaceAll(adminToken, '[ADMIN]').slice(-4000);
}
function docker(args) {
  const result = spawnSync('docker', args, { cwd: process.cwd(), env, encoding: 'utf8', maxBuffer: 4_000_000 });
  if (result.error || result.status !== 0) throw new Error(`DOCKER_EXIT_${result.status ?? 'ERROR'} ${sanitize(result.stderr || result.error?.message)}`);
  return result.stdout;
}
function container(service) {
  const id = docker(['ps', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', `label=com.docker.compose.service=${service}`, '--format', '{{.ID}}']).trim();
  assert.match(id, /^[a-f0-9]+$/);
  return id;
}
function inspectLedger(expression) {
  const id = container('model-ledger-egress');
  return JSON.parse(docker(['exec', id, 'node', '--input-type=module', '-e',
    `import { DatabaseSync } from 'node:sqlite'; const db=new DatabaseSync('/home/node/data/ledger.sqlite',{readOnly:true}); console.log(JSON.stringify(${expression})); db.close();`]).trim());
}
function vendorBody(cost) {
  return { id: 'resp_synthetic', object: 'response', status: 'completed', model: 'gpt-6-luna',
    output: [{ type: 'message', id: 'msg_synthetic', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'synthetic-gateway-answer', annotations: [] }] }],
    usage: { input_tokens: 17, output_tokens: 4, total_tokens: 21,
      input_tokens_details: { cached_tokens: 2 }, cost: 0, opencode: { list_cost: cost } } };
}
const hits = { json: 0, stream: 0, eof: 0, missing: 0, unpriced: 0, budget: 0 };
let upstreamFailure;
let ledgerBase = '';
let gatewayBase = '';
const fake = http.createServer(async (request, response) => {
  try {
    assert.equal(request.url, '/v1/responses');
    assert.equal(request.headers.authorization, `Bearer ${supplierKey}`);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(body.max_output_tokens, 1024, 'ledger did not enforce the reserved output cap');
    assert.equal(body.store, false, 'ledger allowed provider-side response storage');
    const mode = Object.keys(hits).find(name => JSON.stringify(body.input).includes(`synthetic-${name}`));
    assert.ok(mode, `unknown fake upstream mode ${JSON.stringify(body.input)}`);
    hits[mode]++;
    // The physical arrival must observe a committed started intent and dispatched CAS.
    const durable = inspectLedger(`({journal:db.prepare('PRAGMA journal_mode').get().journal_mode,
      sync:db.prepare('PRAGMA synchronous').get().synchronous,
      row:db.prepare("SELECT status,dispatched FROM egress_receipts WHERE status='started' ORDER BY rowid DESC LIMIT 1").get()})`);
    assert.equal(durable.journal, 'wal');
    assert.equal(durable.sync, 2);
    assert.deepEqual(durable.row, { status: 'started', dispatched: 1 });
    const durabilityResponse = await fetch(`${ledgerBase}/admin/durability`,
      { headers: { 'x-crewos-admin-token': adminToken } });
    assert.equal(durabilityResponse.status, 200);
    assert.deepEqual(await durabilityResponse.json(), { journalMode: 'wal', synchronous: 2 });
    if (mode === 'eof') { request.socket.destroy(); return; }
    if (mode === 'stream') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_synthetic' } })}\n\n`);
      response.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: vendorBody(.023456) })}\n\ndata: [DONE]\n\n`);
      return;
    }
    const result = vendorBody(.012345);
    if (mode === 'missing') result.usage.opencode = {};
    if (mode === 'unpriced') { delete result.usage.opencode; delete result.usage.cost; }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(result));
  } catch (error) {
    upstreamFailure = error;
    if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
    response.end('{}');
  }
});

async function jsonFetch(url, body, headers = {}) {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body) });
  return { status: response.status, body: await response.text() };
}
async function gatewayFetch(route, body, headers = {}) {
  const response = await fetch(`${gatewayBase}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.text() };
}

try {
  await new Promise(resolve => fake.listen(0, '0.0.0.0', resolve));
  const fakePort = fake.address().port;
  const manifest = JSON.parse(await readFile('config/models.json', 'utf8'));
  const pricing = JSON.parse(await readFile('config/bifrost-pricing.json', 'utf8'));
  const files = serializeBifrostArtifacts(buildBifrostArtifacts(manifest, pricing, { useLedgerEgress: true }));
  for (const [name, content] of Object.entries(files)) {
    assert.ok(!content.includes(supplierKey) && !content.includes(internalToken));
    await writeFile(path.join(dir, name), content, { mode: 0o644 });
  }
  await writeFile(override, `services:\n  model-ledger-egress:\n    extra_hosts: ["host.docker.internal:host-gateway"]\n    environment:\n      NODE_ENV: test\n      CREWOS_EGRESS_TEST_UPSTREAM_URL: http://host.docker.internal:${fakePort}\n`);
  stage = 'compose-validate';
  docker([...composeArgs, 'config', '-q']);
  stage = 'compose-start';
  docker([...composeArgs, 'up', '-d', '--build', '--wait', '--wait-timeout', '150']);
  stage = 'live-check';
  await checkLiveGateway(files, project, docker);
  const gatewayId = container('gateway');
  const gatewayEnv = JSON.parse(docker(['inspect', '--format', '{{json .Config.Env}}', gatewayId]));
  assert.ok(!gatewayEnv.some(value => value.startsWith('OPENCODE_GO_API_KEY=')));
  assert.ok(!docker(['exec', gatewayId, 'sh', '-c', 'env']).includes(supplierKey));
  docker(['exec', gatewayId, 'wget', '-T', '2', '-q', '-O', '/dev/null', 'http://model-ledger-egress:8081/health']);
  const publicProbe = spawnSync('docker', ['exec', gatewayId, 'wget', '-T', '2', '-q', '-O', '/dev/null', 'http://1.1.1.1/'],
    { env, encoding: 'utf8', timeout: 5000 });
  assert.notEqual(publicProbe.status, 0, 'Bifrost container reached public IP');
  const gatewayAddress = docker([...composeArgs, 'port', 'gateway-loopback', '8080']).trim();
  assert.match(gatewayAddress, /^127\.0\.0\.1:[0-9]+$/, 'Bifrost must publish only on host loopback');
  gatewayBase = `http://${gatewayAddress}`;
  assert.equal((await fetch(`${gatewayBase}/health`)).status, 200, 'host cannot reach Bifrost health');
  const ledgerPort = Number(docker([...composeArgs, 'port', 'model-ledger-egress', '8081']).trim().split(':').at(-1));
  assert.ok(Number.isInteger(ledgerPort) && ledgerPort > 0);
  ledgerBase = `http://127.0.0.1:${ledgerPort}`;
  stage = 'internal-auth-check';
  assert.equal((await gatewayFetch('/v1/responses', { model: 'opencode-go/gpt-6-luna', input: 'unauthorized' })).status, 401);

  async function virtualKey() {
    const result = await gatewayFetch('/api/governance/virtual-keys', {
      name: `synthetic-${randomUUID()}`,
      provider_configs: [{ provider: 'opencode-go', allowed_models: ['gpt-6-luna'], key_ids: ['*'] }],
      is_active: true, expires_at: new Date(Date.now() + 120_000).toISOString(),
    }, { 'x-bifrost-setup-token': setupToken });
    assert.equal(result.status, 200, sanitize(result.body));
    const parsed = JSON.parse(result.body);
    const key = (parsed.virtual_key ?? parsed.virtualKey ?? parsed).value ?? (parsed.virtual_key ?? parsed.virtualKey ?? parsed).key;
    assert.equal(typeof key, 'string');
    return key;
  }
  async function lease(suffix, overrides = {}) {
    const result = await jsonFetch(`${ledgerBase}/admin/leases`, {
      callerType: 'attempt', projectId: 'P-CI', nodeId: 'build', attemptId: suffix,
      projectRemainingUsd: 1, maxRequests: 3, maxOutputTokens: 1024, maxRequestBytes: 4096,
      allowedModels: ['gpt-6-luna'], ...overrides,
    }, { 'x-crewos-admin-token': adminToken });
    assert.equal(result.status, 201, sanitize(result.body));
    return JSON.parse(result.body);
  }
  async function state(id) {
    const response = await fetch(`${ledgerBase}/admin/leases/${id}`, { headers: { 'x-crewos-admin-token': adminToken } });
    assert.equal(response.status, 200);
    return response.json();
  }
  const key = await virtualKey();
  async function throughBifrost(token, mode, stream = false) {
    return gatewayFetch('/v1/responses', { model: 'opencode-go/gpt-6-luna', input: `synthetic-${mode}`, stream },
      { authorization: `Bearer ${key}`, 'x-bf-eh-x-crewos-lease': token });
  }

  stage = 'responses-json-header';
  const jsonLease = await lease('json');
  const jsonResult = await throughBifrost(jsonLease.token, 'json');
  assert.equal(jsonResult.status, 200, sanitize(jsonResult.body));
  assert.equal(hits.json, 1, 'Responses header was not forwarded to the ledger');
  const jsonState = await state(jsonLease.id);
  assert.equal(jsonState.receipts[0].status, 'completed');
  assert.equal(jsonState.receipts[0].costUsd, .012345);
  assert.equal(jsonState.spentUsd, .012345);

  stage = 'responses-stream-header';
  const streamLease = await lease('stream');
  const streamResult = await throughBifrost(streamLease.token, 'stream', true);
  assert.equal(streamResult.status, 200, sanitize(streamResult.body));
  assert.equal(hits.stream, 1, 'Streaming Responses header was not forwarded to the ledger');
  assert.equal((await state(streamLease.id)).receipts[0].costUsd, .023456);

  stage = 'eof-single-dispatch';
  const eofLease = await lease('eof');
  const eofResult = await throughBifrost(eofLease.token, 'eof');
  assert.notEqual(eofResult.status, 200);
  assert.equal(hits.eof, 1, 'Bifrost repeated the physical supplier request');
  assert.equal((await state(eofLease.id)).receipts[0].status, 'unknown');
  const again = await throughBifrost(eofLease.token, 'eof');
  assert.notEqual(again.status, 200);
  assert.equal(hits.eof, 1, 'unknown lease was re-dispatched');
  const directBlocked = await jsonFetch(`${ledgerBase}/v1/responses`, { model: 'gpt-6-luna', input: 'synthetic-eof' },
    { authorization: `Bearer ${internalToken}`, 'x-crewos-lease': eofLease.token });
  assert.equal(directBlocked.status, 409);

  stage = 'missing-cost';
  const missingLease = await lease('missing');
  const missingResult = await throughBifrost(missingLease.token, 'missing');
  assert.notEqual(missingResult.status, 200);
  assert.equal((await state(missingLease.id)).receipts[0].status, 'unknown');

  stage = 'unpriced-standard-openai';
  const unpricedLease = await lease('unpriced');
  const unpricedResult = await throughBifrost(unpricedLease.token, 'unpriced');
  assert.equal(unpricedResult.status, 200, sanitize(unpricedResult.body));
  const unpricedState = await state(unpricedLease.id);
  assert.equal(unpricedState.receipts[0].status, 'completed');
  assert.equal(unpricedState.receipts[0].costUsd, 0);
  assert.equal(unpricedState.receipts[0].costSource, 'unpriced_tokens');

  stage = 'budget-hard-stop';
  const budgetLease = await lease('budget', { projectRemainingUsd: .001 });
  const budgetResult = await throughBifrost(budgetLease.token, 'budget');
  assert.notEqual(budgetResult.status, 200);
  assert.equal(hits.budget, 0);
  assert.equal((await state(budgetLease.id)).receipts.length, 0);

  stage = 'receipt-idempotency';
  const receipt = jsonState.receipts[0];
  const ledgerId = container('model-ledger-egress');
  const replay = JSON.parse(docker(['exec', ledgerId, 'node', '--input-type=module', '-e',
    `import { EgressLeaseStore } from '/app/gateway/egress-lease-store.js';
     const s=new EgressLeaseStore('/home/node/data/ledger.sqlite');
     const result=s.finalizeReceipt(${JSON.stringify(receipt.requestId)},${JSON.stringify({
       status: receipt.status, costUsd: receipt.costUsd, balanceCostUsd: receipt.balanceCostUsd,
       inputTokens: receipt.inputTokens, outputTokens: receipt.outputTokens,
       cacheReadTokens: receipt.cacheReadTokens, rawSha256: receipt.rawSha256, errorCode: receipt.errorCode,
     })}); console.log(JSON.stringify({delta:result.chargeDeltaUsd,spent:s.getLease(${JSON.stringify(jsonLease.id)}).spentUsd})); s.close();`]).trim());
  assert.deepEqual(replay, { delta: 0, spent: .012345 });
  assert.equal(upstreamFailure, undefined, upstreamFailure?.message);
  for (const service of ['gateway', 'gateway-loopback', 'model-ledger-egress']) {
    const result = spawnSync('docker', ['logs', container(service)], { env, encoding: 'utf8', maxBuffer: 4_000_000 });
    assert.equal(result.status, 0);
    const logs = result.stdout + result.stderr;
    assert.ok(!logs.includes(supplierKey) && !logs.includes('synthetic-gateway-answer'),
      `${service} logged a credential or raw supplier body`);
  }
  console.log('LEDGER_GATE_7_OK intent-before-dispatch full-sync eof-single list-cost-json-sse unknown-lock budget-block receipt-idempotency header-forward host-loopback network-isolation');
} catch (error) {
  console.error(`LEDGER_GATE_FAILED ${stage} ${sanitize(error.stack ?? error.message)} ${sanitize(error.cause?.message)}`);
  if (stage !== 'startup') {
    const status = spawnSync('docker', [...composeArgs, 'ps', '-a'], { env, encoding: 'utf8' });
    console.error(`LEDGER_GATE_STATUS ${sanitize(status.stdout || status.stderr)}`);
    for (const service of ['gateway', 'gateway-loopback', 'model-ledger-egress']) {
      const ids = spawnSync('docker', ['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`,
        '--filter', `label=com.docker.compose.service=${service}`, '--format', '{{.ID}}'], { env, encoding: 'utf8' });
      if (ids.stdout.trim()) {
        const logs = spawnSync('docker', ['logs', '--tail', '40', ids.stdout.trim()], { env, encoding: 'utf8' });
        console.error(`LEDGER_GATE_LOGS_${service} ${sanitize(logs.stdout + logs.stderr)}`);
      }
    }
  }
  process.exitCode = 1;
} finally {
  try { docker([...composeArgs, 'down', '-v', '--remove-orphans']); }
  catch { console.error('LEDGER_GATE_CLEANUP_FAILED'); process.exitCode = 1; }
  fake.closeAllConnections();
  await new Promise(resolve => fake.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
