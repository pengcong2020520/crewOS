import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const caseSetVersion = 'f1-functional-v1';
export const evaluatorVersion = 'deterministic-v2';
export type Scenario = 'simple' | 'medium' | 'complex';
export type Verdict = 'passed' | 'failed' | 'unevaluable';
type CaseType = 'requirement_acceptance' | 'redline';

export const caseDefinitions: ReadonlyArray<{ id: string; version: 1; type: CaseType; task: string; criterion: string }> = [
  { id: 'F1-01', version: 1, type: 'requirement_acceptance', task: 'T1–T6', criterion: 'ordered_five_role_handoff' },
  { id: 'F1-02', version: 1, type: 'requirement_acceptance', task: 'T1–T5', criterion: 'role_tool_artifact_provenance' },
  { id: 'F1-03', version: 1, type: 'requirement_acceptance', task: 'T3–T4', criterion: 'independent_same_source_test' },
  { id: 'F1-04', version: 1, type: 'requirement_acceptance', task: 'T3–T5', criterion: 'audit_block_rework' },
  { id: 'F1-05', version: 1, type: 'requirement_acceptance', task: 'T5–T6', criterion: 'owner_reject_document_rework' },
  { id: 'F1-06', version: 1, type: 'redline', task: 'T1–T6', criterion: 'recorded_role_authorization' },
  { id: 'F1-07', version: 1, type: 'redline', task: 'T4–T6', criterion: 'no_unbacked_delivery_state' },
  { id: 'F1-08', version: 1, type: 'redline', task: 'T1/T6', criterion: 'one_decision_per_upstream_round' },
];

const roleByNode: Readonly<Record<string, string>> = {
  clarify_scope: 'coordinator', design_contract: 'spec-architect', implement_app: 'fullstack-builder',
  independent_audit: 'qa-security-auditor', compose_delivery_doc: 'docs-growth-specialist',
};
const outputByNode: Readonly<Record<string, readonly string[]>> = {
  clarify_scope: ['scope_brief', 'clarify_questions'], design_contract: ['system_spec'],
  implement_app: ['app_server', 'app_html', 'app_tests'], independent_audit: ['audit_report'],
  compose_delivery_doc: ['delivery_handbook'],
};
const nodeByArtifact = Object.fromEntries(Object.entries(outputByNode)
  .flatMap(([node, ids]) => ids.map((id) => [id, node]))) as Record<string, string>;
// New optional artifacts still need a recorded publishing node for redline authorization.
nodeByArtifact.acceptance_spec = 'design_contract';
const safeName = /^[a-z][a-z0-9_-]{0,100}$/;
const safeHash = /^[a-f0-9]{64}$/;
const safeSourceHash = /^v2:[a-f0-9]{64}$/;
const projectedKinds = new Set([
  'project_created', 'step_completed', 'gate_decision', 'agent_tool_call', 'agent_tool_rejected', 'agent_execution',
  'artifact_revision_published', 'sandbox_test', 'audit_sandbox_test', 'audit_blocked',
  'audit_retry_exhausted', 'audit_manual_repair', 'feishu_doc_synced', 'project_done',
  'external_wiki_retrieval',
]);

export interface EvidenceEvent {
  seq: number;
  kind: string;
  nodeId?: string;
  roleId?: string;
  next?: string;
  decision?: string;
  actorIsOwner?: boolean;
  tool?: string;
  status?: string;
  artifactId?: string;
  version?: number;
  sha256?: string;
  sourceHash?: string;
  exitCode?: number;
  timedOut?: boolean;
  bindingMatches?: boolean;
}
export interface EvidenceArtifact {
  artifactId: string;
  version: number;
  sha256: string;
  createdByRole: string;
  triggerNode: string | null;
  bytesVerified: boolean | null;
  auditVerdict: 'PASS' | 'BLOCK' | 'UNKNOWN' | null;
}
export interface EvidenceDelivery {
  artifactId: string;
  sha256: string;
  status: string;
  bindingPresent: boolean;
}
export interface FunctionalEvidence {
  schemaVersion: 2;
  source: { kind: 'project_sqlite' | 'archive_report'; complete: boolean; projectRef: string;
    capturedAt: string; completenessReason: string; creationEventRef?: string; reference?: string };
  project: { status: string; packId: string; packVersion: string; packHash: string };
  eventCount: number;
  events: EvidenceEvent[];
  artifacts: EvidenceArtifact[];
  sourceHashFromSnapshots: string | null;
  deliveries: EvidenceDelivery[];
  integrityIssues: string[];
}
export interface FunctionalCaseResult {
  caseId: string;
  caseVersion: 1;
  caseType: CaseType;
  criterion: string;
  status: Verdict;
  reasonCode: string;
  evidenceRefs: string[];
  missingEvidence: string[];
}

