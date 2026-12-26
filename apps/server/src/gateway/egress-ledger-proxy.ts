import { createHash, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { isOpenCodeGoEndpoint } from './opencode-session.js';
import { EgressLeaseStore, type EgressCostSource, type EgressReceipt, type FinalReceipt, type LeaseApplication } from './egress-lease-store.js';

export interface EgressConfiguredRates {
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion?: number;
}

function isLocalLoopbackOrHostUrl(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password || url.search || url.hash) return false;
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    || host === 'host.docker.internal' || host === 'host.lima.internal';
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    || host === 'host.docker.internal' || host === 'host.lima.internal'
    || host === 'gateway' || host === 'model-ledger-egress'
    || /^10\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host)
    || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
    || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host);
}

function isAllowedModelBaseUrl(value: unknown, allowAnyHttp = false): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return allowAnyHttp || isPrivateOrLocalHost(url.hostname);
  return false;
}

function resolveOpenAiEndpoint(baseUrl: string, route: '/v1/responses' | '/v1/chat/completions'): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const suffix = route.slice(3);
  if (/\/v\d+(?:[a-z0-9._-]*)?$/i.test(trimmed)) return `${trimmed}${suffix}`;
  return `${trimmed}${route}`;
}

function configuredRatesFromEnv(env: NodeJS.ProcessEnv = process.env): EgressConfiguredRates | undefined {
  const rawInput = env.MODEL_INPUT_COST_PER_MILLION?.trim();
  const rawOutput = env.MODEL_OUTPUT_COST_PER_MILLION?.trim();
  if (!rawInput && !rawOutput) return undefined;
  if (!rawInput || !rawOutput) throw new Error('EGRESS_CONFIG_INVALID');
  const inputCostPerMillion = Number(rawInput);
  const outputCostPerMillion = Number(rawOutput);
  const rawCache = env.MODEL_CACHE_READ_COST_PER_MILLION?.trim();
  const cacheReadCostPerMillion = rawCache ? Number(rawCache) : undefined;
  if (!Number.isFinite(inputCostPerMillion) || inputCostPerMillion < 0
    || !Number.isFinite(outputCostPerMillion) || outputCostPerMillion < 0
    || (cacheReadCostPerMillion !== undefined && (!Number.isFinite(cacheReadCostPerMillion) || cacheReadCostPerMillion < 0))) {
    throw new Error('EGRESS_CONFIG_INVALID');
  }
  return {
    inputCostPerMillion,
    outputCostPerMillion,
    ...(cacheReadCostPerMillion !== undefined ? { cacheReadCostPerMillion } : {}),
  };
}

const productionUpstream = 'https://opencode.ai/inference/go/openai';
export const maxVendorResponseBytes = 8 * 1024 * 1024;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => amount(value) && Number.isSafeInteger(value);
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function hasRemoteInput(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasRemoteInput);
  if (!object(value)) return false;
  if (['input_image', 'input_file', 'input_audio', 'input_video', 'image', 'audio', 'video',
    'file', 'tool_search_call', 'tool_search_output', 'mcp_list_tools', 'mcp_call',
    'web_search_call', 'computer_call', 'computer_call_output'].includes(String(value.type))) return true;
  return Object.entries(value).some(([key, child]) =>
    ['url', 'image_url', 'file_url', 'audio_url', 'video_url', 'file_id', 'input_audio'].includes(key)
      || hasRemoteInput(child));
}
function sameSecret(received: string | undefined, expected: string): boolean {
  if (!received) return false;
  const actual = Buffer.from(received);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
function reply(res: ServerResponse, status: number, code: string): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message: code } }));
}
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > limit) throw new Error('EGRESS_BODY_TOO_LARGE');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export interface ParsedVendorUsage {
  costUsd: number;
  balanceCostUsd: number | null;
  costSource: EgressCostSource;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  finishReason: string | null;
  incompleteReason: string | null;
  rawSha256: string;
}

export interface ParseVendorUsageOptions {
  route?: '/v1/responses' | '/v1/chat/completions';
  rates?: EgressConfiguredRates;
}

