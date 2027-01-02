import { userInfo } from 'node:os';
import { verifyBifrostRejection } from './bifrost-rejection.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { callKeyFor } from '../agents/durable-runtime-executor.js';
import { modelToolDefinitionHash } from '../agents/model-response-broker.js';
import { readPiReceiptRun } from '../agents/pi-attempt-meter.js';
import { PiGatewayClient, piGatewayConfigFromEnv, type PiGatewayConfig } from '../agents/pi-gateway-client.js';
import type { RuntimeUsageProof } from '../agents/runtime-error.js';

interface Options { root: string; file: string; ref: string; gateway: PiGatewayConfig; confirm?: string; bifrostLog?: string }
interface FailedAttempt {
  attempt_id: string; project_id: string; node_id: string; role_id: string; pack_hash: string; request_key: string;
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cost_usd: number; charged_usd: number;
  spent_usd: number; step_limit_usd: number; budget_limit_usd: number; dispatched_at: string; updated_at: string;
}

function requireMatch(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}
const sameAmount = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-12;

// Read the existing schema directly. An operator's dry run must not migrate or initialize a database.
function context(db: DatabaseSync, seq: number) {
  const rows = db.prepare(`SELECT a.attempt_id,a.project_id,a.node_id,a.role_id,a.pack_hash,a.request_key,
    a.input_tokens,a.output_tokens,a.cache_read_tokens,a.cost_usd,a.charged_usd,a.dispatched_at,a.updated_at,
    p.spent_usd,p.step_limit_usd,p.budget_limit_usd
    FROM project_refs r JOIN projects p ON p.id=r.project_id JOIN runtime_attempts a ON a.project_id=p.id
    WHERE r.seq=? AND p.status='failed' AND p.current_node_id=a.node_id AND p.pack_hash=a.pack_hash
    AND a.runtime_kind='pi' AND a.state='unknown' AND a.error_code='PI_COST_UNKNOWN'
    AND a.dispatched_at IS NOT NULL AND a.cost_known=0 AND a.usage_proof_json IS NULL
    AND a.result_json IS NULL AND a.result_sha256 IS NULL
    AND NOT EXISTS(SELECT 1 FROM project_execution_leases WHERE project_id=p.id)
    AND NOT EXISTS(SELECT 1 FROM runtime_attempts b WHERE b.project_id=p.id AND b.attempt_id<>a.attempt_id
      AND b.state IN ('running','unknown'))`).all(seq) as unknown as FailedAttempt[];
  const a = rows[0];
  requireMatch(rows.length === 1 && a && /^[a-f0-9]{64}$/.test(a.request_key), 'PI_FINAL_NOT_ELIGIBLE');
  const total = db.prepare('SELECT sum(charged_usd) AS charged FROM runtime_attempts WHERE project_id=?')
    .get(a.project_id) as { charged: number };
  requireMatch(a.cost_usd > 0 && a.cost_usd === a.charged_usd && sameAmount(total.charged, a.spent_usd)
    && a.cost_usd <= a.step_limit_usd && a.spent_usd <= a.budget_limit_usd, 'PI_FINAL_CHARGE_MISMATCH');
  const history = db.prepare(`SELECT seq,kind,payload_json FROM project_events WHERE project_id=?
    AND kind IN ('runtime_attempt_dispatched','runtime_attempt_unknown','agent_execution_failed','pi_attempt_receipts_verified')
    AND json_extract(payload_json,'$.attemptId')=? ORDER BY seq`).all(a.project_id, a.attempt_id);
  requireMatch(history.map(e => e.kind).join(',') === 'runtime_attempt_dispatched,runtime_attempt_unknown,agent_execution_failed',
    'PI_FINAL_HISTORY_MISSING');
  const [sent, unknown, failed] = history.map(e => JSON.parse(String(e.payload_json)));
  const key = callKeyFor(a.request_key, a.attempt_id);
  requireMatch(sent.runtime === 'pi' && sent.requestKey === key && sent.nodeId === a.node_id
    && unknown.runtime === 'pi' && unknown.nodeId === a.node_id && unknown.outcome === 'unknown'
    && unknown.errorCode === 'PI_COST_UNKNOWN' && unknown.costKnown === false && unknown.knownCostUsd === a.cost_usd
    && failed.nodeId === a.node_id && failed.roleId === a.role_id && failed.costKnown === false
    && failed.costUsd === a.cost_usd && failed.inputTokens === a.input_tokens && failed.outputTokens === a.output_tokens
    && failed.cacheReadTokens === a.cache_read_tokens, 'PI_FINAL_HISTORY_MISMATCH');
  return { a, key, history, model: failed.model as string };
}

