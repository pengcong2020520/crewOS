import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CrewDb } from '../store/db.js';
import type { ModelBrokerReceipt } from '../agents/model-response-broker.js';

type ReadDb = { raw: DatabaseSync };
type Attempt = {
  attempt_id: string; project_id: string; node_id: string; role_id: string; runtime_kind: string;
  pack_hash: string; request_key: string; state: string; dispatched_at: string | null;
  error_code: string | null; cost_usd: number; charged_usd: number; cost_known: number;
  input_tokens: number; output_tokens: number; cache_read_tokens: number;
  result_json: string | null;
};
type Reconciliation = {
  attempt_id: string; project_id: string; provider_request_id: string; anchor_request_id: string;
  session_id: string; attempt_sha256: string; receipt_sha256: string; receipt_path: string;
  anchor_json_sha256: string; anchor_json_path: string; final_json_sha256: string; final_json_path: string;
  observation_sha256: string; observation_path: string;
  prior_cost_usd: number; prior_charged_usd: number; supplemental_cost_usd: number;
  input_tokens: number; output_tokens: number; cache_read_tokens: number;
  provider_input_tokens: number; cache_write_tokens: number; attested_session_count: number;
  attested_by: string; operator_uid: number; plan_sha256: string; reconciled_at: string;
};
type SupplierEvent = {
  id: string; requestID: string; sessionID: string; startedAt: number; finishedAt: number;
  outcome: string; errorCode: string | null; statusCode: number; cost: number;
  inputTokens: number; outputTokens: number; reasoningTokens: number;
  cacheReadTokens: number; cacheWriteTokens: number;
  model: string; provider: string; product: string; path: string; protocol: string;
  method: string; stream: boolean; userAgent: string;
  requestHeaders: Record<string, unknown>; attemptCount: number;
};
type PrivateFile = { file: string; sha256: string; bytes: Buffer };
export interface AcpReconciliationInput {
  attemptId: string;
  workspaceRoot: string;
  anchorJsonPath: string;
  finalJsonPath: string;
  observationPath: string;
  attestedSessionCount: number;
  attestedBy: string;
}
export interface AcpReconciliationPlan {
  planSha256: string;
  projectId: string;
  attemptId: string;
  providerRequestId: string;
  anchorRequestId: string;
  sessionId: string;
  receiptSha256: string;
  anchorJsonSha256: string;
  finalJsonSha256: string;
  observationSha256: string;
  priorKnownCostUsd: number;
  supplementalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  attestedSessionCount: number;
  /** The session count is an operator attestation from the official UI, not a cryptographic provider proof. */
  sessionCountIsOperatorAttested: true;
}
type Prepared = { publicPlan: AcpReconciliationPlan; row: Attempt; receipt: PrivateFile;
  anchor: PrivateFile; final: PrivateFile; observation: PrivateFile;
  providerFinal: SupplierEvent; attemptSha256: string };

const sha = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;
const uid = (): number => typeof process.getuid === 'function' ? process.getuid() : -1;
function fail(code: string): never { throw new Error(code); }

/** Read only a private regular file. The final path and fd identity are checked around the read. */
function readPrivateFile(file: string, maxBytes: number): PrivateFile {
  const original = lstatSync(file);
  if (!original.isFile() || original.isSymbolicLink() || original.size > maxBytes
    || (original.mode & 0o777) !== 0o600 || original.uid !== uid()) fail('RECONCILE_EVIDENCE_UNSAFE');
  const canonical = realpathSync(file);
  const descriptor = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== original.dev || opened.ino !== original.ino
      || opened.size !== original.size || (opened.mode & 0o777) !== 0o600 || opened.uid !== uid()) {
      fail('RECONCILE_EVIDENCE_CHANGED');
    }
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    const pathAfter = lstatSync(canonical);
    if (bytes.length !== opened.size || bytes.length > maxBytes || after.dev !== opened.dev || after.ino !== opened.ino
      || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
      || pathAfter.dev !== opened.dev || pathAfter.ino !== opened.ino) fail('RECONCILE_EVIDENCE_CHANGED');
    return { file: canonical, sha256: sha(bytes), bytes };
  } finally { closeSync(descriptor); }
}