function settleThreeTierCost(
  usage: Record<string, unknown> | undefined,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  rates?: EgressConfiguredRates,
): { costUsd: number; balanceCostUsd: number | null; costSource: EgressCostSource } {
  // Tier 1: vendor_receipt
  if (usage && 'opencode' in usage && usage.opencode !== undefined) {
    // OpenCode payloads explicitly carry usage.opencode; if list_cost is absent/invalid, fail closed.
    const vendor = object(usage.opencode) ? usage.opencode : undefined;
    if (!amount(vendor?.list_cost)) throw new Error('EGRESS_USAGE_UNKNOWN');
    return {
      costUsd: vendor.list_cost,
      balanceCostUsd: amount(usage.cost) ? usage.cost : null,
      costSource: 'vendor_receipt',
    };
  }
  if (usage && 'cost' in usage && usage.cost !== undefined && usage.cost !== null) {
    if (!amount(usage.cost)) throw new Error('EGRESS_USAGE_UNKNOWN');
    return {
      costUsd: usage.cost,
      balanceCostUsd: usage.cost,
      costSource: 'vendor_receipt',
    };
  }
  // Tier 2: configured_rate
  if (rates) {
    if (!usage) throw new Error('EGRESS_USAGE_UNKNOWN');
    const uncachedInput = inputTokens - cacheReadTokens;
    const cacheRate = rates.cacheReadCostPerMillion ?? rates.inputCostPerMillion;
    const rawCost = (uncachedInput * rates.inputCostPerMillion
      + cacheReadTokens * cacheRate
      + outputTokens * rates.outputCostPerMillion) / 1_000_000;
    const costUsd = Math.round(rawCost * 1e12) / 1e12;
    return { costUsd, balanceCostUsd: null, costSource: 'configured_rate' };
  }
  // Tier 3: unpriced_tokens
  return { costUsd: 0, balanceCostUsd: null, costSource: 'unpriced_tokens' };
}

function extractChatTokens(usage: Record<string, unknown> | undefined): {
  inputTokens: number; outputTokens: number; cacheReadTokens: number;
} {
  if (!usage) return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  const rawIn = usage.prompt_tokens ?? usage.input_tokens;
  const rawOut = usage.completion_tokens ?? usage.output_tokens;
  if (rawIn !== undefined && !count(rawIn)) throw new Error('EGRESS_USAGE_UNKNOWN');
  if (rawOut !== undefined && !count(rawOut)) throw new Error('EGRESS_USAGE_UNKNOWN');
  const inputTokens = rawIn ?? 0;
  const outputTokens = rawOut ?? 0;
  const promptDetails = object(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
  const inputDetails = object(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const rawCached = promptDetails?.cached_tokens ?? inputDetails?.cached_tokens
    ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens;
  if (rawCached !== undefined && (!count(rawCached) || rawCached > inputTokens)) {
    throw new Error('EGRESS_USAGE_UNKNOWN');
  }
  return { inputTokens, outputTokens, cacheReadTokens: rawCached ?? 0 };
}

function parseChatCompletionsUsage(bytes: Uint8Array, contentType: string, rates?: EgressConfiguredRates): ParsedVendorUsage {
  let finishReason: string | null = null;
  let usage: Record<string, unknown> | undefined;
  if (contentType.toLowerCase().includes('text/event-stream')) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      let chunk: unknown;
      try { chunk = JSON.parse(data); } catch { throw new Error('EGRESS_VENDOR_SSE_INVALID'); }
      if (!object(chunk)) throw new Error('EGRESS_VENDOR_SSE_INVALID');
      if (object(chunk.usage)) usage = chunk.usage;
      const choice = Array.isArray(chunk.choices) && object(chunk.choices[0]) ? chunk.choices[0] : undefined;
      if (choice) {
        if (object(choice.usage)) usage = choice.usage;
        if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
          finishReason = choice.finish_reason;
        }
      }
    }
    if (!finishReason) throw new Error('EGRESS_VENDOR_INCOMPLETE');
  } else {
    let body: unknown;
    try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { throw new Error('EGRESS_VENDOR_JSON_INVALID'); }
    if (!object(body) || !Array.isArray(body.choices) || body.choices.length === 0 || !object(body.choices[0])) {
      throw new Error('EGRESS_VENDOR_INCOMPLETE');
    }
    const reason = body.choices[0].finish_reason;
    if (typeof reason !== 'string' || !reason) throw new Error('EGRESS_VENDOR_INCOMPLETE');
    finishReason = reason;
    if (body.usage !== undefined) {
      if (!object(body.usage)) throw new Error('EGRESS_USAGE_UNKNOWN');
      usage = body.usage;
    }
  }
  const { inputTokens, outputTokens, cacheReadTokens } = extractChatTokens(usage);
  const { costUsd, balanceCostUsd, costSource } = settleThreeTierCost(usage, inputTokens, outputTokens, cacheReadTokens, rates);
  return {
    costUsd,
    balanceCostUsd,
    costSource,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    finishReason,
    incompleteReason: finishReason === 'length' ? 'max_output_tokens' : null,
    rawSha256: sha(bytes),
  };
}

