import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { open } from 'node:fs/promises';

const upstream = 'https://opencode.ai/inference/go/openai/v1/responses';
const model = 'gpt-6-luna';
const hardMaxBodyBytes = 57 * 1024;
const maxResponseBytes = 1024 * 1024;

export interface AcpBrokerReceipt {
  requestId: string;
  ordinal: number;
  status: 'started' | 'completed' | 'unknown';
  costUsd?: number;
  balanceCostUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  errorCode?: string;
}
export interface AcpResponseBroker {
  baseUrl: string;
  capability: string;
  snapshot(): { attempted: number; completed: number; unknown: number; costUsd: number; lastRejection?: string; rejectedBodyBytes?: number };
  close(): Promise<void>;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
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
  if (['input_image', 'input_file'].includes(String(value.type))) return true;
  return Object.entries(value).some(([key, child]) =>
    ['url', 'image_url', 'file_url', 'file_id'].includes(key) || hasRemoteInput(child));
}
function parseRequest(body: string): Record<string, unknown> {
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
    || value.max_output_tokens > 512)) throw new Error('ACP_BROKER_OUTPUT_LIMIT_DENIED');
  if (value.tools !== undefined && (!Array.isArray(value.tools) || value.tools.length > 32
    || value.tools.some((tool) => !record(tool) || !['function', 'custom'].includes(String(tool.type))))) {
    throw new Error('ACP_BROKER_TOOLS_DENIED');
  }
  // The child chooses no upstream, headers, persisted server conversation or
  // provider-side web/computer/MCP tools. Its API is one fixed text model.
  const { client_metadata: _discardedClientMetadata, ...accepted } = value;
  return { ...accepted, model, tool_choice: 'none', parallel_tool_calls: false, max_output_tokens: value.max_output_tokens ?? 512, store: false };
}

function finalUsage(body: string, contentType: string): Pick<AcpBrokerReceipt,
  'costUsd' | 'balanceCostUsd' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens'> & { successful: boolean } {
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
  const costUsd = amount(vendor?.list_cost) ? vendor.list_cost : amount(usage.cost) ? usage.cost : undefined;
  if (costUsd === undefined || !count(usage.input_tokens) || !count(usage.output_tokens)) {
    throw new Error('ACP_BROKER_USAGE_UNKNOWN');
  }
  const details = record(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  if (response.status !== undefined && response.status !== 'completed') successful = false;
  return { successful, costUsd, balanceCostUsd: amount(usage.cost) ? usage.cost : undefined,
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
    cacheReadTokens: count(details?.cached_tokens) ? details.cached_tokens : undefined };
}

