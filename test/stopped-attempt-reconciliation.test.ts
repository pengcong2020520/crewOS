import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

async function setup(runtime = 'pi') {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-stopped-reconciliation-'));
  const packDir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const manifest = path.join(packDir, 'crew.yaml');
  await writeFile(manifest, (await readFile(manifest, 'utf8')).replaceAll('runtime: messages-tool-use', `runtime: ${runtime}`));
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '合成取消账单', demand: '只用于取消与账单回归',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: 'clarify_scope',
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  let calls = 0;
  const runner = new WorkflowRunner(db, root, pack, { execute: async () => {
    calls++; throw new Error('MUST_NOT_REPLAY');
  } });
  const attemptId = randomUUID();
  const seed = (marker: Record<string, unknown> = {}) => {
    db.emitEvent(project.id, 'agent_attempt_started', { attemptId, attemptNo: 1,
      nodeId: 'clarify_scope', roleId: 'coordinator', runtime: 'pi', idempotencyKey: 'synthetic-lineage', ...marker });
    db.addCost(project.id, .00108991);
    db.setProjectState(project.id, 'clarify_scope', 'stopped');
  };
  return { root, db, pack, project, runner, attemptId, seed, calls: () => calls };
}

function budget(db: CrewDb, projectId: string): string {
  return handleSlash(db, new Lanes(), { text: '/budget', chatId: 'test-chat', rootId: 'test-root',
    actorId: 'owner', currentProject: db.getProject(projectId) }).text ?? '';
}

