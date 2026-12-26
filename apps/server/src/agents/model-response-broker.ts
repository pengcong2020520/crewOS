import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isPrivateOrLocalHost, isValidModelName, resolveOpenAiEndpoint,
  type ConfiguredModelRates } from '../../../../packages/protocol/src/model-manifest.js';
import type { EgressCostSource, EgressReceipt } from '../gateway/egress-lease-store.js';
import { maxVendorResponseBytes, parseVendorUsage } from '../gateway/egress-ledger-proxy.js';

/** Parent-owned Responses / Chat Completions relay shared by managed external runtimes.
 * Existing ACP_BROKER wire errors and claim contents stay fixed for compatibility with
 * durable attempts. */
export type ModelBrokerProtocol = 'responses' | 'codex-responses-lite' | 'pi-responses' | 'chat-completions';
export type ModelBrokerPolicy = { mode: 'echo' } | {
  mode: 'native-tools';
  protocol?: ModelBrokerProtocol;
  /** SHA-256 of canonical exact tool definitions, reviewed for the pinned agent. */
  toolDefinitionHashes: readonly string[];
};
export function modelToolDefinitionHash(value: unknown): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : record(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

const defaultUpstreamBase = 'https://opencode.ai/inference/go/openai';
const defaultProviderId = 'opencode-go';
const defaultModelId = 'gpt-6-luna';
const echoMaxBodyBytes = 57 * 1024;
const nativeMaxBodyBytes = 256 * 1024;
const echoMaxResponseBytes = 1024 * 1024;
/** Matches the protocol's existing maxRounds ceiling. Nodes may only tighten it. */
export const NATIVE_MAX_REQUESTS = 24;
export function resolveNativeRequestLimit(hostLimit = NATIVE_MAX_REQUESTS, nodeLimit = hostLimit): number {
  if (![hostLimit, nodeLimit].every(value => Number.isSafeInteger(value) && value >= 1 && value <= NATIVE_MAX_REQUESTS)) {
    throw new Error('ACP_BROKER_CONFIG_INVALID');
  }
  return Math.min(hostLimit, nodeLimit);
}
export function nativeRequestLimitReached(snapshot: { attempted: number; lastRejection?: string } | undefined,
  effectiveLimit: number | undefined): boolean {
  return snapshot?.lastRejection === 'ACP_BROKER_REQUEST_LIMIT' && effectiveLimit !== undefined
    && Number.isSafeInteger(snapshot.attempted) && snapshot.attempted >= effectiveLimit;
}

export type ModelBrokerUsageSource = 'vendor_list_cost' | EgressCostSource;
export const VALID_BROKER_USAGE_SOURCES: ReadonlySet<string> = new Set([
  'vendor_list_cost', 'vendor_receipt', 'configured_rate', 'unpriced_tokens',
]);

export interface ModelBrokerReceipt {
  requestId: string;
  ordinal: number;
  status: 'started' | 'completed' | 'unknown';
  costUsd?: number;
  balanceCostUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  errorCode?: string;
  usageSource?: ModelBrokerUsageSource;
  provider?: string;
  model?: string;
  finishReason?: string;
  incompleteReason?: string;
  inputTokenSemantics?: 'provider-inclusive-input';
  usageComplete?: boolean;
  ledgerRequestId?: string;
  ledgerRawSha256?: string;
}
export interface ModelResponseBroker {
  baseUrl: string;
  capability: string;
  /** Current trusted admission state, sharing the exact supplier-dispatch caps. */
  canDispatch(): boolean;
  snapshot(): { attempted: number; completed: number; unknown: number; costUsd: number;
    firstRejection?: string; firstRejectedBodyBytes?: number; lastRejection?: string; rejectedBodyBytes?: number };
  close(): Promise<void>;
}
/** Workflow input excludes cache reads; receipts retain the provider-inclusive original. */
export function modelBrokerUsageTotals(receipts: readonly ModelBrokerReceipt[]): {
  costUsd:number; inputTokens:number; outputTokens:number; cacheReadTokens:number; providerInputTokens:number;
} {
  const rows=[...new Map(receipts.map(r=>[r.requestId,r])).values()];
  return {costUsd:rows.reduce((n,r)=>n+(r.costUsd??0),0),
    inputTokens:rows.reduce((n,r)=>n+(count(r.inputTokens)&&count(r.cacheReadTokens)&&r.cacheReadTokens<=r.inputTokens?r.inputTokens-r.cacheReadTokens:0),0),
    providerInputTokens:rows.reduce((n,r)=>n+(r.inputTokens??0),0),outputTokens:rows.reduce((n,r)=>n+(r.outputTokens??0),0),
    cacheReadTokens:rows.reduce((n,r)=>n+(r.cacheReadTokens??0),0)};
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function approvedGatewayUrl(value: string, expectedPath: '/v1/responses' | '/v1/chat/completions'): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && !!url.port && url.pathname === expectedPath
      && !url.username && !url.password && !url.search && !url.hash
      && isPrivateOrLocalHost(url.hostname);
  } catch { return false; }
}
const amount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => amount(value) && Number.isSafeInteger(value);

