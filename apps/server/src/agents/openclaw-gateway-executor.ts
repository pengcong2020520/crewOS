import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { RoleExecutor, ExecutionResult } from '../engine/workflow.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { RoleToolWorkspace } from './role-tool-workspace.js';
import { RuntimeExecutionError, type RuntimeUsageProof } from './runtime-error.js';
import { buildExternalRoleContext, type GatewayWikiContextProvider } from './external-role-context.js';
import type { GatewayEvent, GatewayRpc } from './openclaw-gateway-transport.js';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyGatewayHostPolicy, verifyGatewaySessionEntry, verifyGatewaySessionIdle,
  verifyGatewaySessionTools } from './openclaw-host-policy.js';
import { estimateGatewayDelta, gatewayReceiptSha256, gatewayTokenKeys, readGatewayPricingPolicy, restoreGatewaySnapshot,
  type GatewayMeasuredUsage, type GatewayMeteringSnapshot, type GatewayPricingPolicy,
  type TrustedGatewayBrokerBinding } from './openclaw-gateway-metering.js';

// Optional compatibility additions until the root integrates the public RoleExecutor types.
type ExecuteInput = Parameters<RoleExecutor['execute']>[0] & {
  runtimeAttempt?: { attemptId: string; markDispatched(): void };
};
type GatewayExecutionResult = ExecutionResult & { usageProof: RuntimeUsageProof };
type SessionRow = { session_key: string; session_id: string | null; agent_id: string | null;
  request_key: string | null; active_run_id: string | null; state: string; baseline_cost_usd: number;
  baseline_input_tokens: number; baseline_output_tokens: number; baseline_cache_read_tokens: number };
type SessionCreation = { ok: boolean; key: string; sessionId?: string; runStarted?: boolean; entry?: unknown };
type AgentAck = { runId?: string; status?: string };
type AgentWait = { runId: string; status: string; error?: string };
type UsageRow = { key: string; sessionId?: string; model?: string; modelProvider?: string; usage: null | {
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
  modelUsage?: Array<{ provider: string; model: string }>;
  totalCost: number; missingCostEntries: number;
  staleSince?: number; refreshing?: boolean } };
type UsageResponse = { sessions: UsageRow[]; partial?: unknown; cacheStatus?: { status?: string } };
type FileResponse = { sessionKey: string; file: { path: string; workspacePath?: string; missing: boolean;
  content?: string; hash?: string; contentEncoding?: string } };

function safeMoney(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value >= 0; }
function safeTokens(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }

const fileTools = new Set(['read', 'write', 'edit', 'apply_patch']);
const simpleToolCallId = /^[a-zA-Z0-9._:-]{1,128}$/;
const openAiResponsesToolCallId = /^call_[A-Za-z0-9_-]{1,59}\|fc_[A-Za-z0-9_-]{1,61}$/;
type ToolAudit = { tool: string; status: 'observed' | 'started' | 'succeeded' | 'failed'; phase?: 'start' | 'result' };
const observedTool: ToolAudit = { tool: 'openclaw_agent_tool', status: 'observed' };

/** Project only the pinned OpenClaw tool stream's enum metadata. Never retain args, result, path or call ID. */
export function projectOpenClawToolAudit(data: unknown, pending: ReadonlyMap<string, string>):
{ audit: ToolAudit; pending: ReadonlyMap<string, string> } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { audit: observedTool, pending };
  const row = data as Record<string, unknown>;
  const id = row.toolCallId;
  if (typeof id !== 'string' || ![simpleToolCallId, openAiResponsesToolCallId]
    .some(pattern => pattern.exec(id)?.[0] === id)) return { audit: observedTool, pending };
  const next = new Map(pending);
  if (row.phase === 'result') next.delete(id);
  if (typeof row.name !== 'string' || !fileTools.has(row.name)) return { audit: observedTool, pending: next };
  if (row.phase === 'start' && row.isError === undefined && !pending.has(id) && next.size < 128) {
    next.set(id, row.name);
    return { audit: { tool: row.name, phase: 'start', status: 'started' }, pending: next };
  }
  if (row.phase === 'result' && pending.get(id) === row.name && typeof row.isError === 'boolean') {
    return { audit: { tool: row.name, phase: 'result', status: row.isError ? 'failed' : 'succeeded' }, pending: next };
  }
  return { audit: observedTool, pending: next };
}