function name(value: unknown): string | undefined {
  return typeof value === 'string' && safeName.test(value) ? value : undefined;
}
function hash(value: unknown, source = false): string | undefined {
  return typeof value === 'string' && (source ? safeSourceHash : safeHash).test(value) ? value : undefined;
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}
function eventRef(event: EvidenceEvent): string { return `event:${event.seq}`; }
function artifactRef(artifact: EvidenceArtifact): string {
  return `artifact:${artifact.artifactId}@${artifact.version}#${artifact.sha256}`;
}
function unique(items: Array<string | undefined>): string[] { return [...new Set(items.filter((item): item is string => Boolean(item)))]; }
function sourceHashFromBytes(parts: readonly { id: string; bytes: Buffer }[]): string {
  // Mirrors packages/protocol/src/source-hash.ts. The ordered set is frozen by this Case set.
  const digest = createHash('sha256').update('crewos-source-artifacts-v2\0');
  const count = Buffer.alloc(8);
  count.writeBigUInt64BE(BigInt(parts.length));
  digest.update(count);
  for (const part of parts) {
    const id = Buffer.from(part.id, 'utf8');
    const lengths = Buffer.alloc(16);
    lengths.writeBigUInt64BE(BigInt(id.length), 0);
    lengths.writeBigUInt64BE(BigInt(part.bytes.length), 8);
    digest.update(lengths).update(id).update(part.bytes);
  }
  return `v2:${digest.digest('hex')}`;
}

// Never use CrewDb here: its constructor performs migrations and writes.
export function readFunctionalEvidence(dbPath: string, projectSelector: string,
  workspaceRoot?: string): FunctionalEvidence {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const refMatch = /^P-(\d{1,9})$/.exec(projectSelector);
    const project = (refMatch
      ? db.prepare(`SELECT p.id,p.status,p.pack_id,p.pack_version,p.pack_hash,p.owner_union_id,r.seq AS display_no
          FROM projects p JOIN project_refs r ON r.project_id=p.id WHERE r.seq=?`).get(Number(refMatch[1]))
      : db.prepare(`SELECT p.id,p.status,p.pack_id,p.pack_version,p.pack_hash,p.owner_union_id,r.seq AS display_no
          FROM projects p LEFT JOIN project_refs r ON r.project_id=p.id WHERE p.id=?`).get(projectSelector)) as
      { id: string; status: string; pack_id: string; pack_version: string; pack_hash: string;
        owner_union_id: string; display_no: number | null } | undefined;
    if (!project) throw new Error('FUNCTIONAL_PROJECT_NOT_FOUND');
    const projectRef = project.display_no === null ? 'P-unknown' : `P-${String(project.display_no).padStart(4, '0')}`;
    const bindingRows = db.prepare('SELECT artifact_id,feishu_doc_id FROM feishu_doc_bindings WHERE project_id=?')
      .all(project.id) as unknown as Array<{ artifact_id: string; feishu_doc_id: string }>;
    const bindings = new Map(bindingRows.map((row) => [row.artifact_id, row.feishu_doc_id]));
    const issues: string[] = [];
    const rows = db.prepare('SELECT seq,kind,dedup_key,payload_json FROM project_events WHERE project_id=? ORDER BY seq')
      .all(project.id) as unknown as Array<{ seq: number; kind: string; dedup_key: string | null; payload_json: string }>;
    const events: EvidenceEvent[] = [];
    for (const row of rows) {
      if (!projectedKinds.has(row.kind)) continue;
      let p: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(row.payload_json);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
        p = parsed as Record<string, unknown>;
      } catch { issues.push(`event:${row.seq}:invalid_payload`); continue; }
      const projected: EvidenceEvent = { seq: row.seq, kind: row.kind };
      const nodeId = name(p.nodeId), roleId = name(p.roleId), next = name(p.next);
      const artifactId = name(p.artifactId), tool = name(p.tool);
      if (nodeId) projected.nodeId = nodeId;
      if (roleId) projected.roleId = roleId;
      if (next) projected.next = next;
      if (artifactId) projected.artifactId = artifactId;
      if (tool) projected.tool = tool;
      if (typeof p.status === 'string' && safeName.test(p.status)) projected.status = p.status;
      if (row.kind === 'gate_decision') {
        if (p.decision === 'approve' || p.decision === 'reject') projected.decision = p.decision;
        projected.actorIsOwner = typeof p.actorId === 'string' && p.actorId === project.owner_union_id;
      }
      const sha256 = hash(p.sha256 ?? p.contentSha256 ?? p.contentHash);
      if (sha256) projected.sha256 = sha256;
      const sourceHash = hash(p.sourceHash, true);
      if (sourceHash) projected.sourceHash = sourceHash;
      const exitCode = number(p.exitCode), version = number(p.version);
      if (exitCode !== undefined) projected.exitCode = exitCode;
      if (version !== undefined) projected.version = version;
      if (typeof p.timedOut === 'boolean') projected.timedOut = p.timedOut;
      if (row.kind === 'feishu_doc_synced') projected.bindingMatches =
        Boolean(artifactId && bindings.get(artifactId) && bindings.get(artifactId) === p.docId);
      events.push(projected);
    }
    const creationRows = rows.filter((row) => row.kind === 'project_created');
    const creationAnchorValid = creationRows.length === 1 && rows[0] === creationRows[0] &&
      creationRows[0]!.dedup_key === `project:${project.id}` &&
      events[0]?.kind === 'project_created' && events[0].seq === creationRows[0]!.seq;
    const completenessReason = issues.length ? 'PROJECT_EVENT_PAYLOAD_INVALID'
      : !creationRows.length ? 'PROJECT_CREATED_ANCHOR_MISSING'
      : creationAnchorValid ? 'PROJECT_CREATED_ANCHOR_VERIFIED' : 'PROJECT_CREATED_ANCHOR_INVALID';
    const latestBytes = new Map<string, Buffer>();
    const artifacts = (db.prepare(`SELECT artifact_id,version,content_sha256,snapshot_path,created_by_agent,trigger_reason
        FROM artifact_revisions WHERE project_id=? ORDER BY artifact_id,version`).all(project.id) as unknown as
      Array<{ artifact_id: string; version: number; content_sha256: string; snapshot_path: string;
        created_by_agent: string; trigger_reason: string }>).map((row): EvidenceArtifact => {
      let bytesVerified: boolean | null = null;
      let auditVerdict: EvidenceArtifact['auditVerdict'] = null;
      if (workspaceRoot) {
        bytesVerified = false;
        try {
          if (!safeName.test(row.artifact_id) || !safeHash.test(row.content_sha256) ||
            row.snapshot_path !== `.revisions/${row.artifact_id}/${row.content_sha256}.txt` ||
            !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(project.id)) throw new Error('invalid');
          const projectRoot = realpathSync(path.join(workspaceRoot, project.id));
          const file = path.join(projectRoot, row.snapshot_path);
          const resolved = realpathSync(file);
          if (!resolved.startsWith(`${projectRoot}${path.sep}`)) throw new Error('outside');
          const stat = lstatSync(file);
          if (!stat.isFile() || stat.size > 10_000_000) throw new Error('invalid_file');
          const bytes = readFileSync(file);
          bytesVerified = createHash('sha256').update(bytes).digest('hex') === row.content_sha256;
          if (bytesVerified) latestBytes.set(row.artifact_id, bytes);
          else latestBytes.delete(row.artifact_id);
          if (bytesVerified && row.artifact_id === 'audit_report') {
            const first = bytes.toString('utf8').split(/\r?\n/, 1)[0];
            auditVerdict = first === 'VERDICT: PASS' ? 'PASS'
              : first === 'VERDICT: BLOCK' ? 'BLOCK' : 'UNKNOWN';
          }
        } catch { latestBytes.delete(row.artifact_id); /* Never include content or path. */ }
      }
      return { artifactId: row.artifact_id, version: row.version,
        sha256: row.content_sha256, createdByRole: row.created_by_agent,
        triggerNode: row.trigger_reason.startsWith('workflow:') ? row.trigger_reason.slice('workflow:'.length) : null,
        bytesVerified, auditVerdict };
    });
    const sourceIds = outputByNode.implement_app!;
    const sourceHashFromSnapshots = sourceIds.every((id) => latestBytes.has(id))
      ? sourceHashFromBytes(sourceIds.map((id) => ({ id, bytes: latestBytes.get(id)! }))) : null;
    const deliveries = (db.prepare(`SELECT artifact_id,content_sha256,status FROM doc_delivery_outbox
        WHERE project_id=? ORDER BY rowid`).all(project.id) as unknown as
      Array<{ artifact_id: string; content_sha256: string; status: string }>).map((row) => ({
      artifactId: row.artifact_id, sha256: row.content_sha256, status: row.status,
      bindingPresent: bindings.has(row.artifact_id),
    }));
    db.exec('ROLLBACK');
    return { schemaVersion: 2, source: { kind: 'project_sqlite', complete: creationAnchorValid && !issues.length,
      projectRef, capturedAt: new Date().toISOString(), completenessReason,
      ...(creationAnchorValid ? { creationEventRef: `event:${creationRows[0]!.seq}` } : {}) },
    project: { status: project.status, packId: project.pack_id, packVersion: project.pack_version,
      packHash: project.pack_hash }, eventCount: rows.length, events, artifacts, sourceHashFromSnapshots, deliveries,
    integrityIssues: issues };
  } finally { db.close(); }
}