async function verify(root: string, target: ReturnType<typeof context>, gateway: PiGatewayConfig, bifrostLog?: string) {
  const { a } = target;
  const run = await readPiReceiptRun(root, a.project_id, a.role_id, a.attempt_id);
  const lease = await new PiGatewayClient(gateway).leaseWithReceipts(run.id, {
    callerType: 'attempt', projectId: a.project_id, nodeId: a.node_id, attemptId: a.attempt_id,
  });
  const rows = lease.receipts;
  const rejected = bifrostLog !== undefined;
  requireMatch(Number.isSafeInteger(lease.expiresAt) && lease.expiresAt > 0 && lease.expiresAt < Date.now()
    && lease.lockedReason === null && lease.allowedModels?.length === 1 && lease.allowedModels[0] === run.model
    && target.model === run.model && Number.isFinite(lease.budgetUsd) && lease.spentUsd <= lease.budgetUsd
    && Number.isSafeInteger(lease.maxRequests) && rows.length <= lease.maxRequests && rows.length > 0
    && Number.isSafeInteger(lease.maxOutputTokens) && (rows.length + Number(rejected)) * 2 === run.rows.length, 'PI_FINAL_LEASE_INVALID');
  const seen = new Set<string>();
  let input = 0, output = 0, cache = 0, cost = 0;
  for (const [i, remote] of rows.entries()) {
    const start = run.rows[i * 2], end = run.rows[i * 2 + 1];
    requireMatch(remote.status === 'completed' && remote.dispatched === 1 && remote.costSource === 'vendor_receipt'
      && remote.errorCode === null && remote.outputTokens! <= lease.maxOutputTokens && !seen.has(remote.requestId)
      && start && end && start.status === 'started' && start.ordinal === remote.ordinal
      && start.requestId === end.requestId && end.ordinal === start.ordinal
      && /^[a-f0-9-]{36}$/.test(start.requestId) && start.requestId !== remote.requestId && !seen.has(start.requestId)
      && start.provider === run.provider && end.provider === run.provider && start.model === run.model
      && end.model === run.model && start.inputTokenSemantics === 'provider-inclusive-input'
      && end.inputTokenSemantics === start.inputTokenSemantics
      && Object.keys(start).every(k => ['ordinal', 'requestId', 'provider', 'model', 'status', 'inputTokenSemantics'].includes(k)), 'PI_FINAL_RECEIPT_INVALID');
    seen.add(start.requestId);
    seen.add(remote.requestId);
    if (!rejected && i + 1 === rows.length) {
      // No local success, price, or ledger identity may be overwritten by a different one.
      requireMatch(end.status === 'unknown' && end.errorCode === 'ACP_BROKER_REQUEST_INTERRUPTED'
        && modelToolDefinitionHash(end) === modelToolDefinitionHash({ ...start, status: 'unknown',
          errorCode: 'ACP_BROKER_REQUEST_INTERRUPTED' }), 'PI_FINAL_TAIL_INVALID');
    } else {
      requireMatch(end.status === 'completed' && end.usageComplete === true && !end.errorCode
        && end.usageSource === remote.costSource && end.ledgerRequestId === remote.requestId
        && end.ledgerRawSha256 === remote.rawSha256 && end.costUsd === remote.costUsd
        && end.inputTokens === remote.inputTokens && end.cacheReadTokens === remote.cacheReadTokens
        && end.outputTokens === remote.outputTokens && end.balanceCostUsd === (remote.balanceCostUsd ?? undefined)
        && end.finishReason === (remote.finishReason ?? undefined)
        && end.incompleteReason === (remote.incompleteReason ?? undefined), 'PI_FINAL_RECEIPT_MISMATCH');
    }
    cost += remote.costUsd!;
    input += remote.inputTokens! - remote.cacheReadTokens!;
    output += remote.outputTokens!;
    cache += remote.cacheReadTokens!;
  }
  requireMatch(sameAmount(cost, a.cost_usd) && sameAmount(cost, lease.spentUsd)
    && input === a.input_tokens && output === a.output_tokens && cache === a.cache_read_tokens
    && [input, output, cache].every(Number.isSafeInteger), 'PI_FINAL_TOTAL_MISMATCH');
  let evidence;
  if (rejected) {
    const start = run.rows.at(-2), end = run.rows.at(-1);
    requireMatch(gateway.mode === 'bifrost' && (gateway.providerId ?? 'opencode-go') === 'opencode-go'
      && run.provider === 'opencode-go' && rows.length < lease.maxRequests && lease.maxRequestBytes === 256 * 1024
      && start && end && typeof start.requestId === 'string' && /^[a-f0-9-]{36}$/.test(start.requestId)
      && !seen.has(start.requestId) && modelToolDefinitionHash(start) === modelToolDefinitionHash({
        requestId: start.requestId, ordinal: rows.length + 1, provider: run.provider, model: run.model,
        status: 'started', inputTokenSemantics: 'provider-inclusive-input' })
      && modelToolDefinitionHash(end) === modelToolDefinitionHash({ ...start, status: 'unknown',
        errorCode: 'ACP_BROKER_GATEWAY_UNKNOWN' }), 'PI_FINAL_TAIL_INVALID');
    evidence = verifyBifrostRejection(bifrostLog, run.id, run.model, rows,
      a.dispatched_at, a.updated_at, lease.expiresAt);
  }
  return { receiptSha256: modelToolDefinitionHash({ run, lease, ...evidence }), requests: rows.length, evidence };
}

