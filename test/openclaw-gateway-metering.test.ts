import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openCodeGoPricingMetadata } from '../apps/server/src/agents/openclaw-gateway-metering.js';
import { estimateGatewayDelta, readGatewayPricingPolicy, restoreGatewaySnapshot,
  type GatewayMeasuredUsage, type GatewayPricingPolicy } from '../apps/server/src/agents/openclaw-gateway-metering.js';
import type { GatewayRpc } from '../apps/server/src/agents/openclaw-gateway-transport.js';

const policy: GatewayPricingPolicy = { ...openCodeGoPricingMetadata('gpt-6-luna')!,
  providerId: 'go', model: 'gpt-6-luna', route: 'https://opencode.ai/inference/go/openai/v1' };
const zero: GatewayMeasuredUsage = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

test('Gateway real receipt numbers yield a versioned conservative budget, without claiming or double-counting real cost', () => {
  const measured = { costUsd: .00123905, inputTokens: 3, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 4939 };
  const estimated = estimateGatewayDelta(policy, zero, measured);
  assert.equal(estimated.costUsd, .00123905);
  assert.ok(estimated.costUsd > .00062167, 'independently verified provider list cost is below the budget bound');
  assert.equal(estimated.inputTokens + estimated.cacheReadTokens + estimated.cacheWriteTokens, 4942);
  assert.equal(estimated.usageSource, 'gateway_estimate');
  assert.equal(estimated.actualCostVerified, false);
  assert.match(estimated.pricing.rateHash, /^[a-f0-9]{64}$/);
  assert.equal(estimateGatewayDelta(policy, zero, { ...measured, costUsd: 0 }).costUsd, estimated.costUsd,
    'raw Gateway catalog cost is audit data, not the budget source');
});

test('Gateway only accepts a loopback model route with its exact trusted broker binding and fixed real pricing origin', async () => {
  const baseUrl = 'http://127.0.0.1:23456/v1';
  const gateway = { request: async () => ({ valid: true, appliedConfigHash: 'applied', configRevisionHash: 'applied', runtimeConfig: {
    agents: { defaults: { model: { primary: 'go/gpt-6-luna' } }, entries: { main: {} } },
    models: { mode: 'replace', providers: { go: { baseUrl, api: 'openai-responses', models: [{ id: 'gpt-6-luna' }] } } },
  } }) } as unknown as GatewayRpc;
  const signal = new AbortController().signal;
  await assert.rejects(readGatewayPricingPolicy(gateway, 'main', 'applied', signal), /GATEWAY_PRICING_UNVERIFIED/);
  const binding = { expectedLocalBaseUrl: baseUrl, pricingOrigin: 'https://opencode.ai/inference/go/openai/v1' as const };
  const trusted = await readGatewayPricingPolicy(gateway, 'main', 'applied', signal, binding);
  assert.equal(trusted.route, binding.pricingOrigin);
  assert.equal(trusted.brokerRoute, baseUrl);
  for (const url of ['http://127.0.0.1:23457/v1', 'http://localhost:23456/v1', 'http://u@127.0.0.1:23456/v1',
    'http://127.0.0.1:23456/v1/', 'http://127.0.0.1:23456/%76%31', 'http://[::1]:23456/v1']) {
    await assert.rejects(readGatewayPricingPolicy(gateway, 'main', 'applied', signal,
      { ...binding, expectedLocalBaseUrl: url }), /GATEWAY_BROKER_BINDING_INVALID/);
  }
});

test('Gateway aggregate delta crosses the long-context tier conservatively and includes cache writes', () => {
  const estimated = estimateGatewayDelta(policy, zero,
    { ...zero, inputTokens: 272000, outputTokens: 10, cacheWriteTokens: 1 });
  assert.equal(estimated.costUsd, (272000 * .2 + 10 * .75 + .5) / 1_000_000);
  assert.throws(() => estimateGatewayDelta(policy, { ...zero, cacheWriteTokens: 2 }, { ...zero, cacheWriteTokens: 1 }), /GATEWAY_COST_ROLLBACK/);
});

