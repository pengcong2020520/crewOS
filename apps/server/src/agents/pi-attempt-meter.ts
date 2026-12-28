import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { convertResponsesTools } from '@earendil-works/pi-ai/api/openai-responses-shared';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { isValidModelName, type ConfiguredModelRates } from '../../../../packages/protocol/src/model-manifest.js';
import { claimModelBrokerSession, modelBrokerUsageTotals, modelToolDefinitionHash,
  resolveNativeRequestLimit, startModelResponseBroker, VALID_BROKER_USAGE_SOURCES,
  type ModelBrokerReceipt, type ModelBrokerUsageSource, type ModelResponseBroker } from './model-response-broker.js';
import type { RuntimeUsageProof } from './runtime-error.js';
import { PiGatewayClient, type PiGatewayConfig } from './pi-gateway-client.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const money = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const providerPattern = /^[a-z][a-z0-9-]*$/;
const receiptMaxBytes = 256_000;
/** Ledger's reviewed 256 KiB body and 8192 output-token reserve. */
export const piBrokerRequestReserveUsd = Math.ceil((256 * 1024 * .2 + 8192 * .75) * 1_000) / 1_000_000_000;

async function privateDirectory(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('PI_RECEIPT_DIRECTORY_UNSAFE');
  }
}

async function privateReceiptText(file: string): Promise<string> {
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
    throw new Error('PI_RECEIPT_NOFOLLOW_UNAVAILABLE');
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > receiptMaxBytes || (before.mode & 0o077) !== 0
      || (process.getuid && before.uid !== process.getuid())) throw new Error('PI_RECEIPT_FILE_UNSAFE');
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const result = await handle.read(buffer, size, buffer.length - size, size);
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(file);
    if (size !== before.size || !current.isFile() || after.dev !== before.dev || after.ino !== before.ino
      || current.dev !== before.dev || current.ino !== before.ino || after.size !== before.size
      || current.size !== before.size || after.mtimeMs !== before.mtimeMs || current.mtimeMs !== before.mtimeMs) {
      throw new Error('PI_RECEIPT_FILE_CHANGED');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
  } finally { await handle.close(); }
}

// Manual settlement requires one intact local run. In contrast, crash recovery
// below may report partial fees but is never sufficient to unblock a retry.
export async function readPiReceiptRun(root: string, projectId: string, roleId: string, attemptId: string) {
  if (![projectId, roleId, attemptId].every(id => /^[a-zA-Z0-9_-]{1,128}$/.test(id))) {
    throw new Error('PI_RECEIPT_CONTEXT_INVALID');
  }
  const parent = await assertSafePath(root, path.join('workspace', projectId, 'roles', roleId, 'scratch', '.pi-attempts'));
  await privateDirectory(parent);
  const dir = await assertSafePath(parent, attemptId);
  await privateDirectory(dir);
  const runs = await readdir(dir, { withFileTypes: true });
  const [run] = runs;
  if (runs.length !== 1 || !run?.isDirectory() || !/^[a-f0-9-]{36}$/.test(run.name)) throw new Error('PI_RECEIPT_RUN_INVALID');
  const stage = await assertSafePath(dir, run.name);
  await privateDirectory(stage);
  const lease = JSON.parse(await privateReceiptText(path.join(stage, 'lease.json')));
  const text = await privateReceiptText(path.join(stage, 'receipts.jsonl'));
  if (!text.endsWith('\n') || !lease || typeof lease.id !== 'string' || !/^[a-f0-9-]{36}$/.test(lease.id)
    || typeof lease.providerId !== 'string' || !providerPattern.test(lease.providerId)
    || !isValidModelName(lease.modelId)) throw new Error('PI_RECEIPT_RUN_INVALID');
  return { id: lease.id as string, model: lease.modelId as string, provider: lease.providerId as string,
    rows: text.slice(0, -1).split('\n').map(line => JSON.parse(line) as ModelBrokerReceipt) };
}

