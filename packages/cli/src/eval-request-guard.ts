// Loaded before the pinned Promptfoo CLI. Its Anthropic SDK uses global fetch
// and may retry a request even when Promptfoo's own retry setting is zero.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

export interface EvalRequestLimit {
  baseUrl: string;
  maxRequests: number;
  maxOutputTokens: number;
  maxBodyBytes?: number;
  /** Only the parent-owned loopback adapter may use HTTP. */
  localGateway?: boolean;
  onDispatch?: (sequence: number) => void;
  onResponse?: (sequence: number, usage: EvalResponseUsage | null) => void;
}

export interface EvalResponseUsage {
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

async function responseUsage(response: Response): Promise<EvalResponseUsage | null> {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > 1_000_000) return null;
  const reader = response.clone().body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.length;
      // A cloned response tees the stream. Waiting for cancellation here can
      // wait for the original consumer, which cannot run until fetch returns.
      if (size > 1_000_000) { void reader.cancel().catch(() => {}); return null; }
      chunks.push(result.value);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { usage?: Record<string, unknown> };
    const usage = value.usage;
    if (!usage) return null;
    const inputTokens = tokenCount(usage.input_tokens ?? usage.prompt_tokens);
    const outputTokens = tokenCount(usage.output_tokens ?? usage.completion_tokens);
    const promptDetails = usage.prompt_tokens_details as { cached_tokens?: unknown } | undefined;
    const cacheReadTokens = tokenCount(usage.cache_read_input_tokens ?? promptDetails?.cached_tokens ?? 0);
    const cacheWriteTokens = tokenCount(usage.cache_creation_input_tokens ?? 0);
    if (inputTokens === undefined || outputTokens === undefined || cacheReadTokens === undefined ||
      cacheWriteTokens === undefined || (usage.input_tokens === undefined && cacheReadTokens > inputTokens)) return null;
    // Chat Completions includes cached tokens in prompt_tokens; Messages lists
    // new input separately. Keep the ledger in the exclusive Messages format.
    return { inputTokens: usage.input_tokens === undefined ? inputTokens - cacheReadTokens : inputTokens,
      outputTokens, cacheReadTokens, cacheWriteTokens };
  } catch { return null; }
}

export function boundedEvalFetch(send: typeof fetch, limit: EvalRequestLimit): typeof fetch {
  const base = new URL(limit.baseUrl);
  if (!(base.protocol === 'https:' || limit.localGateway === true && base.protocol === 'http:'
      && base.hostname === '127.0.0.1') || !Number.isSafeInteger(limit.maxRequests) || limit.maxRequests < 1 ||
    limit.maxRequests > 50 || !Number.isSafeInteger(limit.maxOutputTokens) || limit.maxOutputTokens < 1 ||
    limit.maxOutputTokens > 4096) throw new Error('EVAL_REQUEST_GUARD_CONFIG_INVALID');
  const maxBodyBytes = limit.maxBodyBytes ?? 100_000;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 100_000) {
    throw new Error('EVAL_REQUEST_GUARD_CONFIG_INVALID');
  }
  const prefix = `${base.pathname.replace(/\/+$/, '')}/`;
  let attempts = 0;
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== base.origin || !url.pathname.startsWith(prefix) || url.search || url.hash) {
      throw new Error('EVAL_REQUEST_TARGET_DENIED');
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'POST') throw new Error('EVAL_REQUEST_METHOD_DENIED');
    const body = init?.body;
    const bytes = typeof body === 'string' ? Buffer.from(body)
      : body instanceof Uint8Array ? Buffer.from(body) : null;
    if (!bytes || bytes.length > maxBodyBytes) throw new Error('EVAL_REQUEST_BODY_LIMIT');
    let payload: { max_tokens?: unknown; max_completion_tokens?: unknown };
    try { payload = JSON.parse(bytes.toString('utf8')) as typeof payload; }
    catch { throw new Error('EVAL_REQUEST_BODY_INVALID'); }
    const outputTokens = payload.max_tokens ?? payload.max_completion_tokens;
    if (!Number.isSafeInteger(outputTokens) || (outputTokens as number) < 1 ||
      (outputTokens as number) > limit.maxOutputTokens) throw new Error('EVAL_REQUEST_OUTPUT_LIMIT');
    if (attempts >= limit.maxRequests) throw new Error('EVAL_MODEL_REQUEST_LIMIT');
    attempts++;
    const sequence = attempts;
    limit.onDispatch?.(sequence);
    const response = await send(input, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400 || response.type === 'opaqueredirect' ||
      response.redirected || (response.url && response.url !== url.href)) {
      throw new Error('EVAL_REQUEST_REDIRECT_DENIED');
    }
    if (limit.onResponse) limit.onResponse(sequence, response.ok ? await responseUsage(response) : null);
    return response;
  };
}

if (process.env.CREWOS_EVAL_GUARD_BASE_URL || process.env.CREWOS_EVAL_GUARD_MAX_REQUESTS) {
  const baseUrl = process.env.CREWOS_EVAL_GUARD_BASE_URL;
  const usageDir = process.env.CREWOS_EVAL_GUARD_USAGE_DIR;
  if (!baseUrl || !usageDir || !path.isAbsolute(usageDir)) throw new Error('EVAL_REQUEST_GUARD_CONFIG_INVALID');
  globalThis.fetch = boundedEvalFetch(globalThis.fetch.bind(globalThis), {
    baseUrl,
    maxRequests: Number(process.env.CREWOS_EVAL_GUARD_MAX_REQUESTS),
    maxOutputTokens: Number(process.env.CREWOS_EVAL_GUARD_MAX_OUTPUT_TOKENS),
    localGateway: process.env.CREWOS_EVAL_GUARD_LOCAL_GATEWAY === '1',
    onDispatch: (sequence) => writeFileSync(path.join(usageDir, `request-${String(sequence).padStart(3, '0')}.json`),
      JSON.stringify({ sequence }), { flag: 'wx', mode: 0o600 }),
    onResponse: (sequence, usage) => writeFileSync(path.join(usageDir, `response-${String(sequence).padStart(3, '0')}.json`),
      JSON.stringify({ sequence, usage }), { flag: 'wx', mode: 0o600 }),
  });
}