export class OpenClawGatewayExecutor implements RoleExecutor {
  constructor(readonly db: CrewDb, readonly gateway: GatewayRpc,
    readonly agentMap: Readonly<Record<string, string>>,
    readonly options: { wikiContext?: GatewayWikiContextProvider; brokerBinding?: TrustedGatewayBrokerBinding;
      maxResponseTokens?: number; managedExpectedWorkspace?: string } = {}) {}

  private row(project: ProjectRow, roleId: string): SessionRow | undefined {
    return this.db.raw.prepare('SELECT * FROM runtime_sessions WHERE project_id=? AND role_id=? AND runtime_kind=?')
      .get(project.id, roleId, 'openclaw') as SessionRow | undefined;
  }

  private saveSession(project: ProjectRow, roleId: string, agentId: string, sessionKey: string, sessionId: string): void {
    this.db.raw.prepare(`INSERT INTO runtime_sessions
      (project_id,role_id,runtime_kind,session_key,session_id,agent_id,state,updated_at)
      VALUES (?,?,?,?,?,?,'idle',?)
      ON CONFLICT(project_id,role_id,runtime_kind) DO UPDATE SET
      session_id=excluded.session_id,agent_id=excluded.agent_id,updated_at=excluded.updated_at`)
      .run(project.id, roleId, 'openclaw', sessionKey, sessionId, agentId, new Date().toISOString());
  }

  private mark(project: ProjectRow, roleId: string, state: string, requestKey: string | null,
    runId: string | null, baseline: { costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number }): void {
    this.db.raw.prepare(`UPDATE runtime_sessions SET state=?,request_key=?,active_run_id=?,baseline_cost_usd=?,
      baseline_input_tokens=?,baseline_output_tokens=?,baseline_cache_read_tokens=?,updated_at=?
      WHERE project_id=? AND role_id=? AND runtime_kind='openclaw'`)
      .run(state, requestKey, runId, baseline.costUsd, baseline.inputTokens,
        baseline.outputTokens, baseline.cacheReadTokens, new Date().toISOString(), project.id, roleId);
  }