/**
 * Parses upstream `/v1/responses` or `/v1/chat/completions` payloads (JSON or SSE),
 * failing closed on broken/incomplete streams while settling cost via honest 3-tier accounting.
 */
export function parseVendorUsage(
  bytes: Uint8Array,
  contentType: string,
  options: ParseVendorUsageOptions = {},
): ParsedVendorUsage {
  if (options.route === '/v1/chat/completions') {
    return parseChatCompletionsUsage(bytes, contentType, options.rates);
  }
  let response: unknown;
  if (contentType.toLowerCase().includes('text/event-stream')) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let terminalCount = 0;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      let event: unknown;
      try { event = JSON.parse(data); } catch { throw new Error('EGRESS_VENDOR_SSE_INVALID'); }
      if (object(event) && ['response.completed', 'response.incomplete', 'response.failed'].includes(String(event.type))) {
        terminalCount++;
        if (event.type === 'response.failed') throw new Error('EGRESS_VENDOR_INCOMPLETE');
        response = event.response;
      }
    }
    if (terminalCount !== 1) throw new Error('EGRESS_VENDOR_INCOMPLETE');
  } else {
    try { response = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { throw new Error('EGRESS_VENDOR_JSON_INVALID'); }
  }
  if (!object(response) || !object(response.usage)) {
    throw new Error('EGRESS_VENDOR_INCOMPLETE');
  }
  const incompleteDetails = object(response.incomplete_details) ? response.incomplete_details : undefined;
  const incompleteReason = response.status === 'incomplete' && typeof incompleteDetails?.reason === 'string'
    ? incompleteDetails.reason : null;
  const isCompleted = response.status === 'completed';
  const isRecoverableTruncation = response.status === 'incomplete' && incompleteReason === 'max_output_tokens';
  if (!isCompleted && !isRecoverableTruncation) {
    throw new Error('EGRESS_VENDOR_INCOMPLETE');
  }
  const usage = response.usage;
  const inputTokens = usage.input_tokens ?? usage.prompt_tokens;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens;
  if (!count(inputTokens) || !count(outputTokens)) {
    throw new Error('EGRESS_USAGE_UNKNOWN');
  }
  const details = object(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const rawCached = details?.cached_tokens;
  if (rawCached !== undefined && (!count(rawCached) || rawCached > inputTokens)) {
    throw new Error('EGRESS_USAGE_UNKNOWN');
  }
  const cacheReadTokens = rawCached ?? 0;
  const { costUsd, balanceCostUsd, costSource } = settleThreeTierCost(
    usage,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    options.rates,
  );
  return {
    costUsd,
    balanceCostUsd,
    costSource,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    finishReason: isRecoverableTruncation ? 'length' : 'stop',
    incompleteReason: isRecoverableTruncation ? 'max_output_tokens' : null,
    rawSha256: sha(bytes),
  };
}

export interface EgressProxyOptions {
  store: EgressLeaseStore;
  apiKey: string;
  internalToken: string;
  adminToken: string;
  upstreamBaseUrl?: string;
  configuredRates?: EgressConfiguredRates;
  fetchImpl?: typeof fetch;
  host?: string;
  port?: number;
  timeoutMs?: number;
}

export async function startEgressLedgerProxy(options: EgressProxyOptions): Promise<{
  baseUrl: string; close(): Promise<void>;
}> {
  const { store } = options;
  const base = options.upstreamBaseUrl?.trim() || productionUpstream;
  const allowAnyHttp = Boolean(options.fetchImpl) || process.env.NODE_ENV === 'test';
  const effectiveApiKey = options.apiKey.trim() || (isLocalLoopbackOrHostUrl(base) ? 'local' : '');
  if (!effectiveApiKey || options.internalToken.length < 24 || options.adminToken.length < 24
    || options.internalToken === options.adminToken || effectiveApiKey === options.internalToken
    || !isAllowedModelBaseUrl(base, allowAnyHttp)
    || !Number.isSafeInteger(options.timeoutMs ?? 180_000) || (options.timeoutMs ?? 180_000) < 1) {
    throw new Error('EGRESS_CONFIG_INVALID');
  }
  const upstreamResponses = resolveOpenAiEndpoint(base, '/v1/responses');
  const upstreamChatCompletions = resolveOpenAiEndpoint(base, '/v1/chat/completions');
  const active = new Map<string, AbortController>();
  const handlers = new Set<Promise<void>>();
  let fatal = false;
  const server = http.createServer((req, res) => {
    const work = handle(req, res);
    handlers.add(work);
    void work.finally(() => handlers.delete(work)).catch(() => undefined);
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(fatal ? 503 : 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ status: fatal ? 'unhealthy' : 'ok' })); return;
    }
    if (req.url?.startsWith('/admin/')) { await admin(req, res); return; }
    const route = req.url === '/v1/responses' || req.url === '/v1/chat/completions' ? req.url : undefined;
    if (req.method !== 'POST' || !route || fatal) {
      reply(res, fatal ? 503 : 404, fatal ? 'EGRESS_PERSISTENCE_FAILED' : 'EGRESS_ROUTE_DENIED'); return;
    }
    if (!sameSecret(req.headers.authorization, `Bearer ${options.internalToken}`)) {
      reply(res, 401, 'EGRESS_INTERNAL_TOKEN_INVALID'); return;
    }
    const token = req.headers['x-crewos-lease'] ?? req.headers['x-bf-eh-x-crewos-lease'];
    const lease = typeof token === 'string' ? store.getByToken(token) : undefined;
    if (!lease) { reply(res, 401, 'EGRESS_LEASE_INVALID'); return; }
    if (lease.lockedReason || lease.expiresAt <= Date.now()) {
      reply(res, 409, 'EGRESS_LEASE_BLOCKED'); return;
    }
    let requestBody: Buffer;
    let request: Record<string, unknown>;
    try {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('EGRESS_CONTENT_TYPE_INVALID');
      requestBody = await readBody(req, lease.maxRequestBytes);
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(requestBody));
      if (!object(parsed)) throw new Error('EGRESS_REQUEST_INVALID');
      request = parsed;
      if (!lease.allowedModels.includes(String(request.model))) {
        throw new Error('EGRESS_MODEL_OR_OUTPUT_DENIED');
      }
      if (route === '/v1/responses') {
        if (request.max_output_tokens !== undefined && (!count(request.max_output_tokens)
          || request.max_output_tokens < 1 || request.max_output_tokens > lease.maxOutputTokens)) {
          throw new Error('EGRESS_MODEL_OR_OUTPUT_DENIED');
        }
        if (hasRemoteInput(request.input)) throw new Error('EGRESS_REMOTE_INPUT_DENIED');
        if (request.tools !== undefined && (!Array.isArray(request.tools)
          || request.tools.some(tool => !object(tool) || !['function', 'custom'].includes(String(tool.type))))) {
          throw new Error('EGRESS_PROVIDER_TOOL_DENIED');
        }
        request.max_output_tokens ??= lease.maxOutputTokens;
        request.store = false;
      } else {
        const requestedMax = request.max_completion_tokens ?? request.max_tokens;
        if (requestedMax !== undefined && (!count(requestedMax)
          || requestedMax < 1 || requestedMax > lease.maxOutputTokens)) {
          throw new Error('EGRESS_MODEL_OR_OUTPUT_DENIED');
        }
        if (hasRemoteInput(request.messages)) throw new Error('EGRESS_REMOTE_INPUT_DENIED');
        if (request.tools !== undefined && (!Array.isArray(request.tools)
          || request.tools.some(tool => !object(tool) || !['function', 'custom'].includes(String(tool.type))))) {
          throw new Error('EGRESS_PROVIDER_TOOL_DENIED');
        }
        if (requestedMax === undefined) request.max_tokens = lease.maxOutputTokens;
        if (request.store === true) request.store = false;
        if (request.stream === true) {
          request.stream_options = {
            ...(object(request.stream_options) ? request.stream_options : {}),
            include_usage: true,
          };
        }
      }
      requestBody = Buffer.from(JSON.stringify(request));
      if (requestBody.length > lease.maxRequestBytes) throw new Error('EGRESS_BODY_TOO_LARGE');
    } catch (error) {
      reply(res, 400, error instanceof Error && error.message.startsWith('EGRESS_')
        ? error.message : 'EGRESS_REQUEST_INVALID'); return;
    }
    let intent: EgressReceipt;
    try { intent = store.beginRequest(lease.id); }
    catch (error) {
      reply(res, 409, error instanceof Error ? error.message : 'EGRESS_LEASE_BLOCKED'); return;
    }
    const controller = new AbortController();
    active.set(lease.id, controller);
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 180_000);
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    let dispatched = false;
    let rawSha256: string | null = null;
    try {
      controller.signal.throwIfAborted();
      store.markDispatched(intent.requestId);
      dispatched = true;
      const upstream = route === '/v1/responses' ? upstreamResponses : upstreamChatCompletions;
      const go = isOpenCodeGoEndpoint(upstream);
      const requestedSession = req.headers['x-opencode-session'] ?? req.headers['x-bf-eh-x-opencode-session'];
      const session = typeof requestedSession === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(requestedSession)
        ? requestedSession : 'crewos-' + lease.id;
      // No retry loop and no redirects. This is the single physical supplier dispatch.
      const vendor = await (options.fetchImpl ?? fetch)(upstream, { method: 'POST', redirect: 'error',
        signal: controller.signal, headers: { authorization: `Bearer ${effectiveApiKey}`,
          'content-type': 'application/json', 'user-agent': 'CrewOS-Egress/0.2.0',
          ...(go ? { 'x-opencode-session': session } : {}) }, body: new Uint8Array(requestBody) });
      if (!vendor.ok || !vendor.body) throw new Error('EGRESS_VENDOR_FAILED');
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of vendor.body) {
        size += chunk.length;
        if (size > maxVendorResponseBytes) throw new Error('EGRESS_RESPONSE_TOO_LARGE');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      rawSha256 = sha(bytes);
      const contentType = vendor.headers.get('content-type') ?? 'application/json';
      const usage = parseVendorUsage(bytes, contentType, { route, rates: options.configuredRates });
      const breach = usage.costUsd + lease.spentUsd > lease.budgetUsd + 1e-12
        || usage.outputTokens > lease.maxOutputTokens;
      const final: FinalReceipt = {
        status: 'completed',
        costUsd: usage.costUsd,
        balanceCostUsd: usage.balanceCostUsd,
        costSource: usage.costSource,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        finishReason: usage.finishReason,
        incompleteReason: usage.incompleteReason,
        rawSha256: usage.rawSha256,
        errorCode: breach ? 'EGRESS_VENDOR_LIMIT_BREACH' : null,
      };
      store.finalizeReceipt(intent.requestId, final); // FULL-synchronous commit before client bytes.
      if (breach) { store.lockLease(lease.id, 'EGRESS_VENDOR_LIMIT_BREACH'); throw new Error('EGRESS_VENDOR_LIMIT_BREACH'); }
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(bytes);
    } catch (error) {
      const code = error instanceof Error && /^EGRESS_[A-Z_]+$/.test(error.message)
        ? error.message : 'EGRESS_VENDOR_INTERRUPTED';
      try {
        if (store.getReceipt(intent.requestId)?.status === 'started') store.finalizeReceipt(intent.requestId,
          { status: 'unknown', costUsd: null, balanceCostUsd: null, costSource: null, inputTokens: null,
            outputTokens: null, cacheReadTokens: null, finishReason: null, incompleteReason: null,
            rawSha256, errorCode: code });
      } catch { fatal = true; }
      // A complete HTTP error prevents Bifrost's transport-level EOF retry.
      reply(res, dispatched ? 502 : 400, fatal ? 'EGRESS_PERSISTENCE_FAILED' : code);
    } finally {
      clearTimeout(timeout); active.delete(lease.id);
    }
  }

  async function admin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!sameSecret(typeof req.headers['x-crewos-admin-token'] === 'string'
      ? req.headers['x-crewos-admin-token'] : undefined, options.adminToken)) {
      reply(res, 401, 'EGRESS_ADMIN_TOKEN_INVALID'); return;
    }
    try {
      if (req.method === 'GET' && req.url === '/admin/durability') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(store.durability())); return;
      }
      if (req.method === 'POST' && req.url === '/admin/leases') {
        const body: unknown = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8'));
        const lease = store.register(body as LeaseApplication);
        res.writeHead(201, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(lease)); return;
      }
      const match = /^\/admin\/leases\/([a-f0-9-]{36})(\/cancel)?$/.exec(req.url ?? '');
      if (match && req.method === 'GET' && !match[2]) {
        const lease = store.getLease(match[1]!);
        if (!lease) { reply(res, 404, 'EGRESS_LEASE_MISSING'); return; }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ...lease, receipts: store.receipts(lease.id) })); return;
      }
      if (match && req.method === 'POST' && match[2]) {
        const lease = store.getLease(match[1]!);
        if (!lease) { reply(res, 404, 'EGRESS_LEASE_MISSING'); return; }
        store.lockLease(lease.id, 'EGRESS_CANCELLED');
        active.get(lease.id)?.abort();
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ locked: true })); return;
      }
      reply(res, 404, 'EGRESS_ROUTE_DENIED');
    } catch (error) {
      reply(res, 400, error instanceof Error && error.message.startsWith('EGRESS_')
        ? error.message : 'EGRESS_ADMIN_REQUEST_INVALID');
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 8081, options.host ?? '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('EGRESS_LISTEN_FAILED');
  return { baseUrl: `http://127.0.0.1:${address.port}`, close: async () => {
    for (const controller of active.values()) controller.abort();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([...handlers]);
  } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const store = new EgressLeaseStore(process.env.CREWOS_EGRESS_DB_PATH ?? '/app/data/ledger.sqlite',
    Number(process.env.CREWOS_EGRESS_GLOBAL_CAP_USD ?? 5));
  const testUpstream = process.env.CREWOS_EGRESS_TEST_UPSTREAM_URL;
  if (testUpstream && process.env.NODE_ENV !== 'test') throw new Error('EGRESS_TEST_UPSTREAM_FORBIDDEN');
  const upstreamBaseUrl = testUpstream || process.env.MODEL_BASE_URL?.trim() || undefined;
  const apiKey = process.env.MODEL_API_KEY?.trim() || process.env.OPENCODE_GO_API_KEY?.trim() || '';
  const configuredRates = configuredRatesFromEnv(process.env);
  const proxy = await startEgressLedgerProxy({
    store,
    apiKey,
    internalToken: process.env.CREWOS_EGRESS_INTERNAL_TOKEN ?? '',
    adminToken: process.env.CREWOS_EGRESS_ADMIN_TOKEN ?? '',
    upstreamBaseUrl,
    configuredRates,
    host: process.env.CREWOS_EGRESS_HOST ?? '0.0.0.0',
    port: Number(process.env.CREWOS_EGRESS_PORT ?? 8081),
  });
  process.on('SIGTERM', () => { void proxy.close().finally(() => { store.close(); process.exit(0); }); });
}
