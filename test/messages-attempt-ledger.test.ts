import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ModelToolExecutor, ToolExecutionError } from '../apps/server/src/agents/model-tool-executor.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { CrewDb, type ProjectRow } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const known = (cost = .001) => new Response(JSON.stringify({ model: 'test-model', stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 'load-once', name: 'load_skill', input: { skill: 'scope-clarify-and-dispatch' } }],
  usage: { input_tokens: 10, output_tokens: 4, cost } }));
type Boundary = (init: RequestInit | undefined, db: CrewDb, project: ProjectRow) => Promise<Response>;

async function setup(boundary: Boundary, baseUrl = 'https://model.test') {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-messages-ledger-'));
  const packDir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const pack = await loadCrewPack(packDir);
  const node = pack.workflow.nodes.find((item) => item.id === 'clarify_scope')!;
  const dbPath = path.join(root, 'data/crewos.sqlite');
  const db = new CrewDb(dbPath);
  const project = db.createProject({ title: '合成请求账本', demand: '只做离线账本测试', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: node.id, budgetLimitUsd: 2, stepLimitUsd: .5 });
  let calls = 0;
  const executor = new ModelToolExecutor(db, { baseUrl, apiKey: 'fixture-only', model: 'test-model',
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      assert.equal(count(db, project.id, 'agent_attempt_started'), 1, 'attempt must commit before fetch');
      assert.equal(count(db, project.id, 'agent_model_request_started'), calls, 'request intent must commit before fetch');
      return boundary(init, db, project);
    }) as typeof fetch });
  const runner = new WorkflowRunner(db, root, pack, executor);
  return { root, dbPath, db, pack, node, project, executor, runner, calls: () => calls };
}
function count(db: CrewDb, id: string, kind: string): number {
  return (db.raw.prepare('SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind=?').get(id, kind) as { n: number }).n;
}
function marker(db: CrewDb, id: string): Record<string, string> {
  const row = db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_attempt_started'")
    .get(id) as { payload_json: string };
  return JSON.parse(row.payload_json) as Record<string, string>;
}
function noPublication(db: CrewDb, id: string): void {
  for (const table of ['step_checkpoints', 'artifact_revisions']) assert.equal(
    (db.raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE project_id=?`).get(id) as { n: number }).n, 0);
}

test('Messages persist the sent Go session header or explicit local correlation before fetch and reuse it in receipts', async (t) => {
  for (const baseUrl of ['https://opencode.ai/inference/go', 'https://model.test']) await t.test(baseUrl, async () => {
    const source = baseUrl.includes('opencode.ai') ? 'x-opencode-session' : 'local_correlation';
    let correlation: string | undefined;
    const state = await setup(async (init, db, project) => {
      const headers = new Headers(init?.headers);
      const attempt = marker(db, project.id);
      const row = db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_model_request_started'")
        .get(project.id) as { payload_json: string };
      const request = JSON.parse(row.payload_json) as Record<string, unknown>;
      correlation = attempt.providerSessionId;
      assert.match(correlation!, /^crewos-[0-9a-f-]{36}$/);
      assert.equal(attempt.providerSessionSource, source);
      assert.equal(request.providerSessionId, correlation);
      assert.equal(request.providerSessionSource, source);
      assert.equal(headers.get('x-opencode-session'), source === 'x-opencode-session' ? correlation : null);
      return known(.8);
    }, baseUrl);
    try {
      assert.equal((await state.runner.resume(state.project.id)).status, 'budget_paused');
      const row = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_model_usage_receipt'")
        .get(state.project.id) as { payload_json: string };
      const receipt = JSON.parse(row.payload_json) as Record<string, unknown>;
      assert.equal(receipt.providerSessionId, correlation);
      assert.equal(receipt.providerSessionSource, source);
      assert.equal(state.db.getProject(state.project.id)?.spent_usd, .8);
      assert.equal(state.calls(), 1);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  });
});

test('Messages fetch disconnect and absent usage retain known fees and block replay across DB restart', async (t) => {
  for (const variant of ['disconnect', 'missing-usage']) await t.test(variant, async () => {
    let round = 0;
    const state = await setup(async () => {
      if (++round === 1) return known();
      if (variant === 'disconnect') throw new Error('synthetic connection lost');
      return new Response(JSON.stringify({ model: 'test-model', content: [], stop_reason: 'end_turn' }));
    });
    let reopened: CrewDb | undefined;
    let closed = false;
    try {
      await assert.rejects(state.runner.resume(state.project.id), (error: unknown) => error instanceof ToolExecutionError
        && error.outcome === 'unknown' && error.incurredCostUsd === .001);
      const intent = marker(state.db, state.project.id);
      assert.equal(intent.runtime, 'messages-tool-use');
      assert.equal(intent.roleId, state.node.role);
      assert.equal(intent.packHash, state.project.pack_hash);
      assert.equal(intent.packId, state.project.pack_id);
      assert.equal(intent.packVersion, state.project.pack_version);
      assert.match(intent.idempotencyKey!, new RegExp(`^${state.project.id}:${state.node.id}:`));
      assert.equal(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
      assert.equal(state.db.getProject(state.project.id)?.spent_usd, .001);
      assert.equal(count(state.db, state.project.id, 'agent_model_usage_receipt'), 1);
      assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 0);
      noPublication(state.db, state.project.id);
      state.db.close(); closed = true;
      reopened = new CrewDb(state.dbPath);
      let replays = 0;
      const recovered = new WorkflowRunner(reopened, state.root, state.pack, { execute: async () => {
        replays++; throw new Error('MUST_NOT_REPLAY');
      } });
      assert.equal((await recovered.resume(state.project.id)).status, 'failed');
      assert.throws(() => recovered.retryFailed(state.project.id, 'owner'), /RETRY_UNKNOWN_OUTCOME/);
      assert.equal(replays, 0);
      assert.equal(recovered.reconcileUnknownAttempt(state.project.id, 'owner', intent.attemptId!, .002, 'fixture-receipt').spent_usd, .003);
      assert.equal(recovered.reconcileUnknownAttempt(state.project.id, 'owner', intent.attemptId!, .002, 'fixture-receipt').spent_usd, .003);
      assert.throws(() => recovered.reconcileUnknownAttempt(state.project.id, 'owner', intent.attemptId!, .004, 'fixture-receipt'), /RECONCILIATION_CONFLICT/);
      assert.equal(count(reopened, state.project.id, 'agent_attempt_reconciled'), 1);
      assert.equal(recovered.retryFailed(state.project.id, 'owner').status, 'queued');
      assert.equal(replays, 0);
    } finally { reopened?.close(); if (!closed) state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  });
});

test('Messages second-request cancellation preserves stopped through idempotent over-budget reconciliation', async () => {
  let round = 0;
  let stop!: () => void;
  const state = await setup(async (init) => {
    if (++round === 1) return known();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      stop();
    });
  });
  stop = () => { state.db.setProjectState(state.project.id, state.node.id, 'stopped'); state.runner.abort(state.project.id); };
  let reopened: CrewDb | undefined;
  let closed = false;
  try {
    await assert.rejects(state.runner.resume(state.project.id), (error: unknown) => error instanceof ToolExecutionError
      && error.outcome === 'unknown' && error.message === 'MODEL_ABORTED' && error.incurredCostUsd === .001);
    assert.equal(state.db.getProject(state.project.id)?.status, 'stopped');
    assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 0);
    const attempt = marker(state.db, state.project.id).attemptId!;
    state.db.close(); closed = true;
    reopened = new CrewDb(state.dbPath);
    const recovered = new WorkflowRunner(reopened, state.root, state.pack, { execute: async () => { throw new Error('MUST_NOT_REPLAY'); } });
    assert.equal(recovered.reconcileUnknownAttempt(state.project.id, 'owner', attempt, 2, 'fixture-stop-receipt').status, 'stopped');
    assert.equal(recovered.reconcileUnknownAttempt(state.project.id, 'owner', attempt, 2, 'fixture-stop-receipt').spent_usd, 2.001);
    assert.throws(() => recovered.reconcileUnknownAttempt(state.project.id, 'owner', attempt, 2, 'different-reference'), /RECONCILIATION_CONFLICT/);
    assert.equal((await recovered.resume(state.project.id)).status, 'stopped');
    assert.throws(() => recovered.retryFailed(state.project.id, 'owner'), /RETRY_NOT_FAILED/);
    assert.equal(count(reopened, state.project.id, 'budget_paused'), 0);
    noPublication(reopened, state.project.id);
    assert.equal(state.calls(), 2);
  } finally { reopened?.close(); if (!closed) state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Messages durable intent failure rolls back and never calls fetch', async (t) => {
  for (const kind of ['agent_attempt_started', 'agent_model_request_started']) await t.test(kind, async () => {
    const state = await setup(async () => { throw new Error('MUST_NOT_SEND'); });
    const emit = state.db.emitEvent.bind(state.db);
    state.db.emitEvent = (...args: Parameters<CrewDb['emitEvent']>) => {
      const result = emit(...args);
      if (args[1] === kind) throw new Error('synthetic durable write failure');
      return result;
    };
    try {
      await assert.rejects(state.runner.resume(state.project.id), (error: unknown) => error instanceof ToolExecutionError
        && error.outcome === 'not_started' && error.message === 'MODEL_REQUEST_INTENT_FAILED');
      assert.equal(state.calls(), 0);
      assert.equal(count(state.db, state.project.id, 'agent_attempt_started'), 0);
      assert.equal(state.db.getProject(state.project.id)?.spent_usd, 0);
      assert.notEqual(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  });
});

test('Messages receipt persistence failure keeps the known lower bound but remains unknown', async () => {
  const state = await setup(async () => known());
  const emit = state.db.emitEvent.bind(state.db);
  state.db.emitEvent = (...args: Parameters<CrewDb['emitEvent']>) => {
    if (args[1] === 'agent_model_usage_receipt') throw new Error('synthetic receipt failure');
    return emit(...args);
  };
  try {
    await assert.rejects(state.runner.resume(state.project.id), (error: unknown) => error instanceof ToolExecutionError
      && error.outcome === 'unknown' && error.message === 'MODEL_RECEIPT_PERSIST_FAILED');
    assert.equal(state.calls(), 1);
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, .001);
    assert.equal(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
    assert.equal(count(state.db, state.project.id, 'agent_model_usage_receipt'), 0);
    assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 0);
    assert.throws(() => state.runner.retryFailed(state.project.id, 'owner'), /RETRY_UNKNOWN_OUTCOME/);
    noPublication(state.db, state.project.id);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Messages settled budget crossing records evidence once and safely closes the attempt', async () => {
  const state = await setup(async () => known(.8));
  try {
    assert.equal((await state.runner.resume(state.project.id)).status, 'budget_paused');
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, .8);
    assert.equal(count(state.db, state.project.id, 'agent_model_usage_receipt'), 1);
    assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 1);
    noPublication(state.db, state.project.id);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Messages settled errors cannot close intents without all matching lawful usage receipts', async (t) => {
  for (const variant of ['missing-first', 'missing-last', 'wrong-request', 'wrong-attempt', 'wrong-node',
    'wrong-role', 'wrong-runtime', 'wrong-ordinal', 'invalid-cost']) await t.test(variant, async () => {
    let round = 0;
    const state = await setup(async () => known(++round === 1 ? .001 : .8));
    const runner = new WorkflowRunner(state.db, state.root, state.pack, { execute: async (input) => {
      try { return await state.executor.execute(input); }
      catch (error) {
        assert.ok(error instanceof ToolExecutionError && error.outcome === 'settled');
        const rows = state.db.raw.prepare("SELECT seq,payload_json FROM project_events WHERE project_id=? AND kind='agent_model_usage_receipt' ORDER BY seq")
          .all(state.project.id) as Array<{ seq: number; payload_json: string }>;
        assert.equal(rows.length, 2);
        if (variant.startsWith('missing-')) state.db.raw.prepare('DELETE FROM project_events WHERE project_id=? AND seq=?')
          .run(state.project.id, rows[variant === 'missing-first' ? 0 : 1]!.seq);
        else {
          const receipt = JSON.parse(rows[1]!.payload_json) as Record<string, unknown>;
          const changes: Record<string, unknown> = { 'wrong-request': { requestId: randomUUID() },
            'wrong-attempt': { attemptId: randomUUID() }, 'wrong-node': { nodeId: 'another-node' },
            'wrong-role': { roleId: 'another-role' }, 'wrong-runtime': { runtime: 'pi' },
            'wrong-ordinal': { ordinal: 1 }, 'invalid-cost': { costUsd: -1 } };
          state.db.raw.prepare('UPDATE project_events SET payload_json=? WHERE project_id=? AND seq=?')
            .run(JSON.stringify({ ...receipt, ...changes[variant] as object }), state.project.id, rows[1]!.seq);
        }
        throw error;
      }
    } });
    try {
      await assert.rejects(runner.resume(state.project.id), /BUDGET_CIRCUIT_OPEN/);
      assert.equal(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
      assert.equal(state.db.getProject(state.project.id)?.spent_usd, .801);
      assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 0);
      assert.equal(count(state.db, state.project.id, 'budget_paused'), 0);
      assert.throws(() => runner.retryFailed(state.project.id, 'owner'), /RETRY_UNKNOWN_OUTCOME/);
      noPublication(state.db, state.project.id);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  });
});

test('Messages successful returns publish only with complete matching receipt evidence', async (t) => {
  for (const corrupt of [false, true]) await t.test(corrupt ? 'missing receipt' : 'complete receipts', async () => {
    let round = 0;
    const state = await setup(async () => new Response(JSON.stringify({ model: 'test-model',
      stop_reason: ++round === 1 ? 'tool_use' : 'end_turn', content: round === 1 ? [
        { type: 'tool_use', id: 'skill', name: 'load_skill', input: { skill: 'scope-clarify-and-dispatch' } },
        { type: 'tool_use', id: 'scope', name: 'write_file', input: { scope: 'output', artifact_id: 'scope_brief', content: '# 合成范围\n仅做账本测试。' } },
        { type: 'tool_use', id: 'questions', name: 'submit_questions', input: { questions: [] } },
      ] : [{ type: 'text', text: '完成' }], usage: { input_tokens: 10, output_tokens: 4, cost: .001 } })));
    const runner = new WorkflowRunner(state.db, state.root, state.pack, { execute: async (input) => {
      const result = await state.executor.execute(input);
      if (corrupt) state.db.raw.prepare(`DELETE FROM project_events WHERE project_id=? AND kind='agent_model_usage_receipt'
        AND json_extract(payload_json,'$.ordinal')=2`).run(state.project.id);
      return result;
    } });
    try {
      if (corrupt) {
        await assert.rejects(runner.resume(state.project.id), /MODEL_RECEIPT_LEDGER_INCOMPLETE/);
        assert.equal(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
        assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 0);
        assert.throws(() => runner.retryFailed(state.project.id, 'owner'), /RETRY_UNKNOWN_OUTCOME/);
        noPublication(state.db, state.project.id);
      } else {
        assert.equal((await runner.resume(state.project.id)).status, 'waiting_gate');
        assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 1);
        assert.equal((state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
          .get(state.project.id) as { n: number }).n, 1);
      }
      assert.equal(state.db.getProject(state.project.id)?.spent_usd, .002);
      assert.equal(state.calls(), 2);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  });
});

test('Messages cancellation after intent but before any fetch can safely close not_started', async () => {
  const state = await setup(async () => { throw new Error('MUST_NOT_SEND'); });
  const emit = state.db.emitEvent.bind(state.db);
  state.db.emitEvent = (...args: Parameters<CrewDb['emitEvent']>) => {
    const result = emit(...args);
    if (args[1] === 'agent_model_request_started') {
      state.db.setProjectState(state.project.id, state.node.id, 'stopped');
      state.runner.abort(state.project.id);
    }
    return result;
  };
  try {
    await assert.rejects(state.runner.resume(state.project.id), (error: unknown) => error instanceof ToolExecutionError
      && error.outcome === 'not_started' && error.incurredCostUsd === 0);
    assert.equal(state.db.getProject(state.project.id)?.status, 'stopped');
    assert.equal(state.calls(), 0);
    assert.equal(count(state.db, state.project.id, 'agent_model_request_started'), 1);
    assert.equal(count(state.db, state.project.id, 'agent_model_usage_receipt'), 0);
    assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 1);
    assert.equal(count(state.db, state.project.id, 'agent_attempt_unknown_outcome'), 0);
    noPublication(state.db, state.project.id);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('trusted unknown without a matching intent fails closed before budget handling', async () => {
  const state = await setup(async () => { throw new Error('MUST_NOT_SEND'); });
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, { execute: async () => {
      throw new RuntimeExecutionError('BUDGET_CIRCUIT_OPEN', .001, 'fixture', 1, 1, 0,
        { attemptId: randomUUID(), outcome: 'unknown' });
    } });
    await assert.rejects(runner.resume(state.project.id), /BUDGET_CIRCUIT_OPEN/);
    assert.equal(state.db.getProject(state.project.id)?.status, 'failed');
    assert.equal(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
    assert.equal(count(state.db, state.project.id, 'agent_attempt_contract_error'), 1);
    assert.equal(count(state.db, state.project.id, 'budget_paused'), 0);
    assert.throws(() => runner.retryFailed(state.project.id, 'owner'), /RETRY_UNKNOWN_OUTCOME/);
    assert.equal(state.calls(), 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Messages trusted unknown takes precedence over a budget error with matching or mismatched intent', async (t) => {
  for (const mismatch of [false, true]) await t.test(mismatch ? 'mismatched attempt' : 'matching attempt', async () => {
    let round = 0;
    const state = await setup(async (_init, db, project) => {
      if (++round === 1) return known();
      throw new ToolExecutionError('BUDGET_CIRCUIT_OPEN', .001, 10, 4, 0, 'test-model', {
        attemptId: mismatch ? randomUUID() : marker(db, project.id).attemptId, outcome: 'unknown',
      });
    });
    try {
      await assert.rejects(state.runner.resume(state.project.id), /BUDGET_CIRCUIT_OPEN/);
      assert.equal(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
      assert.equal(state.db.getProject(state.project.id)?.spent_usd, .001);
      assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 0);
      assert.equal(count(state.db, state.project.id, 'budget_paused'), 0);
      assert.equal(count(state.db, state.project.id, 'agent_attempt_contract_error'), mismatch ? 1 : 0);
      assert.throws(() => state.runner.retryFailed(state.project.id, 'owner'), /RETRY_UNKNOWN_OUTCOME/);
      noPublication(state.db, state.project.id);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  });
});

test('stopped Messages reconciliation requires matching pack, role and persisted request binding', async (t) => {
  for (const field of ['packId', 'packVersion', 'packHash', 'roleId', 'runtime', 'idempotencyKey', 'missing-request']) {
    await t.test(field, async () => {
      const state = await setup(async () => { throw new Error('synthetic disconnect'); });
      try {
        await assert.rejects(state.runner.resume(state.project.id), /MODEL_REQUEST_FAILED/);
        const intent = marker(state.db, state.project.id);
        if (field === 'missing-request') state.db.raw.prepare("DELETE FROM project_events WHERE project_id=? AND kind='agent_model_request_started'")
          .run(state.project.id);
        else state.db.raw.prepare("UPDATE project_events SET payload_json=? WHERE project_id=? AND kind='agent_attempt_started'")
          .run(JSON.stringify({ ...intent, [field]: 'mismatched-binding' }), state.project.id);
        state.db.setProjectState(state.project.id, state.node.id, 'stopped');
        assert.throws(() => state.runner.reconcileUnknownAttempt(state.project.id, 'owner', intent.attemptId!, .002, 'cannot-accept'),
          /ATTEMPT_RECONCILIATION_STATE_INVALID/);
        assert.equal(state.db.getProject(state.project.id)?.spent_usd, 0);
        assert.equal(state.db.getProject(state.project.id)?.status, 'stopped');
        assert.equal(count(state.db, state.project.id, 'agent_attempt_reconciled'), 0);
        assert.equal(count(state.db, state.project.id, 'agent_attempt_closed'), 0);
      } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
    });
  }
});

test('Messages rejection before any outbound request has a not_started outcome and no intent', async () => {
  const state = await setup(async () => { throw new Error('MUST_NOT_SEND'); });
  try {
    const workspace = await prepareRoleWorkspace(state.root, state.pack.manifest.id, state.project.id, state.node.role!);
    await assert.rejects(state.executor.execute({ project: state.project, node: state.node, pack: state.pack, workspace,
      idempotencyKey: 'never-sent', signal: AbortSignal.abort(new Error('synthetic cancellation')) }),
    (error: unknown) => error instanceof ToolExecutionError && error.outcome === 'not_started');
    assert.equal(state.calls(), 0);
    assert.equal(count(state.db, state.project.id, 'agent_attempt_started'), 0);
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});
