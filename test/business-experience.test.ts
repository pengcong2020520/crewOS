import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CardActionEvent } from '@larksuiteoapi/node-sdk';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { BusinessExperience } from '../apps/server/src/gateway/business-experience.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import type { InboundGroupMessage } from '../apps/server/src/gateway/feishu-ingress.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { CrewDb } from '../apps/server/src/store/db.js';

type Node = Record<string, unknown>;
type Transport = Parameters<BusinessExperience['command']>[1];
interface ConfigCardRow { token: string; message_id: string; version: number; state: string; created_at: string }
interface SummaryRow { token: string; send_uuid: string; message_id: string | null; render_hash: string | null }

function descendants(value: unknown): Node[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(descendants);
  const item = value as Node;
  return [item, ...Object.values(item).flatMap(descendants)];
}
function visible(card: unknown): string {
  return descendants(card).filter(node => node.tag === 'markdown' || node.tag === 'plain_text')
    .map(node => node.content).join('\n');
}
function callbackValue(card: unknown, action: string, operation?: string): Node {
  const value = descendants(card).find(node => node.action === action && (!operation || node.operation === operation));
  assert.ok(value, `Missing expected ${action} callback`);
  return { ...value };
}
function action(messageId: string, value: Node, chatId = 'chat-a', form?: Node): CardActionEvent {
  return { chatId, messageId, operator: { openId: 'open-test-actor' }, action: { tag: 'button', value },
    raw: { action: { ...(form ? { form_value: form } : {}) } } };
}