/** Parent-owned broker captures durable ledger receipts before a Pi attempt settles. */
export class PiAttemptMeter {
  private closed = false;
  private closing?: Promise<void>;

  private constructor(readonly broker: ModelResponseBroker, readonly receiptFile: string,
    readonly requestKey: string, readonly receipts: ModelBrokerReceipt[],
    readonly budgetUsd: number,
    readonly providerId: string,
    readonly modelId: string,
    readonly gateway?: { client: PiGatewayClient; leaseId: string }) {}

  static async start(options: {
    scratchDir: string; attemptId: string; requestKey: string; tools: readonly ToolDefinition[];
    providerId?: string; modelId?: string; wireApi?: 'openai-responses' | 'openai-completions';
    upstreamBaseUrl?: string; configuredRates?: ConfiguredModelRates;
    apiKey?: string; markDispatched(): void; budgetUsd: number; maxRounds: number;
    gateway?: PiGatewayConfig; projectId?: string; nodeId?: string;
    projectStepLimitUsd?: number; projectRemainingUsd?: number; nodeLimitUsd?: number;
    fetchImpl?: typeof fetch;
  }): Promise<PiAttemptMeter> {
    if (!/^[a-f0-9-]{36}$/.test(options.attemptId) || !/^[a-f0-9]{64}$/.test(options.requestKey)) {
      throw new Error('PI_ATTEMPT_ID_INVALID');
    }
    const providerId = options.providerId ?? options.gateway?.providerId ?? 'opencode-go';
    const modelId = options.modelId ?? 'gpt-6-luna';
    if (!providerPattern.test(providerId) || !isValidModelName(modelId)) {
      throw new Error('PI_BROKER_MODEL_UNSUPPORTED');
    }
    const wireApi = options.wireApi
      ?? (providerId === 'opencode-go' && modelId === 'gpt-6-luna' ? 'openai-responses' : 'openai-completions');
    const brokerProtocol = wireApi === 'openai-completions' ? 'chat-completions' : 'pi-responses';

    const parent = await assertSafePath(options.scratchDir, '.pi-attempts');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await privateDirectory(parent);
    const attemptParent = await assertSafePath(options.scratchDir, path.join('.pi-attempts', options.attemptId));
    await mkdir(attemptParent, { recursive: true, mode: 0o700 });
    await privateDirectory(attemptParent);
    const relative = path.join('.pi-attempts', options.attemptId, randomUUID());
    const stage = await assertSafePath(options.scratchDir, relative);
    await mkdir(stage, { mode: 0o700 });
    await privateDirectory(stage);
    const receiptFile = path.join(stage, 'receipts.jsonl');
    const receipts: ModelBrokerReceipt[] = [];
    const gateway = options.gateway ? new PiGatewayClient(options.gateway) : undefined;
    if (!gateway && !options.fetchImpl) throw new Error('PI_GATEWAY_CONFIG_MISSING');
    if (!gateway && !options.apiKey) throw new Error('PI_GATEWAY_CONFIG_MISSING');
    const lease = gateway ? await gateway.createLease({ callerType: 'attempt',
      projectId: options.projectId!, nodeId: options.nodeId!, attemptId: options.attemptId,
      projectStepLimitUsd: options.projectStepLimitUsd, projectRemainingUsd: options.projectRemainingUsd!,
      nodeLimitUsd: options.nodeLimitUsd, maxRequests: resolveNativeRequestLimit(undefined, options.maxRounds),
      maxOutputTokens: 8192, maxRequestBytes: 256 * 1024, allowedModels: [modelId] }, { providerId }) : undefined;
    if (lease) {
      const file = await open(path.join(stage, 'lease.json'), 'wx', 0o600);
      try { await file.writeFile(JSON.stringify({ id: lease.id, providerId, modelId })); await file.sync(); }
      finally { await file.close(); }
      if (lease.budgetUsd > options.budgetUsd + 1e-9
        || Math.abs(lease.requestReserveUsd - piBrokerRequestReserveUsd) > 1e-12) {
        throw new Error('PI_LEDGER_LEASE_BUDGET_MISMATCH');
      }
      if (lease.budgetUsd + 1e-12 < lease.requestReserveUsd) throw new Error('BUDGET_CIRCUIT_OPEN');
    }
    const definitions = brokerProtocol === 'chat-completions'
      ? options.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: JSON.parse(JSON.stringify(tool.parameters)),
        },
      }))
      : convertResponsesTools(options.tools, {
        supportsStrictMode: false, supportsOpenAIGrammarTools: false,
      });
    const broker = await startModelResponseBroker({
      apiKey: lease?.inferenceToken ?? options.apiKey!,
      sessionId: digest(options.requestKey).slice(0, 48),
      providerId,
      modelId,
      upstreamBaseUrl: options.upstreamBaseUrl,
      configuredRates: options.configuredRates,
      policy: { mode: 'native-tools', protocol: brokerProtocol,
        toolDefinitionHashes: definitions.map(modelToolDefinitionHash) },
      maxRequests: resolveNativeRequestLimit(undefined, options.maxRounds),
      maxRequestBytes: 256 * 1024, maxOutputTokens: 8192, budgetUsd: lease?.budgetUsd ?? options.budgetUsd,
      ...(lease && gateway ? { requestReserveUsd: lease.requestReserveUsd,
        gateway: {
          inferenceUrl: brokerProtocol === 'chat-completions' ? lease.chatCompletionsUrl : lease.inferenceUrl,
          inferenceModel: lease.inferenceModel,
          leaseHeader: lease.leaseHeader,
          leaseToken: lease.token,
          receipt: async (ordinal: number) => {
            for (let n = 0; n < 20; n++) {
              const row = (await gateway.receipts(lease.id)).find(item => item.ordinal === ordinal);
              if (row?.status !== 'started') return row;
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            return undefined;
          },
        } } : {}),
      fetchImpl: options.fetchImpl, markDispatched: options.markDispatched,
      claimSession: () => claimModelBrokerSession(path.join(stage, 'session.claim')),
      readReceipts: async () => receipts,
      recordReceipt: async receipt => {
        const file = await open(receiptFile, 'a', 0o600);
        try { await file.writeFile(`${JSON.stringify(receipt)}\n`); await file.sync(); }
        finally { await file.close(); }
        receipts.push(receipt);
      },
    });
    return new PiAttemptMeter(broker, receiptFile, options.requestKey, receipts,
      lease?.budgetUsd ?? options.budgetUsd, providerId, modelId,
      gateway && lease ? { client: gateway, leaseId: lease.id } : undefined);
  }

  totals() { return modelBrokerUsageTotals(this.receipts); }

  lastCostSource(): ModelBrokerUsageSource | undefined {
    for (let i = this.receipts.length - 1; i >= 0; i--) {
      const row = this.receipts[i];
      if (row?.status === 'completed' && row.usageSource) return row.usageSource;
    }
    return undefined;
  }

  async close(): Promise<void> {
    this.closing ??= this.broker.close().then(() => { this.closed = true; });
    await this.closing;
  }

  async settledProof(): Promise<RuntimeUsageProof | undefined> {
    const snapshot = this.broker.snapshot();
    if (!this.closed || !snapshot.attempted || snapshot.unknown || snapshot.attempted !== snapshot.completed) return undefined;
    let durable: ModelBrokerReceipt[];
    try { durable = (await privateReceiptText(this.receiptFile)).trim().split('\n').map(line => JSON.parse(line) as ModelBrokerReceipt); }
    catch { return undefined; }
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
    if (starts.size !== snapshot.attempted || finals.size !== snapshot.attempted
      || new Set([...starts.values()].map(row => row.ordinal)).size !== starts.size) return undefined;
    for (const [id, start] of starts) {
      const row = finals.get(id);
      if (!row || row.ordinal !== start.ordinal || !count(row.ordinal) || row.ordinal < 1
        || row.ordinal > snapshot.attempted || row.status !== 'completed' || row.usageComplete !== true
        || !VALID_BROKER_USAGE_SOURCES.has(row.usageSource ?? '')
        || row.provider !== this.providerId || row.model !== this.modelId
        || !money(row.costUsd) || !count(row.inputTokens) || !count(row.outputTokens)
        || !count(row.cacheReadTokens) || row.cacheReadTokens > row.inputTokens) return undefined;
    }
    if (Math.abs([...finals.values()].reduce((sum, row) => sum + row.costUsd!, 0) - snapshot.costUsd) > 1e-12) {
      return undefined;
    }
    if (this.gateway) {
      let remote;
      try { remote = await this.gateway.client.receipts(this.gateway.leaseId); } catch { return undefined; }
      if (remote.length !== snapshot.attempted || remote.some(row => {
        const local = [...finals.values()].find(item => item.ordinal === row.ordinal);
        return row.status !== 'completed' || !local || local.costUsd !== row.costUsd
          || local.inputTokens !== row.inputTokens || local.outputTokens !== row.outputTokens
          || local.cacheReadTokens !== row.cacheReadTokens || local.ledgerRequestId !== row.requestId
          || local.ledgerRawSha256 !== row.rawSha256;
      })) return undefined;
    }
    return { source: 'broker_receipts', requestKey: this.requestKey,
      receiptSha256: modelToolDefinitionHash(durable), settled: true, usageComplete: true };
  }
}