function supplierEvent(file: PrivateFile, expectedOutcome: 'succeeded' | 'cancelled'): SupplierEvent {
  let outer: unknown;
  try { outer = JSON.parse(file.bytes.toString('utf8')); } catch { fail('RECONCILE_PROVIDER_JSON_INVALID'); }
  if (!outer || typeof outer !== 'object' || Array.isArray(outer)
    || !('event' in outer) || !outer.event || typeof outer.event !== 'object' || Array.isArray(outer.event)) {
    fail('RECONCILE_PROVIDER_JSON_INVALID');
  }
  const e = outer.event as Partial<SupplierEvent>;
  if (typeof e.id !== 'string' || !/^[a-f0-9-]{36}$/.test(e.id) || e.requestID !== e.id
    || typeof e.sessionID !== 'string' || !/^[a-f0-9]{64}$/.test(e.sessionID)
    || !count(e.startedAt) || !count(e.finishedAt) || e.finishedAt < e.startedAt
    || !amount(e.cost) || e.cost > 0.3 || !near(e.cost, Math.round(e.cost * 1e8) / 1e8)
    || !count(e.inputTokens) || !count(e.outputTokens) || !count(e.reasoningTokens)
    || !count(e.cacheReadTokens) || !count(e.cacheWriteTokens)
    || e.outcome !== expectedOutcome || e.statusCode !== 200
    || (expectedOutcome === 'cancelled' ? e.errorCode !== 'inference_failed'
      : e.errorCode !== undefined && e.errorCode !== null)
    || e.provider !== 'opencode' || e.product !== 'go' || e.model !== 'gpt-6-luna'
    || e.path !== '/inference/go/openai/v1/responses' || e.protocol !== 'openai-responses'
    || e.method !== 'POST' || e.stream !== true || e.userAgent !== 'CrewOS-ACP/0.2.0'
    || !e.requestHeaders || typeof e.requestHeaders !== 'object' || Array.isArray(e.requestHeaders)
    || e.requestHeaders['x-opencode-session'] !== e.sessionID
    || e.requestHeaders['user-agent'] !== e.userAgent || e.attemptCount !== 1) {
    fail('RECONCILE_PROVIDER_RECORD_MISMATCH');
  }
  return e as SupplierEvent;
}

function localReceipts(file: PrivateFile): { terminal: ModelBrokerReceipt[]; lastComplete: ModelBrokerReceipt;
  knownCost: number; inputTokens: number; outputTokens: number; cacheReadTokens: number } {
  let receipts: ModelBrokerReceipt[] = [];
  try { receipts = file.bytes.toString('utf8').trim().split('\n').map(line => JSON.parse(line) as ModelBrokerReceipt); }
  catch { fail('RECONCILE_RECEIPTS_INVALID'); }
  if (receipts.length < 4 || receipts.length > 48 || receipts.length % 2 !== 0) fail('RECONCILE_RECEIPTS_INVALID');
  const terminal: ModelBrokerReceipt[] = [];
  for (let i = 0; i < receipts.length; i += 2) {
    const started = receipts[i]!, ended = receipts[i + 1]!, ordinal = i / 2 + 1;
    if (started.status !== 'started' || ended.status !== (i === receipts.length - 2 ? 'unknown' : 'completed')
      || started.requestId !== ended.requestId || !/^[a-f0-9-]{36}$/.test(started.requestId)
      || started.ordinal !== ordinal || ended.ordinal !== ordinal
      || started.provider !== 'opencode-go' || started.model !== 'gpt-6-luna'
      || started.inputTokenSemantics !== 'provider-inclusive-input'
      || (ordinal > 1 && terminal.some(r => r.requestId === started.requestId))) fail('RECONCILE_RECEIPTS_INVALID');
    if (ended.status === 'completed') {
      if (ended.usageComplete !== true || ended.usageSource !== 'vendor_list_cost'
        || ended.provider !== 'opencode-go' || ended.model !== 'gpt-6-luna'
        || ended.inputTokenSemantics !== 'provider-inclusive-input' || !amount(ended.costUsd)
        || !count(ended.inputTokens) || !count(ended.outputTokens) || !count(ended.cacheReadTokens)
        || ended.cacheReadTokens > ended.inputTokens) fail('RECONCILE_RECEIPTS_INVALID');
    } else if (ended.errorCode !== 'ACP_BROKER_REQUEST_INTERRUPTED'
      || ended.costUsd !== undefined || ended.usageComplete === true) fail('RECONCILE_RECEIPTS_INVALID');
    terminal.push(ended);
  }
  const complete = terminal.slice(0, -1);
  return { terminal, lastComplete: complete.at(-1)!,
    knownCost: complete.reduce((n, r) => n + r.costUsd!, 0),
    inputTokens: complete.reduce((n, r) => n + r.inputTokens! - r.cacheReadTokens!, 0),
    outputTokens: complete.reduce((n, r) => n + r.outputTokens!, 0),
    cacheReadTokens: complete.reduce((n, r) => n + r.cacheReadTokens!, 0) };
}

