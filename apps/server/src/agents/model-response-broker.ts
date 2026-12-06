import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { EgressReceipt } from '../gateway/egress-lease-store.js';

/** Parent-owned Responses relay shared by managed external runtimes.
 * Existing ACP_BROKER wire errors, claim contents and user-agent stay fixed for
 * compatibility with durable attempts and the current ACP client. */
export type ModelBrokerPolicy = { mode: 'echo' } | {
  mode: 'native-tools';
  protocol?: 'responses' | 'codex-responses-lite' | 'pi-responses';
  /** SHA-256 of canonical exact tool definitions, reviewed for the pinned agent. */
  toolDefinitionHashes: readonly string[];
};
export function modelToolDefinitionHash(value: unknown): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : record(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

const upstream = 'https://opencode.ai/inference/go/openai/v1/responses';
const model = 'gpt-6-luna';
const echoMaxBodyBytes = 57 * 1024;
const nativeMaxBodyBytes = 256 * 1024;
const maxResponseBytes = 1024 * 1024;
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
  usageSource?: 'vendor_list_cost';
  provider?: 'opencode-go';
  model?: 'gpt-6-luna';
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
function approvedGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && !!url.port && url.pathname === '/v1/responses'
      && !url.username && !url.password && !url.search && !url.hash
      && (['gateway', 'model-ledger-egress', '127.0.0.1', 'localhost'].includes(url.hostname)
        || /^10\.(?:\d{1,3}\.){2}\d{1,3}$/.test(url.hostname)
        || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(url.hostname)
        || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(url.hostname));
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
export function modelRequestToolDefinitions(value: Record<string,unknown>, protocol: 'responses'|'codex-responses-lite'|'pi-responses'): unknown[] {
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
    if (value.tools !== undefined || extras.length !== 1 || !Array.isArray(value.input)
      || value.input[0] !== extras[0] || !record(extras[0]) || !Array.isArray(extras[0].tools)
      || Object.keys(extras[0]).some(k => !['type', 'role', 'tools'].includes(k))
      || extras[0].role !== 'developer' || extras[0].tools.length > 32
      || extras[0].tools.some(tool => !record(tool) || tool.type !== 'function'
        || !/^[a-zA-Z0-9_-]{1,128}$/.test(String(tool.name)))) {
      throw new Error('ACP_BROKER_ADDITIONAL_TOOLS_DENIED');
    }
    return extras[0].tools;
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

function parseRequest(body: string, policy: ModelBrokerPolicy, maxOutputTokens: number): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(body); } catch { throw new Error('ACP_BROKER_JSON_INVALID'); }
  const fields = new Set(['model', 'instructions', 'input', 'tools', 'tool_choice', 'parallel_tool_calls',
    'reasoning', 'text', 'stream', 'store', 'max_output_tokens', 'prompt_cache_key', 'include', 'client_metadata']);
  if (!record(value)) throw new Error('ACP_BROKER_JSON_SHAPE_INVALID');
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
  if (value.model !== model) throw new Error('ACP_BROKER_MODEL_DENIED');
  if (!Array.isArray(value.input) && typeof value.input !== 'string') throw new Error('ACP_BROKER_INPUT_INVALID');
  if (value.stream !== undefined && typeof value.stream !== 'boolean') throw new Error('ACP_BROKER_STREAM_INVALID');
  if (hasRemoteInput(value.input)) throw new Error('ACP_BROKER_REMOTE_INPUT_DENIED');
  if (value.max_output_tokens !== undefined && (!count(value.max_output_tokens) || value.max_output_tokens < 1
    || value.max_output_tokens > maxOutputTokens)) throw new Error('ACP_BROKER_OUTPUT_LIMIT_DENIED');
  const definitions = modelRequestToolDefinitions(value, policy.mode === 'native-tools' ? policy.protocol ?? 'responses' : 'responses');
  if (policy.mode === 'native-tools' && definitions.some(tool => !policy.toolDefinitionHashes.includes(modelToolDefinitionHash(tool)))) {
    throw new Error('ACP_BROKER_TOOL_SCHEMA_DENIED');
  }
  // The child chooses no upstream, headers, persisted server conversation or
  // provider-side web/computer/MCP tools. Its API is one fixed text model.
  const { client_metadata: _discardedClientMetadata, ...accepted } = value;
  return { ...accepted, model, tool_choice: policy.mode === 'echo' ? 'none' : 'auto',
    parallel_tool_calls: false, max_output_tokens: value.max_output_tokens ?? maxOutputTokens, store: false };
}

