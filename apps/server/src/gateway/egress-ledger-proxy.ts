import { createHash, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { EgressLeaseStore, type EgressReceipt, type FinalReceipt, type LeaseApplication } from './egress-lease-store.js';

const productionUpstream = 'https://opencode.ai/inference/go/openai';
const maxResponseBytes = 8 * 1024 * 1024;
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

/** Exactly one completed Responses result is required, including for SSE. */
export function parseVendorUsage(bytes: Uint8Array, contentType: string): {
  costUsd: number; balanceCostUsd: number | null; inputTokens: number; outputTokens: number;
  cacheReadTokens: number; rawSha256: string;
} {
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
        if (event.type !== 'response.completed') throw new Error('EGRESS_VENDOR_INCOMPLETE');
        response = event.response;
      }
    }
    if (terminalCount !== 1) throw new Error('EGRESS_VENDOR_INCOMPLETE');
  } else {
    try { response = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { throw new Error('EGRESS_VENDOR_JSON_INVALID'); }
  }
  if (!object(response) || response.status !== 'completed' || !object(response.usage))
    throw new Error('EGRESS_VENDOR_INCOMPLETE');
  const usage = response.usage;
  const vendor = object(usage.opencode) ? usage.opencode : undefined;
  const details = object(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  if (!amount(vendor?.list_cost) || !count(usage.input_tokens) || !count(usage.output_tokens)
    || !count(details?.cached_tokens) || details.cached_tokens > usage.input_tokens)
    throw new Error('EGRESS_USAGE_UNKNOWN');
  return { costUsd: vendor.list_cost, balanceCostUsd: amount(usage.cost) ? usage.cost : null,
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
    cacheReadTokens: details.cached_tokens, rawSha256: sha(bytes) };
}

export interface EgressProxyOptions {
  store: EgressLeaseStore;
  apiKey: string;
  internalToken: string;
  adminToken: string;
  upstreamBaseUrl?: string;
  fetchImpl?: typeof fetch;
  host?: string;
  port?: number;
  timeoutMs?: number;
}
export async function startEgressLedgerProxy(options: EgressProxyOptions): Promise<{
  baseUrl: string; close(): Promise<void>;
}> {
  const { store } = options;
  const base = options.upstreamBaseUrl ?? productionUpstream;
  if (!options.apiKey || options.internalToken.length < 24 || options.adminToken.length < 24
    || options.internalToken === options.adminToken || options.apiKey === options.internalToken
    || !/^https:\/\//.test(base) && !(options.fetchImpl && /^http:\/\//.test(base))
      && !(process.env.NODE_ENV === 'test' && /^http:\/\//.test(base))
    || !Number.isSafeInteger(options.timeoutMs ?? 180_000) || (options.timeoutMs ?? 180_000) < 1)
    throw new Error('EGRESS_CONFIG_INVALID');
  const upstream = `${base.replace(/\/$/, '')}/v1/responses`;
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
    if (req.method !== 'POST' || req.url !== '/v1/responses' || fatal) {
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
      if (!lease.allowedModels.includes(String(request.model))
        || request.max_output_tokens !== undefined && (!count(request.max_output_tokens)
          || request.max_output_tokens < 1 || request.max_output_tokens > lease.maxOutputTokens))
        throw new Error('EGRESS_MODEL_OR_OUTPUT_DENIED');
      if (hasRemoteInput(request.input)) throw new Error('EGRESS_REMOTE_INPUT_DENIED');
      if (request.tools !== undefined && (!Array.isArray(request.tools)
        || request.tools.some(tool => !object(tool) || !['function', 'custom'].includes(String(tool.type)))))
        throw new Error('EGRESS_PROVIDER_TOOL_DENIED');
      request.max_output_tokens ??= lease.maxOutputTokens;
      request.store = false;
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
      // No retry loop and no redirects. This is the single physical supplier dispatch.
      const vendor = await (options.fetchImpl ?? fetch)(upstream, { method: 'POST', redirect: 'error',
        signal: controller.signal, headers: { authorization: `Bearer ${options.apiKey}`,
          'content-type': 'application/json', 'user-agent': 'CrewOS-Egress/0.2.0' }, body: new Uint8Array(requestBody) });
      if (!vendor.ok || !vendor.body) throw new Error('EGRESS_VENDOR_FAILED');
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of vendor.body) {
        size += chunk.length;
        if (size > maxResponseBytes) throw new Error('EGRESS_RESPONSE_TOO_LARGE');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      rawSha256 = sha(bytes);
      const contentType = vendor.headers.get('content-type') ?? 'application/json';
      const usage = parseVendorUsage(bytes, contentType);
      const breach = usage.costUsd + lease.spentUsd > lease.budgetUsd + 1e-12
        || usage.outputTokens > lease.maxOutputTokens;
      const final: FinalReceipt = { status: 'completed', costUsd: usage.costUsd,
        balanceCostUsd: usage.balanceCostUsd, inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens,
        rawSha256: usage.rawSha256, errorCode: breach ? 'EGRESS_VENDOR_LIMIT_BREACH' : null };
      store.finalizeReceipt(intent.requestId, final); // FULL-synchronous commit before client bytes.
      if (breach) { store.lockLease(lease.id, 'EGRESS_VENDOR_LIMIT_BREACH'); throw new Error('EGRESS_VENDOR_LIMIT_BREACH'); }
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(bytes);
    } catch (error) {
      const code = error instanceof Error && /^EGRESS_[A-Z_]+$/.test(error.message)
        ? error.message : 'EGRESS_VENDOR_INTERRUPTED';
      try {
        if (store.getReceipt(intent.requestId)?.status === 'started') store.finalizeReceipt(intent.requestId,
          { status: 'unknown', costUsd: null, balanceCostUsd: null, inputTokens: null, outputTokens: null,
            cacheReadTokens: null, rawSha256, errorCode: code });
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
  const proxy = await startEgressLedgerProxy({ store, apiKey: process.env.OPENCODE_GO_API_KEY ?? '',
    internalToken: process.env.CREWOS_EGRESS_INTERNAL_TOKEN ?? '',
    adminToken: process.env.CREWOS_EGRESS_ADMIN_TOKEN ?? '', upstreamBaseUrl: testUpstream,
    host: '0.0.0.0', port: 8081 });
  process.on('SIGTERM', () => { void proxy.close().finally(() => { store.close(); process.exit(0); }); });
}