test('a stopped real Pi attempt can reconcile after restart without replaying or restoring work', async () => {
  const state = await setup();
  let reopened: CrewDb | undefined;
  let originalClosed = false;
  try {
    let entered!: () => void;
    const began = new Promise<void>((resolve) => { entered = resolve; });
    let settle!: () => void;
    const listeners = new Set<(event: AgentSessionEvent) => void>();
    const executor = new PiAgentExecutor(state.db, { providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture',
      createSession: async () => ({ state: { messages: [] },
        subscribe: (listener: (event: AgentSessionEvent) => void) => {
          listeners.add(listener); return () => { listeners.delete(listener); };
        },
        prompt: async () => {
          for (const listener of listeners) listener({ type: 'message_end', message: { role: 'assistant', model: 'gpt-6-luna',
            usage: { input: 100, output: 30, cacheRead: 10, cacheWrite: 0,
              cost: { total: .00108991, totalFromProvider: true } }, stopReason: 'stop' } as never });
          const waiting = new Promise<void>((resolve) => { settle = resolve; });
          entered(); await waiting;
        }, abort: async () => { settle?.(); }, dispose: () => {},
      } as unknown as AgentSession) });
    const active = new WorkflowRunner(state.db, state.root, state.pack, executor);
    const rejection = assert.rejects(active.resume(state.project.id), /PI_ABORTED/);
    await began;
    state.db.setProjectState(state.project.id, 'clarify_scope', 'stopped');
    active.abort(state.project.id);
    await rejection;
    const started = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_attempt_started'")
      .get(state.project.id) as { payload_json: string };
    const attemptId = (JSON.parse(started.payload_json) as { attemptId: string }).attemptId;
    assert.ok(Math.abs(state.db.getProject(state.project.id)!.spent_usd - .00108991) < 1e-12);
    assert.match(budget(state.db, state.project.id), /存在尚未结清的模型请求/);
    state.db.close(); originalClosed = true;
    reopened = new CrewDb(path.join(state.root, 'data/crewos.sqlite'));
    let replayCalls = 0;
    const runner = new WorkflowRunner(reopened, state.root, state.pack, { execute: async () => {
      replayCalls++; throw new Error('MUST_NOT_REPLAY');
    } });
    const reconciled = runner.reconcileUnknownAttempt(state.project.id, 'owner', attemptId, .002, 'synthetic-provider-receipt');
    assert.equal(reconciled.status, 'stopped');
    assert.equal(reconciled.error_message, null);
    assert.ok(Math.abs(reconciled.spent_usd - .00308991) < 1e-12);
    assert.doesNotMatch(budget(reopened, state.project.id), /存在尚未结清的模型请求/);
    assert.equal(runner.reconcileUnknownAttempt(state.project.id, 'owner', attemptId, .002,
      'synthetic-provider-receipt').spent_usd, reconciled.spent_usd);
    assert.throws(() => runner.reconcileUnknownAttempt(state.project.id, 'owner', attemptId, .003,
      'synthetic-provider-receipt'), /ATTEMPT_RECONCILIATION_CONFLICT/);
    assert.throws(() => runner.retryFailed(state.project.id, 'owner'), /RETRY_NOT_FAILED/);
    assert.equal((await runner.resume(state.project.id)).status, 'stopped');
    assert.equal(replayCalls, 0);
    for (const table of ['step_checkpoints', 'artifact_revisions', 'project_execution_leases']) {
      assert.equal(reopened.raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE project_id=?`).get(state.project.id)!.n, 0);
    }
    for (const kind of ['agent_attempt_closed', 'agent_attempt_reconciled']) {
      assert.equal(reopened.raw.prepare('SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind=?')
        .get(state.project.id, kind)!.n, 1);
    }
  } finally { reopened?.close(); if (!originalClosed) state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('reconciliation beyond the budget preserves stopped and cannot expose budget restart', async () => {
  const state = await setup();
  try {
    state.seed();
    const result = state.runner.reconcileUnknownAttempt(state.project.id, 'owner', state.attemptId, 2.5, 'synthetic-over-budget');
    assert.ok(result.spent_usd > result.budget_limit_usd);
    assert.equal(result.status, 'stopped');
    assert.equal(result.error_message, null);
    assert.throws(() => state.runner.restartBudgetPaused(state.project.id, 'owner', 80, 350, 'no-restart'), /BUDGET_RESTART_NOT_PAUSED/);
    assert.equal((await state.runner.resume(state.project.id)).status, 'stopped');
    assert.equal(state.calls(), 0);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_execution_budget_paused'")
      .get(state.project.id)!.n, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('stopped reconciliation rejects missing or mismatched Pi evidence, owner, pack and lease without accounting', async (t) => {
  for (const variant of ['missing', 'closed', 'other-runtime', 'other-role', 'other-node', 'messages-role',
    'wrong-owner', 'wrong-attempt', 'active-lease', 'changed-pack', 'queued']) {
    await t.test(variant, async () => {
      const state = await setup(variant === 'messages-role' ? 'messages-tool-use' : 'pi');
      try {
        if (variant === 'missing') state.db.setProjectState(state.project.id, 'clarify_scope', 'stopped');
        else state.seed(variant === 'other-runtime' ? { runtime: 'messages-tool-use' }
          : variant === 'other-role' ? { roleId: 'spec-architect' }
            : variant === 'other-node' ? { nodeId: 'design_contract' } : {});
        if (variant === 'closed') state.db.emitEvent(state.project.id, 'agent_attempt_closed', { attemptId: state.attemptId });
        if (variant === 'active-lease') state.db.raw.prepare('INSERT INTO project_execution_leases (project_id,owner_token,expires_at_ms) VALUES (?,?,?)')
          .run(state.project.id, 'other-process', Date.now() + 60_000);
        if (variant === 'changed-pack') {
          const manifest = path.join(state.pack.dir, 'crew.yaml');
          await writeFile(manifest, (await readFile(manifest, 'utf8')) + '\n# changed after stop\n');
        }
        if (variant === 'queued') state.db.setProjectState(state.project.id, 'clarify_scope', 'queued');
        const before = state.db.getProject(state.project.id);
        const events = state.db.raw.prepare('SELECT count(*) AS n FROM project_events WHERE project_id=?').get(state.project.id)!.n;
        assert.throws(() => state.runner.reconcileUnknownAttempt(state.project.id,
          variant === 'wrong-owner' ? 'intruder' : 'owner', variant === 'wrong-attempt' ? randomUUID() : state.attemptId,
          .002, 'synthetic-rejected-receipt'), /ATTEMPT_RECONCILIATION_(?:FORBIDDEN|STATE_INVALID|ID_MISMATCH|IN_FLIGHT)/);
        assert.deepEqual(state.db.getProject(state.project.id), before);
        assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM project_events WHERE project_id=?').get(state.project.id)!.n, events);
        assert.equal(state.calls(), 0);
      } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
    });
  }
});