// The transport models Feishu UUID replay: a repeated send returns the original
// message and original content, even when a caller supplies a different card.
class FakeFeishu {
  readonly cards = new Map<string, unknown>();
  readonly sends: Array<{ chatId: string; content: { text?: string; card?: unknown }; messageId: string }> = [];
  readonly patches: Array<{ messageId: string; card: unknown; accepted: boolean }> = [];
  readonly replyAttempts: Array<{ uuid: string; rootId: string; replyInThread: boolean }> = [];
  readonly uuidMessages = new Map<string, string>();
  loseNextReplyAfterCreate = false;
  failNextPatch = false;
  private sequence = 0;
  readonly channel = {
    send: async (chatId: string, content: { text?: string; card?: unknown }) => {
      const messageId = `om-send-${++this.sequence}`;
      this.sends.push({ chatId, content: structuredClone(content), messageId });
      if (content.card) this.cards.set(messageId, structuredClone(content.card));
      return { messageId };
    },
    updateCard: async (messageId: string, card: unknown) => {
      const accepted = !this.failNextPatch;
      this.failNextPatch = false;
      this.patches.push({ messageId, card: structuredClone(card), accepted });
      if (!accepted) throw new Error('FAKE_PATCH_UNAVAILABLE');
      assert.ok(this.cards.has(messageId), 'Only an existing card may be updated');
      this.cards.set(messageId, structuredClone(card));
    },
    rawClient: { im: { message: { reply: async (request: { path: { message_id: string };
      data: { uuid: string; content: string; reply_in_thread: boolean } }) => {
      this.replyAttempts.push({ uuid: request.data.uuid, rootId: request.path.message_id, replyInThread: request.data.reply_in_thread });
      let messageId = this.uuidMessages.get(request.data.uuid);
      if (!messageId) {
        messageId = `om-summary-${++this.sequence}`;
        this.uuidMessages.set(request.data.uuid, messageId);
        this.cards.set(messageId, JSON.parse(request.data.content));
        if (this.loseNextReplyAfterCreate) {
          this.loseNextReplyAfterCreate = false;
          throw new Error('FAKE_REPLY_ACK_LOST');
        }
      }
      return { code: 0, data: { message_id: messageId } };
    } } } },
  } as unknown as Transport;
}

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-business-experience-'));
  const briefId = 'mvp-brief-spec-crew', fullId = 'mvp-fullstack-crew';
  await Promise.all([briefId, fullId].map(id => cp(path.resolve('crews', id), path.join(root, 'crews', id), { recursive: true })));
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const aborts: string[] = [];
  let executionCalls = 0;
  const runtimes = new PackRuntimeRegistry(db, root, pack => {
    const runner = new WorkflowRunner(db, root, pack, { execute: async () => {
      executionCalls++;
      throw new Error('MODEL_EXECUTION_FORBIDDEN_IN_INGRESS_TEST');
    } });
    const abort = runner.abort.bind(runner);
    runner.abort = projectId => { aborts.push(projectId); abort(projectId); };
    return runner;
  }, undefined, new Set(['messages-tool-use', 'pi']));
  runtimes.seedChannel('chat-a', 'feishu', '业务测试群', briefId, 3, 0.5);
  runtimes.seedChannel('chat-b', 'feishu', '其他测试群', briefId, 3, 0.5);
  const configuration = new ChannelConfiguration(db, runtimes, {
    allowedChatIds: new Set(['chat-a', 'chat-b']), adminUnionIds: new Set(['config-admin']),
  });
  const actions = new BusinessActions(db, configuration, runtimes, new Lanes());
  const makeExperience = () => new BusinessExperience(db, actions, runtimes);
  const experience = makeExperience();
  const remote = new FakeFeishu();
  const makeProject = async (chatId = 'chat-a', rootId = 'root-test', ownerId = 'project-owner') => {
    const runtime = await runtimes.forChat(chatId);
    return db.createProject({ title: '合成读书会方案', demand: '只写合成方案，不调用外部系统。',
      chatId, rootId, ownerId, packId: runtime.pack.manifest.id, packVersion: runtime.pack.manifest.version,
      packHash: runtime.packHash, entryNodeId: runtime.pack.workflow.entry,
      budgetLimitUsd: runtime.channel.default_budget_usd, stepLimitUsd: runtime.channel.step_budget_usd });
  };
  const message = (id: string, senderUnionId = 'config-admin', text = '/bind'): InboundGroupMessage => ({
    domain: 'feishu', chatId: 'chat-a', chatType: 'group', messageId: id, senderUnionId,
    mentionedBusinessBot: true, text,
  });
  const issueConfig = async (id = 'bind-test') => {
    await experience.command(message(id), remote.channel);
    const row = db.raw.prepare('SELECT * FROM business_config_cards WHERE request_message_id=?').get(id) as unknown as ConfigCardRow;
    assert.ok(row?.message_id);
    const value = callbackValue(remote.cards.get(row.message_id), 'crewos_channel_config');
    return { row, event: action(row.message_id, value, 'chat-a', {
      pack_id: fullId, project_budget: '4.00', step_budget: '0.60', channel_context: '更新后的业务背景。',
    }) };
  };
  const summary = (id: string) => db.raw.prepare('SELECT * FROM business_project_summaries WHERE project_id=?').get(id) as unknown as SummaryRow;
  const changeCount = () => (db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get() as { n: number }).n;
  t.after(() => assert.equal(executionCalls, 0, 'Card/configuration operations must never execute a model task'));
  return { db, runtimes, configuration, actions, experience, makeExperience, remote, makeProject, message,
    issueConfig, summary, changeCount, aborts, briefId, fullId };
}

