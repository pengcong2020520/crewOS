import type { GatewayRpc } from './openclaw-gateway-transport.js';
import { openCodeGoPricingMetadata, priceOpenCodeGoUsage } from './model-pricing.js';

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
  configHash: string, signal: AbortSignal): Promise<GatewayPricingPolicy> {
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
  // Do not attribute an arbitrary proxy or model alias to Go by its display name.
  if (slash < 1 || model !== 'gpt-6-luna' || !metadata || models?.mode !== 'replace'
    || !declared || declared.id !== model || declared.api !== undefined || declared.baseUrl !== undefined
    || declared.headers !== undefined || provider?.api !== 'openai-responses'
    || route.protocol !== 'https:' || route.hostname !== 'opencode.ai' || route.port
    || route.username || route.password || route.search || route.hash
    || route.pathname.replace(/\/$/, '') !== '/inference/go/openai/v1') throw new Error('GATEWAY_PRICING_UNVERIFIED');
  return { ...metadata, providerId, model, route: 'https://opencode.ai/inference/go/openai/v1' };
}

export function sameGatewayPricing(a: GatewayPricingPolicy, b: GatewayPricingPolicy): boolean {
  return ['version', 'source', 'rateHash', 'providerId', 'model', 'route']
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
