import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { CrewPack, WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { parseAuditVerdict } from './audit-verdict.js';

export interface GateRound {
  nodeId: string;
  round: number;
  artifactSha256: string;
}

// A stable choice key is not evidence of what was presented. Bind the actual
// question set, outputs and release evidence, including their revision numbers.
function artifactIdentity(db: CrewDb, root: string, project: ProjectRow, pack: CrewPack): string {
  const gate = pack.workflow.nodes.find(node => node.id === project.current_node_id);
  if (gate?.type !== 'human_gate') throw new Error('NODE_NOT_GATE');
  const producer = pack.workflow.nodes.find(node => node.type === 'task' && node.next === gate.id ||
    node.type === 'review' && node.onPass === gate.id);
  const ids = new Set([...(producer?.outputs ?? []), ...(producer?.dependsOnArtifacts ?? [])]);
  if (producer?.type === 'review') {
    for (const artifact of pack.manifest.artifacts) if (artifact.syncFeishuDoc) ids.add(artifact.id);
  }
  const release = gate.releaseEvidence;
  if (release) {
    const review = pack.workflow.nodes.find(node => node.id === release.auditNodeId && node.type === 'review');
    for (const id of review?.dependsOnArtifacts ?? []) ids.add(id);
    for (const id of review?.outputs ?? []) ids.add(id);
    ids.add(release.auditArtifactId);
    ids.add(release.documentArtifactId);
    for (const id of release.sourceArtifacts) ids.add(id);
    const spec = pack.manifest.artifacts.find(item => item.path === 'specs/acceptance.json');
    if (spec) ids.add(spec.id);
  }
  const revision = db.raw.prepare(`SELECT version,rel_path,content_sha256 FROM artifact_revisions
    WHERE project_id=? AND artifact_id=? ORDER BY version DESC LIMIT 1`);
  const binding = db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?');
  const artifacts = [...ids].sort().map(id => {
    const file = pack.manifest.artifacts.find(item => item.id === id);
    if (!file || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(project.id) || path.isAbsolute(file.path)
      || file.path.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) throw new Error('GATE_ARTIFACT_PATH_INVALID');
    const row = revision.get(project.id, id);
    let hash: string | null = null;
    try {
      let cursor = root;
      for (const part of ['workspace', project.id, 'artifacts', ...file.path.split('/')]) {
        cursor = path.join(cursor, part);
        if (lstatSync(cursor).isSymbolicLink()) throw new Error('GATE_ARTIFACT_PATH_INVALID');
      }
      hash = createHash('sha256').update(readFileSync(cursor)).digest('hex');
    } catch (error) {
      // Legacy projects can lack revision rows. Record absence explicitly;
      // this fingerprint never substitutes for the workflow's proof checks.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (row && (row.rel_path !== file.path || row.content_sha256 !== hash)) throw new Error(`GATE_ARTIFACT_TAMPERED: ${id}`);
    return [id, file.path, row?.version ?? null, hash, binding.get(project.id, id)?.feishu_doc_id ?? null];
  });
  return createHash('sha256').update(JSON.stringify(artifacts)).digest('hex');
}

// Called inside the transaction entering waiting_gate, or once when adopting
// a pre-round waiting project. A resume must never start a second round.
export function ensureGateRound(db: CrewDb, root: string, project: ProjectRow, pack: CrewPack): GateRound {
  if (project.status !== 'waiting_gate') throw new Error('GATE_NOT_WAITING');
  const artifactSha256 = artifactIdentity(db, root, project, pack);
  const nodeId = project.current_node_id;
  if (project.gate_artifact_sha256) {
    if (project.gate_artifact_sha256 !== artifactSha256 || !project.gate_round) throw new Error('GATE_ROUND_CHANGED');
    return { nodeId, round: project.gate_round, artifactSha256 };
  }
  const round = (project.gate_round ?? 0) + 1;
  const changed = db.raw.prepare(`UPDATE projects SET gate_round=?,gate_artifact_sha256=?,waiting_since=coalesce(waiting_since,updated_at),
    active_card_token=NULL WHERE id=? AND status='waiting_gate' AND current_node_id=? AND gate_artifact_sha256 IS NULL`)
    .run(round, artifactSha256, project.id, nodeId);
  if (changed.changes !== 1) throw new Error('GATE_ROUND_CHANGED');
  const identity = { nodeId, round, artifactSha256 };
  db.emitEvent(project.id, 'gate_waiting', identity, `gate:${project.id}:${nodeId}:waiting:${round}`);
  return identity;
}

export function matchesGateRound(project: ProjectRow, identity: GateRound): boolean {
  return project.status === 'waiting_gate' && project.current_node_id === identity.nodeId &&
    project.gate_round === identity.round && project.gate_artifact_sha256 === identity.artifactSha256;
}

export function verifyCommittedArtifact(db: CrewDb, pack: CrewPack, projectId: string, producer: WorkflowNode,
  artifactId: string, bytes: Buffer, failure: string): void {
  const runtime = pack.manifest.roles.find(role => role.id === producer.role)?.runtime;
  const checkpoint = db.raw.prepare("SELECT runtime_kind FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'")
    .get(projectId, producer.id);
  const declaration = pack.manifest.artifacts.find(artifact => artifact.id === artifactId);
  const revision = db.raw.prepare(`SELECT content_sha256,rel_path,created_by_agent,trigger_reason FROM artifact_revisions
    WHERE project_id=? AND artifact_id=? ORDER BY version DESC LIMIT 1`).get(projectId, artifactId);
  if (!checkpoint || checkpoint.runtime_kind !== runtime || !revision || !declaration || revision.rel_path !== declaration.path
    || revision.created_by_agent !== producer.role || revision.trigger_reason !== `workflow:${producer.id}`
    || revision.content_sha256 !== createHash('sha256').update(bytes).digest('hex')) throw new Error(failure);
}

// Presentation and approval authenticate exactly the same published audit.
// Tool progress alone cannot certify a persisted runtime's current report.
export function verifyGateAudit(db: CrewDb, pack: CrewPack, projectId: string, review: WorkflowNode,
  artifactId: string, bytes: Buffer, rejected: string, tampered: string) {
  const verdict = parseAuditVerdict(bytes.toString('utf8'));
  if (verdict.effectiveVerdict !== 'PASS') throw new Error(rejected);
  const runtime = pack.manifest.roles.find(role => role.id === review.role)?.runtime;
  if (runtime && runtime !== 'harness') {
    verifyCommittedArtifact(db, pack, projectId, review, artifactId, bytes, tampered);
  } else {
    const event = db.raw.prepare(`SELECT json_extract(payload_json,'$.sha256') AS sha FROM project_events
      WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=?
      AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1`).get(projectId, review.id, artifactId);
    if (event?.sha !== createHash('sha256').update(bytes).digest('hex')) throw new Error(tampered);
  }
  return verdict;
}
