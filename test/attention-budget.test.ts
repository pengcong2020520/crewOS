import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DurableRuntimeExecutor } from '../apps/server/src/agents/durable-runtime-executor.js';
import { PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import { readProjectBillingSnapshot } from '../apps/server/src/web/project-billing.js';
import { attentionFixture, getConsole } from './helpers/attention.js';

type Fixture = Awaited<ReturnType<typeof attentionFixture>>;
const raise = '/budget raise step=0.80 total=3.00 restart';
const summary = (f: Fixture) => JSON.stringify(f.summaries.get('summary-root'));
async function query(f: Fixture, command: '/status' | '/budget', actor = 'owner') {
  await f.send('query-' + f.messages.length, command, 'root', actor);
  const response = f.messages.at(-1)!;
  assert.equal(response.options?.replyTo, 'root');
  return response.text;
}

test('the configured warning reaches the existing summary and queries once, including after restart', async t => {
  const f = await attentionFixture(t);
  const project = f.create();
  f.state.db.raw.prepare('UPDATE projects SET budget_limit_usd=? WHERE id=?').run(.45, project.id);
  f.settings.cost = .37;
  await f.connect();
  assert.equal(f.state.db.getProject(project.id)?.status, 'waiting_gate');
  assert.equal(f.settings.summarySends, 1);
  assert.equal(f.messages.length, 0);
  assert.match(summary(f), /预算预警|接近.*预算/);
  assert.match(summary(f), /\$0\.3700.*\$0\.45/);
  assert.match(await query(f, '/status'), /预警|接近.*预算/);
  assert.match(await query(f, '/budget'), /预警|接近.*预算/);
  const api = await getConsole(f, '/api/snapshot', 'owner');
  assert.equal(api.body.projects[0].budgetWarning, true);
  await f.restart();
  assert.equal(f.settings.summarySends, 1);
  assert.equal(f.messages.length, 2);
  assert.equal(f.patches.filter(patch => /预算预警|接近.*预算/.test(JSON.stringify(patch.card))).length, 1);
  assert.equal(f.settings.executions, 1);
  assert.equal(f.state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='budget_warning'").get()?.n, 1);
  assert.equal(f.state.db.getProject(project.id)?.spent_usd, .37);
});

for (const kind of ['单步', '累计']) {
  test('confirmed ' + kind + ' limit pause is visible in the original card, web and status without rebilling', async t => {
    const f = await attentionFixture(t);
    const p = f.create();
    if (kind === '累计') f.state.db.raw.prepare('UPDATE projects SET budget_limit_usd=.40 WHERE id=?').run(p.id);
    f.settings.cost = kind === '单步' ? .41 : .4;
    await f.connect();
    assert.equal(f.state.db.getProject(p.id)?.status, 'budget_paused');
    assert.equal(f.sends.length + f.messages.length, 0);
    const detail = await getConsole(f, '/api/projects/' + p.id, 'owner');
    for (const text of [summary(f), await query(f, '/status'), await query(f, '/budget'), detail.content]) {
      assert.match(text, new RegExp(kind + '.*(上限|限额|超出)'));
      assert.match(text, /核对|预算调整|提高预算|停止项目/);
      assert.doesNotMatch(text, /按项目话题中的说明|BUDGET_CIRCUIT|费用待核对/);
    }
    await f.restart();
    assert.equal(f.settings.executions, 1);
    assert.equal(f.settings.summarySends, 1);
    assert.equal(f.state.db.getProject(p.id)?.spent_usd, f.settings.cost);
    const bill = readProjectBillingSnapshot(f.state.db, p.id)!.billing;
    assert.equal(bill.totalEntries, 1);
    assert.equal(bill.explainedUsd, f.settings.cost);
  });
}

test('actual Pi reserve rejects before session creation and offers only an explicit owner restart', async t => {
  let calls = 0;
  const f = await attentionFixture(t, db => new DurableRuntimeExecutor(db, 'pi', new PiAgentExecutor(db, {
    providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture-only',
    brokerFetchImpl: async () => { calls++; throw new Error('NO_TRANSPORT'); },
    createSession: async () => { calls++; throw new Error('NO_SESSION'); },
  })));
  const p = f.create();
  f.state.db.raw.prepare('UPDATE projects SET step_limit_usd=.01 WHERE id=?').run(p.id);
  await f.connect();
  assert.equal(calls, 0);
  assert.equal(f.state.db.getProject(p.id)?.status, 'budget_paused');
  assert.equal(f.state.db.raw.prepare('SELECT state FROM runtime_attempts').get()?.state, 'not_started');
  const budget = await query(f, '/budget');
  for (const text of [budget, summary(f), await query(f, '/status')]) {
    assert.match(text, /未发出|未发送/);
    assert.doesNotMatch(text, /已用尽|费用待核对|已扣费/);
  }
  assert.match(budget, /\/budget raise .*step=.*total=.*restart/);
  assert.match(budget, /重新.*计费/);
  await f.send('peer-raise', raise, 'root', 'peer');
  assert.equal(f.state.db.getProject(p.id)?.step_limit_usd, .01);
  await f.restart();
  assert.equal(f.state.db.getProject(p.id)?.spent_usd, 0);
  assert.equal(f.settings.summarySends, 1);
  assert.equal(calls, 0);
  const { runner, db } = f.state;
  assert.equal(runner.restartBudgetPaused(p.id, 'owner', 80, 300, 'explicit').priorAttemptCostUsd, 0);
  assert.equal(runner.restartBudgetPaused(p.id, 'owner', 80, 300, 'explicit').duplicate, true);
  assert.equal(db.getProject(p.id)?.status, 'queued');
  assert.equal(calls, 0);
});

for (const cost of [0, .03]) {
  test('unknown post-dispatch budget outcome with known partial ' + cost + ' blocks all restarts', async t => {
    let calls = 0;
    const f = await attentionFixture(t, db => new DurableRuntimeExecutor(db, 'pi', {
      budgetRestartMode: 'new-attempt-with-draft',
      execute: async input => {
        input.runtimeAttempt!.markDispatched();
        calls++;
        throw new RuntimeExecutionError('BUDGET_CIRCUIT_OPEN', cost, 'fixture', 5, 3, 0, { outcome: 'not_started' });
      },
    }));
    const p = f.create();
    await f.connect();
    assert.equal(f.state.db.raw.prepare('SELECT state FROM runtime_attempts').get()?.state, 'unknown');
    await f.restart();
    const { db, runner, actions } = f.state;
    assert.equal(db.getProject(p.id)?.status, 'budget_paused');
    assert.equal(db.getProject(p.id)?.spent_usd, cost);
    assert.throws(() => runner.restartBudgetPaused(p.id, 'owner', 80, 300, 'direct'), /BUDGET_RESTART_COST_UNKNOWN|UNSETTLED/);
    assert.equal(calls, 1);
    const response = await actions.execute({ actorUnionId: 'owner', chatId: 'chat' },
      { requestId: 'd9860d11-fd38-4733-a965-966c761d53f2', action: 'budget_raise', projectId: p.id, stepCents: 80, totalCents: 300 });
    assert.equal(response.ok, false);
    const detail = await getConsole(f, '/api/projects/' + p.id, 'owner');
    for (const text of [summary(f), await query(f, '/status'), await query(f, '/budget'), response.message, detail.content]) {
      assert.match(text, /费用待核对|费用未核定/);
      assert.match(text, /管理员/);
      assert.doesNotMatch(text, /未发出|未发送|\/budget raise|已用尽/);
    }
    assert.equal(detail.body.billing.unsettledRuntime.attempts, 1);
    assert.equal(detail.body.billing.unsettledRuntime.chargedPartialUsd, cost);
    assert.equal(detail.body.billing.explainedUsd, cost);
    for (let i = 0; i < 2; i++) await f.send('denied-raise', raise, 'root');
    await f.connection.drain();
    assert.equal(calls, 1);
    assert.equal(db.getProject(p.id)?.step_limit_usd, .4);
    assert.equal(db.getProject(p.id)?.status, 'budget_paused');
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='budget_attempt_restarted'").get()?.n, 0);
    assert.equal(f.settings.summarySends, 1);
  });
}

async function pauseThenResume(t: import('node:test').TestContext, local = false) {
  let calls = 0;
  const f = await attentionFixture(t, db => new DurableRuntimeExecutor(db, 'pi', {
    budgetRestartMode: 'new-attempt-with-draft',
    execute: async input => {
      calls++;
      if (calls === 1 && local) throw new RuntimeExecutionError('BUDGET_CIRCUIT_OPEN', 0, 'fixture', 0, 0, 0, { outcome: 'not_started' });
      input.runtimeAttempt!.markDispatched();
      const usageProof = { source: 'broker_receipts' as const, requestKey: input.idempotencyKey,
        receiptSha256: 'a'.repeat(64), settled: true as const, usageComplete: true as const };
      if (calls === 1) throw new RuntimeExecutionError('BUDGET_CIRCUIT_OPEN', .41, 'fixture', 8, 5, 0, { outcome: 'settled', usageProof });
      return { costUsd: .04, inputTokens: 7, outputTokens: 6, cacheReadTokens: 0, modelUsed: 'fixture', usageProof,
        artifacts: { scope_brief: '# 范围', clarify_questions: '[]' } };
    },
  }));
  const p = f.create();
  await f.connect();
  assert.equal(f.state.db.getProject(p.id)?.status, 'budget_paused');
  assert.equal(calls, 1);
  return { f, p, count: () => calls };
}

for (const local of [true, false]) {
  test('an explicit owner raise explains the previous attempt and charges only the new run once, local=' + local, async t => {
    const { f, p, count } = await pauseThenResume(t, local);
    await f.restart();
    assert.match(await query(f, '/budget'), /\/budget raise/);
    await f.send('confirmed', raise, 'root');
    await f.connection.drain();
    const response = f.messages.find(m => /可能再次计费/.test(m.text) && /单步上限.*→/.test(m.text))?.text ?? '';
    if (local) {
      assert.match(response, /未发出|未发送/);
      assert.doesNotMatch(response, /上一轮已计费/);
    } else assert.match(response, /上一轮已计费 \$0\.4100/);
    await f.send('confirmed', raise, 'root');
    await f.connection.drain();
    await f.restart();
    assert.equal(count(), 2);
    assert.equal(f.state.db.getProject(p.id)?.status, 'waiting_gate');
    assert.equal(f.state.db.getProject(p.id)?.spent_usd.toFixed(2), local ? '0.04' : '0.45');
    assert.equal(f.state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='budget_attempt_restarted'").get()?.n, 1);
    assert.equal(f.sends.length, 1);
  });
}

for (const corruption of ['missing proof', 'another request', 'partial charge', 'contradictory dispatch']) {
  test('a budget pause event alone cannot authorize another charge with ' + corruption, async t => {
    const { f, p, count } = await pauseThenResume(t, corruption === 'contradictory dispatch');
    const { db } = f.state;
    if (corruption === 'missing proof') db.raw.prepare('UPDATE runtime_attempts SET usage_proof_json=NULL').run();
    if (corruption === 'another request') db.raw.prepare("UPDATE runtime_attempts SET request_key='different'").run();
    if (corruption === 'partial charge') db.raw.prepare('UPDATE runtime_attempts SET charged_usd=.10').run();
    if (corruption === 'contradictory dispatch') db.raw.prepare('UPDATE runtime_attempts SET dispatched_at=updated_at').run();
    await f.restart();
    assert.throws(() => f.state.runner.restartBudgetPaused(p.id, 'owner', 80, 300, 'manual'), /BUDGET_RESTART_COST_UNKNOWN/);
    await f.send('hold', raise, 'root');
    await f.connection.drain();
    for (const text of [summary(f), await query(f, '/budget'), await query(f, '/status')]) {
      assert.match(text, /费用待核对/);
      assert.doesNotMatch(text, /未发出|\/budget raise/);
    }
    assert.equal(f.state.db.getProject(p.id)?.step_limit_usd, .4);
    assert.equal(count(), 1);
  });
}