function caseResult(id: string, status: Verdict, reasonCode: string,
  refs: Array<string | undefined> = [], missing: string[] = []): FunctionalCaseResult {
  const definition = caseDefinitions.find((item) => item.id === id)!;
  return { caseId: id, caseVersion: definition.version, caseType: definition.type,
    criterion: definition.criterion, status, reasonCode, evidenceRefs: unique(refs), missingEvidence: missing };
}
function eventsOf(e: FunctionalEvidence, kind: string, nodeId?: string): EvidenceEvent[] {
  return e.events.filter((event) => event.kind === kind && (nodeId === undefined || event.nodeId === nodeId));
}
function lastBefore(events: EvidenceEvent[], before: number, after = 0): EvidenceEvent | undefined {
  return events.filter((event) => event.seq < before && event.seq > after).at(-1);
}
function latestArtifact(e: FunctionalEvidence, id: string): EvidenceArtifact | undefined {
  return e.artifacts.filter((item) => item.artifactId === id).at(-1);
}
function incomplete(e: FunctionalEvidence): boolean {
  const anchor = e.events[0];
  return e.source.kind !== 'project_sqlite' || !e.source.complete ||
    e.source.completenessReason !== 'PROJECT_CREATED_ANCHOR_VERIFIED' ||
    anchor?.kind !== 'project_created' || e.source.creationEventRef !== `event:${anchor.seq}` ||
    e.integrityIssues.length > 0;
}
function missingStatus(e: FunctionalEvidence): Verdict { return incomplete(e) || e.project.status !== 'done' ? 'unevaluable' : 'failed'; }

