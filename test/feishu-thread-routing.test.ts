import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LarkChannel, NormalizedMessage, SendOptions } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import type { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { connectBusinessChannel, fromLarkMessage } from '../apps/server/src/gateway/lark-channel.js';
import type { RoleDiscussion } from '../apps/server/src/agents/role-discussion.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

test('new projects, progress, commands and thread followups reply under their own root', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-thread-route-'));
  const db = new CrewDb(path.join(root, 'db.sqlite'));
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-fullstack-crew'));
  const sent: Array<{ chatId: string; text: string; options?: SendOptions }> = [];
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const fakeChannel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (chatId: string, input: { text: string }, options?: SendOptions) => {
      sent.push({ chatId, text: input.text, options });
      return { messageId: `bot-${sent.length}` };
    },
  } as unknown as LarkChannel;
  const runner = { repoRoot: root, resume: async (id: string) => {
    db.emitEvent(id, 'step_completed', { nodeId: 'design_contract', next: 'implement_app' });
    db.setProjectState(id, 'implement_app', 'running');
  } } as unknown as WorkflowRunner;
  const packHash = await hashPack(pack.dir);
  const roleDiscussion = { ask: async () => '🔷 架构师 · 讨论\n这是主屏的答复。',
    abortAndDrain: async () => {}, abort: () => {} } as unknown as RoleDiscussion;
  const connect = () => connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(), runner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash }, roleDiscussion,
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  const connection = await connect();
  let restarted: Awaited<ReturnType<typeof connect>> | undefined;
  const message = (messageId: string, content: string, mentionedBot: boolean, rootId?: string): NormalizedMessage => ({
    messageId, chatId: 'chat', chatType: 'group', senderId: 'open-owner', content, rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot, rootId, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'owner' } } },
  });
  const waitFor = async (count: number) => {
    for (let index = 0; index < 100 && sent.length < count; index++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(sent.length >= count, `expected ${count} replies; saw ${sent.length}`);
  };
  try {
    assert.ok(onMessage);
    await onMessage(message('root-1', '第一个需求', true));
    await waitFor(3);
    assert.ok(sent.slice(0, 3).every((reply) => reply.options?.replyTo === 'root-1' && reply.options.replyInThread));

    await onMessage(message('unrelated', '群主屏闲聊', false));
    assert.equal(sent.length, 3);
    await onMessage(message('root-2', '第二个需求', true));
    await waitFor(6);
    assert.ok(sent.slice(3, 6).every((reply) => reply.options?.replyTo === 'root-2' && reply.options.replyInThread));

    await onMessage(message('reply-1', '补充第一个项目', false, 'root-1'));
    assert.equal(sent.at(-1)?.options?.replyTo, 'root-1');
    const first = db.getProjectByThread('chat', 'root-1')!;
    await onMessage(message('budget', `/budget ${first.id}`, false));
    assert.equal(sent.at(-1)?.options?.replyTo, 'budget');
    assert.equal(sent.at(-1)?.options?.replyInThread, false);
    await onMessage(message('status', '/status', false));
    assert.equal(sent.at(-1)?.options?.replyTo, 'status');
    assert.equal(sent.at(-1)?.options?.replyInThread, false);
    const beforeAsk = sent.length;
    await onMessage(message('ask', `/ask ${db.projectCode(first.id)} 架构师 如何验收？`, false));
    await waitFor(beforeAsk + 1);
    assert.match(sent.at(-1)!.text, /这是主屏的答复/);
    assert.equal(sent.at(-1)?.options?.replyTo, 'ask');
    assert.equal(sent.at(-1)?.options?.replyInThread, false);
    await onMessage(message('thread-budget', '/budget', false, 'root-1'));
    assert.equal(sent.at(-1)?.options?.replyTo, 'root-1');
    assert.equal(sent.at(-1)?.options?.replyInThread, true);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 2);
    await connection.disconnect();
    db.setProjectState(first.id, 'clarify_scope', 'queued');
    const beforeRestart = sent.length;
    restarted = await connect();
    await waitFor(beforeRestart + 2);
    assert.ok(sent.slice(beforeRestart).every((reply) => reply.options?.replyTo === 'root-1' && reply.options.replyInThread));
  } finally { await restarted?.disconnect(); await connection.disconnect(); db.close(); }
});

test('normalized direct replies preserve their parent ID for deterministic routing', () => {
  const event = {
    messageId: 'reply', chatId: 'chat', chatType: 'group', senderId: 'open-owner', content: '补充', rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot: false, replyToMessageId: 'root', createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'owner' } } },
  } as NormalizedMessage;
  assert.equal(fromLarkMessage(event, 'feishu')?.replyToMessageId, 'root');
});