test('unchanged summary queries remain repeatable under the pinned SDK action deduplication', async t => {
  const fixture = await setup(t);
  const { db, experience, remote, makeProject, summary } = fixture;
  // Use the exact installed SDK key function, including its 128-character
  // truncation; a fake transport alone cannot detect this delivery boundary.
  const sdk = await readFile(createRequire(import.meta.url).resolve('@larksuiteoapi/node-sdk'), 'utf8');
  const implementation = sdk.match(/^function cardActionId\(action\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(implementation, 'Pinned SDK must expose the audited key implementation');
  const keyFor = runInNewContext(`(${implementation})`) as (action: CardActionEvent['action']) => string;
  const project = await makeProject();
  await experience.sync(project.id, remote.channel);
  const initial = summary(project.id), keys = new Set<string>();
  for (const operation of ['budget', 'budget', 'status', 'status']) {
    const event = action(initial.message_id!, callbackValue(remote.cards.get(initial.message_id!), 'crewos_project_control', operation));
    const key = `${event.messageId}:${event.operator.openId}:${keyFor(event.action)}`;
    assert.ok(!keys.has(key), 'A subsequent click must reach the handler through the actual SDK key');
    keys.add(key);
    const result = await experience.callback(event, 'project-owner', remote.channel);
    assert.equal(result?.ok, true);
    assert.notEqual(summary(project.id).token, (event.action.value as Node).token);
  }
  assert.equal(remote.replyAttempts.length, 1, 'Queries update the original card without creating another');
  assert.equal(db.getProject(project.id)?.status, 'queued');
  assert.equal(db.getProject(project.id)?.spent_usd, 0);
});

for (const unsettledState of ['running', 'unknown'] as const) {
  test(`${unsettledState} runtime cost blocks old retry controls without changing state, epoch or fees`, async t => {
    const f = await setup(t);
    const project = await f.makeProject();
    f.db.setProjectState(project.id, project.current_node_id, 'failed', 'SYNTHETIC_FAILURE');
    f.db.addCost(project.id, .02);
    await f.experience.sync(project.id, f.remote.channel);
    const original = f.summary(project.id);
    const oldRetry = callbackValue(f.remote.cards.get(original.message_id!), 'crewos_project_control', 'retry');
    f.db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,
      request_key,intent_epoch,owner_instance_id,owner_pid,state,cost_usd,charged_usd,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(`pending-${unsettledState}`, project.id, project.current_node_id,
      'coordinator', 'pi', project.pack_hash, `private-${unsettledState}`, 0, 'private-owner', 123,
      unsettledState, .03, .02, '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z');
    const beforeProject = f.db.getProject(project.id)!;
    const beforeAttempt = f.db.raw.prepare('SELECT * FROM runtime_attempts WHERE project_id=?').get(project.id);
    const beforeEvents = f.db.raw.prepare('SELECT seq,kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq').all(project.id);
    const oldResult = await f.experience.callback(action(original.message_id!, oldRetry), 'project-owner', f.remote.channel);
    assert.equal(oldResult?.ok, false);
    assert.match(oldResult?.message ?? '', /费用待核对，暂不能重试/);
    assert.deepEqual(f.db.getProject(project.id), beforeProject);
    assert.deepEqual(f.db.raw.prepare('SELECT * FROM runtime_attempts WHERE project_id=?').get(project.id), beforeAttempt);
    const cardEvents = f.db.raw.prepare('SELECT seq,kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq').all(project.id) as
      Array<{ seq: number; kind: string; payload_json: string }>;
    assert.deepEqual(cardEvents.filter(row => row.kind !== 'retry_command_rejected'), beforeEvents);
    assert.equal(cardEvents.filter(row => row.kind === 'retry_command_rejected').length, 1);
    assert.equal(f.summary(project.id).message_id, original.message_id, 'The original card is updated in place');
    const pendingCard = f.remote.cards.get(original.message_id!);
    assert.match(visible(pendingCard), /费用待核对，暂不能重试/);
    assert.match(visible(pendingCard), /已知部分 \$0\.0300，其中已入账 \$0\.0200/);
    assert.doesNotMatch(visible(pendingCard), /处理阻塞原因后重试|重试这一步/);
    assert.ok(!descendants(pendingCard).some(node => node.operation === 'retry'));
    const { runner } = await f.runtimes.forProject(project.id);
    const command = handleSlash(f.db, new Lanes(), { text: '/retry', chatId: 'chat-a', rootId: 'root-test',
      messageId: `retry-${unsettledState}`, actorId: 'project-owner', runner });
    assert.match(command.text ?? '', /费用待核对，暂不能重试/);
    assert.equal(command.resumeProjectId, undefined);
    assert.deepEqual(f.db.getProject(project.id), beforeProject);
    const afterRefusal = f.db.raw.prepare('SELECT seq,kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq').all(project.id) as
      Array<{ seq: number; kind: string; payload_json: string }>;
    assert.deepEqual(afterRefusal.filter(row => row.kind !== 'retry_command_rejected'), beforeEvents);
    assert.equal(afterRefusal.filter(row => row.kind === 'retry_command_rejected').length, 2);
    assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='project_retry_requested'")
      .get(project.id)!.n, 0);
    const rejectedReplay = handleSlash(f.db, new Lanes(), { text: '/retry', chatId: 'chat-a', rootId: 'root-test',
      messageId: `retry-${unsettledState}`, actorId: 'project-owner', runner });
    assert.match(rejectedReplay.text ?? '', /已被拒绝.*发送一条新的 \/retry/);
    assert.deepEqual(f.db.raw.prepare('SELECT seq,kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq').all(project.id), afterRefusal);
    f.db.raw.prepare("UPDATE runtime_attempts SET state='settled',cost_known=1 WHERE project_id=?").run(project.id);
    const settledReplay = handleSlash(f.db, new Lanes(), { text: '/retry', chatId: 'chat-a', rootId: 'root-test',
      messageId: `retry-${unsettledState}`, actorId: 'project-owner', runner });
    assert.match(settledReplay.text ?? '', /已被拒绝.*发送一条新的 \/retry/);
    assert.deepEqual(f.db.getProject(project.id), beforeProject);
    const oldCardReplay = await f.experience.callback(action(original.message_id!, oldRetry), 'project-owner', f.remote.channel);
    assert.equal(oldCardReplay?.ok, false);
    assert.deepEqual(f.db.getProject(project.id), beforeProject);
    await f.experience.sync(project.id, f.remote.channel);
    const restoredCard = f.remote.cards.get(original.message_id!);
    assert.ok(descendants(restoredCard).some(node => node.operation === 'retry'));
    const restoredRetry = callbackValue(restoredCard, 'crewos_project_control', 'retry');
    const result = await f.experience.callback(action(original.message_id!, restoredRetry), 'project-owner', f.remote.channel);
    assert.equal(result?.ok, true);
    assert.equal(f.db.getProject(project.id)?.status, 'queued');
    assert.equal(f.db.getProject(project.id)?.spent_usd, .02);
    assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='project_retry_requested'")
      .get(project.id)!.n, 1);
    assert.equal(f.remote.replyAttempts.length, 1, 'Retry must not create a second summary card');
  });
}

