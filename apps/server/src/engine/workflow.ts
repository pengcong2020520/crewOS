import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rm, rename, access } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { CrewDb, type ProjectRow } from '../store/db.js';
import { assertSafePath, prepareRoleWorkspace, roleAllowsArtifact, type RoleWorkspace } from '../../../../packages/core-guard/src/access.js';
import { isReviewedGate, nodeById, type CrewPack, type WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import { validateClarifyQuestions } from '../../../../packages/protocol/src/questions.js';
import { contentValidationFailure, docDeliveryClaimFailure } from '../../../../packages/protocol/src/content-validator.js';
import { hashPack, hashPackSync } from '../../../../packages/protocol/src/hash.js';
import { hashSourceArtifacts } from '../../../../packages/protocol/src/source-hash.js';
import { Lanes } from './lanes.js';
import { Publication, publicationCommitKey, recoverProjectPublications } from './artifact-publication.js';
import { deliverPendingDocs, enqueueDocDeliveries } from './doc-delivery-outbox.js';
import { ProjectExecutionLease } from './project-execution-lease.js';
import { inspectBudgetRestartDraft } from '../agents/budget-restart-draft.js';
import { commitArtifactRevisions, discardOrphanRevisionSnapshots, discardUncommittedSnapshots, prepareArtifactRevisions,
  type PreparedArtifactRevision } from './artifact-revisions.js';
import { redactSandboxFailureExcerpt, type NodeSandbox } from '../sandbox/docker-node.js';
import { runtimeChargeDelta } from '../agents/durable-runtime-executor.js';
import type { RuntimeUsageProof } from '../agents/runtime-error.js';
import { syncSharedFactBoard, syncSharedFactBoardSync } from '../agents/shared-fact-board.js';
import { validateAcceptancePlan, type AcceptancePolicy } from '../eval/audit-spec.js';
import { type AuditDefect, fallbackBlockSummary, isAuditVerdictPassed, parseAuditVerdict } from './audit-verdict.js';
import type { AcceptanceRunResult, AcceptanceSpec } from '../eval/delivery-acceptance.js';
import { validateEditPlan } from '../media/edl-schema.js';
import { validateSelfMediaArtifacts } from '../media/self-media-packager.js';

export interface ExecutionResult { costUsd: number; artifacts: Record<string, string>; modelUsed?: string;
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; attemptId?: string; replayed?: boolean;
  usageProof?: RuntimeUsageProof }
export interface RoleExecutor {
  execute(input: { project: ProjectRow; node: WorkflowNode; workspace: RoleWorkspace; pack: CrewPack; idempotencyKey: string;
    signal: AbortSignal; acceptancePolicy?: AcceptancePolicy; runtimeAttempt?: { attemptId: string; markDispatched(): void } }): Promise<ExecutionResult>;
  readonly budgetRestartMode?: 'new-attempt-with-draft';
}
export interface DeliveryDocSink {
  sync(project: ProjectRow, artifactId: string, markdown: string, contentHash: string, signal?: AbortSignal): Promise<{ docId: string; url: string; revision: number }>;
}
export interface BlackBoxProbeInput {
  project: ProjectRow;
  node: WorkflowNode;
  pack: CrewPack;
  artifactsDir: string;
  spec: AcceptanceSpec;
  sourceHash?: string;
  signal: AbortSignal;
}
export interface BlackBoxProbeRunner {
  run(input: BlackBoxProbeInput): Promise<AcceptanceRunResult>;
}

function sandboxFailureSummary(output: string, timedOut: boolean): string {
  const titles = [...new Set([...output.matchAll(/(?:^|\n)✖ ([^\n]+)/g)].map((match) => match[1]!.trim()))];
  const cause = titles.slice(0, 4).join('; ') || output.split('\n').find((line) => /SyntaxError:|Error:/.test(line))?.trim() || 'nonzero exit';
  return `${timedOut ? 'timeout; ' : ''}${cause}`.slice(0, 360);
}

export class WorkflowRunner {
  private readonly inFlight = new Map<string, Promise<ProjectRow>>();
  private readonly controllers = new Map<string, AbortController>();
  constructor(readonly db: CrewDb, readonly repoRoot: string, readonly pack: CrewPack, readonly executor: RoleExecutor,
    readonly lanes = new Lanes(), readonly sandbox?: NodeSandbox, readonly docSink?: DeliveryDocSink,
    readonly blackBoxProbe?: BlackBoxProbeRunner) {}

  private get acceptancePolicy(): AcceptancePolicy {
    if (!this.blackBoxProbe) return 'basic';
    return this.pack.workflow.nodes.some(n => n.releaseEvidence) ? 'release' : 'probe';
  }

  private artifact(id: string) {
    const declaration = this.pack.manifest.artifacts.find((item) => item.id === id);
    if (!declaration) throw new Error(`ARTIFACT_UNDECLARED: ${id}`);
    return declaration;
  }

  private sourceArtifacts(node: WorkflowNode, validator: string): string[] {
    const ids = node.validatorConfig?.[validator]?.sourceArtifacts;
    if (!ids?.length) throw new Error(`SOURCE_ARTIFACTS_UNDECLARED: ${node.id}:${validator}`);
    return ids;
  }

  resume(projectId: string): Promise<ProjectRow> {
    const running = this.inFlight.get(projectId);
    if (running) return running;
    const controller = new AbortController();
    this.controllers.set(projectId, controller);
    const task = new ProjectExecutionLease(this.db, projectId).run(controller,
      () => this.runProject(projectId, controller.signal)).finally(() => {
      this.inFlight.delete(projectId);
      this.controllers.delete(projectId);
    });
    this.inFlight.set(projectId, task);
    return task;
  }

  abort(projectId: string): void { this.controllers.get(projectId)?.abort(new Error('PROJECT_STOPPED')); }

  async recoverPendingPublications(): Promise<void> {
    const projects = this.db.raw.prepare('SELECT id FROM projects').all() as Array<{ id: string }>;
    for (const project of projects) {
      await new ProjectExecutionLease(this.db, project.id).run(new AbortController(),
        () => this.recoverProjectPublication(project.id));
    }
  }

  private async recoverProjectPublication(projectId: string): Promise<void> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(projectId)) throw new Error('PROJECT_ID_UNSAFE');
    await recoverProjectPublications(this.db, path.join(this.repoRoot, 'workspace', projectId, 'artifacts'), projectId);
    const project = this.db.getProject(projectId);
    if (project?.pack_id === this.pack.manifest.id && project.pack_version === this.pack.manifest.version
      && project.pack_hash === await hashPack(this.pack.dir).catch(() => undefined)) {
      await discardOrphanRevisionSnapshots(this.db, this.repoRoot, projectId,
        new Set(this.pack.manifest.artifacts.map((artifact) => artifact.id)));
    }
  }

  private assertRunning(projectId: string, signal: AbortSignal): void {
    signal.throwIfAborted();
    if (this.db.getProject(projectId)?.status === 'stopped') throw new Error('PROJECT_STOPPED');
  }

  private async runProject(projectId: string, signal: AbortSignal): Promise<ProjectRow> {
    if (this.pack.manifest.executionMode === 'reference-only') throw new Error('REFERENCE_PACK_NOT_EXECUTABLE');
    if (!this.db.getProject(projectId)) throw new Error('PROJECT_NOT_FOUND');
    await this.recoverProjectPublication(projectId);
    const pinnedHash = await hashPack(this.pack.dir);
    for (let iteration = 0; iteration < this.pack.workflow.maxSteps; iteration++) {
      const project = this.db.getProject(projectId);
      if (!project) throw new Error('PROJECT_NOT_FOUND');
      if (['stopped', 'done', 'budget_paused', 'failed'].includes(project.status)) return project;
      if (project.pack_id !== this.pack.manifest.id || project.pack_version !== this.pack.manifest.version || project.pack_hash !== pinnedHash) throw new Error('PACK_MISMATCH');
      await deliverPendingDocs(this.db, projectId, this.docSink, signal);
      this.assertRunning(projectId, signal);
      const node = nodeById(this.pack, project.current_node_id);
      if (node.type === 'done') {
        this.db.transaction(() => { this.db.setProjectState(projectId, node.id, 'done'); this.db.emitEvent(projectId, 'project_done', {}); });
        await syncSharedFactBoard(this.db, this.repoRoot, projectId, this.pack).catch(() => {});
        return this.db.getProject(projectId)!;
      }
      if (node.type === 'human_gate') {
        this.db.transaction(() => { this.db.setProjectState(projectId, node.id, 'waiting_gate'); this.db.emitEvent(projectId, 'gate_waiting', { nodeId: node.id }, `gate:${projectId}:${node.id}:waiting`); });
        await syncSharedFactBoard(this.db, this.repoRoot, projectId, this.pack).catch(() => {});
        return this.db.getProject(projectId)!;
      }
      await this.runTask(project, node, signal);
    }
    if (signal.aborted || this.db.getProject(projectId)?.status === 'stopped') return this.db.getProject(projectId)!;
    this.db.setProjectState(projectId, this.db.getProject(projectId)!.current_node_id, 'failed', 'MAX_STEPS_EXCEEDED');
    return this.db.getProject(projectId)!;
  }

  private hasAcceptanceReceipt(projectId: string, nodeId: string, sourceHash: string, specHash: string): boolean {
    const latest = this.db.raw.prepare(`SELECT payload_json FROM project_events
      WHERE project_id=? AND kind='blackbox_acceptance_probe' AND json_extract(payload_json,'$.nodeId')=?
      ORDER BY seq DESC LIMIT 1`).get(projectId, nodeId) as { payload_json: string } | undefined;
    if (!latest) return false;
    const proof = JSON.parse(latest.payload_json);
    return proof.verdict === 'passed' && proof.sourceHash === sourceHash && proof.specHash === specHash
      && proof.gateVersion === 1 && proof.failedRequired?.length === 0;
  }

  // Both independent HTTP failures and the auditor's findings consume the same retry allowance.
  private blockAudit(project: ProjectRow, node: WorkflowNode, defects: AuditDefect[], report: string,
    p2Count: number, evidence?: { sourceHash?: string; specHash: string }): string | undefined {
    this.db.recordEvalCandidate({
      projectId: project.id, nodeId: node.id, roleId: node.role!, packId: project.pack_id,
      packVersion: project.pack_version, triggerKind: 'audit_block', demandSnapshot: project.demand_raw,
      failureExcerpt: report, reason: defects.map(d => `[${d.severity}] ${d.summary}`).join('; '),
    });
    const prior = this.db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=?
      AND kind='audit_blocked' AND seq>coalesce((SELECT max(seq) FROM project_events
        WHERE project_id=? AND kind='audit_manual_repair'),0)`).get(project.id, project.id) as { n: number };
    const detail = { nodeId: node.id, defects, p0Count: defects.filter(d => d.severity === 'P0').length,
      p1Count: defects.filter(d => d.severity === 'P1').length, p2Count, ...evidence };
    if (!node.onFailRetry || prior.n >= (node.maxAutoRetries ?? 0)) {
      this.db.setProjectState(project.id, node.id, 'failed', 'AUDIT_RETRY_EXHAUSTED');
      this.db.emitEvent(project.id, 'audit_retry_exhausted', detail);
      return undefined;
    }
    this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id IN (?,?)')
      .run(project.id, node.id, node.onFailRetry);
    this.db.emitEvent(project.id, 'audit_blocked', { ...detail, retryNode: node.onFailRetry, attempt: prior.n + 1 });
    return node.onFailRetry;
  }

  private async probeBeforeReview(project: ProjectRow, node: WorkflowNode, artifactsDir: string,
    sourceHash: string | undefined, signal: AbortSignal): Promise<boolean> {
    const declaration = this.pack.manifest.artifacts.find(a => a.path === 'specs/acceptance.json');
    if (!this.blackBoxProbe || !declaration) return true;
    let result: AcceptanceRunResult | undefined;
    let specHash = '';
    let specId = 'invalid';
    let errorCode = 'ACCEPTANCE_SPEC_INVALID';
    try {
      const raw = await readFile(await assertSafePath(artifactsDir, declaration.path));
      specHash = createHash('sha256').update(raw).digest('hex');
      const spec = JSON.parse(raw.toString('utf8')) as AcceptanceSpec;
      validateAcceptancePlan(spec, this.acceptancePolicy);
      specId = spec.id;
      const producer = this.pack.workflow.nodes.find(n => n.outputs?.includes(declaration.id));
      if (producer) {
        const revision = this.db.raw.prepare(`SELECT content_sha256 FROM artifact_revisions WHERE project_id=?
          AND artifact_id=? ORDER BY version DESC LIMIT 1`).get(project.id, declaration.id);
        if (revision?.content_sha256 !== specHash) throw new Error('ACCEPTANCE_SPEC_CHANGED');
      }
      errorCode = 'ACCEPTANCE_PROBE_FAILED';
      const outcome = await this.lanes.runInLane('heavy', () => this.blackBoxProbe!.run({
        project, node, pack: this.pack, artifactsDir, spec, sourceHash, signal,
      }), signal);
      this.assertRunning(project.id, signal);
      if (sourceHash && sourceHash !== await this.codeSourceHash(artifactsDir,
        this.sourceArtifacts(node, 'auditor_verified_real_files'))) throw new Error('ACCEPTANCE_SOURCE_CHANGED');
      if (outcome.specId !== spec.id || outcome.verdict === 'passed' && (
        outcome.infrastructureError || outcome.failedRequired.length || outcome.checks.some(c => c.required && c.status !== 'passed')
        || spec.phases.some(p => p.requests.some(r => r.required !== false
          && !outcome.checks.some(c => c.required && c.id === r.id && c.phase === p.name && c.status === 'passed')))
        || outcome.app.restarts !== spec.phases.filter(p => p.restart).length)) {
        throw new Error('ACCEPTANCE_RECEIPT_INVALID');
      }
      result = outcome;
    } catch (error) {
      this.assertRunning(project.id, signal);
      if (error instanceof Error && /^ACCEPTANCE_[A-Z_]{1,64}$/.test(error.message)) errorCode = error.message;
    }
    this.assertRunning(project.id, signal);
    const verdict = result?.verdict ?? 'unevaluable';
    const failedRequired = result?.failedRequired ?? [];
    const checks = (result?.checks ?? []).map(check => ({
      id: check.id, phase: check.phase, required: check.required, status: check.status, reasonCode: check.reasonCode,
      observed: { method: check.observed.method, path: check.observed.path.split('?')[0],
        status: check.observed.status, durationMs: check.observed.durationMs },
    }));
    const infrastructureError = result ? result.infrastructureError : errorCode;
    this.db.emitEvent(project.id, 'blackbox_acceptance_probe', {
      gateVersion: 1, nodeId: node.id, specId, specHash, sourceHash, verdict, failedRequired, checks,
      restarts: result?.app.restarts ?? 0, infrastructureError,
    });
    await syncSharedFactBoard(this.db, this.repoRoot, project.id, this.pack);
    this.assertRunning(project.id, signal);
    if (verdict === 'passed') return true;
    if (verdict !== 'failed' || infrastructureError || !failedRequired.length) {
      throw new Error(infrastructureError ?? 'ACCEPTANCE_UNEVALUABLE');
    }
    const defects = failedRequired.map(id => {
      const failed = checks.find(c => c.id === id && c.status === 'failed');
      return { id, severity: 'P1' as const, summary: `独立验收 ${id} 失败，${failed?.reasonCode ?? 'CHECK_FAILED'}`,
        reproduction: failed ? `${failed.observed.method} ${failed.observed.path} HTTP ${failed.observed.status ?? '无响应'}` : '' };
    });
    this.db.transaction(() => {
      this.assertRunning(project.id, signal);
      const next = this.blockAudit(project, node, defects, defects.map(d => d.summary).join('\n'), 0, { sourceHash, specHash });
      if (next) this.db.setProjectState(project.id, next, 'queued');
    });
    await syncSharedFactBoard(this.db, this.repoRoot, project.id, this.pack);
    return false;
  }

  private async runTask(project: ProjectRow, node: WorkflowNode, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const role = this.pack.manifest.roles.find((item) => item.id === node.role);
    if (!role) throw new Error(`ROLE_NOT_FOUND: ${node.role}`);
    const workspace = await prepareRoleWorkspace(this.repoRoot, project.pack_id, project.id, role.id, this.pack.dir);
    signal.throwIfAborted();
    const upstreamHasher = createHash('sha256');
    const upstreamHashes: Record<string, string> = {};
    for (const id of node.dependsOnArtifacts ?? []) {
      const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
      if (!roleAllowsArtifact(role.readDirs, artifact.path)) throw new Error(`ROLE_READ_DENIED: ${role.id}:${artifact.path}`);
      try {
        const file = await assertSafePath(workspace.artifactsDir, artifact.path);
        await access(file);
        const bytes = await readFile(file);
        upstreamHasher.update(id).update(bytes);
        upstreamHashes[id] = createHash('sha256').update(bytes).digest('hex');
      }
      catch { throw new Error(`UPSTREAM_ARTIFACT_MISSING: ${id}`); }
    }
    const sources = this.db.raw.prepare(`SELECT source_id,content_sha256,cache_key FROM source_ledger
      WHERE project_id=? AND status='ready' AND (?=1 OR detected_mime NOT LIKE 'image/%') ORDER BY source_id`)
      .all(project.id, role.visionAccess === true ? 1 : 0);
    const sourcePart = sources.length ? `\0${JSON.stringify(sources)}` : '';
    const lineage = createHash('sha256').update(`${project.demand_raw}\0${node.id}\0${project.pack_hash}\0${upstreamHasher.digest('hex')}${sourcePart}`).digest('hex');
    signal.throwIfAborted();
    let reusableCheckpoint = this.db.hasCheckpoint(project.id, node.id, lineage);
    const auditConfig = node.validatorConfig?.auditor_verified_real_files;
    if (reusableCheckpoint && auditConfig) {
      const reportId = auditConfig.artifactId!;
      const prior = await readFile(await assertSafePath(workspace.artifactsDir, this.artifact(reportId).path), 'utf8').catch(() => '');
      const auditTest = this.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code,json_extract(payload_json,'$.sourceHash') AS hash FROM project_events WHERE project_id=? AND kind='audit_sandbox_test' ORDER BY seq DESC LIMIT 1")
        .get(project.id) as { code: number; hash: string } | undefined;
      reusableCheckpoint = isAuditVerdictPassed(prior) && auditTest?.code === 0
        && auditTest.hash === await this.codeSourceHash(workspace.artifactsDir, this.sourceArtifacts(node, 'auditor_verified_real_files'));
      const spec = this.pack.manifest.artifacts.find(a => a.path === 'specs/acceptance.json');
      if (this.blackBoxProbe && spec && reusableCheckpoint) {
        reusableCheckpoint = Boolean(auditTest?.hash && upstreamHashes[spec.id]
          && this.hasAcceptanceReceipt(project.id, node.id, auditTest.hash, upstreamHashes[spec.id]!));
      }
      if (!reusableCheckpoint) this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id=?').run(project.id, node.id);
    }
    if (reusableCheckpoint) {
      const next = node.next ?? node.onPass;
      if (!next) throw new Error(`NO_NEXT_NODE: ${node.id}`);
      signal.throwIfAborted();
      this.db.setProjectState(project.id, next, 'queued');
      return;
    }
    const started = performance.now();
    let result: ExecutionResult;
    try {
      let auditSourceHash: string | undefined;
      if (auditConfig) {
        if (!this.sandbox) throw new Error('AUDIT_SANDBOX_NOT_CONFIGURED');
        const sourceHash = await this.codeSourceHash(workspace.artifactsDir, this.sourceArtifacts(node, 'auditor_verified_real_files'));
        auditSourceHash = sourceHash;
        const sourceNode = nodeById(this.pack, auditConfig.sourceNodeId!);
        const command = sourceNode.validatorConfig?.sandbox_unit_tests_exit_zero?.testCommand;
        const tested = await this.sandbox.runTests(workspace.artifactsDir, command, signal);
        signal.throwIfAborted();
        this.db.emitEvent(project.id, 'audit_sandbox_test', {
          nodeId: node.id, sourceHash, ...tested,
          ...(tested.exitCode !== 0 || tested.timedOut
            ? { failureExcerpt: redactSandboxFailureExcerpt(tested.output) } : {}),
        });
        if (tested.exitCode !== 0 || tested.timedOut) throw new Error(`AUDIT_SANDBOX_TEST_FAILED: ${sandboxFailureSummary(tested.output, tested.timedOut)}`);
      }
      if (node.type === 'review' && !await this.probeBeforeReview(project, node,
        workspace.artifactsDir, auditSourceHash, signal)) return;
      const lane = role.runtime === 'codex' ? 'heavy' : 'standard';
      result = await this.lanes.runInLane(lane, () => this.executor.execute({
        project, node, workspace, pack: this.pack, acceptancePolicy: this.acceptancePolicy,
        idempotencyKey: `${project.id}:${node.id}:${lineage}`, signal,
      }), signal);
      if (!Number.isFinite(result.costUsd) || result.costUsd < 0) throw new Error('INVALID_COST');
      if ((role.runtime === 'pi' || role.runtime === 'codex') && !result.attemptId) throw new Error('RUNTIME_ATTEMPT_REQUIRED');
    } catch (error) {
      const budgetCircuit = String(error).includes('BUDGET_CIRCUIT_OPEN');
      this.db.transaction(() => {
        const known = error && typeof error === 'object' && 'incurredCostUsd' in error ? Number(error.incurredCostUsd) : 0;
        const attemptId = error && typeof error === 'object' && 'attemptId' in error && typeof error.attemptId === 'string'
          ? error.attemptId : undefined;
        const billed = runtimeChargeDelta(this.db, { projectId: project.id, nodeId: node.id, roleId: role.id,
          runtime: role.runtime, packHash: project.pack_hash, attemptId,
          costUsd: Number.isFinite(known) && known >= 0 ? known : 0 });
        if (Number.isFinite(billed) && billed > 0) this.db.addCost(project.id, billed);
        const cancelled = signal.aborted || this.db.getProject(project.id)?.status === 'stopped';
        if (error && typeof error === 'object' && 'inputTokens' in error && 'outputTokens' in error) {
          this.db.emitEvent(project.id, cancelled ? 'agent_execution_cancelled'
            : budgetCircuit ? 'agent_execution_budget_paused' : 'agent_execution_failed', { nodeId: node.id, roleId: role.id,
            inputTokens: Number(error.inputTokens) || 0, outputTokens: Number(error.outputTokens) || 0,
            cacheReadTokens: 'cacheReadTokens' in error ? Number(error.cacheReadTokens) || 0 : 0,
            model: 'modelUsed' in error ? error.modelUsed : undefined, costUsd: billed, attemptId,
            costKnown: !('outcome' in error && error.outcome === 'unknown') });
        }
        if (cancelled) {
          this.db.emitEvent(project.id, 'step_cancelled', { nodeId: node.id, incurredCostUsd: billed });
          return;
        }
        if (budgetCircuit) {
          this.db.setProjectState(project.id, node.id, 'budget_paused', 'BUDGET_CIRCUIT_OPEN');
          this.db.emitEvent(project.id, 'budget_paused', { nodeId: node.id, spentUsd: this.db.getProject(project.id)?.spent_usd });
          return;
        }
        this.db.setProjectState(project.id, node.id, 'failed', String(error));
        this.db.emitEvent(project.id, 'step_failed', { nodeId: node.id, message: String(error), incurredCostUsd: billed });
        this.db.recordEvalCandidate({
          projectId: project.id,
          nodeId: node.id,
          roleId: role.id,
          packId: project.pack_id,
          packVersion: project.pack_version,
          triggerKind: 'node_failure',
          demandSnapshot: project.demand_raw,
          failureExcerpt: String(error),
          reason: String(error).slice(0, 400),
        });
      });
      await syncSharedFactBoard(this.db, this.repoRoot, project.id, this.pack).catch(() => {});
      if (budgetCircuit && !signal.aborted && this.db.getProject(project.id)?.status === 'budget_paused') return;
      throw error;
    }
    const paused = this.db.transaction(() => {
      const charged = runtimeChargeDelta(this.db, { projectId: project.id, nodeId: node.id, roleId: role.id,
        runtime: role.runtime, packHash: project.pack_hash, attemptId: result.attemptId, costUsd: result.costUsd });
      const updated = this.db.addCost(project.id, charged);
      this.db.emitEvent(project.id, 'telemetry_span', { nodeId: node.id, durationMs: Math.round(performance.now() - started),
        model: result.modelUsed, inputTokens: result.inputTokens ?? 0, outputTokens: result.outputTokens ?? 0,
        cacheReadTokens: result.cacheReadTokens ?? 0, costUsd: charged, totalUsd: updated.spent_usd,
        ...(result.attemptId ? { attemptId: result.attemptId, replayed: result.replayed === true } : {}) });
      if (updated.status === 'stopped') return true;
      if (result.costUsd > updated.step_limit_usd || updated.spent_usd >= updated.budget_limit_usd) {
        this.db.setProjectState(project.id, node.id, 'budget_paused', 'BUDGET_CIRCUIT_OPEN');
        this.db.emitEvent(project.id, 'budget_paused', { nodeId: node.id, spentUsd: updated.spent_usd });
        return true;
      }
      if (!updated.budget_warned_80 && updated.spent_usd >= updated.budget_limit_usd * this.pack.manifest.budget.warnThresholdRatio) {
        this.db.raw.prepare('UPDATE projects SET budget_warned_80=1 WHERE id=?').run(project.id);
        this.db.emitEvent(project.id, 'budget_warning', { spentUsd: updated.spent_usd });
      }
      return false;
    });
    if (paused) return;
    let publication: Publication | undefined;
    let revisions: PreparedArtifactRevision[] = [];
    try {
      this.assertRunning(project.id, signal);
      const stageDir = await this.stageArtifacts(node, workspace, result.artifacts);
      this.assertRunning(project.id, signal);
      await this.validate(project, node, stageDir, signal);
      this.assertRunning(project.id, signal);
      if ((node.outputs ?? []).some((id) => this.artifact(id).syncFeishuDoc) && !this.docSink) {
        throw new Error('FEISHU_DOC_SINK_NOT_CONFIGURED');
      }
      publication = await this.preparePublication(project, node, role.writeDirs, workspace, stageDir);
      await publication.publish(signal, (file) => {
        this.db.emitEvent(project.id, 'artifact_publish_pending', { nodeId: node.id, publicationId: publication!.id, path: file.relativePath });
      });
      this.assertRunning(project.id, signal);
      revisions = await prepareArtifactRevisions({ projectId: project.id, node, pack: this.pack,
        workspace, artifacts: result.artifacts, upstreamHashes });
      this.assertRunning(project.id, signal);
      const committed = this.db.transaction(() => {
        if (signal.aborted || this.db.getProject(project.id)?.status === 'stopped') return false;
        let next = node.next ?? node.onPass;
        let auditBlocked = false;
        const verdictId = node.validatorConfig?.audit_verdict_pass?.artifactId;
        if (node.type === 'review' && verdictId) {
          const report = result.artifacts[verdictId] ?? '';
          const parsedVerdict = parseAuditVerdict(report);
          if (parsedVerdict.effectiveVerdict === 'BLOCK') {
            auditBlocked = true;
            const blockingDefects = [...parsedVerdict.p0Defects, ...parsedVerdict.p1Defects];
            const defects = blockingDefects.length
              ? blockingDefects
              : [{ id: 'P1-1', severity: 'P1' as const, summary: fallbackBlockSummary(report) }];
            next = this.blockAudit(project, node, defects, report, parsedVerdict.p2Suggestions.length);
            if (!next) {
              this.markPublicationCommitted(project, node, publication!, result.artifacts, revisions);
              return true;
            }
          } else {
            this.db.emitEvent(project.id, parsedVerdict.downgradedFromBlock ? 'audit_p2_converged' : 'audit_passed', {
              nodeId: node.id,
              downgradedFromBlock: parsedVerdict.downgradedFromBlock,
              p2Suggestions: parsedVerdict.p2Suggestions,
            });
          }
        }
        if (!next) throw new Error(`NO_NEXT_NODE: ${node.id}`);
        if (!auditBlocked) this.db.saveCheckpoint(project.id, node.id, lineage, role.id, role.runtime,
          result.costUsd, Math.round(performance.now() - started), result);
        this.db.setProjectState(project.id, next, 'queued');
        this.db.emitEvent(project.id, 'step_completed', { nodeId: node.id, next });
        this.markPublicationCommitted(project, node, publication!, result.artifacts, revisions);
        return true;
      });
      if (!committed) throw new Error('PROJECT_STOPPED');
    } catch (error) {
      let failure: unknown = error;
      if (publication) {
        try { await publication.rollback(); }
        catch (rollbackError) {
          this.db.emitEvent(project.id, 'artifact_rollback_failed', { nodeId: node.id, message: String(rollbackError) });
          failure = new AggregateError([error, rollbackError], 'PUBLICATION_ROLLBACK_FAILED');
        }
      }
      if (revisions.length) {
        try { await discardUncommittedSnapshots(this.db, this.repoRoot, project.id, revisions); }
        catch { this.db.emitEvent(project.id, 'artifact_revision_cleanup_pending', { nodeId: node.id }); }
      }
      this.db.transaction(() => {
        if (signal.aborted || this.db.getProject(project.id)?.status === 'stopped') {
          this.db.emitEvent(project.id, 'step_cancelled', { nodeId: node.id, incurredCostUsd: result.costUsd });
          return;
        }
        this.db.setProjectState(project.id, node.id, 'failed', String(failure));
        this.db.emitEvent(project.id, 'step_failed', { nodeId: node.id, message: String(failure) });
        this.db.recordEvalCandidate({
          projectId: project.id,
          nodeId: node.id,
          roleId: role.id,
          packId: project.pack_id,
          packVersion: project.pack_version,
          triggerKind: 'node_failure',
          demandSnapshot: project.demand_raw,
          failureExcerpt: String(failure),
          reason: String(failure).slice(0, 400),
        });
      });
      await syncSharedFactBoard(this.db, this.repoRoot, project.id, this.pack).catch(() => {});
      throw failure;
    }
    await syncSharedFactBoard(this.db, this.repoRoot, project.id, this.pack).catch(() => {});
    await publication.cleanup().catch((error) => {
      this.db.emitEvent(project.id, 'artifact_publish_cleanup_pending', { nodeId: node.id, message: String(error) });
    });
    await deliverPendingDocs(this.db, project.id, this.docSink, signal);
  }

  private async stageArtifacts(node: WorkflowNode, workspace: RoleWorkspace, artifacts: Record<string, string>): Promise<string> {
    const stageDir = path.join(workspace.scratchDir, '.staged', node.id);
    await rm(stageDir, { recursive: true, force: true });
    await mkdir(stageDir, { recursive: true });
    for (const [id, content] of Object.entries(artifacts)) {
      if (!node.outputs?.includes(id)) throw new Error(`UNDECLARED_OUTPUT: ${id}`);
      const declaration = this.pack.manifest.artifacts.find((item) => item.id === id);
      if (!declaration) throw new Error(`UNKNOWN_ARTIFACT: ${id}`);
      const target = await assertSafePath(stageDir, declaration.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
    }
    return stageDir;
  }

  private async preparePublication(project: ProjectRow, node: WorkflowNode, writeDirs: string[], workspace: RoleWorkspace,
    stageDir: string): Promise<Publication> {
    const files = [];
    for (const id of node.outputs ?? []) {
      const declaration = this.pack.manifest.artifacts.find((item) => item.id === id)!;
      const rel = declaration.path.replaceAll('\\', '/');
      if (!roleAllowsArtifact(writeDirs, rel)) throw new Error(`ROLE_WRITE_DENIED: ${node.role}:${rel}`);
      const source = await assertSafePath(stageDir, rel);
      const target = await assertSafePath(workspace.artifactsDir, rel);
      files.push({ relativePath: rel, source, target });
    }
    return Publication.prepare(workspace.artifactsDir, project.id, node.id, files);
  }

  private markPublicationCommitted(project: ProjectRow, node: WorkflowNode, publication: Publication,
    artifacts: Record<string, string>, revisions: PreparedArtifactRevision[]): void {
    commitArtifactRevisions(this.db, project.id, revisions);
    enqueueDocDeliveries(this.db, project, node, this.pack, artifacts, publication.id);
    const key = publicationCommitKey(project.id, publication.id);
    this.db.raw.prepare(`INSERT INTO idempotent_hooks(idempotency_key,project_id,hook_name,result_json,executed_at)
      VALUES (?,?,?,?,?)`).run(key, project.id, 'artifact_publish_committed', JSON.stringify({ nodeId: node.id }), new Date().toISOString());
    this.db.emitEvent(project.id, 'artifact_publish_committed', { nodeId: node.id, publicationId: publication.id }, key);
  }

  private async validate(project: ProjectRow, node: WorkflowNode, stageDir: string, signal: AbortSignal): Promise<void> {
    // The document sink runs only after publication. Refuse model-authored
    // delivery status claims before writing a checkpoint or an outbox intent.
    for (const id of node.outputs ?? []) {
      const artifact = this.artifact(id);
      if (!artifact.syncFeishuDoc || !artifact.path.endsWith('.md')) continue;
      signal.throwIfAborted();
      const content = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
      const failure = docDeliveryClaimFailure(id, content);
      if (failure) throw new Error(failure);
    }
    for (const name of node.validators ?? []) {
      signal.throwIfAborted();
      if (name === 'non_empty_outputs') {
        for (const id of node.outputs ?? []) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          const file = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
          if (!file.trim()) throw new Error(`EMPTY_OUTPUT: ${id}`);
        }
      } else if (name === 'max_three_clarify_questions') {
        const questionId = node.validatorConfig?.[name]?.artifactId;
        if (!questionId) throw new Error(`VALIDATOR_ARTIFACT_UNDECLARED: ${node.id}:${name}`);
        const file = await assertSafePath(stageDir, this.artifact(questionId).path);
        let contents: string;
        try { contents = await readFile(file, 'utf8'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('CLARIFY_QUESTIONS_MISSING');
          throw error;
        }
        validateClarifyQuestions(JSON.parse(contents) as unknown);
      } else if (name === 'contains_zod_or_json_schema') {
        const targetId = node.validatorConfig?.[name]?.artifactId;
        const targetIds = targetId ? [targetId] : (node.outputs ?? []);
        for (const id of targetIds) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          const file = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
          const failure = contentValidationFailure(name, id, file);
          if (failure) throw new Error(failure);
        }
      } else if (name === 'contains_mermaid_block') {
        const targetId = node.validatorConfig?.[name]?.artifactId;
        const targetIds = targetId ? [targetId] : (node.outputs ?? []);
        for (const id of targetIds) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          const file = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
          const failure = contentValidationFailure(name, id, file);
          if (failure) throw new Error(failure);
        }
      } else if (name === 'no_todo_or_mock_hardcode') {
        for (const id of node.outputs ?? []) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          const file = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
          if (/\b(?:TODO|FIXME)\b|expect\(true\)\.toBe\(true\)|assert\.ok\(true\)/i.test(file)) throw new Error(`PLACEHOLDER_CODE: ${id}`);
        }
      } else if (name === 'sandbox_unit_tests_exit_zero') {
        if (!this.sandbox) throw new Error('SANDBOX_NOT_CONFIGURED');
        const sourceHash = await this.codeSourceHash(stageDir, this.sourceArtifacts(node, name));
        const tested = await this.sandbox.runTests(stageDir, node.validatorConfig?.[name]?.testCommand, signal);
        signal.throwIfAborted();
        this.db.emitEvent(project.id, 'sandbox_test', {
          nodeId: node.id, sourceHash, ...tested,
          ...(tested.exitCode !== 0 || tested.timedOut
            ? { failureExcerpt: redactSandboxFailureExcerpt(tested.output) } : {}),
        });
        if (tested.exitCode !== 0 || tested.timedOut) throw new Error(`SANDBOX_TEST_FAILED: ${sandboxFailureSummary(tested.output, tested.timedOut)}`);
        const minTests = node.validatorConfig?.[name]?.minTests;
        if (minTests !== undefined) {
          const tests = Number(tested.output.match(/(?:^|\n)ℹ tests (\d+)/)?.[1]);
          const passed = Number(tested.output.match(/(?:^|\n)ℹ pass (\d+)/)?.[1]);
          const failed = Number(tested.output.match(/(?:^|\n)ℹ fail (\d+)/)?.[1]);
          if (!Number.isFinite(tests) || tests < minTests || passed !== tests || failed !== 0) throw new Error(`SANDBOX_COVERAGE_INSUFFICIENT: ${tests}/${passed}/${failed}`);
        }
      } else if (name === 'auditor_verified_real_files') {
        const latest = this.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='audit_sandbox_test' ORDER BY seq DESC LIMIT 1")
          .get(project.id) as { payload_json: string } | undefined;
        const evidence = latest ? JSON.parse(latest.payload_json) as { exitCode: number; sourceHash: string } : undefined;
        const published = path.join(this.repoRoot, 'workspace', project.id, 'artifacts');
        if (!evidence || evidence.exitCode !== 0 || evidence.sourceHash !== await this.codeSourceHash(published, this.sourceArtifacts(node, name))) throw new Error('AUDIT_SANDBOX_EVIDENCE_MISSING');
        const reportId = node.validatorConfig?.[name]?.artifactId;
        if (!reportId) throw new Error(`VALIDATOR_ARTIFACT_UNDECLARED: ${node.id}:${name}`);
        const audit = await readFile(await assertSafePath(stageDir, this.artifact(reportId).path), 'utf8');
        for (const id of this.sourceArtifacts(node, name)) {
          if (!audit.includes(this.artifact(id).path)) throw new Error(`AUDIT_FILE_EVIDENCE_MISSING: ${id}`);
        }
      } else if (name === 'audit_verdict_pass') {
        const reportId = node.validatorConfig?.[name]?.artifactId;
        if (!reportId) throw new Error(`VALIDATOR_ARTIFACT_UNDECLARED: ${node.id}:${name}`);
        const audit = await readFile(await assertSafePath(stageDir, this.artifact(reportId).path), 'utf8');
        if (!/^VERDICT: (?:PASS|BLOCK)\b/.test(audit)) throw new Error('AUDIT_VERDICT_INVALID');
      } else if (name === 'valid_edit_plan') {
        const planId = node.validatorConfig?.[name]?.artifactId;
        if (!planId) throw new Error(`VALIDATOR_ARTIFACT_UNDECLARED: ${node.id}:${name}`);
        const raw = await readFile(await assertSafePath(stageDir, this.artifact(planId).path), 'utf8');
        let plan: unknown;
        try { plan = JSON.parse(raw) as unknown; }
        catch { throw new Error('EDL_INVALID_PLAN_JSON'); }
        validateEditPlan(plan);
      } else if (name === 'valid_self_media_package') {
        const ids = node.validatorConfig?.[name]?.sourceArtifacts ?? [];
        const find = (relativePath: string): string => {
          const id = ids.find((item) => this.artifact(item).path === relativePath);
          if (!id) throw new Error(`VALIDATOR_ARTIFACT_UNDECLARED: ${node.id}:${name}`);
          return id;
        };
        const planId = find('video/edit-plan.json');
        const draftId = find('article/wechat-draft.md');
        const specId = find('article/publish-spec.json');
        const published = path.join(this.repoRoot, 'workspace', project.id, 'artifacts');
        const [planRaw, markdown, specRaw] = await Promise.all([
          readFile(await assertSafePath(published, this.artifact(planId).path), 'utf8'),
          readFile(await assertSafePath(stageDir, this.artifact(draftId).path), 'utf8'),
          readFile(await assertSafePath(stageDir, this.artifact(specId).path), 'utf8'),
        ]);
        let plan: unknown; let spec: unknown;
        try { plan = JSON.parse(planRaw) as unknown; spec = JSON.parse(specRaw) as unknown; }
        catch { throw new Error('MEDIA_PACKAGE_INVALID_JSON'); }
        validateSelfMediaArtifacts({ editPlan: plan, wechatMarkdown: markdown, publishSpec: spec });
      } else if (name === 'valid_source_ledger_refs') {
        const docId = node.validatorConfig?.[name]?.artifactId;
        if (!docId) throw new Error(`VALIDATOR_ARTIFACT_UNDECLARED: ${node.id}:${name}`);
        const doc = await readFile(await assertSafePath(stageDir, this.artifact(docId).path), 'utf8');
        for (const match of doc.matchAll(/\[ref:(src_[A-Za-z0-9_-]+)(?:#[^\]]+)?\]/g)) {
          const exists = this.db.raw.prepare(`SELECT 1 FROM source_ledger l
            JOIN media_parse_cache c ON c.cache_key=l.cache_key
            WHERE l.project_id=? AND l.source_id=? AND l.status='ready'`)
            .get(project.id, match[1]!);
          if (!exists) throw new Error(`SOURCE_REF_MISSING: ${match[1]}`);
        }
      } else {
        throw new Error(`VALIDATOR_NOT_IMPLEMENTED: ${name}`);
      }
    }
    for (const id of node.outputs ?? []) {
      const artifact = this.artifact(id);
      if (artifact.path !== 'specs/acceptance.json') continue;
      signal.throwIfAborted();
      const raw = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
      let parsed: AcceptanceSpec;
      try { parsed = JSON.parse(raw) as AcceptanceSpec; }
      catch { throw new Error(`ACCEPTANCE_SPEC_INVALID: ${id}`); }
      validateAcceptancePlan(parsed, this.acceptancePolicy);
    }
  }

  private async codeSourceHash(root: string, ids: string[]): Promise<string> {
    const artifacts = await Promise.all(ids.map(async (id) => ({ id,
      bytes: await readFile(await assertSafePath(root, this.artifact(id).path)),
    })));
    return hashSourceArtifacts(artifacts);
  }

  submitGate(projectId: string, actorId: string, decision: 'approve' | 'reject', answers: Record<string, string> = {}): ProjectRow {
    return this.db.transaction(() => {
      const project = this.db.getProject(projectId);
      if (!project) throw new Error('PROJECT_NOT_FOUND');
      if (project.owner_union_id !== actorId) throw new Error('GATE_FORBIDDEN');
      if (project.status !== 'waiting_gate') throw new Error('GATE_NOT_WAITING');
      const node = nodeById(this.pack, project.current_node_id);
      if (node.type !== 'human_gate') throw new Error('NODE_NOT_GATE');
      const predecessor = this.pack.workflow.nodes.find((item) => item.next === node.id && item.type === 'task');
      const reviewPredecessor = this.pack.workflow.nodes.find((item) => item.onPass === node.id && item.type === 'review');
      const reviewedGate = isReviewedGate(this.pack, node);
      const feedback = decision === 'reject' && typeof answers.feedback === 'string'
        ? answers.feedback.trim() : undefined;
      if (decision === 'reject' && ((reviewedGate && !feedback)
        || ('feedback' in answers && (!feedback || feedback.length > 500))
        || Object.keys(answers).some((key) => key !== 'feedback'))) {
        throw new Error('GATE_FEEDBACK_REQUIRED');
      }
      const artifactRoot = path.join(this.repoRoot, 'workspace', projectId, 'artifacts');
      const safePublished = (relative: string): string => {
        const realRoot = realpathSync(artifactRoot);
        const realFile = realpathSync(path.join(artifactRoot, relative));
        if (!realFile.startsWith(realRoot + path.sep)) throw new Error('GATE_ARTIFACT_PATH_INVALID');
        return realFile;
      };
      const verifyCommittedArtifact = (producer: WorkflowNode, artifactId: string,
        bytes: Buffer, failure: string): void => {
        const runtime = this.pack.manifest.roles.find((role) => role.id === producer.role)?.runtime;
        const actual = createHash('sha256').update(bytes).digest('hex');
        const checkpoint = this.db.raw.prepare("SELECT runtime_kind FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'")
          .get(projectId, producer.id) as { runtime_kind: string } | undefined;
        const declaration = this.artifact(artifactId);
        const revision = this.db.raw.prepare(`SELECT content_sha256,rel_path,created_by_agent,trigger_reason FROM artifact_revisions
          WHERE project_id=? AND artifact_id=? ORDER BY version DESC LIMIT 1`)
          .get(projectId, artifactId) as { content_sha256: string; rel_path: string; created_by_agent: string;
            trigger_reason: string } | undefined;
        if (!checkpoint || checkpoint.runtime_kind !== runtime || !revision || revision.rel_path !== declaration.path
          || revision.created_by_agent !== producer.role || revision.trigger_reason !== `workflow:${producer.id}`
          || revision.content_sha256 !== actual) throw new Error(failure);
      };
      const verifyAuditArtifact = (review: WorkflowNode, artifactId: string, bytes: Buffer, failure: string): void => {
        const runtime = this.pack.manifest.roles.find((role) => role.id === review.role)?.runtime;
        if (runtime && runtime !== 'harness') {
          // Persisted runtimes publish revisions with the checkpoint. Progress
          // events are not proof of the bytes currently awaiting approval.
          verifyCommittedArtifact(review, artifactId, bytes, failure);
          return;
        }
        const actual = createHash('sha256').update(bytes).digest('hex');
        const event = this.db.raw.prepare("SELECT json_extract(payload_json,'$.sha256') AS sha FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=? AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
          .get(projectId, review.id, artifactId) as { sha: string } | undefined;
        if (!event?.sha || event.sha !== actual) throw new Error(failure);
      };
      if (decision === 'approve' && predecessor) {
        const checkpoint = this.db.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'").get(projectId, predecessor.id);
        if (!checkpoint) throw new Error('GATE_UPSTREAM_NOT_COMPLETE');
        const predecessorRuntime = this.pack.manifest.roles.find((role) => role.id === predecessor.role)?.runtime;
        if (predecessorRuntime && predecessorRuntime !== 'harness') {
          // Any persisted runtime uses the same publication proof as reviews.
          for (const id of predecessor.outputs ?? []) {
            const declaration = this.artifact(id);
            verifyCommittedArtifact(predecessor, id, readFileSync(safePublished(declaration.path)),
              `GATE_ARTIFACT_TAMPERED: ${id}`);
          }
        }
        const questionId = predecessor.validatorConfig?.max_three_clarify_questions?.artifactId;
        if (questionId) {
          const rows = validateClarifyQuestions(JSON.parse(readFileSync(safePublished(this.artifact(questionId).path), 'utf8')) as unknown);
          if (rows.some((row) => !row.options.some((option) => option.key === answers[row.id]))) {
            throw new Error(`GATE_ANSWERS_REQUIRED:${rows.map((row) => `${row.id}=${row.default_option}`).join(',')}`);
          }
          if (Object.keys(answers).length !== rows.length) throw new Error('GATE_ANSWERS_INVALID');
        }
        const release = node.releaseEvidence;
        if (release) {
          const auditTest = this.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code, json_extract(payload_json,'$.sourceHash') AS hash FROM project_events WHERE project_id=? AND kind='audit_sandbox_test' AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1")
            .get(projectId, release.auditNodeId) as { code: number; hash: string } | undefined;
          const sourceHash = hashSourceArtifacts(release.sourceArtifacts.map((id) => ({ id,
            bytes: readFileSync(safePublished(this.artifact(id).path)),
          })));
          if (auditTest?.code !== 0 || auditTest.hash !== sourceHash) throw new Error('RELEASE_AUDIT_SANDBOX_MISSING');
          const spec = this.pack.manifest.artifacts.find(a => a.path === 'specs/acceptance.json');
          if (this.blackBoxProbe && spec) {
            const bytes = readFileSync(safePublished(spec.path));
            const producer = this.pack.workflow.nodes.find(n => n.outputs?.includes(spec.id));
            if (producer) verifyCommittedArtifact(producer, spec.id, bytes, 'RELEASE_ACCEPTANCE_SPEC_CHANGED');
            const digest = createHash('sha256').update(bytes).digest('hex');
            if (!this.hasAcceptanceReceipt(projectId, release.auditNodeId, sourceHash, digest)) {
              throw new Error('RELEASE_ACCEPTANCE_MISSING');
            }
          }
          const binding = this.db.raw.prepare('SELECT feishu_doc_id,last_synced_ver FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
            .get(projectId, release.documentArtifactId) as { feishu_doc_id: string; last_synced_ver: number } | undefined;
          if (!binding?.feishu_doc_id || binding.last_synced_ver < 1) throw new Error('RELEASE_DOC_NOT_SYNCED');
          const audit = readFileSync(safePublished(this.artifact(release.auditArtifactId).path), 'utf8');
          if (!isAuditVerdictPassed(audit)) throw new Error('RELEASE_AUDIT_NOT_PASSED');
          verifyAuditArtifact(nodeById(this.pack, release.auditNodeId), release.auditArtifactId,
            Buffer.from(audit), 'RELEASE_AUDIT_TAMPERED');
          const doc = readFileSync(safePublished(this.artifact(release.documentArtifactId).path), 'utf8');
          const synced = this.db.raw.prepare("SELECT json_extract(payload_json,'$.contentHash') AS sha FROM project_events WHERE project_id=? AND kind='feishu_doc_synced' AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
            .get(projectId, release.documentArtifactId) as { sha: string } | undefined;
          if (!synced?.sha || synced.sha !== createHash('sha256').update(doc).digest('hex')) throw new Error('RELEASE_DOC_TAMPERED');
        }
      }
      if (decision === 'approve' && reviewPredecessor) {
        const checkpoint = this.db.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'")
          .get(projectId, reviewPredecessor.id);
        if (!checkpoint) throw new Error('GATE_REVIEW_NOT_COMPLETE');
        const verdictId = reviewPredecessor.validatorConfig?.audit_verdict_pass?.artifactId;
        if (!verdictId) throw new Error('GATE_REVIEW_VERDICT_UNDECLARED');
        const verdict = readFileSync(safePublished(this.artifact(verdictId).path), 'utf8');
        if (!isAuditVerdictPassed(verdict)) throw new Error('GATE_REVIEW_NOT_PASSED');
        verifyAuditArtifact(reviewPredecessor, verdictId, Buffer.from(verdict), 'GATE_REVIEW_ARTIFACT_TAMPERED');
        for (const artifact of this.pack.manifest.artifacts.filter((item) => item.syncFeishuDoc)) {
          const currentHash = createHash('sha256').update(readFileSync(safePublished(artifact.path))).digest('hex');
          const binding = this.db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
            .get(projectId, artifact.id) as { feishu_doc_id: string } | undefined;
          const delivery = this.db.raw.prepare('SELECT publication_id,status,content_sha256 FROM doc_delivery_outbox WHERE project_id=? AND artifact_id=? ORDER BY rowid DESC LIMIT 1')
            .get(projectId, artifact.id) as { publication_id: string; status: string; content_sha256: string } | undefined;
          const synced = this.db.raw.prepare("SELECT json_extract(payload_json,'$.contentHash') AS sha,json_extract(payload_json,'$.publicationId') AS publication_id,json_extract(payload_json,'$.docId') AS doc_id FROM project_events WHERE project_id=? AND kind='feishu_doc_synced' AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
            .get(projectId, artifact.id) as { sha: string; publication_id: string; doc_id: string } | undefined;
          if (!binding?.feishu_doc_id || delivery?.status !== 'delivered' ||
            delivery.content_sha256 !== currentHash || synced?.sha !== currentHash ||
            synced.publication_id !== delivery.publication_id || synced.doc_id !== binding.feishu_doc_id) {
            throw new Error(`GATE_DOCUMENT_NOT_SYNCED: ${artifact.id}`);
          }
        }
      }
      const next = decision === 'approve' ? node.next : node.rejectTarget;
      if (!next) throw new Error(`NO_GATE_TARGET: ${node.id}`);
      if (decision === 'reject') {
        const targetNode = nodeById(this.pack, next);
        let rejectedExcerpt = `gate:${node.id}`;
        const candidateOutputId = (predecessor?.outputs ?? targetNode.outputs ?? [])[0];
        if (candidateOutputId) {
          try {
            rejectedExcerpt = readFileSync(safePublished(this.artifact(candidateOutputId).path), 'utf8');
          } catch { /* fallback excerpt */ }
        }
        this.db.recordEvalCandidate({
          projectId: project.id,
          nodeId: targetNode.id,
          roleId: targetNode.role ?? node.role ?? 'coordinator',
          packId: project.pack_id,
          packVersion: project.pack_version,
          triggerKind: 'human_reject',
          demandSnapshot: project.demand_raw,
          failureExcerpt: rejectedExcerpt,
          reason: feedback || `human_rejected_at:${node.id}`,
        });
        if (reviewPredecessor) {
          let cursor: string | undefined = next;
          const visited = new Set<string>();
          while (cursor !== node.id) {
            if (!cursor || visited.has(cursor)) throw new Error('GATE_REPAIR_PATH_INVALID');
            visited.add(cursor);
            const repairNode = nodeById(this.pack, cursor);
            if (repairNode.type === 'done') throw new Error('GATE_REPAIR_PATH_INVALID');
            this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id=?').run(projectId, cursor);
            cursor = repairNode.next ?? repairNode.onPass;
          }
          if (!visited.has(reviewPredecessor.id)) throw new Error('GATE_REPAIR_PATH_INVALID');
          this.db.emitEvent(projectId, 'audit_manual_repair',
            { nodeId: reviewPredecessor.id, sourceGateId: node.id, reason: 'owner_final_review_rejected' });
        } else {
          this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id=?').run(projectId, next);
        }
      }
      this.db.setProjectState(projectId, next, 'queued');
      this.db.emitEvent(projectId, 'gate_decision', { nodeId: node.id, decision, actorId, answers });
      const updated = this.db.getProject(projectId)!;
      try { syncSharedFactBoardSync(this.db, this.repoRoot, projectId, this.pack); } catch { /* best-effort inside tx */ }
      return updated;
    });
  }

  retryFailed(projectId: string, actorId: string): ProjectRow {
    return this.db.transaction(() => {
      const project = this.db.getProject(projectId);
      if (!project) throw new Error('PROJECT_NOT_FOUND');
      if (project.owner_union_id !== actorId) throw new Error('RETRY_FORBIDDEN');
      if (project.status !== 'failed') throw new Error('RETRY_NOT_FAILED');
      // Cost top-up reconciliation for the retired runtime was removed with it; any attempt
      // whose outcome is not settled keeps blocking a manual retry.
      const openAttempts = this.db.raw.prepare("SELECT 1 FROM runtime_attempts WHERE project_id=? AND state IN ('running','unknown')")
        .all(projectId);
      if (openAttempts.length) {
        throw new Error('RETRY_RUNTIME_UNSETTLED');
      }
      if (project.spent_usd >= project.budget_limit_usd) throw new Error('RETRY_BUDGET_EXHAUSTED');
      const failedNode = nodeById(this.pack, project.current_node_id);
      const auditRepair = failedNode.type === 'review' && Boolean(failedNode.onFailRetry) && project.error_message === 'AUDIT_RETRY_EXHAUSTED';
      const next = auditRepair ? failedNode.onFailRetry! : project.current_node_id;
      if (auditRepair) {
        this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id IN (?,?)').run(projectId, next, failedNode.id);
        this.db.emitEvent(projectId, 'audit_manual_repair', { actorId, fromNode: project.current_node_id, retryNode: next });
      }
      this.db.setProjectState(projectId, next, 'queued');
      this.db.emitEvent(projectId, 'project_retry_requested', { nodeId: next, actorId });
      return this.db.getProject(projectId)!;
    });
  }

  restartBudgetPaused(projectId: string, actorId: string, stepCents: number, totalCents: number,
    messageId: string): { project: ProjectRow; priorAttemptCostUsd: number; duplicate: boolean } {
    const project = this.db.getProject(projectId);
    if (!project) throw new Error('PROJECT_NOT_FOUND');
    if (project.owner_union_id !== actorId) throw new Error('BUDGET_RESTART_FORBIDDEN');
    if (project.pack_id !== this.pack.manifest.id || project.pack_version !== this.pack.manifest.version) {
      throw new Error('BUDGET_RESTART_PACK_MISMATCH');
    }
    if (!messageId || messageId.length > 200 || /[\r\n\0]/.test(messageId)) throw new Error('BUDGET_RESTART_MESSAGE_ID_REQUIRED');
    const dedupKey = `budget-restart:${messageId}`;
    const priorCommand = this.db.raw.prepare('SELECT project_id,payload_json FROM project_events WHERE dedup_key=?')
      .get(dedupKey) as { project_id: string; payload_json: string } | undefined;
    if (priorCommand) {
      if (priorCommand.project_id !== projectId) throw new Error('BUDGET_RESTART_MESSAGE_CONFLICT');
      const payload = JSON.parse(priorCommand.payload_json) as { priorAttemptCostUsd: number };
      return { project, priorAttemptCostUsd: payload.priorAttemptCostUsd, duplicate: true };
    }
    const pinnedPackMatches = (row: ProjectRow): boolean => {
      if (row.pack_id !== this.pack.manifest.id || row.pack_version !== this.pack.manifest.version) return false;
      try { return row.pack_hash === hashPackSync(this.pack.dir); }
      catch { return false; }
    };
    if (!pinnedPackMatches(project)) throw new Error('BUDGET_RESTART_PACK_MISMATCH');
    if (project.status !== 'budget_paused') throw new Error('BUDGET_RESTART_NOT_PAUSED');
    const activeLease = () => Boolean(this.db.raw.prepare(`SELECT 1 FROM project_execution_leases
      WHERE project_id=? AND expires_at_ms>?`).get(projectId, Date.now()));
    if (this.inFlight.has(projectId) || activeLease()) throw new Error('BUDGET_RESTART_IN_FLIGHT');
    if (this.pack.manifest.executionMode === 'reference-only' || this.executor.budgetRestartMode !== 'new-attempt-with-draft') {
      throw new Error('BUDGET_RESTART_RUNTIME_UNSUPPORTED');
    }
    if (!Number.isSafeInteger(stepCents) || !Number.isSafeInteger(totalCents) || stepCents < 1 || totalCents < 1
      || stepCents > 200 || totalCents > 1000 || stepCents <= Math.round(project.step_limit_usd * 100)
      || totalCents < Math.round(project.budget_limit_usd * 100)
      || project.spent_usd + stepCents / 100 >= totalCents / 100) throw new Error('BUDGET_RESTART_LIMIT_INVALID');
    const node = nodeById(this.pack, project.current_node_id);
    const role = this.pack.manifest.roles.find((item) => item.id === node.role);
    if ((node.type !== 'task' && node.type !== 'review') || (role?.runtime !== 'pi' && role?.runtime !== 'codex')) {
      throw new Error('BUDGET_RESTART_RUNTIME_UNSUPPORTED');
    }
    const paused = this.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
      AND kind='agent_execution_budget_paused' AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1`)
      .get(projectId, node.id) as { payload_json: string } | undefined;
    const priorAttemptCostUsd = paused ? Number((JSON.parse(paused.payload_json) as { costUsd?: number }).costUsd) : NaN;
    if (!Number.isFinite(priorAttemptCostUsd) || priorAttemptCostUsd < 0) throw new Error('BUDGET_RESTART_COST_UNKNOWN');
    const draft = inspectBudgetRestartDraft(this.repoRoot, project.id, node, this.pack);
    return this.db.transaction(() => {
      const already = this.db.raw.prepare('SELECT project_id,payload_json FROM project_events WHERE dedup_key=?')
        .get(dedupKey) as { project_id: string; payload_json: string } | undefined;
      if (already) {
        if (already.project_id !== projectId) throw new Error('BUDGET_RESTART_MESSAGE_CONFLICT');
        const payload = JSON.parse(already.payload_json) as { priorAttemptCostUsd: number };
        return { project: this.db.getProject(projectId)!, priorAttemptCostUsd: payload.priorAttemptCostUsd, duplicate: true };
      }
      const fresh = this.db.getProject(projectId);
      if (!fresh || fresh.status !== 'budget_paused' || fresh.owner_union_id !== actorId
        || this.inFlight.has(projectId) || activeLease()) {
        throw new Error('BUDGET_RESTART_STATE_CHANGED');
      }
      if (!pinnedPackMatches(fresh)) throw new Error('BUDGET_RESTART_PACK_MISMATCH');
      this.db.raw.prepare('UPDATE projects SET budget_limit_usd=?,step_limit_usd=? WHERE id=?')
        .run(totalCents / 100, stepCents / 100, projectId);
      this.db.setProjectState(projectId, node.id, 'queued');
      const audited = this.db.emitEvent(projectId, 'budget_attempt_restarted', {
        nodeId: node.id, actorId, messageId, oldStepUsd: fresh.step_limit_usd,
        newStepUsd: stepCents / 100, oldTotalUsd: fresh.budget_limit_usd, newTotalUsd: totalCents / 100,
        spentUsd: fresh.spent_usd, priorAttemptCostUsd, draftBytes: draft.bytes, draftSha256: draft.sha256,
      }, dedupKey);
      if (!audited) throw new Error('BUDGET_RESTART_MESSAGE_CONFLICT');
      const updated = this.db.getProject(projectId)!;
      try { syncSharedFactBoardSync(this.db, this.repoRoot, projectId, this.pack); } catch { /* best-effort inside tx */ }
      return { project: updated, priorAttemptCostUsd, duplicate: false };
    });
  }
}
