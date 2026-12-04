import { mkdir, lstat, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { RoleExecutor, ExecutionResult } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { RuntimeExecutionError, type RuntimeUsageProof } from './runtime-error.js';
import { OpenClawGatewayExecutor } from './openclaw-gateway-executor.js';
import { gatewayReceiptSha256 } from './openclaw-gateway-metering.js';
import { verifyGatewaySessionIdle } from './openclaw-host-policy.js';
import { boundGatewayOperation, launchManagedGateway, type ManagedGatewayHost, type ManagedGatewayHostOptions } from './openclaw-managed-host.js';
import type { GatewayWikiContextProvider } from './external-role-context.js';
import { loadGatewayRoleBootstrap } from './openclaw-role-bootstrap.js';
import { NATIVE_MAX_REQUESTS, nativeRequestLimitReached } from './acp-response-broker.js';

type Input = Parameters<RoleExecutor['execute']>[0] & { runtimeAttempt?: { attemptId: string; markDispatched(): void } };
export interface GatewayBrokerReceipt {
  requestId: string; ordinal: number; status: 'started' | 'completed' | 'unknown'; costUsd?: number;
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; usageComplete?: true;
  provider?: 'opencode-go'; model?: 'gpt-6-luna'; inputTokenSemantics?: 'provider-inclusive-input'; usageSource?: 'vendor_list_cost';
  errorCode?: string;
}
export interface GatewayBroker {
  baseUrl: string; capability: string;
  snapshot(): { attempted: number; completed: number; unknown: number; costUsd: number; lastRejection?: string };
  close(): Promise<void>;
}
export type GatewayBrokerFactory = (options: {
  apiKey: string; sessionId: string; policy: { mode: 'native-tools'; toolDefinitionHashes: readonly string[] };
  claimSession(): Promise<void>; recordReceipt(receipt: GatewayBrokerReceipt): Promise<void>;
  readReceipts(): Promise<readonly GatewayBrokerReceipt[]>; markDispatched(): void;
  maxRequests: number; budgetUsd: number; maxRequestBytes: number; maxOutputTokens: number; requestReserveUsd: number; timeoutMs: number;
}) => Promise<GatewayBroker>;
interface Session { session_key: string; session_id: string; state: string; [key: string]: unknown }
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const money = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const withheldResponses = new Set(['ACP_BROKER_VENDOR_INCOMPLETE', 'ACP_BROKER_VENDOR_LIMIT_BREACH']);
/** Fixed 2026.11.12 Linux Responses capture; installed skill aliases are explicitly denied. */
export const OPENCLAW_NATIVE_FILE_TOOL_HASHES: readonly string[] = Object.freeze([
  'dec7b5d0ca93b6238fa276bcde0bfb6d65117b045670d20ac061f226d857f2cd',
  'e3356ddd366e7bdeb2e34b8ee28b71d2d6aeea5b1129634b52d6740ddd811dec',
  '4ff4535c5b5e4e5a140e64c1758566452dcbfa5b4b72591453f98ae640b20b39',
  '65cd32a291ccf0b727abde9f910bc508bf6f2a92aa28c3b6f6926e8c058406b1',
]);

/** Every model route belongs to one durable attempt. No supplier key reaches the child. */
export class ManagedOpenClawGatewayExecutor implements RoleExecutor {
  constructor(readonly db: CrewDb, readonly options: {
    privateRoot: string; apiKey: string; nodePath: string; openclawEntry: string; dockerHost: string; sandboxImage: string;
    limits: { maxRequests: number; budgetUsd: number; maxRequestBytes: number; maxOutputTokens?: number };
    /** Trusted reviewed fixture injection; the service uses the fixed native hashes above. */
    toolDefinitions?: readonly unknown[]; startBroker: GatewayBrokerFactory; wikiContext?: GatewayWikiContextProvider;
    launchHost?: (options: ManagedGatewayHostOptions) => Promise<ManagedGatewayHost>;
  }) {}

  async execute(input: Input): Promise<ExecutionResult & { usageProof: RuntimeUsageProof }> {
    const ownerSignal = input.signal;
    const deadline = AbortSignal.timeout(input.node.agentLimits?.maxDurationMs ?? 600_000);
    input = { ...input, signal: AbortSignal.any([ownerSignal, deadline]) };
    let dispatched = false; let idle = false; let closed = false; let broker: GatewayBroker | undefined;
    let host: ManagedGatewayHost | undefined; let result: ExecutionResult | undefined; let failure: unknown;
    let receipts: readonly GatewayBrokerReceipt[] = []; let directory: string | undefined;
    let effectiveMaxRequests: number | undefined;
    let closingBroker: Promise<void> | undefined; let stoppingHost: Promise<void> | undefined;
    const closeBroker = () => closingBroker ??= broker ? boundGatewayOperation(broker.close(), 35_000, 'GATEWAY_BROKER_STOP_UNCONFIRMED') : Promise.resolve();
    const stopHost = () => stoppingHost ??= host ? boundGatewayOperation(host.stop(), 45_000, 'GATEWAY_HOST_STOP_UNCONFIRMED') : Promise.resolve();
    const aborted = () => { void closeBroker().catch(() => {}); if (host) void stopHost().catch(() => {}); };
    const markDispatched = () => { if (!dispatched) { input.runtimeAttempt!.markDispatched(); dispatched = true; } };
    const roleId = input.node.role!;
    const row = () => this.db.raw.prepare("SELECT * FROM runtime_sessions WHERE project_id=? AND role_id=? AND runtime_kind='openclaw'")
      .get(input.project.id, roleId) as Session | undefined;
    try {
      input.signal.throwIfAborted();
      if (!input.runtimeAttempt) throw new Error('GATEWAY_DURABLE_ATTEMPT_REQUIRED');
      if (input.node.agentLimits?.maxToolCalls !== undefined) throw new Error('GATEWAY_MAX_TOOL_CALLS_UNSUPPORTED');
      const prior = row();
      if (prior && prior.state !== 'completed') throw new RuntimeExecutionError('GATEWAY_OUTCOME_UNKNOWN', 0,
        'openclaw', 0, 0, 0, { outcome: 'unknown', attemptId: input.runtimeAttempt.attemptId });
      const root = await realpath(this.options.privateRoot); const info = await lstat(this.options.privateRoot);
      if (root !== this.options.privateRoot || !info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077
        || info.uid !== process.getuid?.()) throw new Error('GATEWAY_MANAGED_ROOT_UNSAFE');
      const limits = this.options.limits;
      const maxRequests = Math.min(limits.maxRequests, input.node.agentLimits?.maxRounds ?? limits.maxRequests);
      const maxOutputTokens = limits.maxOutputTokens ?? 2048;
      const requestReserveUsd = Math.ceil(limits.maxRequestBytes * .5 + maxOutputTokens * .75) / 1_000_000;
      const budgetUsd = Math.min(limits.budgetUsd, input.project.step_limit_usd,
        input.project.budget_limit_usd - input.project.spent_usd, input.node.agentLimits?.maxCostUsd ?? Infinity);
      if (!money(budgetUsd) || budgetUsd < requestReserveUsd || budgetUsd > .3 || !count(limits.maxRequests)
        || limits.maxRequests < 1 || limits.maxRequests > NATIVE_MAX_REQUESTS || !count(maxRequests) || maxRequests < 1 || !count(limits.maxRequestBytes)
        || limits.maxRequestBytes < 1 || limits.maxRequestBytes > 256 * 1024
        || !count(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 4096) throw new Error('GATEWAY_MANAGED_BUDGET_INVALID');
      effectiveMaxRequests = maxRequests;
      const names = new Set<string>();
      const hashes = this.options.toolDefinitions?.map(value => {
        const tool = value as { type?: string; name?: string } | null;
        if (!tool || tool.type !== 'function' || !['read', 'write', 'edit', 'apply_patch'].includes(tool.name ?? '')
          || names.has(tool.name!)) throw new Error('GATEWAY_MANAGED_TOOL_SCHEMA_INVALID');
        names.add(tool.name!); return gatewayReceiptSha256(value);
      }) ?? OPENCLAW_NATIVE_FILE_TOOL_HASHES;
      if (!hashes.length || hashes.length > 4) throw new Error('GATEWAY_MANAGED_TOOL_SCHEMA_INVALID');
      const roleBootstrap = await loadGatewayRoleBootstrap(input.pack, input.project, input.node);
      input.signal.throwIfAborted();
      directory = path.join(root, gatewayReceiptSha256({ requestKey: input.idempotencyKey }));
      await mkdir(directory, { mode: 0o700 }); // An existing claim is never deleted or reused.
      const receiptFile = path.join(directory, 'receipts.jsonl');
      const readReceipts = async () => {
        try { return (await readFile(receiptFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as GatewayBrokerReceipt); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
      };
      broker = await this.options.startBroker({ apiKey: this.options.apiKey, sessionId: path.basename(directory),
        policy: { mode: 'native-tools', toolDefinitionHashes: hashes }, maxRequests,
        budgetUsd, maxRequestBytes: limits.maxRequestBytes, maxOutputTokens, requestReserveUsd, timeoutMs: 180_000, markDispatched,
        claimSession: async () => { const file = await open(path.join(directory!, 'session.claim'), 'wx', 0o600);
          try { await file.writeFile('CrewOS managed Gateway attempt\n'); await file.sync(); } finally { await file.close(); } },
        recordReceipt: async receipt => { const file = await open(receiptFile, 'a', 0o600);
          try { await file.writeFile(JSON.stringify(receipt) + '\n'); await file.sync(); } finally { await file.close(); } }, readReceipts });
      input.signal.addEventListener('abort', aborted, { once: true });
      if (input.signal.aborted) { aborted(); input.signal.throwIfAborted(); }
      host = await (this.options.launchHost ?? launchManagedGateway)({ directory, nodePath: this.options.nodePath,
        openclawEntry: this.options.openclawEntry, dockerHost: this.options.dockerHost, sandboxImage: this.options.sandboxImage,
        brokerBaseUrl: broker.baseUrl, capability: broker.capability, maxOutputTokens, roleBootstrap, signal: input.signal });
      if (input.signal.aborted) { aborted(); input.signal.throwIfAborted(); }
      this.db.transaction(() => {
        const current = row();
        if (current && (current.state !== 'completed' || gatewayReceiptSha256(current) !== gatewayReceiptSha256(prior))) {
          throw new Error('GATEWAY_MANAGED_SESSION_CHANGED');
        }
        if (current) {
          this.db.emitEvent(input.project.id, 'gateway_runtime_session_archived', { prior: current, nextRequestKey: input.idempotencyKey });
          this.db.raw.prepare("DELETE FROM runtime_sessions WHERE project_id=? AND role_id=? AND runtime_kind='openclaw' AND state='completed'")
            .run(input.project.id, roleId);
        }
      });
      const executor = new OpenClawGatewayExecutor(this.db, host.gateway,
        { [`${input.pack.manifest.id}:${roleId}`]: 'crewos' }, { wikiContext: this.options.wikiContext,
          maxResponseTokens: maxOutputTokens,
          managedExpectedWorkspace: path.join(directory, 'workspace'),
          brokerBinding: { expectedLocalBaseUrl: broker.baseUrl, pricingOrigin: 'https://opencode.ai/inference/go/openai/v1' } });
      try { result = await executor.execute({ ...input, runtimeAttempt: { ...input.runtimeAttempt, markDispatched } }); }
      catch (error) { failure = error; }
      const session = row();
      if (session) {
        await host.gateway.request('sessions.abort', { key: session.session_key, agentId: 'crewos', clearQueued: true }, { timeoutMs: 5_000 });
        await verifyGatewaySessionIdle(host.gateway, 'crewos', session.session_key, session.session_id, AbortSignal.timeout(5_000));
        idle = true;
      }
      await closeBroker(); await stopHost(); closed = true;
      receipts = await readReceipts();
    } catch (error) { failure = error; }
    finally {
      input.signal.removeEventListener('abort', aborted);
      if (!closed) {
        try { await closeBroker(); } catch { /* Closure uncertainty is fail-closed below. */ }
        try { await stopHost(); } catch { /* Never turn an unconfirmed process exit into settled. */ }
        if (directory) {
          try { receipts = (await readFile(path.join(directory, 'receipts.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
          catch { /* Missing journal is unknown after dispatch. */ }
        }
      }
    }
    const costs = new Map<string, number>();
    for (const receipt of receipts) if (money(receipt.costUsd)) costs.set(receipt.requestId, Math.max(costs.get(receipt.requestId) ?? 0, receipt.costUsd));
    // A failed fsync may leave only the intent on disk after a real paid reply.
    // Keep the broker's trusted in-memory list cost; missing durable proof still blocks settlement.
    let reportedCost: unknown; let reportedSnapshot: ReturnType<GatewayBroker['snapshot']> | undefined;
    try { reportedSnapshot = broker?.snapshot(); reportedCost = reportedSnapshot?.costUsd; } catch { /* Durable known costs below remain intact. */ }
    const knownCost = Math.max([...costs.values()].reduce((a, b) => a + b, 0), money(reportedCost) ? reportedCost : 0);
    const errorCode = ownerSignal.aborted ? 'GATEWAY_ABORTED' : deadline.aborted ? 'GATEWAY_TIME_LIMIT'
      : nativeRequestLimitReached(reportedSnapshot, effectiveMaxRequests) ? 'GATEWAY_REQUEST_LIMIT'
      : failure instanceof Error ? failure.message.match(/^[A-Z][A-Z0-9_]+/)?.[0] : undefined;
    const tokenRows = [...new Map(receipts.filter(receipt => receipt.status !== 'started')
      .map(receipt => [receipt.requestId, receipt])).values()].filter(receipt =>
      count(receipt.inputTokens) && count(receipt.outputTokens) && count(receipt.cacheReadTokens)
      && receipt.cacheReadTokens <= receipt.inputTokens);
    const reportedTokens = (key: 'inputTokens' | 'outputTokens' | 'cacheReadTokens') =>
      tokenRows.reduce((sum, receipt) => sum + receipt[key]!, 0);
    const fail = (code: string, outcome: 'not_started' | 'settled' | 'unknown', proof?: RuntimeUsageProof) =>
      new RuntimeExecutionError(code, knownCost, 'gpt-6-luna',
        Math.max(0, reportedTokens('inputTokens') - reportedTokens('cacheReadTokens')),
        reportedTokens('outputTokens'), reportedTokens('cacheReadTokens'),
        { attemptId: input.runtimeAttempt?.attemptId, outcome, ...(proof ? { usageProof: proof } : {}) });
    if (!dispatched) throw failure instanceof RuntimeExecutionError ? failure : fail(errorCode ?? 'GATEWAY_MANAGED_NOT_STARTED', 'not_started');
    try {
      const snapshot = broker!.snapshot();
      const started = receipts.filter(receipt => receipt.status === 'started');
      const completed = receipts.filter(receipt => receipt.status === 'completed');
      const neverForwarded = closed && idle && snapshot.attempted === 0 && snapshot.completed === 0
        && snapshot.unknown === 0 && snapshot.costUsd === 0 && receipts.length === 0;
      if (!closed || !idle || (!started.length && !neverForwarded) || snapshot.unknown || snapshot.attempted !== snapshot.completed
        || receipts.some(receipt => receipt.status === 'unknown')
        || receipts.length !== started.length + completed.length
        || started.length !== snapshot.attempted || completed.length !== started.length
        || new Set(started.map(item => item.requestId)).size !== started.length
        || new Set(started.map(item => item.ordinal)).size !== started.length
        || started.some(item => !count(item.ordinal) || item.ordinal < 1 || item.ordinal > started.length)
        || new Set(completed.map(item => item.requestId)).size !== completed.length
        || completed.some(item => item.usageComplete !== true || item.provider !== 'opencode-go' || item.model !== 'gpt-6-luna'
          || item.inputTokenSemantics !== 'provider-inclusive-input' || item.usageSource !== 'vendor_list_cost'
          || !money(item.costUsd) || !count(item.inputTokens) || !count(item.outputTokens) || !count(item.cacheReadTokens)
          || item.cacheReadTokens > item.inputTokens
          || (item.errorCode !== undefined && !withheldResponses.has(item.errorCode))
          || !started.some(start => start.requestId === item.requestId && start.ordinal === item.ordinal))
        || Math.abs(knownCost - snapshot.costUsd) > 1e-10) throw new Error('GATEWAY_BROKER_RECEIPTS_INCOMPLETE');
      const withheld = completed.filter(item => item.errorCode !== undefined);
      const forwarded = completed.filter(item => item.errorCode === undefined);
      if (withheld.length > 1 || (withheld.length && withheld[0]!.ordinal !== Math.max(...started.map(item => item.ordinal)))) {
        throw new Error('GATEWAY_BROKER_RECEIPTS_INCOMPLETE');
      }
      const event = this.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='gateway_metering_final' AND json_extract(payload_json,'$.requestKey')=? ORDER BY seq DESC LIMIT 1")
        .get(input.project.id, input.idempotencyKey) as { payload_json: string } | undefined;
      const measured = event && (JSON.parse(event.payload_json) as { budget?: Record<string, unknown> }).budget;
      const totals = (key: 'inputTokens' | 'outputTokens' | 'cacheReadTokens') => forwarded.reduce((sum, item) => sum + item[key]!, 0);
      const noForwardedResponse = withheld.length === 1 && forwarded.length === 0;
      if (!neverForwarded && (!noForwardedResponse || event) && (!measured || !['inputTokens', 'cacheWriteTokens', 'cacheReadTokens', 'outputTokens'].every(key => count(measured[key]))
        || Number(measured.inputTokens) + Number(measured.cacheReadTokens) + Number(measured.cacheWriteTokens) !== totals('inputTokens')
        || measured.outputTokens !== totals('outputTokens') || measured.cacheReadTokens !== totals('cacheReadTokens'))) throw new Error('GATEWAY_BROKER_USAGE_MISMATCH');
      const payload = { requestKey: input.idempotencyKey, attemptId: input.runtimeAttempt!.attemptId,
        receipts, snapshot, brokerReceiptsSha256: gatewayReceiptSha256(receipts),
        gatewayMeteringSha256: event ? gatewayReceiptSha256(JSON.parse(event.payload_json)) : null,
        gatewayBudgetAudit: measured ?? null, vendorNeverDispatched: neverForwarded,
        gatewayMetering: event ? JSON.parse(event.payload_json) : null,
        nativeAudit: neverForwarded ? 'vendor_never_dispatched'
          : noForwardedResponse && !event ? 'unavailable_no_forwarded_response' : 'matched_forwarded_subtotal',
        forwardedRequestOrdinals: forwarded.map(item => item.ordinal),
        withheldRequestOrdinals: withheld.map(item => item.ordinal),
        costUsd: knownCost, gatewayIdle: true, brokerClosed: true, hostExited: true };
      const key = `gateway-broker:${input.idempotencyKey}`;
      this.db.emitEvent(input.project.id, 'gateway_broker_receipts', payload, key);
      const persisted = this.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND dedup_key=? AND kind='gateway_broker_receipts'")
        .get(input.project.id, key) as { payload_json: string } | undefined;
      if (!persisted || gatewayReceiptSha256(JSON.parse(persisted.payload_json)) !== gatewayReceiptSha256(payload)) throw new Error('GATEWAY_BROKER_PROOF_PERSIST_FAILED');
      const proof: RuntimeUsageProof = { source: 'gateway_broker_receipts', requestKey: input.idempotencyKey,
        receiptSha256: gatewayReceiptSha256(JSON.parse(persisted.payload_json)), settled: true, usageComplete: true };
      const session = row();
      if (!session || session.request_key !== input.idempotencyKey) throw new Error('GATEWAY_MANAGED_SESSION_CHANGED');
      this.db.transaction(() => {
        this.db.raw.prepare("UPDATE runtime_sessions SET state='completed',active_run_id=NULL WHERE project_id=? AND role_id=? AND runtime_kind='openclaw' AND request_key=?")
          .run(input.project.id, roleId, input.idempotencyKey);
        this.db.emitEvent(input.project.id, 'gateway_managed_attempt_closed', { requestKey: input.idempotencyKey,
          vendorNeverDispatched: neverForwarded, usageProof: proof });
      });
      if (neverForwarded) throw fail(errorCode ?? 'GATEWAY_ZERO_VENDOR_REQUESTS', 'settled', proof);
      if (withheld.length) throw fail(withheld[0]!.errorCode === 'ACP_BROKER_VENDOR_INCOMPLETE'
        ? 'GATEWAY_VENDOR_RESPONSE_INCOMPLETE' : 'GATEWAY_VENDOR_LIMIT_BREACH', 'settled', proof);
      if (failure || !result) throw fail(errorCode ?? 'GATEWAY_MANAGED_NO_RESULT', 'settled', proof);
      return { ...result, costUsd: knownCost, usageProof: proof };
    } catch (error) {
      if (error instanceof RuntimeExecutionError) throw error;
      try { this.db.raw.prepare("UPDATE runtime_sessions SET state='unknown' WHERE project_id=? AND role_id=? AND runtime_kind='openclaw' AND request_key=?")
        .run(input.project.id, roleId, input.idempotencyKey); } catch { /* The outer durable attempt is still unknown. */ }
      throw fail(error instanceof Error ? error.message : 'GATEWAY_MANAGED_UNKNOWN', 'unknown');
    }
  }
}
