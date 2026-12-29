import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { DurableRuntimeExecutor } from '../apps/server/src/agents/durable-runtime-executor.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { BusinessExperience } from '../apps/server/src/gateway/business-experience.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';
import { RoleDiscussion, type RoleDiscussionOptions } from '../apps/server/src/agents/role-discussion.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function eventually(predicate: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
  assert.fail(description);
}
function message(id: string, text: string, rootId?: string, actor = 'owner', chatId = 'chat'): NormalizedMessage {
  return { messageId: id, chatId, chatType: 'group', senderId: `open-${actor}`, content: text,
    rawContentType: 'text', resources: [], rootId, mentions: [], mentionAll: false, mentionedBot: true,
    createTime: Date.now(), raw: { sender: { sender_id: { union_id: actor, open_id: `open-${actor}` } } } };
}

async function fixture(t: TestContext, roleExecute?: RoleDiscussionOptions['execute']) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-slash-summary-'));
  await cp(path.resolve('crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  const lanes = new Lanes();
  const started = deferred(), cancelled = deferred(), billingReleased = deferred();
  const stopAckStarted = deferred(), stopAckReleased = deferred();
  let calls = 0, roleCalls = 0, signal: AbortSignal | undefined, holdAck = false, failAck = false, failPatches = false;
  let failNextPatch = false;
  const roleDiscussion = roleExecute ? new RoleDiscussion(db, {
    baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'fixture-only', model: 'gpt-6-luna', repoRoot: root,
    execute: (...args) => { roleCalls++; return roleExecute(...args); },
  }) : undefined;
  const runtimes = new PackRuntimeRegistry(db, root, pack => new WorkflowRunner(db, root, pack,
    new DurableRuntimeExecutor(db, 'pi', {
      execute: async input => {
        calls++; signal = input.signal; input.runtimeAttempt!.markDispatched(); started.resolve();
        await new Promise<void>(resolve => {
          if (input.signal.aborted) resolve(); else input.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        cancelled.resolve();
        // Model cancellation can settle its already-incurred usage after /stop's
        // first UI update. Use the real runner to commit that late cost.
        await billingReleased.promise;
        throw new RuntimeExecutionError('PI_ABORTED', .07, 'gpt-6-luna', 10, 5, 0, {
          outcome: 'settled',
          usageProof: {
            source: 'broker_receipts',
            requestKey: input.idempotencyKey,
            receiptSha256: createHash('sha256').update(`cancel:${input.idempotencyKey}`).digest('hex'),
            settled: true,
            usageComplete: true,
          },
        });
      },
    }), lanes), undefined, new Set(['pi']));
  for (const chatId of ['chat', 'other-chat']) runtimes.seedChannel(chatId, 'feishu', '合成测试群', 'mvp-brief-spec-crew', 2, .4);
  const runtime = await runtimes.forChat('chat');
  const configuration = new ChannelConfiguration(db, runtimes, {
    allowedChatIds: new Set(['chat', 'other-chat']), adminUnionIds: new Set(['owner']),
  });
  const actions = new BusinessActions(db, configuration, runtimes, lanes);
  let experience = new BusinessExperience(db, actions, runtimes);
  const handlers = new Map<string, (event: never) => unknown>();
  const cards = new Map<string, unknown>(), uuids = new Map<string, string>();
  const patches: Array<{ messageId: string; card: unknown; accepted: boolean }> = [];
  const sent: string[] = [];
  let sequence = 0;
  const remote = {
    on: (name: string, handler: (event: never) => unknown) => { handlers.set(name, handler); },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, content: { text?: string; card?: unknown }) => {
      const text = content.text ?? '';
      if (text.includes('已停止')) {
        stopAckStarted.resolve();
        if (holdAck) await stopAckReleased.promise;
        if (failAck) throw new Error('FAKE_STOP_ACK_UNAVAILABLE');
      }
      sent.push(text);
      return { messageId: `reply-${++sequence}` };
    },
    updateCard: async (messageId: string, card: unknown) => {
      const accepted = !failNextPatch && (!failPatches || !JSON.stringify(card).includes('已停止'));
      failNextPatch = false;
      patches.push({ messageId, card: structuredClone(card), accepted });
      if (!accepted) throw new Error('FAKE_STOP_SUMMARY_UNAVAILABLE');
      assert.ok(cards.has(messageId), 'A summary patch must target the existing card');
      cards.set(messageId, structuredClone(card));
    },
    rawClient: { im: { message: { reply: async (request: { data: { uuid: string; content: string } }) => {
      let messageId = uuids.get(request.data.uuid);
      if (!messageId) {
        messageId = `summary-${++sequence}`; uuids.set(request.data.uuid, messageId);
        cards.set(messageId, JSON.parse(request.data.content));
      }
      return { code: 0, data: { message_id: messageId } };
    } } } },
  } as unknown as LarkChannel;
  const connect = () => connectBusinessChannel({ appId: 'fixture-app', appSecret: 'fixture-only', domain: 'feishu',
    db, lanes, runtimes, runner: runtime.runner, businessExperience: experience, roleDiscussion,
    deliveryRetryDelaysMs: { initial: 5, max: 10 },
    ingress: { allowedGroupChats: new Set(['chat', 'other-chat']), pack: runtime.pack, packHash: runtime.packHash },
    channelFactory: () => remote });
  let connection = await connect();
  const receive = (input: NormalizedMessage) => Promise.resolve(handlers.get('message')!(input as never));
  const summary = (id: string) => db.raw.prepare('SELECT message_id,project_status,render_hash FROM business_project_summaries WHERE project_id=?')
    .get(id) as { message_id: string; project_status: string; render_hash: string | null };
  t.after(async () => {
    holdAck = false; stopAckReleased.resolve(); billingReleased.resolve();
    for (const row of db.raw.prepare('SELECT id FROM projects').all() as Array<{ id: string }>) runtime.runner.abort(row.id);
    await connection.disconnect(); db.close(); await rm(root, { recursive: true, force: true });
  });
  const start = async () => {
    await receive(message('root', '/new 合成急停验收，不访问真实外部系统'));
    await started.promise;
    const project = db.getProjectByThread('chat', 'root')!;
    await eventually(() => Boolean(summary(project.id)?.render_hash), 'Initial summary was not confirmed');
    return project;
  };
  return { db, cards, patches, sent, uuids, runtime, start, receive, summary, cancelled, billingReleased,
    stopAckStarted, stopAckReleased, calls: () => calls, signal: () => signal,
    roleDiscussion, roleCalls: () => roleCalls, failNextPatch: () => { failNextPatch = true; },
    holdAck: () => { holdAck = true; }, failPresentation: () => { failAck = true; failPatches = true; },
    pending: () => experience.pendingSummaryIds(), drain: () => connection.drain(),
    sync: (projectId: string) => experience.sync(projectId, remote),
    restart: async () => {
      await connection.disconnect(); failAck = false; failPatches = false;
      experience = new BusinessExperience(db, actions, runtimes);
      connection = await connect(); await connection.drain();
    },
  };
}

for (const outcome of ['answered', 'over-budget', 'cancelled'] as const) {
  test(`settled ${outcome} role discussion refreshes the original completed-project summary without workflow execution`, async t => {
    const roleStarted = deferred(), releaseRole = deferred();
    const cost = outcome === 'over-budget' ? .5 : .07;
    const f = await fixture(t, async () => {
      roleStarted.resolve(); await releaseRole.promise;
      return { text: '合成角色答复', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0,
        model: 'gpt-6-luna', estimatedCostUsd: cost };
    });
    t.after(() => releaseRole.resolve());
    const project = f.db.createProject({ title: '已完成项目角色讨论', demand: '验证角色费用展示', chatId: 'chat', rootId: 'role-root',
      ownerId: 'owner', packId: f.runtime.pack.manifest.id, packVersion: f.runtime.pack.manifest.version,
      packHash: f.runtime.packHash, entryNodeId: f.runtime.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .4 });
    f.db.setProjectState(project.id, project.current_node_id, 'done');
    f.db.addCost(project.id, .03);
    await f.sync(project.id);
    const messageId = f.summary(project.id).message_id;
    assert.match(JSON.stringify(f.cards.get(messageId)), /\$0\.0300/);
    // A presentation failure must retry this same card and preserve done + billing.
    if (outcome === 'answered') f.failNextPatch();
    await f.receive(message('role-question', '#架构师 请解释当前项目', 'role-root'));
    await roleStarted.promise;
    if (outcome === 'cancelled') f.roleDiscussion!.abort(project.id);
    releaseRole.resolve();
    const expected = `$${(.03 + cost).toFixed(4)}`;
    await eventually(() => JSON.stringify(f.cards.get(messageId)).includes(expected), 'Role usage left the original summary budget stale');
    assert.equal(f.db.getProject(project.id)?.spent_usd, .03 + cost);
    assert.equal(f.db.getProject(project.id)?.status, 'done');
    assert.equal(f.summary(project.id).project_status, 'done');
    assert.equal(f.summary(project.id).message_id, messageId);
    assert.equal(f.db.raw.prepare('SELECT COUNT(*) AS n FROM projects').get()!.n, 1);
    assert.equal(f.uuids.size, 1, 'Role discussion cannot create a second summary');
    assert.equal(f.calls(), 0, 'Discussion presentation cannot schedule workflow execution');
    assert.equal(f.roleCalls(), 1);
    const events = f.db.raw.prepare('SELECT kind FROM project_events WHERE project_id=?').all(project.id) as Array<{ kind: string }>;
    assert.equal(events.filter(event => event.kind === 'role_chat_usage').length, 1);
    assert.equal(events.filter(event => event.kind === 'role_chat_reply').length, outcome === 'answered' ? 1 : 0);
    if (outcome === 'answered') {
      assert.ok(f.sent.some(text => text.includes('合成角色答复')));
      assert.ok(f.patches.some(patch => patch.messageId === messageId && !patch.accepted));
    } else {
      assert.ok(f.sent.some(text => text.includes(outcome === 'over-budget' ? '讨论预算不足' : '角色讨论未完成')));
      assert.ok(f.sent.every(text => !text.includes('合成角色答复')));
    }
  });
}

test('text stop updates the same summary before a slow ACK and refreshes cancelled usage after settlement', async t => {
  const f = await fixture(t), project = await f.start();
  f.db.addCost(project.id, .03); // Earlier billed work must survive this cancellation's incremental charge.
  await f.sync(project.id);
  const messageId = f.summary(project.id).message_id;
  f.holdAck();
  const stop = f.receive(message('stop-command', '/stop', 'root'));
  await f.cancelled.promise;
  await f.stopAckStarted.promise;
  assert.equal(f.signal()?.aborted, true);
  assert.equal(f.db.getProject(project.id)?.status, 'stopped');
  await eventually(() => JSON.stringify(f.cards.get(messageId)).includes('已停止'), 'Text stop left the original summary running');
  assert.equal(f.db.getProject(project.id)?.spent_usd, .03);
  f.billingReleased.resolve();
  await eventually(() => f.db.getProject(project.id)?.spent_usd === .10, 'Cancelled execution cost was not added to prior billing');
  await eventually(() => JSON.stringify(f.cards.get(messageId)).includes('$0.1000'), 'Stopped summary missed the late cancellation cost');
  f.stopAckReleased.resolve(); await stop; await f.drain();
  assert.equal(f.summary(project.id).message_id, messageId);
  assert.equal(f.summary(project.id).project_status, 'stopped');
  assert.equal(f.uuids.size, 1, 'Cancellation must not create another project card');
  assert.equal(f.calls(), 1, 'Presentation cannot rerun a model');
  assert.equal(f.sent.filter(text => text.includes('已停止')).length, 1);
  assert.ok(f.sent.every(text => !/MODEL_ABORTED|工作流未能继续/.test(text)));
});

test('failed stop ACK and summary PATCH preserve durable recovery on the same message without rerunning', async t => {
  const f = await fixture(t), project = await f.start();
  const messageId = f.summary(project.id).message_id;
  f.failPresentation();
  await f.receive(message('stop-with-network-failure', '/stop', 'root'));
  await f.cancelled.promise;
  f.billingReleased.resolve();
  await eventually(() => f.db.getProject(project.id)?.spent_usd === .07, 'Cancellation cost was not committed');
  await eventually(() => f.pending().includes(project.id), 'Failed terminal summary was not left pending');
  assert.equal(f.db.getProject(project.id)?.status, 'stopped');
  await f.restart();
  assert.equal(f.summary(project.id).message_id, messageId);
  assert.equal(f.summary(project.id).project_status, 'stopped');
  assert.match(JSON.stringify(f.cards.get(messageId)), /已停止/);
  assert.match(JSON.stringify(f.cards.get(messageId)), /\$0\.0700/);
  assert.equal(f.pending().includes(project.id), false);
  assert.equal(f.uuids.size, 1);
  assert.equal(f.calls(), 1);
});

test('text stop rejects another actor, group or project thread without changing the target summary', async t => {
  const f = await fixture(t), project = await f.start();
  const before = f.summary(project.id), code = f.db.projectCode(project.id);
  await f.receive(message('wrong-owner', '/stop', 'root', 'intruder'));
  await f.receive(message('wrong-group', `/stop ${code}`, undefined, 'owner', 'other-chat'));
  const other = f.db.createProject({ title: '另一个合成项目', demand: '只测话题边界', chatId: 'chat', rootId: 'other-root',
    ownerId: 'owner', packId: f.runtime.pack.manifest.id, packVersion: f.runtime.pack.manifest.version,
    packHash: f.runtime.packHash, entryNodeId: f.runtime.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .4 });
  f.db.setProjectState(other.id, 'gate_kickoff', 'waiting_gate');
  await f.receive(message('cross-thread', `/stop ${code}`, 'other-root'));
  assert.equal(f.signal()?.aborted, false);
  assert.equal(f.db.getProject(project.id)?.status, 'queued');
  assert.deepEqual(f.summary(project.id), before);
  assert.equal(f.calls(), 1);
  assert.ok(f.sent.some(text => /只有项目负责人/.test(text)));
  assert.ok(f.sent.some(text => /本话题只处理所属项目/.test(text)));
  await f.receive(message('authorized-stop', `/stop ${code}`));
  f.billingReleased.resolve(); await f.drain();
});

test('Feishu budget reply shows only scoped unsettled runtime totals and keeps zero-usage uncertainty', async t => {
  const f = await fixture(t), project = await f.start();
  f.db.transaction(() => {
    f.db.addCost(project.id, .02);
    f.db.emitEvent(project.id, 'agent_execution_failed', { costUsd: .02, nodeId: 'build' });
  });
  for (const [id, state, cost, charged] of [
    ['partial', 'unknown', .02, .02], ['zero', 'running', 0, 0],
  ] as const) f.db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,
    pack_hash,request_key,intent_epoch,owner_instance_id,owner_pid,state,cost_usd,charged_usd,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, project.id, 'build', 'builder', 'pi', project.pack_hash,
    `PRIVATE_REQUEST_${id}`, 0, 'PRIVATE_OWNER', 123, state, cost, charged,
    '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z');
  await f.receive(message('budget-unsettled', '/budget', 'root'));
  const reply = f.sent.at(-1)!;
  assert.match(reply, /已确认部分，仍待核账：3 次运行时尝试未结算；已知部分 \$0\.0200，其中已入账 \$0\.0200/);
  assert.match(reply, /输入／输出 token 尚未完整核定/);
  assert.doesNotMatch(reply, /输入 0、输出 0 token/);
  assert.doesNotMatch(reply, /PRIVATE_|partial|zero/);
  await f.receive(message('budget-cross-chat', `/budget ${f.db.projectCode(project.id)}`, undefined, 'other', 'other-chat'));
  assert.doesNotMatch(f.sent.at(-1)!, /已确认部分，仍待核账|\$0\.0200/);
  f.billingReleased.resolve();
});

test('startup repairs a confirmed but stale summary after an offline state or node commit without executing models', async t => {
  const f = await fixture(t);
  for (const [index, change] of ['status', 'node'].entries()) {
    const project = f.db.createProject({ title: `离线${change}恢复`, demand: '只验证持久摘要恢复', chatId: 'chat',
      rootId: `offline-${index}`, ownerId: 'owner', packId: f.runtime.pack.manifest.id,
      packVersion: f.runtime.pack.manifest.version, packHash: f.runtime.packHash,
      entryNodeId: f.runtime.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .4 });
    if (change === 'node') f.db.setProjectState(project.id, project.current_node_id, 'stopped');
    await f.sync(project.id);
    const before = f.summary(project.id);
    assert.ok(before.render_hash, 'The old card must be confirmed, not already marked dirty');
    // Emulate a committed control with a crash before the presenter marks the
    // old summary dirty. Node-only mismatch also requires reconciliation.
    f.db.setProjectState(project.id, change === 'node' ? 'design_contract' : project.current_node_id, 'stopped');
    assert.ok(f.pending().includes(project.id), 'A confirmed but stale summary must remain eligible for recovery');
    await f.restart();
    const after = f.summary(project.id);
    assert.equal(after.message_id, before.message_id);
    assert.equal(after.project_status, 'stopped');
    assert.ok(after.render_hash);
    assert.match(JSON.stringify(f.cards.get(before.message_id)), /已停止/);
    if (change === 'node') {
      assert.equal((f.db.raw.prepare('SELECT node_id FROM business_project_summaries WHERE project_id=?')
        .get(project.id) as { node_id: string }).node_id, 'design_contract');
    }
  }
  assert.equal(f.calls(), 0, 'Recovery only presents durable state and must not execute a model');
  assert.equal(f.uuids.size, 2, 'Each bound project retains its original summary');
});

for (const outcome of ['local', 'unconfirmed', 'known-overage', 'warning'] as const) {
  test('project discussion budget visibility distinguishes ' + outcome + ' without extra posts', async t => {
    const f = await fixture(t, async () => {
      if (outcome === 'unconfirmed') throw new Error('SYNTHETIC_LOST_RESPONSE');
      return { text: '合成答复', inputTokens: 11, outputTokens: 6, cacheReadTokens: 0,
        model: 'gpt-6-luna', estimatedCostUsd: outcome === 'known-overage' ? .5 : .07 };
    });
    const p = f.db.createProject({ title: '角色问答预算', demand: '合成需求', chatId: 'chat', rootId: 'ask-root', ownerId: 'owner',
      packId: f.runtime.pack.manifest.id, packVersion: f.runtime.pack.manifest.version, packHash: f.runtime.packHash,
      entryNodeId: f.runtime.pack.workflow.entry, budgetLimitUsd: .45, stepLimitUsd: outcome === 'local' ? .0001 : .4 });
    f.db.setProjectState(p.id, 'gate_kickoff', 'waiting_gate');
    f.db.addCost(p.id, .30);
    await f.sync(p.id);
    const id = f.summary(p.id).message_id;
    await f.receive(message('ask-budget', '#架构师 如何验收？', 'ask-root'));
    await eventually(() => f.sent.length > 0, 'Missing discussion reply');
    await f.drain();
    assert.equal(f.sent.length, 1);
    if (outcome === 'local') {
      assert.match(f.sent[0]!, /未发出/);
      assert.doesNotMatch(f.sent[0]!, /已计费|费用待核对/);
    } else if (outcome === 'unconfirmed') {
      assert.match(f.sent[0]!, /费用待核对.*管理员/);
      assert.doesNotMatch(f.sent[0]!, /稍后重试|重新提问/);
    } else if (outcome === 'known-overage') {
      assert.match(f.sent[0]!, /已入账|已计费/);
      assert.doesNotMatch(f.sent[0]!, /未发出|费用待核对/);
    } else {
      assert.match(f.sent[0]!, /合成答复/);
      await eventually(() => JSON.stringify(f.cards.get(id)).includes('预算预警'), 'Discussion crossed the warning level');
    }
    await f.restart();
    await f.receive(message('budget-query', '/budget', 'ask-root'));
    await f.drain();
    assert.equal(f.sent.length, 2);
    if (outcome === 'unconfirmed') assert.match(f.sent[1]!, /费用待核对.*管理员/);
    if (outcome === 'warning') assert.match(f.sent[1]!, /预算预警/);
    assert.equal(f.roleCalls(), outcome === 'local' ? 0 : 1);
    assert.equal(f.calls(), 0);
    assert.equal(f.uuids.size, 1);
    assert.equal(f.db.getProject(p.id)?.status, 'waiting_gate');
    assert.equal(f.db.getProject(p.id)?.spent_usd.toFixed(2),
      outcome === 'known-overage' ? '0.80' : outcome === 'warning' ? '0.37' : '0.30');
  });
}