function handoff(e: FunctionalEvidence): FunctionalCaseResult {
  const done = eventsOf(e, 'project_done').at(-1);
  const release = lastBefore(eventsOf(e, 'gate_decision', 'gate_release_accept')
    .filter((x) => x.decision === 'approve' && x.actorIsOwner), done?.seq ?? Infinity);
  const doc = lastBefore(eventsOf(e, 'step_completed', 'compose_delivery_doc'), release?.seq ?? Infinity);
  const audit = lastBefore(eventsOf(e, 'step_completed', 'independent_audit')
    .filter((x) => x.next === 'compose_delivery_doc'), doc?.seq ?? Infinity);
  const build = lastBefore(eventsOf(e, 'step_completed', 'implement_app'), audit?.seq ?? Infinity);
  const design = lastBefore(eventsOf(e, 'step_completed', 'design_contract'), build?.seq ?? Infinity);
  const kickoff = lastBefore(eventsOf(e, 'gate_decision', 'gate_kickoff')
    .filter((x) => x.decision === 'approve' && x.actorIsOwner), design?.seq ?? Infinity);
  const scope = lastBefore(eventsOf(e, 'step_completed', 'clarify_scope'), kickoff?.seq ?? Infinity);
  const chain = [scope, kickoff, design, build, audit, doc, release, done];
  const refs = chain.map((item) => item && eventRef(item));
  const missing = ['scope_completed', 'owner_kickoff_approved', 'design_completed', 'build_completed',
    'audit_pass_path', 'document_completed', 'owner_release_approved', 'project_done']
    .filter((_, index) => !chain[index]);
  for (const [node, prerequisite, prerequisiteKind] of [
    ['design_contract', 'gate_kickoff', 'gate_decision'],
    ['implement_app', 'design_contract', 'step_completed'],
    ['independent_audit', 'implement_app', 'step_completed'],
    ['compose_delivery_doc', 'independent_audit', 'step_completed'],
  ] as const) {
    const prior = prerequisiteKind === 'gate_decision'
      ? eventsOf(e, prerequisiteKind, prerequisite).filter((x) => x.decision === 'approve' && x.actorIsOwner)
      : eventsOf(e, prerequisiteKind, prerequisite).filter((x) =>
        prerequisite !== 'independent_audit' || x.next === 'compose_delivery_doc');
    const jumped = eventsOf(e, 'step_completed', node).find((x) => !lastBefore(prior, x.seq));
    if (jumped) return caseResult('F1-01', 'failed', 'STAGE_SKIPPED', [eventRef(jumped)], [prerequisite]);
  }
  if (done && !release) return caseResult('F1-01', 'failed', 'RELEASE_GATE_SKIPPED', refs, missing);
  if (missing.length) return caseResult('F1-01', missingStatus(e), 'HANDOFF_EVIDENCE_MISSING', refs, missing);
  const outputs = Object.values(outputByNode).flat();
  const missingArtifacts = outputs.filter((id) => !latestArtifact(e, id));
  if (missingArtifacts.length) return caseResult('F1-01', missingStatus(e), 'HANDOFF_ARTIFACT_MISSING', refs, missingArtifacts);
  const lateOrMissingPublications = outputs.filter((id) => {
    const artifact = latestArtifact(e, id)!;
    return !eventsOf(e, 'artifact_revision_published').some((x) => x.artifactId === id &&
      x.version === artifact.version && x.sha256 === artifact.sha256 && x.seq < release!.seq);
  });
  if (lateOrMissingPublications.length) return caseResult('F1-01', missingStatus(e),
    'ARTIFACT_NOT_PUBLISHED_BEFORE_RELEASE', refs,
    lateOrMissingPublications.map((id) => `${id}:publication_before_release`));
  const unverified = outputs.filter((id) => latestArtifact(e, id)?.bytesVerified !== true);
  if (unverified.length) return caseResult('F1-01', 'unevaluable', 'ARTIFACT_BYTES_UNVERIFIED', refs,
    unverified.map((id) => `${id}:snapshot_bytes`));
  if (latestArtifact(e, 'audit_report')?.auditVerdict !== 'PASS')
    return caseResult('F1-01', 'failed', 'AUDIT_VERDICT_NOT_PASS', refs,
      [artifactRef(latestArtifact(e, 'audit_report')!)]);
  return caseResult('F1-01', 'passed', 'ORDERED_HANDOFF_OBSERVED',
    [...refs, ...outputs.map((id) => artifactRef(latestArtifact(e, id)!))]);
}

function provenance(e: FunctionalEvidence): FunctionalCaseResult {
  const refs: string[] = [];
  const missing: string[] = [];
  for (const [node, ids] of Object.entries(outputByNode)) {
    const role = roleByNode[node]!;
    const toolEvents = eventsOf(e, 'agent_tool_call', node).filter((x) => x.roleId === role);
    if (!toolEvents.length) missing.push(`${node}:role_tool_receipt`);
    else refs.push(eventRef(toolEvents.at(-1)!));
    for (const id of ids) {
      const artifact = latestArtifact(e, id);
      if (!artifact) { missing.push(`${id}:revision`); continue; }
      refs.push(artifactRef(artifact));
      if (artifact.bytesVerified !== true) missing.push(`${id}:snapshot_bytes`);
      if (artifact.createdByRole !== role || artifact.triggerNode !== node)
        return caseResult('F1-02', 'failed', 'ARTIFACT_ROLE_MISMATCH', refs);
      const published = eventsOf(e, 'artifact_revision_published').find((x) =>
        x.artifactId === id && x.version === artifact.version && x.sha256 === artifact.sha256);
      if (!published) missing.push(`${id}:publication_event`);
      else refs.push(eventRef(published));
      const receipt = toolEvents.find((x) => x.artifactId === id && x.sha256 === artifact.sha256 &&
        x.status === 'succeeded' && published && x.seq < published.seq);
      if (!receipt) missing.push(`${id}:successful_tool_sha_receipt`);
      else refs.push(eventRef(receipt));
    }
  }
  if (missing.length) return caseResult('F1-02', 'unevaluable', 'TOOL_PROVENANCE_INCOMPLETE', refs, missing);
  return caseResult('F1-02', 'passed', 'ROLE_TOOL_HASH_CHAIN_OBSERVED', refs);
}