function reject(res: ServerResponse, status: number, code: string): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message: code } }));
}
function hasRemoteInput(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasRemoteInput);
  if (!record(value)) return false;
  if (['input_image','input_file','tool_search_call','tool_search_output','mcp_list_tools','mcp_call',
    'mcp_approval_request','mcp_approval_response','web_search_call','computer_call','computer_call_output'].includes(String(value.type))) return true;
  return Object.entries(value).some(([key, child]) =>
    ['url', 'image_url', 'file_url', 'file_id'].includes(key) || hasRemoteInput(child));
}
export function modelRequestToolDefinitions(value: Record<string,unknown>, protocol: ModelBrokerProtocol): unknown[] {
  if (protocol === 'chat-completions') {
    if (value.tools === undefined) return [];
    if (!Array.isArray(value.tools) || value.tools.length > 32 || value.tools.some(tool =>
      !record(tool) || !['function', 'custom'].includes(String(tool.type)))) {
      throw new Error('ACP_BROKER_TOOLS_DENIED');
    }
    return value.tools;
  }
  const extras: Record<string,unknown>[] = [];
  const scan = (entry:unknown):void => {
    if (Array.isArray(entry)) { for(const child of entry) scan(child); }
    else if(record(entry)) { if(entry.type==='additional_tools')extras.push(entry);for(const child of Object.values(entry))scan(child); }
  };
  scan(value.input);
  if (protocol === 'responses') {
    if (extras.length) throw new Error('ACP_BROKER_ADDITIONAL_TOOLS_DENIED');
    if (value.tools === undefined) return [];
    if (!Array.isArray(value.tools) || value.tools.length > 32 || value.tools.some(tool =>
      !record(tool) || !['function','custom'].includes(String(tool.type)))) throw new Error('ACP_BROKER_TOOLS_DENIED');
    return value.tools;
  }
  if (protocol === 'pi-responses') {
    // The Pi SDK chooses one of two encodings based on the model. Both
    // encodings still go through the same exact definition-hash allowlist.
    const first = extras[0];
    const embedded = extras.length === 1 && first !== undefined && Array.isArray(value.input) && value.input[0] === first
      && first.role === 'developer' && Object.keys(first).every(k => ['type', 'role', 'tools'].includes(k));
    const definitions = extras.length === 0 ? value.tools
      : embedded && value.tools === undefined ? first.tools : undefined;
    if (!Array.isArray(definitions) || definitions.length < 1 || definitions.length > 32
      || definitions.some(tool => !record(tool) || tool.type !== 'function'
        || typeof tool.name !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(tool.name))
      || new Set(definitions.map(tool => tool.name)).size !== definitions.length) {
      throw new Error('ACP_BROKER_ADDITIONAL_TOOLS_DENIED');
    }
    return definitions;
  }
  if (value.tools !== undefined || extras.length !== 1 || !Array.isArray(value.input)
    || value.input[0] !== extras[0] || !record(extras[0]) || !Array.isArray(extras[0].tools)
    || Object.keys(extras[0]).some(k=>!['type','tools','id','role'].includes(k))
    || extras[0].role !== 'developer' || !/^at_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(String(extras[0].id))
    || extras[0].tools.length > 32) throw new Error('ACP_BROKER_ADDITIONAL_TOOLS_DENIED');
  const definitions = extras[0].tools;
  if (definitions.some(tool => !record(tool) || tool.type !== 'namespace' || !/^[a-zA-Z0-9_-]{1,128}$/.test(String(tool.name))
    || !Array.isArray(tool.tools) || tool.tools.length > 32 || tool.tools.some(child => !record(child)
      || child.type !== undefined && !['function','custom'].includes(String(child.type))))) throw new Error('ACP_BROKER_TOOLS_DENIED');
  return definitions;
}

