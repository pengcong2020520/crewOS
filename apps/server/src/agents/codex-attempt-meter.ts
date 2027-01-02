import { encodeCodexRequest } from './codex-request.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { isValidModelName } from '../../../../packages/protocol/src/model-manifest.js';
import type { EgressReceipt } from '../gateway/egress-lease-store.js';
import { modelBrokerUsageTotals, modelToolDefinitionHash, resolveNativeRequestLimit,
  VALID_BROKER_USAGE_SOURCES, type ModelBrokerReceipt, type ModelBrokerUsageSource } from './model-response-broker.js';
import { PiGatewayClient, type PiGatewayConfig } from './pi-gateway-client.js';
import type { RuntimeUsageProof } from './runtime-error.js';

const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const money = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const providerPattern = /^[a-z][a-z0-9-]*$/;

const maxRequestBytes = 256 * 1024;
// Only loopback staging gets additional space. The lease and supplier cap do not change.
const maxLocalBytes = 2 * maxRequestBytes;
const maxResponseBytes = 8 * 1024 * 1024;
const maxOutputTokensCap = 8192;
const receiptMaxBytes = 256_000;
const attemptRootName = '.codex-attempts';

/** Matches EgressLeaseStore's reviewed 256 KiB body and 8192 output-token reserve. */
export const codexRequestReserveUsd = Math.ceil((maxRequestBytes * 0.2 + maxOutputTokensCap * 0.75) * 1_000) / 1_000_000_000;

function hasRemoteInput(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasRemoteInput);
  if (!isRecord(value)) return false;
  if (['input_image', 'input_file', 'input_audio', 'input_video', 'image', 'audio', 'video',
    'file', 'tool_search_call', 'tool_search_output', 'mcp_list_tools', 'mcp_call',
    'mcp_approval_request', 'mcp_approval_response', 'web_search_call',
    'computer_call', 'computer_call_output'].includes(String(value.type))) return true;
  return Object.entries(value).some(([key, child]) =>
    ['url', 'image_url', 'file_url', 'audio_url', 'video_url', 'file_id', 'input_audio'].includes(key)
      || hasRemoteInput(child));
}

function rejectJson(res: ServerResponse, status: number, code: string): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message: code } }));
}

async function privateDirectory(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('CODEX_RECEIPT_DIRECTORY_UNSAFE');
  }
}

async function privateReceiptText(file: string): Promise<string> {
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
    throw new Error('CODEX_RECEIPT_NOFOLLOW_UNAVAILABLE');
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > receiptMaxBytes || (before.mode & 0o077) !== 0
      || (process.getuid && before.uid !== process.getuid())) throw new Error('CODEX_RECEIPT_FILE_UNSAFE');
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = await handle.read(buffer, size, buffer.length - size, size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(file);
    if (size !== before.size || !current.isFile() || after.dev !== before.dev || after.ino !== before.ino
      || current.dev !== before.dev || current.ino !== before.ino || after.size !== before.size
      || current.size !== before.size || after.mtimeMs !== before.mtimeMs || current.mtimeMs !== before.mtimeMs) {
      throw new Error('CODEX_RECEIPT_FILE_CHANGED');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
  } finally {
    await handle.close();
  }
}

export interface CodexAttemptSnapshot {
  attempted: number;
  completed: number;
  unknown: number;
  costUsd: number;
  lastRejection?: string;
  /** Sequence of the latest request if our pre-dispatch byte checks refused it. */
  lastOversizedRequest?: number;
}

/**
 * Parent-owned loopback gateway relay for Codex App Server attempts.
 * Holds the per-attempt Bifrost virtual key & Egress Ledger lease strictly in the parent process,
 * exposing only an ephemeral loopback `/v1` URL and attempt-scoped capability token to the child.
 */
export class CodexAttemptMeter {
  private closed = false;
  private closing?: Promise<void>;
  private leaseCancelled = false;

  private constructor(
    readonly baseUrl: string,
    readonly capability: string,
    readonly leaseId: string,
    readonly budgetUsd: number,
    readonly maxRequests: number,
    readonly receiptFile: string,
    readonly requestKey: string,
    readonly receipts: ModelBrokerReceipt[],
    readonly providerId: string,
    readonly modelId: string,
    private readonly gatewayClient: PiGatewayClient,
    private readonly expected: { callerType: 'attempt'; projectId: string; nodeId: string; attemptId: string },
    private readonly getSnapshot: () => CodexAttemptSnapshot,
    private readonly closeServer: () => Promise<void>,
  ) {}