  private async usage(sessionKey: string, sessionId: string, agentId: string, allowEmpty: boolean,
    signal: AbortSignal, pricing?: GatewayPricingPolicy): Promise<GatewayMeasuredUsage> {
    const readinessTimeout = AbortSignal.timeout(8_000);
    const usageSignal = AbortSignal.any([signal, readinessTimeout]);
    let report: UsageResponse | undefined;
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        usageSignal.throwIfAborted();
        report = await this.gateway.request<UsageResponse>('sessions.usage',
          { key: sessionKey, agentId, range: 'all', groupBy: 'instance', limit: 1 },
          { signal: usageSignal, timeoutMs: 3_000 });
        if (report.cacheStatus?.status !== 'refreshing') break;
        if (attempt < 7) await delay(Math.min(200 * 2 ** attempt, 1_000), undefined, { signal: usageSignal });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (readinessTimeout.aborted) throw new Error('GATEWAY_USAGE_STALE');
      throw error;
    }
    if (!report) throw new Error('GATEWAY_USAGE_STALE');
    if (report.partial || report.cacheStatus?.status !== 'fresh')
      throw new Error('GATEWAY_USAGE_STALE');
    const row = report.sessions.find((item) => item.key === sessionKey || item.sessionId === sessionId);
    if (row?.sessionId && row.sessionId !== sessionId) throw new Error('GATEWAY_SESSION_CHANGED');
    if (!row?.usage) {
      if (allowEmpty && (!report.sessions.length || (row && !row.usage)))
        return { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      throw new Error('GATEWAY_COST_UNKNOWN');
    }
    const usage = row.usage;
    if (!safeMoney(usage.totalCost) || !safeTokens(usage.input) || !safeTokens(usage.output)
      || !safeTokens(usage.cacheRead) || !safeTokens(usage.cacheWrite) || !safeTokens(usage.totalTokens)
      || usage.totalTokens !== usage.input + usage.output + usage.cacheRead + usage.cacheWrite
      || !safeTokens(usage.missingCostEntries)
      || usage.missingCostEntries || usage.staleSince || usage.refreshing) throw new Error('GATEWAY_COST_UNKNOWN');
    // A fresh empty native session has explicit zero usage but no model metadata yet.
    const emptyBaseline = allowEmpty && usage.totalTokens === 0 && usage.totalCost === 0;
    if (pricing && ((row.model !== undefined && row.model !== pricing.model)
      || (row.modelProvider !== undefined && row.modelProvider !== pricing.providerId)
      || (!emptyBaseline && (row.model !== pricing.model || row.modelProvider !== pricing.providerId))
      || (usage.totalTokens > 0 && (!Array.isArray(usage.modelUsage) || usage.modelUsage.length !== 1
        || usage.modelUsage[0]?.model !== pricing.model || usage.modelUsage[0]?.provider !== pricing.providerId))))
      throw new Error('GATEWAY_PRICING_UNVERIFIED');
    return { costUsd: usage.totalCost, inputTokens: usage.input,
      outputTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite, model: row.model };
  }

