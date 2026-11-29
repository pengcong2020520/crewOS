// Loaded before the pinned Promptfoo CLI. Its Anthropic SDK uses global fetch
// and may retry a request even when Promptfoo's own retry setting is zero.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

export interface EvalRequestLimit {
  baseUrl: string;
  maxRequests: number;
  maxOutputTokens: number;
  maxBodyBytes?: number;
  onDispatch?: (sequence: number) => void;
}

export function boundedEvalFetch(send: typeof fetch, limit: EvalRequestLimit): typeof fetch {
  const base = new URL(limit.baseUrl);
  if (base.protocol !== 'https:' || !Number.isSafeInteger(limit.maxRequests) || limit.maxRequests < 1 ||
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
    limit.onDispatch?.(attempts);
    const response = await send(input, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400 || response.type === 'opaqueredirect' ||
      response.redirected || (response.url && response.url !== url.href)) {
      throw new Error('EVAL_REQUEST_REDIRECT_DENIED');
    }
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
    onDispatch: (sequence) => writeFileSync(path.join(usageDir, `request-${String(sequence).padStart(3, '0')}.json`),
      JSON.stringify({ sequence }), { flag: 'wx', mode: 0o600 }),
  });
}
