import type { ModelWireApi } from '../../../../packages/protocol/src/model-manifest.js';
import type { EgressReceipt, LeaseApplication } from '../gateway/egress-lease-store.js';
import { PiGatewayClient, type PiGatewayLease } from './pi-gateway-client.js';

export interface GatewayTextResult {
  text: string;
  receipt: EgressReceipt;
  model: string;
}

export class GatewayTextError extends Error {
  constructor(code: string, readonly receipt?: EgressReceipt) { super(code); }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One request, one ledger ordinal. The ledger receipt is the sole charge source. */
export async function sendGatewayText(client: PiGatewayClient, lease: PiGatewayLease,
  application: LeaseApplication, ordinal: number, instructions: string,
  input: Array<{ role: 'user' | 'assistant'; content: string }>,
  maxOutputTokens: number, signal?: AbortSignal, wireApi?: ModelWireApi): Promise<GatewayTextResult> {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > application.maxRequests
    || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1
    || maxOutputTokens > application.maxOutputTokens) throw new Error('MODEL_GATEWAY_REQUEST_INVALID');
  const resolvedWireApi: ModelWireApi = wireApi ?? client.config.wireApi ?? 'responses';
  const useChatCompletions = resolvedWireApi === 'chat_completions';
  const payload = useChatCompletions
    ? JSON.stringify({
      model: lease.inferenceModel,
      messages: [
        ...(instructions ? [{ role: 'system', content: instructions }] : []),
        ...input.map(turn => ({ role: turn.role, content: turn.content })),
      ],
      max_tokens: maxOutputTokens,
      stream: false,
    })
    : JSON.stringify({
      model: lease.inferenceModel,
      instructions,
      input: input.map(turn => ({ role: turn.role, content: [{ type: 'input_text', text: turn.content }] })),
      max_output_tokens: maxOutputTokens,
      store: false,
      stream: false,
    });
  if (Buffer.byteLength(payload) > (application.maxRequestBytes ?? 256 * 1024)) {
    throw new Error('MODEL_GATEWAY_BODY_LIMIT');
  }
  const targetUrl = useChatCompletions ? lease.chatCompletionsUrl : lease.inferenceUrl;
  let body: unknown;
  let transportError: unknown;
  try {
    const response = await (client.config.fetchImpl ?? fetch)(targetUrl, {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${lease.inferenceToken}`, 'content-type': 'application/json',
        [lease.leaseHeader]: lease.token }, body: payload });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`MODEL_GATEWAY_HTTP_${response.status}`); }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 1024 * 1024) throw new Error('MODEL_GATEWAY_RESPONSE_LIMIT');
    body = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) { transportError = error; }
  let receipt: EgressReceipt | undefined;
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      const rows = await client.receipts(lease.id, application);
      if (rows.length > application.maxRequests || rows.length > ordinal) throw new Error('MODEL_GATEWAY_RECEIPT_MISMATCH');
      receipt = rows[ordinal - 1];
      if (receipt && receipt.status !== 'started') break;
      if (attempt < 19) await new Promise(resolve => setTimeout(resolve, 50));
    }
  } catch {
    throw new GatewayTextError('MODEL_GATEWAY_RECEIPT_UNKNOWN', receipt);
  }
  if (!receipt || receipt.status !== 'completed' || receipt.dispatched !== 1) {
    throw new GatewayTextError('MODEL_GATEWAY_RECEIPT_UNKNOWN', receipt);
  }
  if (transportError) throw new GatewayTextError('MODEL_GATEWAY_RESPONSE_UNKNOWN', receipt);

  if (useChatCompletions) {
    if (!record(body) || !Array.isArray(body.choices) || body.choices.length === 0 || !record(body.choices[0])
      || typeof body.choices[0].finish_reason !== 'string' || !body.choices[0].finish_reason) {
      throw new GatewayTextError('MODEL_GATEWAY_RECEIPT_MISMATCH', receipt);
    }
    if (record(body.usage)) {
      const promptTokens = body.usage.prompt_tokens ?? body.usage.input_tokens ?? 0;
      const completionTokens = body.usage.completion_tokens ?? body.usage.output_tokens ?? 0;
      if (promptTokens !== receipt.inputTokens || completionTokens !== receipt.outputTokens) {
        throw new GatewayTextError('MODEL_GATEWAY_RECEIPT_MISMATCH', receipt);
      }
      if (record(body.usage.opencode) && body.usage.opencode.list_cost !== receipt.costUsd) {
        throw new GatewayTextError('MODEL_GATEWAY_RECEIPT_MISMATCH', receipt);
      }
    }
    const message = record(body.choices[0].message) ? body.choices[0].message : undefined;
    const rawContent = message?.content;
    const text = typeof rawContent === 'string'
      ? rawContent.trim()
      : Array.isArray(rawContent)
        ? rawContent.filter(item => record(item) && item.type === 'text' && typeof item.text === 'string')
          .map(item => String((item as { text: string }).text)).join('\n').trim()
        : '';
    return { text, receipt, model: application.allowedModels[0]! };
  }

  const incompleteDetails = record(body) && record(body.incomplete_details) ? body.incomplete_details : undefined;
  const statusOk = record(body) && (body.status === 'completed'
    || (body.status === 'incomplete' && incompleteDetails?.reason === 'max_output_tokens'));
  const cachedTokens = record(body) && record(body.usage) && record(body.usage.input_tokens_details)
    ? body.usage.input_tokens_details.cached_tokens ?? 0 : 0;
  if (!record(body) || !statusOk || !record(body.usage)
    || body.usage.input_tokens !== receipt.inputTokens || body.usage.output_tokens !== receipt.outputTokens
    || cachedTokens !== receipt.cacheReadTokens
    || (record(body.usage.opencode) && body.usage.opencode.list_cost !== receipt.costUsd)) {
    throw new GatewayTextError('MODEL_GATEWAY_RECEIPT_MISMATCH', receipt);
  }
  const output = Array.isArray(body.output) ? body.output : [];
  const text = output.flatMap(item => record(item) && Array.isArray(item.content) ? item.content : [])
    .filter(item => record(item) && item.type === 'output_text' && typeof item.text === 'string')
    .map(item => (item as { text: string }).text).join('\n').trim();
  return { text, receipt, model: application.allowedModels[0]! };
}
