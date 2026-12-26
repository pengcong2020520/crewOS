import { isOpenCodeGoEndpoint } from '../gateway/opencode-session.js';
import { randomUUID } from 'node:crypto';
import { isLocalLoopbackOrHostUrl, resolveOpenAiEndpoint, type ConfiguredModelRates,
  type ModelWireApi } from '../../../../packages/protocol/src/model-manifest.js';
import type { RoleProfile } from './role-profile.js';
import { roleSystemPrompt } from './role-profile.js';
import { priceOpenCodeGoUsage, type TokenUsage } from './model-pricing.js';
import { GatewayTextError, sendGatewayText } from './scoped-model-gateway.js';
import type { PiGatewayClient } from './pi-gateway-client.js';
import type { LeaseApplication, EgressCostSource, EgressReceipt } from '../gateway/egress-lease-store.js';

export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export interface ChatResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  usageKnown?: boolean;
  costSource?: EgressCostSource;
  model: string;
  estimatedCostUsd?: number;
}
export class RoleChatResponseError extends Error {
  constructor(message: string, readonly usage: Omit<ChatResult, 'text'>) { super(message); }
}

function receiptUsage(receipt: EgressReceipt | undefined, model: string): Omit<ChatResult, 'text'> {
  return {
    model,
    inputTokens: receipt?.inputTokens ?? 0,
    outputTokens: receipt?.outputTokens ?? 0,
    cacheReadTokens: receipt?.cacheReadTokens ?? 0,
    cacheWriteTokens: 0,
    usageKnown: receipt?.status === 'completed',
    ...(receipt?.costSource ? { costSource: receipt.costSource } : {}),
    ...(receipt?.status === 'completed' && receipt.costUsd !== null ? { estimatedCostUsd: receipt.costUsd } : {}),
  };
}

function resolveDirectCost(
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; listCost?: number; directCost?: number },
  rates?: ConfiguredModelRates,
): { costUsd: number; costSource: EgressCostSource } {
  if (typeof usage.listCost === 'number' && Number.isFinite(usage.listCost) && usage.listCost >= 0) {
    return { costUsd: usage.listCost, costSource: 'vendor_receipt' };
  }
  if (typeof usage.directCost === 'number' && Number.isFinite(usage.directCost) && usage.directCost >= 0) {
    return { costUsd: usage.directCost, costSource: 'vendor_receipt' };
  }
  if (rates) {
    const uncached = Math.max(0, usage.inputTokens - usage.cacheReadTokens);
    const cacheRate = rates.cacheReadCostPerMillion ?? rates.inputCostPerMillion;
    const raw = (uncached * rates.inputCostPerMillion + usage.cacheReadTokens * cacheRate + usage.outputTokens * rates.outputCostPerMillion) / 1_000_000;
    return { costUsd: Math.round(raw * 1e12) / 1e12, costSource: 'configured_rate' };
  }
  return { costUsd: 0, costSource: 'unpriced_tokens' };
}

