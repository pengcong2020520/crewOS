import { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CrewDb } from '../apps/server/src/store/db.js';
import type { PiGatewayConfig } from '../apps/server/src/agents/pi-gateway-client.js';
import { reviewPiFinalReceipts } from '../apps/server/src/ops/pi-final-receipts.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-final-'));
  const file = path.join(root, 'data/crewos.sqlite');
  const db = new CrewDb(file);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const nodeId = 'independent_audit', roleId = 'reviewer', packHash = 'f'.repeat(64);
  const project = db.createProject({ title: 'Review', demand: 'synthetic', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: 'test', packVersion: '0.1.0', packHash, entryNodeId: nodeId,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const projectId = project.id, attemptId = randomUUID(), leaseId = randomUUID();
  const requestKey = 'a'.repeat(64), model = 'deepseek-v4.1-flash';
  const call = createHash('sha256').update(requestKey + '\0' + attemptId).digest('hex');
  db.raw.prepare("UPDATE projects SET status='failed',spent_usd=.03,error_message='RuntimeExecutionError: PI_COST_UNKNOWN' WHERE id=?").run(projectId);
  db.raw.prepare(`INSERT INTO runtime_attempts (attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,request_key,
    intent_epoch,owner_instance_id,state,dispatched_at,error_code,cost_usd,charged_usd,input_tokens,output_tokens,cache_read_tokens,
    created_at,updated_at) VALUES(?,?,?,?,'pi',?,?,0,?,'unknown',?,'PI_COST_UNKNOWN',.03,.03,16,12,4,?,?)`)
    .run(attemptId,projectId,nodeId,roleId,packHash,requestKey,randomUUID(),...Array(3).fill(new Date().toISOString()));
  db.emitEvent(projectId, 'runtime_attempt_dispatched', { nodeId, attemptId, runtime: 'pi', requestKey: call });
  db.emitEvent(projectId, 'runtime_attempt_unknown', { nodeId, attemptId, runtime: 'pi', knownCostUsd: .03,
    costKnown: false, outcome: 'unknown', errorCode: 'PI_COST_UNKNOWN' });
  db.emitEvent(projectId, 'agent_execution_failed', { nodeId, attemptId, roleId, costKnown: false, model,
    costUsd: .03, inputTokens: 16, outputTokens: 12, cacheReadTokens: 4 });
  const dir = path.join(root, 'workspace', projectId, 'roles', roleId, 'scratch', '.pi-attempts', attemptId, randomUUID());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const receipts = [1,2].map(ordinal => ({ ordinal, leaseId, requestId: randomUUID(), status: 'completed',
    dispatched: 1, costUsd: .01 * ordinal, costSource: 'vendor_receipt', balanceCostUsd: 0, inputTokens: 10,
    outputTokens: 6, cacheReadTokens: 2, rawSha256: String(ordinal).repeat(64), errorCode: null }));
  const state = { id: leaseId, projectId, nodeId, attemptId, callerType: 'attempt', allowedModels: [model],
    budgetUsd: .45, maxRequests: 24, maxOutputTokens: 8192, lockedReason: null, spentUsd: .03, expiresAt: Date.now()-2000, receipts };
  const lines = receipts.flatMap(r => {
    const start = { ordinal: r.ordinal, status: 'started', requestId: randomUUID(), provider: 'opencode-go', model,
      inputTokenSemantics: 'provider-inclusive-input' };
    return [start, r.ordinal === 2 ? { ...start, status: 'unknown', errorCode: 'ACP_BROKER_REQUEST_INTERRUPTED' }
      : { ...start, status: 'completed', usageComplete: true, usageSource: r.costSource, ledgerRequestId: r.requestId,
        ledgerRawSha256: r.rawSha256, inputTokens: 10, cacheReadTokens: 2, outputTokens: 6, balanceCostUsd: 0, costUsd: r.costUsd }];
  });
  const local = lines.map(row => JSON.stringify(row)).join('\n')+'\n';
  const rewrite = (s: string) => writeFile(path.join(dir, 'receipts.jsonl'), s, { mode: 0o600 });
  await rewrite(local);
  await writeFile(path.join(dir,'lease.json'),JSON.stringify({ id: leaseId, providerId: 'opencode-go', modelId: model }),{ mode: 0o600 });
  const gateway: PiGatewayConfig = { mode: 'direct', ledgerUrl: 'http://127.0.0.1:4567', gatewayUrl: 'http://127.0.0.1:4567',
    gatewayToken: 'a'.repeat(32), ledgerAdminToken: 'b'.repeat(32), fetchImpl: async (url, init) => {
      assert.equal(String(url), 'http://127.0.0.1:4567/admin/leases/'+leaseId);
      assert.equal(init?.method ?? 'GET', 'GET');
      return Response.json(state);
    } };
  const run = (confirm?: string) => reviewPiFinalReceipts({ root, file, ref: 'P-0001', gateway, confirm });
  const row = () => db.raw.prepare('SELECT * FROM runtime_attempts').get()!;
  const events = () => db.raw.prepare('SELECT * FROM project_events ORDER BY seq').all();
  return { root, file, gateway, run, state, db, projectId, row, events, local, rewrite, call };
}

test('Pi late receipt needs explicit confirmation and only settles a fully charged failure, once', async t => {
  const f = await fixture(t);
  const before = f.events(), project = f.db.getProject(f.projectId), unknown = f.row();
  const plan = await f.run();
  assert.equal(plan.requests, 2);
  assert.equal(plan.costUsd, .03);
  assert.equal(plan.applied, false);
  await assert.rejects(f.run('0'.repeat(64)));
  assert.deepEqual(f.events(), before);
  assert.deepEqual(f.row(), unknown);
  const result = await f.run(plan.digest);
  assert.equal(result.applied, true);
  assert.deepEqual(f.db.getProject(f.projectId), project);
  const after = f.row();
  assert.deepEqual([after.state, after.cost_known, after.error_code, after.result_json, after.charged_usd],
    ['settled', 1, 'PI_COST_UNKNOWN', null, .03]);
  assert.equal(JSON.parse(String(after.usage_proof_json)).requestKey, f.call);
  assert.deepEqual(f.events().slice(0,-1), before);
  assert.equal(f.events().at(-1)?.kind, 'pi_attempt_receipts_verified');
  await assert.rejects(f.run(plan.digest));
  assert.equal(f.events().length, before.length+1);
});

test('Pi review rejects partial, unpriced, mismatched, duplicate, stale or still open ledger evidence', async t => {
  const f = await fixture(t);
  const original = structuredClone(f.state);
  const plan = await f.run();
  for (const change of [
    () => { f.state.expiresAt = Date.now()+10000; },
    () => { f.state.attemptId = randomUUID(); },
    () => { f.state.receipts.pop(); },
    () => { f.state.receipts[1]!.status = 'unknown'; },
    () => { f.state.receipts[1]!.dispatched = 0; },
    () => { f.state.receipts[1]!.costSource = 'configured_rate'; },
    () => { f.state.receipts[1]!.requestId = f.state.receipts[0]!.requestId; },
    () => { f.state.receipts[0]!.rawSha256 = 'f'.repeat(64); },
    () => { f.state.receipts[1]!.outputTokens++; },
    () => { f.state.receipts[1]!.costUsd += .01; f.state.spentUsd += .01; },
    () => { f.state.budgetUsd = .02; },
  ]) {
    Object.assign(f.state, structuredClone(original));
    change();
    await assert.rejects(f.run());
  }
  Object.assign(f.state, structuredClone(original));
  f.state.receipts[1]!.rawSha256 = 'f'.repeat(64);
  await assert.rejects(f.run(plan.digest));
  assert.equal(f.row().state, 'unknown');
});

test('Pi review keeps torn, conflicting, concurrently claimed and partially charged attempts blocked', async t => {
  const f = await fixture(t);
  const plan = await f.run();
  for (const text of [f.local.slice(0,-1), f.local.replace('ACP_BROKER_REQUEST_INTERRUPTED','OTHER'),
    f.local.replace('"ordinal":1','"ordinal":2'), f.local+f.local, f.local.replace('"costUsd":0.01','"costUsd":0.02')]) {
    await f.rewrite(text);
    await assert.rejects(f.run());
  }
  await f.rewrite(f.local);
  f.db.raw.prepare("INSERT INTO project_execution_leases VALUES(?,'active',?)").run(f.projectId,Date.now()+5000);
  await assert.rejects(f.run());
  f.db.raw.exec('DELETE FROM project_execution_leases; UPDATE runtime_attempts SET charged_usd=.02');
  await assert.rejects(f.run());
  f.db.raw.exec("UPDATE runtime_attempts SET charged_usd=.03; UPDATE projects SET spent_usd=.04");
  await assert.rejects(f.run(plan.digest));
  assert.equal(f.row().state, 'unknown');
});

test('Pi settlement rolls back if it cannot append its audit event', async t => {
  const f = await fixture(t);
  const plan = await f.run();
  const before = f.row();
  f.db.raw.exec(`CREATE TRIGGER deny_verification BEFORE INSERT ON project_events
    WHEN NEW.kind='pi_attempt_receipts_verified' BEGIN SELECT RAISE(ABORT, 'EVENT_DENIED'); END;`);
  await assert.rejects(f.run(plan.digest), /EVENT_DENIED/);
  assert.deepEqual(f.row(), before);
  f.db.raw.exec("DROP TRIGGER deny_verification; DELETE FROM project_events WHERE kind='agent_execution_failed'");
  await assert.rejects(f.run(), /PI_FINAL_HISTORY_MISSING/);
});

async function rejectedFixture(t: TestContext) {
  const f = await fixture(t);
  const local = f.local.trim().split('\n').map(s => JSON.parse(s));
  const tail = { ...local[2], ordinal: 3, requestId: randomUUID() };
  const receipt = f.state.receipts[1]!;
  local[3] = { ...local[1], requestId: local[2].requestId, ordinal: 2, costUsd: receipt.costUsd,
    ledgerRequestId: receipt.requestId, ledgerRawSha256: receipt.rawSha256 };
  local.push(tail, { ...tail, status: 'unknown', errorCode: 'ACP_BROKER_GATEWAY_UNKNOWN' });
  const lines = local.map(r => JSON.stringify(r)).join('\n') + '\n';
  await f.rewrite(lines);
  f.gateway.mode = 'bifrost';
  Object.assign(f.state, { maxRequestBytes: 262144 });
  const time = Date.now() - 10_000;
  f.db.raw.prepare('UPDATE runtime_attempts SET dispatched_at=?, updated_at=?')
    .run(new Date(time).toISOString(), new Date(time + 500).toISOString());
  const file = path.join(f.root, 'logs.db');
  const log = new DatabaseSync(file);
  t.after(() => log.close());
  log.exec(`CREATE TABLE logs (id, timestamp, virtual_key_id, virtual_key_name, provider, model, object_type,
    status, number_of_retries, fallback_index, prompt_tokens, completion_tokens, cached_read_tokens, error_details, attempt_trail)`);
  const key = randomUUID();
  for (const i of [1, 2, 3]) {
    const bad = i === 3;
    const timestamp = new Date(time + i * 100).toISOString().replace('T', ' ').replace('Z', '656485+00:00');
    log.prepare('INSERT INTO logs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(), timestamp,
      key, 'attempt-' + f.state.id, 'opencode-go', tail.model, 'responses_stream', bad ? 'error' : 'success',
      0, 0, bad ? 0 : 10, bad ? 0 : 6, bad ? 0 : 2,
      bad ? JSON.stringify({ is_bifrost_error: false, status_code: 400,
        error: { code: 'EGRESS_BODY_TOO_LARGE', message: 'EGRESS_BODY_TOO_LARGE' } }) : '',
      JSON.stringify([{ attempt: 0, triggered_rotation: false,
        ...(bad ? { failure_class: 'caller_fault', status_code: 400 } : {}) }]));
  }
  const verify = (confirm?: string) => reviewPiFinalReceipts({ root: f.root, file: f.file, ref: 'P-0001',
    gateway: f.gateway, bifrostLog: file, confirm });
  return { ...f, log, verify, lines };
}

test('Pi: confirm one proven pre-dispatch rejection without charging again or restarting the project', async t => {
  const f = await rejectedFixture(t);
  const original = f.db.getProject(f.projectId);
  await assert.rejects(f.run(), /PI_FINAL_LEASE_INVALID/);
  const plan = await f.verify();
  assert.equal(plan.applied, false);
  assert.deepEqual([plan.requests, plan.rejectedOrdinal, plan.costUsd], [2, 3, .03]);
  assert.equal(f.row().state, 'unknown');
  f.log.prepare('UPDATE logs SET id=? WHERE rowid=3').run(randomUUID());
  await assert.rejects(f.verify(plan.digest), /PI_FINAL_CONFIRM_MISMATCH/);
  const next = await f.verify();
  assert.equal((await f.verify(next.digest)).applied, true);
  assert.deepEqual(f.db.getProject(f.projectId), original);
  assert.deepEqual([f.row().state, f.row().charged_usd, f.row().result_json], ['settled', .03, null]);
  const event = JSON.parse(String(f.events().at(-1)?.payload_json));
  assert.equal(event.additionalCostUsd, 0);
  assert.equal(event.rejection, 'EGRESS_BODY_TOO_LARGE');
  assert.equal(event.gatewayProofSha256, next.gatewayProofSha256);
  await assert.rejects(f.verify(next.digest));
});

test('Pi: missing, ambiguous or non-local gateway errors cannot prove non-dispatch', async t => {
  const f = await rejectedFixture(t);
  const plan = await f.verify();
  for (const sql of [
    'DELETE FROM logs WHERE rowid=3',
    'INSERT INTO logs SELECT * FROM logs WHERE rowid=1',
    "UPDATE logs SET virtual_key_name='other' WHERE rowid=3",
    "UPDATE logs SET virtual_key_id='other' WHERE rowid=3",
    "UPDATE logs SET provider='other' WHERE rowid=3",
    "UPDATE logs SET model='other' WHERE rowid=1",
    'UPDATE logs SET id=(SELECT id FROM logs WHERE rowid=1) WHERE rowid=2',
    "UPDATE logs SET timestamp='2001-01-01 01:01:01.123+00:00' WHERE rowid=1",
    'UPDATE logs SET prompt_tokens=11 WHERE rowid=1',
    'UPDATE logs SET completion_tokens=1 WHERE rowid=3',
    'UPDATE logs SET number_of_retries=1 WHERE rowid=3',
    'UPDATE logs SET fallback_index=1 WHERE rowid=1',
    "UPDATE logs SET attempt_trail='[]' WHERE rowid=3",
    "UPDATE logs SET error_details=replace(error_details, '400', '502') WHERE rowid=3",
    "UPDATE logs SET error_details=replace(error_details, 'EGRESS_BODY_TOO_LARGE', 'EGRESS_VENDOR_FAILED') WHERE rowid=3",
  ]) {
    // The operator opens a separate read-only connection and sees committed faults only.
    f.log.exec('CREATE TEMP TABLE saved AS SELECT * FROM logs; ' + sql);
    await assert.rejects(f.verify(plan.digest), /PI_FINAL_BIFROST_MISMATCH/, sql);
    f.log.exec('DELETE FROM logs; INSERT INTO logs SELECT * FROM saved; DROP TABLE saved');
  }
  f.gateway.mode = 'direct';
  await assert.rejects(f.verify(), /PI_FINAL_TAIL_INVALID/);
  f.gateway.mode = 'bifrost';
  await f.rewrite(f.lines.replace('ACP_BROKER_GATEWAY_UNKNOWN','ACP_BROKER_REQUEST_INTERRUPTED'));
  await assert.rejects(f.verify(), /PI_FINAL_TAIL_INVALID/);
  await f.rewrite(f.lines);
  f.state.receipts.push({ ...f.state.receipts[0]!, ordinal: 3, status: 'unknown', requestId: randomUUID() });
  await assert.rejects(f.verify());
  assert.equal(f.row().state, 'unknown');
});
