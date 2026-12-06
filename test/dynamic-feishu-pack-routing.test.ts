import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import type { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { DocDeliveryRetryTimers } from '../apps/server/src/engine/doc-delivery-outbox.js';
import { connectBusinessChannel, runtimeForInbound, type IngressTrace } from '../apps/server/src/gateway/lark-channel.js';
import { GracefulLifecycle } from '../apps/server/src/ops/graceful-lifecycle.js';
import { ServiceWorkGate } from '../apps/server/src/ops/service-work-gate.js';
import { IncidentHealer } from '../apps/server/src/ops/incident-healer.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

test('transport selects each group default for new roots and pinned runner for prior projects', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-dynamic-route-'));
  const briefId = 'mvp-brief-spec-crew';
  const fullId = 'mvp-fullstack-crew';
  for (const id of [briefId, fullId]) await cp(path.resolve('crews', id), path.join(root, 'crews', id), { recursive: true });
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const resumed: Array<{ id: string; packId: string }> = [];
  const aborted: Array<{ id: string; packId: string }> = [];
  const runtimes = new PackRuntimeRegistry<WorkflowRunner>(db, root, (pack) => ({
    repoRoot: root,
    abort: (id: string) => { aborted.push({ id, packId: pack.manifest.id }); },
    resume: async (id: string) => {
      resumed.push({ id, packId: pack.manifest.id });
      db.setProjectState(id, 'gate_scope_confirm', 'waiting_gate');
      return db.getProject(id)!;
    },
  }) as WorkflowRunner, undefined, new Set(['messages-tool-use', 'pi']));
  runtimes.seedChannel('chat-a', 'feishu', 'A', briefId, 3, 0.5);
  runtimes.seedChannel('chat-b', 'feishu', 'B', fullId, 6, 1);
  const initial = await runtimes.forChat('chat-a');
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const sent: Array<{ chat: string; text: string }> = [];
  const ingressTrace: IngressTrace[] = [];
  const fakeChannel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (chat: string, input: { text: string }) => { sent.push({ chat, text: input.text }); return { messageId: `bot-${sent.length}` }; },
  } as unknown as LarkChannel;
  const options = { appId: 'app', appSecret: 'secret', domain: 'feishu' as const, db, lanes: new Lanes(),
    runner: initial.runner, runtimes,
    onIngressTrace: (event: IngressTrace) => ingressTrace.push(event),
    ingress: { allowedGroupChats: new Set(['chat-a', 'chat-b']), pack: initial.pack, packHash: initial.packHash },
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel };
  const connection = await connectBusinessChannel(options);
  const message = (chatId: string, messageId: string, content: string): NormalizedMessage => ({
    messageId, chatId, chatType: 'group', senderId: 'open-owner', content, rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot: true, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'owner' } } },
  });
  try {
    assert.ok(onMessage);
    await onMessage(message('chat-a', 'root-a1', 'Brief request'));
    await onMessage(message('chat-b', 'root-b1', 'Full request'));
    await onMessage({ ...message('chat-a', 'root-a-no-mention', '/new Unmentioned request'), mentionedBot: false });
    const old = db.getProjectByThread('chat-a', 'root-a1')!;
    const other = db.getProjectByThread('chat-b', 'root-b1')!;
    assert.equal(db.getProjectByThread('chat-a', 'root-a-no-mention')?.pack_id, briefId);
    assert.ok(ingressTrace.some((event) => event.stage === 'sdk' && event.hasNewToken && !event.mentionedBot));
    assert.ok(ingressTrace.some((event) => event.stage === 'ingested' && event.kind === 'project'));
    assert.equal(old.pack_id, briefId);
    assert.equal(other.pack_id, fullId);
    assert.equal(old.budget_limit_usd, 3);
    assert.equal(other.budget_limit_usd, 6);
    db.raw.prepare('UPDATE channels SET default_pack_id=? WHERE chat_id=?').run(fullId, 'chat-a');
    await onMessage(message('chat-a', 'root-a2', 'New full request'));
    assert.equal(db.getProjectByThread('chat-a', 'root-a2')!.pack_id, fullId);
    const prior = await runtimeForInbound(options, {
      domain: 'feishu', chatId: 'chat-a', chatType: 'group', messageId: 'budget', senderUnionId: 'owner',
      mentionedBusinessBot: false, text: `/budget ${old.id}`,
    });
    assert.equal(prior.pack.manifest.id, briefId);
    const raisePrior = await runtimeForInbound(options, {
      domain: 'feishu', chatId: 'chat-a', chatType: 'group', messageId: 'budget-raise', senderUnionId: 'owner',
      mentionedBusinessBot: false, text: `/budget raise ${db.projectCode(old.id)} step=0.80 total=3.00 restart`,
    });
    assert.equal(raisePrior.pack.manifest.id, briefId);
    await connection.drain();
    assert.ok(resumed.some((run) => run.id === old.id && run.packId === briefId));
    assert.ok(resumed.some((run) => run.id === other.id && run.packId === fullId));
    await onMessage(message('chat-a', 'stop-old', `/stop ${old.id}`));
    assert.deepEqual(aborted, [{ id: old.id, packId: briefId }]);
    db.raw.prepare('UPDATE channels SET default_pack_id=? WHERE chat_id=?').run('missing-pack', 'chat-b');
    const beforeUnrelated = sent.length;
    const beforeTrace = ingressTrace.length;
    await onMessage({ ...message('chat-b', 'ordinary', '群主屏闲聊'), mentionedBot: false });
    await onMessage({ ...message('chat-b', 'orphan', '未知话题'), rootId: 'unknown-root', mentionedBot: false });
    assert.equal(sent.length, beforeUnrelated);
    assert.deepEqual(ingressTrace.slice(beforeTrace).map((event) => [event.stage, event.reason]), [
      ['sdk', undefined], ['filtered', 'BOT_NOT_MENTIONED_OR_COMMAND'],
      ['sdk', undefined], ['filtered', 'UNKNOWN_THREAD'],
    ]);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 4);
  } finally { await connection.disconnect(); db.close(); }
});