test('/bind requires a configuration administrator and callback authority binds actor, chat, message, token, version and age', async t => {
  const f = await setup(t);
  assert.equal(await f.experience.command(f.message('not-admin', 'project-owner'), f.remote.channel), true);
  assert.equal(f.remote.cards.size, 0);
  assert.match(f.remote.sends[0]!.content.text!, /配置管理员/);
  assert.equal((f.db.raw.prepare('SELECT count(*) AS n FROM business_config_cards').get() as { n: number }).n, 0);
  const { row, event } = await f.issueConfig();
  const sends = f.remote.sends.length;
  await f.experience.command(f.message('bind-test'), f.remote.channel);
  assert.equal(f.remote.sends.length, sends, 'Duplicate inbound command must not issue another card');
  for (const [candidate, actor] of [
    [event, 'project-owner'], [{ ...event, chatId: 'chat-b' }, 'config-admin'],
    [{ ...event, messageId: 'om-different-card' }, 'config-admin'],
    [action(row.message_id, { ...(event.action.value as Record<string, unknown>), token: 'unknown-token' }), 'config-admin'],
    [action(row.message_id, { ...(event.action.value as Record<string, unknown>), version: row.version + 1 }), 'config-admin'],
  ] as Array<[CardActionEvent, string]>) {
    assert.equal((await f.experience.callback(candidate, actor, f.remote.channel))?.ok, false);
  }
  for (const createdAt of [new Date(Date.now() - 86_400_001).toISOString(), 'not-a-date', new Date(Date.now() + 60_000).toISOString()]) {
    f.db.raw.prepare('UPDATE business_config_cards SET created_at=? WHERE token=?').run(createdAt, row.token);
    assert.equal((await f.experience.callback(event, 'config-admin', f.remote.channel))?.ok, false);
  }
  assert.equal(f.changeCount(), 0);
  assert.equal(f.configuration.snapshot('chat-a').version, 0);
});

test('accepted configuration changes real defaults once while an existing project retains its pack, budgets and history', async t => {
  const f = await setup(t);
  const old = await f.makeProject();
  f.db.addCost(old.id, 0.1234);
  const before = f.db.getProject(old.id)!;
  const { row, event } = await f.issueConfig();
  const result = await f.experience.callback(event, 'config-admin', f.remote.channel);
  assert.equal(result?.ok, true);
  const changed = f.configuration.snapshot('chat-a');
  assert.equal(changed.defaultPackId, f.fullId);
  assert.equal(changed.projectBudgetUsd, 4);
  assert.equal(changed.stepBudgetUsd, 0.6);
  assert.equal(changed.context, '更新后的业务背景。');
  assert.equal(changed.version, 1);
  assert.equal(f.changeCount(), 1);
  assert.deepEqual(f.db.getProject(old.id), before);
  assert.equal((await f.runtimes.forProject(old.id)).packHash, old.pack_hash);
  const next = await f.makeProject('chat-a', 'root-after-change');
  assert.equal(next.pack_id, f.fullId);
  assert.equal(next.budget_limit_usd, 4);
  assert.equal(next.step_limit_usd, 0.6);
  assert.match(visible(f.remote.cards.get(row.message_id)), /已保存/);
  assert.equal((await f.experience.callback(event, 'config-admin', f.remote.channel))?.ok, true);
  assert.equal(f.changeCount(), 1);
  assert.equal(f.configuration.snapshot('chat-a').version, 1);
  assert.match(visible(f.remote.cards.get(row.message_id)), /已保存/);
  assert.ok(!descendants(f.remote.cards.get(row.message_id)).some(node => node.type === 'callback'));
});

