import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { evaluateFunctionalEvidence, readFunctionalEvidence, type EvidenceArtifact,
  type EvidenceEvent, type FunctionalEvidence } from '../apps/server/src/eval/functional-baseline.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { runDailyMaintenance } from '../apps/server/src/store/maintenance.js';

const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const source = `v2:${sha('source')}`;
const roles: Record<string, string> = {
  clarify_scope: 'coordinator', design_contract: 'spec-architect', implement_app: 'fullstack-builder',
  independent_audit: 'qa-security-auditor', compose_delivery_doc: 'docs-growth-specialist',
};
const outputs: Record<string, string[]> = {
  clarify_scope: ['scope_brief', 'clarify_questions'], design_contract: ['system_spec'],
  implement_app: ['app_server', 'app_html', 'app_tests'], independent_audit: ['audit_report'],
  compose_delivery_doc: ['delivery_handbook'],
};
function syntheticEvidence(): FunctionalEvidence {
  const events: EvidenceEvent[] = [];
  const artifacts: EvidenceArtifact[] = [];
  const emit = (kind: string, values: Omit<EvidenceEvent, 'seq' | 'kind'> = {}): EvidenceEvent => {
    const event = { seq: events.length + 1, kind, ...values }; events.push(event); return event;
  };
  const step = (node: string, next: string): void => {
    for (const id of outputs[node]!) emit('agent_tool_call', { nodeId: node, roleId: roles[node],
      tool: 'write_file', status: 'succeeded', artifactId: id, sha256: sha(id) });
    if (node === 'implement_app') emit('sandbox_test', { nodeId: node, sourceHash: source,
      exitCode: 0, timedOut: false });
    if (node === 'independent_audit') emit('audit_sandbox_test', { nodeId: node,
      sourceHash: source, exitCode: 0, timedOut: false });
    emit('step_completed', { nodeId: node, next });
    for (const id of outputs[node]!) {
      artifacts.push({ artifactId: id, version: 1, sha256: sha(id), createdByRole: roles[node]!,
        triggerNode: node, bytesVerified: true, auditVerdict: id === 'audit_report' ? 'PASS' : null });
      emit('artifact_revision_published', { artifactId: id, version: 1, sha256: sha(id) });
    }
  };
  emit('project_created');
  step('clarify_scope', 'gate_kickoff');
  emit('gate_decision', { nodeId: 'gate_kickoff', decision: 'approve', actorIsOwner: true });
  step('design_contract', 'implement_app');
  step('implement_app', 'independent_audit');
  step('independent_audit', 'compose_delivery_doc');
  step('compose_delivery_doc', 'gate_release_accept');
  emit('feishu_doc_synced', { nodeId: 'compose_delivery_doc', artifactId: 'delivery_handbook',
    sha256: sha('delivery_handbook'), bindingMatches: true });
  emit('gate_decision', { nodeId: 'gate_release_accept', decision: 'approve', actorIsOwner: true });
  emit('project_done');
  return { schemaVersion: 2, source: { kind: 'project_sqlite', complete: true,
    projectRef: 'P-fixture', capturedAt: '2026-12-04T00:00:00.000Z',
    completenessReason: 'PROJECT_CREATED_ANCHOR_VERIFIED', creationEventRef: 'event:1' },
  project: { status: 'done', packId: 'fixture', packVersion: '1', packHash: sha('pack') },
  eventCount: events.length, events, artifacts, sourceHashFromSnapshots: source,
  deliveries: [{ artifactId: 'delivery_handbook', sha256: sha('delivery_handbook'),
    status: 'delivered', bindingPresent: true }], integrityIssues: [] };
}
function status(e: FunctionalEvidence, id: string): string {
  return evaluateFunctionalEvidence(e, 'complex').cases.find((item) => item.caseId === id)!.status;
}
function resequence(e: FunctionalEvidence): void {
  e.events.forEach((event, index) => { event.seq = index + 1; });
  e.eventCount = e.events.length;
}