export function acpSupplierSessionId(attempt: Pick<Attempt, 'request_key' | 'attempt_id'>): string {
  return sha(sha(`${attempt.request_key}\0${attempt.attempt_id}`));
}

/** A reconciliation remains effective only while the original row and private evidence still match. */
export function isAcpUnknownReconciled(db: ReadDb, attempt: Attempt): boolean {
  if (attempt.state !== 'unknown' || attempt.runtime_kind !== 'acp:codex' || attempt.cost_known !== 0) return false;
  const side = db.raw.prepare('SELECT * FROM runtime_attempt_reconciliations WHERE attempt_id=?')
    .get(attempt.attempt_id) as Reconciliation | undefined;
  if (!side || side.project_id !== attempt.project_id || side.session_id !== acpSupplierSessionId(attempt)
    || side.attempt_sha256 !== sha(JSON.stringify(attempt)) || !near(side.prior_cost_usd, attempt.cost_usd)
    || !near(side.prior_charged_usd, attempt.charged_usd) || !amount(side.supplemental_cost_usd)
    || !/^[a-f0-9]{64}$/.test(side.plan_sha256)) return false;
  try {
    const receipt = readPrivateFile(side.receipt_path, 1_000_000);
    const anchor = readPrivateFile(side.anchor_json_path, 64_000);
    const final = readPrivateFile(side.final_json_path, 64_000);
    const observation = readPrivateFile(side.observation_path, 64_000);
    if (receipt.sha256 !== side.receipt_sha256 || anchor.sha256 !== side.anchor_json_sha256
      || final.sha256 !== side.final_json_sha256 || observation.sha256 !== side.observation_sha256) return false;
    const anchorEvent = supplierEvent(anchor, 'succeeded');
    const finalEvent = supplierEvent(final, 'cancelled');
    const observed = JSON.parse(observation.bytes.toString('utf8')) as { observed_request_count?: number;
      anchor?: { request_id?: string; json_sha256?: string }; terminal?: { request_id?: string; json_sha256?: string } };
    if (anchorEvent.requestID !== side.anchor_request_id || finalEvent.requestID !== side.provider_request_id
      || anchorEvent.sessionID !== side.session_id || finalEvent.sessionID !== side.session_id
      || !near(finalEvent.cost, side.supplemental_cost_usd)
      || finalEvent.inputTokens + finalEvent.cacheWriteTokens !== side.input_tokens
      || finalEvent.inputTokens !== side.provider_input_tokens
      || finalEvent.cacheWriteTokens !== side.cache_write_tokens
      || finalEvent.outputTokens !== side.output_tokens || finalEvent.cacheReadTokens !== side.cache_read_tokens
      || observed.observed_request_count !== side.attested_session_count
      || observed.anchor?.request_id !== side.anchor_request_id || observed.anchor.json_sha256 !== side.anchor_json_sha256
      || observed.terminal?.request_id !== side.provider_request_id || observed.terminal.json_sha256 !== side.final_json_sha256) {
      return false;
    }
    const events = db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
      AND kind='runtime_attempt_reconciled' AND dedup_key=?`)
      .all(attempt.project_id, `runtime-reconciliation:${attempt.attempt_id}`) as Array<{ payload_json: string }>;
    if (events.length !== 1) return false;
    const charged = JSON.parse(events[0]!.payload_json) as Record<string, unknown>;
    return charged.attemptId === attempt.attempt_id && charged.planSha256 === side.plan_sha256
      && charged.providerRequestId === side.provider_request_id && charged.finalJsonSha256 === side.final_json_sha256
      && charged.supplierCostSource === 'opencode_console_export'
      && charged.sessionCountIsOperatorAttested === true
      && near(Number(charged.costUsd), side.supplemental_cost_usd)
      && charged.inputTokens === side.input_tokens && charged.outputTokens === side.output_tokens
      && charged.cacheReadTokens === side.cache_read_tokens;
  } catch { return false; }
}

function prepare(db: ReadDb, input: AcpReconciliationInput): Prepared {
  if (!/^[a-f0-9-]{36}$/.test(input.attemptId) || !count(input.attestedSessionCount)
    || typeof input.attestedBy !== 'string' || !/^[A-Za-z0-9_.@-]{2,64}$/.test(input.attestedBy)) {
    fail('RECONCILE_INPUT_INVALID');
  }
  const row = db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(input.attemptId) as Attempt | undefined;
  if (!row || row.runtime_kind !== 'acp:codex' || row.state !== 'unknown' || row.cost_known !== 0
    || row.error_code !== 'ACP_TIME_LIMIT' || row.dispatched_at === null || row.result_json !== null
    || !amount(row.cost_usd) || !amount(row.charged_usd) || !near(row.cost_usd, row.charged_usd)
    || !count(row.input_tokens) || !count(row.output_tokens) || !count(row.cache_read_tokens)) {
    fail('RECONCILE_ATTEMPT_INELIGIBLE');
  }
  const project = db.raw.prepare('SELECT * FROM projects WHERE id=?').get(row.project_id) as
    { status: string; current_node_id: string; pack_hash: string; spent_usd: number } | undefined;
  if (!project || project.status !== 'failed' || project.current_node_id !== row.node_id
    || project.pack_hash !== row.pack_hash || !amount(project.spent_usd)) fail('RECONCILE_PROJECT_INELIGIBLE');
  if (db.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'")
    .get(row.project_id, row.node_id)) fail('RECONCILE_OUTPUT_ALREADY_PUBLISHED');
  const activeLease = db.raw.prepare('SELECT 1 FROM project_execution_leases WHERE project_id=? AND expires_at_ms>?')
    .get(row.project_id, Date.now());
  const activePreview = db.raw.prepare("SELECT 1 FROM preview_leases WHERE project_id=? AND state IN ('booting','healthy')")
    .get(row.project_id);
  if (activeLease || activePreview) fail('RECONCILE_PROJECT_ACTIVE');
  const open = db.raw.prepare("SELECT * FROM runtime_attempts WHERE project_id=? AND state IN ('running','unknown')")
    .all(row.project_id) as Attempt[];
  if (open.length !== 1 || open[0]!.attempt_id !== row.attempt_id) fail('RECONCILE_MULTIPLE_OPEN_ATTEMPTS');
  const stageKey = acpSupplierSessionId(row);
  const root = realpathSync(input.workspaceRoot);
  const receipt = readPrivateFile(path.join(root, row.project_id, 'roles', row.role_id, 'scratch',
    '.acp-attempts', stageKey, 'receipts.jsonl'), 1_000_000);
  const local = localReceipts(receipt);
  if (input.attestedSessionCount !== local.terminal.length || !near(local.knownCost, row.cost_usd)
    || local.inputTokens !== row.input_tokens || local.outputTokens !== row.output_tokens
    || local.cacheReadTokens !== row.cache_read_tokens) fail('RECONCILE_LOCAL_USAGE_MISMATCH');
  const anchor = readPrivateFile(input.anchorJsonPath, 64_000);
  const final = readPrivateFile(input.finalJsonPath, 64_000);
  const observation = readPrivateFile(input.observationPath, 64_000);
  const providerAnchor = supplierEvent(anchor, 'succeeded');
  const providerFinal = supplierEvent(final, 'cancelled');
  const prior = local.lastComplete;
  if (providerAnchor.sessionID !== stageKey || providerFinal.sessionID !== stageKey
    || providerAnchor.requestID === providerFinal.requestID
    || !near(providerAnchor.cost, prior.costUsd!) || providerAnchor.outputTokens !== prior.outputTokens
    || providerAnchor.cacheReadTokens !== prior.cacheReadTokens
    || providerAnchor.inputTokens + providerAnchor.cacheReadTokens + providerAnchor.cacheWriteTokens !== prior.inputTokens
    || providerAnchor.finishedAt >= providerFinal.startedAt) fail('RECONCILE_PROVIDER_ANCHOR_MISMATCH');
  let observed: unknown;
  try { observed = JSON.parse(observation.bytes.toString('utf8')); }
  catch { fail('RECONCILE_OBSERVATION_INVALID'); }
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)) fail('RECONCILE_OBSERVATION_INVALID');
  const review = observed as Record<string, unknown>;
  const anchorReview = review.anchor as Record<string, unknown> | undefined;
  const terminalReview = review.terminal as Record<string, unknown> | undefined;
  let filteredUrl: URL;
  try { filteredUrl = new URL(String(review.filtered_url)); }
  catch { fail('RECONCILE_OBSERVATION_INVALID'); }
  if (review.source !== 'OpenCode Console official UI Download JSON'
    || filteredUrl.protocol !== 'https:' || filteredUrl.hostname !== 'opencode.ai'
    || !/^\/console\/wrk_[A-Z0-9]+\/activity\/logs$/.test(filteredUrl.pathname)
    || filteredUrl.searchParams.get('session') !== stageKey
    || review.observed_request_count !== local.terminal.length
    || review.observed_request_count !== input.attestedSessionCount
    || typeof review.observed_order !== 'string' || !review.observed_order.includes('no newer request')
    || anchorReview?.request_id !== providerAnchor.requestID || anchorReview.json_sha256 !== anchor.sha256
    || !near(Number(anchorReview.cost_usd), providerAnchor.cost)
    || anchorReview.output_tokens !== providerAnchor.outputTokens
    || anchorReview.cache_read_tokens !== providerAnchor.cacheReadTokens
    || terminalReview?.request_id !== providerFinal.requestID || terminalReview.json_sha256 !== final.sha256
    || !near(Number(terminalReview.cost_usd), providerFinal.cost)
    || terminalReview.outcome !== 'cancelled' || terminalReview.error_code !== 'inference_failed') {
    fail('RECONCILE_OBSERVATION_MISMATCH');
  }
  const terminal = db.raw.prepare(`SELECT created_at,payload_json FROM project_events
    WHERE project_id=? AND kind='runtime_attempt_unknown'
    AND json_extract(payload_json,'$.attemptId')=?`).all(row.project_id, row.attempt_id) as
    Array<{ created_at: string; payload_json: string }>;
  const unknownAt = terminal.length === 1 ? Date.parse(terminal[0]!.created_at) : NaN;
  const dispatchedAt = Date.parse(row.dispatched_at);
  if (!Number.isFinite(unknownAt) || !Number.isFinite(dispatchedAt)
    || providerAnchor.startedAt < dispatchedAt - 2_000
    || providerFinal.startedAt < providerAnchor.finishedAt || providerFinal.startedAt > unknownAt
    || unknownAt - providerFinal.startedAt > 60_000 || providerFinal.finishedAt > unknownAt + 60_000) {
    fail('RECONCILE_PROVIDER_TIME_MISMATCH');
  }
  const charges = db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
    AND kind='agent_execution_failed' AND json_extract(payload_json,'$.attemptId')=?`)
    .all(row.project_id, row.attempt_id) as Array<{ payload_json: string }>;
  if (charges.length !== 1 || !near(Number((JSON.parse(charges[0]!.payload_json) as { costUsd: number }).costUsd),
    row.charged_usd)) fail('RECONCILE_CHARGE_BASELINE_MISMATCH');
  const inputTokens = providerFinal.inputTokens + providerFinal.cacheWriteTokens;
  if (!count(inputTokens) || project.spent_usd + providerFinal.cost > 1_000_000) fail('RECONCILE_COST_INVALID');
  const attemptSha256 = sha(JSON.stringify(row));
  const core = { version: 1, attemptId: row.attempt_id, projectId: row.project_id,
    attemptSha256, projectSpentUsd: project.spent_usd, receiptPath: receipt.file, receiptSha256: receipt.sha256,
    anchorJsonPath: anchor.file, anchorJsonSha256: anchor.sha256, finalJsonPath: final.file,
    finalJsonSha256: final.sha256, providerRequestId: providerFinal.requestID,
    observationPath: observation.file, observationSha256: observation.sha256,
    anchorRequestId: providerAnchor.requestID, sessionId: stageKey, priorKnownCostUsd: row.cost_usd,
    priorChargedUsd: row.charged_usd, supplementalCostUsd: providerFinal.cost,
    inputTokens, outputTokens: providerFinal.outputTokens, cacheReadTokens: providerFinal.cacheReadTokens,
    providerInputTokens: providerFinal.inputTokens, cacheWriteTokens: providerFinal.cacheWriteTokens,
    attestedSessionCount: input.attestedSessionCount, attestedBy: input.attestedBy, operatorUid: uid() };
  const publicPlan: AcpReconciliationPlan = { planSha256: sha(JSON.stringify(core)),
    projectId: row.project_id, attemptId: row.attempt_id, providerRequestId: providerFinal.requestID,
    anchorRequestId: providerAnchor.requestID, sessionId: stageKey, receiptSha256: receipt.sha256,
    anchorJsonSha256: anchor.sha256, finalJsonSha256: final.sha256,
    observationSha256: observation.sha256,
    priorKnownCostUsd: row.cost_usd, supplementalCostUsd: providerFinal.cost,
    inputTokens, outputTokens: providerFinal.outputTokens, cacheReadTokens: providerFinal.cacheReadTokens,
    attestedSessionCount: input.attestedSessionCount, sessionCountIsOperatorAttested: true };
  return { publicPlan, row, receipt, anchor, final, observation, providerFinal, attemptSha256 };
}