function finalUsage(body: string, contentType: string): Pick<ModelBrokerReceipt,
  'costUsd' | 'balanceCostUsd' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens'> & { successful: boolean; usageComplete: boolean } {
  let response: unknown;
  let successful = true;
  if (contentType.includes('text/event-stream')) {
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      let event: unknown;
      try { event = JSON.parse(line.slice(5).trim()); } catch { continue; }
      if (record(event) && ['response.completed', 'response.incomplete', 'response.failed'].includes(String(event.type))) {
        if (response !== undefined) throw new Error('ACP_BROKER_USAGE_DUPLICATED');
        response = event.response;
        successful = event.type === 'response.completed';
      }
    }
  } else {
    try { response = JSON.parse(body); } catch { /* unknown result */ }
  }
  if (!record(response) || !record(response.usage)) throw new Error('ACP_BROKER_USAGE_UNKNOWN');
  const usage = response.usage;
  const vendor = record(usage.opencode) ? usage.opencode : undefined;
  // This broker has one fixed Go route. usage.cost is balance charge and may
  // be zero under included credits; only the vendor's list_cost is the charge authority.
  const costUsd = amount(vendor?.list_cost) ? vendor.list_cost : undefined;
  if (costUsd === undefined) throw new Error('ACP_BROKER_USAGE_UNKNOWN');
  const details = record(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const usageComplete = count(usage.input_tokens) && count(usage.output_tokens)
    && count(details?.cached_tokens) && details.cached_tokens <= usage.input_tokens;
  if (response.status !== undefined && response.status !== 'completed') successful = false;
  return { successful, usageComplete, costUsd, balanceCostUsd: amount(usage.cost) ? usage.cost : undefined,
    inputTokens: count(usage.input_tokens) ? usage.input_tokens : undefined,
    outputTokens: count(usage.output_tokens) ? usage.output_tokens : undefined,
    cacheReadTokens: count(details?.cached_tokens) ? details.cached_tokens : undefined };
}

