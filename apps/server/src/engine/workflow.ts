import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rm, rename, access } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { CrewDb, type ProjectRow } from '../store/db.js';
import { assertSafePath, prepareRoleWorkspace, roleAllowsArtifact, type RoleWorkspace } from '../../../../packages/core-guard/src/access.js';
import { nodeById, type CrewPack, type WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import { validateClarifyQuestions } from '../../../../packages/protocol/src/questions.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { Lanes } from './lanes.js';

export interface ExecutionResult { costUsd: number; artifacts: Record<string, string>; modelUsed?: string }
export interface RoleExecutor {
  execute(input: { project: ProjectRow; node: WorkflowNode; workspace: RoleWorkspace; pack: CrewPack; idempotencyKey: string }): Promise<ExecutionResult>;
}

export class WorkflowRunner {
  private readonly inFlight = new Map<string, Promise<ProjectRow>>();
  constructor(readonly db: CrewDb, readonly repoRoot: string, readonly pack: CrewPack, readonly executor: RoleExecutor, readonly lanes = new Lanes()) {}

  resume(projectId: string): Promise<ProjectRow> {
    const running = this.inFlight.get(projectId);
    if (running) return running;
    const task = this.runProject(projectId).finally(() => this.inFlight.delete(projectId));
    this.inFlight.set(projectId, task);
    return task;
  }

  private async runProject(projectId: string): Promise<ProjectRow> {
    const pinnedHash = await hashPack(this.pack.dir);
    for (let iteration = 0; iteration < this.pack.workflow.maxSteps; iteration++) {
      const project = this.db.getProject(projectId);
      if (!project) throw new Error('PROJECT_NOT_FOUND');
      if (['stopped', 'done', 'budget_paused', 'failed'].includes(project.status)) return project;
      if (project.pack_id !== this.pack.manifest.id || project.pack_version !== this.pack.manifest.version || project.pack_hash !== pinnedHash) throw new Error('PACK_MISMATCH');
      const node = nodeById(this.pack, project.current_node_id);
      if (node.type === 'done') {
        this.db.transaction(() => { this.db.setProjectState(projectId, node.id, 'done'); this.db.emitEvent(projectId, 'project_done', {}); });
        return this.db.getProject(projectId)!;
      }
      if (node.type === 'human_gate') {
        this.db.transaction(() => { this.db.setProjectState(projectId, node.id, 'waiting_gate'); this.db.emitEvent(projectId, 'gate_waiting', { nodeId: node.id }, `gate:${projectId}:${node.id}:waiting`); });
        return this.db.getProject(projectId)!;
      }
      await this.runTask(project, node);
    }
    this.db.setProjectState(projectId, this.db.getProject(projectId)!.current_node_id, 'failed', 'MAX_STEPS_EXCEEDED');
    return this.db.getProject(projectId)!;
  }

  private async runTask(project: ProjectRow, node: WorkflowNode): Promise<void> {
    const role = this.pack.manifest.roles.find((item) => item.id === node.role);
    if (!role) throw new Error(`ROLE_NOT_FOUND: ${node.role}`);
    const workspace = await prepareRoleWorkspace(this.repoRoot, project.pack_id, project.id, role.id);
    for (const id of node.dependsOnArtifacts ?? []) {
      const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
      if (!roleAllowsArtifact(role.readDirs, artifact.path)) throw new Error(`ROLE_READ_DENIED: ${role.id}:${artifact.path}`);
      try { await access(await assertSafePath(workspace.artifactsDir, artifact.path)); }
      catch { throw new Error(`UPSTREAM_ARTIFACT_MISSING: ${id}`); }
    }
    const lineage = createHash('sha256').update(`${project.demand_raw}\0${node.id}\0${project.pack_hash}`).digest('hex');
    if (this.db.hasCheckpoint(project.id, node.id, lineage)) {
      const next = node.next ?? node.onPass;
      if (!next) throw new Error(`NO_NEXT_NODE: ${node.id}`);
      this.db.setProjectState(project.id, next, 'queued');
      return;
    }
    const lane = role.runtime.startsWith('acp:') ? 'heavy_acp' : 'standard';
    const started = performance.now();
    let result: ExecutionResult;
    try {
      result = await this.lanes.runInLane(lane, () => this.executor.execute({
        project, node, workspace, pack: this.pack, idempotencyKey: `${project.id}:${node.id}:${lineage}`,
      }));
      if (!Number.isFinite(result.costUsd) || result.costUsd < 0) throw new Error('INVALID_COST');
    } catch (error) {
      this.db.transaction(() => {
        const billed = error && typeof error === 'object' && 'incurredCostUsd' in error ? Number(error.incurredCostUsd) : 0;
        if (Number.isFinite(billed) && billed > 0) this.db.addCost(project.id, billed);
        if (error && typeof error === 'object' && 'inputTokens' in error && 'outputTokens' in error) {
          this.db.emitEvent(project.id, 'agent_execution_failed', { nodeId: node.id, roleId: role.id,
            inputTokens: Number(error.inputTokens) || 0, outputTokens: Number(error.outputTokens) || 0, costUsd: billed });
        }
        this.db.setProjectState(project.id, node.id, 'failed', String(error));
        this.db.emitEvent(project.id, 'step_failed', { nodeId: node.id, message: String(error), incurredCostUsd: billed });
      });
      throw error;
    }
    const paused = this.db.transaction(() => {
      const updated = this.db.addCost(project.id, result.costUsd);
      this.db.emitEvent(project.id, 'telemetry_span', { nodeId: node.id, durationMs: Math.round(performance.now() - started), costUsd: result.costUsd, totalUsd: updated.spent_usd });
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
    try {
      const stageDir = await this.stageArtifacts(node, workspace, result.artifacts);
      await this.validate(node, stageDir);
      await this.publishArtifacts(node, role.writeDirs, workspace, stageDir);
    } catch (error) {
      this.db.transaction(() => {
        this.db.setProjectState(project.id, node.id, 'failed', String(error));
        this.db.emitEvent(project.id, 'step_failed', { nodeId: node.id, message: String(error) });
      });
      throw error;
    }
    this.db.transaction(() => {
      const next = node.next ?? node.onPass;
      if (!next) throw new Error(`NO_NEXT_NODE: ${node.id}`);
      this.db.saveCheckpoint(project.id, node.id, lineage, role.id, role.runtime, result.costUsd, Math.round(performance.now() - started));
      this.db.setProjectState(project.id, next, 'queued');
      this.db.emitEvent(project.id, 'step_completed', { nodeId: node.id, next });
    });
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

  private async publishArtifacts(node: WorkflowNode, writeDirs: string[], workspace: RoleWorkspace, stageDir: string): Promise<void> {
    const files = [];
    for (const id of node.outputs ?? []) {
      const declaration = this.pack.manifest.artifacts.find((item) => item.id === id)!;
      const rel = declaration.path.replaceAll('\\', '/');
      if (!roleAllowsArtifact(writeDirs, rel)) throw new Error(`ROLE_WRITE_DENIED: ${node.role}:${rel}`);
      const source = await assertSafePath(stageDir, rel);
      const target = await assertSafePath(workspace.artifactsDir, rel);
      files.push({ source, target });
    }
    for (const { source, target } of files) {
      await mkdir(path.dirname(target), { recursive: true });
      await rename(source, target);
    }
  }

  private async validate(node: WorkflowNode, stageDir: string): Promise<void> {
    for (const name of node.validators ?? []) {
      if (name === 'non_empty_outputs') {
        for (const id of node.outputs ?? []) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          const file = await readFile(await assertSafePath(stageDir, artifact.path), 'utf8');
          if (!file.trim()) throw new Error(`EMPTY_OUTPUT: ${id}`);
        }
      } else if (name === 'max_three_clarify_questions') {
        const file = await assertSafePath(stageDir, 'brief/questions.json');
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
          if (!/z\.(?:object|string|number|array)\s*\(|\"type\"\s*:\s*\"object\"/.test(file)) throw new Error(`SCHEMA_REQUIRED: ${id}`);
        }
      } else if (name === 'contains_mermaid_block') {
        for (const id of node.outputs ?? []) {
          const artifact = this.pack.manifest.artifacts.find((item) => item.id === id)!;
          if (!(await readFile(await assertSafePath(stageDir, artifact.path), 'utf8')).includes('```mermaid')) throw new Error(`MERMAID_REQUIRED: ${id}`);
        }
      } else {
        throw new Error(`VALIDATOR_NOT_IMPLEMENTED: ${name}`);
      }
    }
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
      if (decision === 'approve' && predecessor) {
        const checkpoint = this.db.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'").get(projectId, predecessor.id);
        if (!checkpoint) throw new Error('GATE_UPSTREAM_NOT_COMPLETE');
        const artifactRoot = path.join(this.repoRoot, 'workspace', projectId, 'artifacts');
        const realRoot = realpathSync(artifactRoot);
        const safePublished = (relative: string): string => {
          const file = path.join(artifactRoot, relative);
          const realFile = realpathSync(file);
          if (!realFile.startsWith(realRoot + path.sep)) throw new Error('GATE_ARTIFACT_PATH_INVALID');
          return realFile;
        };
        if (this.pack.manifest.roles.find((role) => role.id === predecessor.role)?.runtime === 'messages-tool-use') {
          for (const id of predecessor.outputs ?? []) {
            const declaration = this.pack.manifest.artifacts.find((item) => item.id === id)!;
            const evidence = this.db.raw.prepare("SELECT json_extract(payload_json,'$.sha256') AS sha FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=? AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
              .get(projectId, predecessor.id, id) as { sha: string } | undefined;
            const actual = createHash('sha256').update(readFileSync(safePublished(declaration.path))).digest('hex');
            if (!evidence?.sha || evidence.sha !== actual) throw new Error(`GATE_ARTIFACT_TAMPERED: ${id}`);
          }
        }
        const questions = this.pack.manifest.artifacts.find((item) => item.id === 'clarify_questions');
        if (questions && predecessor.outputs?.includes('clarify_questions')) {
          const rows = validateClarifyQuestions(JSON.parse(readFileSync(safePublished(questions.path), 'utf8')) as unknown);
          if (rows.some((row) => !row.options.some((option) => option.key === answers[row.id]))) {
            throw new Error(`GATE_ANSWERS_REQUIRED:${rows.map((row) => `${row.id}=${row.default_option}`).join(',')}`);
          }
          if (Object.keys(answers).length !== rows.length) throw new Error('GATE_ANSWERS_INVALID');
        }
      }
      const next = decision === 'approve' ? node.next : node.rejectTarget;
      if (!next) throw new Error(`NO_GATE_TARGET: ${node.id}`);
      if (decision === 'reject') this.db.raw.prepare('DELETE FROM step_checkpoints WHERE project_id=? AND node_id=?').run(projectId, next);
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
      if (project.spent_usd >= project.budget_limit_usd) throw new Error('RETRY_BUDGET_EXHAUSTED');
      this.db.setProjectState(projectId, project.current_node_id, 'queued');
      this.db.emitEvent(projectId, 'project_retry_requested', { nodeId: project.current_node_id, actorId });
      return this.db.getProject(projectId)!;
    });
  }
}
