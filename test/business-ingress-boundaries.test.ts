import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CardActionEvent, LarkChannel, NormalizedMessage, ResourceDescriptor } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { RoleDiscussion } from '../apps/server/src/agents/role-discussion.js';
import type { ChannelDiscussion } from '../apps/server/src/agents/channel-discussion.js';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { BusinessExperience } from '../apps/server/src/gateway/business-experience.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';
import { IntakeParser } from '../apps/server/src/gateway/intake/intake-parser.js';
import { GracefulLifecycle } from '../apps/server/src/ops/graceful-lifecycle.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('FIXTURE_BOUNDARY_TIMEOUT')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
function descendants(value: unknown): Array<Record<string, unknown>> {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(descendants);
  const item = value as Record<string, unknown>;
  return [item, ...Object.values(item).flatMap(descendants)];
}
function message(messageId: string, content: string, resources: ResourceDescriptor[] = [], rootId?: string): NormalizedMessage {
  return { messageId, chatId: 'chat', chatType: 'group', senderId: 'open-owner', content,
    rawContentType: resources.length ? 'post' : 'text', resources, rootId, mentions: [], mentionAll: false,
    mentionedBot: true, createTime: Date.now(),
    raw: { sender: { sender_id: { open_id: 'open-owner', union_id: 'owner' } } } };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-business-boundaries-'));
  await cp(path.resolve('crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  const lanes = new Lanes();
  let modelCalls = 0, discussionCalls = 0;
  const runnerAborts: string[] = [];
  const runtimes = new PackRuntimeRegistry(db, root, pack => {
    const runner = new WorkflowRunner(db, root, pack, { execute: async () => {
      modelCalls++;
      throw new Error('MODEL_EXECUTION_FORBIDDEN_IN_BOUNDARY_FIXTURE');
    } });
    const originalAbort = runner.abort.bind(runner);
    runner.abort = projectId => { runnerAborts.push(projectId); originalAbort(projectId); };
    return runner;
  }, undefined, new Set(['pi']));
  runtimes.seedChannel('chat', 'feishu', '合成业务群', 'mvp-brief-spec-crew', 2, .4);
  const initial = await runtimes.forChat('chat');
  const configuration = new ChannelConfiguration(db, runtimes, {
    allowedChatIds: new Set(['chat']), adminUnionIds: new Set(['owner']),
  });
  const experience = new BusinessExperience(db, new BusinessActions(db, configuration, runtimes, lanes), runtimes);
  const roleStarted = deferred(), resourceStarted = deferred(), patchStarted = deferred(), patchReleased = deferred();
  let roleSignal: AbortSignal | undefined, resourceSignal: AbortSignal | undefined;
  let holdPatches = false;
  const roleDiscussion = new RoleDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'fixture-only',
    model: 'gpt-6-luna', repoRoot: root, execute: async (_profile, _turns, options) => {
      roleSignal = options.signal; roleStarted.resolve();
      return new Promise<never>((_, reject) => {
        const aborted = () => reject(new DOMException('Fixture cancelled', 'AbortError'));
        if (options.signal.aborted) aborted(); else options.signal.addEventListener('abort', aborted, { once: true });
      });
    } });
  const roleAborts: string[] = [];
  const originalRoleAbort = roleDiscussion.abort.bind(roleDiscussion);
  roleDiscussion.abort = projectId => { roleAborts.push(projectId); originalRoleAbort(projectId); };
  const intake = new IntakeParser(db, { snapshotRoot: path.join(root, 'data/intake'),
    parse: async () => { throw new Error('PARSER_MUST_NOT_RUN_BEFORE_CANCEL'); } });
  const handlers = new Map<string, (event: never) => unknown>();
  const cards = new Map<string, unknown>();
  const sent: Array<{ text?: string; card?: unknown }> = [];
  const replyIds = new Map<string, string>();
  let sequence = 0;
  const remote = { on: (name: string, handler: (event: never) => unknown) => { handlers.set(name, handler); },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, content: { text?: string; card?: unknown }) => {
      sent.push(content); const messageId = `sent-${++sequence}`;
      if (content.card) cards.set(messageId, content.card);
      return { messageId };
    },
    updateCard: async (messageId: string, card: unknown) => {
      if (holdPatches) { patchStarted.resolve(); await patchReleased.promise; }
      cards.set(messageId, card);
    },
    rawClient: { im: { message: { reply: async (request: { data: { uuid: string; content: string; msg_type: string } }) => {
      let messageId = replyIds.get(request.data.uuid);
      if (!messageId) {
        messageId = `reply-${++sequence}`; replyIds.set(request.data.uuid, messageId);
        if (request.data.msg_type === 'interactive') cards.set(messageId, JSON.parse(request.data.content));
        else sent.push(JSON.parse(request.data.content) as { text: string });
      }
      return { code: 0, data: { message_id: messageId } };
    } } } },
  } as unknown as LarkChannel;
  const lifecycle = new GracefulLifecycle({ stopAccepting: () => {}, releaseLeases: () => {}, flushStorage: () => {} });
  const connection = await connectBusinessChannel({ appId: 'fixture-app', appSecret: 'fixture-only', domain: 'feishu',
    db, lanes, runtimes, runner: initial.runner, businessExperience: experience, roleDiscussion, intake, lifecycle,
    channelDiscussion: { ask: async () => { discussionCalls++; throw new Error('DISCUSSION_MUST_NOT_RUN_FOR_INVALID_COMMAND'); },
      abortAllAndDrain: async () => {} } as unknown as ChannelDiscussion,
    resourceLoader: async (_messageId, _resource, signal) => {
      resourceSignal = signal; resourceStarted.resolve();
      return new Promise<never>((_, reject) => {
        const aborted = () => reject(new DOMException('Fixture cancelled', 'AbortError'));
        if (signal.aborted) aborted(); else signal.addEventListener('abort', aborted, { once: true });
      });
    },
    ingress: { allowedGroupChats: new Set(['chat']), pack: initial.pack, packHash: initial.packHash },
    channelFactory: () => remote });
  const makeProject = () => {
    const project = db.createProject({ title: '合成项目', demand: '只测控制边界，不执行模型。', chatId: 'chat', rootId: 'project-root',
      ownerId: 'owner', packId: initial.pack.manifest.id, packVersion: initial.pack.manifest.version,
      packHash: initial.packHash, entryNodeId: initial.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .4 });
    const gate = initial.pack.workflow.nodes.find(node => node.type === 'human_gate')!;
    db.setProjectState(project.id, gate.id, 'waiting_gate');
    return db.getProject(project.id)!;
  };
  const receive = (input: NormalizedMessage) => Promise.resolve(handlers.get('message')!(input as never));
  const settle = () => within(lifecycle.whenIdle());
  const click = (projectId: string, operation: string) => {
    const summary = db.raw.prepare('SELECT message_id FROM business_project_summaries WHERE project_id=?')
      .get(projectId) as { message_id: string };
    const value = descendants(cards.get(summary.message_id)).find(node => node.action === 'crewos_project_control' && node.operation === operation);
    assert.ok(value, `Missing ${operation} callback`);
    const event: CardActionEvent = { chatId: 'chat', messageId: summary.message_id, operator: { openId: 'open-owner' },
      action: { tag: 'button', value: { ...value } }, raw: { operator: { union_id: 'owner' } } };
    return handlers.get('cardAction')!(event as never);
  };
  t.after(async () => {
    patchReleased.resolve();
    for (const project of db.raw.prepare('SELECT id FROM projects').all() as Array<{ id: string }>) roleDiscussion.abort(project.id);
    // Production stop must release the intake promise; a failed assertion must not leave a test process hanging.
    if (resourceSignal && !resourceSignal.aborted) await connection.executeControl({ actorUnionId: 'owner', chatId: 'chat' },
      { action: 'stop', projectId: db.getProjectByThread('chat', 'project-root')!.id, requestId: 'fixture-cleanup-stop' });
    await connection.disconnect(); await settle(); db.close(); await rm(root, { recursive: true, force: true });
    assert.equal(modelCalls, 0, 'Control and malformed command fixtures may not start a formal model node');
  });
  return { db, experience, remote, initial, roleDiscussion, roleStarted, resourceStarted, patchStarted, patchReleased,
    roleSignal: () => roleSignal, resourceSignal: () => resourceSignal, roleAborts, runnerAborts, sent,
    holdPatches: () => { holdPatches = true; }, receive, settle, click, makeProject, discussionCalls: () => discussionCalls };
}