  static async start(options: {
    scratchDir: string;
    attemptId: string;
    requestKey: string;
    gateway: PiGatewayConfig;
    providerId?: string;
    modelId?: string;
    projectId: string;
    nodeId: string;
    projectStepLimitUsd?: number;
    projectRemainingUsd: number;
    nodeLimitUsd?: number;
    budgetUsd: number;
    maxRounds: number;
    markDispatched(): void;
    requestTimeoutMs?: number;
  }): Promise<CodexAttemptMeter> {
    if (!/^[a-f0-9-]{36}$/.test(options.attemptId) || !/^[a-f0-9]{64}$/.test(options.requestKey)) {
      throw new Error('CODEX_ATTEMPT_ID_INVALID');
    }
    const providerId = options.providerId ?? options.gateway.providerId ?? 'opencode-go';
    const modelId = options.modelId ?? 'gpt-6-luna';
    if (!providerPattern.test(providerId) || !isValidModelName(modelId)) {
      throw new Error('CODEX_MODEL_INVALID');
    }
    const maxRequests = resolveNativeRequestLimit(undefined, options.maxRounds);
    const parent = await assertSafePath(options.scratchDir, attemptRootName);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await privateDirectory(parent);
    const attemptParent = await assertSafePath(options.scratchDir, path.join(attemptRootName, options.attemptId));
    await mkdir(attemptParent, { recursive: true, mode: 0o700 });
    await privateDirectory(attemptParent);
    const stage = await assertSafePath(options.scratchDir, path.join(attemptRootName, options.attemptId, randomUUID()));
    await mkdir(stage, { mode: 0o700 });
    await privateDirectory(stage);

    const receiptFile = path.join(stage, 'receipts.jsonl');
    const receipts: ModelBrokerReceipt[] = [];
    const gatewayClient = new PiGatewayClient(options.gateway);
    const expected = {
      callerType: 'attempt' as const,
      projectId: options.projectId,
      nodeId: options.nodeId,
      attemptId: options.attemptId,
    };
    const lease = await gatewayClient.createLease({
      ...expected,
      projectStepLimitUsd: options.projectStepLimitUsd,
      projectRemainingUsd: options.projectRemainingUsd,
      nodeLimitUsd: options.nodeLimitUsd,
      maxRequests,
      maxOutputTokens: maxOutputTokensCap,
      maxRequestBytes,
      allowedModels: [modelId],
    }, { providerId });
    const leaseFile = await open(path.join(stage, 'lease.json'), 'wx', 0o600);
    try {
      await leaseFile.writeFile(JSON.stringify({ id: lease.id, providerId, modelId }));
      await leaseFile.sync();
    } finally {
      await leaseFile.close();
    }
    if (lease.budgetUsd > options.budgetUsd + 1e-9
      || Math.abs(lease.requestReserveUsd - codexRequestReserveUsd) > 1e-12) {
      throw new Error('PI_LEDGER_LEASE_BUDGET_MISMATCH');
    }
    if (lease.budgetUsd + 1e-12 < lease.requestReserveUsd) throw new Error('BUDGET_CIRCUIT_OPEN');

    const capability = randomBytes(32).toString('hex');
    const expectedAuth = Buffer.from(`Bearer ${capability}`);
    const timeoutMs = options.requestTimeoutMs ?? 180_000;
    const sessionHeader = createHash('sha256').update(options.requestKey).digest('hex').slice(0, 48);

    let attempted = 0;
    let completed = 0;
    let unknown = 0;
    let costUsd = 0;
    let busy = false;
    let terminalFailure = false;
    let closing = false;
    let lastRejection: string | undefined;
    let localRequest = 0;
    let lastOversizedRequest: number | undefined;
    const checkRequestSize = (size: number, limit: number) => {
      if (size <= limit) return;
      lastOversizedRequest = localRequest;
      throw new Error('CODEX_RELAY_BODY_TOO_LARGE');
    };
    let port = 0;

    const recordReceipt = async (receipt: ModelBrokerReceipt): Promise<void> => {
      const handle = await open(receiptFile, 'a', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(receipt)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      receipts.push(receipt);
    };

    const pollReceipt = async (ordinal: number): Promise<EgressReceipt | undefined> => {
      for (let i = 0; i < 20; i++) {
        const rows = await gatewayClient.receipts(lease.id, expected);
        const row = rows.find((item) => item.ordinal === ordinal);
        if (row && row.status !== 'started') return row;
        if (i < 19) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return undefined;
    };

    const deny = (res: ServerResponse, status: number, code: string) => {
      lastRejection = code;
      rejectJson(res, status, code);
    };

    const activeControllers = new Set<AbortController>();
    const activeHandlers = new Set<Promise<void>>();
    const server = http.createServer((req, res) => {
      const work = handle(req, res);
      activeHandlers.add(work);
      void work.finally(() => activeHandlers.delete(work)).catch(() => undefined);
    });
    server.requestTimeout = 10_000;
    server.headersTimeout = 10_000;
    server.on('connect', (_req, socket) => socket.destroy());

    const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      if (supplied.length !== expectedAuth.length || !timingSafeEqual(supplied, expectedAuth)) {
        deny(res, 401, 'CODEX_RELAY_CAPABILITY_INVALID');
        return;
      }
      const routeAllowed = req.url === '/v1/responses'
        || req.url === `http://127.0.0.1:${port}/v1/responses`;
      if (req.method !== 'POST' || !routeAllowed || req.headers.origin
        || req.headers['content-type']?.split(';')[0] !== 'application/json') {
        deny(res, 403, 'CODEX_RELAY_ROUTE_DENIED');
        return;
      }
      if (closing || busy || unknown || terminalFailure) {
        deny(res, 409, 'CODEX_ATTEMPT_BLOCKED');
        return;
      }
      if (costUsd + lease.requestReserveUsd > lease.budgetUsd + 1e-12) {
        deny(res, 409, 'BUDGET_CIRCUIT_OPEN');
        return;
      }
      if (attempted >= maxRequests) {
        deny(res, 409, 'CODEX_ROUND_LIMIT');
        return;
      }

      busy = true;
      localRequest++;
      lastOversizedRequest = undefined;
      let intent: ModelBrokerReceipt | undefined;
      let sent = false;
      let receiptCompleted = false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref();
      controller.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        if (!req.complete) req.destroy();
      }, { once: true });
      activeControllers.add(controller);
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });

      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          const bytes = Buffer.from(chunk as Uint8Array);
          size += bytes.length;
          checkRequestSize(size, maxLocalBytes);
          chunks.push(bytes);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
          throw new Error('CODEX_RELAY_JSON_INVALID');
        }
        if (!isRecord(parsed)) throw new Error('CODEX_RELAY_JSON_INVALID');
        if (hasRemoteInput(parsed.input)) throw new Error('CODEX_RELAY_REMOTE_INPUT_DENIED');
        if (parsed.tools !== undefined && (!Array.isArray(parsed.tools)
          || parsed.tools.some((tool) => !isRecord(tool) || !['function', 'custom'].includes(String(tool.type))))) {
          throw new Error('CODEX_RELAY_TOOL_DENIED');
        }
        const requestedMax = parsed.max_output_tokens;
        const effectiveMaxOutputTokens = requestedMax === undefined
          ? maxOutputTokensCap
          : (count(requestedMax) && requestedMax >= 1 ? Math.min(requestedMax, maxOutputTokensCap) : 0);
        if (effectiveMaxOutputTokens < 1) throw new Error('CODEX_RELAY_OUTPUT_LIMIT_DENIED');

        const forwardedBody = encodeCodexRequest({
          ...parsed,
          model: lease.inferenceModel,
          max_output_tokens: effectiveMaxOutputTokens,
          store: false,
        }, maxRequestBytes);
        checkRequestSize(Buffer.byteLength(forwardedBody, 'utf8'), maxRequestBytes);

        intent = {
          requestId: randomUUID(),
          ordinal: attempted + 1,
          status: 'started',
          provider: providerId,
          model: modelId,
          inputTokenSemantics: 'provider-inclusive-input',
        };
        await recordReceipt(intent);
        attempted++;
        controller.signal.throwIfAborted();
        options.markDispatched();
        sent = true;

        const response = await (gatewayClient.config.fetchImpl ?? fetch)(lease.inferenceUrl, {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            authorization: `Bearer ${lease.inferenceToken}`,
            'content-type': 'application/json',
            'user-agent': 'CrewOS-Codex/0.2.0',
            ...(providerId === 'opencode-go' ? { 'x-opencode-session': sessionHeader } : {}),
            [lease.leaseHeader]: lease.token,
          },
          body: forwardedBody,
        });
        if (!response.body) throw new Error('CODEX_RELAY_GATEWAY_FAILED');
        const payload: Uint8Array[] = [];
        let responseSize = 0;
        for await (const chunk of response.body) {
          responseSize += chunk.length;
          if (responseSize > maxResponseBytes) throw new Error('CODEX_RELAY_RESPONSE_TOO_LARGE');
          payload.push(chunk);
        }
        const body = Buffer.concat(payload);
        const contentType = response.headers.get('content-type') ?? 'application/json';
        const ledger = await pollReceipt(intent.ordinal);
        if (!ledger || ledger.status !== 'completed') throw new Error('CODEX_COST_UNKNOWN');

        const usage = {
          costUsd: ledger.costUsd!,
          balanceCostUsd: ledger.balanceCostUsd ?? undefined,
          inputTokens: ledger.inputTokens!,
          outputTokens: ledger.outputTokens!,
          cacheReadTokens: ledger.cacheReadTokens!,
        };
        costUsd += usage.costUsd;
        const breach = costUsd > lease.budgetUsd + 1e-12 || usage.outputTokens > maxOutputTokensCap;
        // Clean completion OR recoverable max_output_tokens truncation settles without killing the attempt.
        const recoverableTruncation = ledger.incompleteReason === 'max_output_tokens';
        const successful = response.ok && !ledger.errorCode;
        const usageSource: ModelBrokerUsageSource = (ledger.costSource ?? 'vendor_receipt') as ModelBrokerUsageSource;
        await recordReceipt({
          ...intent,
          ...usage,
          usageSource,
          usageComplete: true,
          ...(ledger.finishReason ? { finishReason: ledger.finishReason } : {}),
          ...(ledger.incompleteReason ? { incompleteReason: ledger.incompleteReason } : {}),
          ledgerRequestId: ledger.requestId,
          ledgerRawSha256: ledger.rawSha256!,
          status: 'completed',
          ...(breach ? { errorCode: 'BUDGET_CIRCUIT_OPEN' }
            : successful ? {} : { errorCode: 'CODEX_RELAY_GATEWAY_INCOMPLETE' }),
        });
        receiptCompleted = true;
        completed++;
        if (breach) {
          terminalFailure = true;
          throw new Error('BUDGET_CIRCUIT_OPEN');
        }
        if (!successful && !recoverableTruncation) {
          terminalFailure = true;
          throw new Error('CODEX_RELAY_GATEWAY_INCOMPLETE');
        }
        res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
        res.end(body);
      } catch (error) {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
          ? error.message : 'CODEX_COST_UNKNOWN';
        if (intent && !receiptCompleted) {
          const ledger = await pollReceipt(intent.ordinal).catch(() => undefined);
          if (ledger?.status === 'completed') {
            const usage = {
              costUsd: ledger.costUsd!,
              balanceCostUsd: ledger.balanceCostUsd ?? undefined,
              inputTokens: ledger.inputTokens!,
              outputTokens: ledger.outputTokens!,
              cacheReadTokens: ledger.cacheReadTokens!,
            };
            costUsd += usage.costUsd;
            await recordReceipt({
              ...intent,
              ...usage,
              status: 'completed',
              usageSource: (ledger.costSource ?? 'vendor_receipt') as ModelBrokerUsageSource,
              usageComplete: true,
              ...(ledger.finishReason ? { finishReason: ledger.finishReason } : {}),
              ...(ledger.incompleteReason ? { incompleteReason: ledger.incompleteReason } : {}),
              ledgerRequestId: ledger.requestId,
              ledgerRawSha256: ledger.rawSha256!,
              errorCode: code,
            }).then(() => { receiptCompleted = true; completed++; })
              .catch(() => { unknown++; });
          } else {
            unknown++;
            await recordReceipt({ ...intent, status: 'unknown', errorCode: code }).catch(() => {});
          }
          terminalFailure = true;
        }
        deny(res, sent ? 502 : 400, code);
      } finally {
        clearTimeout(timer);
        activeControllers.delete(controller);
        busy = false;
      }
    };

    await new Promise<void>((resolve, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('CODEX_RELAY_LISTEN_FAILED');
    port = address.port;

    const closeServer = async () => {
      closing = true;
      for (const controller of activeControllers) controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.allSettled([...activeHandlers]);
    };

    return new CodexAttemptMeter(
      `http://127.0.0.1:${port}/v1`,
      capability,
      lease.id,
      lease.budgetUsd,
      maxRequests,
      receiptFile,
      options.requestKey,
      receipts,
      providerId,
      modelId,
      gatewayClient,
      expected,
      () => ({
        attempted, completed, unknown, costUsd,
        ...(lastRejection ? { lastRejection } : {}),
        ...(lastOversizedRequest !== undefined ? { lastOversizedRequest } : {}),
      }),
      closeServer,
    );
  }

  snapshot(): CodexAttemptSnapshot {
    return this.getSnapshot();
  }

  totals() {
    return modelBrokerUsageTotals(this.receipts);
  }

  lastCostSource(): ModelBrokerUsageSource | undefined {
    for (let i = this.receipts.length - 1; i >= 0; i--) {
      const row = this.receipts[i];
      if (row?.status === 'completed' && row.usageSource) return row.usageSource;
    }
    return undefined;
  }

  async cancelLease(): Promise<void> {
    if (this.leaseCancelled) return;
    this.leaseCancelled = true;
    await this.gatewayClient.cancelLease(this.leaseId).catch(() => {});
  }

  async close(): Promise<void> {
    this.closing ??= this.closeServer().then(() => { this.closed = true; });
    await this.closing;
  }

  async settledProof(): Promise<RuntimeUsageProof | undefined> {
    const snap = this.snapshot();
    if (!this.closed || !snap.attempted || snap.unknown || snap.attempted !== snap.completed) return undefined;
    let durable: ModelBrokerReceipt[];
    try {
      durable = (await privateReceiptText(this.receiptFile)).trim().split('\n')
        .map((line) => JSON.parse(line) as ModelBrokerReceipt);
    } catch {
      return undefined;
    }
    if (modelToolDefinitionHash(durable) !== modelToolDefinitionHash(this.receipts)) return undefined;
    const starts = new Map<string, ModelBrokerReceipt>();
    const finals = new Map<string, ModelBrokerReceipt>();
    for (const row of durable) {
      if (row.status === 'started') {
        if (starts.has(row.requestId)) return undefined;
        starts.set(row.requestId, row);
      } else {
        if (finals.has(row.requestId)) return undefined;
        finals.set(row.requestId, row);
      }
    }
    if (starts.size !== snap.attempted || finals.size !== snap.attempted
      || new Set([...starts.values()].map((row) => row.ordinal)).size !== starts.size) return undefined;
    for (const [id, start] of starts) {
      const row = finals.get(id);
      if (!row || row.ordinal !== start.ordinal || !count(row.ordinal) || row.ordinal < 1
        || row.ordinal > snap.attempted || row.status !== 'completed' || row.usageComplete !== true
        || !VALID_BROKER_USAGE_SOURCES.has(row.usageSource ?? '')
        || row.provider !== this.providerId || row.model !== this.modelId
        || !money(row.costUsd) || !count(row.inputTokens) || !count(row.outputTokens)
        || !count(row.cacheReadTokens) || row.cacheReadTokens > row.inputTokens) return undefined;
    }
    if (Math.abs([...finals.values()].reduce((sum, row) => sum + row.costUsd!, 0) - snap.costUsd) > 1e-12) {
      return undefined;
    }
    let remote: EgressReceipt[];
    try {
      remote = await this.gatewayClient.receipts(this.leaseId, this.expected);
    } catch {
      return undefined;
    }
    if (remote.length !== snap.attempted || remote.some((row) => {
      const local = [...finals.values()].find((item) => item.ordinal === row.ordinal);
      return row.status !== 'completed' || !local || local.costUsd !== row.costUsd
        || local.inputTokens !== row.inputTokens || local.outputTokens !== row.outputTokens
        || local.cacheReadTokens !== row.cacheReadTokens || local.ledgerRequestId !== row.requestId
        || local.ledgerRawSha256 !== row.rawSha256;
    })) return undefined;

    return {
      source: 'broker_receipts',
      requestKey: this.requestKey,
      receiptSha256: modelToolDefinitionHash(durable),
      settled: true,
      usageComplete: true,
    };
  }
}