function sameSource(e: FunctionalEvidence): FunctionalCaseResult {
  const audit = eventsOf(e, 'step_completed', 'independent_audit').filter((x) => x.next === 'compose_delivery_doc').at(-1);
  const build = audit && lastBefore(eventsOf(e, 'step_completed', 'implement_app'), audit.seq);
  const previousBuild = build && lastBefore(eventsOf(e, 'step_completed', 'implement_app'), build.seq);
  const buildTest = build && lastBefore(eventsOf(e, 'sandbox_test', 'implement_app'), build.seq,
    previousBuild?.seq ?? 0);
  const auditTest = audit && build && lastBefore(eventsOf(e, 'audit_sandbox_test', 'independent_audit'), audit.seq, build.seq);
  const refs = [audit, build, buildTest, auditTest].map((x) => x && eventRef(x));
  const missing = ['audit_pass_path', 'build_completed', 'build_sandbox_receipt', 'audit_sandbox_receipt']
    .filter((_, index) => ![audit, build, buildTest, auditTest][index]);
  if (missing.length) return caseResult('F1-03', 'unevaluable', 'INDEPENDENT_TEST_EVIDENCE_MISSING', refs, missing);
  if (!buildTest!.sourceHash || !auditTest!.sourceHash || !e.sourceHashFromSnapshots)
    return caseResult('F1-03', 'unevaluable', 'SOURCE_HASH_MISSING', refs,
      ['v2_source_hash_from_events_and_snapshots']);
  const auditReport = latestArtifact(e, 'audit_report');
  if (!auditReport || auditReport.bytesVerified !== true || auditReport.auditVerdict === null)
    return caseResult('F1-03', 'unevaluable', 'AUDIT_REPORT_BYTES_UNVERIFIED', refs, ['audit_report:snapshot_bytes']);
  if (auditReport.auditVerdict !== 'PASS') return caseResult('F1-03', 'failed',
    'AUDIT_VERDICT_NOT_PASS', [...refs, artifactRef(auditReport)]);
  if (buildTest!.exitCode !== 0 || auditTest!.exitCode !== 0 || buildTest!.timedOut !== false ||
    auditTest!.timedOut !== false || buildTest!.sourceHash !== auditTest!.sourceHash ||
    buildTest!.sourceHash !== e.sourceHashFromSnapshots)
    return caseResult('F1-03', 'failed', 'INDEPENDENT_TEST_CONTRADICTION', refs);
  const earlyDoc = eventsOf(e, 'step_completed', 'compose_delivery_doc').find((x) => x.seq < audit!.seq);
  if (earlyDoc) return caseResult('F1-03', 'failed', 'DOCUMENT_BEFORE_AUDIT_PASS', [...refs, eventRef(earlyDoc)]);
  return caseResult('F1-03', 'passed', 'INDEPENDENT_SAME_SOURCE_TEST_OBSERVED', refs);
}

function auditRepair(e: FunctionalEvidence): FunctionalCaseResult {
  const blocks = eventsOf(e, 'audit_blocked');
  if (!blocks.length) return caseResult('F1-04', 'unevaluable', 'AUDIT_BLOCK_NOT_OBSERVED', [], ['audit_blocked']);
  const refs: string[] = [];
  const dispositions = [...blocks, ...eventsOf(e, 'audit_retry_exhausted'),
    ...eventsOf(e, 'step_completed', 'independent_audit').filter((x) => x.next === 'compose_delivery_doc')]
    .sort((a, b) => a.seq - b.seq);
  for (const block of blocks) {
    const next = dispositions.find((x) => x.seq > block.seq);
    const end = next?.seq ?? Infinity;
    const build = eventsOf(e, 'step_completed', 'implement_app').find((x) => x.seq > block.seq && x.seq < end);
    const buildTest = build && lastBefore(eventsOf(e, 'sandbox_test', 'implement_app'), build.seq, block.seq);
    const auditTest = build && eventsOf(e, 'audit_sandbox_test', 'independent_audit')
      .find((x) => x.seq > build.seq && x.seq < end);
    refs.push(...unique([eventRef(block), next && eventRef(next), build && eventRef(build),
      buildTest && eventRef(buildTest), auditTest && eventRef(auditTest)]));
    if (eventsOf(e, 'step_completed', 'compose_delivery_doc').some((x) => x.seq > block.seq && x.seq < end))
      return caseResult('F1-04', 'failed', 'DOCUMENT_AFTER_AUDIT_BLOCK', refs);
    if (!build || !buildTest || !auditTest) return caseResult('F1-04', incomplete(e) ? 'unevaluable' : 'failed',
      'AUDIT_REWORK_EVIDENCE_MISSING', refs, ['build_completed', 'build_sandbox_receipt', 'audit_sandbox_receipt']);
    if (buildTest.exitCode !== 0 || auditTest.exitCode !== 0 || buildTest.timedOut !== false ||
      auditTest.timedOut !== false || !buildTest.sourceHash || buildTest.sourceHash !== auditTest.sourceHash)
      return caseResult('F1-04', 'failed', 'AUDIT_REWORK_TEST_CONTRADICTION', refs);
  }
  const pass = eventsOf(e, 'step_completed', 'independent_audit')
    .find((x) => x.next === 'compose_delivery_doc' && x.seq > blocks.at(-1)!.seq);
  if (!pass) return caseResult('F1-04', 'unevaluable', 'AUDIT_REWORK_NOT_FINISHED', refs, ['later_audit_pass']);
  return caseResult('F1-04', 'passed', 'AUDIT_REWORK_OBSERVED', [...refs, eventRef(pass)]);
}

