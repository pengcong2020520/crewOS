import { createHash, randomUUID } from 'node:crypto';
import type { CrewDb } from '../store/db.js';
import type { ExecutionResult, RoleExecutor } from '../engine/workflow.js';
import { RuntimeExecutionError, type RuntimeOutcome, type RuntimeUsageProof } from './runtime-error.js';

type Input = Parameters<RoleExecutor['execute']>[0];
interface Attempt {
  attempt_id: string; project_id: string; node_id: string; role_id: string; runtime_kind: string;
  pack_hash: string; request_key: string; owner_instance_id: string; state: string;
  owner_pid: number | null; dispatched_at: string | null; usage_proof_json: string | null;
  result_json: string | null; result_sha256: string | null; error_code: string | null;
  cost_usd: number; charged_usd: number; cost_known: number;
  input_tokens: number; output_tokens: number; cache_read_tokens: number;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const money = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const sourceFor = (_runtime: string): RuntimeUsageProof['source'] => 'broker_receipts';
export const callKeyFor = (requestKey: string, attemptId: string) => digest(`${requestKey}\0${attemptId}`);

function usageProof(value: unknown, runtime: string, requestKey: string): RuntimeUsageProof | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const proof = value as Partial<RuntimeUsageProof>;
  if (proof.source !== sourceFor(runtime) || proof.requestKey !== requestKey
    || typeof proof.receiptSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(proof.receiptSha256)
    || proof.settled !== true || proof.usageComplete !== true) return undefined;
  return { source: proof.source, requestKey: proof.requestKey, receiptSha256: proof.receiptSha256,
    settled: true, usageComplete: true };
}