/** Recover exact completed fees from the ledger, including a terminal receipt
 * committed after the local JSONL tail was lost. Unknown requests stay blocked. */
export async function readPiAttemptKnownUsage(scratchDir: string, attemptId: string,
  gateway?: PiGatewayConfig, expected?: { projectId: string; nodeId: string }): Promise<{
  costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number;
} | undefined> {
  if (!/^[a-f0-9-]{36}$/.test(attemptId)) return undefined;
  let attemptDir: string;
  try {
    attemptDir = await assertSafePath(scratchDir, path.join('.pi-attempts', attemptId));
    await privateDirectory(await assertSafePath(scratchDir, '.pi-attempts'));
    await privateDirectory(attemptDir);
  } catch { return undefined; }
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
      // A kill may cut only the final append. Earlier newline-terminated
      // receipts remain valid evidence; never parse or bill the torn tail.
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
          if (row.costUsd !== undefined && (!money(row.costUsd) || !VALID_BROKER_USAGE_SOURCES.has(row.usageSource ?? ''))) return undefined;
          for (const value of [row.inputTokens, row.outputTokens, row.cacheReadTokens]) {
            if (value !== undefined && !count(value)) return undefined;
          }
          if (row.status === 'completed' && (row.usageComplete !== true || !VALID_BROKER_USAGE_SOURCES.has(row.usageSource ?? '')
            || !money(row.costUsd) || !count(row.inputTokens) || !count(row.outputTokens)
            || !count(row.cacheReadTokens) || row.cacheReadTokens > row.inputTokens)) return undefined;
          if (row.status === 'completed') localCompleted.set(row.ordinal, row);
          if (!client) final.push(row);
        } else return undefined;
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
          for (const row of remote) if (row.status === 'completed') final.push({
            requestId: row.requestId, ordinal: row.ordinal, status: 'completed',
            provider: leaseProvider, model: leaseModel,
            usageSource: (row.costSource ?? 'vendor_receipt') as ModelBrokerUsageSource,
            costUsd: row.costUsd!, inputTokens: row.inputTokens!, outputTokens: row.outputTokens!,
            cacheReadTokens: row.cacheReadTokens!, usageComplete: true,
          });
        }
      }
    }
  } catch { return undefined; }
  const totals = modelBrokerUsageTotals(final);
  return { costUsd: totals.costUsd, inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens, cacheReadTokens: totals.cacheReadTokens };
}
