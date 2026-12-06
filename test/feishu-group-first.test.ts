import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import type { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { ChannelDiscussion } from '../apps/server/src/agents/channel-discussion.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { BusinessExperience } from '../apps/server/src/gateway/business-experience.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';
import { ConsoleSessions } from '../apps/server/src/web/console-sessions.js';

test('resident group-first wiring discusses without projects, explicitly starts once and pairs only a trusted Feishu identity', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-group-first-'));
  await cp(path.resolve('crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/test.sqlite'));
  const lanes = new Lanes();
  let formalStarts = 0, modelCalls = 0;
  const runtimes = new PackRuntimeRegistry(db, root, () => ({ repoRoot: root, resume: async (id: string) => {
    formalStarts++;
    const project = db.getProject(id)!;
    db.setProjectState(id, project.current_node_id, 'running');
    return db.getProject(id);
  } } as unknown as WorkflowRunner), undefined, new Set(['pi']));
  runtimes.seedChannel('chat', 'feishu', '合成业务群', 'mvp-brief-spec-crew', 2, .4);
  db.raw.prepare('UPDATE channels SET channel_context=? WHERE chat_id=?').run('仅使用合成资料。', 'chat');
  const initial = await runtimes.forChat('chat');
  const configuration = new ChannelConfiguration(db, runtimes, { allowedChatIds: new Set(['chat']), adminUnionIds: new Set(['owner']) });
  const sessions = new ConsoleSessions(new Set(['chat']));
  const experience = new BusinessExperience(db, new BusinessActions(db, configuration, runtimes, lanes), runtimes, sessions);
  const discussion = new ChannelDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'fixture-only',
    model: 'gpt-6-luna', lanes, fetchImpl: (async () => {
      modelCalls++;
      assert.equal(db.raw.prepare("SELECT count(*) n FROM channel_discussion_turns WHERE status='started'").get()!.n, 1);
      return new Response(JSON.stringify({ model: 'gpt-6-luna', content: [{ type: 'text', text: '可以先把目标说清楚，需要正式交付时再立项。' }],
        usage: { input_tokens: 80, output_tokens: 20, cost: .00004 } }));
    }) as typeof fetch });
  const handlers = new Map<string, (event: never) => unknown>();
  const sent: Array<{ text?: string; card?: unknown }> = [];
  const replies: Array<{ content: string; uuid: string; reply_in_thread: boolean; msg_type?: string }> = [];
  const ids = new Map<string, string>();
  const channel = { on: (name: string, handler: (event: never) => unknown) => { handlers.set(name, handler); },
    connect: async () => {}, disconnect: async () => {}, updateCard: async () => {},
    send: async (_chat: string, input: { text?: string; card?: unknown }) => { sent.push(input); return { messageId: `sent-${sent.length}` }; },
    rawClient: { im: { message: { reply: async (request: { data: typeof replies[number] }) => {
      let id = ids.get(request.data.uuid);
      if (!id) { id = `reply-${ids.size + 1}`; ids.set(request.data.uuid, id); replies.push(request.data); }
      return { code: 0, data: { message_id: id } };
    } } } },
  } as unknown as LarkChannel;
  const connection = await connectBusinessChannel({ appId: 'fixture-app', appSecret: 'fixture-only', domain: 'feishu',
    db, lanes, runtimes, runner: initial.runner, businessExperience: experience, channelDiscussion: discussion,
    ingress: { allowedGroupChats: new Set(['chat']), pack: initial.pack, packHash: initial.packHash },
    channelFactory: (() => channel) });
  const message = (messageId: string, content: string, mentionedBot = true, rootId?: string): NormalizedMessage => ({
    messageId, chatId: 'chat', chatType: 'group', senderId: 'open-owner', content, rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot, rootId, createTime: Date.now(),
    raw: { sender: { sender_id: { open_id: 'open-owner', union_id: 'owner' } } },
  });
  const deliver = async (input: NormalizedMessage) => {
    await handlers.get('message')!(input as never);
    await connection.drain();
  };
  try {
    await deliver(message('ambient', '未点名的日常讨论', false));
    await deliver(message('greeting', '你好'));
    await deliver(message('courtesy', '谢谢'));
    assert.equal(modelCalls, 0);
    await deliver(message('discussion', '怎样把需求说清楚？'));
    await deliver(message('discussion', '怎样把需求说清楚？'));
    assert.equal(modelCalls, 1, 'A redelivery reuses the stored answer and stable outbound UUID');
    assert.equal(replies.filter(reply => reply.msg_type !== 'interactive').length, 1);
    assert.ok(replies.every(reply => reply.reply_in_thread === false));
    assert.equal(db.raw.prepare('SELECT count(*) n FROM projects').get()!.n, 0);
    assert.equal(formalStarts, 0);
    const replyId = ids.get(replies[0]!.uuid)!;
    await deliver(message('direct-followup', '那我们先讨论目标', false, replyId));
    assert.equal(modelCalls, 2, 'A direct reply to your own Bot discussion does not require another mention');
    await deliver(message('quoted-question', '另一个普通问题', true, 'unrelated-root'));
    assert.equal(modelCalls, 3);
    assert.equal(db.raw.prepare('SELECT count(*) n FROM projects').get()!.n, 0);
    await deliver(message('discussion-budget', '/budget', false));
    assert.match(JSON.stringify(sent.at(-1)), /群内讨论用量/);
    const pairing = sessions.beginPairing();
    await deliver(message('pair', `/console ${pairing.code}`, false));
    const exchange = sessions.exchange(pairing.pollToken);
    assert.equal(exchange.status, 'authorized');
    if (exchange.status === 'authorized') assert.deepEqual(exchange.actor, { actorUnionId: 'owner', chatId: 'chat' });
    await deliver(message('formal', '/new 只用合成数据的正式需求', false));
    await deliver(message('formal', '/new 只用合成数据的正式需求', false));
    assert.equal(formalStarts, 1);
    assert.equal(db.raw.prepare('SELECT count(*) n FROM projects').get()!.n, 1);
    const project = db.getProjectByThread('chat', 'formal')!;
    assert.equal(project.pack_hash, initial.packHash);
    const context = db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='channel_context_snapshot'")
      .get(project.id) as { payload_json: string };
    assert.equal(JSON.parse(context.payload_json).context, '仅使用合成资料。');
    const before = sent.length;
    await deliver(message('polite-in-topic', '收到', false, 'formal'));
    assert.equal(sent.length, before);
    await deliver({ ...message('forged', '/bind'), raw: { sender: { sender_id: { open_id: 'open-owner' } } } });
    assert.equal(db.raw.prepare('SELECT count(*) n FROM business_config_cards').get()!.n, 0);
  } finally { await connection.disconnect(); db.close(); await rm(root, { recursive: true, force: true }); }
});