/** Operator-only, two-step confirmation of a failed attempt. Never run from startup or the retry handler. */
export async function reviewPiFinalReceipts({ root, file, ref, gateway, confirm, bifrostLog }: Options) {
  requireMatch(/^P-\d{4,10}$/.test(ref) && (confirm === undefined || /^[a-f0-9]{64}$/.test(confirm)), 'PI_FINAL_USAGE');
  const seq = Number(ref.slice(2));
  const db = new DatabaseSync(file, { readOnly: true });
  let target;
  try { db.exec('BEGIN'); target = context(db, seq); } finally { db.close(); }
  const proof = await verify(root, target, gateway, bifrostLog);
  const { a } = target;
  const digest = modelToolDefinitionHash({ ref, target, proof });
  const summary = { ref, node: a.node_id, role: a.role_id, requests: proof.requests, costUsd: a.cost_usd,
    inputTokens: a.input_tokens, outputTokens: a.output_tokens, cacheReadTokens: a.cache_read_tokens,
    projectSpentUsd: a.spent_usd, ...proof.evidence, digest };
  if (confirm === undefined) return { ...summary, applied: false };
  requireMatch(confirm === digest, 'PI_FINAL_CONFIRM_MISMATCH');
  const writable = new DatabaseSync(file);
  try {
    writable.exec('BEGIN IMMEDIATE');
    requireMatch(modelToolDefinitionHash(context(writable, seq)) === modelToolDefinitionHash(target), 'PI_FINAL_CHANGED');
    const usage: RuntimeUsageProof = { source: 'broker_receipts', requestKey: target.key,
      receiptSha256: proof.receiptSha256, settled: true, usageComplete: true };
    const now = new Date().toISOString();
    const update = writable.prepare(`UPDATE runtime_attempts SET state='settled',cost_known=1,usage_proof_json=?,updated_at=?
      WHERE attempt_id=? AND state='unknown' AND cost_known=0 AND usage_proof_json IS NULL`)
      .run(JSON.stringify(usage), now, a.attempt_id);
    requireMatch(update.changes === 1, 'PI_FINAL_CHANGED');
    writable.prepare(`INSERT INTO project_events(project_id,dedup_key,kind,actor_name,payload_json,created_at)
      VALUES(?,?,'pi_attempt_receipts_verified','pi-final-receipts',?,?)`)
      .run(a.project_id, 'pi-final:'+a.attempt_id, JSON.stringify({ attemptId: a.attempt_id, nodeId: a.node_id,
        originalError: 'PI_COST_UNKNOWN', additionalCostUsd: 0, receiptSha256: proof.receiptSha256,
        requests: proof.requests, ...proof.evidence, digest }), now);
    writable.exec('COMMIT');
    return { ...summary, applied: true };
  } finally { writable.close(); } // Closing rolls back any uncommitted transaction.
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [ref, ...args] = process.argv.slice(2);
    const rejected = args[0] === '--verify-bifrost-rejection';
    if (rejected) args.shift();
    const [flag, confirm] = args;
    requireMatch(ref && (!args.length || (args.length === 2 && flag === '--confirm' && confirm)), 'PI_FINAL_USAGE');
    const bifrostLog = rejected ? path.join(userInfo().homedir,
      '.local/share/docker/volumes/crewos-model-gateway_gateway-data/_data/logs.db') : undefined;
    const result = await reviewPiFinalReceipts({ root: process.cwd(), file: path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'),
      ref, gateway: piGatewayConfigFromEnv(process.env), confirm, bifrostLog });
    console.log(JSON.stringify(result));
  } catch (err) {
    const code = err instanceof Error && /^PI_[A-Z_]+$/.test(err.message) ? err.message : 'PI_FINAL_EVIDENCE_UNAVAILABLE';
    console.error(code);
    process.exitCode = 1;
  }
}
