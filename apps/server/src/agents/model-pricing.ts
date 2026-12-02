// OpenCode Go prices in USD per 1M tokens, checked 2026-11-29.
// https://opencode.ai/inference/go/v1/models
// Luna cache-write duration is absent from the Messages usage response; use the higher 12h rate.
import { createHash } from 'node:crypto';

interface Rate { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}
export interface PricedUsage { costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }

const rates = new Map<string, Rate>([
  ['kimi-k3.1-pro', { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 }],
]);
const lunaRates = {
  threshold: 272_000,
  standard: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.25 },
  extended: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.5 },
};
export const OPEN_CODE_GO_PRICING_VERSION = 'opencode-go-2026-11-29-v1';
export const OPEN_CODE_GO_PRICING_SOURCE = 'https://opencode.ai/inference/go/v1/models';

/** Public tariff evidence only. No endpoint credentials or mutable rate references escape. */
export function openCodeGoPricingMetadata(model: string): {
  version: string; source: string; rateHash: string;
} | undefined {
  const rate = rates.get(model);
  if (model !== 'gpt-6-luna' && !rate) return undefined;
  const normalized = { model, currency: 'USD', perTokens: 1_000_000,
    cacheWritePolicy: '12h-upper-bound',
    tiers: model === 'gpt-6-luna'
      ? [{ maxContextTokens: lunaRates.threshold, ...lunaRates.standard }, { ...lunaRates.extended }]
      : [{ ...rate }] };
  return { version: OPEN_CODE_GO_PRICING_VERSION, source: OPEN_CODE_GO_PRICING_SOURCE,
    rateHash: createHash('sha256').update(JSON.stringify(normalized)).digest('hex') };
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function priceOpenCodeGoUsage(baseUrl: string, model: string, usage: TokenUsage | undefined): PricedUsage | undefined {
  let url: URL;
  try { url = new URL(baseUrl); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.hostname !== 'opencode.ai' || !url.pathname.startsWith('/inference/go/')) return undefined;
  if (!usage || !nonnegativeInteger(usage.input_tokens) || !nonnegativeInteger(usage.output_tokens)
    || (usage.cache_read_input_tokens !== undefined && !nonnegativeInteger(usage.cache_read_input_tokens))
    || (usage.cache_creation_input_tokens !== undefined && !nonnegativeInteger(usage.cache_creation_input_tokens))) return undefined;
  const inputTokens = usage.input_tokens;
  const outputTokens = usage.output_tokens;
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
  const contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  const rate = model === 'gpt-6-luna'
    ? contextTokens > lunaRates.threshold ? lunaRates.extended : lunaRates.standard
    : rates.get(model);
  if (!rate) return undefined;
  return { costUsd: (inputTokens * rate.input + outputTokens * rate.output
      + cacheReadTokens * rate.cacheRead + cacheWriteTokens * rate.cacheWrite) / 1_000_000,
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}