test('business mode malformed slash commands never create a project or request a model', async t => {
  const f = await fixture(t);
  for (const [index, command] of ['/foo', '/console WRONG', '/ask', '/ask P-0001 coordinator'].entries()) {
    await f.receive(message(`invalid-${index}`, command));
    await f.settle();
  }
  assert.equal((f.db.raw.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n, 0);
  assert.equal(f.discussionCalls(), 0);
  assert.ok(f.sent.some(item => item.text), 'Malformed commands should have visible guidance');
});

test('summary status and budget callbacks return a visible successful result through the connected handler', async t => {
  const f = await fixture(t), project = f.makeProject();
  await f.experience.sync(project.id, f.remote);
  for (const operation of ['status', 'budget']) {
    const before = f.sent.length;
    assert.equal(f.click(project.id, operation), undefined, 'SDK callback acknowledges without waiting for model or remote card work');
    await f.settle();
    const replies = f.sent.slice(before).map(item => item.text ?? '').join('\n');
    assert.match(replies, new RegExp(f.db.projectCode(project.id)));
    assert.match(replies, operation === 'status' ? /等你确认|等待|待确认/ : /预算|费用|单步/);
  }
});

test('card stop aborts role and intake before a slow remote card patch and stops the runner once', async t => {
  const f = await fixture(t), project = f.makeProject();
  await f.experience.sync(project.id, f.remote);
  const roleTask = f.roleDiscussion.ask({ project, pack: f.initial.pack, roleId: 'coordinator',
    question: '仅测试取消信号', messageId: 'role-active', actorUnionId: 'owner' }).catch(error => error);
  await within(f.roleStarted.promise);
  await f.receive(message('attachment-active', '补充一份合成资料', [{ type: 'file', fileKey: 'fixture-file', fileName: 'scope.pdf' }], 'project-root'));
  await within(f.resourceStarted.promise);
  f.holdPatches();
  assert.equal(f.click(project.id, 'stop'), undefined);
  await within(f.patchStarted.promise);
  assert.equal(f.db.getProject(project.id)?.status, 'stopped');
  assert.deepEqual(f.runnerAborts, [project.id]);
  assert.ok(f.roleAborts.includes(project.id));
  assert.equal(f.roleSignal()?.aborted, true, 'Role request must be cancelled while updateCard is still waiting');
  assert.equal(f.resourceSignal()?.aborted, true, 'Attachment download must be cancelled while updateCard is still waiting');
  await within(roleTask);
  f.patchReleased.resolve(); await f.settle();
  assert.equal(f.db.getProject(project.id)?.status, 'stopped');
  assert.equal((f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='project_stopped'")
    .get(project.id) as { n: number }).n, 1);
});
