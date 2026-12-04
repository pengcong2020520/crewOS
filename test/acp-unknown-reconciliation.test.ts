import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { DurableRuntimeExecutor } from '../apps/server/src/agents/durable-runtime-executor.js';
import { readProjectBillingSnapshot, readUnsettledRuntimeBilling } from '../apps/server/src/web/project-billing.js';
import { acpSupplierSessionId, applyAcpUnknownReconciliation, inspectAcpUnknownReconciliation,
  isAcpUnknownReconciled, type AcpReconciliationInput } from '../apps/server/src/ops/acp-unknown-reconciliation.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';

const sha = (text: Buffer | string) => createHash('sha256').update(text).digest('hex');
const execFileAsync = promisify(execFile);
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-acp-reconcile-'));
  const packDir = path.join(root, 'crews/harness-crew');
  await mkdir(path.dirname(packDir), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/harness-crew'), packDir, { recursive: true });
  const pack = await loadCrewPack(packDir);
  pack.manifest.roles[0]!.runtime = 'acp:codex';
  const dbFile = path.join(root, 'data/state.sqlite');
  const db = new CrewDb(dbFile);
  const project = db.createProject({ title: 'synthetic ACP unknown', demand: 'synthetic', chatId: randomUUID(),
    rootId: randomUUID(), ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(packDir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  const node = pack.workflow.nodes[0]!;
  const attemptId = randomUUID(), requestKey = sha('fixed-intent');
  const knownCost = .00150667, inputTokens = 11, outputTokens = 117, cacheReadTokens = 9;
  const dispatched = new Date(Date.now() - 300_000).toISOString();
  db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,
    request_key,intent_epoch,owner_instance_id,owner_pid,state,dispatched_at,error_code,cost_usd,charged_usd,
    cost_known,input_tokens,output_tokens,cache_read_tokens,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,'unknown',?,'ACP_TIME_LIMIT',?,?,?,?,?,?,?,?)`).run(
    attemptId, project.id, node.id, node.role!, 'acp:codex', project.pack_hash, requestKey, 0,
    'old-instance', 999999, dispatched, knownCost, knownCost, 0, inputTokens, outputTokens,
    cacheReadTokens, dispatched, dispatched);
  db.setProjectState(project.id, node.id, 'failed', 'ACP_TIME_LIMIT');
  db.addCost(project.id, knownCost);
  db.emitEvent(project.id, 'runtime_attempt_unknown', { attemptId, nodeId: node.id, outcome: 'unknown' });
  db.emitEvent(project.id, 'agent_execution_failed', { attemptId, nodeId: node.id, roleId: node.role,
    costUsd: knownCost, inputTokens, outputTokens, cacheReadTokens });
  const row = db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(attemptId) as
    { attempt_id: string; request_key: string };
  const session = acpSupplierSessionId(row);
  const receipts = [
    { ordinal: 1, cost: .001, input: 10, output: 10, cacheRead: 4 },
    { ordinal: 2, cost: .00050667, input: 10, output: 107, cacheRead: 5 },
    { ordinal: 3, cost: 0, input: 0, output: 0, cacheRead: 0 },
  ].flatMap(({ ordinal, cost, input, output, cacheRead }) => {
    const base = { requestId: `00000000-0000-0000-0000-${String(ordinal).padStart(12, '0')}`, ordinal,
      provider: 'opencode-go', model: 'gpt-6-luna', inputTokenSemantics: 'provider-inclusive-input' };
    return [{ ...base, status: 'started' }, ordinal === 3
      ? { ...base, status: 'unknown', errorCode: 'ACP_BROKER_REQUEST_INTERRUPTED' }
      : { ...base, status: 'completed', costUsd: cost, inputTokens: input, outputTokens: output,
        cacheReadTokens: cacheRead, usageComplete: true, usageSource: 'vendor_list_cost' }];
  });
  const receiptPath = path.join(root, 'workspace', project.id, 'roles', node.role!, 'scratch',
    '.acp-attempts', session, 'receipts.jsonl');
  await mkdir(path.dirname(receiptPath), { recursive: true });
  await writeFile(receiptPath, receipts.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  await chmod(receiptPath, 0o600);
  const evidenceDir = path.join(root, 'private');
  await mkdir(evidenceDir, { mode: 0o700 });
  const now = Date.now();
  const supplier = (id: string, outcome: 'succeeded' | 'cancelled', startedAt: number, finishedAt: number,
    cost: number, rawInput: number, cacheWrite: number, cacheRead: number, output: number) => ({ event: {
    id, requestID: id, sessionID: session, startedAt, finishedAt, outcome,
    ...(outcome === 'cancelled' ? { errorCode: 'inference_failed' } : {}), statusCode: 200, cost,
    inputTokens: rawInput, outputTokens: output, reasoningTokens: 1, cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite, model: 'gpt-6-luna', provider: 'opencode', product: 'go',
    path: '/inference/go/openai/v1/responses', protocol: 'openai-responses', method: 'POST',
    stream: true, userAgent: 'CrewOS-ACP/0.2.0',
    requestHeaders: { 'x-opencode-session': session, 'user-agent': 'CrewOS-ACP/0.2.0' }, attemptCount: 1,
  } });
  const anchor = supplier(randomUUID(), 'succeeded', now - 20_000, now - 18_000,
    .00050667, 3, 2, 5, 107);
  const final = supplier(randomUUID(), 'cancelled', now - 6_000, now - 1_000,
    .00047561, 3, 2, 7, 140);
  const anchorJsonPath = path.join(evidenceDir, 'anchor.json');
  const finalJsonPath = path.join(evidenceDir, 'final.json');
  await writeFile(anchorJsonPath, JSON.stringify(anchor), { mode: 0o600 });
  await writeFile(finalJsonPath, JSON.stringify(final), { mode: 0o600 });
  await chmod(anchorJsonPath, 0o600); await chmod(finalJsonPath, 0o600);
  const observation = { source: 'OpenCode Console official UI Download JSON',
    filtered_url: `https://opencode.ai/console/wrk_01TEST/activity/logs?session=${session}`,
    observed_request_count: 3,
    observed_order: 'newest first; final request last; no newer request in filtered view',
    anchor: { request_id: anchor.event.requestID, json_sha256: sha(JSON.stringify(anchor)),
      cost_usd: anchor.event.cost, output_tokens: anchor.event.outputTokens,
      cache_read_tokens: anchor.event.cacheReadTokens },
    terminal: { request_id: final.event.requestID, json_sha256: sha(JSON.stringify(final)),
      cost_usd: final.event.cost, outcome: 'cancelled', error_code: 'inference_failed' },
    evidence_limit: 'UI count/order is operator observation, not a signed supplier list',
  };
  const observationPath = path.join(evidenceDir, 'observation.json');
  await writeFile(observationPath, JSON.stringify(observation), { mode: 0o600 });
  await chmod(observationPath, 0o600);
  const input: AcpReconciliationInput = { attemptId, workspaceRoot: path.join(root, 'workspace'),
    anchorJsonPath, finalJsonPath, observationPath, attestedSessionCount: 3, attestedBy: 'local-operator' };
  const dispose = async () => { db.close(); await rm(root, { recursive: true, force: true }); };
  return { root, db, dbFile, pack, packDir, project, node, attemptId, input, anchor, final, observation,
    receiptPath, knownCost, dispose };
}

test('manual ACP reconciliation records supplier delta once, preserves unknown evidence and permits a fresh owner retry', async () => {
  const f = await fixture();
  try {
    const runner = new WorkflowRunner(f.db, f.root, f.pack, { execute: async () => { throw new Error('unused'); } });
    assert.throws(() => runner.retryFailed(f.project.id, 'owner'), /RETRY_RUNTIME_UNSETTLED/);
    const beforeAttempt = f.db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(f.attemptId);
    const beforeReceipts = await readFile(f.receiptPath);
    const plan = inspectAcpUnknownReconciliation(f.db, f.input);
    assert.equal(plan.supplementalCostUsd, .00047561);
    assert.equal(plan.inputTokens, 5);
    assert.equal(plan.outputTokens, 140);
    assert.equal(plan.cacheReadTokens, 7);
    assert.equal(f.db.getProject(f.project.id)!.spent_usd, f.knownCost);
    const first = applyAcpUnknownReconciliation(f.db, f.input, plan.planSha256);
    const second = applyAcpUnknownReconciliation(f.db, f.input, plan.planSha256);
    assert.equal(first.applied, true); assert.equal(second.applied, false);
    assert.deepEqual(f.db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(f.attemptId), beforeAttempt);
    assert.deepEqual(await readFile(f.receiptPath), beforeReceipts);
    assert.equal(f.db.getProject(f.project.id)!.spent_usd, f.knownCost + .00047561);
    assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='runtime_attempt_reconciled'").get()!.n, 1);
    assert.equal(readUnsettledRuntimeBilling(f.db, f.project.id).attempts, 0);
    const billing = readProjectBillingSnapshot(f.db, f.project.id)!.billing;
    assert.equal(billing.differenceUsd, 0);
    assert.equal(billing.entries.filter(e => e.kind === 'runtime_attempt_reconciled').length, 1);
    const usage = f.db.modelUsage(f.project.id);
    assert.equal(usage.inputTokens, 11 + 5);
    assert.equal(usage.outputTokens, 117 + 140);
    assert.equal(usage.replies, 1);
    const queued = runner.retryFailed(f.project.id, 'owner');
    assert.equal(queued.status, 'queued');
    const workspace = await prepareRoleWorkspace(f.root, f.pack.manifest.id, f.project.id, f.node.role!, f.packDir);
    await assert.rejects(() => new DurableRuntimeExecutor(f.db, 'acp:codex', { execute: async () => {
      throw new Error('PREFLIGHT_FAIL');
    } }).execute({ project: queued, node: f.node, pack: f.pack, workspace,
      idempotencyKey: 'same-lineage', signal: new AbortController().signal }), /PREFLIGHT_FAIL/);
    assert.equal(f.db.raw.prepare('SELECT count(*) AS n FROM runtime_attempts WHERE project_id=?').get(f.project.id)!.n, 2);
  } finally { await f.dispose(); }
});

test('reconciliation rejects stale plans, supplier mismatch, multiple open attempts and evidence changes without charging', async () => {
  for (const variant of ['plan', 'session', 'header', 'attempt-count', 'model', 'route', 'cost', 'time',
    'count', 'observation', 'multiple', 'lease', 'receipt', 'anchor'] as const) {
    const f = await fixture();
    try {
      const plan = inspectAcpUnknownReconciliation(f.db, f.input);
      if (variant === 'session') f.final.event.sessionID = 'f'.repeat(64);
      if (variant === 'header') f.final.event.requestHeaders['x-opencode-session'] = 'f'.repeat(64);
      if (variant === 'attempt-count') f.final.event.attemptCount = 2;
      if (variant === 'model') f.final.event.model = 'wrong';
      if (variant === 'route') f.final.event.path = '/wrong';
      if (variant === 'cost') f.final.event.cost = -1;
      if (variant === 'time') f.final.event.startedAt -= 120_000;
      if (['session', 'header', 'attempt-count', 'model', 'route', 'cost', 'time'].includes(variant)) {
        await writeFile(f.input.finalJsonPath, JSON.stringify(f.final)); await chmod(f.input.finalJsonPath, 0o600);
      }
      if (variant === 'count') f.input.attestedSessionCount = 2;
      if (variant === 'observation') {
        f.observation.observed_request_count = 4;
        await writeFile(f.input.observationPath, JSON.stringify(f.observation));
        await chmod(f.input.observationPath, 0o600);
      }
      if (variant === 'multiple') f.db.raw.prepare("UPDATE runtime_attempts SET state='unknown' WHERE attempt_id=?").run(f.attemptId);
      if (variant === 'multiple') {
        f.db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,
          request_key,intent_epoch,owner_instance_id,state,created_at,updated_at)
          SELECT ?,project_id,node_id,role_id,runtime_kind,pack_hash,?,intent_epoch,owner_instance_id,'unknown',created_at,updated_at
          FROM runtime_attempts WHERE attempt_id=?`).run(randomUUID(), sha('other'), f.attemptId);
      }
      if (variant === 'lease') f.db.raw.prepare(`INSERT INTO project_execution_leases(project_id,owner_token,expires_at_ms)
        VALUES(?,?,?)`).run(f.project.id, 'other-worker', Date.now() + 60_000);
      if (variant === 'receipt') { await writeFile(f.receiptPath, 'tampered\n'); await chmod(f.receiptPath, 0o600); }
      if (variant === 'anchor') { await writeFile(f.input.anchorJsonPath, 'tampered'); await chmod(f.input.anchorJsonPath, 0o600); }
      assert.throws(() => applyAcpUnknownReconciliation(f.db, f.input,
        variant === 'plan' ? 'f'.repeat(64) : plan.planSha256), /RECONCILE_/);
      assert.equal(f.db.getProject(f.project.id)!.spent_usd, f.knownCost, variant);
      assert.equal(f.db.raw.prepare('SELECT count(*) AS n FROM runtime_attempt_reconciliations').get()!.n, 0, variant);
    } finally { await f.dispose(); }
  }
});

test('reconciled unknown becomes blocked again when original attempt or private evidence is changed', async () => {
  for (const target of ['attempt', 'receipt', 'supplier', 'side-cost', 'side-tokens', 'charge-event'] as const) {
    const f = await fixture();
    try {
      const plan = inspectAcpUnknownReconciliation(f.db, f.input);
      applyAcpUnknownReconciliation(f.db, f.input, plan.planSha256);
      const row = () => f.db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(f.attemptId) as
        Parameters<typeof isAcpUnknownReconciled>[1];
      assert.equal(isAcpUnknownReconciled(f.db, row()), true);
      if (target === 'attempt') f.db.raw.prepare('UPDATE runtime_attempts SET output_tokens=output_tokens+1 WHERE attempt_id=?').run(f.attemptId);
      if (target === 'receipt') { await writeFile(f.receiptPath, 'tampered'); await chmod(f.receiptPath, 0o600); }
      if (target === 'supplier') { await writeFile(f.input.finalJsonPath, 'tampered'); await chmod(f.input.finalJsonPath, 0o600); }
      if (target === 'side-cost') f.db.raw.prepare(`UPDATE runtime_attempt_reconciliations
        SET supplemental_cost_usd=supplemental_cost_usd+0.01 WHERE attempt_id=?`).run(f.attemptId);
      if (target === 'side-tokens') f.db.raw.prepare(`UPDATE runtime_attempt_reconciliations
        SET input_tokens=input_tokens+1 WHERE attempt_id=?`).run(f.attemptId);
      if (target === 'charge-event') f.db.raw.prepare(`UPDATE project_events SET payload_json=json_set(payload_json,'$.costUsd',0)
        WHERE kind='runtime_attempt_reconciled' AND project_id=?`).run(f.project.id);
      assert.equal(isAcpUnknownReconciled(f.db, row()), false);
      assert.equal(readUnsettledRuntimeBilling(f.db, f.project.id).attempts, 1);
      const runner = new WorkflowRunner(f.db, f.root, f.pack, { execute: async () => { throw new Error('unused'); } });
      assert.throws(() => runner.retryFailed(f.project.id, 'owner'), /RETRY_RUNTIME_UNSETTLED/);
    } finally { await f.dispose(); }
  }
});

test('private evidence permissions and final-file symlinks fail before any ledger change', async () => {
  for (const variant of ['public-json', 'json-symlink', 'public-receipt'] as const) {
    const f = await fixture();
    try {
      if (variant === 'public-json') await chmod(f.input.finalJsonPath, 0o644);
      if (variant === 'public-receipt') await chmod(f.receiptPath, 0o644);
      if (variant === 'json-symlink') {
        const original = f.input.finalJsonPath;
        f.input.finalJsonPath = path.join(f.root, 'private', 'link.json');
        await symlink(original, f.input.finalJsonPath);
      }
      assert.throws(() => inspectAcpUnknownReconciliation(f.db, f.input), /RECONCILE_EVIDENCE_UNSAFE/);
      assert.equal(f.db.raw.prepare('SELECT count(*) AS n FROM runtime_attempt_reconciliations').get()!.n, 0);
      assert.equal(f.db.getProject(f.project.id)!.spent_usd, f.knownCost);
    } finally { await f.dispose(); }
  }
});

test('supplier event failure rolls the reconciliation record and project charge back together', async () => {
  const f = await fixture();
  try {
    const plan = inspectAcpUnknownReconciliation(f.db, f.input);
    f.db.raw.exec(`CREATE TRIGGER reject_reconciliation_event BEFORE INSERT ON project_events
      WHEN NEW.kind='runtime_attempt_reconciled' BEGIN SELECT RAISE(ABORT,'test rollback'); END`);
    assert.throws(() => applyAcpUnknownReconciliation(f.db, f.input, plan.planSha256), /test rollback/);
    assert.equal(f.db.raw.prepare('SELECT count(*) AS n FROM runtime_attempt_reconciliations').get()!.n, 0);
    assert.equal(f.db.getProject(f.project.id)!.spent_usd, f.knownCost);
  } finally { await f.dispose(); }
});

test('two database connections apply one reviewed plan at most once and leave other unknown runtimes blocked', async () => {
  const f = await fixture();
  const peer = new CrewDb(f.dbFile);
  try {
    const firstPlan = inspectAcpUnknownReconciliation(f.db, f.input);
    const secondPlan = inspectAcpUnknownReconciliation(peer, f.input);
    assert.equal(firstPlan.planSha256, secondPlan.planSha256);
    assert.equal(applyAcpUnknownReconciliation(f.db, f.input, firstPlan.planSha256).applied, true);
    assert.equal(applyAcpUnknownReconciliation(peer, f.input, secondPlan.planSha256).applied, false);
    assert.equal(peer.getProject(f.project.id)!.spent_usd, f.knownCost + .00047561);
    const other = f.db.createProject({ title: 'unsettled OpenClaw', demand: 'synthetic', chatId: randomUUID(),
      rootId: randomUUID(), ownerId: 'owner', packId: f.pack.manifest.id, packVersion: f.pack.manifest.version,
      packHash: f.project.pack_hash, entryNodeId: f.node.id, budgetLimitUsd: 2, stepLimitUsd: .5 });
    f.db.setProjectState(other.id, f.node.id, 'failed', 'RUNTIME_OUTCOME_UNKNOWN');
    f.db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,
      request_key,intent_epoch,owner_instance_id,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,0,'old','unknown',?,?)`).run(randomUUID(), other.id, f.node.id, f.node.role!,
      'openclaw', other.pack_hash, sha('other-runtime'), new Date().toISOString(), new Date().toISOString());
    const runner = new WorkflowRunner(f.db, f.root, f.pack, { execute: async () => { throw new Error('unused'); } });
    assert.throws(() => runner.retryFailed(other.id, 'owner'), /RETRY_RUNTIME_UNSETTLED/);
    assert.equal(readUnsettledRuntimeBilling(f.db, other.id).attempts, 1);
  } finally { peer.close(); await f.dispose(); }
});

test('read-only CLI planning and two competing apply processes never double-charge', async () => {
  const f = await fixture();
  try {
    const cli = path.join(process.cwd(), 'dist/apps/server/src/ops/acp-unknown-reconciliation-cli.js');
    const args = [`--db=${f.dbFile}`, `--attempt=${f.attemptId}`, `--workspace-root=${f.input.workspaceRoot}`,
      `--anchor=${f.input.anchorJsonPath}`, `--final=${f.input.finalJsonPath}`,
      `--observation=${f.input.observationPath}`,
      `--session-count=${f.input.attestedSessionCount}`, `--attested-by=${f.input.attestedBy}`];
    const beforeAttempt = f.db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(f.attemptId);
    const dry = JSON.parse((await execFileAsync(process.execPath, [cli, 'dry-run', ...args])).stdout) as
      { mode: string; planSha256: string };
    assert.equal(dry.mode, 'dry-run');
    assert.deepEqual(f.db.raw.prepare('SELECT * FROM runtime_attempts WHERE attempt_id=?').get(f.attemptId), beforeAttempt);
    assert.equal(f.db.getProject(f.project.id)!.spent_usd, f.knownCost);
    const applyArgs = [cli, 'apply', ...args, `--plan=${dry.planSha256}`];
    const outcomes = await Promise.all([execFileAsync(process.execPath, applyArgs),
      execFileAsync(process.execPath, applyArgs)]);
    const applied = outcomes.map(result => (JSON.parse(result.stdout) as { applied: boolean }).applied).sort();
    assert.deepEqual(applied, [false, true]);
    assert.equal(f.db.getProject(f.project.id)!.spent_usd, f.knownCost + .00047561);
    assert.equal(f.db.raw.prepare('SELECT count(*) AS n FROM runtime_attempt_reconciliations').get()!.n, 1);
    assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='runtime_attempt_reconciled'").get()!.n, 1);
  } finally { await f.dispose(); }
});
