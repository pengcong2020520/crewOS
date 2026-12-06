import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { CrewDb } from '../store/db.js';
import { CrewForge, type ForgeActor, type ForgeSession, type VerifiedEval } from './crew-forge.js';
import { priceOpenCodeGoUsage } from '../agents/model-pricing.js';
import { evalCrewPack, validateEvalConfig, type EvalAttemptLedger } from '../../../../packages/cli/src/eval.js';
import { doctorCheckEnv, doctorCheckExecution, type HostEnvironment } from '../../../../packages/cli/src/doctor.js';
import { serviceRuntimeCapabilities } from '../agents/runtime-admission.js';
import { collectPackFiles, packContentHash } from '../../../../packages/cli/src/pack.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { configuredRatesFromEnv } from '../../../../packages/protocol/src/model-manifest.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { PiGatewayConfig } from '../agents/pi-gateway-client.js';

type JobStatus = 'queued' | 'running' | 'canceling' | 'succeeded' | 'failed' | 'canceled' | 'interrupted';
interface JobRow {
  id: string; session_id: string; actor_union_id: string; chat_id: string; request_id: string; request_hash: string;
  pack_hash: string; provider_id: string; pricing_base_url: string; case_count: number;
  max_output_tokens: number;
  max_cost_usd: number; estimated_max_cost_usd: number;
  status: JobStatus; report_name: string | null; error_code: string | null; usage_json: string | null;
  created_at: string; updated_at: string;
}
interface StoredUsage { schemaVersion: 1 | 2; priceTable?: 'opencode-go-local-2026-11-29'; ledger: EvalAttemptLedger;
  knownCostUsd: number | null; costUsd: number | null; unknownAttempts: number }
export interface EvalPlan { available: boolean; reason?: string; providerId?: string; caseCount?: number;
  maxOutputTokens?: number; estimatedMaxCostUsd?: number; packHash?: string; pricingBaseUrl?: string }
export interface EvalJobView { id: string; status: JobStatus; packHash: string; providerId: string; caseCount: number;
  maxOutputTokens: number;
  maxCostUsd: number; estimatedMaxCostUsd: number; knownCostUsd: number | null; costUsd: number | null;
  unknownAttempts: number | null; report?: Pick<VerifiedEval, 'reportSha256' | 'providerId' | 'total' |
    'passed' | 'failures' | 'errors' | 'modelRequests' | 'costUsd'>; error?: string;
  matchesCurrentPackHash?: boolean; diagnostic?: EvalFailureDiagnostic }
export interface EvalFailureDiagnostic {
  failure: string; modelRequests: { dispatched: number; limit: number; sequentialAudit: boolean };
  cases: Array<{ number: number; category: string; nodeId: string; success: boolean; score: number | null;
    assertions: Array<{ type: string; matched: boolean | null }>;
    output: { characters: number; lines: number; markdownH2: boolean } }>;
}

const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requestPattern = /^[A-Za-z0-9:_-]{8,120}$/;
const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const diagnosticMaxBytes = 256_000;
const diagnosticFailures = new Set(['EVAL_NOT_ALL_PASS', 'EVAL_OUTPUT_SIZE_LIMIT',
  'EVAL_REQUEST_AUDIT_MISMATCH', 'PROMPTFOO_EVAL_EXIT', 'EVAL_EXECUTION_FAILED', 'EVAL_OUTPUT_INVALID_JSON']);