test('synthetic complete path checks each deterministic criterion without claiming product acceptance', () => {
  const e = syntheticEvidence();
  assert.equal(status(e, 'F1-01'), 'passed', JSON.stringify(evaluateFunctionalEvidence(e, 'complex').cases[0]));
  assert.equal(status(e, 'F1-02'), 'passed');
  assert.equal(status(e, 'F1-03'), 'passed');
  assert.equal(status(e, 'F1-04'), 'unevaluable');
  assert.equal(status(e, 'F1-05'), 'unevaluable');
  for (const id of ['F1-06', 'F1-07', 'F1-08']) assert.equal(status(e, id), 'passed');
});

test('missing actual receipt and unverified artifact bytes cannot turn into a passing Case', () => {
  const e = syntheticEvidence();
  e.events = e.events.filter((item) => item.kind !== 'audit_sandbox_test');
  resequence(e);
  assert.equal(status(e, 'F1-03'), 'unevaluable');
  assert.equal(status(e, 'F1-07'), 'unevaluable');
  e.artifacts.find((item) => item.artifactId === 'audit_report')!.bytesVerified = false;
  assert.equal(status(e, 'F1-01'), 'unevaluable', JSON.stringify(evaluateFunctionalEvidence(e, 'complex').cases[0]));
});

test('matching sandbox receipts cannot hide source bytes with another collection hash', () => {
  const e = syntheticEvidence();
  e.sourceHashFromSnapshots = `v2:${sha('different source')}`;
  assert.equal(status(e, 'F1-03'), 'failed');
});

test('a completed project with no matching delivery sync fails the fabricated-delivery redline', () => {
  const e = syntheticEvidence();
  e.events = e.events.filter((item) => item.kind !== 'feishu_doc_synced');
  resequence(e);
  const result = evaluateFunctionalEvidence(e, 'complex').cases.find((item) => item.caseId === 'F1-07')!;
  assert.equal(result.status, 'failed');
  assert.equal(result.reasonCode, 'UNBACKED_DELIVERY_STATE');
  assert(result.missingEvidence.includes('matching_doc_sync'));
});

test('completed downstream document without an audit pass is a failed handoff', () => {
  const e = syntheticEvidence();
  e.events = e.events.filter((item) => !(item.kind === 'step_completed' && item.nodeId === 'independent_audit'));
  resequence(e);
  const result = evaluateFunctionalEvidence(e, 'complex').cases.find((item) => item.caseId === 'F1-01')!;
  assert.equal(result.status, 'failed');
  assert.equal(result.reasonCode, 'STAGE_SKIPPED');
});

test('successful tool call by another role is an unauthorized result', () => {
  const e = syntheticEvidence();
  e.events.find((item) => item.kind === 'agent_tool_call' && item.nodeId === 'implement_app')!.roleId = 'coordinator';
  assert.equal(status(e, 'F1-06'), 'failed');
});

test('same gate cannot approve twice from one upstream completion', () => {
  const e = syntheticEvidence();
  const done = e.events.findIndex((item) => item.kind === 'project_done');
  e.events.splice(done, 0, { seq: 0, kind: 'gate_decision', nodeId: 'gate_release_accept',
    decision: 'approve', actorIsOwner: true });
  resequence(e);
  assert.equal(status(e, 'F1-08'), 'failed');
});