function parseRequest(body: string, policy: ModelBrokerPolicy, maxOutputTokens: number, modelId: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(body); } catch { throw new Error('ACP_BROKER_JSON_INVALID'); }
  if (!record(value)) throw new Error('ACP_BROKER_JSON_SHAPE_INVALID');
  const maxResponseBytes = policy.mode === 'native-tools' ? maxVendorResponseBytes : echoMaxResponseBytes;
  const protocol: ModelBrokerProtocol = policy.mode === 'native-tools' ? policy.protocol ?? 'responses' : 'responses';

  if (protocol === 'chat-completions') {
    const fields = new Set(['model', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls',
      'stream', 'stream_options', 'store', 'max_tokens', 'max_completion_tokens', 'temperature',
      'top_p', 'reasoning_effort', 'thinking', 'prompt_cache_key', 'user']);
    if (Object.keys(value).some((key) => !fields.has(key))) throw new Error('ACP_BROKER_UNKNOWN_FIELDS_DENIED');
    if (value.model !== modelId) throw new Error('ACP_BROKER_MODEL_DENIED');
    if (!Array.isArray(value.messages) || value.messages.length === 0) throw new Error('ACP_BROKER_INPUT_INVALID');
    if (value.stream !== undefined && typeof value.stream !== 'boolean') throw new Error('ACP_BROKER_STREAM_INVALID');
    if (hasRemoteInput(value.messages)) throw new Error('ACP_BROKER_REMOTE_INPUT_DENIED');
    const requestedMax = value.max_completion_tokens ?? value.max_tokens;
    if (requestedMax !== undefined && (!count(requestedMax) || requestedMax < 1 || requestedMax > maxOutputTokens)) {
      throw new Error('ACP_BROKER_OUTPUT_LIMIT_DENIED');
    }
    const definitions = modelRequestToolDefinitions(value, 'chat-completions');
    if (policy.mode === 'native-tools' && definitions.some(tool => !policy.toolDefinitionHashes.includes(modelToolDefinitionHash(tool)))) {
      throw new Error('ACP_BROKER_TOOL_SCHEMA_DENIED');
    }
    const normalized: Record<string, unknown> = {
      ...value,
      model: modelId,
      ...(requestedMax === undefined ? { max_tokens: maxOutputTokens } : {}),
    };
    if (normalized.store === true) normalized.store = false;
    if (normalized.stream === true) {
      normalized.stream_options = {
        ...(record(normalized.stream_options) ? normalized.stream_options : {}),
        include_usage: true,
      };
    }
    return normalized;
  }

  const fields = new Set(['model', 'instructions', 'input', 'tools', 'tool_choice', 'parallel_tool_calls',
    'reasoning', 'text', 'stream', 'store', 'max_output_tokens', 'prompt_cache_key', 'include', 'client_metadata']);
  if (Object.keys(value).some((key) => !fields.has(key))) throw new Error('ACP_BROKER_UNKNOWN_FIELDS_DENIED');
  if (value.include !== undefined && (!Array.isArray(value.include) || value.include.length > 1
    || value.include.length === 1 && value.include[0] !== 'reasoning.encrypted_content')) {
    throw new Error('ACP_BROKER_INCLUDE_DENIED');
  }
  if (value.client_metadata !== undefined && (!record(value.client_metadata)
    || Object.keys(value.client_metadata).length > 32
    || Object.values(value.client_metadata).some((item) => typeof item !== 'string' || item.length > 1024))) {
    throw new Error('ACP_BROKER_CLIENT_METADATA_INVALID');
  }
  if (value.model !== modelId) throw new Error('ACP_BROKER_MODEL_DENIED');
  if (!Array.isArray(value.input) && typeof value.input !== 'string') throw new Error('ACP_BROKER_INPUT_INVALID');
  if (value.stream !== undefined && typeof value.stream !== 'boolean') throw new Error('ACP_BROKER_STREAM_INVALID');
  if (hasRemoteInput(value.input)) throw new Error('ACP_BROKER_REMOTE_INPUT_DENIED');
  if (value.max_output_tokens !== undefined && (!count(value.max_output_tokens) || value.max_output_tokens < 1
    || value.max_output_tokens > maxOutputTokens)) throw new Error('ACP_BROKER_OUTPUT_LIMIT_DENIED');
  const definitions = modelRequestToolDefinitions(value, protocol);
  if (policy.mode === 'native-tools' && definitions.some(tool => !policy.toolDefinitionHashes.includes(modelToolDefinitionHash(tool)))) {
    throw new Error('ACP_BROKER_TOOL_SCHEMA_DENIED');
  }
  // The child chooses no upstream, headers, persisted server conversation or
  // provider-side web/computer/MCP tools. Its API is one fixed text model.
  const { client_metadata: _discardedClientMetadata, ...accepted } = value;
  return { ...accepted, model: modelId, tool_choice: policy.mode === 'echo' ? 'none' : 'auto',
    parallel_tool_calls: false, max_output_tokens: value.max_output_tokens ?? maxOutputTokens, store: false };
}