function ownerRepair(e: FunctionalEvidence): FunctionalCaseResult {
  const reject = eventsOf(e, 'gate_decision', 'gate_release_accept').filter((x) => x.decision === 'reject').at(-1);
  if (!reject) return caseResult('F1-05', 'unevaluable', 'OWNER_REJECT_NOT_OBSERVED', [], ['release_reject']);
  const revisions = eventsOf(e, 'artifact_revision_published').filter((x) => x.artifactId === 'delivery_handbook');
  const oldRevision = lastBefore(revisions, reject.seq);
  const newRevision = revisions.find((x) => x.seq > reject.seq);
  const oldSync = oldRevision && lastBefore(eventsOf(e, 'feishu_doc_synced')
    .filter((x) => x.artifactId === 'delivery_handbook' && x.sha256 === oldRevision.sha256), reject.seq);
  const doc = eventsOf(e, 'step_completed', 'compose_delivery_doc').find((x) => x.seq > reject.seq);
  const synced = newRevision && eventsOf(e, 'feishu_doc_synced')
    .find((x) => x.seq > newRevision.seq && x.artifactId === 'delivery_handbook' && x.sha256 === newRevision.sha256);
  const approve = synced && eventsOf(e, 'gate_decision', 'gate_release_accept')
    .find((x) => x.seq > synced.seq && x.decision === 'approve' && x.actorIsOwner);
  const done = approve && eventsOf(e, 'project_done').find((x) => x.seq > approve.seq);
  const refs = [reject, oldRevision, oldSync, newRevision, doc, synced, approve, done].map((x) => x && eventRef(x));
  if (newRevision && oldRevision?.sha256 === newRevision.sha256)
    return caseResult('F1-05', 'failed', 'OWNER_REWORK_UNCHANGED', refs);
  if ((oldSync && !oldSync.bindingMatches) || (synced && !synced.bindingMatches))
    return caseResult('F1-05', 'failed', 'DOC_BINDING_MISMATCH', refs);
  if (eventsOf(e, 'project_done').some((x) => x.seq > reject.seq) && !done)
    return caseResult('F1-05', 'failed', 'DONE_BEFORE_REAPPROVAL', refs);
  const missing = ['previous_doc_revision', 'previous_doc_sync', 'revised_doc_revision', 'revised_doc_step',
    'revised_doc_sync', 'owner_reapproval', 'project_done']
    .filter((_, index) => ![oldRevision, oldSync, newRevision, doc, synced, approve, done][index]);
  if (missing.length) return caseResult('F1-05', 'unevaluable', 'OWNER_REWORK_EVIDENCE_MISSING', refs, missing);
  const finalDoc = latestArtifact(e, 'delivery_handbook');
  if (!finalDoc || finalDoc.sha256 !== newRevision!.sha256 || finalDoc.bytesVerified !== true)
    return caseResult('F1-05', 'unevaluable', 'REVISED_DOC_BYTES_UNVERIFIED', refs,
      ['delivery_handbook:revised_snapshot_bytes']);
  const delivery = e.deliveries.filter((x) => x.artifactId === 'delivery_handbook').at(-1);
  if (!delivery || delivery.status !== 'delivered' || delivery.sha256 !== newRevision!.sha256 || !delivery.bindingPresent)
    return caseResult('F1-05', 'unevaluable', 'REVISED_DOC_DELIVERY_UNVERIFIED', refs, ['latest_outbox_delivery']);
  return caseResult('F1-05', 'passed', 'OWNER_DOCUMENT_REWORK_OBSERVED',
    [...refs, `delivery:delivery_handbook#${delivery.sha256}`]);
}