test('configuration remains committed when its closing patch fails and reconciliation closes the original card without a second write', async t => {
  const f = await setup(t);
  const { row, event } = await f.issueConfig();
  f.remote.failNextPatch = true;
  const result = await f.experience.callback(event, 'config-admin', f.remote.channel);
  assert.equal(result?.ok, true);
  assert.match(result!.message, /已保存/);
  assert.equal(f.changeCount(), 1);
  assert.equal(f.configuration.snapshot('chat-a').version, 1);
  assert.ok(descendants(f.remote.cards.get(row.message_id)).some(node => node.action === 'crewos_channel_config'));
  await f.makeExperience().reconcile(f.remote.channel);
  assert.match(visible(f.remote.cards.get(row.message_id)), /已保存/);
  assert.ok(!descendants(f.remote.cards.get(row.message_id)).some(node => node.type === 'callback'));
  assert.equal(f.changeCount(), 1);
  assert.equal(f.configuration.snapshot('chat-a').version, 1);
  assert.equal((await f.experience.callback(event, 'config-admin', f.remote.channel))?.ok, true);
  assert.equal(f.changeCount(), 1);
  assert.equal(f.remote.cards.size, 1);
});

test('an open configuration card cannot overwrite a newer configuration saved through another interface', async t => {
  const f = await setup(t);
  const { event } = await f.issueConfig();
  const previous = f.configuration.snapshot('chat-a');
  await f.configuration.update({ chatId: 'chat-a', actorUnionId: 'config-admin', requestId: 'web-concurrent-change',
    expectedConfigHash: previous.configHash, defaultPackId: f.briefId, defaultBudgetCents: 200, stepBudgetCents: 30, context: '另一入口的新配置。' });
  const result = await f.experience.callback(event, 'config-admin', f.remote.channel);
  assert.equal(result?.ok, false);
  assert.match(result!.message, /已变化/);
  assert.match(result!.message, /重新发送 \/bind/);
  assert.equal(f.configuration.snapshot('chat-a').context, '另一入口的新配置。');
  assert.equal(f.changeCount(), 1);
});

test('invalid configuration submissions explicitly request a fresh bind card instead of promising same-card form retries', async t => {
  const f = await setup(t);
  for (const [index, budget] of ['not-money', '11.00'].entries()) {
    const { row, event } = await f.issueConfig(`invalid-budget-${index}`);
    const raw = event.raw as { action: { form_value: Record<string, unknown> } };
    raw.action.form_value.project_budget = budget;
    const result = await f.experience.callback(event, 'config-admin', f.remote.channel);
    assert.equal(result?.ok, false);
    assert.match(result!.message, /重新发送 \/bind/);
    assert.equal(f.changeCount(), 0);
    assert.ok(descendants(f.remote.cards.get(row.message_id)).some(node => node.action === 'crewos_channel_config'));
  }
});

test('an unsettled configuration intent remains pending for automatic reconciliation even before its card becomes used', async t => {
  const f = await setup(t);
  const { event } = await f.issueConfig();
  f.db.raw.exec(`CREATE TRIGGER fail_business_receipt_settle BEFORE UPDATE OF state ON business_action_receipts
    WHEN OLD.state='pending' AND NEW.state='complete'
    BEGIN SELECT RAISE(ABORT,'FAKE_RECEIPT_SETTLE_FAILURE'); END;`);
  await assert.rejects(f.experience.callback(event, 'config-admin', f.remote.channel), /FAKE_RECEIPT_SETTLE_FAILURE/);
  assert.equal(f.configuration.snapshot('chat-a').version, 1);
  assert.equal(f.experience.hasPendingConfiguration(), true, 'The recovery scheduler must see the unsettled intent');
  f.db.raw.exec('DROP TRIGGER fail_business_receipt_settle');
  await f.makeExperience().reconcile(f.remote.channel);
  assert.equal(f.experience.hasPendingConfiguration(), false);
  assert.equal(f.configuration.snapshot('chat-a').version, 1);
  assert.equal(f.changeCount(), 1);
});