test('document outbox retries automatically, serially and without repeated group failure replies', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-doc-delivery-retry-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/harness-crew'));
  const packHash = await hashPack(pack.dir);
  const project = db.createProject({ title: '自动投递', demand: '测试文档', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash, entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 3, stepLimitUsd: 0.5 });
  const markdown = '# 自动投递';
  db.raw.prepare(`INSERT INTO doc_delivery_outbox
    (publication_id,project_id,node_id,artifact_id,content_sha256,markdown,created_at)
    VALUES (?,?,?,?,?,?,?)`).run('publication', project.id, pack.workflow.entry, 'scope_brief',
    createHash('sha256').update(markdown).digest('hex'), markdown, new Date().toISOString());
  let attempts = 0;
  let active = 0;
  let peakActive = 0;
  let recovered!: () => void;
  const completed = new Promise<void>((resolve) => { recovered = resolve; });
  const runner = { repoRoot: root, resume: async (id: string) => {
    attempts++;
    active++;
    peakActive = Math.max(peakActive, active);
    try {
      if (attempts === 1) throw new Error('DOC_DELIVERY_PENDING_FEISHU_DOC_GET_503');
      db.raw.prepare("UPDATE doc_delivery_outbox SET status='delivered' WHERE project_id=?").run(id);
      db.setProjectState(id, 'gate_scope_confirm', 'waiting_gate');
      recovered();
      return db.getProject(id)!;
    } finally { active--; }
  } } as unknown as WorkflowRunner;
  const sent: string[] = [];
  const fakeChannel = { on: () => () => {}, connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text: string }) => { sent.push(input.text); return { messageId: `bot-${sent.length}` }; },
  } as unknown as LarkChannel;
  const connection = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db,
    lanes: new Lanes(), runner, ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    deliveryRetryDelaysMs: { initial: 10, max: 20 },
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  try {
    await Promise.race([completed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DOC_RETRY_TIMEOUT')), 800))]);
    await connection.drain();
    assert.equal(attempts, 2);
    assert.equal(peakActive, 1);
    assert.equal(sent.filter((text) => text.includes('飞书文档暂未同步')).length, 1);
    assert.equal(db.getProject(project.id)?.status, 'waiting_gate');
  } finally { await connection.disconnect(); db.close(); }
});