export function inspectAcpUnknownReconciliation(db: ReadDb, input: AcpReconciliationInput): AcpReconciliationPlan {
  return prepare(db, input).publicPlan;
}

/** Re-read all evidence under one IMMEDIATE transaction, then record fee delta and audit event once. */
export function applyAcpUnknownReconciliation(db: CrewDb, input: AcpReconciliationInput,
  expectedPlanSha256: string): { applied: boolean; plan: AcpReconciliationPlan } {
  if (!/^[a-f0-9]{64}$/.test(expectedPlanSha256)) fail('RECONCILE_PLAN_INVALID');
  return db.transaction(() => {
    const existing = db.raw.prepare('SELECT * FROM runtime_attempt_reconciliations WHERE attempt_id=?')
      .get(input.attemptId) as Reconciliation | undefined;
    if (existing) {
      const attempt = db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(input.attemptId) as Attempt | undefined;
      if (!attempt || existing.plan_sha256 !== expectedPlanSha256 || !isAcpUnknownReconciled(db, attempt)
        || existing.anchor_json_sha256 !== readPrivateFile(input.anchorJsonPath, 64_000).sha256
        || existing.final_json_sha256 !== readPrivateFile(input.finalJsonPath, 64_000).sha256
        || existing.observation_sha256 !== readPrivateFile(input.observationPath, 64_000).sha256
        || existing.attested_session_count !== input.attestedSessionCount || existing.attested_by !== input.attestedBy) {
        fail('RECONCILE_ALREADY_CONFLICT');
      }
      return { applied: false, plan: { planSha256: existing.plan_sha256, projectId: existing.project_id,
        attemptId: existing.attempt_id, providerRequestId: existing.provider_request_id,
        anchorRequestId: existing.anchor_request_id, sessionId: existing.session_id,
        receiptSha256: existing.receipt_sha256, anchorJsonSha256: existing.anchor_json_sha256,
        finalJsonSha256: existing.final_json_sha256, observationSha256: existing.observation_sha256,
        priorKnownCostUsd: existing.prior_cost_usd,
        supplementalCostUsd: existing.supplemental_cost_usd, inputTokens: existing.input_tokens,
        outputTokens: existing.output_tokens, cacheReadTokens: existing.cache_read_tokens,
        attestedSessionCount: existing.attested_session_count, sessionCountIsOperatorAttested: true } };
    }
    const prepared = prepare(db, input), p = prepared.publicPlan;
    if (p.planSha256 !== expectedPlanSha256) fail('RECONCILE_PLAN_STALE');
    const now = new Date().toISOString();
    db.raw.prepare(`INSERT INTO runtime_attempt_reconciliations (
      attempt_id,project_id,provider_request_id,anchor_request_id,session_id,attempt_sha256,
      receipt_sha256,receipt_path,anchor_json_sha256,anchor_json_path,final_json_sha256,final_json_path,
      observation_sha256,observation_path,
      prior_cost_usd,prior_charged_usd,supplemental_cost_usd,input_tokens,output_tokens,cache_read_tokens,
      provider_input_tokens,cache_write_tokens,attested_session_count,attested_by,operator_uid,plan_sha256,reconciled_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      prepared.row.attempt_id, prepared.row.project_id, p.providerRequestId, p.anchorRequestId, p.sessionId,
      prepared.attemptSha256, p.receiptSha256, prepared.receipt.file, p.anchorJsonSha256, prepared.anchor.file,
      p.finalJsonSha256, prepared.final.file, p.observationSha256, prepared.observation.file,
      prepared.row.cost_usd, prepared.row.charged_usd,
      p.supplementalCostUsd, p.inputTokens, p.outputTokens, p.cacheReadTokens,
      prepared.providerFinal.inputTokens, prepared.providerFinal.cacheWriteTokens, input.attestedSessionCount,
      input.attestedBy, uid(), p.planSha256, now);
    db.addCost(p.projectId, p.supplementalCostUsd);
    if (!db.emitEvent(p.projectId, 'runtime_attempt_reconciled', {
      attemptId: p.attemptId, nodeId: prepared.row.node_id, roleId: prepared.row.role_id,
      model: 'gpt-6-luna', costUsd: p.supplementalCostUsd, inputTokens: p.inputTokens,
      outputTokens: p.outputTokens, cacheReadTokens: p.cacheReadTokens,
      providerRequestId: p.providerRequestId, finalJsonSha256: p.finalJsonSha256,
      planSha256: p.planSha256, supplierCostSource: 'opencode_console_export',
      sessionCountIsOperatorAttested: true,
    }, `runtime-reconciliation:${p.attemptId}`)) fail('RECONCILE_EVENT_CONFLICT');
    return { applied: true, plan: p };
  });
}