export async function startModelResponseBroker(options: {
  policy?: ModelBrokerPolicy;
  /** Private parent directory (0700). Only this socket is mounted into the agent. */
  unixSocketPath?: string;
  apiKey: string;
  sessionId: string;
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
  if (!['echo','native-tools'].includes(policy.mode) || policy.mode==='native-tools'
    && policy.protocol!==undefined && !['responses','codex-responses-lite','pi-responses'].includes(policy.protocol)) throw new Error('ACP_BROKER_POLICY_INVALID');
  if (policy.mode === 'native-tools' && policy.protocol === 'pi-responses' && options.budgetUsd === undefined) {
    throw new Error('ACP_BROKER_CONFIG_INVALID');
  }
  const maxRequests = options.maxRequests ?? (policy.mode === 'echo' ? 1 : NATIVE_MAX_REQUESTS);
  const budgetUsd = options.budgetUsd ?? (policy.mode === 'echo' ? .03 : .3);
  const timeoutMs = options.timeoutMs ?? (policy.mode === 'echo' ? 30_000 : 180_000);
  const maxBodyBytes = options.maxRequestBytes ?? (policy.mode === 'echo' ? 16 * 1024 : 64 * 1024);
  const maxOutputTokens = options.maxOutputTokens ?? (policy.mode === 'echo' ? 512 : 4096);
  const reserveFloor = policy.mode === 'native-tools' && policy.protocol === 'pi-responses'
    ? Math.ceil((maxBodyBytes * .2 + maxOutputTokens * .75) * 1_000) / 1_000_000_000
    : maxBodyBytes * .5 / 1_000_000 + maxOutputTokens * .75 / 1_000_000;
  const requestReserveUsd = options.requestReserveUsd ?? (policy.mode === 'echo' ? .01 : Math.ceil(reserveFloor * 1e9) / 1e9);
  if (!options.apiKey.trim() || !/^[A-Za-z0-9_-]{1,120}$/.test(options.sessionId)
    || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > (policy.mode === 'echo' ? 1 : NATIVE_MAX_REQUESTS)
    || !amount(budgetUsd) || budgetUsd <= 0 || budgetUsd > (policy.mode === 'native-tools' && policy.protocol === 'pi-responses' ? 5 : policy.mode === 'echo' ? .03 : .3)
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
  if (options.gateway && (policy.mode !== 'native-tools' || policy.protocol !== 'pi-responses'
    || !approvedGatewayUrl(options.gateway.inferenceUrl)
    || options.gateway.inferenceModel !== (options.gateway.leaseHeader === 'x-crewos-lease'
      ? 'gpt-6-luna' : 'opencode-go/gpt-6-luna')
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
    const routeAllowed = req.url === '/v1/responses'
      || req.url === `http://127.0.0.1:${port}/v1/responses`;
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
    let knownUsage: Pick<ModelBrokerReceipt, 'costUsd' | 'balanceCostUsd' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens'> | undefined;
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
      const request = parseRequest(text, policy, maxOutputTokens);
      const encodedRequest = JSON.stringify(options.gateway
        ? { ...request, model: options.gateway.inferenceModel } : request);
      if (Buffer.byteLength(encodedRequest) > maxBodyBytes) {
        rejectedBodyBytes = Math.min(size, nativeMaxBodyBytes + 1);
        throw new Error('ACP_BROKER_BODY_TOO_LARGE');
      }
      intent = { requestId: randomUUID(), ordinal: attempted + 1, status: 'started', provider:'opencode-go',model,
        inputTokenSemantics:'provider-inclusive-input' };
      await abortable(options.recordReceipt(intent), controller.signal);
      attempted++;
      controller.signal.throwIfAborted();
      options.markDispatched?.();
      sent = true;
      const response = await (options.fetchImpl ?? fetch)(options.gateway?.inferenceUrl ?? upstream, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json',
          'user-agent': 'CrewOS-ACP/0.2.0', 'x-opencode-session': options.sessionId,
          ...(options.gateway ? { [options.gateway.leaseHeader]: options.gateway.leaseToken } : {}) },
          ...(policy.mode === 'native-tools' && policy.protocol === 'codex-responses-lite'
            ? { headers: { authorization:`Bearer ${options.apiKey}`,'content-type':'application/json',
              'user-agent':'CrewOS-ACP/0.2.0','x-opencode-session':options.sessionId,'x-openai-internal-codex-responses-lite':'true' } } : {}),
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
          cacheReadTokens: ledger!.cacheReadTokens! }
        : finalUsage(body, contentType);
      knownUsage = usage;
      costUsd += usage.costUsd ?? 0;
      const breach = costUsd > budgetUsd || (usage.outputTokens ?? 0) > maxOutputTokens;
      await abortable(options.recordReceipt({ ...intent, ...usage, usageSource: 'vendor_list_cost', usageComplete,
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
            cacheReadTokens: ledger.cacheReadTokens! };
          costUsd += usage.costUsd;
          knownUsage = usage;
          await options.recordReceipt({ ...intent, ...usage, status: 'completed', usageSource: 'vendor_list_cost',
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
