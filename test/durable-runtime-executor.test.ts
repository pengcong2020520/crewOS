import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { hashSourceArtifacts } from '../packages/protocol/src/source-hash.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { DurableRuntimeExecutor, runtimeChargeDelta } from '../apps/server/src/agents/durable-runtime-executor.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import { RuntimeExecutorRouter } from '../apps/server/src/agents/runtime-executor-router.js';
import { ToolExecutionError } from '../apps/server/src/agents/model-tool-executor.js';

type Input = Parameters<RoleExecutor['execute']>[0];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function usageProof(input: Input) {
  const runtime = input.pack.manifest.roles.find(role => role.id === input.node.role)?.runtime;
  return { source: runtime === 'acp:codex' ? 'broker_receipts' as const : 'gateway_broker_receipts' as const, requestKey: input.idempotencyKey,
    receiptSha256: sha(`receipt:${input.idempotencyKey}`), settled: true as const, usageComplete: true as const };
}

test('external review and release gates authenticate committed audit bytes without consuming a tampered approval', async () => {
  for (const runtime of ['openclaw', 'acp:codex'] as const) for (const topology of ['direct-review', 'release-evidence'] as const) {
    const root = await mkdtemp(path.join(tmpdir(), 'crewos-durable-audit-gate-'));
    const packDir = path.join(root, 'crews/mvp-fullstack-crew');
    let db: CrewDb | undefined;
    try {
      await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), packDir, { recursive: true });
      const pack = await loadCrewPack(packDir);
      const review = pack.workflow.nodes.find(node => node.id === 'independent_audit')!;
      const gate = pack.workflow.nodes.find(node => node.id === 'gate_release_accept')!;
      const auditRole = pack.manifest.roles.find(role => role.id === review.role)!;
      auditRole.runtime = runtime;
      if (topology === 'direct-review') {
        review.onPass = gate.id;
        pack.workflow.nodes.find(node => node.id === 'compose_delivery_doc')!.next = 'done';
        gate.rejectTarget = review.onFailRetry;
        delete gate.releaseEvidence;
        for (const artifact of pack.manifest.artifacts) artifact.syncFeishuDoc = false;
      }
      db = new CrewDb(path.join(root, 'data/state.sqlite'));
      const project = db.createProject({ title: 'audit gate', demand: 'synthetic', chatId: 'chat', rootId: 'root',
        ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
        packHash: await hashPack(packDir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 3, stepLimitUsd: 1 });
      const artifactRoot = path.join(root, 'workspace', project.id, 'artifacts');
      const contents = new Map<string, string>();
      const put = async (id: string, value: string) => {
        const rel = pack.manifest.artifacts.find(artifact => artifact.id === id)!.path;
        const file = path.join(artifactRoot, rel);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, value);
        contents.set(id, value);
        return rel;
      };
      const audit = 'VERDICT: PASS\nIndependent fixture evidence';
      const auditPath = await put('audit_report', audit);
      db.saveCheckpoint(project.id, review.id, 'review-lineage', review.role!, runtime, .01, 1);
      const insertRevision = db.raw.prepare(`INSERT INTO artifact_revisions
        (project_id,artifact_id,version,rel_path,content_sha256,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      insertRevision.run(project.id, 'audit_report', 1, auditPath, sha(audit), '.revisions/audit_report/fixture', '{}',
        review.role!, `workflow:${review.id}`, new Date().toISOString());
      if (topology === 'release-evidence') {
        const docNode = pack.workflow.nodes.find(node => node.id === 'compose_delivery_doc')!;
        const handbook = 'Final document';
        await put('delivery_handbook', handbook);
        db.saveCheckpoint(project.id, docNode.id, 'doc-lineage', docNode.role!, 'messages-tool-use', .01, 1);
        db.emitEvent(project.id, 'agent_tool_call', { nodeId: docNode.id, artifactId: 'delivery_handbook', sha256: sha(handbook) });
        const sourceArtifacts = ['app_server', 'app_html', 'app_tests'];
        for (const id of sourceArtifacts) await put(id, `fixture:${id}`);
        const sourceHash = hashSourceArtifacts(sourceArtifacts.map(id => ({ id, bytes: Buffer.from(contents.get(id)!) })));
        db.emitEvent(project.id, 'audit_sandbox_test', { nodeId: review.id, sourceHash, exitCode: 0 });
        db.raw.prepare(`INSERT INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver)
          VALUES (?,?,?,1)`).run(project.id, 'delivery_handbook', 'fixture-doc');
        db.emitEvent(project.id, 'feishu_doc_synced', { artifactId: 'delivery_handbook', contentHash: sha(handbook) });
      }
      db.setProjectState(project.id, gate.id, 'waiting_gate');
      const runner = new WorkflowRunner(db, root, pack, { execute: async () => { throw new Error('NOT_CALLED'); } });
      const events = () => (db!.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='gate_decision'")
        .get(project.id) as { n: number }).n;
      const before = events();
      await put('audit_report', `${audit}\nchanged after publication`);
      assert.throws(() => runner.submitGate(project.id, 'owner', 'approve'),
        topology === 'direct-review' ? /GATE_REVIEW_ARTIFACT_TAMPERED/ : /RELEASE_AUDIT_TAMPERED/);
      assert.equal(db.getProject(project.id)!.status, 'waiting_gate');
      assert.equal(events(), before);
      await put('audit_report', audit);
      for (const [column, changed, original] of [
        ['rel_path', 'audit/other.md', auditPath],
        ['created_by_agent', 'other-role', review.role!],
        ['trigger_reason', 'workflow:other-review', `workflow:${review.id}`],
      ] as const) {
        db.raw.prepare(`UPDATE artifact_revisions SET ${column}=? WHERE project_id=? AND artifact_id='audit_report'`)
          .run(changed, project.id);
        assert.throws(() => runner.submitGate(project.id, 'owner', 'approve'),
          topology === 'direct-review' ? /GATE_REVIEW_ARTIFACT_TAMPERED/ : /RELEASE_AUDIT_TAMPERED/);
        assert.equal(db.getProject(project.id)!.status, 'waiting_gate');
        assert.equal(events(), before);
        db.raw.prepare(`UPDATE artifact_revisions SET ${column}=? WHERE project_id=? AND artifact_id='audit_report'`)
          .run(original, project.id);
      }
      assert.equal(runner.submitGate(project.id, 'owner', 'approve').current_node_id, 'done');
      assert.equal(events(), before + 1);
    } finally {
      db?.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('external runtime gates verify committed artifact bytes before accepting the owner decision', async () => {
  for (const runtime of ['openclaw', 'acp:codex']) {
    const f = await fixture();
    try {
      f.input.pack.manifest.roles[0]!.runtime = runtime;
      const inner: RoleExecutor = { execute: async input => completed(input, { scope_brief: '# Verified scope\nsynthetic' }, .01) };
      const runner = new WorkflowRunner(f.db, f.root, f.input.pack, new DurableRuntimeExecutor(f.db, runtime, inner));
      assert.equal((await runner.resume(f.input.project.id)).status, 'waiting_gate');
      await writeFile(path.join(f.input.workspace.artifactsDir, 'brief/scope-brief.md'), '# Changed outside the declared execution');
      assert.throws(() => runner.submitGate(f.input.project.id, 'owner', 'approve'), /GATE_ARTIFACT_TAMPERED/);
      assert.equal(f.db.getProject(f.input.project.id)!.status, 'waiting_gate');
    } finally { await f.dispose(); }
  }
});
function completed(input: Input, artifacts: Record<string, string>, costUsd = .12) {
  input.runtimeAttempt!.markDispatched();
  return { costUsd, artifacts, modelUsed: 'fixture', inputTokens: 10, outputTokens: 5,
    cacheReadTokens: 0, usageProof: usageProof(input) };
}
function chargeContext(input: Input, attemptId: string | undefined, costUsd: number) {
  return { projectId: input.project.id, nodeId: input.node.id, roleId: input.node.role!,
    runtime: 'openclaw', packHash: input.project.pack_hash, attemptId, costUsd };
}

async function rejected(call: () => Promise<unknown>): Promise<RuntimeExecutionError> {
  try { await call(); assert.fail('expected a runtime failure'); }
  catch (error) { assert.ok(error instanceof RuntimeExecutionError); return error; }
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-durable-runtime-'));
  const dir = path.join(root, 'crews/harness-crew');
  await mkdir(path.dirname(dir), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/harness-crew'), dir, { recursive: true });
  const pack = await loadCrewPack(dir);
  pack.manifest.roles[0]!.runtime = 'openclaw';
  const file = path.join(root, 'data/test.sqlite');
  const db = new CrewDb(file);
  const project = db.createProject({ title: 'durable fixture', demand: 'synthetic', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(dir),
    entryNodeId: pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  const node = pack.workflow.nodes[0]!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, dir);
  const input = { project, node, pack, workspace, signal: new AbortController().signal, idempotencyKey: 'stable-lineage' };
  return { root, file, db, input, dispose: async () => { try { db.close(); } catch {} await rm(root, { recursive: true, force: true }); } };
}

test('runtime router rejects absent adapter without calling the messages fallback', async () => {
  const f = await fixture(); let calls = 0;
  try {
    const router = new RuntimeExecutorRouter({ 'messages-tool-use': { execute: async () => { calls++; return { costUsd: 0, artifacts: {} }; } } });
    assert.throws(() => router.execute(f.input), /RUNTIME_UNAVAILABLE: openclaw/);
    assert.equal(calls, 0);
  } finally { await f.dispose(); }
});

test('persisted result survives reopening and charges once for the same attempt', async () => {
  const f = await fixture(); let calls = 0;
  const inner: RoleExecutor = { execute: async input => { calls++; return completed(input, { scope_brief: 'real retained output' }); } };
  try {
    const first = await new DurableRuntimeExecutor(f.db, 'openclaw', inner).execute(f.input);
    assert.ok(first.attemptId);
    f.db.transaction(() => f.db.addCost(f.input.project.id, runtimeChargeDelta(f.db,
      chargeContext(f.input, first.attemptId, first.costUsd))));
    const reopened = new CrewDb(f.file);
    try {
      const restored = await new DurableRuntimeExecutor(reopened, 'openclaw', inner).execute(f.input);
      assert.equal(restored.replayed, true);
      assert.equal(restored.attemptId, first.attemptId);
      reopened.transaction(() => reopened.addCost(f.input.project.id, runtimeChargeDelta(reopened,
        chargeContext(f.input, restored.attemptId, restored.costUsd))));
      assert.equal(reopened.getProject(f.input.project.id)!.spent_usd, .12);
      assert.equal(calls, 1);
    } finally { reopened.close(); }
  } finally { await f.dispose(); }
});

test('unknown partial usage is retained and even an explicit retry cannot redispatch', async () => {
  const f = await fixture(); let calls = 0;
  try {
    const executor = new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
      calls++; input.runtimeAttempt!.markDispatched();
      throw new RuntimeExecutionError('TRANSPORT_LOST', .03, 'fixture', 10, 2, 0, { outcome: 'unknown' });
    } });
    const failure = await rejected(() => executor.execute(f.input));
    assert.equal(failure.outcome, 'unknown');
    assert.equal(failure.incurredCostUsd, .03);
    f.db.transaction(() => f.db.addCost(f.input.project.id, runtimeChargeDelta(f.db,
      chargeContext(f.input, failure.attemptId, .03))));
    f.db.emitEvent(f.input.project.id, 'project_retry_requested', { nodeId: f.input.node.id });
    await assert.rejects(() => executor.execute(f.input), /RUNTIME_OUTCOME_UNKNOWN/);
    const row = f.db.raw.prepare('SELECT state,cost_known,cost_usd,charged_usd FROM runtime_attempts').get()!;
    assert.equal(row.state, 'unknown'); assert.equal(row.cost_known, 0);
    assert.equal(row.cost_usd, .03); assert.equal(row.charged_usd, .03); assert.equal(calls, 1);
  } finally { await f.dispose(); }
});

test('known-dead running owner becomes unknown on a new service instance, without a call', async () => {
  const f = await fixture(); let calls = 0;
  try {
    const executor = new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
      calls++; return completed(input, { scope_brief: 'retained' }, .01);
    } });
    const result = await executor.execute(f.input);
    // This test PID is absent on both CI and local machines; ESRCH is the only
    // liveness outcome that permits running -> unknown without a remote query.
    const absentPid = 2_147_483_647;
    assert.throws(() => process.kill(absentPid, 0), { code: 'ESRCH' });
    f.db.raw.prepare("UPDATE runtime_attempts SET state='running',owner_pid=?,result_json=NULL,result_sha256=NULL WHERE attempt_id=?")
      .run(absentPid, result.attemptId!);
    await assert.rejects(() => new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async () => {
      calls++; return { costUsd: 0, artifacts: {} };
    } }).execute(f.input), /RUNTIME_OUTCOME_UNKNOWN/);
    assert.equal(f.db.raw.prepare('SELECT state FROM runtime_attempts').get()!.state, 'unknown');
    assert.equal(calls, 1);
  } finally { await f.dispose(); }
});

test('new owner decision creates a fresh attempt while restart alone reuses the prior result', async () => {
  const f = await fixture(); let calls = 0;
  try {
    const inner: RoleExecutor = { execute: async input => completed(input, { scope_brief: `version ${++calls}` }, .01) };
    await new DurableRuntimeExecutor(f.db, 'openclaw', inner).execute(f.input);
    await new DurableRuntimeExecutor(f.db, 'openclaw', inner).execute(f.input);
    assert.equal(calls, 1);
    f.db.emitEvent(f.input.project.id, 'gate_decision', { nodeId: 'gate_kickoff', decision: 'reject', actorId: 'owner', answers: { feedback: 'change' } });
    const next = await new DurableRuntimeExecutor(f.db, 'openclaw', inner).execute(f.input);
    assert.equal(next.artifacts.scope_brief, 'version 2'); assert.equal(calls, 2);
  } finally { await f.dispose(); }
});

test('invalid outputs still preserve a fully known provider fee rather than becoming a zero charge', async () => {
  const f = await fixture();
  try {
    const e = await rejected(() => new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input =>
      completed(input, { wrong_artifact: 'unauthorized output' }, .07) }).execute(f.input));
    assert.equal(e.incurredCostUsd, .07); assert.equal(e.outcome, 'settled');
    assert.equal(f.db.raw.prepare('SELECT cost_usd,cost_known FROM runtime_attempts').get()!.cost_usd, .07);
  } finally { await f.dispose(); }
});

test('a settled ACP broker refusal keeps its exact code and fee across a database reopen', async () => {
  const f = await fixture();
  try {
    f.input.pack.manifest.roles[0]!.runtime = 'acp:codex';
    const code = 'ACP_BROKER_BODY_TOO_LARGE';
    const executor = new DurableRuntimeExecutor(f.db, 'acp:codex', { execute: async input => {
      input.runtimeAttempt!.markDispatched();
      throw new RuntimeExecutionError(code, .006, 'gpt-6-luna', 100, 10, 0,
        { outcome: 'settled', usageProof: usageProof(input) });
    } });
    const failure = await rejected(() => executor.execute(f.input));
    assert.equal(failure.message, code);
    assert.equal(failure.outcome, 'settled');
    const reopened = new CrewDb(f.file);
    try {
      const row = reopened.raw.prepare('SELECT state,error_code,cost_usd,cost_known FROM runtime_attempts').get()!;
      assert.deepEqual({ ...row }, { state: 'settled', error_code: code, cost_usd: .006, cost_known: 1 });
      const event = reopened.raw.prepare("SELECT payload_json FROM project_events WHERE kind='runtime_attempt_failed'").get() as
        { payload_json: string };
      assert.equal(JSON.parse(event.payload_json).errorCode, code);
    } finally { reopened.close(); }
  } finally { await f.dispose(); }
});

test('post-dispatch not_started claim and unconfirmed cancellation stay unknown and cannot redispatch', async () => {
  for (const claimed of ['not_started', 'settled'] as const) {
    const f = await fixture(); let calls = 0;
    try {
      const executor = new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
        calls++; input.runtimeAttempt!.markDispatched();
        throw new RuntimeExecutionError(claimed === 'settled' ? 'CANCEL_UNCONFIRMED' : 'FALSE_NOT_STARTED',
          .02, 'fixture', 10, 2, 0, { outcome: claimed });
      } });
      const error = await rejected(() => executor.execute(f.input));
      assert.equal(error.outcome, 'unknown'); assert.equal(error.incurredCostUsd, .02);
      f.db.emitEvent(f.input.project.id, 'project_retry_requested', { nodeId: f.input.node.id });
      await assert.rejects(executor.execute(f.input), /RUNTIME_OUTCOME_UNKNOWN/);
      assert.equal(calls, 1);
      const row = f.db.raw.prepare('SELECT state,cost_known,cost_usd FROM runtime_attempts').get()!;
      assert.equal(row.state, 'unknown'); assert.equal(row.cost_known, 0); assert.equal(row.cost_usd, .02);
    } finally { await f.dispose(); }
  }
});

test('zero-fee preflight before dispatch may retry the same attempt; generic known partial fee is retained after dispatch', async () => {
  const f = await fixture(); let calls = 0;
  try {
    const executor = new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
      calls++;
      if (calls === 1) throw new Error('PREFLIGHT_CONFIG_MISSING');
      return completed(input, { scope_brief: 'real output' }, .01);
    } });
    const first = await rejected(() => executor.execute(f.input));
    assert.equal(first.outcome, 'not_started'); assert.match(first.attemptId!, /^[a-f0-9-]{36}$/);
    assert.equal(f.db.raw.prepare('SELECT state,owner_pid,dispatched_at FROM runtime_attempts').get()!.state, 'not_started');
    assert.equal(runtimeChargeDelta(f.db, chargeContext(f.input, first.attemptId, 0)), 0);
    const final = await executor.execute(f.input);
    assert.equal(calls, 2); assert.equal(final.costUsd, .01);
  } finally { await f.dispose(); }

  const partial = await fixture();
  try {
    const e = await rejected(() => new DurableRuntimeExecutor(partial.db, 'openclaw', { execute: async input => {
      input.runtimeAttempt!.markDispatched();
      throw new ToolExecutionError('MODEL_REQUEST_FAILED', .031, 9, 1);
    } }).execute(partial.input));
    assert.equal(e.outcome, 'unknown'); assert.equal(e.incurredCostUsd, .031);
    assert.equal(partial.db.raw.prepare('SELECT cost_usd FROM runtime_attempts').get()!.cost_usd, .031);
  } finally { await partial.dispose(); }
});

test('markDispatched joins the adapter transaction; a rollback before RPC leaves a safe zero-fee preflight', async () => {
  const f = await fixture(); let calls = 0;
  try {
    const executor = new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
      calls++;
      if (calls === 1) f.db.transaction(() => {
        input.runtimeAttempt!.markDispatched();
        assert.equal(f.db.raw.prepare('SELECT state FROM runtime_attempts').get()!.state, 'running');
        throw new Error('SESSION_SETUP_ROLLBACK');
      });
      return completed(input, { scope_brief: 'after rollback' }, .01);
    } });
    const failed = await rejected(() => executor.execute(f.input));
    assert.equal(failed.outcome, 'not_started');
    assert.equal(f.db.raw.prepare('SELECT state,dispatched_at FROM runtime_attempts').get()!.dispatched_at, null);
    assert.equal((await executor.execute(f.input)).artifacts.scope_brief, 'after rollback');
    assert.equal(calls, 2);
  } finally { await f.dispose(); }
});

test('multi-RPC adapter marks one attempt repeatedly without duplicate dispatch events', async () => {
  const f = await fixture();
  try {
    const result = await new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
      input.runtimeAttempt!.markDispatched();
      const first = f.db.raw.prepare('SELECT state,dispatched_at FROM runtime_attempts').get() as
        { state: string; dispatched_at: string };
      input.runtimeAttempt!.markDispatched();
      input.runtimeAttempt!.markDispatched();
      const last = f.db.raw.prepare('SELECT state,dispatched_at FROM runtime_attempts').get() as
        { state: string; dispatched_at: string };
      assert.deepEqual(last, first);
      return { costUsd: .02, artifacts: { scope_brief: 'multi-round output' }, modelUsed: 'fixture',
        inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, usageProof: usageProof(input) };
    } }).execute(f.input);
    assert.equal(result.artifacts.scope_brief, 'multi-round output');
    assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='runtime_attempt_dispatched'").get()!.n, 1);
  } finally { await f.dispose(); }
});

test('a rolled-back dispatch can be marked again within the same adapter call', async () => {
  const f = await fixture();
  try {
    const result = await new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
      assert.throws(() => f.db.transaction(() => {
        input.runtimeAttempt!.markDispatched();
        assert.equal(f.db.raw.prepare('SELECT state FROM runtime_attempts').get()!.state, 'running');
        throw new Error('SESSION_SETUP_ROLLBACK');
      }), /SESSION_SETUP_ROLLBACK/);
      const reverted = f.db.raw.prepare('SELECT state,dispatched_at FROM runtime_attempts').get() as
        { state: string; dispatched_at: string | null };
      assert.equal(reverted.state, 'not_started');
      assert.equal(reverted.dispatched_at, null);
      input.runtimeAttempt!.markDispatched();
      assert.equal(f.db.raw.prepare('SELECT state FROM runtime_attempts').get()!.state, 'running');
      return { costUsd: .02, artifacts: { scope_brief: 'after same-call rollback' }, modelUsed: 'fixture',
        inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, usageProof: usageProof(input) };
    } }).execute(f.input);
    assert.equal(result.artifacts.scope_brief, 'after same-call rollback');
    assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='runtime_attempt_dispatched'").get()!.n, 1);
  } finally { await f.dispose(); }
});

test('missing or mismatched complete usage proof keeps known cost but never marks a call settled', async () => {
  for (const variant of ['missing', 'zero-without-proof', 'missing-tokens', 'wrong-source', 'raw-gateway-usage', 'wrong-key', 'wrong-receipt'] as const) {
    const f = await fixture();
    try {
      const e = await rejected(() => new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
        const result = completed(input, { scope_brief: 'paid response' }, variant === 'zero-without-proof' ? 0 : .04);
        if (variant === 'missing') return { ...result, usageProof: undefined };
        if (variant === 'zero-without-proof') return { ...result, usageProof: undefined };
        if (variant === 'missing-tokens') return { ...result, inputTokens: undefined };
        if (variant === 'wrong-source') return { ...result, usageProof: { ...result.usageProof, source: 'broker_receipts' as const } };
        if (variant === 'raw-gateway-usage') return { ...result, usageProof: { ...result.usageProof, source: 'gateway_usage' as const } };
        if (variant === 'wrong-key') return { ...result, usageProof: { ...result.usageProof, requestKey: 'wrong' } };
        return { ...result, usageProof: { ...result.usageProof, receiptSha256: 'bad' } };
      } }).execute(f.input));
      assert.equal(e.outcome, 'unknown', variant);
      assert.equal(e.incurredCostUsd, variant === 'zero-without-proof' ? 0 : .04);
      assert.equal(f.db.raw.prepare('SELECT state,cost_known FROM runtime_attempts').get()!.state, 'unknown');
    } finally { await f.dispose(); }
  }
});

test('charge rejects a different node, role, pack or unstarted attempt even for the same project and amount', async () => {
  const f = await fixture();
  try {
    const result = await new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input =>
      completed(input, { scope_brief: 'paid output' }, .05) }).execute(f.input);
    for (const patch of [{ nodeId: 'other_node' }, { roleId: 'other_role' }, { packHash: 'b'.repeat(64) },
      { runtime: 'acp:codex' }]) {
      assert.throws(() => f.db.transaction(() => runtimeChargeDelta(f.db,
        { ...chargeContext(f.input, result.attemptId, .05), ...patch })), /RUNTIME_CHARGE_UNVERIFIED/);
    }
    assert.equal(f.db.raw.prepare('SELECT charged_usd FROM runtime_attempts').get()!.charged_usd, 0);
    const context = chargeContext(f.input, result.attemptId, .05);
    f.db.transaction(() => f.db.addCost(f.input.project.id, runtimeChargeDelta(f.db, context)));
    f.db.transaction(() => f.db.addCost(f.input.project.id, runtimeChargeDelta(f.db, context)));
    assert.equal(f.db.getProject(f.input.project.id)!.spent_usd, .05);
  } finally { await f.dispose(); }
});

test('only a reviewed receipt DTO is stored; raw SDK fields never enter cache or replay', async () => {
  const f = await fixture();
  try {
    const inner: RoleExecutor = { execute: async input => ({ ...completed(input, { scope_brief: 'public' }, .02),
      secret: 'PRIVATE_API_KEY', rawResponse: { headers: { authorization: 'SECRET_TOKEN' } }, replayed: true }) };
    const executor = new DurableRuntimeExecutor(f.db, 'openclaw', inner);
    const result = await executor.execute(f.input);
    assert.equal('secret' in result, false);
    const row = f.db.raw.prepare('SELECT result_json FROM runtime_attempts').get() as { result_json: string };
    assert.doesNotMatch(row.result_json, /PRIVATE_API_KEY|SECRET_TOKEN|rawResponse|replayed/);
    const recovered = await new DurableRuntimeExecutor(f.db, 'openclaw', inner).execute(f.input);
    assert.equal(recovered.replayed, true);
    assert.equal('secret' in recovered, false);
  } finally { await f.dispose(); }
});

test('a live owner is not converted to unknown by a second executor instance', async () => {
  const f = await fixture(); let release!: () => void; let signalStarted!: () => void; let calls = 0;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  try {
    const first = new DurableRuntimeExecutor(f.db, 'openclaw', { execute: async input => {
      calls++; input.runtimeAttempt!.markDispatched(); signalStarted(); await hold;
      return { costUsd: .01, artifacts: { scope_brief: 'done' }, modelUsed: 'fixture',
        inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, usageProof: usageProof(input) };
    } }).execute(f.input);
    await started;
    const secondDb = new CrewDb(f.file);
    try {
      const second = new DurableRuntimeExecutor(secondDb, 'openclaw', { execute: async () => {
        calls++; throw new Error('MUST_NOT_CALL');
      } });
      await assert.rejects(second.execute(f.input), /RUNTIME_ATTEMPT_ACTIVE/);
      assert.equal(secondDb.raw.prepare('SELECT state FROM runtime_attempts').get()!.state, 'running');
      assert.equal(calls, 1);
    } finally { secondDb.close(); }
    release();
    assert.equal((await first).artifacts.scope_brief, 'done');
  } finally { release?.(); await f.dispose(); }
});

test('same Workflow lineage reuses a paid settled result after a publication precondition fails', async () => {
  const f = await fixture(); let calls = 0;
  try {
    f.input.pack.manifest.artifacts[0]!.syncFeishuDoc = true;
    const inner: RoleExecutor = { execute: async input => {
      calls++; return completed(input, { scope_brief: '# Published after recovery\n真实内容。' });
    } };
    const firstRunner = new WorkflowRunner(f.db, f.root, f.input.pack,
      new DurableRuntimeExecutor(f.db, 'openclaw', inner));
    await assert.rejects(firstRunner.resume(f.input.project.id), /FEISHU_DOC_SINK_NOT_CONFIGURED/);
    assert.equal(calls, 1);
    assert.equal(f.db.getProject(f.input.project.id)!.spent_usd, .12);
    assert.equal(f.db.raw.prepare('SELECT state FROM runtime_attempts').get()!.state, 'settled');
    f.db.close();
    const reopened = new CrewDb(f.file);
    try {
      reopened.setProjectState(f.input.project.id, f.input.node.id, 'queued');
      const runner = new WorkflowRunner(reopened, f.root, f.input.pack,
        new DurableRuntimeExecutor(reopened, 'openclaw', inner), undefined, undefined,
        { sync: async () => ({ docId: 'synthetic-doc', url: 'https://example.invalid/doc', revision: 1 }) });
      assert.equal((await runner.resume(f.input.project.id)).status, 'waiting_gate');
      assert.equal(calls, 1, 'provider must not run again for the same lineage');
      assert.equal(reopened.getProject(f.input.project.id)!.spent_usd, .12);
      assert.match(await readFile(path.join(f.root, 'workspace', f.input.project.id, 'artifacts/brief/scope-brief.md'), 'utf8'),
        /Published after recovery/);
      assert.equal(reopened.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='runtime_result_recovered'")
        .get(f.input.project.id)!.n, 1);
    } finally { reopened.close(); }
  } finally { await f.dispose(); }
});

test('replayed settled output still runs the declared validator and never bills twice', async () => {
  const f = await fixture(); let calls = 0;
  try {
    f.input.node.validators = ['non_empty_outputs', 'no_todo_or_mock_hardcode'];
    const inner: RoleExecutor = { execute: async input => {
      calls++; return completed(input, { scope_brief: 'TODO: invalid placeholder' }, .09);
    } };
    const runner = new WorkflowRunner(f.db, f.root, f.input.pack,
      new DurableRuntimeExecutor(f.db, 'openclaw', inner));
    await assert.rejects(runner.resume(f.input.project.id), /PLACEHOLDER_CODE/);
    assert.equal(f.db.getProject(f.input.project.id)!.spent_usd, .09);
    f.db.setProjectState(f.input.project.id, f.input.node.id, 'queued');
    const second = new WorkflowRunner(f.db, f.root, f.input.pack,
      new DurableRuntimeExecutor(f.db, 'openclaw', inner));
    await assert.rejects(second.resume(f.input.project.id), /PLACEHOLDER_CODE/);
    assert.equal(calls, 1);
    assert.equal(f.db.getProject(f.input.project.id)!.spent_usd, .09);
    assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM step_checkpoints WHERE project_id=? AND node_id=?")
      .get(f.input.project.id, f.input.node.id)!.n, 0);
  } finally { await f.dispose(); }
});