export async function startAcpResponseBroker(options: {
  apiKey: string;
  sessionId: string;
  /** Atomically persist an exclusive session claim. It must survive process shutdown. */
  claimSession(): Promise<void>;
  /** Persist each intent before the vendor request, and its trusted receipt afterwards. */
  recordReceipt(receipt: AcpBrokerReceipt): Promise<void>;
  /** Existing history is never discarded or automatically replayed by this preflight broker. */
  readReceipts(): Promise<readonly AcpBrokerReceipt[]>;
  fetchImpl?: typeof fetch;
  maxRequests?: number;
  budgetUsd?: number;
  timeoutMs?: number;
  maxRequestBytes?: number;
  requestReserveUsd?: number;
}): Promise<AcpResponseBroker> {
  const maxRequests = options.maxRequests ?? 3;
  const budgetUsd = options.budgetUsd ?? .03;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBodyBytes = options.maxRequestBytes ?? 16 * 1024;
  const requestReserveUsd = options.requestReserveUsd ?? .01;
  if (!options.apiKey.trim() || !/^[A-Za-z0-9_-]{1,120}$/.test(options.sessionId)
    || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 3
    || !amount(budgetUsd) || budgetUsd <= 0 || budgetUsd > .03
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
    || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > hardMaxBodyBytes
    || !amount(requestReserveUsd) || requestReserveUsd > budgetUsd
    || requestReserveUsd + 1e-12 < maxBodyBytes * .5 / 1_000_000 + 512 * .75 / 1_000_000) {
    throw new Error('ACP_BROKER_CONFIG_INVALID');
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
  let port: number;
  let lastRejection: string | undefined;
  let rejectedBodyBytes: number | undefined;
  const deny = (res: ServerResponse, status: number, code: string) => {
    lastRejection = code; reject(res, status, code);
  };
  const active = new Set<AbortController>();
  const server = http.createServer((req, res) => { void handle(req, res); });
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
    if (closing || busy || unknown || terminalFailure || attempted >= maxRequests
      || costUsd + requestReserveUsd > budgetUsd + 1e-12) {
      deny(res, 409, 'ACP_BROKER_ATTEMPT_BLOCKED'); return;
    }
    busy = true;
    let intent: AcpBrokerReceipt | undefined;
    let sent = false;
    let receiptCompleted = false;
    let knownUsage: Pick<AcpBrokerReceipt, 'costUsd' | 'balanceCostUsd' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens'> | undefined;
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
          const declared = req.headers['content-length'];
          const declaredBytes = typeof declared === 'string' && /^\d+$/.test(declared) ? Number(declared) : undefined;
          // Native preflight metadata only; no body text is logged. A request
          // without Content-Length has only the bounded received byte count.
          rejectedBodyBytes = count(declaredBytes) && declaredBytes >= size ? declaredBytes : size;
          throw new Error('ACP_BROKER_BODY_TOO_LARGE');
        }
        chunks.push(bytes);
      }
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
      catch { throw new Error('ACP_BROKER_UTF8_INVALID'); }
      const request = parseRequest(text);
      const encodedRequest = JSON.stringify(request);
      if (Buffer.byteLength(encodedRequest) > maxBodyBytes) throw new Error('ACP_BROKER_BODY_TOO_LARGE');
      intent = { requestId: randomUUID(), ordinal: attempted + 1, status: 'started' };
      await abortable(options.recordReceipt(intent), controller.signal);
      attempted++;
      controller.signal.throwIfAborted();
      sent = true;
      const response = await (options.fetchImpl ?? fetch)(upstream, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json',
          'user-agent': 'CrewOS-ACP/0.2.0', 'x-opencode-session': options.sessionId },
        body: encodedRequest,
      });
      if (!response.ok || !response.body) throw new Error('ACP_BROKER_VENDOR_FAILED');
      const payload: Uint8Array[] = [];
      let responseSize = 0;
      for await (const chunk of response.body) {
        responseSize += chunk.length;
        if (responseSize > maxResponseBytes) throw new Error('ACP_BROKER_RESPONSE_TOO_LARGE');
        payload.push(chunk);
      }
      const body = Buffer.concat(payload).toString('utf8');
      const contentType = response.headers.get('content-type') ?? 'application/json';
      const { successful, ...usage } = finalUsage(body, contentType);
      knownUsage = usage;
      costUsd += usage.costUsd ?? 0;
      const breach = costUsd > budgetUsd || (usage.outputTokens ?? 0) > 512;
      await abortable(options.recordReceipt({ ...intent, ...usage, status: 'completed',
        ...breach ? { errorCode: 'ACP_BROKER_VENDOR_LIMIT_BREACH' }
          : successful ? {} : { errorCode: 'ACP_BROKER_VENDOR_INCOMPLETE' } }), controller.signal);
      receiptCompleted = true;
      completed++;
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
        unknown++;
        void options.recordReceipt({ ...intent, ...knownUsage, status: 'unknown', errorCode: code }).catch(() => {});
      }
      deny(res, sent ? 502 : 400, code);
    } finally {
      clearTimeout(timer); active.delete(controller); busy = false;
    }
  };
  server.on('connect', (_req, socket) => socket.destroy());
  await new Promise<void>((resolve, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('ACP_BROKER_LISTEN_FAILED');
  port = address.port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, capability,
    snapshot: () => ({ attempted, completed, unknown, costUsd, ...lastRejection ? { lastRejection } : {},
      ...rejectedBodyBytes === undefined ? {} : { rejectedBodyBytes } }),
    close: async () => {
      closing = true;
      for (const controller of active) controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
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
export async function claimAcpBrokerSession(claimPath: string): Promise<void> {
  let handle;
  try { handle = await open(claimPath, 'wx', 0o600); }
  catch { throw new Error('ACP_BROKER_SESSION_ALREADY_CLAIMED'); }
  try {
    await handle.writeFile('CrewOS bounded ACP campaign claimed\n');
    await handle.sync();
  } finally { await handle.close(); }
}
