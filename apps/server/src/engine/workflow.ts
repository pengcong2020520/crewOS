import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rm, rename, access } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { CrewDb, type ProjectRow } from '../store/db.js';
import { assertSafePath, prepareRoleWorkspace, roleAllowsArtifact, type RoleWorkspace } from '../../../../packages/core-guard/src/access.js';
import { nodeById, type CrewPack, type WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import { validateClarifyQuestions } from '../../../../packages/protocol/src/questions.js';
import { contentValidationFailure, declaredClientAssetFailure, docDeliveryClaimFailure,
  placeholderCodeFailure } from '../../../../packages/protocol/src/content-validator.js';
import { hashPack, hashPackSync } from '../../../../packages/protocol/src/hash.js';
import { hashSourceArtifacts } from '../../../../packages/protocol/src/source-hash.js';
import { Lanes } from './lanes.js';
import { Publication, publicationCommitKey, recoverProjectPublications } from './artifact-publication.js';
import { deliverPendingDocs, enqueueDocDeliveries } from './doc-delivery-outbox.js';
import { ProjectExecutionLease } from './project-execution-lease.js';
import { inspectBudgetRestartDraft } from '../agents/budget-restart-draft.js';
import { commitArtifactRevisions, discardOrphanRevisionSnapshots, discardUncommittedSnapshots, prepareArtifactRevisions,
  type PreparedArtifactRevision } from './artifact-revisions.js';
import type { NodeSandbox } from '../sandbox/docker-node.js';
import { RuntimeExecutionError } from '../agents/runtime-error.js';

interface AttemptMarker { attemptId: string; runtime?: string; roleId?: string;
  idempotencyKey?: string; packId?: string; packVersion?: string; packHash?: string }

export interface ExecutionResult { costUsd: number; artifacts: Record<string, string>; modelUsed?: string;
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number }
export interface RoleExecutor {
  execute(input: { project: ProjectRow; node: WorkflowNode; workspace: RoleWorkspace; pack: CrewPack; idempotencyKey: string; signal: AbortSignal }): Promise<ExecutionResult>;
  readonly budgetRestartMode?: 'new-attempt-with-draft';
  supportsBudgetRestart?(runtime: string): boolean;
}
export interface DeliveryDocSink {
  sync(project: ProjectRow, artifactId: string, markdown: string, contentHash: string, signal?: AbortSignal): Promise<{ docId: string; url: string; revision: number }>;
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
    readonly lanes = new Lanes(), readonly sandbox?: NodeSandbox, readonly docSink?: DeliveryDocSink) {}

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

  private unclosedAttempt(projectId: string, nodeId: string): AttemptMarker | undefined {
    const started = this.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
      AND kind='agent_attempt_started' AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1`)
      .get(projectId, nodeId) as { payload_json: string } | undefined;
    if (!started) return undefined;
    const marker = JSON.parse(started.payload_json) as AttemptMarker;
    const attemptId = marker.attemptId;
    if (!attemptId) throw new Error('AGENT_ATTEMPT_MARKER_INVALID');
    const closed = this.db.raw.prepare(`SELECT 1 FROM project_events WHERE project_id=?
      AND kind='agent_attempt_closed' AND json_extract(payload_json,'$.attemptId')=? LIMIT 1`)
      .get(projectId, attemptId);
    return closed ? undefined : marker;
  }

  private boundAttempt(marker: AttemptMarker, project: ProjectRow, node: WorkflowNode,
    runtime: string, idempotencyKey?: string): boolean {
    return marker.runtime === runtime && marker.roleId === node.role
      && marker.packId === project.pack_id && marker.packVersion === project.pack_version
      && marker.packHash === project.pack_hash && typeof marker.idempotencyKey === 'string'
      && marker.idempotencyKey.length > 0 && (!idempotencyKey || marker.idempotencyKey === idempotencyKey);
  }

  private hasMessagesRequest(marker: AttemptMarker, project: ProjectRow, node: WorkflowNode): boolean {
    const row = this.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
      AND kind='agent_model_request_started' AND json_extract(payload_json,'$.attemptId')=? ORDER BY seq DESC LIMIT 1`)
      .get(project.id, marker.attemptId) as { payload_json: string } | undefined;
    if (!row) return false;
    const request = JSON.parse(row.payload_json) as Record<string, unknown>;
    return request.nodeId === node.id && request.roleId === node.role && request.runtime === 'messages-tool-use'
      && request.packHash === project.pack_hash && request.idempotencyKey === marker.idempotencyKey
      && typeof request.requestId === 'string' && request.requestId.length > 0;
  }

  private completeMessagesReceipts(marker: AttemptMarker, project: ProjectRow, node: WorkflowNode,
    expectedCostUsd: number): boolean {
    try {
      const records = (kind: string): Array<Record<string, unknown>> => {
        const rows = this.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=? AND kind=?
          AND json_extract(payload_json,'$.attemptId')=? ORDER BY seq`).all(project.id, kind, marker.attemptId) as Array<{ payload_json: string }>;
        return rows.map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);
      };
      const requests = records('agent_model_request_started');
      const receipts = records('agent_model_usage_receipt');
      if (!requests.length || requests.length !== receipts.length || !Number.isFinite(expectedCostUsd)
        || expectedCostUsd < 0) return false;
      const seen = new Set<string>();
      let total = 0;
      for (const [index, request] of requests.entries()) {
        const id = request.requestId;
        if (typeof id !== 'string' || !id || seen.has(id) || request.ordinal !== index + 1
          || request.attemptId !== marker.attemptId || request.nodeId !== node.id || request.roleId !== node.role
          || request.runtime !== 'messages-tool-use' || request.packHash !== project.pack_hash
          || request.idempotencyKey !== marker.idempotencyKey) return false;
        seen.add(id);
        const matching = receipts.filter((receipt) => receipt.requestId === id);
        if (matching.length !== 1) return false;
        const receipt = matching[0]!;
        if (receipt.attemptId !== marker.attemptId || receipt.nodeId !== node.id || receipt.roleId !== node.role
          || receipt.runtime !== 'messages-tool-use' || receipt.ordinal !== request.ordinal
          || typeof receipt.costUsd !== 'number' || !Number.isFinite(receipt.costUsd) || receipt.costUsd < 0) return false;
        total += receipt.costUsd;
      }
      return Number.isFinite(total) && Math.abs(total - expectedCostUsd) <= 1e-12;
    } catch { return false; }
  }

  private closeAttempt(projectId: string, nodeId: string, outcome: string): void {
    const open = this.unclosedAttempt(projectId, nodeId);
    if (open) this.db.emitEvent(projectId, 'agent_attempt_closed', {
      attemptId: open.attemptId, nodeId, outcome,
    }, `agent-attempt-closed:${open.attemptId}`);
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
        return this.db.getProject(projectId)!;
      }
      if (node.type === 'human_gate') {
        this.db.transaction(() => { this.db.setProjectState(projectId, node.id, 'waiting_gate'); this.db.emitEvent(projectId, 'gate_waiting', { nodeId: node.id }, `gate:${projectId}:${node.id}:waiting`); });
        return this.db.getProject(projectId)!;
      }
      await this.runTask(project, node, signal);
    }
    if (signal.aborted || this.db.getProject(projectId)?.status === 'stopped') return this.db.getProject(projectId)!;
    this.db.setProjectState(projectId, this.db.getProject(projectId)!.current_node_id, 'failed', 'MAX_STEPS_EXCEEDED');
    return this.db.getProject(projectId)!;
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
    const unfinished = this.unclosedAttempt(project.id, node.id);
    if (unfinished) {
      this.db.transaction(() => {
        this.db.setProjectState(project.id, node.id, 'failed', 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
        this.db.emitEvent(project.id, 'agent_attempt_unknown_outcome', {
          nodeId: node.id, attemptId: unfinished.attemptId,
        }, `agent-attempt-unknown:${unfinished.attemptId}`);
      });
      return;
    }
    let reusableCheckpoint = this.db.hasCheckpoint(project.id, node.id, lineage);
    const auditConfig = node.validatorConfig?.auditor_verified_real_files;
    if (reusableCheckpoint && auditConfig) {
      const reportId = auditConfig.artifactId!;
      const prior = await readFile(await assertSafePath(workspace.artifactsDir, this.artifact(reportId).path), 'utf8').catch(() => '');
      const auditTest = this.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code,json_extract(payload_json,'$.sourceHash') AS hash FROM project_events WHERE project_id=? AND kind='audit_sandbox_test' ORDER BY seq DESC LIMIT 1")
        .get(project.id) as { code: number; hash: string } | undefined;
      reusableCheckpoint = prior.startsWith('VERDICT: PASS') && auditTest?.code === 0
        && auditTest.hash === await this.codeSourceHash(workspace.artifactsDir, this.sourceArtifacts(node, 'auditor_verified_real_files'));
      if (!reusableCheckpoint) this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id=?').run(project.id, node.id);
    }
    if (reusableCheckpoint) {
      const next = node.next ?? node.onPass;
      if (!next) throw new Error(`NO_NEXT_NODE: ${node.id}`);
      signal.throwIfAborted();
      this.db.setProjectState(project.id, next, 'queued');
      return;
    }
    const lane = role.runtime.startsWith('acp:') ? 'heavy_acp' : 'standard';
    const idempotencyKey = `${project.id}:${node.id}:${lineage}`;
    const started = performance.now();
    let result: ExecutionResult;
    try {
      if (auditConfig) {
        if (!this.sandbox) throw new Error('AUDIT_SANDBOX_NOT_CONFIGURED');
        const sourceHash = await this.codeSourceHash(workspace.artifactsDir, this.sourceArtifacts(node, 'auditor_verified_real_files'));
        const sourceNode = nodeById(this.pack, auditConfig.sourceNodeId!);
        const command = sourceNode.validatorConfig?.sandbox_unit_tests_exit_zero?.testCommand;
        const tested = await this.sandbox.runTests(workspace.artifactsDir, command, signal);
        signal.throwIfAborted();
        this.db.emitEvent(project.id, 'audit_sandbox_test', { nodeId: node.id, sourceHash, ...tested });
        if (tested.exitCode !== 0 || tested.timedOut) throw new Error(`AUDIT_SANDBOX_TEST_FAILED: ${sandboxFailureSummary(tested.output, tested.timedOut)}`);
      }
      result = await this.lanes.runInLane(lane, () => this.executor.execute({
        project, node, workspace, pack: this.pack, idempotencyKey, signal,
      }), signal);
      if (!Number.isFinite(result.costUsd) || result.costUsd < 0) throw new Error('INVALID_COST');
      const open = role.runtime === 'messages-tool-use' ? this.unclosedAttempt(project.id, node.id) : undefined;
      if (open && (!this.boundAttempt(open, project, node, role.runtime, idempotencyKey)
        || !this.completeMessagesReceipts(open, project, node, result.costUsd))) {
        throw new RuntimeExecutionError('MODEL_RECEIPT_LEDGER_INCOMPLETE', result.costUsd,
          result.modelUsed ?? 'unknown', result.inputTokens, result.outputTokens, result.cacheReadTokens,
          { attemptId: open.attemptId, outcome: 'unknown' });
      }
    } catch (error) {
      const budgetCircuit = String(error).includes('BUDGET_CIRCUIT_OPEN');
      this.db.transaction(() => {
        const billed = error && typeof error === 'object' && 'incurredCostUsd' in error ? Number(error.incurredCostUsd) : 0;
        if (Number.isFinite(billed) && billed > 0) this.db.addCost(project.id, billed);
        const cancelled = signal.aborted || this.db.getProject(project.id)?.status === 'stopped';
        if (error && typeof error === 'object' && 'inputTokens' in error && 'outputTokens' in error) {
          this.db.emitEvent(project.id, cancelled ? 'agent_execution_cancelled'
            : budgetCircuit ? 'agent_execution_budget_paused' : 'agent_execution_failed', { nodeId: node.id, roleId: role.id,
            inputTokens: Number(error.inputTokens) || 0, outputTokens: Number(error.outputTokens) || 0,
            cacheReadTokens: 'cacheReadTokens' in error ? Number(error.cacheReadTokens) || 0 : 0,
            model: 'modelUsed' in error ? error.modelUsed : undefined, costUsd: billed });
        }
        const open = this.unclosedAttempt(project.id, node.id);
        const trusted = error instanceof RuntimeExecutionError && open !== undefined && open.attemptId === error.attemptId
          && this.boundAttempt(open, project, node, role.runtime, idempotencyKey)
          && (role.runtime !== 'messages-tool-use' || this.hasMessagesRequest(open, project, node));
        const declaredUnknown = error instanceof RuntimeExecutionError && error.outcome === 'unknown';
        const settled = trusted && error.outcome === 'settled'
          && (role.runtime !== 'messages-tool-use' || this.completeMessagesReceipts(open, project, node, billed));
        const notStarted = trusted && error.outcome === 'not_started' && billed === 0;
        // Unknown final usage takes precedence over budget or cancellation. A
        // malformed/missing trusted intent is a contract failure, never a replay
        // permission. Pi's older conservative path remains below unchanged.
        const unknown = declaredUnknown || role.runtime === 'messages-tool-use' && open
          && !(settled || notStarted);
        if (unknown) {
          if (!trusted) this.db.emitEvent(project.id, 'agent_attempt_contract_error', { nodeId: node.id,
            roleId: role.id, runtime: role.runtime, reason: 'ATTEMPT_OUTCOME_INTENT_MISMATCH' });
          if (this.db.getProject(project.id)?.status !== 'stopped')
            this.db.setProjectState(project.id, node.id, 'failed', 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
          this.db.emitEvent(project.id, 'agent_attempt_unknown_outcome', { nodeId: node.id,
            attemptId: open?.attemptId, runtime: role.runtime, contractVerified: trusted },
          open ? `agent-attempt-unknown:${open.attemptId}` : undefined);
          this.db.emitEvent(project.id, cancelled ? 'step_cancelled' : 'step_failed', {
            nodeId: node.id, message: String(error), incurredCostUsd: billed });
          return;
        }
        if (cancelled) {
          if (role.runtime !== 'pi') this.closeAttempt(project.id, node.id, 'cancelled');
          this.db.emitEvent(project.id, 'step_cancelled', { nodeId: node.id, incurredCostUsd: billed });
          return;
        }
        if (budgetCircuit) {
          this.closeAttempt(project.id, node.id, 'budget_paused');
          this.db.setProjectState(project.id, node.id, 'budget_paused', 'BUDGET_CIRCUIT_OPEN');
          this.db.emitEvent(project.id, 'budget_paused', { nodeId: node.id, spentUsd: this.db.getProject(project.id)?.spent_usd });
          return;
        }
        if (role.runtime !== 'pi' || String(error).includes('PI_REQUIRED_WORK_MISSING')) {
          this.closeAttempt(project.id, node.id, 'failed');
        }
        const openAttempt = role.runtime === 'pi' ? this.unclosedAttempt(project.id, node.id) : undefined;
        this.db.setProjectState(project.id, node.id, 'failed', openAttempt
          ? 'MODEL_ATTEMPT_UNKNOWN_OUTCOME' : String(error));
        this.db.emitEvent(project.id, 'step_failed', { nodeId: node.id, message: String(error), incurredCostUsd: billed });
        if (openAttempt) this.db.emitEvent(project.id, 'agent_attempt_unknown_outcome', {
          nodeId: node.id, attemptId: openAttempt.attemptId,
        }, `agent-attempt-unknown:${openAttempt.attemptId}`);
      });
      if (budgetCircuit && !signal.aborted && this.db.getProject(project.id)?.status === 'budget_paused') return;
      throw error;
    }
    const paused = this.db.transaction(() => {
      const updated = this.db.addCost(project.id, result.costUsd);
      this.db.emitEvent(project.id, 'telemetry_span', { nodeId: node.id, durationMs: Math.round(performance.now() - started),
        model: result.modelUsed, inputTokens: result.inputTokens ?? 0, outputTokens: result.outputTokens ?? 0,
        cacheReadTokens: result.cacheReadTokens ?? 0, costUsd: result.costUsd, totalUsd: updated.spent_usd });
      if (updated.status === 'stopped') {
        this.closeAttempt(project.id, node.id, 'stopped_after_usage');
        return true;
      }
      if (result.costUsd > updated.step_limit_usd || updated.spent_usd >= updated.budget_limit_usd) {
        this.closeAttempt(project.id, node.id, 'budget_paused');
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
          if (report.startsWith('VERDICT: BLOCK')) {
            auditBlocked = true;
            const prior = this.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_blocked' AND seq>coalesce((SELECT max(seq) FROM project_events WHERE project_id=? AND kind='audit_manual_repair'),0)")
              .get(project.id, project.id) as { n: number };
            if (prior.n >= (node.maxAutoRetries ?? 0)) {
              this.db.setProjectState(project.id, node.id, 'failed', 'AUDIT_RETRY_EXHAUSTED');
              this.db.emitEvent(project.id, 'audit_retry_exhausted', { nodeId: node.id });
              this.closeAttempt(project.id, node.id, 'audit_exhausted');
              this.markPublicationCommitted(project, node, publication!, result.artifacts, revisions);
              return true;
            }
            next = node.onFailRetry;
            if (next) this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id=?').run(project.id, next);
            this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id=?').run(project.id, node.id);
            this.db.emitEvent(project.id, 'audit_blocked', { nodeId: node.id, retryNode: next, attempt: prior.n + 1 });
          }
        }
        if (!next) throw new Error(`NO_NEXT_NODE: ${node.id}`);
        if (!auditBlocked) this.db.saveCheckpoint(project.id, node.id, lineage, role.id, role.runtime,
          result.costUsd, Math.round(performance.now() - started), result);
        this.db.setProjectState(project.id, next, 'queued');
        this.db.emitEvent(project.id, 'step_completed', { nodeId: node.id, next });
        this.closeAttempt(project.id, node.id, auditBlocked ? 'audit_blocked' : 'completed');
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
          this.closeAttempt(project.id, node.id, 'cancelled_after_usage');
          this.db.emitEvent(project.id, 'step_cancelled', { nodeId: node.id, incurredCostUsd: result.costUsd });
          return;
        }
        this.closeAttempt(project.id, node.id, 'failed_after_usage');
        this.db.setProjectState(project.id, node.id, 'failed', String(failure));
        this.db.emitEvent(project.id, 'step_failed', { nodeId: node.id, message: String(failure) });
      });
      throw failure;
    }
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
        for (const id of node.outputs ?? []) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          const file = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
          const failure = contentValidationFailure(name, id, file);
          if (failure) throw new Error(failure);
        }
      } else if (name === 'contains_mermaid_block') {
        for (const id of node.outputs ?? []) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          const file = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
          const failure = contentValidationFailure(name, id, file);
          if (failure) throw new Error(failure);
        }
      } else if (name === 'no_todo_or_mock_hardcode') {
        for (const id of node.outputs ?? []) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          const file = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
          const failure = placeholderCodeFailure(id, file);
          if (failure) throw new Error(failure);
        }
      } else if (name === 'declared_client_assets_only') {
        const id = node.validatorConfig?.[name]?.artifactId;
        if (!id) throw new Error(`VALIDATOR_ARTIFACT_UNDECLARED: ${node.id}:${name}`);
        const artifact = this.artifact(id);
        const html = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
        const available = [...(node.outputs ?? []), ...(node.dependsOnArtifacts ?? [])]
          .map((item) => this.artifact(item).path);
        const failure = declaredClientAssetFailure(id, artifact.path, html, available);
        if (failure) throw new Error(failure);
      } else if (name === 'sandbox_unit_tests_exit_zero') {
        if (!this.sandbox) throw new Error('SANDBOX_NOT_CONFIGURED');
        const sourceHash = await this.codeSourceHash(stageDir, this.sourceArtifacts(node, name));
        const tested = await this.sandbox.runTests(stageDir, node.validatorConfig?.[name]?.testCommand, signal);
        signal.throwIfAborted();
        this.db.emitEvent(project.id, 'sandbox_test', { nodeId: node.id, sourceHash, ...tested });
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
      const feedback = decision === 'reject' && reviewPredecessor && typeof answers.feedback === 'string'
        ? answers.feedback.trim() : undefined;
      if (decision === 'reject' && reviewPredecessor &&
        (!feedback || feedback.length > 500 || Object.keys(answers).some((key) => key !== 'feedback'))) {
        throw new Error('GATE_FEEDBACK_REQUIRED');
      }
      const artifactRoot = path.join(this.repoRoot, 'workspace', projectId, 'artifacts');
      const safePublished = (relative: string): string => {
        const realRoot = realpathSync(artifactRoot);
        const realFile = realpathSync(path.join(artifactRoot, relative));
        if (!realFile.startsWith(realRoot + path.sep)) throw new Error('GATE_ARTIFACT_PATH_INVALID');
        return realFile;
      };
      if (decision === 'approve' && predecessor) {
        const checkpoint = this.db.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'").get(projectId, predecessor.id);
        if (!checkpoint) throw new Error('GATE_UPSTREAM_NOT_COMPLETE');
        if (this.pack.manifest.roles.find((role) => role.id === predecessor.role)?.runtime !== 'harness') {
          for (const id of predecessor.outputs ?? []) {
            const declaration = this.pack.manifest.artifacts.find((item) => item.id === id)!;
            const evidence = this.db.raw.prepare("SELECT json_extract(payload_json,'$.sha256') AS sha FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=? AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
              .get(projectId, predecessor.id, id) as { sha: string } | undefined;
            const actual = createHash('sha256').update(readFileSync(safePublished(declaration.path))).digest('hex');
            if (!evidence?.sha || evidence.sha !== actual) throw new Error(`GATE_ARTIFACT_TAMPERED: ${id}`);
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
          const binding = this.db.raw.prepare('SELECT feishu_doc_id,last_synced_ver FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
            .get(projectId, release.documentArtifactId) as { feishu_doc_id: string; last_synced_ver: number } | undefined;
          if (!binding?.feishu_doc_id || binding.last_synced_ver < 1) throw new Error('RELEASE_DOC_NOT_SYNCED');
          const audit = readFileSync(safePublished(this.artifact(release.auditArtifactId).path), 'utf8');
          if (!audit.startsWith('VERDICT: PASS')) throw new Error('RELEASE_AUDIT_NOT_PASSED');
          const auditSha = this.db.raw.prepare("SELECT json_extract(payload_json,'$.sha256') AS sha FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=? AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
            .get(projectId, release.auditNodeId, release.auditArtifactId) as { sha: string } | undefined;
          if (!auditSha?.sha || auditSha.sha !== createHash('sha256').update(audit).digest('hex')) throw new Error('RELEASE_AUDIT_TAMPERED');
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
        if (!verdict.startsWith('VERDICT: PASS')) throw new Error('GATE_REVIEW_NOT_PASSED');
        const evidence = this.db.raw.prepare("SELECT json_extract(payload_json,'$.sha256') AS sha FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=? AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
          .get(projectId, reviewPredecessor.id, verdictId) as { sha: string } | undefined;
        if (!evidence?.sha || evidence.sha !== createHash('sha256').update(verdict).digest('hex')) {
          throw new Error('GATE_REVIEW_ARTIFACT_TAMPERED');
        }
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
      return this.db.getProject(projectId)!;
    });
  }

  retryFailed(projectId: string, actorId: string): ProjectRow {
    return this.db.transaction(() => {
      const project = this.db.getProject(projectId);
      if (!project) throw new Error('PROJECT_NOT_FOUND');
      if (project.owner_union_id !== actorId) throw new Error('RETRY_FORBIDDEN');
      if (project.status !== 'failed') throw new Error('RETRY_NOT_FAILED');
      if (project.error_message === 'MODEL_ATTEMPT_UNKNOWN_OUTCOME'
        || this.unclosedAttempt(projectId, project.current_node_id)) throw new Error('RETRY_UNKNOWN_OUTCOME_REQUIRES_RECONCILIATION');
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

  reconcileUnknownAttempt(projectId: string, actorId: string, attemptId: string,
    additionalCostUsd: number, reference: string): ProjectRow {
    if (!/^[0-9a-f-]{36}$/.test(attemptId) || !Number.isFinite(additionalCostUsd)
      || additionalCostUsd < 0 || additionalCostUsd > 10
      || !reference.trim() || reference.length > 200 || /[\r\n\0]/.test(reference)) {
      throw new Error('ATTEMPT_RECONCILIATION_INPUT_INVALID');
    }
    return this.db.transaction(() => {
      const project = this.db.getProject(projectId);
      if (!project) throw new Error('PROJECT_NOT_FOUND');
      if (project.owner_union_id !== actorId) throw new Error('ATTEMPT_RECONCILIATION_FORBIDDEN');
      const prior = this.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
        AND kind='agent_attempt_reconciled' AND json_extract(payload_json,'$.attemptId')=? LIMIT 1`)
        .get(projectId, attemptId) as { payload_json: string } | undefined;
      if (prior) {
        const recorded = JSON.parse(prior.payload_json) as { additionalCostUsd: number; reference: string };
        if (recorded.additionalCostUsd !== additionalCostUsd || recorded.reference !== reference) {
          throw new Error('ATTEMPT_RECONCILIATION_CONFLICT');
        }
        return project;
      }
      const stopped = project.status === 'stopped';
      if ((!stopped && (project.status !== 'failed' || project.error_message !== 'MODEL_ATTEMPT_UNKNOWN_OUTCOME'))
        || project.pack_id !== this.pack.manifest.id || project.pack_version !== this.pack.manifest.version
        || project.pack_hash !== hashPackSync(this.pack.dir)) throw new Error('ATTEMPT_RECONCILIATION_STATE_INVALID');
      const open = this.unclosedAttempt(projectId, project.current_node_id);
      if (open?.attemptId !== attemptId) throw new Error('ATTEMPT_RECONCILIATION_ID_MISMATCH');
      const node = this.pack.workflow.nodes.find((item) => item.id === project.current_node_id);
      const role = this.pack.manifest.roles.find((item) => item.id === node?.role);
      if (open.runtime === 'messages-tool-use' && (!node || role?.runtime !== 'messages-tool-use'
        || !this.boundAttempt(open, project, node, role.runtime) || !this.hasMessagesRequest(open, project, node))) {
        throw new Error('ATTEMPT_RECONCILIATION_STATE_INVALID');
      }
      if (stopped) {
        if (!role || open.runtime !== role.runtime || open.roleId !== role.id
          || !['pi', 'messages-tool-use'].includes(role.runtime)) {
          throw new Error('ATTEMPT_RECONCILIATION_STATE_INVALID');
        }
      }
      const activeLease = this.db.raw.prepare(`SELECT 1 FROM project_execution_leases
        WHERE project_id=? AND expires_at_ms>?`).get(projectId, Date.now());
      if (this.inFlight.has(projectId) || activeLease) throw new Error('ATTEMPT_RECONCILIATION_IN_FLIGHT');
      const updated = this.db.addCost(projectId, additionalCostUsd);
      this.db.emitEvent(projectId, 'agent_attempt_reconciled', {
        attemptId, nodeId: project.current_node_id, actorId, additionalCostUsd,
        reference, spentUsd: updated.spent_usd,
      }, `agent-attempt-reconciled:${attemptId}`);
      this.closeAttempt(projectId, project.current_node_id, 'manually_reconciled');
      // A billing correction cannot revoke an owner's stop, even if it crosses
      // the budget limit: budget_paused would expose a restart path.
      if (stopped) return this.db.getProject(projectId)!;
      if (updated.spent_usd >= updated.budget_limit_usd) {
        this.db.setProjectState(projectId, project.current_node_id, 'budget_paused', 'BUDGET_CIRCUIT_OPEN');
        this.db.emitEvent(projectId, 'agent_execution_budget_paused', {
          nodeId: project.current_node_id, costUsd: additionalCostUsd,
        });
      } else this.db.setProjectState(projectId, project.current_node_id, 'failed', 'MODEL_ATTEMPT_RECONCILED_RETRY_REQUIRED');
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
    const node = nodeById(this.pack, project.current_node_id);
    const role = this.pack.manifest.roles.find((item) => item.id === node.role);
    const supportsRestart = role && (this.executor.supportsBudgetRestart?.(role.runtime)
      ?? (this.executor.budgetRestartMode === 'new-attempt-with-draft' && ['messages-tool-use', 'pi'].includes(role.runtime)));
    if (this.pack.manifest.executionMode === 'reference-only' || !supportsRestart) {
      throw new Error('BUDGET_RESTART_RUNTIME_UNSUPPORTED');
    }
    if (this.unclosedAttempt(projectId, project.current_node_id)) throw new Error('BUDGET_RESTART_UNKNOWN_OUTCOME');
    if (!Number.isSafeInteger(stepCents) || !Number.isSafeInteger(totalCents) || stepCents < 1 || totalCents < 1
      || stepCents > 200 || totalCents > 1000 || stepCents <= Math.round(project.step_limit_usd * 100)
      || totalCents < Math.round(project.budget_limit_usd * 100)
      || project.spent_usd + stepCents / 100 >= totalCents / 100) throw new Error('BUDGET_RESTART_LIMIT_INVALID');
    if ((node.type !== 'task' && node.type !== 'review') || !['messages-tool-use', 'pi'].includes(role?.runtime ?? '')) {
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
      return { project: this.db.getProject(projectId)!, priorAttemptCostUsd, duplicate: false };
    });
  }
}
