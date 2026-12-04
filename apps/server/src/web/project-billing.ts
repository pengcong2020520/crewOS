import type { CrewDb, ProjectRow } from '../store/db.js';
import { isAcpUnknownReconciled } from '../ops/acp-unknown-reconciliation.js';

// Current usage markers and the legacy charged reply format. Execution/reply
// echoes and budget restart references must not be counted a second time.
const chargeKinds = ['telemetry_span', 'agent_execution_failed', 'agent_execution_budget_paused',
  'agent_execution_cancelled', 'role_chat_usage', 'agent_reply', 'runtime_attempt_reconciled'] as const;
type ChargeKind = typeof chargeKinds[number];

export interface BillingEntry {
  seq: number;
  kind: ChargeKind;
  nodeId: string | null;
  roleId: string | null;
  model: string | null;
  costUsd: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  durationMs: number | null;
  createdAt: string | null;
}
export interface ProjectBilling {
  source: 'retained_project_events';
  totalUsd: number;
  explainedUsd: number;
  differenceUsd: number;
  totalEntries: number;
  shownEntries: number;
  unpricedEntries: number;
  hasMore: boolean;
  unsettledRuntime: { attempts: number; knownPartialUsd: number; chargedPartialUsd: number };
  entries: BillingEntry[];
}
interface BillingRow {
  seq: number; kind: ChargeKind; cost_usd: number | null;
  node_id: string | null; role_id: string | null; model: string | null;
  input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null;
  duration_ms: number | null; created_at: string;
}

// Only extract known billing fields; never select or return an event's text,
// error, message identifiers, actor identities, or raw payload.
function field(path: string, type: 'number' | 'text'): string {
  const types = type === 'number' ? "'integer','real'" : "'text'";
  return `CASE WHEN json_valid(payload_json) THEN CASE WHEN json_type(payload_json,${path}) IN (${types})
    THEN json_extract(payload_json,${path}) END END`;
}
function count(value: number | null): number | null {
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function identifier(value: string | null): string | null {
  return value !== null && /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$/.exec(value)?.[0] === value ? value : null;
}

/** Project-scoped aggregate only; request keys, receipts and owner identities stay in the private ledger. */
export function readUnsettledRuntimeBilling(db: CrewDb, projectId: string): ProjectBilling['unsettledRuntime'] {
  const rows = db.raw.prepare("SELECT * FROM runtime_attempts WHERE project_id=? AND state IN ('running','unknown')")
    .all(projectId) as Array<Parameters<typeof isAcpUnknownReconciled>[1]>;
  const pending = rows.filter(attempt => attempt.state === 'running' || !isAcpUnknownReconciled(db, attempt));
  const row = { attempts: pending.length, known_partial_usd: pending.reduce((n, a) => n + a.cost_usd, 0),
    charged_partial_usd: pending.reduce((n, a) => n + a.charged_usd, 0) };
  if (!Number.isSafeInteger(row.attempts) || row.attempts < 0 || !Number.isFinite(row.known_partial_usd)
    || row.known_partial_usd < 0 || !Number.isFinite(row.charged_partial_usd)
    || row.charged_partial_usd < 0 || row.charged_partial_usd > row.known_partial_usd + 1e-9) {
    throw new Error('RUNTIME_BILLING_SUM_INVALID');
  }
  return { attempts: row.attempts, knownPartialUsd: row.known_partial_usd,
    chargedPartialUsd: row.charged_partial_usd };
}

/** Capture the project total and every retained charge in one SQLite snapshot. */
export function readProjectBillingSnapshot(db: CrewDb, projectId: string, limit = 20):
  { project: ProjectRow; billing: ProjectBilling } | undefined {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('BILLING_LIMIT_INVALID');
  return db.transaction(() => {
    const project = db.getProject(projectId);
    if (!project) return undefined;
    if (!Number.isFinite(project.spent_usd) || project.spent_usd < 0) throw new Error('PROJECT_BILLING_TOTAL_INVALID');
    const costPath = "CASE WHEN kind='agent_reply' THEN '$.estimatedCostUsd' ELSE '$.costUsd' END";
    const rows = db.raw.prepare(`SELECT seq,kind,created_at,
      ${field(costPath, 'number')} AS cost_usd,
      ${field("'$.nodeId'", 'text')} AS node_id,${field("'$.roleId'", 'text')} AS role_id,
      ${field("'$.model'", 'text')} AS model,${field("'$.inputTokens'", 'number')} AS input_tokens,
      ${field("'$.outputTokens'", 'number')} AS output_tokens,
      ${field("'$.cacheReadTokens'", 'number')} AS cache_read_tokens,
      ${field("'$.durationMs'", 'number')} AS duration_ms
      FROM project_events WHERE project_id=? AND kind IN (${chargeKinds.map(() => '?').join(',')}) ORDER BY seq DESC`)
      .all(projectId, ...chargeKinds) as unknown as BillingRow[];
    const entries: BillingEntry[] = [];
    let explainedUsd = 0, unpricedEntries = 0;
    for (const row of rows) {
      if (row.cost_usd === null || !Number.isFinite(row.cost_usd) || row.cost_usd < 0) {
        unpricedEntries++; continue;
      }
      explainedUsd += row.cost_usd;
      entries.push({ seq: row.seq, kind: row.kind, nodeId: identifier(row.node_id), roleId: identifier(row.role_id),
        model: identifier(row.model), costUsd: row.cost_usd, inputTokens: count(row.input_tokens),
        outputTokens: count(row.output_tokens), cacheReadTokens: count(row.cache_read_tokens), durationMs: count(row.duration_ms),
        createdAt: Number.isFinite(Date.parse(row.created_at)) ? new Date(row.created_at).toISOString() : null });
    }
    if (!Number.isFinite(explainedUsd)) throw new Error('PROJECT_BILLING_SUM_INVALID');
    const difference = project.spent_usd - explainedUsd;
    return { project, billing: { source: 'retained_project_events', totalUsd: project.spent_usd, explainedUsd,
      differenceUsd: Math.abs(difference) < 1e-9 ? 0 : difference, totalEntries: entries.length,
      shownEntries: Math.min(limit, entries.length), unpricedEntries, hasMore: entries.length > limit,
      unsettledRuntime: readUnsettledRuntimeBilling(db, projectId),
      entries: entries.slice(0, limit) } };
  });
}