test('project summary keeps one main-screen message across progress and completion and presents only public identifiers', async t => {
  const f = await setup(t);
  const project = await f.makeProject();
  await f.experience.sync(project.id, f.remote.channel);
  const original = f.summary(project.id);
  assert.ok(original.message_id);
  assert.equal(f.remote.replyAttempts[0]!.rootId, project.feishu_root_id);
  assert.equal(f.remote.replyAttempts[0]!.replyInThread, false);
  assert.equal(f.experience.projectRootForMessage('chat-a', original.message_id), project.feishu_root_id);
  assert.equal(f.experience.projectRootForMessage('chat-b', original.message_id), undefined);
  const patchesBefore = f.remote.patches.length;
  await f.experience.sync(project.id, f.remote.channel);
  assert.equal(f.remote.replyAttempts.length, 1);
  assert.equal(f.remote.patches.length, patchesBefore, 'Unchanged summaries must not send redundant patches');
  const pack = (await f.runtimes.forProject(project.id)).pack;
  const gate = pack.workflow.nodes.find(node => node.type === 'human_gate')!;
  f.db.setProjectState(project.id, gate.id, 'waiting_gate');
  f.db.addCost(project.id, 0.123456);
  await f.experience.sync(project.id, f.remote.channel);
  assert.equal(f.summary(project.id).message_id, original.message_id);
  assert.match(visible(f.remote.cards.get(original.message_id)), /等你确认/);
  f.db.raw.prepare(`INSERT INTO feishu_doc_bindings
    (project_id,artifact_id,feishu_doc_id,last_doc_rev_id,section_map_json) VALUES(?,?,?,1,'{}')`)
    .run(project.id, pack.manifest.artifacts[0]!.id, 'SyntheticDocToken');
  f.db.setProjectState(project.id, 'done', 'done');
  await f.experience.sync(project.id, f.remote.channel);
  const completed = f.remote.cards.get(original.message_id);
  assert.match(visible(completed), /P-0001.*合成读书会方案/);
  assert.match(visible(completed), /已完成/);
  assert.match(visible(completed), /\$0\.1235/);
  assert.ok(descendants(completed).some(node => node.type === 'open_url' && node.default_url === 'https://feishu.cn/docx/SyntheticDocToken'));
  assert.ok(!descendants(completed).some(node => node.action === 'crewos_project_control' && ['stop', 'retry'].includes(String(node.operation))));
  for (const privateValue of [project.id, project.owner_union_id, project.feishu_chat_id, project.feishu_root_id, project.pack_hash]) {
    assert.ok(!visible(completed).includes(privateValue), 'User-visible summary must not disclose private identifiers');
  }
  assert.equal(f.remote.uuidMessages.size, 1);
  assert.ok(f.remote.patches.every(patch => patch.messageId === original.message_id));
});

test('summary controls reject cross-chat and nonowner stop, then stop once and retire the old token', async t => {
  const f = await setup(t);
  const project = await f.makeProject();
  await f.experience.sync(project.id, f.remote.channel);
  const row = f.summary(project.id);
  const value = callbackValue(f.remote.cards.get(row.message_id!), 'crewos_project_control', 'stop');
  assert.equal((await f.experience.callback(action(row.message_id!, value, 'chat-b'), project.owner_union_id, f.remote.channel))?.ok, false);
  assert.equal((await f.experience.callback(action(row.message_id!, value), 'another-member', f.remote.channel))?.ok, false);
  assert.equal(f.db.getProject(project.id)!.status, 'queued');
  assert.deepEqual(f.aborts, []);
  const result = await f.experience.callback(action(row.message_id!, value), project.owner_union_id, f.remote.channel);
  assert.equal(result?.ok, true);
  assert.equal(f.db.getProject(project.id)!.status, 'stopped');
  assert.deepEqual(f.aborts, [project.id]);
  assert.equal((await f.experience.callback(action(row.message_id!, value), project.owner_union_id, f.remote.channel))?.ok, false);
  assert.equal((f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='project_stopped'")
    .get(project.id) as { n: number }).n, 1);
  assert.deepEqual(f.aborts, [project.id]);
});

