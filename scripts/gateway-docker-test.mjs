// CI-only synthetic probe. It uses an isolated Compose project and never reads a repository .env.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildBifrostArtifacts, serializeBifrostArtifacts } from '../dist/packages/protocol/src/model-gateway-config.js';
import { checkLiveGateway } from './gateway-check.mjs';

const project = `crewos-gateway-test-${process.pid}`;
const testSupplierKey = 'synthetic-supplier-key';
const testSetupToken = 'synthetic-setup-token';
const nodeImage = 'node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54';
const dir = await mkdtemp(path.join(os.tmpdir(), 'crewos-gateway-docker-'));
// Bifrost runs as uid 1000 and must traverse the test bind mount.
await chmod(dir, 0o755);
const compose = path.resolve('deploy/model-gateway.compose.yaml');
const override = path.join(dir, 'test.compose.yaml');
const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp',
  ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
  CREWOS_GATEWAY_CONFIG_DIR: dir,
  OPENCODE_GO_API_KEY: testSupplierKey,
  BIFROST_SETUP_TOKEN: testSetupToken,
};
const composeArgs = ['compose', '--env-file', '/dev/null', '-p', project, '-f', compose, '-f', override];
let stage = 'startup';
function sanitize(value) {
  return String(value ?? '').replaceAll(testSupplierKey, '[REDACTED_SUPPLIER_KEY]')
    .replaceAll(testSetupToken, '[REDACTED_SETUP_TOKEN]').slice(-3000);
}
function docker(args) {
  const result = spawnSync('docker', args, { cwd: process.cwd(), env, encoding: 'utf8', maxBuffer: 4_000_000 });
  if (result.error || result.status !== 0) {
    throw new Error(`DOCKER_EXIT_${result.status ?? 'ERROR'} ${sanitize(result.stderr || result.error?.message)}`);
  }
  return result.stdout;
}
let hits = 0;
let lastUpstreamPath = '';
const fake = http.createServer(async (request, response) => {
  lastUpstreamPath = request.url ?? '';
  if (request.url !== '/v1/responses') { response.writeHead(404); response.end(); return; }
  for await (const _chunk of request) { /* Drain request before sending a supplier receipt. */ }
  hits++;
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ id: 'resp_synthetic', object: 'response', status: 'completed', model: 'gpt-6-luna',
    output: [{ type: 'message', id: 'msg_synthetic', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'synthetic-gateway-answer', annotations: [] }] }],
    usage: { input_tokens: 17, output_tokens: 4, total_tokens: 21, opencode: { list_cost: 0.012345 } } }));
});
try {
  await new Promise(resolve => fake.listen(0, '0.0.0.0', resolve));
  const port = fake.address().port;
  const manifest = JSON.parse(await readFile('config/models.json', 'utf8'));
  const pricing = JSON.parse(await readFile('config/bifrost-pricing.json', 'utf8'));
  const artifacts = buildBifrostArtifacts(manifest, pricing);
  // Only this synthetic test points the provider at a local fake upstream.
  artifacts.config.providers['opencode-go'].network_config = {
    base_url: `http://host.docker.internal:${port}/v1`, max_retries: 0, allow_private_network: true,
  };
  const files = serializeBifrostArtifacts(artifacts);
  for (const [name, content] of Object.entries(files)) {
    assert.ok(!content.includes(testSupplierKey) && !content.includes(testSetupToken));
    await writeFile(path.join(dir, name), content, { mode: 0o644 });
  }
  await writeFile(override, 'services:\n  gateway:\n    extra_hosts: ["host.docker.internal:host-gateway"]\n    ports: ["127.0.0.1::8080"]\n');
  stage = 'compose-validate';
  docker([...composeArgs, 'config', '-q']);
  stage = 'compose-start';
  docker([...composeArgs, 'up', '-d', '--wait', '--wait-timeout', '120']);
  stage = 'live-check';
  await checkLiveGateway(files, project, docker);
  const hostPort = Number(docker([...composeArgs, 'port', 'gateway', '8080']).trim().split(':').at(-1));
  assert.ok(Number.isInteger(hostPort) && hostPort > 0);
  const base = `http://127.0.0.1:${hostPort}`;
  stage = 'auth-check';
  const noKey = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'opencode-go/gpt-6-luna', input: 'synthetic request' }) });
  assert.equal(noKey.status, 401); await noKey.body?.cancel();
  const created = await fetch(`${base}/api/governance/virtual-keys`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bifrost-setup-token': testSetupToken },
    body: JSON.stringify({ name: `synthetic-${randomUUID()}`, metadata: { attempt: 'synthetic-attempt' },
      provider_configs: [{ provider: 'opencode-go', allowed_models: ['gpt-6-luna'], key_ids: ['*'] }],
      is_active: true, expires_at: new Date(Date.now() + 60_000).toISOString() }) });
  assert.equal(created.status, 200);
  const keyResponse = await created.json();
  const virtualKey = keyResponse.virtual_key ?? keyResponse.virtualKey ?? keyResponse;
  const key = virtualKey.value ?? virtualKey.key;
  assert.equal(typeof key, 'string');
  stage = 'fake-upstream';
  const modelResponse = await fetch(`${base}/v1/responses`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'opencode-go/gpt-6-luna', input: 'synthetic request' }) });
  if (modelResponse.status !== 200) {
    const failure = await modelResponse.text();
    throw new Error(`MODEL_STATUS_${modelResponse.status} upstream_hits=${hits} upstream_path=${lastUpstreamPath} `
      + `gateway_error=${sanitize(failure)}`);
  }
  const body = await modelResponse.json();
  assert.equal(hits, 1);
  assert.equal(body.extra_fields?.raw_response?.usage?.opencode?.list_cost, 0.012345);
  const containerId = docker(['ps', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=gateway', '--format', '{{.ID}}']).trim();
  const logsResult = spawnSync('docker', ['logs', containerId], { cwd: process.cwd(), env, encoding: 'utf8' });
  assert.equal(logsResult.status, 0);
  const gatewayLogs = `${logsResult.stdout}${logsResult.stderr}`;
  assert.ok(!gatewayLogs.includes(testSupplierKey) && !gatewayLogs.includes(testSetupToken)
    && !gatewayLogs.includes('synthetic-gateway-answer'));
  stage = 'network-isolation';
  const clientProbe = "const h=await fetch('http://gateway:8080/health'); if(!h.ok)process.exit(2); let escaped=false; try{await fetch('http://1.1.1.1/',{signal:AbortSignal.timeout(1500)});escaped=true}catch{} if(escaped)process.exit(3)";
  docker(['run', '--rm', '--network', `${project}_model-internal`, '--entrypoint', 'node', nodeImage, '-e', clientProbe]);
  console.log('GATEWAY_DOCKER_OK health image config auth fake-upstream=1 internal-network');
} catch (error) {
  console.error(`GATEWAY_DOCKER_FAILED ${stage} ${sanitize(error.message)}`);
  if (stage === 'compose-start') {
    const status = spawnSync('docker', [...composeArgs, 'ps', '-a', '--format', 'json'],
      { cwd: process.cwd(), env, encoding: 'utf8' });
    console.error(`GATEWAY_DOCKER_STATUS ${sanitize(status.stdout || status.stderr)}`);
    const containerId = spawnSync('docker', ['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`,
      '--filter', 'label=com.docker.compose.service=gateway', '--format', '{{.ID}}'],
    { cwd: process.cwd(), env, encoding: 'utf8' }).stdout.trim();
    if (containerId) {
      const logs = spawnSync('docker', ['logs', '--tail', '50', containerId],
        { cwd: process.cwd(), env, encoding: 'utf8' });
      console.error(`GATEWAY_DOCKER_LOGS ${sanitize(logs.stdout + logs.stderr)}`);
    }
  }
  process.exitCode = 1;
} finally {
  try { docker([...composeArgs, 'down', '-v', '--remove-orphans']); }
  catch { console.error('GATEWAY_DOCKER_CLEANUP_FAILED'); process.exitCode = 1; }
  await new Promise(resolve => fake.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
