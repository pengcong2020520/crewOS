import { randomUUID } from 'node:crypto';
import type { RoleProfile } from './role-profile.js';
import { roleSystemPrompt } from './role-profile.js';
import { priceOpenCodeGoUsage, type TokenUsage } from './model-pricing.js';
import { GatewayTextError, sendGatewayText } from './scoped-model-gateway.js';
import type { PiGatewayClient } from './pi-gateway-client.js';
import type { LeaseApplication, EgressReceipt } from '../gateway/egress-lease-store.js';

export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export interface ChatResult { text: string; inputTokens: number; outputTokens: number; cacheReadTokens: number;
  cacheWriteTokens?: number; usageKnown?: boolean; model: string; estimatedCostUsd?: number }
export class RoleChatResponseError extends Error {
  constructor(message: string, readonly usage: Omit<ChatResult, 'text'>) { super(message); }
}

function receiptUsage(receipt: EgressReceipt | undefined, model: string): Omit<ChatResult, 'text'> {
  return { model, inputTokens: receipt?.inputTokens ?? 0, outputTokens: receipt?.outputTokens ?? 0,
    cacheReadTokens: receipt?.cacheReadTokens ?? 0, cacheWriteTokens: 0,
    usageKnown: receipt?.status === 'completed',
    ...(receipt?.status === 'completed' && receipt.costUsd !== null ? { estimatedCostUsd: receipt.costUsd } : {}) };
}

export async function runRoleChat(profile: RoleProfile, turns: ChatTurn[], options: {
  baseUrl?: string; apiKey?: string; model: string; fetchImpl?: typeof fetch; signal?: AbortSignal;
  systemPrompt?: string; maxOutputTokens?: number; timeoutMs?: number;
  gateway?: { client: PiGatewayClient; application: LeaseApplication };
}): Promise<ChatResult> {
  if (!options.model || !options.gateway && (!options.baseUrl || !options.apiKey)) throw new Error('MODEL_CONFIG_MISSING');
  if (turns.length === 0 || turns.at(-1)?.role !== 'user') throw new Error('CHAT_USER_TURN_REQUIRED');
  const maxTokens = options.maxOutputTokens ?? 1200;
  const timeout = options.timeoutMs ?? 90000;
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || !Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error('CHAT_LIMIT_INVALID');
  }
  if (options.gateway) {
    const { client, application } = options.gateway;
    if (options.apiKey || options.baseUrl || options.fetchImpl || options.model !== 'gpt-6-luna'
      || application.callerType !== 'chat' || application.maxRequests !== 1
      || application.maxOutputTokens < maxTokens) throw new Error('MODEL_GATEWAY_CONFIG_INVALID');
    const lease = await client.createLease(application);
    if (lease.budgetUsd + 1e-12 < lease.requestReserveUsd) throw new Error('MODEL_GATEWAY_BUDGET_BLOCKED');
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
      : AbortSignal.timeout(timeout);
    try {
      const result = await sendGatewayText(client, lease, application, 1,
        options.systemPrompt ?? roleSystemPrompt(profile), turns.slice(-8), maxTokens, signal);
      const usage = receiptUsage(result.receipt, result.model);
      if (!result.text) throw new RoleChatResponseError('MODEL_EMPTY_RESPONSE', usage);
      return { text: result.text, ...usage };
    } catch (error) {
      if (error instanceof GatewayTextError) throw new RoleChatResponseError(error.message,
        receiptUsage(error.receipt, options.model));
      throw error;
    }
  }
  const baseUrl = options.baseUrl!, apiKey = options.apiKey!;
  const go = /^https:\/\/opencode\.ai\/(?:inference|zen)\/go(?:\/|$)/.test(baseUrl);
  const response = await (options.fetchImpl ?? fetch)(`${baseUrl.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST', signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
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