test('Gateway accepts only the exact inherited Responses API in the fixed core normalized model declaration', async () => {
  for (const baseUrl of ['https://opencode.ai/inference/go/openai/v1', 'http://127.0.0.1:23456/v1']) {
    const gateway = { request: async () => ({ valid: true, appliedConfigHash: 'applied', configRevisionHash: 'applied', runtimeConfig: {
      agents: { defaults: { model: { primary: 'go/gpt-6-luna' } }, entries: { main: {} } },
      models: { mode: 'replace', providers: { go: { baseUrl, api: 'openai-responses', models: [{
        id: 'gpt-6-luna', api: 'openai-responses', agentRuntime: { id: 'openclaw' },
      }] } } },
    } }) } as unknown as GatewayRpc;
    const binding = baseUrl.startsWith('http:') ? { expectedLocalBaseUrl: baseUrl,
      pricingOrigin: 'https://opencode.ai/inference/go/openai/v1' as const } : undefined;
    const result = await readGatewayPricingPolicy(gateway, 'main', 'applied', new AbortController().signal, binding);
    assert.equal(result.model, 'gpt-6-luna');
    assert.equal(result.route, policy.route);
    assert.equal(result.brokerRoute, binding?.expectedLocalBaseUrl);
  }
});

test('Gateway pricing refuses unverified proxies, aliases, fallback routes and unapplied config', async () => {
  for (const scenario of ['proxy', 'alias', 'fallback', 'hash', 'model-api', 'model-url', 'model-headers', 'provider-headers', 'merge']) {
    const gateway = { request: async () => ({ valid: true, appliedConfigHash: scenario === 'hash' ? 'other' : 'applied',
      configRevisionHash: 'applied', runtimeConfig: {
        agents: { defaults: { model: { primary: scenario === 'alias' ? 'go/luna-alias' : 'go/gpt-6-luna',
          ...(scenario === 'fallback' ? { fallbacks: ['other/model'] } : {}) } }, entries: { main: {} } },
        models: { mode: scenario === 'merge' ? 'merge' : 'replace', providers: { go: { models: [{ id: 'gpt-6-luna', ...(scenario === 'model-api' ? {api:'other-api'} : scenario === 'model-url' ? {baseUrl:'https://other.example/v1'} : scenario === 'model-headers' ? {headers:{host:'other.example'}} : {}) }], api: 'openai-responses', ...(scenario === 'provider-headers' ? { headers: { host: 'other.example' } } : {}), baseUrl: scenario === 'proxy'
          ? 'https://proxy.example/inference/go/openai/v1' : 'https://opencode.ai/inference/go/openai/v1' } } },
      } }) } as unknown as GatewayRpc;
    await assert.rejects(readGatewayPricingPolicy(gateway, 'main', 'applied', new AbortController().signal),
      scenario === 'hash' ? /GATEWAY_HOST_POLICY_UNVERIFIED/ : /GATEWAY_PRICING_UNVERIFIED/);
  }
});

test('Gateway durable baseline rejects missing cache writes, changed price policy and wrong request ownership', () => {
  const expected = { roleId: 'coordinator', sessionKey: 'agent:main:crewos:test:coordinator', sessionId: 'physical-1', requestKey: 'request-1' };
  const snapshot = { ...expected, schemaVersion: 1, usageSource: 'gateway_estimate', pricing: policy, usage: zero };
  assert.equal(restoreGatewaySnapshot(snapshot, expected, policy).usage.cacheWriteTokens, 0);
  for (const value of [undefined, { ...snapshot, schemaVersion: 0 },
    { ...snapshot, usage: { ...zero, cacheWriteTokens: undefined } },
    { ...snapshot, pricing: { ...policy, rateHash: 'changed' } }, { ...snapshot, requestKey: 'other-request' }]) {
    assert.throws(() => restoreGatewaySnapshot(value, expected, policy), /GATEWAY_METERING_BASELINE_UNKNOWN/);
  }
});
