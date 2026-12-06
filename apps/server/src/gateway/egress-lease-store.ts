import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const modelNamePattern = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const isValidModelName = (value: unknown): value is string =>
  typeof value === 'string' && modelNamePattern.test(value);

export type EgressCaller = 'attempt' | 'chat' | 'eval';
export type EgressCostSource = 'vendor_receipt' | 'configured_rate' | 'unpriced_tokens';

export interface LeaseApplication {
  callerType: EgressCaller;
  projectId: string;
  nodeId: string;
  attemptId: string;
  projectStepLimitUsd?: number;
  projectRemainingUsd: number;
  nodeLimitUsd?: number;
  maxRequests: number;
  maxOutputTokens: number;
  maxRequestBytes?: number;
  allowedModels: string[];
  ttlSeconds?: number;
}
export interface EgressLease {
  id: string;
  callerType: EgressCaller;
  projectId: string;
  nodeId: string;
  attemptId: string;
  budgetUsd: number;
  requestReserveUsd: number;
  maxRequests: number;
  maxOutputTokens: number;
  maxRequestBytes: number;
  allowedModels: string[];
  spentUsd: number;
  lockedReason: string | null;
  expiresAt: number;
}
export interface EgressReceipt {
  requestId: string;
  leaseId: string;
  ordinal: number;
  status: 'started' | 'completed' | 'unknown';
  dispatched: number;
  costUsd: number | null;
  balanceCostUsd: number | null;
  costSource?: EgressCostSource | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  finishReason?: string | null;
  incompleteReason?: string | null;
  rawSha256: string | null;
  errorCode: string | null;
}
export type FinalReceipt = Pick<EgressReceipt, 'status' | 'costUsd' | 'balanceCostUsd' | 'inputTokens' |
  'outputTokens' | 'cacheReadTokens' | 'rawSha256' | 'errorCode'>
  & Partial<Pick<EgressReceipt, 'costSource' | 'finishReason' | 'incompleteReason'>>;

const costSources = new Set<EgressCostSource>(['vendor_receipt', 'configured_rate', 'unpriced_tokens']);
const money = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const positive = (n: unknown): n is number => money(n) && n > 0;
const integer = (n: unknown, low: number, high: number): n is number =>
  Number.isSafeInteger(n) && Number(n) >= low && Number(n) <= high;
const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(v);
const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');
function required(ok: unknown, code: string): asserts ok { if (!ok) throw new Error(code); }