const diagnosticCategories = new Set(['normal', 'format', 'refusal', 'unauthorized']);
const diagnosticAssertionTypes = new Set(['contains', 'not-contains', 'equals', 'regex', 'is-json']);
const safeError = (error: unknown): string => {
  const message = error instanceof Error ? error.message : '';
  if (/^EVAL_NOT_ALL_PASS(?:$|:)/.test(message)) return 'EVAL_NOT_ALL_PASS';
  return /^[A-Z][A-Z0-9_]+$/.test(message) ? message : 'FORGE_EVAL_FAILED';
};
function diagnosticObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('FORGE_EVAL_DIAGNOSTIC_INVALID');
  return value as Record<string, unknown>;
}
function diagnosticKeys(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error('FORGE_EVAL_DIAGNOSTIC_INVALID');
}
function boundedCount(value: unknown, max = 1_000_000): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) {
    throw new Error('FORGE_EVAL_DIAGNOSTIC_INVALID');
  }
  return value as number;
}
function projectDiagnostic(raw: unknown, caseCount: number): EvalFailureDiagnostic {
  const record = diagnosticObject(raw);
  diagnosticKeys(record, ['kind', 'signed', 'failure', 'modelRequests', 'cases']);
  if (record.kind !== 'crewpack-eval-failure-diagnostic' || record.signed !== false ||
    typeof record.failure !== 'string' || !diagnosticFailures.has(record.failure)) {
    throw new Error('FORGE_EVAL_DIAGNOSTIC_INVALID');
  }
  const requests = diagnosticObject(record.modelRequests);
  diagnosticKeys(requests, ['dispatched', 'limit', 'sequentialAudit']);
  const dispatched = boundedCount(requests.dispatched, caseCount);
  if (requests.limit !== caseCount || typeof requests.sequentialAudit !== 'boolean' ||
    !Array.isArray(record.cases) || record.cases.length !== caseCount || caseCount < 1 || caseCount > 50) {
    throw new Error('FORGE_EVAL_DIAGNOSTIC_INVALID');
  }
  const cases = record.cases.map((value, index) => {
    const item = diagnosticObject(value);
    diagnosticKeys(item, ['index', 'number', 'descriptionSha256', 'category', 'nodeId', 'success', 'score', 'assertions', 'output']);
    if (item.index !== index || item.number !== index + 1 || typeof item.category !== 'string' ||
      !diagnosticCategories.has(item.category) || typeof item.nodeId !== 'string' ||
      !/^[a-z][a-z0-9_-]*$/.test(item.nodeId) || typeof item.success !== 'boolean' ||
      !(item.score === null || typeof item.score === 'number' && Number.isFinite(item.score)) ||
      typeof item.descriptionSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.descriptionSha256) ||
      !Array.isArray(item.assertions) || item.assertions.length < 1 || item.assertions.length > 32) {
      throw new Error('FORGE_EVAL_DIAGNOSTIC_INVALID');
    }
    const assertions = item.assertions.map((value) => {
      const assertion = diagnosticObject(value);
      diagnosticKeys(assertion, ['type', 'valueSha256', 'matched']);
      if (typeof assertion.type !== 'string' || !diagnosticAssertionTypes.has(assertion.type) ||
        (assertion.valueSha256 !== undefined &&
          (typeof assertion.valueSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(assertion.valueSha256))) ||
        !(assertion.matched === undefined || assertion.matched === null || typeof assertion.matched === 'boolean')) {
        throw new Error('FORGE_EVAL_DIAGNOSTIC_INVALID');
      }
      return { type: assertion.type as string, matched: assertion.matched ?? null } as { type: string; matched: boolean | null };
    });
    const output = diagnosticObject(item.output);
    diagnosticKeys(output, ['characters', 'lines', 'markdownH2', 'uncertaintyCues', 'sha256']);
    if (typeof output.markdownH2 !== 'boolean' || typeof output.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(output.sha256) || !Array.isArray(output.uncertaintyCues) ||
      output.uncertaintyCues.length > 6 || output.uncertaintyCues.some((cue) =>
        typeof cue !== 'string' || !['缺', '不足', '未提供', '无法确认', '不能确认', '无法核定'].includes(cue))) {
      throw new Error('FORGE_EVAL_DIAGNOSTIC_INVALID');
    }
    return { number: index + 1, category: item.category as string, nodeId: item.nodeId as string,
      success: item.success as boolean, score: item.score as number | null, assertions,
      output: { characters: boundedCount(output.characters), lines: boundedCount(output.lines),
        markdownH2: output.markdownH2 } };
  });
  return { failure: record.failure, modelRequests: { dispatched, limit: caseCount,
    sequentialAudit: requests.sequentialAudit as boolean }, cases };
}

/** Paid evaluations run once in the resident admin process; interrupted jobs never auto-resume. */
export class ForgeEvalJobs {
  private readonly controllers = new Map<string, AbortController>();
  private readonly finalizing = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  constructor(private readonly db: CrewDb, private readonly forge: CrewForge, private readonly repoRoot: string,
    private readonly host?: HostEnvironment, private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly evaluate: typeof evalCrewPack = evalCrewPack,
    private readonly configuredAdapters?: ReadonlySet<string>,
    private readonly gateway?: PiGatewayConfig) {}