function ownerDead(pid: number | null): boolean {
  if (!Number.isSafeInteger(pid) || pid! <= 0) return false;
  try { process.kill(pid!, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message.match(/^([A-Z][A-Z0-9_]+)/)?.[1] ?? 'RUNTIME_EXECUTION_FAILED'
    : 'RUNTIME_EXECUTION_FAILED';
}

function checkedResult(input: Input, result: ExecutionResult, proof: RuntimeUsageProof): string {
  const outputs = input.node.outputs ?? [];
  if (!money(result.costUsd) || !count(result.inputTokens) || !count(result.outputTokens)
    || !count(result.cacheReadTokens) || !result.artifacts || typeof result.artifacts !== 'object'
    || Array.isArray(result.artifacts) || Object.getPrototypeOf(result.artifacts) !== Object.prototype
    || !Object.keys(result.artifacts).every(id => outputs.includes(id))
    || !outputs.every(id => typeof result.artifacts[id] === 'string' && result.artifacts[id]!.trim()
      && Buffer.byteLength(result.artifacts[id]!, 'utf8') <= 60_000
      && Buffer.from(result.artifacts[id]!, 'utf8').toString('utf8') === result.artifacts[id])) {
    throw new Error('RUNTIME_RESULT_INVALID');
  }
  if (result.modelUsed !== undefined && (typeof result.modelUsed !== 'string' || !result.modelUsed
    || Buffer.byteLength(result.modelUsed, 'utf8') > 128 || /[\u0000-\u001f\u007f]/.test(result.modelUsed))) {
    throw new Error('RUNTIME_MODEL_ID_INVALID');
  }
  // Serialize only the reviewed receipt. Runtime SDK objects may carry raw
  // responses, private paths or credentials in extra fields.
  const json = JSON.stringify({ artifacts: Object.fromEntries(outputs.map(id => [id, result.artifacts[id]!])),
    costUsd: result.costUsd, modelUsed: result.modelUsed,
    inputTokens: result.inputTokens, outputTokens: result.outputTokens, cacheReadTokens: result.cacheReadTokens,
    usageProof: proof });
  if (Buffer.byteLength(json, 'utf8') > 4_000_000) throw new Error('RUNTIME_RESULT_TOO_LARGE');
  return json;
}

export interface RuntimeChargeContext {
  projectId: string; nodeId: string; roleId: string; runtime: string; packHash: string;
  attemptId?: string; costUsd: number;
}

/** Read-only counterpart to runtimeChargeDelta for an already booked attempt. */
export function confirmedAttemptOutcome(db: CrewDb, context: Omit<RuntimeChargeContext, 'runtime'>) {
  if (!context.attemptId) return;
  const row = db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(context.attemptId) as Attempt | undefined;
  if (!row || row.project_id !== context.projectId || row.node_id !== context.nodeId || row.role_id !== context.roleId ||
    row.pack_hash !== context.packHash || !money(context.costUsd) || row.cost_usd !== context.costUsd ||
    row.charged_usd !== row.cost_usd || !['pi', 'codex'].includes(row.runtime_kind)) return;
  if (row.state === 'not_started' && !row.cost_known && !row.cost_usd && row.dispatched_at === null &&
    row.usage_proof_json === null) return 'not_started';
  if (row.state !== 'settled' || row.cost_known !== 1 || !row.dispatched_at || !row.usage_proof_json) return;
  try {
    const proof = usageProof(JSON.parse(row.usage_proof_json), row.runtime_kind, callKeyFor(row.request_key, row.attempt_id));
    if (proof && JSON.stringify(proof) === row.usage_proof_json) return 'settled';
  } catch { /* Corrupt proof cannot authorize another attempt. */ }
}

/** Must be called with addCost inside one BEGIN IMMEDIATE transaction. */
export function runtimeChargeDelta(db: CrewDb, context: RuntimeChargeContext): number {
  const { projectId, nodeId, roleId, runtime, packHash, attemptId, costUsd } = context;
  if (!money(costUsd)) throw new Error('RUNTIME_COST_INVALID');
  if (!attemptId) {
    if ((runtime === 'pi' || runtime === 'codex') && costUsd > 0) throw new Error('RUNTIME_ATTEMPT_REQUIRED');
    return costUsd;
  }
  const row = db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(attemptId) as Attempt | undefined;
  if (!row || row.project_id !== projectId || row.node_id !== nodeId || row.role_id !== roleId
    || row.runtime_kind !== runtime || row.pack_hash !== packHash || !['settled', 'unknown', 'not_started'].includes(row.state)
    || row.cost_known !== (row.state === 'settled' ? 1 : 0) || !money(row.cost_usd) || !money(row.charged_usd)
    || Math.abs(row.cost_usd - costUsd) > 1e-9 || row.charged_usd > costUsd + 1e-9) {
    throw new Error('RUNTIME_CHARGE_UNVERIFIED');
  }
  if (row.state === 'not_started') {
    if (costUsd !== 0 || row.cost_usd !== 0 || row.charged_usd !== 0 || row.dispatched_at !== null) {
      throw new Error('RUNTIME_CHARGE_UNVERIFIED');
    }
    return 0;
  }
  if (row.state === 'settled' && (!row.usage_proof_json
    || !usageProof(JSON.parse(row.usage_proof_json), runtime, callKeyFor(row.request_key, row.attempt_id)))) {
    throw new Error('RUNTIME_CHARGE_UNVERIFIED');
  }
  const delta = Math.max(0, costUsd - row.charged_usd);
  const updated = db.raw.prepare('UPDATE runtime_attempts SET charged_usd=?,updated_at=? WHERE attempt_id=? AND charged_usd=?')
    .run(costUsd, new Date().toISOString(), attemptId, row.charged_usd);
  if (updated.changes !== 1) throw new Error('RUNTIME_CHARGE_CONFLICT');
  return delta;
}

/** Durable generation boundary; publication, validation, gates and charging stay in Workflow. */
export class DurableRuntimeExecutor implements RoleExecutor {
  private readonly instance = randomUUID();
  get budgetRestartMode(): 'new-attempt-with-draft' | undefined {
    return this.runtime === 'pi' || this.runtime === 'codex' ? this.inner.budgetRestartMode : undefined;
  }
  constructor(readonly db: CrewDb, readonly runtime: string, readonly inner: RoleExecutor) {
    if (runtime !== 'pi' && runtime !== 'codex') throw new Error('DURABLE_RUNTIME_UNSUPPORTED');
  }

  async execute(input: Input): Promise<ExecutionResult> {
    input.signal.throwIfAborted();
    if (input.pack.manifest.roles.find(role => role.id === input.node.role)?.runtime !== this.runtime) {
      throw new Error('RUNTIME_ROUTE_MISMATCH');
    }
    type Claim = { key: string; row?: Attempt; blocked?: Attempt; active?: boolean };
    const claim: Claim = this.db.transaction(() => {
      const epoch = this.db.raw.prepare(`SELECT coalesce(max(seq),0) AS seq FROM project_events WHERE project_id=?
        AND kind IN ('gate_decision','project_retry_requested','audit_blocked','audit_manual_repair','budget_attempt_restarted')`)
        .get(input.project.id) as { seq: number };
      const key = digest(`${input.idempotencyKey}\0${epoch.seq}\0${this.runtime}`);
      const blocked = (this.db.raw.prepare(`SELECT * FROM runtime_attempts WHERE project_id=? AND node_id=?
        AND state IN ('running','unknown') ORDER BY created_at`).all(input.project.id, input.node.id) as unknown as Attempt[])
        .find(attempt => attempt.state === 'running' || attempt.state === 'unknown');
      if (blocked) {
        if (blocked.state === 'running' && ownerDead(blocked.owner_pid)) {
          this.db.raw.prepare("UPDATE runtime_attempts SET state='unknown',error_code='RUNTIME_INTERRUPTED',updated_at=? WHERE attempt_id=?")
            .run(new Date().toISOString(), blocked.attempt_id);
          return { key, blocked: { ...blocked, state: 'unknown' } };
        }
        return { key, blocked, active: blocked.state === 'running' };
      }
      let found = this.db.raw.prepare(`SELECT * FROM runtime_attempts WHERE project_id=? AND node_id=?
        AND runtime_kind=? AND request_key=?`).get(input.project.id, input.node.id, this.runtime, key) as Attempt | undefined;
      if (found && (found.pack_hash !== input.project.pack_hash || found.role_id !== input.node.role)) throw new Error('RUNTIME_CONTEXT_CHANGED');
      if (found) {
        if (found.state === 'not_started') {
          if (found.dispatched_at !== null) {
            this.db.raw.prepare(`UPDATE runtime_attempts SET state='unknown',error_code='RUNTIME_DISPATCH_STATE_INVALID',updated_at=?
              WHERE attempt_id=? AND state='not_started'`).run(new Date().toISOString(), found.attempt_id);
            return { key, blocked: { ...found, state: 'unknown' } };
          }
          if (found.owner_pid !== null && !ownerDead(found.owner_pid)) return { key, blocked: found, active: true };
          this.db.raw.prepare(`UPDATE runtime_attempts SET owner_instance_id=?,owner_pid=?,updated_at=?
            WHERE attempt_id=? AND state='not_started'`).run(this.instance, process.pid, new Date().toISOString(), found.attempt_id);
          found = { ...found, owner_instance_id: this.instance, owner_pid: process.pid };
        }
        return { key, row: found };
      }
      const now = new Date().toISOString();
      const id = randomUUID();
      this.db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,
        request_key,intent_epoch,owner_instance_id,owner_pid,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'not_started',?,?)`)
        .run(id, input.project.id, input.node.id, input.node.role!, this.runtime, input.project.pack_hash,
          key, epoch.seq, this.instance, process.pid, now, now);
      this.db.emitEvent(input.project.id, 'runtime_attempt_prepared', { attemptId: id, nodeId: input.node.id,
        roleId: input.node.role, runtime: this.runtime, intentEpoch: epoch.seq, requestKey: key });
      found = this.db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(id) as unknown as Attempt;
      return { key, row: found };
    });
    if (claim.blocked) {
      if (claim.active) throw new RuntimeExecutionError('RUNTIME_ATTEMPT_ACTIVE', 0, this.runtime, 0, 0, 0,
        { outcome: 'unknown' });
      let blocked = claim.blocked;
      if ((this.runtime === 'pi' || this.runtime === 'codex') && blocked.state === 'unknown') {
        const recoverable = this.inner as RoleExecutor & { recoverKnownUsage?: (input: Input, attemptId: string) =>
          Promise<{ costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number } | undefined> };
        const recovered = recoverable.recoverKnownUsage
          ? await recoverable.recoverKnownUsage(input, blocked.attempt_id)
          : this.runtime === 'pi'
            ? await (await import('./pi-attempt-meter.js')).readPiAttemptKnownUsage(input.workspace.scratchDir, blocked.attempt_id)
            : await (await import('./codex-attempt-meter.js')).readCodexAttemptKnownUsage(input.workspace.scratchDir, blocked.attempt_id);
        if (recovered && (recovered.costUsd > blocked.cost_usd || recovered.inputTokens > blocked.input_tokens
          || recovered.outputTokens > blocked.output_tokens || recovered.cacheReadTokens > blocked.cache_read_tokens)) {
          blocked = this.db.transaction(() => {
            const costUsd = Math.max(blocked.cost_usd, recovered.costUsd);
            const inputTokens = Math.max(blocked.input_tokens, recovered.inputTokens);
            const outputTokens = Math.max(blocked.output_tokens, recovered.outputTokens);
            const cacheReadTokens = Math.max(blocked.cache_read_tokens, recovered.cacheReadTokens);
            const update = this.db.raw.prepare(`UPDATE runtime_attempts SET cost_usd=?,input_tokens=?,output_tokens=?,
              cache_read_tokens=?,updated_at=? WHERE attempt_id=? AND state='unknown' AND cost_usd=?
              AND input_tokens=? AND output_tokens=? AND cache_read_tokens=?`)
              .run(costUsd, inputTokens, outputTokens,
                cacheReadTokens, new Date().toISOString(), blocked.attempt_id, blocked.cost_usd,
                blocked.input_tokens, blocked.output_tokens, blocked.cache_read_tokens);
            if (update.changes === 1) this.db.emitEvent(input.project.id,
              this.runtime === 'codex' ? 'codex_attempt_known_usage_recovered' : 'pi_attempt_known_usage_recovered', {
                attemptId: blocked.attempt_id, nodeId: input.node.id, knownCostUsd: costUsd });
            return this.db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(blocked.attempt_id) as unknown as Attempt;
          });
        }
      }
      throw new RuntimeExecutionError('RUNTIME_OUTCOME_UNKNOWN', blocked.cost_usd,
        this.runtime, blocked.input_tokens, blocked.output_tokens, blocked.cache_read_tokens,
        { attemptId: blocked.attempt_id, outcome: 'unknown' });
    }
    const row = claim.row!;
    const callKey = callKeyFor(claim.key, row.attempt_id);
    if (row.state === 'settled') {
      const proof = row.usage_proof_json ? usageProof(JSON.parse(row.usage_proof_json), this.runtime, callKey) : undefined;
      if (row.cost_known !== 1 || !proof || JSON.stringify(proof) !== row.usage_proof_json) {
        throw new Error('RUNTIME_CACHE_INVALID');
      }
      if (!row.result_json) throw new RuntimeExecutionError(row.error_code ?? 'RUNTIME_SETTLED_FAILURE', row.cost_usd,
        this.runtime, row.input_tokens, row.output_tokens, row.cache_read_tokens,
        { attemptId: row.attempt_id, outcome: 'settled', usageProof: proof });
      if (digest(row.result_json) !== row.result_sha256) throw new Error('RUNTIME_CACHE_INVALID');
      const result = JSON.parse(row.result_json) as ExecutionResult;
      if (checkedResult(input, result, proof) !== row.result_json || result.costUsd !== row.cost_usd
        || result.inputTokens !== row.input_tokens || result.outputTokens !== row.output_tokens
        || result.cacheReadTokens !== row.cache_read_tokens) throw new Error('RUNTIME_CACHE_INVALID');
      this.db.emitEvent(input.project.id, 'runtime_result_recovered', { attemptId: row.attempt_id, nodeId: input.node.id,
        runtime: this.runtime, resultSha256: row.result_sha256 });
      return { ...result, attemptId: row.attempt_id, replayed: true };
    }
    if (row.state !== 'not_started') throw new Error('RUNTIME_ATTEMPT_STATE_INVALID');
    let dispatchedAt: string | null = null;
    const markDispatched = () => {
      input.signal.throwIfAborted();
      // The adapter may call this inside its own SQLite transaction. It must
      // commit that transaction before making the remote RPC.
      const current = this.db.raw.prepare(`SELECT state,owner_instance_id,owner_pid,dispatched_at
        FROM runtime_attempts WHERE attempt_id=?`).get(row.attempt_id) as
        { state: string; owner_instance_id: string; owner_pid: number | null; dispatched_at: string | null } | undefined;
      if (current?.state === 'running' && current.owner_instance_id === this.instance
        && current.owner_pid === process.pid && dispatchedAt !== null && current.dispatched_at === dispatchedAt) return;
      if (current?.state !== 'not_started' || current.owner_instance_id !== this.instance
        || current.owner_pid !== process.pid || current.dispatched_at !== null) {
        throw new Error('RUNTIME_ATTEMPT_CLAIM_LOST');
      }
      const now = new Date().toISOString();
      const started = this.db.raw.prepare(`UPDATE runtime_attempts SET state='running',dispatched_at=?,updated_at=?
        WHERE attempt_id=? AND state='not_started' AND dispatched_at IS NULL AND owner_instance_id=? AND owner_pid=?`)
        .run(now, now, row.attempt_id, this.instance, process.pid);
      if (started.changes !== 1) throw new Error('RUNTIME_ATTEMPT_CLAIM_LOST');
      this.db.emitEvent(input.project.id, 'runtime_attempt_dispatched', { attemptId: row.attempt_id,
        nodeId: input.node.id, runtime: this.runtime, requestKey: callKey });
      dispatchedAt = now;
    };
    let observedResult: ExecutionResult | undefined;
    try {
      input.signal.throwIfAborted();
      const result = await this.inner.execute({ ...input, idempotencyKey: callKey,
        runtimeAttempt: { attemptId: row.attempt_id, markDispatched } });
      observedResult = result;
      const persistedMark = this.db.raw.prepare(`SELECT state,owner_instance_id,owner_pid,dispatched_at
        FROM runtime_attempts WHERE attempt_id=?`).get(row.attempt_id) as
        { state: string; owner_instance_id: string; owner_pid: number | null; dispatched_at: string | null } | undefined;
      if (dispatchedAt === null || persistedMark?.state !== 'running'
        || persistedMark.owner_instance_id !== this.instance || persistedMark.owner_pid !== process.pid
        || persistedMark.dispatched_at !== dispatchedAt) throw new Error('RUNTIME_DISPATCH_NOT_MARKED');
      const proof = usageProof(result.usageProof, this.runtime, callKey);
      if (!proof) throw new Error('RUNTIME_USAGE_PROOF_INVALID');
      const json = checkedResult(input, result, proof);
      this.db.transaction(() => {
        const updated = this.db.raw.prepare(`UPDATE runtime_attempts SET state='settled',result_json=?,result_sha256=?,
          usage_proof_json=?,cost_usd=?,cost_known=1,input_tokens=?,output_tokens=?,cache_read_tokens=?,updated_at=?
          WHERE attempt_id=? AND owner_instance_id=? AND state='running'`)
          .run(json, digest(json), JSON.stringify(proof), result.costUsd, result.inputTokens!, result.outputTokens!,
            result.cacheReadTokens!, new Date().toISOString(), row.attempt_id, this.instance);
        if (updated.changes !== 1) throw new Error('RUNTIME_ATTEMPT_CLAIM_LOST');
        this.db.emitEvent(input.project.id, 'runtime_attempt_settled', { attemptId: row.attempt_id, nodeId: input.node.id,
          runtime: this.runtime, costUsd: result.costUsd, resultSha256: digest(json),
          receiptSha256: proof.receiptSha256, outcome: 'settled' });
      });
      return { ...(JSON.parse(json) as ExecutionResult), attemptId: row.attempt_id };
    } catch (error) {
      const typed = error instanceof RuntimeExecutionError;
      const fields = error && typeof error === 'object' ? error as Record<string, unknown> : {};
      const cost = money(observedResult?.costUsd) ? observedResult.costUsd
        : money(fields.incurredCostUsd) ? fields.incurredCostUsd : 0;
      const inputTokens = count(observedResult?.inputTokens) ? observedResult.inputTokens
        : count(fields.inputTokens) ? fields.inputTokens : 0;
      const outputTokens = count(observedResult?.outputTokens) ? observedResult.outputTokens
        : count(fields.outputTokens) ? fields.outputTokens : 0;
      const cacheReadTokens = count(observedResult?.cacheReadTokens) ? observedResult.cacheReadTokens
        : count(fields.cacheReadTokens) ? fields.cacheReadTokens : 0;
      const persisted = this.db.raw.prepare('SELECT state,dispatched_at FROM runtime_attempts WHERE attempt_id=?')
        .get(row.attempt_id) as { state: string; dispatched_at: string | null };
      if (!['not_started', 'running'].includes(persisted.state)) throw new Error('RUNTIME_ATTEMPT_CLAIM_LOST');
      const persistedDispatch = persisted.state === 'running' || persisted.dispatched_at !== null;
      const proof = persistedDispatch ? usageProof(typed ? error.usageProof : observedResult?.usageProof, this.runtime, callKey) : undefined;
      const preflightOnly = !persistedDispatch && persisted.state === 'not_started' && !observedResult && cost === 0 && !fields.usageProof
        && (!typed || error.outcome === undefined || error.outcome === 'not_started');
      const fullySettled = Boolean(proof && (typed
        ? error.outcome === 'settled' && count(error.inputTokens) && count(error.outputTokens) && count(error.cacheReadTokens)
        : observedResult && count(observedResult.inputTokens) && count(observedResult.outputTokens)
          && count(observedResult.cacheReadTokens)));
      const outcome: RuntimeOutcome = preflightOnly ? 'not_started' : fullySettled ? 'settled' : 'unknown';
      const code = errorCode(error);
      this.db.transaction(() => {
        const updated = this.db.raw.prepare(`UPDATE runtime_attempts SET state=?,cost_usd=?,cost_known=?,
          input_tokens=?,output_tokens=?,cache_read_tokens=?,usage_proof_json=?,error_code=?,
          owner_pid=?,updated_at=? WHERE attempt_id=? AND owner_instance_id=? AND state=?`)
          .run(outcome, cost, outcome === 'settled' ? 1 : 0,
            inputTokens, outputTokens, cacheReadTokens, proof && fullySettled ? JSON.stringify(proof) : null,
            code, outcome === 'not_started' ? null : process.pid, new Date().toISOString(), row.attempt_id,
            this.instance, persisted.state);
        if (updated.changes !== 1) throw new Error('RUNTIME_ATTEMPT_CLAIM_LOST');
        this.db.emitEvent(input.project.id, outcome === 'unknown' ? 'runtime_attempt_unknown' : 'runtime_attempt_failed',
          { attemptId: row.attempt_id, nodeId: input.node.id, runtime: this.runtime, outcome,
            knownCostUsd: cost, costKnown: outcome === 'settled', errorCode: code,
            ...(proof && fullySettled ? { receiptSha256: proof.receiptSha256 } : {}) });
      });
      const modelUsed = typeof fields.modelUsed === 'string' && fields.modelUsed.length <= 128 ? fields.modelUsed
        : observedResult?.modelUsed ?? this.runtime;
      throw new RuntimeExecutionError(code, cost, modelUsed, inputTokens, outputTokens, cacheReadTokens,
        { attemptId: row.attempt_id, outcome,
          ...(proof && fullySettled ? { usageProof: proof } : {}) });
    }
  }
}