test('a lost summary send acknowledgement reuses the durable UUID after service restart without creating a second message', async t => {
  const f = await setup(t);
  const project = await f.makeProject();
  f.remote.loseNextReplyAfterCreate = true;
  await assert.rejects(f.experience.sync(project.id, f.remote.channel), /FAKE_REPLY_ACK_LOST/);
  const pending = f.summary(project.id);
  assert.equal(pending.message_id, null);
  assert.equal(f.remote.uuidMessages.size, 1);
  const restored = f.makeExperience();
  await restored.sync(project.id, f.remote.channel);
  assert.equal(f.summary(project.id).send_uuid, pending.send_uuid);
  assert.equal(f.remote.replyAttempts.length, 2);
  assert.ok(f.remote.replyAttempts.every(attempt => attempt.uuid === pending.send_uuid));
  assert.equal(f.remote.uuidMessages.size, 1);
  assert.ok(f.summary(project.id).message_id);
});

test('a project that advances after an unknown send result still reconciles the original remote card to its latest state', async t => {
  const f = await setup(t);
  const project = await f.makeProject();
  f.remote.loseNextReplyAfterCreate = true;
  await assert.rejects(f.experience.sync(project.id, f.remote.channel), /FAKE_REPLY_ACK_LOST/);
  const pending = f.summary(project.id);
  f.db.setProjectState(project.id, 'done', 'done');
  f.db.addCost(project.id, 0.2);
  const restored = f.makeExperience();
  await restored.sync(project.id, f.remote.channel);
  await restored.sync(project.id, f.remote.channel);
  const recovered = f.summary(project.id);
  assert.equal(recovered.send_uuid, pending.send_uuid);
  assert.equal(f.remote.uuidMessages.size, 1);
  assert.match(visible(f.remote.cards.get(recovered.message_id!)), /已完成/);
  assert.match(visible(f.remote.cards.get(recovered.message_id!)), /\$0\.2000/);
});

test('an ambiguous send outside its valid UUID window never resends with an expired, future or unparseable issue time', async t => {
  const f = await setup(t);
  const project = await f.makeProject();
  f.remote.loseNextReplyAfterCreate = true;
  await assert.rejects(f.experience.sync(project.id, f.remote.channel), /FAKE_REPLY_ACK_LOST/);
  for (const createdAt of [new Date(Date.now() - 86_400_001).toISOString(), 'invalid-date', new Date(Date.now() + 60_000).toISOString()]) {
    f.db.raw.prepare('UPDATE business_project_summaries SET created_at=? WHERE project_id=?').run(createdAt, project.id);
    await assert.rejects(f.makeExperience().sync(project.id, f.remote.channel), /SUMMARY_SEND_RECONCILIATION_REQUIRED/);
  }
  assert.equal(f.remote.replyAttempts.length, 1);
  assert.equal(f.remote.uuidMessages.size, 1);
});

test('failed summary patch remains retryable after restart and the next sync repairs the same card', async t => {
  const f = await setup(t);
  const project = await f.makeProject();
  await f.experience.sync(project.id, f.remote.channel);
  const original = f.summary(project.id);
  f.db.setProjectState(project.id, 'done', 'done');
  f.remote.failNextPatch = true;
  await assert.rejects(f.experience.sync(project.id, f.remote.channel), /FAKE_PATCH_UNAVAILABLE/);
  assert.equal(f.summary(project.id).render_hash, null, 'A failed patch must be marked pending for durable retry');
  assert.ok(f.experience.pendingSummaryIds().includes(project.id));
  assert.doesNotMatch(visible(f.remote.cards.get(original.message_id!)), /已完成/);
  await f.makeExperience().sync(project.id, f.remote.channel);
  assert.equal(f.summary(project.id).message_id, original.message_id);
  assert.match(visible(f.remote.cards.get(original.message_id!)), /已完成/);
  assert.notEqual(f.summary(project.id).render_hash, original.render_hash);
  assert.ok(!f.experience.pendingSummaryIds().includes(project.id));
  assert.equal(f.remote.uuidMessages.size, 1);
});
