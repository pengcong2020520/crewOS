import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { CrewDb } from '../apps/server/src/store/db.js';
import { readProjectBillingSnapshot } from '../apps/server/src/web/project-billing.js';
import { startConsoleServer } from '../apps/server/src/web/console-server.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-project-billing-'));
  const file = path.join(root, 'state.sqlite');
  const db = new CrewDb(file);
  const project = db.createProject({ title: '计费核对', demand: 'synthetic', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: 'test-crew', packVersion: '1', packHash: 'a'.repeat(64), entryNodeId: 'build', budgetLimitUsd: 2.5, stepLimitUsd: 1.2 });
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const charge = (kind: string, cost: number, extra: Record<string, unknown> = {}) => db.transaction(() => {
    db.addCost(project.id, cost);
    db.emitEvent(project.id, kind, { nodeId: 'build', model: 'test-model', costUsd: cost, ...extra });
  });
  return { root, file, db, project, charge };
}

test('billing keeps every charged attempt independently of overwritten checkpoints and excludes duplicate echoes', async t => {
  const { db, project, charge } = await fixture(t);
  charge('telemetry_span', .1, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, durationMs: 100 });
  db.emitEvent(project.id, 'agent_execution', { nodeId: 'build', costUsd: .1 });
  db.saveCheckpoint(project.id, 'build', 'first', 'builder', 'messages-tool-use', .1, 100);
  charge('agent_execution_budget_paused', .4);
  db.emitEvent(project.id, 'budget_paused', { spentUsd: .5, costUsd: .4 });
  db.emitEvent(project.id, 'budget_attempt_restarted', { priorAttemptCostUsd: .4, costUsd: .4 });
  charge('agent_execution_failed', .03);
  db.emitEvent(project.id, 'step_failed', { incurredCostUsd: .03, costUsd: .03 });
  charge('agent_execution_cancelled', .02);
  db.emitEvent(project.id, 'step_cancelled', { incurredCostUsd: .02, costUsd: .02 });
  charge('telemetry_span', .12);
  db.saveCheckpoint(project.id, 'build', 'second', 'builder', 'messages-tool-use', .12, 100);
  charge('role_chat_usage', .05, { roleId: 'coordinator' });
  db.emitEvent(project.id, 'role_chat_reply', { costUsd: .05, text: 'PRIVATE_DISCUSSION_BODY' });
  charge('agent_reply', .02, { estimatedCostUsd: .02, costUsd: 900, text: 'PRIVATE_LEGACY_BODY', error: 'PRIVATE_ERROR' });
  const result = readProjectBillingSnapshot(db, project.id)!;
  assert.ok(Math.abs(result.project.spent_usd - .74) < 1e-12);
  assert.ok(Math.abs(result.billing.explainedUsd - .74) < 1e-12);
  assert.equal(result.billing.differenceUsd, 0);
  assert.equal(result.billing.totalEntries, 7);
  assert.deepEqual(result.billing.entries.map(entry => entry.kind), ['agent_reply', 'role_chat_usage', 'telemetry_span',
    'agent_execution_cancelled', 'agent_execution_failed', 'agent_execution_budget_paused', 'telemetry_span']);
  assert.equal(result.billing.entries.at(-1)!.cacheReadTokens, 20);
  assert.equal(result.billing.entries[0]!.costUsd, .02, 'Legacy replies use estimatedCostUsd, not an unrelated cost field');
  assert.equal(db.raw.prepare('SELECT count(*) n FROM step_checkpoints WHERE project_id=?').get(project.id)!.n, 1);
  assert.equal(db.raw.prepare('SELECT cost_usd FROM step_checkpoints WHERE project_id=?').get(project.id)!.cost_usd, .12);
  assert.doesNotMatch(JSON.stringify(result.billing), /PRIVATE_|payload_json|estimatedCostUsd|"text"|"error"/);
  assert.deepEqual(Object.keys(result.billing.entries[0]!).sort(), ['cacheReadTokens', 'costUsd', 'createdAt', 'durationMs', 'inputTokens',
    'kind', 'model', 'nodeId', 'outputTokens', 'roleId', 'seq']);
});