/** Recovers completed Egress Ledger usage for an interrupted/unknown Codex attempt. */
export async function readCodexAttemptKnownUsage(scratchDir: string, attemptId: string,
  gateway?: PiGatewayConfig, expected?: { projectId: string; nodeId: string }): Promise<{
  costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number;
} | undefined> {
  if (!/^[a-f0-9-]{36}$/.test(attemptId)) return undefined;
  let attemptDir: string;
  try {
    attemptDir = await assertSafePath(scratchDir, path.join(attemptRootName, attemptId));
    await privateDirectory(await assertSafePath(scratchDir, attemptRootName));
    await privateDirectory(attemptDir);
  } catch {
    return undefined;
  }
  const final: ModelBrokerReceipt[] = [];
  const client = gateway ? new PiGatewayClient(gateway) : undefined;
  const seenLeases = new Set<string>();
  try {
    const runs = await readdir(attemptDir, { withFileTypes: true });
    if (runs.length > 32) return undefined;
    for (const run of runs) {
      if (!run.isDirectory() || !/^[a-f0-9-]{36}$/.test(run.name)) return undefined;
      const dir = await assertSafePath(attemptDir, run.name);
      await privateDirectory(dir);
      const file = await assertSafePath(dir, 'receipts.jsonl');
      let contents: string;
      try {
        contents = await privateReceiptText(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && client) contents = '';
        else if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        else return undefined;
      }
      const completeEnd = contents.lastIndexOf('\n');
      if (completeEnd < 0 && !client) continue;
      const starts = new Set<string>();
      const settled = new Set<string>();
      const localCompleted = new Map<number, ModelBrokerReceipt>();
      for (const line of completeEnd < 0 ? [] : contents.slice(0, completeEnd).split('\n')) {
        const row = JSON.parse(line) as ModelBrokerReceipt;
        if (!row || !/^[a-f0-9-]{36}$/.test(row.requestId) || !count(row.ordinal)
          || row.ordinal < 1 || row.ordinal > 24
          || typeof row.provider !== 'string' || !providerPattern.test(row.provider)
          || !isValidModelName(row.model)) {
          return undefined;
        }
        if (row.status === 'started') {
          if (starts.has(row.requestId)) return undefined;
          starts.add(row.requestId);
        } else if (row.status === 'completed' || row.status === 'unknown') {
          if (!starts.has(row.requestId) || settled.has(row.requestId)) return undefined;
          settled.add(row.requestId);
          if (row.status === 'completed') {
            if (row.usageComplete !== true || !VALID_BROKER_USAGE_SOURCES.has(row.usageSource ?? '')
              || !money(row.costUsd) || !count(row.inputTokens) || !count(row.outputTokens)
              || !count(row.cacheReadTokens) || row.cacheReadTokens > row.inputTokens) return undefined;
            localCompleted.set(row.ordinal, row);
          }
          if (!client) final.push(row);
        } else {
          return undefined;
        }
      }
      if (client) {
        let leaseId: string;
        let leaseProvider = gateway?.providerId ?? 'opencode-go';
        let leaseModel = 'gpt-6-luna';
        try {
          const metadata = JSON.parse(await privateReceiptText(await assertSafePath(dir, 'lease.json'))) as {
            id?: unknown; providerId?: unknown; modelId?: unknown;
          };
          if (typeof metadata.id !== 'string' || !/^[a-f0-9-]{36}$/.test(metadata.id)) return undefined;
          leaseId = metadata.id;
          if (typeof metadata.providerId === 'string' && providerPattern.test(metadata.providerId)) leaseProvider = metadata.providerId;
          if (isValidModelName(metadata.modelId)) leaseModel = metadata.modelId;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && starts.size === 0) continue;
          return undefined;
        }
        const remote = await client.receipts(leaseId, expected && { ...expected, attemptId, callerType: 'attempt' });
        for (const [ordinal, local] of localCompleted) {
          const row = remote[ordinal - 1];
          if (row?.status !== 'completed' || local.costUsd !== row.costUsd
            || local.inputTokens !== row.inputTokens || local.outputTokens !== row.outputTokens
            || local.cacheReadTokens !== row.cacheReadTokens || local.ledgerRequestId !== row.requestId
            || local.ledgerRawSha256 !== row.rawSha256) return undefined;
        }
        if (!seenLeases.has(leaseId)) {
          seenLeases.add(leaseId);
          for (const row of remote) {
            if (row.status === 'completed') {
              final.push({
                requestId: row.requestId,
                ordinal: row.ordinal,
                status: 'completed',
                provider: leaseProvider,
                model: leaseModel,
                usageSource: (row.costSource ?? 'vendor_receipt') as ModelBrokerUsageSource,
                costUsd: row.costUsd!,
                inputTokens: row.inputTokens!,
                outputTokens: row.outputTokens!,
                cacheReadTokens: row.cacheReadTokens!,
                usageComplete: true,
              });
            }
          }
        }
      }
    }
  } catch {
    return undefined;
  }
  const totals = modelBrokerUsageTotals(final);
  return {
    costUsd: totals.costUsd,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
  };
}