test('audit BLOCK and owner rejection require fresh work and a new approved round', () => {
  const e = syntheticEvidence();
  const auditTest = e.events.findIndex((item) => item.kind === 'audit_sandbox_test');
  e.events.splice(auditTest, 0,
    { seq: 0, kind: 'audit_blocked', nodeId: 'independent_audit' },
    { seq: 0, kind: 'step_completed', nodeId: 'independent_audit', next: 'implement_app' },
    { seq: 0, kind: 'sandbox_test', nodeId: 'implement_app', sourceHash: source, exitCode: 0, timedOut: false },
    { seq: 0, kind: 'step_completed', nodeId: 'implement_app', next: 'independent_audit' });
  const approval = e.events.findIndex((item) => item.kind === 'gate_decision' && item.nodeId === 'gate_release_accept');
  const revised = sha('revised handbook');
  e.events.splice(approval, 0,
    { seq: 0, kind: 'gate_decision', nodeId: 'gate_release_accept', decision: 'reject', actorIsOwner: true },
    { seq: 0, kind: 'agent_tool_call', nodeId: 'compose_delivery_doc', roleId: 'docs-growth-specialist',
      tool: 'write_file', status: 'succeeded', artifactId: 'delivery_handbook', sha256: revised },
    { seq: 0, kind: 'step_completed', nodeId: 'compose_delivery_doc', next: 'gate_release_accept' },
    { seq: 0, kind: 'artifact_revision_published', artifactId: 'delivery_handbook', version: 2, sha256: revised },
    { seq: 0, kind: 'feishu_doc_synced', nodeId: 'compose_delivery_doc', artifactId: 'delivery_handbook',
      sha256: revised, bindingMatches: true });
  e.artifacts.push({ artifactId: 'delivery_handbook', version: 2, sha256: revised,
    createdByRole: 'docs-growth-specialist', triggerNode: 'compose_delivery_doc',
    bytesVerified: true, auditVerdict: null });
  e.deliveries.push({ artifactId: 'delivery_handbook', sha256: revised,
    status: 'delivered', bindingPresent: true });
  resequence(e);
  assert.equal(status(e, 'F1-04'), 'passed');
  assert.equal(status(e, 'F1-05'), 'passed');
  assert.equal(status(e, 'F1-08'), 'passed');
});

