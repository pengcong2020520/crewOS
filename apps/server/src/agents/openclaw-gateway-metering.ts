import type { GatewayRpc } from './openclaw-gateway-transport.js';
import { createHash } from 'node:crypto';
import { priceOpenCodeGoUsage } from './model-pricing.js';

/** Stable JSON form of persisted receipt data; object key order is immaterial. */
export function gatewayReceiptSha256(value: unknown): string {
  const canonical = (item: unknown): unknown => Array.isArray(item) ? item.map(canonical)
    : item !== null && typeof item === 'object'
      ? Object.fromEntries(Object.entries(item).filter(([, child]) => child !== undefined)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, canonical(child)]))
      : item;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

/** Snapshot the existing price function, including its cache-write and long-context policy. */
export function openCodeGoPricingMetadata(model: string): {
  version: string; source: string; rateHash: string;
} | undefined {
  if (model !== 'gpt-6-luna') return undefined;
  const route = 'https://opencode.ai/inference/go/openai/v1';
  const units = [1, 300_000].map(tokens => ['input_tokens', 'output_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens'].map(field => {
    // A long input anchors the extended tier even when probing output/cache unit prices.
    const base = tokens === 1 ? 0 : 300_000;
    const initial = priceOpenCodeGoUsage(route, model, { input_tokens: base, output_tokens: 0 });
    const usage = { input_tokens: base, output_tokens: 0, [field]: field === 'input_tokens' ? base + 1 : 1 };
    const sample = priceOpenCodeGoUsage(route, model, usage);
    if (!initial || !sample) throw new Error('GATEWAY_PRICING_UNVERIFIED');
    return [field, Number(((sample.costUsd - initial.costUsd) * 1_000_000).toPrecision(10))];
  }));
  const normalized = { model, currency: 'USD', perTokens: 1_000_000, threshold: 272_000,
    cacheWritePolicy: '12h-upper-bound', units };
  return { version: 'opencode-go-2026-11-29-v1', source: 'https://opencode.ai/inference/go/v1/models',
    rateHash: createHash('sha256').update(JSON.stringify(normalized)).digest('hex') };
}