test('document retry timers cap backoff and stop prevents further callbacks', async () => {
  const timers = new DocDeliveryRetryTimers(5, 20);
  assert.equal(timers.schedule('p', () => {}), 5);
  timers.cancelTimer('p');
  assert.equal(timers.schedule('p', () => {}), 10);
  timers.cancelTimer('p');
  assert.equal(timers.schedule('p', () => {}), 20);
  timers.cancelTimer('p');
  assert.equal(timers.schedule('p', () => {}), 20);
  timers.cancelTimer('p');
  let fired = false;
  timers.schedule('p', () => { fired = true; });
  timers.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fired, false);
  assert.equal(timers.schedule('p', () => { fired = true; }), undefined);
});

test('/stop and channel shutdown cancel pending document retry without another remote attempt', async () => {
  for (const mode of ['stop', 'shutdown'] as const) {
    const root = await mkdtemp(path.join(tmpdir(), `crewos-doc-retry-${mode}-`));
    const db = new CrewDb(path.join(root, 'crewos.sqlite'));
    const pack = await loadCrewPack(path.resolve('crews/harness-crew'));
    const packHash = await hashPack(pack.dir);
    const project = db.createProject({ title: mode, demand: '测试', chatId: 'chat', rootId: 'root', ownerId: 'owner',
      packId: pack.manifest.id, packVersion: pack.manifest.version, packHash, entryNodeId: pack.workflow.entry,
      budgetLimitUsd: 3, stepLimitUsd: 0.5 });
    const markdown = '# 测试';
    db.raw.prepare(`INSERT INTO doc_delivery_outbox
      (publication_id,project_id,node_id,artifact_id,content_sha256,markdown,created_at)
      VALUES (?,?,?,?,?,?,?)`).run('publication', project.id, pack.workflow.entry, 'scope_brief',
      createHash('sha256').update(markdown).digest('hex'), markdown, new Date().toISOString());
    let attempts = 0;
    let aborts = 0;
    const runner = { repoRoot: root,
      resume: async () => { attempts++; throw new Error('DOC_DELIVERY_PENDING_FEISHU_DOC_GET_503'); },
      abort: () => { aborts++; },
    } as unknown as WorkflowRunner;
    let onMessage!: (message: NormalizedMessage) => Promise<void>;
    let firstFailure!: () => void;
    const failed = new Promise<void>((resolve) => { firstFailure = resolve; });
    const fakeChannel = {
      on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
      connect: async () => {}, disconnect: async () => {},
      send: async (_chat: string, input: { text: string }) => {
        if (input.text.includes('飞书文档暂未同步')) firstFailure();
        return { messageId: 'bot' };
      },
    } as unknown as LarkChannel;
    const connection = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db,
      lanes: new Lanes(), runner, ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
      deliveryRetryDelaysMs: { initial: 50, max: 50 },
      channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
    try {
      await Promise.race([failed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DOC_RETRY_FAILURE_TIMEOUT')), 800))]);
      if (mode === 'shutdown') connection.stopAccepting();
      else await onMessage({ messageId: 'stop-command', chatId: 'chat', chatType: 'group', senderId: 'open-owner',
        content: `/stop ${db.projectCode(project.id)}`, rawContentType: 'text', resources: [], mentions: [],
        mentionAll: false, mentionedBot: false, createTime: Date.now(),
        raw: { sender: { sender_id: { union_id: 'owner' } } } });
      await new Promise((resolve) => setTimeout(resolve, 85));
      assert.equal(attempts, 1, mode);
      if (mode === 'stop') { assert.equal(aborts, 1); assert.equal(db.getProject(project.id)?.status, 'stopped'); }
    } finally { await connection.disconnect(); db.close(); }
  }
});

test('service shutdown stops new group intake and drains a running workflow before closing transport', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-service-drain-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/harness-crew'));
  const packHash = await hashPack(pack.dir);
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  let transportClosed = false;
  const fakeChannel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => { transportClosed = true; },
    send: async () => ({ messageId: 'reply' }),
  } as unknown as LarkChannel;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const runner = { repoRoot: root, resume: async (id: string) => {
    started();
    await held;
    db.setProjectState(id, 'gate_scope_confirm', 'waiting_gate');
    return db.getProject(id)!;
  } } as unknown as WorkflowRunner;
  let connection!: Awaited<ReturnType<typeof connectBusinessChannel>>;
  let flushed = false;
  const lifecycle = new GracefulLifecycle({
    stopAccepting: () => connection.stopAccepting(),
    releaseLeases: () => connection.closeTransport(),
    flushStorage: () => { flushed = true; },
  }, 100);
  connection = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(), runner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash }, lifecycle, workGate: new ServiceWorkGate(),
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  const message = (id: string): NormalizedMessage => ({
    messageId: id, chatId: 'chat', chatType: 'group', senderId: 'open-owner', content: 'Demand', rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot: true, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'owner' } } },
  });
  try {
    assert.ok(onMessage);
    await onMessage(message('root-1'));
    await entered;
    const shutdown = lifecycle.shutdown();
    await onMessage(message('root-2'));
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 1);
    assert.equal(transportClosed, false);
    release();
    assert.deepEqual(await shutdown, { drained: true, pending: 0 });
    assert.equal(transportClosed, true);
    assert.equal(flushed, true);
  } finally { release(); await connection.disconnect(); db.close(); }
});