export async function runRoleChat(profile: RoleProfile, turns: ChatTurn[], options: {
  baseUrl?: string; apiKey?: string; model: string; fetchImpl?: typeof fetch; signal?: AbortSignal;
  systemPrompt?: string; maxOutputTokens?: number; timeoutMs?: number;
  wireApi?: ModelWireApi | 'anthropic_messages';
  configuredRates?: ConfiguredModelRates;
  gateway?: { client: PiGatewayClient; application: LeaseApplication };
}): Promise<ChatResult> {
  const effectiveApiKey = options.apiKey?.trim()
    || (options.baseUrl && isLocalLoopbackOrHostUrl(options.baseUrl) ? 'local' : '');
  if (!options.model || !options.gateway && (!options.baseUrl || !effectiveApiKey)) throw new Error('MODEL_CONFIG_MISSING');
  if (turns.length === 0 || turns.at(-1)?.role !== 'user') throw new Error('CHAT_USER_TURN_REQUIRED');
  const maxTokens = options.maxOutputTokens ?? 1200;
  const timeout = options.timeoutMs ?? 90000;
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || !Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error('CHAT_LIMIT_INVALID');
  }
  if (options.gateway) {
    const { client, application } = options.gateway;
    if (options.apiKey || options.baseUrl || options.fetchImpl
      || !application.allowedModels.includes(options.model)
      || application.callerType !== 'chat' || application.maxRequests !== 1
      || application.maxOutputTokens < maxTokens) throw new Error('MODEL_GATEWAY_CONFIG_INVALID');
    const lease = await client.createLease(application);
    if (lease.budgetUsd + 1e-12 < lease.requestReserveUsd) throw new Error('MODEL_GATEWAY_BUDGET_BLOCKED');
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
      : AbortSignal.timeout(timeout);
    const gatewayWireApi: ModelWireApi | undefined = options.wireApi === 'chat_completions' || options.wireApi === 'responses'
      ? options.wireApi : client.config.wireApi;
    try {
      const result = await sendGatewayText(client, lease, application, 1,
        options.systemPrompt ?? roleSystemPrompt(profile), turns.slice(-8), maxTokens, signal, gatewayWireApi);
      const usage = receiptUsage(result.receipt, result.model);
      if (!result.text) throw new RoleChatResponseError('MODEL_EMPTY_RESPONSE', usage);
      return { text: result.text, ...usage };
    } catch (error) {
      if (error instanceof GatewayTextError) throw new RoleChatResponseError(error.message,
        receiptUsage(error.receipt, options.model));
      throw error;
    }
  }

  const baseUrl = options.baseUrl!;
  const apiKey = effectiveApiKey;
  if (options.wireApi === 'chat_completions') {
    const endpoint = resolveOpenAiEndpoint(baseUrl, '/v1/chat/completions');
    const go = isOpenCodeGoEndpoint(endpoint);
    const response = await (options.fetchImpl ?? fetch)(endpoint, {
      method: 'POST', redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(go ? { 'user-agent': 'crewos/0.1', 'x-opencode-session': `crewos-${randomUUID()}` } : {}),
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: maxTokens,
        stream: false,
        messages: [
          { role: 'system', content: options.systemPrompt ?? roleSystemPrompt(profile) },
          ...turns.slice(-8),
        ],
      }),
    });
    if (!response.ok) throw new Error(`MODEL_HTTP_${response.status}`);
    const body = await response.json() as {
      model?: string;
      choices?: Array<{ finish_reason?: string; message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
      usage?: {
        prompt_tokens?: number; completion_tokens?: number;
        input_tokens?: number; output_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        input_tokens_details?: { cached_tokens?: number };
        cost?: number; opencode?: { list_cost?: number };
      };
    };
    const choice = body.choices?.[0];
    const rawContent = choice?.message?.content;
    const text = typeof rawContent === 'string'
      ? rawContent.trim()
      : Array.isArray(rawContent)
        ? rawContent.filter((item) => item?.type === 'text' && typeof item.text === 'string').map((item) => item.text!).join('\n').trim()
        : '';
    const token = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    const rawIn = body.usage?.prompt_tokens ?? body.usage?.input_tokens;
    const rawOut = body.usage?.completion_tokens ?? body.usage?.output_tokens;
    const rawCached = body.usage?.prompt_tokens_details?.cached_tokens ?? body.usage?.input_tokens_details?.cached_tokens ?? 0;
    const inputTokens = token(rawIn) ? rawIn : 0;
    const outputTokens = token(rawOut) ? rawOut : 0;
    const cacheReadTokens = token(rawCached) && rawCached <= inputTokens ? rawCached : 0;
    const settled = resolveDirectCost({
      inputTokens, outputTokens, cacheReadTokens,
      listCost: body.usage?.opencode?.list_cost,
      directCost: body.usage?.cost,
    }, options.configuredRates);
    const usage: Omit<ChatResult, 'text'> = {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      usageKnown: Boolean(choice?.finish_reason),
      costSource: settled.costSource,
      model: body.model ?? options.model,
      estimatedCostUsd: settled.costUsd,
    };
    if (!text) throw new RoleChatResponseError(`MODEL_EMPTY_RESPONSE:${choice?.finish_reason ?? 'unknown'}`, usage);
    return { text, ...usage };
  }

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/v1/messages`;
  const go = isOpenCodeGoEndpoint(endpoint);
  const response = await (options.fetchImpl ?? fetch)(endpoint, {
    method: 'POST', redirect: 'error',
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    headers: {
      'content-type': 'application/json', 'anthropic-version': '2023-06-01',
      authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey,
      ...(go ? { 'user-agent': 'crewos/0.1', 'x-opencode-session': `crewos-${randomUUID()}` } : {}),
    },
    body: JSON.stringify({ model: options.model, max_tokens: maxTokens, system: options.systemPrompt ?? roleSystemPrompt(profile), messages: turns.slice(-8) }),
  });
  if (!response.ok) throw new Error(`MODEL_HTTP_${response.status}`);
  const body = await response.json() as { content?: Array<{ type: string; text?: string }>; usage?: TokenUsage & {
    cost?: number; opencode?: { list_cost?: number };
  }; model?: string; stop_reason?: string };
  const text = (body.content ?? []).filter((item) => item.type === 'text').map((item) => item.text ?? '').join('\n').trim();
  const cost = body.usage?.opencode?.list_cost ?? body.usage?.cost
    ?? priceOpenCodeGoUsage(baseUrl.replace(/\/+$/, '') + '/', body.model ?? options.model, body.usage)?.costUsd;
  const token = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const usage = { inputTokens: body.usage?.input_tokens ?? 0, outputTokens: body.usage?.output_tokens ?? 0,
    cacheReadTokens: body.usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: body.usage?.cache_creation_input_tokens ?? 0,
    usageKnown: Boolean(body.usage && token(body.usage.input_tokens) && token(body.usage.output_tokens)
      && (body.usage.cache_read_input_tokens === undefined || token(body.usage.cache_read_input_tokens))
      && (body.usage.cache_creation_input_tokens === undefined || token(body.usage.cache_creation_input_tokens))),
    model: body.model ?? options.model, ...(Number.isFinite(cost) && cost! >= 0 ? { estimatedCostUsd: cost } : {}) };
  if (!text) throw new RoleChatResponseError(`MODEL_EMPTY_RESPONSE:${body.stop_reason ?? 'unknown'}`, usage);
  return { text, ...usage };
}
