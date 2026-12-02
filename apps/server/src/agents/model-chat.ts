import { randomUUID } from 'node:crypto';
import type { RoleProfile } from './role-profile.js';
import { roleSystemPrompt } from './role-profile.js';
import { priceOpenCodeGoUsage, type TokenUsage } from './model-pricing.js';

export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export interface ChatResult { text: string; inputTokens: number; outputTokens: number; cacheReadTokens: number;
  cacheWriteTokens?: number; usageKnown?: boolean; model: string; estimatedCostUsd?: number }
export class RoleChatResponseError extends Error {
  constructor(message: string, readonly usage: Omit<ChatResult, 'text'>) { super(message); }
}

export async function runRoleChat(profile: RoleProfile, turns: ChatTurn[], options: {
  baseUrl: string; apiKey: string; model: string; fetchImpl?: typeof fetch; signal?: AbortSignal;
  systemPrompt?: string; maxOutputTokens?: number; timeoutMs?: number;
}): Promise<ChatResult> {
  if (!options.baseUrl || !options.apiKey || !options.model) throw new Error('MODEL_CONFIG_MISSING');
  if (turns.length === 0 || turns.at(-1)?.role !== 'user') throw new Error('CHAT_USER_TURN_REQUIRED');
  const maxTokens = options.maxOutputTokens ?? 1200;
  const timeout = options.timeoutMs ?? 90000;
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || !Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error('CHAT_LIMIT_INVALID');
  }
  const go = /^https:\/\/opencode\.ai\/(?:inference|zen)\/go(?:\/|$)/.test(options.baseUrl);
  const response = await (options.fetchImpl ?? fetch)(`${options.baseUrl.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST', signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    headers: {
      'content-type': 'application/json', 'anthropic-version': '2023-06-01',
      authorization: `Bearer ${options.apiKey}`, 'x-api-key': options.apiKey,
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
    ?? priceOpenCodeGoUsage(options.baseUrl.replace(/\/+$/, '') + '/', body.model ?? options.model, body.usage)?.costUsd;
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
