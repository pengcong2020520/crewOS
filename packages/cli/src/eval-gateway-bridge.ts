import { randomBytes, randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { isValidModelName } from '../../protocol/src/model-manifest.js';
import type { LeaseApplication } from '../../../apps/server/src/gateway/egress-lease-store.js';
import { PiGatewayClient, type PiGatewayLease } from '../../../apps/server/src/agents/pi-gateway-client.js';
import { sendGatewayText } from '../../../apps/server/src/agents/scoped-model-gateway.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function textPart(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(item => record(item) && item.type === 'text'
    && typeof item.text === 'string')) return value.map(item => (item as { text: string }).text).join('\n');
  throw new Error('EVAL_GATEWAY_CONTENT_DENIED');
}
function reply(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk as Uint8Array);
    if (size > 100_000) throw new Error('EVAL_GATEWAY_BODY_LIMIT');
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

/** Local, single-job Anthropic adapter for the pinned Promptfoo provider. It owns no supplier key. */
export async function startEvalGatewayBridge(client: PiGatewayClient, lease: PiGatewayLease,
  application: LeaseApplication, signal?: AbortSignal): Promise<{
  baseUrl: string; token: string; close(): Promise<void>;
}> {
  if (application.callerType !== 'eval' || !isValidModelName(application.allowedModels[0])) {
    throw new Error('EVAL_GATEWAY_CONFIG_INVALID');
  }
  const token = randomBytes(32).toString('hex');
  let ordinal = 0;
  const work = new Set<Promise<void>>();
  const server = http.createServer((req, res) => {
    const task = handle(req, res);
    work.add(task);
    void task.finally(() => work.delete(task)).catch(() => undefined);
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/v1/messages'
      || req.headers['x-api-key'] !== token || req.headers['content-type']?.split(';')[0] !== 'application/json') {
      reply(res, 403, { error: { type: 'permission_error', message: 'EVAL_GATEWAY_DENIED' } }); return;
    }
    try {
      const payload = await body(req);
      if (!record(payload) || payload.model !== application.allowedModels[0]
        || !Number.isSafeInteger(payload.max_tokens) || Number(payload.max_tokens) < 1
        || Number(payload.max_tokens) > application.maxOutputTokens
        || !Array.isArray(payload.messages) || payload.messages.length < 1
        || payload.tools !== undefined || payload.stream === true) throw new Error('EVAL_GATEWAY_REQUEST_DENIED');
      const input = payload.messages.map(item => {
        if (!record(item) || !['user', 'assistant'].includes(String(item.role))) {
          throw new Error('EVAL_GATEWAY_REQUEST_DENIED');
        }
        return { role: item.role as 'user' | 'assistant', content: textPart(item.content) };
      });
      if (ordinal >= application.maxRequests) throw new Error('EVAL_REQUEST_CAP_REACHED');
      const current = ++ordinal;
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000);
      const result = await sendGatewayText(client, lease, application, current,
        payload.system === undefined ? '' : textPart(payload.system), input,
        Number(payload.max_tokens), requestSignal);
      if (!result.text) throw new Error('EVAL_GATEWAY_EMPTY_RESPONSE');
      reply(res, 200, { id: `msg_${randomUUID().replaceAll('-', '')}`, type: 'message', role: 'assistant',
        model: result.model, content: [{ type: 'text', text: result.text }], stop_reason: 'end_turn',
        stop_sequence: null, usage: { input_tokens: result.receipt.inputTokens,
          output_tokens: result.receipt.outputTokens, cache_read_input_tokens: result.receipt.cacheReadTokens,
          opencode: { list_cost: result.receipt.costUsd } } });
    } catch {
      reply(res, 502, { error: { type: 'api_error', message: 'EVAL_GATEWAY_OUTCOME_UNKNOWN' } });
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('EVAL_GATEWAY_LISTEN_FAILED');
  return { baseUrl: `http://127.0.0.1:${address.port}`, token, close: async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([...work]);
  } };
}