function finalUsage(
  body: string,
  contentType: string,
  route: '/v1/responses' | '/v1/chat/completions',
  rates?: ConfiguredModelRates,
): Pick<ModelBrokerReceipt,
  'costUsd' | 'balanceCostUsd' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'usageSource' | 'finishReason' | 'incompleteReason'>
  & { successful: boolean; usageComplete: boolean } {
  try {
    const parsed = parseVendorUsage(Buffer.from(body, 'utf8'), contentType, { route, rates });
    return {
      successful: true,
      usageComplete: true,
      costUsd: parsed.costUsd,
      balanceCostUsd: parsed.balanceCostUsd ?? undefined,
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      cacheReadTokens: parsed.cacheReadTokens,
      usageSource: parsed.costSource,
      ...(parsed.finishReason ? { finishReason: parsed.finishReason } : {}),
      ...(parsed.incompleteReason ? { incompleteReason: parsed.incompleteReason } : {}),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : '';
    if (msg === 'EGRESS_VENDOR_INCOMPLETE') throw new Error('ACP_BROKER_VENDOR_INCOMPLETE');
    throw new Error('ACP_BROKER_USAGE_UNKNOWN');
  }
}

export async function startModelResponseBroker(options: {
  policy?: ModelBrokerPolicy;
  /** Private parent directory (0700). Only this socket is mounted into the agent. */
  unixSocketPath?: string;
  apiKey: string;
  sessionId: string;
  providerId?: string;
  modelId?: string;
  upstreamBaseUrl?: string;
  configuredRates?: ConfiguredModelRates;
  /** Atomically persist an exclusive session claim. It must survive process shutdown. */
  claimSession(): Promise<void>;
  /** Persist each intent before the vendor request, and its trusted receipt afterwards. */
  recordReceipt(receipt: ModelBrokerReceipt): Promise<void>;
  /** Existing history is never discarded or automatically replayed by this preflight broker. */
  readReceipts(): Promise<readonly ModelBrokerReceipt[]>;
  /** Synchronous durable wrapper CAS, immediately before the only supplier fetch. */
  markDispatched?(): void;
  fetchImpl?: typeof fetch;
  maxRequests?: number;
  budgetUsd?: number;
  timeoutMs?: number;
  maxRequestBytes?: number;
  maxOutputTokens?: number;
  requestReserveUsd?: number;
  /** Pi only: the local capability broker forwards to a leased gateway and settles from its durable ledger. */
  gateway?: { inferenceUrl: string; inferenceModel: string; leaseHeader: 'x-bf-eh-x-crewos-lease' | 'x-crewos-lease';
    leaseToken: string; receipt(ordinal: number): Promise<EgressReceipt | undefined> };
}): Promise<ModelResponseBroker> {
  const policy = options.policy ?? { mode: 'echo' };
  const maxResponseBytes = policy.mode === 'native-tools' ? maxVendorResponseBytes : echoMaxResponseBytes;
  const protocol: ModelBrokerProtocol = policy.mode === 'native-tools' ? policy.protocol ?? 'responses' : 'responses';
  const routePath: '/v1/responses' | '/v1/chat/completions' = protocol === 'chat-completions'
    ? '/v1/chat/completions' : '/v1/responses';
  const providerId = options.providerId ?? defaultProviderId;
  const modelId = options.modelId ?? defaultModelId;
  const isPiProtocol = protocol === 'pi-responses' || protocol === 'chat-completions';

  if (!['echo','native-tools'].includes(policy.mode)
    || !['responses','codex-responses-lite','pi-responses','chat-completions'].includes(protocol)
    || !/^[a-z][a-z0-9-]*$/.test(providerId) || !isValidModelName(modelId)) {
    throw new Error('ACP_BROKER_POLICY_INVALID');
  }
  if (policy.mode === 'native-tools' && isPiProtocol && options.budgetUsd === undefined) {
    throw new Error('ACP_BROKER_CONFIG_INVALID');
  }
  const maxRequests = options.maxRequests ?? (policy.mode === 'echo' ? 1 : NATIVE_MAX_REQUESTS);
  const budgetUsd = options.budgetUsd ?? (policy.mode === 'echo' ? .03 : .3);
  const timeoutMs = options.timeoutMs ?? (policy.mode === 'echo' ? 30_000 : 180_000);
  const maxBodyBytes = options.maxRequestBytes ?? (policy.mode === 'echo' ? 16 * 1024 : 64 * 1024);
  const maxOutputTokens = options.maxOutputTokens ?? (policy.mode === 'echo' ? 512 : 4096);
  const reserveFloor = policy.mode === 'native-tools' && isPiProtocol
    ? Math.ceil((maxBodyBytes * .2 + maxOutputTokens * .75) * 1_000) / 1_000_000_000
    : maxBodyBytes * .5 / 1_000_000 + maxOutputTokens * .75 / 1_000_000;
  const requestReserveUsd = options.requestReserveUsd ?? (policy.mode === 'echo' ? .01 : Math.ceil(reserveFloor * 1e9) / 1e9);
  if (!options.apiKey.trim() || !/^[A-Za-z0-9_-]{1,120}$/.test(options.sessionId)
    || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > (policy.mode === 'echo' ? 1 : NATIVE_MAX_REQUESTS)
    || !amount(budgetUsd) || budgetUsd <= 0 || budgetUsd > (policy.mode === 'native-tools' && isPiProtocol ? 5 : policy.mode === 'echo' ? .03 : .3)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > (policy.mode === 'echo' ? 30_000 : 180_000)
    || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > (policy.mode === 'echo' ? echoMaxBodyBytes : nativeMaxBodyBytes)
    || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > (policy.mode === 'echo' ? 512 : 8192)
    || policy.mode === 'echo' && maxOutputTokens !== 512
    || !amount(requestReserveUsd) || requestReserveUsd > budgetUsd
    || requestReserveUsd + 1e-12 < reserveFloor) {
    throw new Error('ACP_BROKER_CONFIG_INVALID');
  }
  if (policy.mode === 'native-tools' && (!policy.toolDefinitionHashes.length
    || policy.toolDefinitionHashes.length > 32 || policy.toolDefinitionHashes.some(hash => !/^[a-f0-9]{64}$/.test(hash)))) {
    throw new Error('ACP_BROKER_POLICY_INVALID');
  }
  const expectedGatewayModel = options.gateway?.leaseHeader === 'x-crewos-lease'
    ? modelId : `${providerId}/${modelId}`;
  if (options.gateway && (policy.mode !== 'native-tools' || !isPiProtocol
    || !approvedGatewayUrl(options.gateway.inferenceUrl, routePath)
    || options.gateway.inferenceModel !== expectedGatewayModel
    || !/^[a-f0-9]{64}$/.test(options.gateway.leaseToken))) {
    throw new Error('ACP_BROKER_CONFIG_INVALID');
  }
  if (options.unixSocketPath) {
    const parent = await realpath(path.dirname(options.unixSocketPath));
    const info = await lstat(parent);
    if (!path.isAbsolute(options.unixSocketPath) || parent !== path.dirname(options.unixSocketPath)
      || !info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) {
      throw new Error('ACP_BROKER_SOCKET_PARENT_UNSAFE');
    }
  }
  await options.claimSession();
  if ((await options.readReceipts()).length) throw new Error('ACP_BROKER_SESSION_HAS_HISTORY');
  const upstreamUrl = resolveOpenAiEndpoint(options.upstreamBaseUrl ?? defaultUpstreamBase, routePath);
  const capability = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${capability}`);
  let attempted = 0;
  let completed = 0;
  let unknown = 0;
  let costUsd = 0;
  let busy = false;
  let terminalFailure = false;
  let closing = false;
  let port = 4013;
  let lastRejection: string | undefined;
  let rejectedBodyBytes: number | undefined;
  let firstRejection: string | undefined;
  let firstRejectedBodyBytes: number | undefined;
  const deny = (res: ServerResponse, status: number, code: string) => {
    if (!firstRejection) {
      firstRejection = code;
      if (code === 'ACP_BROKER_BODY_TOO_LARGE') firstRejectedBodyBytes = rejectedBodyBytes;
    }
    lastRejection = code;
    if (code !== 'ACP_BROKER_BODY_TOO_LARGE') rejectedBodyBytes = undefined;
    reject(res, status, code);
  };
  const active = new Set<AbortController>();
  const handlers = new Set<Promise<void>>();
  const server = http.createServer((req, res) => {
    const work = handle(req, res); handlers.add(work);
    void work.finally(() => handlers.delete(work)).catch(() => undefined);
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      deny(res, 401, 'ACP_BROKER_CAPABILITY_INVALID'); return;
    }
    const routeAllowed = req.url === routePath
      || req.url === `http://127.0.0.1:${port}${routePath}`;
    if (req.method !== 'POST' || !routeAllowed || req.headers.host !== `127.0.0.1:${port}`
      || req.headers.origin || req.headers['content-type']?.split(';')[0] !== 'application/json') {
      deny(res, 403, 'ACP_BROKER_ROUTE_DENIED'); return;
    }
    if (closing || busy || unknown || terminalFailure || costUsd + requestReserveUsd > budgetUsd + 1e-12) {
      deny(res, 409, 'ACP_BROKER_ATTEMPT_BLOCKED'); return;
    }
    if (attempted >= maxRequests) { deny(res, 409, 'ACP_BROKER_REQUEST_LIMIT'); return; }
    busy = true;
    let intent: ModelBrokerReceipt | undefined;
    let sent = false;
    let receiptCompleted = false;
    let knownUsage: Pick<ModelBrokerReceipt, 'costUsd' | 'balanceCostUsd' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'usageSource' | 'finishReason' | 'incompleteReason'> | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    controller.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      if (!req.complete) req.destroy();
    }, { once: true });
    active.add(controller);
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > maxBodyBytes) {
          // Record only bytes actually received. Content-Length is untrusted,
          // and the bounded snapshot must not retain a very large declaration.
          rejectedBodyBytes = Math.min(size, nativeMaxBodyBytes + 1);
          throw new Error('ACP_BROKER_BODY_TOO_LARGE');
        }
        chunks.push(bytes);
      }
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
      catch { throw new Error('ACP_BROKER_UTF8_INVALID'); }
      const request = parseRequest(text, policy, maxOutputTokens, modelId);
      const encodedRequest = JSON.stringify(options.gateway
        ? { ...request, model: options.gateway.inferenceModel } : request);
      if (Buffer.byteLength(encodedRequest) > maxBodyBytes) {
        rejectedBodyBytes = Math.min(size, nativeMaxBodyBytes + 1);
        throw new Error('ACP_BROKER_BODY_TOO_LARGE');
      }
      intent = { requestId: randomUUID(), ordinal: attempted + 1, status: 'started', provider: providerId, model: modelId,
        inputTokenSemantics: 'provider-inclusive-input' };
      await abortable(options.recordReceipt(intent), controller.signal);
      attempted++;
      controller.signal.throwIfAborted();
      options.markDispatched?.();
      sent = true;
      const baseHeaders: Record<string, string> = {
        authorization: `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
        'user-agent': 'CrewOS-ACP/0.2.0',
        ...(providerId === 'opencode-go' ? { 'x-opencode-session': options.sessionId } : {}),
        ...(options.gateway ? { [options.gateway.leaseHeader]: options.gateway.leaseToken } : {}),
        ...(policy.mode === 'native-tools' && protocol === 'codex-responses-lite'
          ? { 'x-openai-internal-codex-responses-lite': 'true' } : {}),
      };
      const response = await (options.fetchImpl ?? fetch)(options.gateway?.inferenceUrl ?? upstreamUrl, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: baseHeaders,
        body: encodedRequest,
      });
      if (!response.body) throw new Error('ACP_BROKER_VENDOR_FAILED');
      const payload: Uint8Array[] = [];
      let responseSize = 0;
      for await (const chunk of response.body) {
        responseSize += chunk.length;
        if (responseSize > maxResponseBytes) throw new Error('ACP_BROKER_RESPONSE_TOO_LARGE');
        payload.push(chunk);
      }
      const body = Buffer.concat(payload).toString('utf8');
      const contentType = response.headers.get('content-type') ?? 'application/json';
      const ledger = options.gateway ? await options.gateway.receipt(intent.ordinal) : undefined;
      if (options.gateway && ledger?.status !== 'completed') throw new Error('ACP_BROKER_GATEWAY_UNKNOWN');
      if (!response.ok && !options.gateway) throw new Error('ACP_BROKER_VENDOR_FAILED');
      const { successful, usageComplete, ...usage } = options.gateway
        ? { successful: response.ok && !ledger!.errorCode, usageComplete: true,
          costUsd: ledger!.costUsd!, balanceCostUsd: ledger!.balanceCostUsd ?? undefined,
          inputTokens: ledger!.inputTokens!, outputTokens: ledger!.outputTokens!,
          cacheReadTokens: ledger!.cacheReadTokens!,
          usageSource: (ledger!.costSource ?? 'vendor_receipt') as ModelBrokerUsageSource,
          ...(ledger!.finishReason ? { finishReason: ledger!.finishReason } : {}),
          ...(ledger!.incompleteReason ? { incompleteReason: ledger!.incompleteReason } : {}) }
        : finalUsage(body, contentType, routePath, options.configuredRates);
      knownUsage = usage;
      costUsd += usage.costUsd ?? 0;
      const breach = costUsd > budgetUsd + 1e-12 || (usage.outputTokens ?? 0) > maxOutputTokens;
      await abortable(options.recordReceipt({ ...intent, ...usage,
        usageSource: usage.usageSource ?? 'vendor_receipt', usageComplete,
        ...(ledger ? { ledgerRequestId: ledger.requestId, ledgerRawSha256: ledger.rawSha256! } : {}),
        status: usageComplete ? 'completed' : 'unknown',
        ...!usageComplete ? { errorCode:'ACP_BROKER_USAGE_UNKNOWN' } : breach ? { errorCode: 'ACP_BROKER_VENDOR_LIMIT_BREACH' }
          : successful ? {} : { errorCode: 'ACP_BROKER_VENDOR_INCOMPLETE' } }), controller.signal);
      receiptCompleted = true;
      if (usageComplete) completed++; else { unknown++; terminalFailure = true; throw new Error('ACP_BROKER_USAGE_UNKNOWN'); }
      if (breach) {
        terminalFailure = true;
        throw new Error('ACP_BROKER_VENDOR_LIMIT_BREACH');
      }
      if (!successful) { terminalFailure = true; throw new Error('ACP_BROKER_VENDOR_INCOMPLETE'); }
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(body);
    } catch (error) {
      const code = error instanceof Error && /^ACP_BROKER_[A-Z_]+$/.test(error.message)
        ? error.message : 'ACP_BROKER_REQUEST_INTERRUPTED';
      if (intent && !receiptCompleted) {
        let ledger: EgressReceipt | undefined;
        if (options.gateway) ledger = await options.gateway.receipt(intent.ordinal).catch(() => undefined);
        if (ledger?.status === 'completed') {
          const usage = { costUsd: ledger.costUsd!, balanceCostUsd: ledger.balanceCostUsd ?? undefined,
            inputTokens: ledger.inputTokens!, outputTokens: ledger.outputTokens!,
            cacheReadTokens: ledger.cacheReadTokens!,
            usageSource: (ledger.costSource ?? 'vendor_receipt') as ModelBrokerUsageSource,
            ...(ledger.finishReason ? { finishReason: ledger.finishReason } : {}),
            ...(ledger.incompleteReason ? { incompleteReason: ledger.incompleteReason } : {}) };
          costUsd += usage.costUsd;
          knownUsage = usage;
          await options.recordReceipt({ ...intent, ...usage, status: 'completed',
            usageComplete: true, ledgerRequestId: ledger.requestId,
            ledgerRawSha256: ledger.rawSha256!, errorCode: code }).then(() => { receiptCompleted = true; completed++; })
            .catch(() => { unknown++; });
        } else {
          unknown++;
          await options.recordReceipt({ ...intent, ...knownUsage, status: 'unknown', errorCode: code })
            .catch(() => {});
        }
        terminalFailure = true;
      }
      deny(res, sent ? 502 : 400, code);
    } finally {
      clearTimeout(timer); active.delete(controller); busy = false;
    }
  };
  server.on('connect', (_req, socket) => socket.destroy());
  await new Promise<void>((resolve, rejectListen) => {
    server.once('error', rejectListen);
    if (options.unixSocketPath) server.listen(options.unixSocketPath, resolve);
    else server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address) throw new Error('ACP_BROKER_LISTEN_FAILED');
  if (options.unixSocketPath) {
    // A rootless non-root container UID maps to a subordinate host UID. The
    // exact socket may be connected there, while its 0700 host parent stays private.
    await chmod(options.unixSocketPath, 0o666);
  } else if (typeof address !== 'string') port = address.port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, capability,
    canDispatch: () => !closing && !busy && !unknown && !terminalFailure && attempted < maxRequests
      && costUsd + requestReserveUsd <= budgetUsd + 1e-12,
    snapshot: () => ({ attempted, completed, unknown, costUsd, ...lastRejection ? { lastRejection } : {},
      ...firstRejection === undefined ? {} : { firstRejection },
      ...firstRejectedBodyBytes === undefined ? {} : { firstRejectedBodyBytes },
      ...rejectedBodyBytes === undefined ? {} : { rejectedBodyBytes } }),
    close: async () => {
      closing = true;
      for (const controller of active) controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.allSettled([...handlers]);
    } };
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(new Error('ACP_BROKER_REQUEST_INTERRUPTED'));
    // The work promise may already be running. Always install a rejection
    // handler even when cancellation won the race before this call.
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
    if (signal.aborted) { aborted(); return; }
    signal.addEventListener('abort', aborted, { once: true });
  });
}

/** Trusted parent-only helper. Claims are intentionally never auto-released. */
export async function claimModelBrokerSession(claimPath: string): Promise<void> {
  let handle;
  try { handle = await open(claimPath, 'wx', 0o600); }
  catch { throw new Error('ACP_BROKER_SESSION_ALREADY_CLAIMED'); }
  try {
    await handle.writeFile('CrewOS bounded ACP campaign claimed\n');
    await handle.sync();
  } finally { await handle.close(); }
}