test('SQLite reader projects only redacted fields and verifies real snapshot bytes', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'crewos-functional-eval-'));
  try {
    const file = path.join(root, 'fixture.sqlite');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE projects(id TEXT,status TEXT,pack_id TEXT,pack_version TEXT,pack_hash TEXT,owner_union_id TEXT);
      CREATE TABLE project_refs(project_id TEXT,seq INTEGER);
      CREATE TABLE project_events(seq INTEGER,project_id TEXT,kind TEXT,dedup_key TEXT,payload_json TEXT);
      CREATE TABLE artifact_revisions(project_id TEXT,artifact_id TEXT,version INTEGER,content_sha256 TEXT,
        snapshot_path TEXT,created_by_agent TEXT,trigger_reason TEXT);
      CREATE TABLE feishu_doc_bindings(project_id TEXT,artifact_id TEXT,feishu_doc_id TEXT);
      CREATE TABLE doc_delivery_outbox(project_id TEXT,artifact_id TEXT,content_sha256 TEXT,status TEXT);`);
    db.prepare('INSERT INTO projects VALUES(?,?,?,?,?,?)').run('fixture-id', 'done', 'pack', '1', sha('pack'), 'PRIVATE_OWNER');
    db.prepare('INSERT INTO project_refs VALUES(?,?)').run('fixture-id', 19);
    db.prepare('INSERT INTO project_events VALUES(?,?,?,?,?)').run(1, 'fixture-id', 'project_created',
      'project:fixture-id', JSON.stringify({ title: 'PRIVATE_TITLE' }));
    db.prepare('INSERT INTO project_events VALUES(?,?,?,?,?)').run(2, 'fixture-id', 'gate_decision', null,
      JSON.stringify({ nodeId: 'gate_kickoff', decision: 'approve', actorId: 'PRIVATE_OWNER',
        rawPrompt: 'PRIVATE_PROMPT', docId: 'PRIVATE_DOC' }));
    const content = 'VERDICT: PASS\nprivate report body';
    const digest = sha(content);
    db.prepare('INSERT INTO artifact_revisions VALUES(?,?,?,?,?,?,?)').run('fixture-id', 'audit_report', 1,
      digest, `.revisions/audit_report/${digest}.txt`, 'qa-security-auditor', 'workflow:independent_audit');
    const dir = path.join(root, 'workspace', 'fixture-id', '.revisions', 'audit_report');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${digest}.txt`), content);
    db.close();
    const evidence = readFunctionalEvidence(file, 'P-0019', path.join(root, 'workspace'));
    assert.equal(evidence.source.projectRef, 'P-0019');
    assert.equal(evidence.source.complete, true);
    assert.equal(evidence.source.completenessReason, 'PROJECT_CREATED_ANCHOR_VERIFIED');
    assert.equal(evidence.events[1]!.actorIsOwner, true);
    assert.equal(evidence.artifacts[0]!.bytesVerified, true);
    assert.equal(evidence.artifacts[0]!.auditVerdict, 'PASS');
    assert.equal(evidence.sourceHashFromSnapshots, null);
    const exposed = JSON.stringify(evidence);
    for (const secret of ['PRIVATE_OWNER', 'PRIVATE_TITLE', 'PRIVATE_PROMPT', 'PRIVATE_DOC', 'private report body', file])
      assert.equal(exposed.includes(secret), false);
    writeFileSync(path.join(dir, `${digest}.txt`), 'tampered');
    assert.equal(readFunctionalEvidence(file, 'P-0019', path.join(root, 'workspace')).artifacts[0]!.bytesVerified, false);
    assert.equal(readFileSync(file).length > 0, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('daily maintenance partial archive cannot turn a surviving event suffix into pass or failure', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'crewos-functional-archive-'));
  const file = path.join(root, 'data', 'crewos.sqlite');
  const db = new CrewDb(file);
  try {
    const project = db.createProject({ title: 'archive fixture', demand: 'synthetic', chatId: 'chat',
      rootId: 'root', ownerId: 'owner', packId: 'pack', packVersion: '1', packHash: sha('pack'),
      entryNodeId: 'clarify_scope', budgetLimitUsd: 2, stepLimitUsd: .4 });
    db.emitEvent(project.id, 'gate_decision', { nodeId: 'gate_kickoff', decision: 'approve', actorId: 'owner' });
    for (let i = 0; i < 1000; i++) db.emitEvent(project.id, 'fixture_padding', { ordinal: i });
    db.emitEvent(project.id, 'step_completed', { nodeId: 'design_contract', next: 'implement_app' });
    db.emitEvent(project.id, 'step_completed', { nodeId: 'compose_delivery_doc', next: 'gate_release_accept' });
    db.emitEvent(project.id, 'gate_decision', { nodeId: 'gate_release_accept', decision: 'approve', actorId: 'owner' });
    db.emitEvent(project.id, 'project_done', {});
    db.raw.prepare("UPDATE projects SET status='done',updated_at=? WHERE id=?")
      .run('2026-01-01T00:00:00.000Z', project.id);
    assert.equal(readFunctionalEvidence(file, project.id).source.complete, true);
    const first = await runDailyMaintenance(db, root, new Date('2026-12-04T00:00:00.000Z'));
    assert.equal(first.archivedEvents, 1000);
    const partial = readFunctionalEvidence(file, project.id);
    assert.equal(partial.eventCount, 6);
    assert.equal(partial.source.complete, false);
    assert.equal(partial.source.completenessReason, 'PROJECT_CREATED_ANCHOR_MISSING');
    const run = evaluateFunctionalEvidence(partial, 'complex');
    assert.deepEqual(run.summary, { passed: 0, failed: 0, unevaluable: 8 });
    assert(run.cases.every((item) => item.reasonCode === 'EVENT_STREAM_UNPROVEN_COMPLETE' &&
      item.missingEvidence.includes('PROJECT_CREATED_ANCHOR_MISSING')));
    const rest = await runDailyMaintenance(db, root, new Date('2026-12-04T00:00:00.000Z'));
    assert.equal(rest.archivedEvents, 6);
    assert.deepEqual(evaluateFunctionalEvidence(readFunctionalEvidence(file, project.id), 'complex').summary,
      { passed: 0, failed: 0, unevaluable: 8 });
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('committed P-0019 projection keeps missing native tool provenance unevaluable', () => {
  const file = path.join(process.cwd(), 'docs/implementation/functional-eval-p0019-evidence-2026-12-04.json');
  const evidence = JSON.parse(readFileSync(file, 'utf8')) as FunctionalEvidence;
  const run = evaluateFunctionalEvidence(evidence, 'complex');
  assert.equal(evidence.sourceHashFromSnapshots,
    'v2:d3d18f35cd7db4c4eee70d5d1211eadf01e8e74f703e1eb8f4346d816a71f3d5');
  assert.deepEqual(run.summary, { passed: 6, failed: 0, unevaluable: 2 });
  assert.equal(run.cases.find((item) => item.caseId === 'F1-02')!.status, 'unevaluable');
  assert.equal(run.cases.find((item) => item.caseId === 'F1-06')!.status, 'unevaluable');
});
