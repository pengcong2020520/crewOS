import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import YAML from 'yaml';
import { BIFROST_IMAGE, buildBifrostArtifacts, MODEL_GATEWAY_RELAY_URL,
  serializeBifrostArtifacts } from '../packages/protocol/src/model-gateway-config.js';

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8')) as unknown;
const manifestPath = path.resolve('config/models.json');
const pricingPath = path.resolve('config/bifrost-pricing.json');

test('Bifrost artifacts are one-provider, one-key, no-fallback and keep actual keys out', async () => {
  const artifacts = buildBifrostArtifacts(await readJson(manifestPath), await readJson(pricingPath));
  const config = artifacts.config as {
    client: Record<string, boolean>;
    config_store: { config: { path: string } };
    logs_store: { config: { path: string } };
    framework: { pricing: { pricing_url: string; model_parameters_url: string } };
    providers: Record<string, { keys: Array<{ value: string; models: string[] }>;
      network_config: { base_url: string; max_retries: number }; send_back_raw_response: boolean }>;
    governance: { virtual_keys: unknown[]; routing_rules: unknown[] };
  };
  assert.deepEqual(Object.keys(config.providers), ['opencode-go']);
  assert.deepEqual(config.providers['opencode-go']?.keys, [
    { name: 'opencode-go', value: 'env.OPENCODE_GO_API_KEY', models: ['gpt-6-luna'], weight: 1 },
  ]);
  assert.equal(config.providers['opencode-go']?.network_config.base_url,
    'https://opencode.ai/inference/go/openai');
  assert.equal(config.providers['opencode-go']?.network_config.max_retries, 0);
  assert.equal(config.providers['opencode-go']?.send_back_raw_response, true);
  assert.deepEqual(config.governance.virtual_keys, []);
  assert.deepEqual(config.governance.routing_rules, []);
  assert.equal(config.client.enforce_auth_on_inference, true);
  assert.equal(config.client.enable_logging, true);
  assert.equal(config.client.disable_content_logging, true);
  assert.equal(config.config_store.config.path, '/app/data/config.db');
  assert.equal(config.logs_store.config.path, '/app/data/logs.db');
  assert.equal(config.framework.pricing.pricing_url, 'file:///app/data/pricing.json');
  assert.equal(config.framework.pricing.model_parameters_url, 'file:///app/data/model-parameters.json');
  assert.deepEqual(Object.keys(artifacts.modelParameters), ['opencode-go/gpt-6-luna']);
  assert.deepEqual(Object.keys(artifacts.pricing), ['opencode-go/gpt-6-luna']);
  assert.equal(JSON.stringify(artifacts).includes('synthetic-secret'), false);
});

test('gateway generation rejects missing receipt, extra model, fallback and incorrect local price', async () => {
  const manifest = await readJson(manifestPath) as Record<string, unknown>;
  const pricing = await readJson(pricingPath) as Record<string, unknown>;
  const copy = <T>(value: T): T => structuredClone(value);
  const noReceipt = copy(manifest);
  delete ((noReceipt.providers as Record<string, Record<string, unknown>>)['opencode-go']!).costReceipt;
  assert.throws(() => buildBifrostArtifacts(noReceipt, pricing), /audited cost receipt/);
  const extraModel = copy(manifest);
  (extraModel.models as Record<string, unknown>)['opencode-go/other'] = {
    purposes: ['chat'], fallbacks: [], verified: '2026-12-05',
  };
  assert.throws(() => buildBifrostArtifacts(extraModel, pricing), /only the reviewed/);
  const fallback = copy(manifest);
  (fallback.models as Record<string, { fallbacks: string[] }>)['opencode-go/gpt-6-luna']!.fallbacks = ['opencode-go/other'];
  assert.throws(() => buildBifrostArtifacts(fallback, pricing), /unknown model|invalid fallback/);
  const noPrice = copy(pricing); delete noPrice['opencode-go/gpt-6-luna'];
  assert.throws(() => buildBifrostArtifacts(manifest, noPrice), /local pricing/);
  const cheap = copy(pricing);
  (cheap['opencode-go/gpt-6-luna'] as Record<string, unknown>).input_cost_per_token = 0;
  assert.throws(() => buildBifrostArtifacts(manifest, cheap), /below the reviewed conservative rate/);
  const wrongUpstreamPath = copy(manifest);
  (wrongUpstreamPath.providers as Record<string, { baseUrl: string }>)['opencode-go']!.baseUrl =
    'https://opencode.ai/inference/go/openai';
  assert.throws(() => buildBifrostArtifacts(wrongUpstreamPath, pricing), /audited endpoint/);
});