test('stopped workflow sends only the slash acknowledgement; genuine failure still gets a reply', { timeout: 5000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-stop-reply-'));
  const db = new CrewDb(path.join(root, 'db.sqlite'));
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
  const sent: Array<{ text: string; options?: SendOptions }> = [];
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  let rejectRunning!: (error: Error) => void;
  let started!: () => void;
  const runningStarted = new Promise<void>((resolve) => { started = resolve; });
  let failureReplySent!: () => void;
  const failureReply = new Promise<void>((resolve) => { failureReplySent = resolve; });
  const fakeChannel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chatId: string, input: { text: string }, options?: SendOptions) => {
      sent.push({ text: input.text, options });
      if (input.text.includes('执行失败：MODEL_HTTP_500')) failureReplySent();
      return { messageId: `bot-${sent.length}` };
    },
  } as unknown as LarkChannel;
  const runner = {
    repoRoot: root,
    resume: async (id: string) => {
      const project = db.getProject(id)!;
      if (project.feishu_root_id === 'failed-root') {
        db.setProjectState(id, 'clarify_scope', 'failed', 'MODEL_HTTP_500');
        throw new Error('MODEL_HTTP_500');
      }
      started();
      return new Promise<never>((_resolve, reject) => { rejectRunning = reject; });
    },
    abort: () => rejectRunning(new Error('MODEL_ABORTED')),
  } as unknown as WorkflowRunner;
  const connection = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(), runner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash: await hashPack(pack.dir), runner },
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  const message = (messageId: string, content: string, mentionedBot: boolean, rootId?: string): NormalizedMessage => ({
    messageId, chatId: 'chat', chatType: 'group', senderId: 'open-owner', content, rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot, rootId, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'owner' } } },
  });
  try {
    assert.ok(onMessage);
    await onMessage(message('stop-root', '测试急停需求', true));
    await runningStarted;
    await onMessage(message('stop-command', '/stop', false, 'stop-root'));
    await onMessage(message('failed-root', '测试真实失败', true));
    // Shutdown now intentionally prevents queued work from starting. Exercise
    // the genuine failure while accepting work, before requesting shutdown.
    await failureReply;
    await connection.disconnect();
    assert.equal(sent.length, 4);
    assert.match(sent[0]!.text, /已接收/);
    assert.match(sent[1]!.text, /已停止/);
    assert.ok(sent.slice(0, 2).every((reply) => reply.options?.replyTo === 'stop-root' && reply.options.replyInThread));
    assert.ok(sent.slice(0, 2).every((reply) => !/MODEL_ABORTED|工作流未能继续/.test(reply.text)));
    assert.match(sent[3]!.text, /执行失败：MODEL_HTTP_500/);
    assert.match(sent[3]!.text, /可用 \/retry P-0002/);
    assert.ok(sent.slice(2).every((reply) => reply.options?.replyTo === 'failed-root' && reply.options.replyInThread));
  } finally { await connection.disconnect(); db.close(); }
});

for (const state of ['unknown', 'running'] as const) {
  test(`failed thread directs the owner to budget while a runtime attempt is ${state}`, { timeout: 5000 }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'crewos-thread-billing-'));
    const db = new CrewDb(path.join(root, 'db.sqlite'));
    t.after(() => db.close());
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
    const sent: Array<{ text: string; options?: SendOptions }> = [];
    let onMessage!: (message: NormalizedMessage) => Promise<void>;
    let markFailed!: () => void;
    const failed = new Promise<void>(resolve => { markFailed = resolve; });
    const channel = {
      on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
      connect: async () => {}, disconnect: async () => {},
      send: async (_chat: string, input: { text: string }, options?: SendOptions) => {
        sent.push({ text: input.text, options });
        if (input.text.includes('执行失败')) markFailed();
        return { messageId: `reply-${sent.length}` };
      },
    } as unknown as LarkChannel;
    const runner = { repoRoot: root, resume: async (id: string) => {
      const p = db.getProject(id)!;
      db.raw.prepare(`INSERT INTO runtime_attempts(attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,
        request_key,intent_epoch,owner_instance_id,owner_pid,state,cost_usd,charged_usd,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('pending', id, p.current_node_id, 'coordinator', 'pi',
        p.pack_hash, 'private-key', 0, 'private-owner', 123, state, 0, 0, '2026-12-01', '2026-12-01');
      db.setProjectState(id, p.current_node_id, 'failed', 'PI_COST_UNKNOWN');
      throw new Error('PI_COST_UNKNOWN');
    } } as unknown as WorkflowRunner;
    const connection = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu',
      db, lanes: new Lanes(), runner, ingress: { allowedGroupChats: new Set(['chat']), pack, packHash: await hashPack(pack.dir), runner },
      channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
    try {
      await onMessage({ messageId: 'billing-root', chatId: 'chat', chatType: 'group', senderId: 'open-owner',
        content: '/new 值班交接牌', rawContentType: 'text', resources: [], mentions: [], mentionAll: false,
        mentionedBot: true, createTime: Date.now(), raw: { sender: { sender_id: { union_id: 'owner' } } } });
      await failed;
      const reply = sent.at(-1)!;
      assert.equal(reply.options?.replyTo, 'billing-root');
      assert.equal(reply.options?.replyInThread, true);
      assert.match(reply.text, /费用待核对，暂不能重试/);
      assert.match(reply.text, /\/budget P-0001/);
      assert.doesNotMatch(reply.text, /\/retry|private-key|private-owner/);
    } finally { await connection.disconnect(); }
  });
}