test('recent-entry limits never truncate the full billing sum, count, or discrepancy', async t => {
  const { db, project, charge } = await fixture(t);
  for (let index = 0; index < 25; index++) charge('telemetry_span', .01, { nodeId: `attempt-${index}` });
  const full = readProjectBillingSnapshot(db, project.id)!;
  assert.equal(full.billing.totalEntries, 25); assert.equal(full.billing.shownEntries, 20);
  assert.equal(full.billing.entries.length, 20); assert.equal(full.billing.hasMore, true);
  assert.ok(Math.abs(full.billing.explainedUsd - .25) < 1e-12);
  const small = readProjectBillingSnapshot(db, project.id, 3)!;
  assert.equal(small.billing.totalEntries, 25); assert.equal(small.billing.shownEntries, 3);
  assert.equal(small.billing.entries.length, 3); assert.equal(small.billing.hasMore, true);
  assert.equal(small.billing.entries[0]!.nodeId, 'attempt-24');
  assert.equal(small.billing.entries[2]!.nodeId, 'attempt-22');
  assert.ok(small.billing.entries.every((entry, index, entries) => index === 0 || entry.seq < entries[index - 1]!.seq));
  assert.equal(small.billing.totalUsd, full.billing.totalUsd);
  assert.equal(small.billing.explainedUsd, full.billing.explainedUsd);
  assert.equal(small.billing.differenceUsd, 0);
  for (const invalid of [0, -1, 101, 1.5]) assert.throws(() => readProjectBillingSnapshot(db, project.id, invalid), /BILLING_LIMIT_INVALID/);
});

test('positive, negative and missing historical explanations remain discrepancies without fabricating charges', async t => {
  const { db, project, charge } = await fixture(t);
  charge('telemetry_span', .2);
  db.addCost(project.id, .3); // An existing amount has no retained charge marker.
  const positive = readProjectBillingSnapshot(db, project.id)!;
  assert.equal(positive.billing.totalUsd, .5);
  assert.equal(positive.billing.explainedUsd, .2);
  assert.equal(positive.billing.differenceUsd, .3);
  db.raw.prepare('UPDATE projects SET spent_usd=.1 WHERE id=?').run(project.id);
  const negative = readProjectBillingSnapshot(db, project.id)!;
  assert.equal(negative.billing.differenceUsd, -.1);
  assert.equal(negative.billing.entries.length, 1);
  db.raw.prepare('DELETE FROM project_events WHERE project_id=?').run(project.id);
  const archived = readProjectBillingSnapshot(db, project.id)!;
  assert.equal(archived.billing.totalEntries, 0);
  assert.equal(archived.billing.explainedUsd, 0);
  assert.equal(archived.billing.differenceUsd, .1);
  assert.equal(db.getProject(project.id)!.spent_usd, .1, 'The projection cannot repair or erase the stored account');
  assert.equal(readProjectBillingSnapshot(db, 'missing'), undefined);
});

test('unpriced or malformed events stay unknown while a known zero-cost event remains visible', async t => {
  const { db, project } = await fixture(t);
  db.addCost(project.id, .6);
  for (const [kind, payload] of [
    ['agent_reply', { estimatedCostUsd: null, costUsd: .4 }], ['telemetry_span', { costUsd: '.4' }],
    ['agent_execution_failed', { costUsd: -1 }], ['agent_execution_cancelled', { costUsd: true }],
    ['role_chat_usage', {}],
  ] as const) db.emitEvent(project.id, kind, payload);
  db.raw.prepare(`INSERT INTO project_events(project_id,kind,actor_name,payload_json,created_at)
    VALUES (?,'telemetry_span','fixture','{broken','now')`).run(project.id);
  db.emitEvent(project.id, 'telemetry_span', { costUsd: 0, inputTokens: false, outputTokens: -1, cacheReadTokens: 1.5,
    model: 'PRIVATE MODEL BODY', nodeId: { secret: 'PRIVATE' } });
  const { billing } = readProjectBillingSnapshot(db, project.id)!;
  assert.equal(billing.unpricedEntries, 6);
  assert.equal(billing.totalEntries, 1); assert.equal(billing.entries[0]!.costUsd, 0);
  assert.equal(billing.entries[0]!.model, null); assert.equal(billing.entries[0]!.nodeId, null);
  assert.equal(billing.entries[0]!.inputTokens, null); assert.equal(billing.entries[0]!.outputTokens, null);
  assert.equal(billing.entries[0]!.cacheReadTokens, null);
  assert.equal(billing.explainedUsd, 0); assert.equal(billing.differenceUsd, .6);
  assert.doesNotMatch(JSON.stringify(billing), /PRIVATE|broken/);
});