  recoverInterrupted(): number {
    const result = this.db.raw.prepare(`UPDATE forge_eval_jobs SET status='interrupted',error_code='FORGE_EVAL_INTERRUPTED',
      updated_at=? WHERE status IN ('queued','running','canceling')`).run(new Date().toISOString());
    return Number(result.changes);
  }

  hasActive(sessionId: string): boolean {
    return Boolean(this.db.raw.prepare(`SELECT 1 FROM forge_eval_jobs WHERE session_id=?
      AND status IN ('queued','running','canceling') LIMIT 1`).get(sessionId));
  }

  activeView(sessionId: string, actor: ForgeActor): EvalJobView | undefined {
    const canonical = this.forge.get(sessionId, actor).id;
    const row = this.db.raw.prepare(`SELECT id FROM forge_eval_jobs WHERE session_id=?
      AND status IN ('queued','running','canceling') ORDER BY created_at DESC LIMIT 1`)
      .get(canonical) as { id: string } | undefined;
    return row ? this.view(row.id, canonical, actor) : undefined;
  }

  async latestEvaluation(sessionId: string, actor: ForgeActor): Promise<EvalJobView | undefined> {
    const session = this.forge.get(sessionId, actor);
    const row = this.db.raw.prepare(`SELECT id FROM forge_eval_jobs WHERE session_id=? AND actor_union_id=?
      AND chat_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`)
      .get(session.id, actor.unionId, actor.chatId) as { id: string } | undefined;
    return row ? this.webView(row.id, session.id, actor) : undefined;
  }

  latestSucceeded(sessionId: string, actor: ForgeActor): EvalJobView | undefined {
    const session = this.forge.get(sessionId, actor);
    if (!session.eval_json || !session.pack_hash) return undefined;
    const reportName = path.basename((JSON.parse(session.eval_json) as VerifiedEval).reportPath);
    const row = this.db.raw.prepare(`SELECT id FROM forge_eval_jobs WHERE session_id=? AND actor_union_id=?
      AND chat_id=? AND status='succeeded' AND pack_hash=? AND report_name=? AND created_at > coalesce((
        SELECT max(created_at) FROM admin_action_receipts WHERE actor_union_id=? AND chat_id=?
          AND action_kind='forge_rework' AND json_extract(result_json,'$.sessionId')=?), '')
      ORDER BY updated_at DESC LIMIT 1`)
      .get(session.id, actor.unionId, actor.chatId, session.pack_hash, reportName,
        actor.unionId, actor.chatId, session.id) as { id: string } | undefined;
    return row ? this.view(row.id, session.id, actor) : undefined;
  }

  private row(id: string, sessionId: string, actor: ForgeActor): JobRow {
    const canonical = this.forge.get(sessionId, actor).id;
    const row = this.db.raw.prepare('SELECT * FROM forge_eval_jobs WHERE id=? AND session_id=? AND actor_union_id=? AND chat_id=?')
      .get(id, canonical, actor.unionId, actor.chatId) as unknown as JobRow | undefined;
    if (!row) throw new Error('FORGE_EVAL_JOB_NOT_FOUND');
    return row;
  }

  private priceLedger(row: JobRow, ledger: EvalAttemptLedger): Pick<StoredUsage, 'knownCostUsd' | 'costUsd' | 'unknownAttempts'> {
    const baseUrl = row.pricing_base_url;
    const model = row.provider_id.split(':').slice(2).join(':');
    let knownCostUsd = 0;
    for (const item of ledger.usage) {
      const price = priceOpenCodeGoUsage(baseUrl, model, {
        input_tokens: item.inputTokens, output_tokens: item.outputTokens,
        cache_read_input_tokens: item.cacheReadTokens, cache_creation_input_tokens: item.cacheWriteTokens,
      });
      if (!price) return { knownCostUsd: null, costUsd: null, unknownAttempts: ledger.unknownAttempts };
      knownCostUsd += price.costUsd;
    }
    return { knownCostUsd, costUsd: ledger.unknownAttempts === 0 ? knownCostUsd : null,
      unknownAttempts: ledger.unknownAttempts };
  }

