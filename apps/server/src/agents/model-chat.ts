import { randomUUID } from 'node:crypto';
import type { RoleProfile } from './role-profile.js';
import { roleSystemPrompt } from './role-profile.js';
import { priceOpenCodeGoUsage, type TokenUsage } from './model-pricing.js';

export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export interface ChatResult { text: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; model: string; estimatedCostUsd?: number }

export async function runRoleChat(profile: RoleProfile, turns: ChatTurn[], options: {
  baseUrl: string; apiKey: string; model: string; fetchImpl?: typeof fetch; signal?: AbortSignal;
}): Promise<ChatResult> {
  if (!options.baseUrl || !options.apiKey || !options.model) throw new Error('MODEL_CONFIG_MISSING');
  if (turns.length === 0 || turns.at(-1)?.role !== 'user') throw new Error('CHAT_USER_TURN_REQUIRED');
  const go = /^https:\/\/opencode\.ai\/(?:inference|zen)\/go(?:\/|$)/.test(options.baseUrl);
  const response = await (options.fetchImpl ?? fetch)(`${options.baseUrl.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST', signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
    headers: {
      'content-type': 'application/json', 'anthropic-version': '2023-06-01',
      authorization: `Bearer ${options.apiKey}`, 'x-api-key': options.apiKey,
      ...(go ? { 'user-agent': 'crewos/0.1', 'x-opencode-session': `crewos-${randomUUID()}` } : {}),
    },
    body: JSON.stringify({ model: options.model, max_tokens: 1200, system: roleSystemPrompt(profile), messages: turns.slice(-8) }),
  });
  if (!response.ok) throw new Error(`MODEL_HTTP_${response.status}`);
  const body = await response.json() as { content?: Array<{ type: string; text?: string }>; usage?: TokenUsage & {
    cost?: number; opencode?: { list_cost?: number };
  }; model?: string; stop_reason?: string };
  const text = (body.content ?? []).filter((item) => item.type === 'text').map((item) => item.text ?? '').join('\n').trim();
  if (!text) throw new Error(`MODEL_EMPTY_RESPONSE:${body.stop_reason ?? 'unknown'}`);
  const cost = body.usage?.opencode?.list_cost ?? body.usage?.cost
    ?? priceOpenCodeGoUsage(options.baseUrl, body.model ?? options.model, body.usage)?.costUsd;
  return { text, inputTokens: body.usage?.input_tokens ?? 0, outputTokens: body.usage?.output_tokens ?? 0,
    cacheReadTokens: body.usage?.cache_read_input_tokens ?? 0,
    model: body.model ?? options.model, ...(Number.isFinite(cost) && cost! >= 0 ? { estimatedCostUsd: cost } : {}) };
}