test('project total and charge rows are captured in one transaction before any later asynchronous enrichment', async t => {
  const { db, file, project, charge } = await fixture(t);
  charge('telemetry_span', .1);
  const other = new DatabaseSync(file); other.exec('PRAGMA busy_timeout=0');
  t.after(() => other.close());
  const original = db.raw.prepare.bind(db.raw);
  let checked = false;
  db.raw.prepare = (sql: string) => {
    if (sql.includes('FROM project_events')) {
      checked = true;
      assert.throws(() => other.prepare('UPDATE projects SET spent_usd=spent_usd+.2 WHERE id=?').run(project.id), /locked/);
    }
    return original(sql);
  };
  let snapshot;
  try { snapshot = readProjectBillingSnapshot(db, project.id)!; }
  finally { db.raw.prepare = original; }
  assert.equal(checked, true);
  assert.equal(snapshot.project.spent_usd, .1); assert.equal(snapshot.billing.explainedUsd, .1);
  // A later charge must not change the already captured total or entries.
  charge('telemetry_span', .2);
  assert.equal(snapshot.project.spent_usd, .1); assert.equal(snapshot.billing.totalEntries, 1);
  const later = readProjectBillingSnapshot(db, project.id)!;
  assert.ok(Math.abs(later.project.spent_usd - .3) < 1e-12);
  assert.equal(later.billing.differenceUsd, 0); assert.equal(later.billing.totalEntries, 2);
});

test('the real detail API returns a separate safe billing projection without changing checkpoint semantics', async t => {
  const { db, root, project, charge } = await fixture(t);
  charge('agent_execution_budget_paused', .483698, { roleId: 'builder', model: 'kimi-k3.1-pro',
    text: 'PRIVATE_EVENT_BODY', messageId: 'PRIVATE_MESSAGE_ID', error: 'PRIVATE_ERROR' });
  const server = await startConsoleServer({ db, repoRoot: root, allowedChatIds: new Set(['chat']), port: 0 });
  try {
    const response = await fetch(`${server.address}/api/projects/${project.id}`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /PRIVATE_|payload_json|demand_raw|owner_union_id/);
    const detail = JSON.parse(body) as { project: { spentUsd: number }; steps: unknown[];
      billing: { totalUsd: number; differenceUsd: number; entries: Array<{ costUsd: number; kind: string }> } };
    assert.equal(detail.project.spentUsd, .483698);
    assert.equal(detail.billing.totalUsd, detail.project.spentUsd);
    assert.equal(detail.billing.entries[0]!.kind, 'agent_execution_budget_paused');
    assert.equal(detail.billing.entries[0]!.costUsd, .483698);
    assert.equal(detail.billing.differenceUsd, 0); assert.deepEqual(detail.steps, []);
  } finally { await server.close(); }
});