test('the reserved ledger egress target changes only the upstream network address', async () => {
  const manifest = await readJson(manifestPath);
  const pricing = await readJson(pricingPath);
  const direct = buildBifrostArtifacts(manifest, pricing);
  const throughLedger = buildBifrostArtifacts(manifest, pricing, { useLedgerEgress: true });
  const upstream = ((throughLedger.config.providers as Record<string, { network_config: Record<string, unknown> }>)
    ['opencode-go']!).network_config;
  assert.deepEqual(upstream, { base_url: MODEL_GATEWAY_RELAY_URL, max_retries: 0, allow_private_network: true });
  const provider = (throughLedger.config.providers as Record<string, { keys: Array<{ value: string }>;
    send_back_raw_response: boolean }>)['opencode-go']!;
  assert.equal(provider.keys[0]?.value, 'env.CREWOS_EGRESS_INTERNAL_TOKEN');
  assert.equal(provider.send_back_raw_response, false);
  assert.deepEqual(throughLedger.modelParameters, direct.modelParameters);
  assert.deepEqual(throughLedger.pricing, direct.pricing);
});

test('Compose keeps Bifrost internal and publishes a credential-free loopback relay', async () => {
  const compose = YAML.parse(await readFile(path.resolve('deploy/model-gateway.compose.yaml'), 'utf8')) as {
    services: Record<string, { image: string; networks: string[]; ports?: string[]; environment: Record<string, string>;
      read_only?: boolean; build?: { context: string; dockerfile: string };
      volumes: Array<{ type: string; target: string; read_only?: boolean }> }>;
    networks: Record<string, { internal?: boolean }>;
  };
  assert.deepEqual(Object.keys(compose.services), ['gateway', 'gateway-loopback', 'model-ledger-egress']);
  assert.equal(compose.services.gateway?.image, BIFROST_IMAGE);
  assert.deepEqual(compose.services.gateway?.networks, ['model-internal']);
  assert.deepEqual(compose.services['gateway-loopback']?.networks, ['model-ingress', 'model-internal']);
  assert.deepEqual(compose.services['model-ledger-egress']?.networks, ['model-internal', 'model-egress']);
  assert.equal(compose.networks['model-internal']?.internal, true);
  assert.equal(compose.networks['model-ingress']?.internal, undefined);
  assert.equal(compose.networks['model-egress']?.internal, undefined);
  assert.equal(compose.services.gateway?.ports, undefined);
  assert.equal(compose.services['gateway-loopback']?.ports?.length, 1);
  assert.match(compose.services['gateway-loopback']!.ports![0]!, /^127\.0\.0\.1:/);
  assert.deepEqual(compose.services['gateway-loopback']?.ports,
    ['127.0.0.1:${CREWOS_GATEWAY_PORT:-18080}:8080']);
  assert.equal(compose.services['model-ledger-egress']?.ports?.length, 1);
  assert.match(compose.services['model-ledger-egress']!.ports![0]!, /^127\.0\.0\.1:/);
  assert.deepEqual(Object.keys(compose.services.gateway!.environment).sort(),
    ['BIFROST_SETUP_TOKEN', 'CREWOS_EGRESS_INTERNAL_TOKEN']);
  assert.equal(compose.services['gateway-loopback']?.environment, undefined);
  assert.equal(compose.services['gateway-loopback']?.read_only, true);
  assert.deepEqual(compose.services['gateway-loopback']?.build,
    { context: '..', dockerfile: 'deploy/gateway-loopback.Dockerfile' });
  assert.deepEqual(Object.keys(compose.services['model-ledger-egress']!.environment).sort(),
    ['CREWOS_EGRESS_ADMIN_TOKEN', 'CREWOS_EGRESS_DB_PATH', 'CREWOS_EGRESS_INTERNAL_TOKEN', 'OPENCODE_GO_API_KEY']);
  assert.ok(compose.services.gateway!.volumes.some(volume => volume.type === 'volume' && volume.target === '/app/data'));
  assert.ok(compose.services.gateway!.volumes.some(volume => volume.type === 'bind'
    && volume.target === '/gateway-config' && volume.read_only === true));
});