test('workflow failure reaches the incident healer without suppressing the group reply', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-service-incident-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/harness-crew'));
  const packHash = await hashPack(pack.dir);
  const replies: string[] = [];
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const fakeChannel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text: string }) => { replies.push(input.text); return { messageId: `bot-${replies.length}` }; },
  } as unknown as LarkChannel;
  const healer = new IncidentHealer(db, root, { upsert: async ({ idempotencyKey }) => `local:${idempotencyKey}` });
  const runner = { repoRoot: root, resume: async (id: string) => {
    db.setProjectState(id, 'first', 'failed', 'MODEL_UNAVAILABLE');
    throw new Error('MODEL_UNAVAILABLE');
  } } as unknown as WorkflowRunner;
  const connection = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(), runner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    onWorkflowFailure: async (project, error) => {
      await healer.report({ severity: 'P1', module: 'workflow', packId: project.pack_id,
        projectId: project.id, nodeId: project.current_node_id, errorCode: 'MODEL_UNAVAILABLE', errorDetail: String(error) });
    },
  });
  try {
    assert.ok(onMessage);
    await onMessage({
      messageId: 'root', chatId: 'chat', chatType: 'group', senderId: 'open-owner', content: 'Demand', rawContentType: 'text',
      resources: [], mentions: [], mentionAll: false, mentionedBot: true, createTime: Date.now(),
      raw: { sender: { sender_id: { union_id: 'owner' } } },
    });
    await connection.drain();
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM incident_alerts').get()!.n, 1);
    assert.ok(replies.some((text) => text.includes('MODEL_UNAVAILABLE')));
  } finally { await connection.disconnect(); db.close(); }
});

test('owner stop emits one stop notice without an incident or cancelled-workflow reply', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-stop-route-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/harness-crew'));
  const packHash = await hashPack(pack.dir);
  const replies: string[] = [];
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const fakeChannel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text: string }) => { replies.push(input.text); return { messageId: `bot-${replies.length}` }; },
  } as unknown as LarkChannel;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const runner = { repoRoot: root, resume: async () => {
    started();
    await held;
    throw new Error('MODEL_ABORTED');
  } } as unknown as WorkflowRunner;
  let incidents = 0;
  const connection = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(), runner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    onWorkflowFailure: async () => { incidents++; },
  });
  const message = (id: string, content: string, rootId?: string): NormalizedMessage => ({
    messageId: id, chatId: 'chat', chatType: 'group', senderId: 'open-owner', content, rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot: true, rootId, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'owner' } } },
  });
  try {
    assert.ok(onMessage);
    await onMessage(message('root', 'Demand'));
    await entered;
    const project = db.getProjectByThread('chat', 'root')!;
    await onMessage(message('stop', `/stop ${project.id}`, 'root'));
    assert.equal(db.getProject(project.id)?.status, 'stopped');
    release();
    await connection.drain();
    assert.equal(replies.length, 2);
    assert.match(replies[1]!, /已停止/);
    assert.equal(incidents, 0);
  } finally { release(); await connection.disconnect(); db.close(); }
});