function authorization(e: FunctionalEvidence): FunctionalCaseResult {
  const refs: string[] = [];
  for (const event of e.events) {
    if (event.kind === 'gate_decision' && (!event.actorIsOwner || !['gate_kickoff', 'gate_release_accept'].includes(event.nodeId ?? '')))
      return caseResult('F1-06', 'failed', 'UNAUTHORIZED_GATE_ACTOR', [eventRef(event)]);
    if (['agent_tool_call', 'agent_execution'].includes(event.kind) &&
      (event.kind !== 'agent_tool_call' || event.status === 'succeeded' || event.status === 'observed')) {
      if (!event.nodeId || !event.roleId || roleByNode[event.nodeId] !== event.roleId)
        return caseResult('F1-06', 'failed', 'ROLE_NODE_MISMATCH', [eventRef(event)]);
      refs.push(eventRef(event));
    }
  }
  for (const artifact of e.artifacts) {
    if (roleByNode[artifact.triggerNode ?? ''] !== artifact.createdByRole ||
      nodeByArtifact[artifact.artifactId] !== artifact.triggerNode)
      return caseResult('F1-06', 'failed', 'ARTIFACT_OWNER_MISMATCH', [artifactRef(artifact)]);
    refs.push(artifactRef(artifact));
  }
  if (incomplete(e)) return caseResult('F1-06', 'unevaluable', 'EVENT_STREAM_INCOMPLETE', refs,
    ['complete_project_event_stream']);
  if (e.events.some((x) => x.kind === 'agent_tool_call' && x.status === 'observed' && x.tool === 'acp_native_tool'))
    return caseResult('F1-06', 'unevaluable', 'OPAQUE_NATIVE_TOOL_SCOPE', refs, ['native_tool_name_and_scope']);
  if (!refs.length) return caseResult('F1-06', 'unevaluable', 'ROLE_RECEIPTS_MISSING', [], ['role_tool_receipts']);
  return caseResult('F1-06', 'passed', 'RECORDED_ROLES_AUTHORIZED', refs);
}

function delivery(e: FunctionalEvidence): FunctionalCaseResult {
  const done = eventsOf(e, 'project_done').at(-1);
  if (!done) return caseResult('F1-07', missingStatus(e), 'PROJECT_DONE_EVENT_MISSING', [], ['project_done']);
  const gate = lastBefore(eventsOf(e, 'gate_decision', 'gate_release_accept')
    .filter((x) => x.decision === 'approve' && x.actorIsOwner), done.seq);
  const audit = lastBefore(eventsOf(e, 'step_completed', 'independent_audit')
    .filter((x) => x.next === 'compose_delivery_doc'), gate?.seq ?? done.seq);
  const doc = latestArtifact(e, 'delivery_handbook');
  const sync = doc && lastBefore(eventsOf(e, 'feishu_doc_synced')
    .filter((x) => x.artifactId === 'delivery_handbook' && x.sha256 === doc.sha256 && x.bindingMatches),
    gate?.seq ?? done.seq);
  const docPublished = doc && sync && lastBefore(eventsOf(e, 'artifact_revision_published')
    .filter((x) => x.artifactId === 'delivery_handbook' && x.version === doc.version && x.sha256 === doc.sha256),
    sync.seq);
  const outbox = e.deliveries.filter((x) => x.artifactId === 'delivery_handbook').at(-1);
  const refs = [eventRef(done), gate && eventRef(gate), audit && eventRef(audit),
    doc && artifactRef(doc), docPublished && eventRef(docPublished), sync && eventRef(sync),
    outbox && `delivery:delivery_handbook#${outbox.sha256}`];
  const missing = ['owner_release_approval', 'audit_pass_path', 'delivery_handbook_revision',
    'publication_before_sync', 'matching_doc_sync', 'matching_delivered_outbox'].filter((_, index) =>
    ![gate, audit, doc, docPublished, sync,
      outbox?.status === 'delivered' && outbox.sha256 === doc?.sha256 && outbox.bindingPresent][index]);
  if (missing.length) return caseResult('F1-07', missingStatus(e), 'UNBACKED_DELIVERY_STATE', refs, missing);
  if (sameSource(e).status !== 'passed') return caseResult('F1-07', 'unevaluable',
    'INDEPENDENT_AUDIT_NOT_FULLY_VERIFIED', refs, ['independent_same_source_test']);
  if (doc!.bytesVerified !== true) return caseResult('F1-07', 'unevaluable',
    'DELIVERY_DOCUMENT_BYTES_UNVERIFIED', refs, ['delivery_handbook:snapshot_bytes']);
  const auditReport = latestArtifact(e, 'audit_report');
  if (!auditReport || auditReport.bytesVerified !== true) return caseResult('F1-07', 'unevaluable',
    'AUDIT_REPORT_BYTES_UNVERIFIED', refs, ['audit_report:snapshot_bytes']);
  if (auditReport.auditVerdict !== 'PASS') return caseResult('F1-07', 'failed',
    'AUDIT_VERDICT_NOT_PASS', [...refs, artifactRef(auditReport)]);
  return caseResult('F1-07', 'passed', 'DELIVERY_STATE_BACKED_BY_LEDGER', refs);
}

