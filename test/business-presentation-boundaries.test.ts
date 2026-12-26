import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { DocDeliveryRetryTimers } from '../apps/server/src/engine/doc-delivery-outbox.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import type { RoleDiscussion } from '../apps/server/src/agents/role-discussion.js';
import type { ChannelDiscussion } from '../apps/server/src/agents/channel-discussion.js';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { BusinessExperience } from '../apps/server/src/gateway/business-experience.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('PRESENTATION_FIXTURE_TIMEOUT')), 15_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
function message(id: string, text: string): NormalizedMessage {
  return { messageId: id, chatId: 'chat', chatType: 'group', senderId: 'open-owner', content: text,
    rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: true, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'owner', open_id: 'open-owner' } } } };
}
function descendants(value: unknown): Array<Record<string, unknown>> {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(descendants);
  const item = value as Record<string, unknown>;
  return [item, ...Object.values(item).flatMap(descendants)];
}

async function fixture(t: TestContext, settings: { queued?: boolean; experience?: boolean; holdRuntime?: boolean; holdRoleDrain?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-presentation-boundaries-'));
  await cp(path.resolve('crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  const lanes = new Lanes();
  let resumes = 0, discussions = 0, closed = false, failSummary = false, holdPatches = false;
  const resumed = deferred(), runtimeStarted = deferred(), runtimeReleased = deferred();
  const roleDrainStarted = deferred(), roleDrainReleased = deferred(), patchStarted = deferred(), patchReleased = deferred();
  const runtimes = new PackRuntimeRegistry(db, root, pack => {
    const runner = new WorkflowRunner(db, root, pack, { execute: async () => { throw new Error('REAL_MODEL_FORBIDDEN'); } });
    // Observe controller dispatch, without running a provider or a harness model.
    runner.resume = async projectId => {
      resumes++;
      db.setProjectState(projectId, pack.workflow.nodes.find(node => node.type === 'human_gate')!.id, 'waiting_gate');
      resumed.resolve();
      return db.getProject(projectId)!;
    };
    return runner;
  }, undefined, new Set(['pi']));
  runtimes.seedChannel('chat', 'feishu', '合成群', 'mvp-brief-spec-crew', 2, .4);
  const initial = await runtimes.forChat('chat');
  const configuration = new ChannelConfiguration(db, runtimes, { allowedChatIds: new Set(['chat']), adminUnionIds: new Set(['owner']) });
  const experience = new BusinessExperience(db, new BusinessActions(db, configuration, runtimes, lanes), runtimes);
  const makeProject = () => db.createProject({ title: '合成需求', demand: '已明确立项，只验证派发边界。', chatId: 'chat',
    rootId: 'queued-root', ownerId: 'owner', packId: initial.pack.manifest.id, packVersion: initial.pack.manifest.version,
    packHash: initial.packHash, entryNodeId: initial.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .4 });
  if (settings.queued) makeProject();
  const originalForProject = runtimes.forProject.bind(runtimes);
  if (settings.holdRuntime) runtimes.forProject = async id => {
    runtimeStarted.resolve(); await runtimeReleased.promise; return originalForProject(id);
  };
  const handlers = new Map<string, (event: never) => unknown>();
  const cards = new Map<string, unknown>(), uuidIds = new Map<string, string>();
  let sequence = 0;
  const remote = { on: (name: string, handler: (event: never) => unknown) => { handlers.set(name, handler); },
    connect: async () => {}, disconnect: async () => { closed = true; },
    send: async (_chat: string, body: { card?: unknown }) => {
      assert.equal(closed, false, 'No presentation may be sent after disconnect');
      const messageId = `sent-${++sequence}`;
      if (body.card) cards.set(messageId, body.card);
      return { messageId };
    },
    updateCard: async (messageId: string, card: unknown) => {
      if (holdPatches) { patchStarted.resolve(); await patchReleased.promise; }
      assert.equal(closed, false, 'No accepted card task may outlive transport drain');
      cards.set(messageId, card);
    },
    rawClient: { im: { message: { reply: async (request: { data: { uuid: string; msg_type: string; content: string } }) => {
      assert.equal(closed, false);
      if (failSummary && request.data.msg_type === 'interactive') throw new Error('FAKE_SUMMARY_UNAVAILABLE');
      let messageId = uuidIds.get(request.data.uuid);
      if (!messageId) { messageId = `reply-${++sequence}`; uuidIds.set(request.data.uuid, messageId);
        if (request.data.msg_type === 'interactive') cards.set(messageId, JSON.parse(request.data.content)); }
      return { code: 0, data: { message_id: messageId } };
    } } } },
  } as unknown as LarkChannel;
  const roleDiscussion = settings.holdRoleDrain ? { abortAndDrain: async () => {
    roleDrainStarted.resolve(); await roleDrainReleased.promise;
  } } as unknown as RoleDiscussion : undefined;
  const channelDiscussion = { ask: async () => { discussions++; return '合成讨论回复'; }, abortAllAndDrain: async () => {} } as unknown as ChannelDiscussion;
  const connection = await connectBusinessChannel({ appId: 'fixture-app', appSecret: 'fixture-only', domain: 'feishu',
    db, lanes, runtimes, runner: initial.runner, ...(settings.experience === false ? {} : { businessExperience: experience }),
    roleDiscussion, channelDiscussion, deliveryRetryDelaysMs: { initial: 5, max: 10 },
    ingress: { allowedGroupChats: new Set(['chat']), pack: initial.pack, packHash: initial.packHash }, channelFactory: () => remote });
  t.after(async () => {
    connection.stopAccepting(); runtimeReleased.resolve(); roleDrainReleased.resolve(); patchReleased.resolve();
    await within(connection.disconnect()); db.close(); await rm(root, { recursive: true, force: true });
  });
  const receive = (input: NormalizedMessage) => Promise.resolve(handlers.get('message')!(input as never));
  return { db, runtimes, experience, connection, remote, handlers, cards, receive, resumed, runtimeStarted, runtimeReleased,
    roleDrainStarted, roleDrainReleased, patchStarted, patchReleased, resumes: () => resumes, discussions: () => discussions,
    closed: () => closed, failSummary: () => { failSummary = true; }, holdPatches: () => { holdPatches = true; } };
}

test('failed summary retries never gate or redispatch a durable explicit project', async t => {
  const f = await fixture(t);
  f.failSummary();
  await f.receive(message('new-project', '/new 只测明确立项的控制器派发'));
  await within(f.resumed.promise);
  await within(f.connection.drain());
  const project = f.db.getProjectByThread('chat', 'new-project')!;
  assert.equal(project.status, 'waiting_gate');
  assert.equal(f.resumes(), 1);
  await f.receive(message('new-project', '/new 只测明确立项的控制器派发'));
  await f.experience.reconcile(f.remote);
  await within(f.connection.drain());
  assert.equal(f.resumes(), 1, 'UI retries and inbound redelivery cannot request another formal execution');
  assert.ok(f.experience.pendingSummaryIds().includes(project.id));
});

test('a slow summary patch cannot delay formal dispatch or its resulting gate', async t => {
  const f = await fixture(t);
  f.holdPatches();
  await f.receive(message('slow-summary-project', '/new 仅测试慢卡片不阻断正式派发'));
  await within(f.patchStarted.promise);
  await within(f.resumed.promise);
  assert.equal(f.resumes(), 1);
  assert.equal(f.db.getProjectByThread('chat', 'slow-summary-project')!.status, 'waiting_gate');
  f.patchReleased.resolve();
  await within(f.connection.drain());
});

test('shutdown during a pinned-runtime lookup never starts the queued formal execution afterwards', async t => {
  const f = await fixture(t, { queued: true, experience: false, holdRuntime: true });
  await within(f.runtimeStarted.promise);
  f.connection.stopAccepting();
  f.runtimeReleased.resolve();
  await within(f.connection.drain());
  assert.equal(f.resumes(), 0);
  assert.equal(f.db.getProjectByThread('chat', 'queued-root')!.status, 'queued');
});

test('shutdown while draining a role discussion cannot dispatch a formal node when that wait finishes', async t => {
  const f = await fixture(t, { queued: true, experience: false, holdRoleDrain: true });
  await within(f.roleDrainStarted.promise);
  f.connection.stopAccepting();
  f.roleDrainReleased.resolve();
  await within(f.connection.drain());
  assert.equal(f.resumes(), 0);
});

test('shutdown during group-pack resolution does not start a new discussion provider call', async t => {
  const f = await fixture(t);
  const entered = deferred(), released = deferred();
  t.after(() => released.resolve());
  const original = f.runtimes.forChat.bind(f.runtimes);
  f.runtimes.forChat = async id => { entered.resolve(); await released.promise; return original(id); };
  const delivery = f.receive(message('discussion-while-stopping', '请说明怎么整理需求'));
  await within(entered.promise);
  f.connection.stopAccepting();
  released.resolve();
  await within(delivery);
  await within(f.connection.drain());
  assert.equal(f.discussions(), 0);
});

test('disconnect drains an accepted configuration callback even when no optional lifecycle was supplied', async t => {
  const f = await fixture(t);
  await f.receive(message('bind-card', '/bind'));
  const row = f.db.raw.prepare('SELECT token,message_id,version FROM business_config_cards WHERE request_message_id=?')
    .get('bind-card') as { token: string; message_id: string; version: number };
  f.holdPatches();
  const callback: CardActionEvent = { chatId: 'chat', messageId: row.message_id, operator: { openId: 'open-owner' },
    action: { tag: 'button', value: { action: 'crewos_channel_config', token: row.token, version: row.version } },
    raw: { operator: { union_id: 'owner' }, action: { form_value: { pack_id: 'mvp-brief-spec-crew',
      project_budget: '2.00', step_budget: '0.40', channel_context: '合成背景' } } } };
  f.handlers.get('cardAction')!(callback as never);
  await within(f.patchStarted.promise);
  const closing = f.connection.disconnect();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.closed(), false, 'Transport must remain available until the accepted callback finishes');
  f.patchReleased.resolve();
  await within(closing);
  assert.equal(f.closed(), true);
  assert.match(JSON.stringify(f.cards.get(row.message_id)), /已保存/);
  assert.equal(f.resumes(), 0);
});

for (const lastFails of [false, true]) {
  test(`a stale summary failure cannot requeue ahead of a newer ${lastFails ? 'failure' : 'success'}`, async t => {
    const f = await fixture(t);
    const first = deferred(), rest = deferred(), overlapping = deferred();
    const scheduled: string[] = [];
    let calls = 0;
    t.mock.method(DocDeliveryRetryTimers.prototype, 'schedule', (id: string) => { scheduled.push(id); return 5; });
    t.mock.method(f.experience, 'sync', async () => {
      const index = ++calls;
      if (index === 2) overlapping.resolve();
      await (index === 1 ? first : rest).promise;
      if (index === 1 || lastFails) throw new Error('SUMMARY_UNAVAILABLE');
    });
    const delivery = f.receive(message('summary-order', '/new 一次正式派发，多次摘要投递'));
    try {
      await within(overlapping.promise);
      await within(f.resumed.promise);
      first.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(scheduled.length, 0, 'the older failure must not enqueue a retry');
    } finally {
      first.resolve();
      rest.resolve();
      await within(delivery);
      await within(f.connection.drain());
    }
    const project = f.db.getProjectByThread('chat', 'summary-order')!;
    assert.deepEqual(scheduled, lastFails ? [project.id] : []);
    assert.equal(f.resumes(), 1);
  });
}