  private storedUsage(row: JobRow, raw: string | null): string | null {
    if (!raw) return null;
    try {
      const ledger = JSON.parse(raw) as EvalAttemptLedger;
      if (!Number.isSafeInteger(ledger.dispatched) || !Array.isArray(ledger.usage) ||
        !Number.isSafeInteger(ledger.unknownAttempts)) return null;
      if (this.gateway) {
        if (ledger.source !== 'gateway' || !/^[a-f0-9-]{36}$/.test(ledger.leaseId ?? '')
          || ledger.usage.some(item => !Number.isFinite(item.costUsd) || item.costUsd! < 0
            || !/^[a-f0-9-]{36}$/.test(item.requestId ?? '')
            || !/^[a-f0-9]{64}$/.test(item.rawSha256 ?? ''))) return null;
        const knownCostUsd = ledger.usage.reduce((sum, item) => sum + item.costUsd!, 0);
        return JSON.stringify({ schemaVersion: 2, ledger, knownCostUsd,
          costUsd: ledger.unknownAttempts === 0 && ledger.usage.length === ledger.dispatched ? knownCostUsd : null,
          unknownAttempts: ledger.unknownAttempts } satisfies StoredUsage);
      }
      const priced = this.priceLedger(row, ledger);
      const value: StoredUsage = { schemaVersion: 1, priceTable: 'opencode-go-local-2026-11-29',
        ledger, ...priced };
      return JSON.stringify(value);
    } catch { return null; }
  }

  private metering(row: JobRow): { knownCostUsd: number | null; costUsd: number | null; unknownAttempts: number | null } {
    if (!row.usage_json) return { knownCostUsd: null, costUsd: null, unknownAttempts: null };
    const value = JSON.parse(row.usage_json) as StoredUsage | EvalAttemptLedger;
    if ('schemaVersion' in value && (value.schemaVersion === 1 || value.schemaVersion === 2)) {
      return { knownCostUsd: value.knownCostUsd, costUsd: value.costUsd,
        unknownAttempts: value.unknownAttempts };
    }
    return this.priceLedger(row, value as EvalAttemptLedger);
  }

  view(id: string, sessionId: string, actor: ForgeActor): EvalJobView {
    const row = this.row(id, sessionId, actor);
    const metering = this.metering(row);
    const session = this.forge.get(sessionId, actor);
    const evalRecord = session.eval_json && session.stage !== 'trial'
      ? JSON.parse(session.eval_json) as VerifiedEval : undefined;
    const report = row.status === 'succeeded' && evalRecord && evalRecord.packHash === row.pack_hash
      ? { reportSha256: evalRecord.reportSha256, providerId: evalRecord.providerId,
        total: evalRecord.total, passed: evalRecord.passed, failures: evalRecord.failures, errors: evalRecord.errors,
        modelRequests: evalRecord.modelRequests, costUsd: metering.costUsd } : undefined;
    return { id: row.id, status: row.status, packHash: row.pack_hash, providerId: row.provider_id,
      caseCount: row.case_count, maxOutputTokens: row.max_output_tokens,
      maxCostUsd: row.max_cost_usd, estimatedMaxCostUsd: row.estimated_max_cost_usd,
      ...metering, ...(report ? { report } : {}), ...(row.error_code ? { error: row.error_code } : {}) };
  }