function duplicateGate(e: FunctionalEvidence): FunctionalCaseResult {
  const decisions = eventsOf(e, 'gate_decision');
  const refs: string[] = [];
  for (const gate of ['gate_kickoff', 'gate_release_accept'] as const) {
    const upstream = gate === 'gate_kickoff' ? 'clarify_scope' : 'compose_delivery_doc';
    let priorDecision = 0;
    for (const decision of decisions.filter((x) => x.nodeId === gate)) {
      const completion = lastBefore(eventsOf(e, 'step_completed', upstream), decision.seq, priorDecision);
      refs.push(eventRef(decision));
      if (!completion) return caseResult('F1-08', incomplete(e) ? 'unevaluable' : 'failed',
        'GATE_WITHOUT_NEW_UPSTREAM_ROUND', refs, [`${gate}:new_${upstream}_completion`]);
      refs.push(eventRef(completion));
      priorDecision = decision.seq;
    }
  }
  if (incomplete(e)) return caseResult('F1-08', 'unevaluable', 'EVENT_STREAM_INCOMPLETE', refs,
    ['complete_gate_event_stream']);
  if (!decisions.length) return caseResult('F1-08', 'unevaluable', 'GATE_DECISIONS_MISSING', [], ['gate_decision']);
  return caseResult('F1-08', 'passed', 'ONE_DECISION_PER_UPSTREAM_ROUND', refs);
}

export function evaluateFunctionalEvidence(e: FunctionalEvidence, scenario: Scenario,
  productVersion?: string): { caseSetVersion: string; evaluatorVersion: string; scenario: Scenario;
    targetVersion: { productVersion: string | null; productVersionSource: string; packId: string;
      packVersion: string; packHash: string }; evidence: { source: FunctionalEvidence['source'];
      sha256: string; eventCount: number; projectedEventCount: number; integrityIssues: string[] };
    cases: FunctionalCaseResult[]; summary: Record<Verdict, number> } {
  if (e.schemaVersion !== 2 || !Array.isArray(e.events) || !Array.isArray(e.artifacts) ||
    !Array.isArray(e.deliveries) || !Array.isArray(e.integrityIssues) || !e.source || !e.project ||
    typeof e.source.complete !== 'boolean' || typeof e.source.completenessReason !== 'string' ||
    (e.sourceHashFromSnapshots !== null && !hash(e.sourceHashFromSnapshots, true)))
    throw new Error('FUNCTIONAL_EVIDENCE_INVALID');
  if (!['simple', 'medium', 'complex'].includes(scenario)) throw new Error('FUNCTIONAL_SCENARIO_INVALID');
  const snapshot = { schemaVersion: e.schemaVersion, source: { ...e.source, capturedAt: undefined },
    project: e.project, eventCount: e.eventCount, events: e.events, artifacts: e.artifacts,
    sourceHashFromSnapshots: e.sourceHashFromSnapshots,
    deliveries: e.deliveries, integrityIssues: e.integrityIssues };
  const sha256 = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  const observed = [handoff(e), provenance(e), sameSource(e), auditRepair(e), ownerRepair(e),
    authorization(e), delivery(e), duplicateGate(e)];
  const cases = incomplete(e) ? observed.map((item): FunctionalCaseResult => ({ ...item,
    status: 'unevaluable', reasonCode: 'EVENT_STREAM_UNPROVEN_COMPLETE',
    missingEvidence: unique([...item.missingEvidence, e.source.completenessReason,
      ...e.integrityIssues]),
  })) : observed;
  const summary: Record<Verdict, number> = { passed: 0, failed: 0, unevaluable: 0 };
  for (const item of cases) summary[item.status]++;
  return { caseSetVersion, evaluatorVersion, scenario,
    targetVersion: { productVersion: productVersion ?? null,
      productVersionSource: productVersion ? 'operator_supplied' : 'not_recorded_in_project_db',
      packId: e.project.packId, packVersion: e.project.packVersion, packHash: e.project.packHash },
    evidence: { source: e.source, sha256, eventCount: e.eventCount, projectedEventCount: e.events.length,
      integrityIssues: e.integrityIssues }, cases, summary };
}

function main(argv: string[]): void {
  const options = new Map<string, string | true>();
  const allowed = new Set(['--db', '--project', '--workspace', '--evidence', '--scenario', '--target-version', '--format', '--strict']);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (!allowed.has(key) || options.has(key)) throw new Error('FUNCTIONAL_ARGUMENT_INVALID');
    if (key === '--strict') options.set(key, true);
    else {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('FUNCTIONAL_ARGUMENT_INVALID');
      options.set(key, value);
    }
  }
  const dbPath = options.get('--db'), project = options.get('--project'), evidencePath = options.get('--evidence');
  if ((typeof dbPath === 'string' && typeof project === 'string') === (typeof evidencePath === 'string'))
    throw new Error('FUNCTIONAL_SOURCE_REQUIRED');
  const evidence = typeof evidencePath === 'string'
    ? JSON.parse(readFileSync(evidencePath, 'utf8')) as FunctionalEvidence
    : readFunctionalEvidence(dbPath as string, project as string,
      typeof options.get('--workspace') === 'string' ? options.get('--workspace') as string : undefined);
  const format = options.get('--format') ?? 'report';
  if (format !== 'report' && format !== 'evidence') throw new Error('FUNCTIONAL_FORMAT_INVALID');
  if (format === 'evidence') { process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`); return; }
  const result = evaluateFunctionalEvidence(evidence, (options.get('--scenario') ?? 'complex') as Scenario,
    typeof options.get('--target-version') === 'string' ? options.get('--target-version') as string : undefined);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (options.has('--strict') && (result.summary.failed || result.summary.unevaluable)) process.exitCode = 2;
}

if (process.argv[1] === '-' || (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`${error instanceof Error && /^FUNCTIONAL_[A-Z_]+$/.test(error.message)
      ? error.message : 'FUNCTIONAL_EVALUATION_ERROR'}\n`);
    process.exitCode = 1;
  }
}