export interface GatewayMeasuredUsage {
  /** Gateway's catalog estimate, retained for audit, never treated as vendor-reported cost. */
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  model?: string;
}
export interface GatewayPricingPolicy {
  version: string; source: string; rateHash: string;
  providerId: string; model: string; route: string;
  brokerRoute?: string;
}
export interface TrustedGatewayBrokerBinding {
  expectedLocalBaseUrl: string;
  pricingOrigin: 'https://opencode.ai/inference/go/openai/v1';
}
export interface GatewayMeteringSnapshot {
  schemaVersion: 1;
  usageSource: 'gateway_estimate';
  roleId: string; sessionKey: string; sessionId: string; requestKey: string; runId?: string;
  pricing: GatewayPricingPolicy;
  usage: GatewayMeasuredUsage;
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
export const gatewayCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
export const gatewayTokenKeys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;

/** First metering contract: one explicit Go Responses route/model, with no configured fallback. */
export async function readGatewayPricingPolicy(gateway: GatewayRpc, agentId: string,
  configHash: string, signal: AbortSignal, binding?: TrustedGatewayBrokerBinding): Promise<GatewayPricingPolicy> {
  const result = object(await gateway.request('config.get', {}, { signal, timeoutMs: 5_000 }));
  const config = object(result?.runtimeConfig);
  const agents = object(config?.agents);
  const defaults = object(agents?.defaults);
  const agent = object(object(agents?.entries)?.[agentId]);
  const selection = agent?.model ?? defaults?.model;
  const primary = typeof selection === 'string' ? selection : object(selection)?.primary;
  const fallbacks = object(selection)?.fallbacks;
  if (result?.valid !== true || result.appliedConfigHash !== configHash || result.configRevisionHash !== configHash)
    throw new Error('GATEWAY_HOST_POLICY_UNVERIFIED');
  const defaultFallbacks = object(defaults?.model)?.fallbacks;
  if (typeof primary !== 'string' || (fallbacks !== undefined && (!Array.isArray(fallbacks) || fallbacks.length))
    || (defaultFallbacks !== undefined && (!Array.isArray(defaultFallbacks) || defaultFallbacks.length)))
    throw new Error('GATEWAY_PRICING_UNVERIFIED');
  const slash = primary.indexOf('/');
  const providerId = primary.slice(0, slash);
  const model = primary.slice(slash + 1);
  const models = object(config?.models);
  const provider = object(object(models?.providers)?.[providerId]);
  const declarations = provider?.models;
  const declared = Array.isArray(declarations) && declarations.length === 1 ? object(declarations[0]) : undefined;
  const metadata = openCodeGoPricingMetadata(model);
  let route: URL;
  try { route = new URL(String(provider?.baseUrl)); } catch { throw new Error('GATEWAY_PRICING_UNVERIFIED'); }
  if (binding && (binding.pricingOrigin !== 'https://opencode.ai/inference/go/openai/v1'
    || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1$/.test(binding.expectedLocalBaseUrl)
    || new URL(binding.expectedLocalBaseUrl).port === ''
    || String(provider?.baseUrl) !== binding.expectedLocalBaseUrl)) throw new Error('GATEWAY_BROKER_BINDING_INVALID');
  // Do not attribute an arbitrary proxy or model alias to Go by its display name.
  if (slash < 1 || model !== 'gpt-6-luna' || !metadata || models?.mode !== 'replace'
    || !declared || declared.id !== model
    // Fixed core config.get inherits the provider API onto each normalized model.
    || (declared.api !== undefined && declared.api !== provider?.api) || declared.baseUrl !== undefined
    || declared.headers !== undefined || provider?.headers !== undefined || provider?.api !== 'openai-responses'
    || (!binding && (route.protocol !== 'https:' || route.hostname !== 'opencode.ai' || route.port
      || route.username || route.password || route.search || route.hash
      || route.pathname.replace(/\/$/, '') !== '/inference/go/openai/v1'))) throw new Error('GATEWAY_PRICING_UNVERIFIED');
  return { ...metadata, providerId, model, route: 'https://opencode.ai/inference/go/openai/v1',
    ...(binding ? { brokerRoute: binding.expectedLocalBaseUrl } : {}) };
}

export function sameGatewayPricing(a: GatewayPricingPolicy, b: GatewayPricingPolicy): boolean {
  return ['version', 'source', 'rateHash', 'providerId', 'model', 'route', 'brokerRoute']
    .every((key) => a[key as keyof GatewayPricingPolicy] === b[key as keyof GatewayPricingPolicy]);
}
export function validGatewayUsage(value: unknown): value is GatewayMeasuredUsage {
  const usage = object(value);
  return Boolean(usage && gatewayTokenKeys.every((key) => gatewayCount(usage[key]))
    && Number.isSafeInteger(gatewayTokenKeys.reduce((total, key) => total + Number(usage[key]), 0))
    && typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0);
}
export function restoreGatewaySnapshot(value: unknown, expected: {
  roleId: string; sessionKey: string; sessionId: string; requestKey?: string;
}, pricing: GatewayPricingPolicy): GatewayMeteringSnapshot {
  const snapshot = object(value);
  if (snapshot?.schemaVersion !== 1 || snapshot.usageSource !== 'gateway_estimate'
    || snapshot.roleId !== expected.roleId || snapshot.sessionKey !== expected.sessionKey
    || snapshot.sessionId !== expected.sessionId || typeof snapshot.requestKey !== 'string'
    || (expected.requestKey !== undefined && snapshot.requestKey !== expected.requestKey)
    || !validGatewayUsage(snapshot.usage) || (snapshot.usage.model !== undefined && snapshot.usage.model !== pricing.model)
    || !object(snapshot.pricing)
    || !sameGatewayPricing(snapshot.pricing as unknown as GatewayPricingPolicy, pricing))
    throw new Error('GATEWAY_METERING_BASELINE_UNKNOWN');
  return snapshot as unknown as GatewayMeteringSnapshot;
}

export function estimateGatewayDelta(pricing: GatewayPricingPolicy, baseline: GatewayMeasuredUsage,
  final: GatewayMeasuredUsage): {
  costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
  usageSource: 'gateway_estimate'; actualCostVerified: false; pricing: GatewayPricingPolicy;
  gatewayReportedDeltaUsd: number;
} {
  if (!validGatewayUsage(baseline) || !validGatewayUsage(final)
    || gatewayTokenKeys.some((key) => final[key] < baseline[key])) throw new Error('GATEWAY_COST_ROLLBACK');
  const delta = Object.fromEntries(gatewayTokenKeys.map((key) => [key, final[key] - baseline[key]])) as
    Pick<GatewayMeasuredUsage, typeof gatewayTokenKeys[number]>;
  const price = priceOpenCodeGoUsage(pricing.route, pricing.model, {
    input_tokens: delta.inputTokens, output_tokens: delta.outputTokens,
    cache_read_input_tokens: delta.cacheReadTokens, cache_creation_input_tokens: delta.cacheWriteTokens,
  });
  const current = openCodeGoPricingMetadata(pricing.model);
  if (!price || !current || current.rateHash !== pricing.rateHash || current.version !== pricing.version)
    throw new Error('GATEWAY_PRICING_UNVERIFIED');
  return { ...delta, costUsd: price.costUsd, usageSource: 'gateway_estimate', actualCostVerified: false,
    pricing, gatewayReportedDeltaUsd: final.costUsd - baseline.costUsd };
}