test('gateway Compose checker rejects missing or non-loopback host binds', async () => {
  const modulePath = path.resolve('scripts/gateway-check.mjs');
  const { checkGatewayCompose } = await import(modulePath) as { checkGatewayCompose: (file?: string) => Promise<void> };
  const source = await readFile(path.resolve('deploy/model-gateway.compose.yaml'), 'utf8');
  const bind = '    ports:\n      - 127.0.0.1:${CREWOS_GATEWAY_PORT:-18080}:8080\n';
  assert.ok(source.includes(bind));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crewos-gateway-bind-'));
  const file = path.join(dir, 'model-gateway.compose.yaml');
  try {
    await checkGatewayCompose();
    for (const replacement of ['', bind.replace('127.0.0.1', '0.0.0.0'),
      bind.replace('127.0.0.1', '192.168.1.10')]) {
      await writeFile(file, source.replace(bind, replacement));
      await assert.rejects(checkGatewayCompose(file), /GATEWAY_HOST_PORT_DRIFT/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('CLI generation and offline check reject config drift without printing injected secrets', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crewos-gateway-config-'));
  const env = { PATH: process.env.PATH ?? '', OPENCODE_GO_API_KEY: 'synthetic-supplier-secret',
    BIFROST_SETUP_TOKEN: 'synthetic-setup-secret', CREWOS_EGRESS_INTERNAL_TOKEN: 'synthetic-internal-secret',
    CREWOS_EGRESS_ADMIN_TOKEN: 'synthetic-admin-secret' };
  const run = (script: string, extra: string[]) => spawnSync(process.execPath, [script, ...extra], {
    cwd: process.cwd(), env, encoding: 'utf8',
  });
  try {
    const generation = run('scripts/gateway-config.mjs', ['--output-dir', dir]);
    assert.equal(generation.status, 0, generation.stderr);
    assert.deepEqual((await readdir(dir)).sort(), ['config.json', 'model-parameters.json', 'pricing.json']);
    const files = serializeBifrostArtifacts(buildBifrostArtifacts(await readJson(manifestPath),
      await readJson(pricingPath), { useLedgerEgress: true }));
    for (const [name, expected] of Object.entries(files)) {
      const actual = await readFile(path.join(dir, name), 'utf8');
      assert.equal(actual, expected);
      assert.doesNotMatch(actual, /synthetic-(supplier|setup)-secret/);
    }
    assert.doesNotMatch(`${generation.stdout}${generation.stderr}`, /synthetic-(supplier|setup)-secret/);
    const okay = run('scripts/gateway-check.mjs', ['--offline', '--config-dir', dir]);
    assert.equal(okay.status, 0, okay.stderr);
    await writeFile(path.join(dir, 'config.json'), '{}\n');
    const drift = run('scripts/gateway-check.mjs', ['--offline', '--config-dir', dir]);
    assert.equal(drift.status, 1);
    assert.match(drift.stderr, /GATEWAY_CONFIG_STALE_config\.json/);
    assert.doesNotMatch(`${okay.stdout}${okay.stderr}${drift.stdout}${drift.stderr}`, /synthetic-(supplier|setup)-secret/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