test('unsettled runtime charges stay project-scoped, do not double count and remain visible when totals agree', async t => {
  const { db, root, project, charge } = await fixture(t);
  const other = db.createProject({ title: 'another project', demand: 'synthetic', chatId: 'other-chat', rootId: 'other-root',
    ownerId: 'other-owner', packId: 'test-crew', packVersion: '1', packHash: 'a'.repeat(64),
    entryNodeId: 'build', budgetLimitUsd: 2.5, stepLimitUsd: 1.2 });
  const insert = (id: string, projectId: string, state: 'running' | 'unknown', cost: number, charged: number) =>
    db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,
      request_key,intent_epoch,owner_instance_id,owner_pid,state,cost_usd,charged_usd,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, projectId, 'build', 'builder', 'openclaw', 'a'.repeat(64),
      `PRIVATE_REQUEST_${id}`, 0, 'PRIVATE_OWNER', 123, state, cost, charged, '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z');
  charge('agent_execution_failed', .02);
  insert('unknown-partial', project.id, 'unknown', .03, .02);
  insert('running-zero', project.id, 'running', 0, 0);
  insert('other-project', other.id, 'unknown', .9, 0);
  const snapshot = readProjectBillingSnapshot(db, project.id)!;
  assert.deepEqual(snapshot.billing.unsettledRuntime, { attempts: 2, knownPartialUsd: .03, chargedPartialUsd: .02 });
  assert.equal(snapshot.project.spent_usd, .02);
  assert.equal(snapshot.billing.explainedUsd, .02);
  assert.equal(snapshot.billing.differenceUsd, 0);
  assert.doesNotMatch(JSON.stringify(snapshot.billing), /PRIVATE_REQUEST|PRIVATE_OWNER|other-project|"knownPartialUsd":0\.9/);
  assert.deepEqual(readProjectBillingSnapshot(db, other.id)!.billing.unsettledRuntime,
    { attempts: 1, knownPartialUsd: .9, chargedPartialUsd: 0 });
  const budget = handleSlash(db, new Lanes(), { text: '/budget', chatId: 'chat', rootId: 'root', actorId: 'owner' }).text!;
  assert.match(budget, /已确认部分，仍待核账：2 次运行时尝试未结算；已知部分 \$0\.0300，其中已入账 \$0\.0200/);
  assert.match(budget, /输入／输出 token 尚未完整核定/);
  assert.doesNotMatch(budget, /输入 0、输出 0 token/);
  assert.doesNotMatch(budget, /PRIVATE_|0\.9000/);
  const clean = handleSlash(db, new Lanes(), { text: '/budget', chatId: 'other-chat', rootId: 'other-root', actorId: 'other-owner' }).text!;
  assert.match(clean, /1 次运行时尝试未结算/);
  const server = await startConsoleServer({ db, repoRoot: root, allowedChatIds: new Set(['chat']), port: 0 });
  try {
    const response = await fetch(`${server.address}/api/projects/${project.id}`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /"unsettledRuntime":\{"attempts":2,"knownPartialUsd":0\.03,"chargedPartialUsd":0\.02\}/);
    assert.doesNotMatch(body, /PRIVATE_REQUEST|PRIVATE_OWNER|other-project|"knownPartialUsd":0\.9/);
    assert.equal((await fetch(`${server.address}/api/projects/${other.id}`)).status, 404);
  } finally { await server.close(); }
  db.raw.prepare("UPDATE runtime_attempts SET state='settled' WHERE project_id=?").run(project.id);
  db.emitEvent(project.id, 'agent_reply', { inputTokens: 11, outputTokens: 7, costUsd: 0 });
  const settledBudget = handleSlash(db, new Lanes(), { text: '/budget', chatId: 'chat', rootId: 'root', actorId: 'owner' }).text!;
  assert.match(settledBudget, /输入 11、输出 7 token/);
  assert.doesNotMatch(settledBudget, /仍待核账|尚未完整核定/);
});

test('tiny confirmed partial usage is not rendered as zero in the Feishu budget reply', async t => {
  const { db, project } = await fixture(t);
  db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,
    request_key,intent_epoch,owner_instance_id,state,cost_usd,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('tiny', project.id, 'build', 'builder', 'openclaw',
      'a'.repeat(64), 'private-request', 0, 'private-owner', 'unknown', .000001,
      '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z');
  const text = handleSlash(db, new Lanes(), { text: '/budget', chatId: 'chat', rootId: 'root', actorId: 'owner' }).text!;
  assert.match(text, /已知部分 \$0\.00000100，其中已入账 \$0\.0000/);
  assert.doesNotMatch(text, /private-request|private-owner/);
});