  private meteringSnapshot(projectId: string, sessionId: string, requestKey?: string): unknown {
    const row = this.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
      AND kind=? AND json_extract(payload_json,'$.sessionId')=?
      AND (? IS NULL OR json_extract(payload_json,'$.requestKey')=?) ORDER BY seq DESC LIMIT 1`)
      .get(projectId, requestKey ? 'gateway_metering_baseline' : 'gateway_metering_final',
        sessionId, requestKey ?? null, requestKey ?? null) as { payload_json: string } | undefined;
    return row ? JSON.parse(row.payload_json) : undefined;
  }

  private async waitForRun(runId: string, signal: AbortSignal): Promise<void> {
    while (true) {
      signal.throwIfAborted();
      const waited = await this.gateway.request<AgentWait>('agent.wait', { runId, timeoutMs: 30_000 },
        { signal, timeoutMs: 35_000 });
      if (waited.runId !== runId) throw new Error('GATEWAY_RUN_CHANGED');
      if (waited.status === 'timeout' || waited.status === 'pending') continue;
      if (waited.status !== 'ok') throw new Error('GATEWAY_RUN_FAILED');
      return;
    }
  }

  async execute(input: ExecuteInput): Promise<GatewayExecutionResult> {
    try { return await this.executeTurn(input); }
    catch (error) {
      if (error instanceof RuntimeExecutionError) throw error;
      const message = error instanceof Error ? error.message : '';
      throw new RuntimeExecutionError(message.match(/^([A-Z][A-Z0-9_]+)(?::|$)/)?.[1] ?? 'GATEWAY_RUNTIME_FAILED',
        0, 'openclaw', 0, 0, 0, { attemptId: input.runtimeAttempt?.attemptId, outcome: 'not_started' });
    }
  }

  private async executeTurn(input: ExecuteInput): Promise<GatewayExecutionResult> {
    const { project, node, pack, workspace, signal } = input;
    const role = pack.manifest.roles.find((item) => item.id === node.role);
    if (!role || role.runtime !== 'openclaw' || !node.outputs?.length) throw new Error('GATEWAY_NODE_UNSUPPORTED');
    const agentId = this.agentMap[`${pack.manifest.id}:${role.id}`];
    if (!agentId || !/^[a-z][a-z0-9-]*$/.test(agentId)) throw new Error('GATEWAY_AGENT_UNMAPPED');
    const sessionKey = `agent:${agentId}:crewos:${project.id}:${role.id}`;
    const prior = this.row(project, role.id);
    if (prior && (prior.session_key !== sessionKey || prior.agent_id !== agentId || !prior.session_id))
      throw new Error('GATEWAY_SESSION_CHANGED');
    if (prior && (!['idle', 'completed', 'running'].includes(prior.state)
      || prior.state === 'running' && !prior.active_run_id)) {
      throw new RuntimeExecutionError('GATEWAY_OUTCOME_UNKNOWN', 0, 'openclaw', 0, 0, 0,
        { attemptId: input.runtimeAttempt?.attemptId, outcome: 'unknown' });
    }
    if (prior?.state === 'running' && prior.request_key !== input.idempotencyKey) {
      throw new RuntimeExecutionError('GATEWAY_ATTEMPT_CHANGED', 0, 'openclaw', 0, 0, 0,
        { attemptId: input.runtimeAttempt?.attemptId, outcome: 'unknown' });
    }
    const toolWorkspace = new RoleToolWorkspace(workspace, pack, node);
    await toolWorkspace.prepare();
    // Only a newly created, attempt-private Managed host may use the short model-facing path.
    const managedWorkspace = this.options.managedExpectedWorkspace;
    if (managedWorkspace !== undefined && (!this.options.brokerBinding || !path.isAbsolute(managedWorkspace)
      || path.resolve(managedWorkspace) !== managedWorkspace || path.basename(managedWorkspace) !== 'workspace'
      || prior)) throw new Error('GATEWAY_MANAGED_WORKSPACE_UNVERIFIED');
    const outputPrefix = managedWorkspace === undefined
      ? `outputs/${hash(`attempt:${input.idempotencyKey}`)}` : 'outputs/current';
    const context = await buildExternalRoleContext(this.db, input, { wikiContext: this.options.wikiContext,
      ...(this.options.maxResponseTokens ? { runtimeInstructions:
        `只使用私有会话实际提供的 read/write/edit/apply_patch 文件工具，不调用 shell 或网络。每次模型响应上限 ${this.options.maxResponseTokens} output tokens；长文档按本节点声明路径分块 write/edit，每次工具参数保持在单响应额度内，先短写再分段补全，不在一次调用中塞入超限全文。请求次数与总预算仍受原门禁约束，未完整写入或失败时不得虚构成功。` } : {}),
      outputPathForArtifact: artifact => `${outputPrefix}/${artifact.path}` });
    const prompt = context.prompt;
    const outputPaths = context.outputs.map(artifact => ({ id: artifact.id, path: `${outputPrefix}/${artifact.path}` }));
    const cap = Math.min(project.step_limit_usd, project.budget_limit_usd - project.spent_usd,
      node.agentLimits?.maxCostUsd ?? Infinity);
    if (!Number.isFinite(cap) || cap <= 0) throw new Error('BUDGET_CIRCUIT_OPEN');
    const duration = AbortSignal.timeout(node.agentLimits?.maxDurationMs ?? 600_000);
    const runSignal = AbortSignal.any([signal, duration]);
    let runId: string | undefined = prior?.state === 'running' ? prior.active_run_id ?? undefined : undefined;
    let sessionId: string | undefined;
    let baseline: Awaited<ReturnType<OpenClawGatewayExecutor['usage']>> | undefined;
    let finalUsage: Awaited<ReturnType<OpenClawGatewayExecutor['usage']>> | undefined;
    let pricing: GatewayPricingPolicy | undefined;
    let accounting: ReturnType<typeof estimateGatewayDelta> | undefined;
    let dispatched = prior?.state === 'running';
    let remoteIdleConfirmed = false;
    let recoveryLedgerFailed = false;
    let usageProof: RuntimeUsageProof | undefined;
    let eventGap = false;
    const seenEvents = new Set<number>();
    let toolStarts: ReadonlyMap<string, string> = new Map();
    const unsubscribe = this.gateway.subscribe((event: GatewayEvent) => {
      if (event.event === 'gap') { eventGap = true; return; }
      const payload = event.payload as { runId?: string; stream?: string; seq?: number; data?: unknown } | undefined;
      if (event.event !== 'agent' || !runId || payload?.runId !== runId || payload.stream !== 'tool'
        || !safeTokens(payload.seq) || seenEvents.has(payload.seq)) return;
      seenEvents.add(payload.seq);
      const projected = projectOpenClawToolAudit(payload.data, toolStarts);
      toolStarts = projected.pending;
      this.db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: role.id,
        ...projected.audit, remoteRunId: runId, remoteSeq: payload.seq },
      `openclaw:${runId}:${payload.seq}`);
    });
    const fail = (code: string) => new RuntimeExecutionError(code,
      accounting?.costUsd ?? 0,
      finalUsage?.model ?? 'openclaw',
      finalUsage && baseline ? Math.max(0, finalUsage.inputTokens - baseline.inputTokens) : 0,
      finalUsage && baseline ? Math.max(0, finalUsage.outputTokens - baseline.outputTokens) : 0,
      finalUsage && baseline ? Math.max(0, finalUsage.cacheReadTokens - baseline.cacheReadTokens) : 0,
      { attemptId: input.runtimeAttempt?.attemptId,
        outcome: !dispatched ? 'not_started' : remoteIdleConfirmed && usageProof && !recoveryLedgerFailed ? 'settled' : 'unknown',
        ...(remoteIdleConfirmed && usageProof && !recoveryLedgerFailed ? { usageProof } : {}) });
    const recordAccounting = () => {
      if (!pricing || !baseline || !finalUsage || !sessionId || !runId) return;
      accounting = estimateGatewayDelta(pricing, baseline, finalUsage);
      const requestKey = this.row(project, role.id)?.request_key;
      if (!requestKey || requestKey !== input.idempotencyKey) throw new Error('GATEWAY_METERING_BASELINE_UNKNOWN');
      const snapshot: GatewayMeteringSnapshot = { schemaVersion: 1, usageSource: 'gateway_estimate',
        roleId: role.id, sessionKey, sessionId, requestKey, runId, pricing, usage: finalUsage };
      const payload = { ...snapshot, budget: accounting };
      const dedupKey = `gateway-metering-final:${sessionId}:${requestKey}`;
      this.db.emitEvent(project.id, 'gateway_metering_final', payload, dedupKey);
      const persisted = this.db.raw.prepare(`SELECT payload_json FROM project_events
        WHERE project_id=? AND kind='gateway_metering_final' AND dedup_key=?`)
        .get(project.id, dedupKey) as { payload_json: string } | undefined;
      if (!persisted) throw new Error('GATEWAY_METERING_RECEIPT_MISSING');
      const receiptSha256 = gatewayReceiptSha256(JSON.parse(persisted.payload_json));
      if (receiptSha256 !== gatewayReceiptSha256(payload)) throw new Error('GATEWAY_METERING_RECEIPT_CONFLICT');
      if (remoteIdleConfirmed) usageProof = { source: 'gateway_usage', requestKey: input.idempotencyKey,
        receiptSha256, settled: true, usageComplete: true };
    };
    try {
      const hostPolicyHash = await verifyGatewayHostPolicy(this.gateway, agentId, runSignal);
      if (managedWorkspace !== undefined && hostPolicyHash.workspace !== managedWorkspace)
        throw new Error('GATEWAY_MANAGED_WORKSPACE_UNVERIFIED');
      pricing = await readGatewayPricingPolicy(this.gateway, agentId, hostPolicyHash.hash, runSignal, this.options.brokerBinding);
      const creationParams = {
        key: sessionKey, agentId, idempotencyKey: hash(`session:${sessionKey}`), permissionMode: 'guarded',
        communication: { send: 'never', receive: 'never' },
      };
      const created = await this.gateway.request<SessionCreation>('sessions.create', creationParams, { signal: runSignal });
      if (!created.ok || created.key !== sessionKey || !created.sessionId) throw new Error('GATEWAY_SESSION_CREATE_INVALID');
      const entry = verifyGatewaySessionEntry(created, sessionKey, hostPolicyHash, prior?.session_id ?? undefined);
      if (!prior && (entry.totalTokens !== 0 || entry.totalTokensFresh !== true)) throw new Error('GATEWAY_OUTCOME_UNKNOWN');
      sessionId = created.sessionId;
      if (prior && (prior.session_key !== sessionKey || prior.session_id !== sessionId || prior.agent_id !== agentId))
        throw new Error('GATEWAY_SESSION_CHANGED');
      if (!prior) this.saveSession(project, role.id, agentId, sessionKey, sessionId);
      if (prior && !['idle', 'completed', 'running'].includes(prior.state))
        throw new Error('GATEWAY_OUTCOME_UNKNOWN');
      const observedUsage = await this.usage(sessionKey, sessionId, agentId, true, runSignal, pricing);
      if (!prior && (observedUsage.costUsd !== 0 || observedUsage.inputTokens !== 0
        || observedUsage.outputTokens !== 0 || observedUsage.cacheReadTokens !== 0 || observedUsage.cacheWriteTokens !== 0))
        throw new Error('GATEWAY_OUTCOME_UNKNOWN');
      let persisted: GatewayMeteringSnapshot | undefined;
      if (prior) {
        const value = this.meteringSnapshot(project.id, sessionId,
          prior.state === 'running' ? prior.request_key ?? '' : undefined);
        if (value !== undefined || prior.state === 'running' || observedUsage.costUsd !== 0
          || gatewayTokenKeys.some((key) => observedUsage[key] !== 0)) {
          persisted = restoreGatewaySnapshot(value, { roleId: role.id, sessionKey, sessionId,
            ...(prior.state === 'running' ? { requestKey: prior.request_key ?? '' } : {}) }, pricing);
          if (prior.state !== 'running' && gatewayTokenKeys.some((key) => observedUsage[key] !== persisted!.usage[key]))
            throw new Error('GATEWAY_OUTCOME_UNKNOWN');
        }
      }
      await verifyGatewaySessionIdle(this.gateway, agentId, sessionKey, sessionId, runSignal,
        prior?.state === 'running' ? prior.active_run_id ?? undefined : undefined);
      const fresh = await this.gateway.request<SessionCreation>('sessions.create',
        { key: sessionKey, agentId, idempotencyKey: randomUUID() }, { signal: runSignal, timeoutMs: 5_000 });
      verifyGatewaySessionEntry(fresh, sessionKey, hostPolicyHash, sessionId);
      await verifyGatewaySessionTools(this.gateway, agentId, sessionKey, runSignal);
      await verifyGatewayHostPolicy(this.gateway, agentId, runSignal, hostPolicyHash);
      if (prior?.state === 'running' && prior.active_run_id) {
        runId = prior.active_run_id;
        baseline = persisted!.usage;
        if (gatewayTokenKeys.some((key) => observedUsage[key] < baseline![key]))
          throw new Error('GATEWAY_COST_ROLLBACK');
      } else {
        if (prior?.state === 'running') throw new Error('GATEWAY_OUTCOME_UNKNOWN');
        baseline = observedUsage;
        // The outer durable executor owns this stable attempt-specific key.
        const requestKey = input.idempotencyKey;
        const snapshot: GatewayMeteringSnapshot = { schemaVersion: 1, usageSource: 'gateway_estimate',
          roleId: role.id, sessionKey, sessionId, requestKey, pricing, usage: baseline };
        this.db.transaction(() => {
          this.mark(project, role.id, 'dispatching', requestKey, null, baseline!);
          if (!this.db.emitEvent(project.id, 'gateway_metering_baseline', snapshot,
            `gateway-metering-baseline:${sessionId}:${requestKey}`)) throw new Error('GATEWAY_METERING_BASELINE_UNKNOWN');
          input.runtimeAttempt?.markDispatched();
        });
        // Mark before awaiting the ACK: transport failure may still mean a paid dispatch.
        dispatched = true;
        const accepted = await this.gateway.request<AgentAck>('agent', {
          agentId, sessionKey, expectedExistingSessionId: sessionId,
          createSessionIfMissing: false, idempotencyKey: requestKey,
          message: prompt, deliver: false,
        }, { signal: runSignal });
        if (!accepted.runId) throw new Error('GATEWAY_RUN_ACK_MISSING');
        runId = accepted.runId;
        this.mark(project, role.id, 'running', requestKey, runId, baseline);
      }
      await this.waitForRun(runId, runSignal);
      await verifyGatewaySessionIdle(this.gateway, agentId, sessionKey, sessionId, runSignal);
      remoteIdleConfirmed = true;
      finalUsage = await this.usage(sessionKey, sessionId, agentId, false, runSignal, pricing);
      recordAccounting();
      if (!usageProof) throw new Error('GATEWAY_METERING_RECEIPT_MISSING');
      const costUsd = accounting!.costUsd;
      // A managed broker enforces the real supplier cap before every request;
      // its caller bills vendor receipts. The Gateway catalog remains audit-only.
      if (!this.options.brokerBinding && (costUsd > cap || project.spent_usd + costUsd >= project.budget_limit_usd)) {
        throw fail('BUDGET_CIRCUIT_OPEN');
      }
      if (eventGap) throw new Error('GATEWAY_EVENT_GAP');
      await verifyGatewaySessionIdle(this.gateway, agentId, sessionKey, sessionId, runSignal);
      remoteIdleConfirmed = true;
      const settled = await this.gateway.request<SessionCreation>('sessions.create',
        { key: sessionKey, agentId, idempotencyKey: randomUUID() }, { signal: runSignal, timeoutMs: 5_000 });
      verifyGatewaySessionEntry(settled, sessionKey, hostPolicyHash, sessionId);
      await verifyGatewayHostPolicy(this.gateway, agentId, runSignal, hostPolicyHash);
      await verifyGatewaySessionTools(this.gateway, agentId, sessionKey, runSignal);
      const artifacts: Record<string, string> = {};
      for (const output of outputPaths) {
        runSignal.throwIfAborted();
        const remote = await this.gateway.request<FileResponse>('sessions.files.get',
          { sessionKey, agentId, path: output.path }, { signal: runSignal });
        if (remote.sessionKey !== sessionKey || remote.file.missing || remote.file.contentEncoding !== 'utf8'
          || typeof remote.file.content !== 'string' || !remote.file.content.trim()
          || Buffer.byteLength(remote.file.content, 'utf8') > 60_000
          || (remote.file.workspacePath ?? remote.file.path) !== output.path
          || Buffer.from(remote.file.content, 'utf8').toString('utf8') !== remote.file.content
          || remote.file.hash !== hash(remote.file.content)) throw new Error('GATEWAY_OUTPUT_INVALID');
        artifacts[output.id] = remote.file.content;
      }
      context.assertChanged(artifacts);
      for (const output of outputPaths) {
        runSignal.throwIfAborted();
        const proof = await toolWorkspace.writeOutput(output.id, artifacts[output.id]!);
        this.db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: role.id,
          tool: 'gateway_output_collect', artifactId: output.id, sha256: proof.sha256,
          bytes: proof.bytes, status: 'succeeded' });
      }
      runSignal.throwIfAborted();
      this.mark(project, role.id, 'completed', this.row(project, role.id)?.request_key ?? null, null, finalUsage);
      this.db.emitEvent(project.id, 'agent_execution', { nodeId: node.id, roleId: role.id, runtime: 'openclaw',
        remoteRunId: runId, model: finalUsage.model, inputTokens: finalUsage.inputTokens - baseline.inputTokens,
        outputTokens: finalUsage.outputTokens - baseline.outputTokens,
        cacheReadTokens: finalUsage.cacheReadTokens - baseline.cacheReadTokens,
        cacheWriteTokens: finalUsage.cacheWriteTokens - baseline.cacheWriteTokens,
        usageSource: 'gateway_estimate', pricing, actualCostVerified: false, costUsd });
      return { artifacts, costUsd, usageProof, modelUsed: finalUsage.model ?? 'openclaw',
        inputTokens: finalUsage.inputTokens - baseline.inputTokens,
        outputTokens: finalUsage.outputTokens - baseline.outputTokens,
        cacheReadTokens: finalUsage.cacheReadTokens - baseline.cacheReadTokens };
    } catch (error) {
      try {
        if (dispatched) {
          await this.gateway.request('sessions.abort', runId
            ? { key: sessionKey, runId, agentId, clearQueued: true } : { key: sessionKey, agentId, clearQueued: true },
          { timeoutMs: 10_000 }).catch(() => undefined);
        }
        if (dispatched && sessionId && !remoteIdleConfirmed) {
          try {
            await verifyGatewaySessionIdle(this.gateway, agentId, sessionKey, sessionId, AbortSignal.timeout(5_000));
            remoteIdleConfirmed = true;
          } catch { /* An ACK or local abort cannot prove that remote execution stopped. */ }
        }
        // Read final usage after the idle proof, so a cancelling model cannot add
        // tokens between a premature usage sample and the remote stop.
        if (dispatched && sessionId && baseline && !finalUsage) {
          finalUsage = await this.usage(sessionKey, sessionId, agentId, false, AbortSignal.timeout(10_000), pricing)
            .catch(() => undefined);
        }
        if (!usageProof && finalUsage && baseline) {
          try { recordAccounting(); } catch { /* known parsed usage is retained; unknown is explicit */ }
        }
        if (dispatched && (!finalUsage || !usageProof)) this.db.emitEvent(project.id, 'model_cost_unpriced',
          { nodeId: node.id, runtime: 'openclaw', remoteRunId: runId, reconciliationRequired: true });
        if (dispatched) this.mark(project, role.id, remoteIdleConfirmed && usageProof ? 'completed' : 'unknown',
          this.row(project, role.id)?.request_key ?? null, remoteIdleConfirmed && usageProof ? null : runId ?? null,
          remoteIdleConfirmed && finalUsage && usageProof ? finalUsage
            : baseline ?? { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
      } catch {
        // A paid request must never escape as a generic preflight failure when
        // recovery bookkeeping itself fails. The outer durable ledger keeps it blocked.
        recoveryLedgerFailed = dispatched;
        if (dispatched) {
          try { this.mark(project, role.id, 'unknown', this.row(project, role.id)?.request_key ?? null,
            runId ?? null, baseline ?? { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }); }
          catch { /* The caller still receives explicit unknown plus every known cost. */ }
        }
      }
      if (recoveryLedgerFailed) throw fail('GATEWAY_RECOVERY_LEDGER_FAILED');
      if (signal.aborted) throw fail('GATEWAY_ABORTED');
      if (duration.aborted) throw fail('GATEWAY_TIME_LIMIT');
      if (error instanceof RuntimeExecutionError) throw fail(error.message);
      const message = error instanceof Error ? error.message : '';
      throw fail(message.match(/^([A-Z][A-Z0-9_]+)(?::|$)/)?.[1] ?? 'GATEWAY_RUNTIME_FAILED');
    } finally { unsubscribe(); }
  }
}