/** Own database: unlike the workflow DB, every transaction uses SQLite FULL sync. */
export class EgressLeaseStore {
  readonly db: DatabaseSync;
  constructor(file: string, readonly globalSafetyCapUsd = 5) {
    required(path.isAbsolute(file) && positive(globalSafetyCapUsd) && globalSafetyCapUsd <= 100,
      'EGRESS_CONFIG_INVALID');
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS egress_leases (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, caller_type TEXT NOT NULL,
        project_id TEXT NOT NULL, node_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        budget_usd REAL NOT NULL, request_reserve_usd REAL NOT NULL,
        max_requests INTEGER NOT NULL, max_output_tokens INTEGER NOT NULL, max_request_bytes INTEGER NOT NULL,
        allowed_models TEXT NOT NULL, spent_usd REAL NOT NULL DEFAULT 0,
        locked_reason TEXT, expires_at INTEGER NOT NULL,
        UNIQUE(caller_type, project_id, node_id, attempt_id)
      );
      CREATE TABLE IF NOT EXISTS egress_receipts (
        request_id TEXT PRIMARY KEY, lease_id TEXT NOT NULL REFERENCES egress_leases(id),
        ordinal INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('started','completed','unknown')),
        dispatched INTEGER NOT NULL DEFAULT 0, cost_usd REAL, balance_cost_usd REAL,
        cost_source TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        finish_reason TEXT, incomplete_reason TEXT,
        raw_sha256 TEXT, error_code TEXT, created_at INTEGER NOT NULL, completed_at INTEGER,
        UNIQUE(lease_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS egress_receipts_lease ON egress_receipts(lease_id);
    `);
    this.ensureReceiptColumns();
    // A process death cannot prove whether an old started request reached the vendor.
    this.transaction(() => {
      this.db.prepare("UPDATE egress_leases SET locked_reason='EGRESS_RECOVERY_UNKNOWN' WHERE id IN (SELECT lease_id FROM egress_receipts WHERE status='started') AND locked_reason IS NULL").run();
      this.db.prepare("UPDATE egress_receipts SET status='unknown', error_code='EGRESS_RECOVERY_UNKNOWN', completed_at=? WHERE status='started'").run(Date.now());
    });
  }

  private ensureReceiptColumns(): void {
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(egress_receipts)').all() as Array<{ name: string }>)
        .map((row) => row.name),
    );
    for (const [name, ddl] of [
      ['cost_source', 'ALTER TABLE egress_receipts ADD COLUMN cost_source TEXT'],
      ['finish_reason', 'ALTER TABLE egress_receipts ADD COLUMN finish_reason TEXT'],
      ['incomplete_reason', 'ALTER TABLE egress_receipts ADD COLUMN incomplete_reason TEXT'],
    ] as const) {
      if (!columns.has(name)) this.db.exec(ddl);
    }
  }

  durability(): { journalMode: string; synchronous: number } {
    return { journalMode: String((this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode),
      synchronous: Number((this.db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous) };
  }

  private transaction<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = body(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  register(input: LeaseApplication): EgressLease & { token: string } {
    required(input && typeof input === 'object' && !Array.isArray(input)
      && Object.keys(input).every(key => ['callerType', 'projectId', 'nodeId', 'attemptId',
        'projectStepLimitUsd', 'projectRemainingUsd', 'nodeLimitUsd', 'maxRequests',
        'maxOutputTokens', 'maxRequestBytes', 'allowedModels', 'ttlSeconds'].includes(key))
      && ['attempt', 'chat', 'eval'].includes(input.callerType) && identifier(input.projectId)
      && identifier(input.nodeId) && identifier(input.attemptId)
      && (input.projectStepLimitUsd === undefined || positive(input.projectStepLimitUsd))
      && positive(input.projectRemainingUsd)
      && (input.nodeLimitUsd === undefined || positive(input.nodeLimitUsd))
      && integer(input.maxRequests, 1, input.callerType === 'eval' ? 50 : 24)
      && integer(input.maxOutputTokens, 1, 8192)
      && (input.maxRequestBytes === undefined || integer(input.maxRequestBytes, 1, 256 * 1024))
      && Array.isArray(input.allowedModels) && input.allowedModels.length >= 1 && input.allowedModels.length <= 8
      && input.allowedModels.every(isValidModelName)
      && new Set(input.allowedModels).size === input.allowedModels.length
      && (input.ttlSeconds === undefined || integer(input.ttlSeconds, 1, 86_400)), 'EGRESS_LEASE_INVALID');
    const maxRequestBytes = input.maxRequestBytes ?? 256 * 1024;
    // One UTF-8 byte can represent at most one token. Reviewed high-context rates
    // are $0.20/M input and $0.75/M output; round upward to avoid float underreserve.
    const requestReserveUsd = Math.ceil((maxRequestBytes * .2 + input.maxOutputTokens * .75) * 1_000) / 1_000_000_000;
    const budgetUsd = Math.min(input.projectStepLimitUsd ?? .45, input.projectRemainingUsd,
      input.nodeLimitUsd ?? Infinity, this.globalSafetyCapUsd);
    const token = randomBytes(32).toString('hex');
    const lease: EgressLease & { token: string } = {
      id: randomUUID(), token, callerType: input.callerType, projectId: input.projectId,
      nodeId: input.nodeId, attemptId: input.attemptId, budgetUsd, requestReserveUsd,
      maxRequests: input.maxRequests, maxOutputTokens: input.maxOutputTokens, maxRequestBytes,
      allowedModels: [...input.allowedModels], spentUsd: 0, lockedReason: null,
      expiresAt: Date.now() + (input.ttlSeconds ?? 1800) * 1000,
    };
    this.transaction(() => {
      const existing = this.db.prepare(`SELECT id,locked_reason FROM egress_leases
        WHERE caller_type=? AND project_id=? AND node_id=? AND attempt_id=?`)
        .get(lease.callerType, lease.projectId, lease.nodeId, lease.attemptId) as
          { id: string; locked_reason: string | null } | undefined;
      if (existing) {
        // A setup failure before any dispatch may retry the same durable
        // attempt. Rotate its token; never reset a lease with request history.
        required(!existing.locked_reason && this.receipts(existing.id).length === 0,
          'EGRESS_LEASE_ALREADY_USED');
        lease.id = existing.id;
        this.db.prepare(`UPDATE egress_leases SET token_hash=?,budget_usd=?,request_reserve_usd=?,
          max_requests=?,max_output_tokens=?,max_request_bytes=?,allowed_models=?,expires_at=?
          WHERE id=?`).run(tokenHash(token), lease.budgetUsd, lease.requestReserveUsd,
          lease.maxRequests, lease.maxOutputTokens, lease.maxRequestBytes,
          JSON.stringify(lease.allowedModels), lease.expiresAt, lease.id);
      } else {
        this.db.prepare(`INSERT INTO egress_leases
          (id,token_hash,caller_type,project_id,node_id,attempt_id,budget_usd,request_reserve_usd,
           max_requests,max_output_tokens,max_request_bytes,allowed_models,expires_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(lease.id, tokenHash(token), lease.callerType, lease.projectId,
          lease.nodeId, lease.attemptId, lease.budgetUsd, lease.requestReserveUsd, lease.maxRequests,
          lease.maxOutputTokens, lease.maxRequestBytes, JSON.stringify(lease.allowedModels), lease.expiresAt);
      }
    });
    return lease;
  }

  private rowToLease(row: Record<string, unknown>): EgressLease {
    return { id: String(row.id), callerType: row.caller_type as EgressCaller,
      projectId: String(row.project_id), nodeId: String(row.node_id), attemptId: String(row.attempt_id),
      budgetUsd: Number(row.budget_usd), requestReserveUsd: Number(row.request_reserve_usd),
      maxRequests: Number(row.max_requests), maxOutputTokens: Number(row.max_output_tokens),
      maxRequestBytes: Number(row.max_request_bytes), allowedModels: JSON.parse(String(row.allowed_models)) as string[],
      spentUsd: Number(row.spent_usd), lockedReason: row.locked_reason === null ? null : String(row.locked_reason),
      expiresAt: Number(row.expires_at) };
  }
  getLease(id: string): EgressLease | undefined {
    const row = this.db.prepare('SELECT * FROM egress_leases WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row && this.rowToLease(row);
  }
  getByToken(token: string): EgressLease | undefined {
    if (!/^[a-f0-9]{64}$/.test(token)) return undefined;
    const row = this.db.prepare('SELECT * FROM egress_leases WHERE token_hash=?').get(tokenHash(token)) as
      Record<string, unknown> | undefined;
    return row && this.rowToLease(row);
  }
  receipts(leaseId: string): EgressReceipt[] {
    const rows = this.db.prepare('SELECT * FROM egress_receipts WHERE lease_id=? ORDER BY ordinal').all(leaseId) as Record<string, unknown>[];
    return rows.map(row => this.rowToReceipt(row));
  }
  getReceipt(requestId: string): EgressReceipt | undefined {
    const row = this.db.prepare('SELECT * FROM egress_receipts WHERE request_id=?').get(requestId) as Record<string, unknown> | undefined;
    return row && this.rowToReceipt(row);
  }
  private rowToReceipt(row: Record<string, unknown>): EgressReceipt {
    return { requestId: String(row.request_id), leaseId: String(row.lease_id), ordinal: Number(row.ordinal),
      status: row.status as EgressReceipt['status'], dispatched: Number(row.dispatched),
      costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
      balanceCostUsd: row.balance_cost_usd === null ? null : Number(row.balance_cost_usd),
      costSource: row.cost_source === null || row.cost_source === undefined ? null : String(row.cost_source) as EgressCostSource,
      inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
      outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
      cacheReadTokens: row.cache_read_tokens === null ? null : Number(row.cache_read_tokens),
      finishReason: row.finish_reason === null || row.finish_reason === undefined ? null : String(row.finish_reason),
      incompleteReason: row.incomplete_reason === null || row.incomplete_reason === undefined ? null : String(row.incomplete_reason),
      rawSha256: row.raw_sha256 === null ? null : String(row.raw_sha256),
      errorCode: row.error_code === null ? null : String(row.error_code) };
  }

  beginRequest(leaseId: string): EgressReceipt {
    return this.transaction(() => {
      const lease = this.getLease(leaseId);
      required(lease && !lease.lockedReason && lease.expiresAt > Date.now(), 'EGRESS_LEASE_BLOCKED');
      const current = this.receipts(leaseId);
      required(!current.some(row => row.status === 'started'), 'EGRESS_LEASE_BUSY');
      required(current.length < lease.maxRequests, 'EGRESS_REQUEST_LIMIT');
      required(lease.spentUsd + lease.requestReserveUsd <= lease.budgetUsd + 1e-12, 'EGRESS_BUDGET_BLOCKED');
      const requestId = randomUUID();
      this.db.prepare(`INSERT INTO egress_receipts
        (request_id,lease_id,ordinal,status,created_at) VALUES (?,?,?,'started',?)`)
        .run(requestId, leaseId, current.length + 1, Date.now());
      return this.getReceipt(requestId)!;
    });
  }
  markDispatched(requestId: string): void {
    this.transaction(() => {
      const result = this.db.prepare("UPDATE egress_receipts SET dispatched=1 WHERE request_id=? AND status='started' AND dispatched=0")
        .run(requestId);
      required(result.changes === 1, 'EGRESS_DISPATCH_CONFLICT');
    });
  }
  finalizeReceipt(requestId: string, final: FinalReceipt): { chargeDeltaUsd: number; receipt: EgressReceipt } {
    required(final.status === 'completed' || final.status === 'unknown', 'EGRESS_RECEIPT_INVALID');
    if (final.costSource !== undefined && final.costSource !== null) {
      required(costSources.has(final.costSource), 'EGRESS_RECEIPT_INVALID');
    }
    if (final.status === 'completed') required(money(final.costUsd) && integer(final.inputTokens, 0, 1e12)
      && integer(final.outputTokens, 0, 1e12) && integer(final.cacheReadTokens, 0, 1e12)
      && final.cacheReadTokens <= final.inputTokens && /^[a-f0-9]{64}$/.test(final.rawSha256 ?? ''),
    'EGRESS_RECEIPT_INVALID');
    return this.transaction(() => {
      const old = this.getReceipt(requestId);
      required(old, 'EGRESS_RECEIPT_MISSING');
      if (old.status !== 'started') {
        const expectedCostSource = final.costSource === undefined ? old.costSource : final.costSource;
        const expectedFinishReason = final.finishReason === undefined ? old.finishReason : final.finishReason;
        const expectedIncompleteReason = final.incompleteReason === undefined ? old.incompleteReason : final.incompleteReason;
        required(JSON.stringify([old.status, old.costUsd, old.balanceCostUsd, old.costSource, old.inputTokens,
          old.outputTokens, old.cacheReadTokens, old.finishReason, old.incompleteReason, old.rawSha256, old.errorCode]) ===
          JSON.stringify([final.status, final.costUsd, final.balanceCostUsd, expectedCostSource, final.inputTokens,
            final.outputTokens, final.cacheReadTokens, expectedFinishReason, expectedIncompleteReason, final.rawSha256, final.errorCode]),
        'EGRESS_RECEIPT_CONFLICT');
        return { chargeDeltaUsd: 0, receipt: old };
      }
      required(old.dispatched === 1 || final.status === 'unknown', 'EGRESS_RECEIPT_NOT_DISPATCHED');
      this.db.prepare(`UPDATE egress_receipts SET status=?,cost_usd=?,balance_cost_usd=?,cost_source=?,input_tokens=?,
        output_tokens=?,cache_read_tokens=?,finish_reason=?,incomplete_reason=?,raw_sha256=?,error_code=?,completed_at=?
        WHERE request_id=? AND status='started'`)
        .run(final.status, final.costUsd, final.balanceCostUsd, final.costSource ?? null, final.inputTokens,
          final.outputTokens, final.cacheReadTokens, final.finishReason ?? null, final.incompleteReason ?? null,
          final.rawSha256, final.errorCode, Date.now(), requestId);
      const chargeDeltaUsd = final.status === 'completed' ? final.costUsd! : 0;
      if (final.status === 'unknown') this.db.prepare('UPDATE egress_leases SET locked_reason=? WHERE id=?')
        .run(final.errorCode ?? 'EGRESS_UNKNOWN', old.leaseId);
      else this.db.prepare('UPDATE egress_leases SET spent_usd=spent_usd+? WHERE id=?')
        .run(chargeDeltaUsd, old.leaseId);
      return { chargeDeltaUsd, receipt: this.getReceipt(requestId)! };
    });
  }
  lockLease(id: string, reason: string): void {
    this.transaction(() => this.db.prepare('UPDATE egress_leases SET locked_reason=COALESCE(locked_reason,?) WHERE id=?')
      .run(reason, id));
  }
  close(): void { this.db.close(); }
}