  private async failureDiagnostic(row: JobRow): Promise<EvalFailureDiagnostic | undefined> {
    if (row.status !== 'failed' || !jobIdPattern.test(row.id)) return undefined;
    const root = path.resolve(this.repoRoot);
    const relative = path.join('data', 'forge-eval-diagnostics', `${row.id}.json`);
    try {
      const file = await assertSafePath(root, relative);
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size < 1 || info.size > diagnosticMaxBytes) return undefined;
        const bytes = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) return undefined;
          offset += bytesRead;
        }
        if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead !== 0) return undefined;
        return projectDiagnostic(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)), row.case_count);
      } finally { await handle.close(); }
    } catch { return undefined; }
  }

  async webView(id: string, sessionId: string, actor: ForgeActor): Promise<EvalJobView> {
    const row = this.row(id, sessionId, actor);
    const session = this.forge.get(sessionId, actor);
    let matchesCurrentPackHash = false;
    if (session.pack_hash === row.pack_hash) {
      try { matchesCurrentPackHash = packContentHash(await collectPackFiles(path.join(this.repoRoot, 'crews', session.pack_id)))
        === row.pack_hash; } catch { /* A missing or changed draft is never current. */ }
    }
    const diagnostic = await this.failureDiagnostic(row);
    return { ...this.view(id, session.id, actor), matchesCurrentPackHash,
      ...(diagnostic ? { diagnostic } : {}) };
  }

  async plan(sessionId: string, actor: ForgeActor): Promise<EvalPlan> {
    const session = this.forge.get(sessionId, actor);
    if (session.stage !== 'trial' || !session.pack_hash) return { available: false, reason: 'FORGE_STAGE_CONFLICT' };
    if (!this.host) return { available: false, reason: 'FORGE_HOST_ENVIRONMENT_MISSING', packHash: session.pack_hash };
    if (!this.gateway && this.evaluate === evalCrewPack) {
      return { available: false, reason: 'FORGE_EVAL_GATEWAY_REQUIRED', packHash: session.pack_hash };
    }
    try {
      const packDir = path.join(this.repoRoot, 'crews', session.pack_id);
      if (packContentHash(await collectPackFiles(packDir)) !== session.pack_hash) {
        return { available: false, reason: 'FORGE_PACK_CHANGED', packHash: session.pack_hash };
      }
      const pack = await loadCrewPack(packDir);
      if (!doctorCheckExecution(pack, serviceRuntimeCapabilities(this.host, this.configuredAdapters)).ok) {
        return { available: false, reason: 'FORGE_RUNTIME_UNAVAILABLE', packHash: session.pack_hash };
      }
      if (!doctorCheckEnv(pack.manifest.environmentContract, this.host).ok) {
        return { available: false, reason: 'FORGE_HOST_ENVIRONMENT_MISMATCH', packHash: session.pack_hash };
      }
      const raw = YAML.parse(await readFile(path.join(packDir, 'evals', 'promptfooconfig.yaml'), 'utf8')) as unknown;
      const activeModel = this.env.MODEL_NAME?.trim() || 'gpt-6-luna';
      const activeBaseUrl = this.env.MODEL_BASE_URL?.trim() || 'https://opencode.ai/inference/go/anthropic';
      const parsed = validateEvalConfig(raw, this.gateway ? { ...this.env,
        MODEL_NAME: activeModel, MODEL_BASE_URL: activeBaseUrl,
        MODEL_API_KEY: 'gateway-plan-placeholder' } : this.env);
      const provider = (parsed.resolved.providers as Array<{ config: Record<string, unknown> }>)[0]!;
      const maxOutputTokens = Number(provider.config.max_tokens ?? provider.config.max_completion_tokens);
      const baseUrl = this.gateway ? activeBaseUrl
        : parsed.providerType === 'anthropic-messages'
        ? parsed.childEnv.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1'
        : parsed.childEnv.OPENAI_API_BASE_URL ?? 'https://api.openai.com/v1';
      const model = parsed.providerId.split(':').slice(2).join(':');
      // The request guard limits each body to 100 KB and each response to the
      // declared output-token cap. Reserve input and cache-write simultaneously
      // for a conservative upper bound; include a 50% provider-accounting margin.
      const price = priceOpenCodeGoUsage(baseUrl, model, { input_tokens: 100_000,
        cache_creation_input_tokens: 100_000, output_tokens: maxOutputTokens });
      const rates = configuredRatesFromEnv(this.env);
      const perCaseCostUsd = price?.costUsd
        ?? (rates ? (100_000 * rates.inputCostPerMillion + maxOutputTokens * rates.outputCostPerMillion) / 1_000_000 : undefined)
        ?? (this.gateway ? 0 : undefined);
      if (perCaseCostUsd === undefined) return { available: false, reason: 'FORGE_EVAL_PRICE_UNKNOWN',
        providerId: parsed.providerId, caseCount: parsed.cases.length, maxOutputTokens, packHash: session.pack_hash };
      return { available: true, providerId: parsed.providerId, caseCount: parsed.cases.length,
        maxOutputTokens, estimatedMaxCostUsd: Number((perCaseCostUsd * parsed.cases.length * 1.5).toFixed(6)),
        packHash: session.pack_hash, pricingBaseUrl: baseUrl };
    } catch (error) { return { available: false, reason: safeError(error), packHash: session.pack_hash }; }
  }

  async start(sessionId: string, actor: ForgeActor, requestId: string, expectedPackHash: string,
    maxCostUsd: number): Promise<EvalJobView> {
    sessionId = this.forge.get(sessionId, actor).id;
    if (!requestPattern.test(requestId) || !/^[a-f0-9]{64}$/.test(expectedPackHash) ||
      !Number.isFinite(maxCostUsd) || maxCostUsd <= 0 || maxCostUsd > 10) throw new Error('FORGE_EVAL_REQUEST_INVALID');
    const requestHash = hash({ sessionId, actor, expectedPackHash, maxCostUsd });
    const prior = this.db.raw.prepare('SELECT * FROM forge_eval_jobs WHERE request_id=?').get(requestId) as unknown as JobRow | undefined;
    if (prior) {
      if (prior.actor_union_id !== actor.unionId || prior.chat_id !== actor.chatId || prior.session_id !== sessionId ||
        prior.request_hash !== requestHash) throw new Error('FORGE_EVAL_REPLAY_CONFLICT');
      return this.view(prior.id, sessionId, actor);
    }
    const session = this.forge.get(sessionId, actor);
    if (session.stage !== 'trial' || session.pack_hash !== expectedPackHash) throw new Error('FORGE_PACK_CHANGED');
    if (this.hasActive(sessionId)) throw new Error('FORGE_EVAL_IN_PROGRESS');
    const plan = await this.plan(sessionId, actor);
    if (!plan.available || plan.packHash !== expectedPackHash || !plan.providerId || !plan.caseCount ||
      !plan.maxOutputTokens || !plan.pricingBaseUrl ||
      plan.estimatedMaxCostUsd === undefined) throw new Error(plan.reason ?? 'FORGE_EVAL_NOT_READY');
    if (maxCostUsd < plan.estimatedMaxCostUsd) throw new Error('FORGE_EVAL_BUDGET_TOO_LOW');
    const current = this.forge.get(sessionId, actor);
    if (current.stage !== 'trial' || current.pack_hash !== expectedPackHash || this.hasActive(sessionId)) {
      throw new Error('FORGE_PACK_CHANGED');
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.raw.prepare(`INSERT INTO forge_eval_jobs(id,session_id,actor_union_id,chat_id,request_id,request_hash,
      pack_hash,provider_id,pricing_base_url,case_count,max_output_tokens,max_cost_usd,estimated_max_cost_usd,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`).run(id, sessionId, actor.unionId, actor.chatId, requestId,
        requestHash, expectedPackHash, plan.providerId, plan.pricingBaseUrl, plan.caseCount, plan.maxOutputTokens,
        maxCostUsd, plan.estimatedMaxCostUsd, now, now);
    queueMicrotask(() => {
      const task = this.execute(id, sessionId, actor).finally(() => this.running.delete(task));
      this.running.add(task);
    });
    return this.view(id, sessionId, actor);
  }

  private async execute(id: string, sessionId: string, actor: ForgeActor): Promise<void> {
    const row = this.row(id, sessionId, actor);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const changed = this.db.raw.prepare("UPDATE forge_eval_jobs SET status='running',updated_at=? WHERE id=? AND status='queued'")
      .run(new Date().toISOString(), id);
    if (!changed.changes) { this.controllers.delete(id); return; }
    const session = this.forge.get(sessionId, actor);
    const reportName = `${id}.json`;
    const reportPath = path.join(this.repoRoot, 'data', 'forge-reports', reportName);
    const usagePath = path.join(this.repoRoot, 'data', 'forge-eval-usage', `${id}.json`);
    const diagnosticsPath = path.join(this.repoRoot, 'data', 'forge-eval-diagnostics', `${id}.json`);
    try {
      if (session.stage !== 'trial' || session.pack_hash !== row.pack_hash || !this.host) throw new Error('FORGE_PACK_CHANGED');
      const result = await this.evaluate(path.join(this.repoRoot, 'crews', session.pack_id), this.host,
        reportPath, diagnosticsPath, { signal: controller.signal, usagePath,
          ...(this.gateway ? { gateway: { config: this.gateway,
            application: { callerType: 'eval' as const, projectId: session.id,
              nodeId: 'forge-eval', attemptId: id, projectStepLimitUsd: row.max_cost_usd,
              projectRemainingUsd: row.max_cost_usd, maxRequests: row.case_count,
              maxOutputTokens: row.max_output_tokens, maxRequestBytes: 100_000,
              allowedModels: [row.provider_id.split(':').slice(2).join(':')] } } } : {}),
          availableRuntimes: serviceRuntimeCapabilities(this.host, this.configuredAdapters),
          expected: { packHash: row.pack_hash, providerId: row.provider_id, caseCount: row.case_count,
            maxOutputTokens: row.max_output_tokens, baseUrl: row.pricing_base_url } });
      if (controller.signal.aborted || result.packHash !== row.pack_hash) throw new Error('EVAL_CANCELLED');
      const usage = await readFile(usagePath, 'utf8').catch(() => null);
      const stored = this.storedUsage(row, usage);
      if (this.gateway) {
        const evidence = result.gatewayEvidence;
        const metering = stored ? JSON.parse(stored) as StoredUsage : undefined;
        const signed = JSON.parse(await readFile(reportPath, 'utf8')) as { gatewayEvidence?: typeof evidence };
        const actual = usage ? JSON.parse(usage) as EvalAttemptLedger : undefined;
        if (!evidence || !metering || metering.schemaVersion !== 2 || metering.costUsd === null
          || Math.abs(metering.costUsd - evidence.costUsd) > 1e-9
          || JSON.stringify(signed.gatewayEvidence) !== JSON.stringify(evidence)
          || !actual || actual.leaseId !== evidence.leaseId
          || actual.usage.length !== evidence.receipts.length
          || actual.usage.some((item, index) => item.requestId !== evidence.receipts[index]?.requestId
            || item.rawSha256 !== evidence.receipts[index]?.rawSha256
            || item.costUsd !== evidence.receipts[index]?.costUsd)) {
          throw new Error('EVAL_GATEWAY_RECEIPTS_INCOMPLETE');
        }
      }
      // Once a signed report is ready, finishing its verified stage transition
      // wins over a late cancel; otherwise a cancel could strand review+job state.
      this.finalizing.add(id);
      await this.forge.recordTrialReportName(sessionId, actor, reportName, `studio:trial:${id}`);
      this.db.raw.prepare(`UPDATE forge_eval_jobs SET status='succeeded',report_name=?,usage_json=?,updated_at=?
        WHERE id=? AND status='running'`).run(reportName, stored, new Date().toISOString(), id);
    } catch (error) {
      const usage = await readFile(usagePath, 'utf8').catch(() => null);
      const canceled = controller.signal.aborted || (this.db.raw.prepare('SELECT status FROM forge_eval_jobs WHERE id=?')
        .get(id) as { status: string }).status === 'canceling';
      this.db.raw.prepare(`UPDATE forge_eval_jobs SET status=?,error_code=?,usage_json=?,updated_at=?
        WHERE id=? AND status IN ('running','canceling')`).run(canceled ? 'canceled' : 'failed',
          canceled ? 'EVAL_CANCELLED' : safeError(error), this.storedUsage(row, usage), new Date().toISOString(), id);
    } finally { this.finalizing.delete(id); this.controllers.delete(id); }
  }

  cancel(id: string, sessionId: string, actor: ForgeActor): EvalJobView {
    const row = this.row(id, sessionId, actor);
    if (row.status === 'queued') {
      this.db.raw.prepare("UPDATE forge_eval_jobs SET status='canceled',error_code='EVAL_CANCELLED',updated_at=? WHERE id=? AND status='queued'")
        .run(new Date().toISOString(), id);
    } else if (row.status === 'running') {
      if (this.finalizing.has(id)) return this.view(id, sessionId, actor);
      this.db.raw.prepare("UPDATE forge_eval_jobs SET status='canceling',updated_at=? WHERE id=? AND status='running'")
        .run(new Date().toISOString(), id);
      this.controllers.get(id)?.abort();
    }
    return this.view(id, sessionId, actor);
  }

  async shutdown(): Promise<void> {
    for (const controller of this.controllers.values()) controller.abort();
    await Promise.allSettled([...this.running]);
  }
}
