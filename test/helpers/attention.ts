import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { routeConsoleRequest } from '../../apps/server/src/web/console-server.js';
import { ConsoleSessions } from '../../apps/server/src/web/console-sessions.js';
import type { TestContext } from 'node:test';
import type { CardActionEvent, LarkChannel, NormalizedMessage, SendOptions } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../../apps/server/src/store/db.js';
import { Lanes } from '../../apps/server/src/engine/lanes.js';
import { WorkflowRunner, type RoleExecutor } from '../../apps/server/src/engine/workflow.js';
import { PackRuntimeRegistry } from '../../apps/server/src/engine/pack-runtime-registry.js';
import { BusinessActions } from '../../apps/server/src/gateway/business-actions.js';
import { ChannelConfiguration } from '../../apps/server/src/gateway/channel-configuration.js';
import { BusinessExperience } from '../../apps/server/src/gateway/business-experience.js';
import { connectBusinessChannel, type BusinessChannelConnection } from '../../apps/server/src/gateway/lark-channel.js';
import { durablePiMockExecutor } from './offline-pi.js';

const appId = 'test-app';
const allowedGroupChats = new Set(['chat', 'other-chat']);
const packId = 'mvp-brief-spec-crew';
type Card = { body: { elements: Array<{ content?: string }> } };
export const oldScope = '旧版只含封面';
export const newScope = '新版增加目录';

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Only the SDK transport and the role output are synthetic. Keep the remote
// thread alive across closes of the database, registry and business channel.
export async function attentionFixture(t: TestContext, executor?: (db: CrewDb) => RoleExecutor) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-attention-'));
  const file = path.join(root, 'data/state.sqlite');
  await cp(path.resolve('crews', packId), path.join(root, 'crews', packId), { recursive: true });
  const handlers = new Map<string, (event: never) => unknown>();
  const messages: Array<{ text: string; options?: SendOptions; chat: string }> = [];
  const cards = new Map<string, Card>();
  const summaries = new Map<string, object>();
  const patches: Array<{ id: string; card: object }> = [];
  const sends: Array<{ chat: string; id: string; options?: SendOptions; card: Card }> = [];
  const settings = { loseFirstReceipt: false, listed: true, receiptVariant: '', lookups: 0, summarySends: 0, executions: 0, scope: oldScope, cost: .01,
    beforeOutput: undefined as undefined | (() => Promise<void>), beforeReceipt: undefined as undefined | (() => Promise<void>) };
  const channel = {
    on(name: string, handler: (event: never) => unknown) { handlers.set(name, handler); },
    async connect() {}, async disconnect() {},
    async send(chat: string, body: { text?: string; card?: Card }, options?: SendOptions) {
      if (!body.card) {
        messages.push({ text: body.text ?? '', chat, options });
        return { messageId: 'text-' + messages.length };
      }
      const id = 'gate-' + (sends.length + 1);
      sends.push({ id, chat, options, card: body.card });
      cards.set(id, body.card);
      if (sends.length === 1) {
        await settings.beforeReceipt?.();
        if (settings.loseFirstReceipt) throw new Error('SYNTHETIC_RECEIPT_LOST');
      }
      return { messageId: id };
    },
    async updateCard(id: string, card: Card) {
      if (cards.has(id)) cards.set(id, card);
      else if (summaries.has(id)) summaries.set(id, card);
      else throw new Error('UNKNOWN_TEST_MESSAGE');
      patches.push({ id, card });
    },
    rawClient: { im: { image: { async create() { return { image_key: 'test-avatar' }; } }, message: {
      async reply({ path, data }: { path: { message_id: string }; data: { content: string } }) {
        const message_id = 'summary-' + path.message_id;
        settings.summarySends++;
        summaries.set(message_id, JSON.parse(data.content));
        return { code: 0, data: { message_id } };
      },
      async get({ path }: { path: { message_id: string } }) {
        return { code: 0, data: { items: [{ ...path, chat_id: 'chat', thread_id: 'thread-' + path.message_id }] } };
      },
      async list({ params }: { params: { container_id: string; page_token?: string } }) {
        settings.lookups++;
        const items = sends.filter(send => 'thread-' + send.options?.replyTo === params.container_id).map(send => ({
          message_id: send.id, chat_id: send.chat, root_id: send.options?.replyTo, msg_type: 'interactive',
          sender: { id: appId, sender_type: 'app', id_type: 'app_id' },
          body: { content: JSON.stringify(cards.get(send.id)) },
        }));
        if (settings.receiptVariant === 'longThread' || settings.receiptVariant === 'cursorLoop') {
          const page = Number(params.page_token ?? 0);
          if (page < 21) {
            return { code: 0, data: { has_more: true, page_token: String(settings.receiptVariant === 'cursorLoop' ? 1 : page + 1),
              items: Array.from({ length: 50 }, (_, n) => ({ message_id: 'text-' + page + '-' + n, msg_type: 'text' })) } };
          }
        }
        const first = items[0];
        if (first && settings.receiptVariant === 'conflictingRoot') {
          Object.assign(first, { parent_id: first.root_id, root_id: 'another-root' });
        }
        if (first && settings.receiptVariant === 'wrongNode') {
          first.body.content = first.body.content.replaceAll('"nodeId":"gate_kickoff"', '"nodeId":"other"');
        }
        if (first && settings.receiptVariant === 'duplicate') items.push({ ...first, message_id: 'different-message' });
        return { code: 0, data: { has_more: settings.receiptVariant === 'incomplete', items: settings.listed ? items : [] } };
      },
    } } },
  } as unknown as LarkChannel;

  let connection: BusinessChannelConnection | undefined;
  const open = async () => {
    const db = new CrewDb(file);
    const lanes = new Lanes();
    const execute: RoleExecutor['execute'] = async ({ project, node }) => {
      settings.executions++;
      await settings.beforeOutput?.();
      const artifacts: Record<string, string> = node.id === 'clarify_scope' ? {
        scope_brief: '# ' + settings.scope,
        clarify_questions: JSON.stringify([{ id: 'Q1', question: '选择范围', reason: '确定范围', default_option: 'A',
          options: [{ key: 'A', label: settings.scope }, { key: 'B', label: '只要正文' }] }]),
      } : { system_spec: '# 合成契约\nz.object({})\n```mermaid\nflowchart LR\nA-->B\n```' };
      for (const [artifactId, bytes] of Object.entries(artifacts)) {
        db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, artifactId,
          sha256: createHash('sha256').update(bytes).digest('hex') });
      }
      return { costUsd: settings.cost, artifacts };
    };
    const runtimes = new PackRuntimeRegistry(db, root, pack =>
      new WorkflowRunner(db, root, pack, executor?.(db) ?? durablePiMockExecutor(db, execute), lanes), undefined, new Set(['pi']));
    for (const chat of allowedGroupChats) runtimes.seedChannel(chat, 'feishu', '测试群', packId, 2, .4);
    const runtime = await runtimes.forChat('chat');
    const configuration = new ChannelConfiguration(db, runtimes, { allowedChatIds: allowedGroupChats, adminUnionIds: new Set() });
    const actions = new BusinessActions(db, configuration, runtimes, lanes);
    const experience = new BusinessExperience(db, actions, runtimes);
    return { db, lanes, runtimes, actions, experience, ...runtime };
  };
  let state = await open();
  const close = async () => {
    await connection?.disconnect();
    connection = undefined;
    state.db.close();
  };
  t.after(async () => { await close(); await rm(root, { recursive: true, force: true }); });
  const connect = async () => {
    const { db, pack, packHash, runner, lanes, runtimes, experience } = state;
    await runner.recoverPendingPublications();
    connection = await connectBusinessChannel({ appId, appSecret: 'fixture-only', domain: 'feishu', db, runner, lanes,
      runtimes, gateCardsEnabled: true, businessExperience: experience,
      ingress: { allowedGroupChats, pack, packHash, runner }, channelFactory: () => channel });
    await connection.drain();
  };
  const send = async (messageId: string, content: string, rootId?: string, actor = 'owner', chatId = 'chat', createTime = Date.now()) => {
    const message: NormalizedMessage = { messageId, content, rootId, chatId, chatType: 'group', senderId: 'open-' + actor,
      rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: !rootId,
      createTime, raw: { sender: { sender_id: { open_id: 'open-' + actor, union_id: actor } } } };
    await handlers.get('message')!(message as never);
  };
  return {
    root, file, appId, channel, settings, cards, sends, summaries, patches, messages, send, connect,
    get state() { return state; }, get connection() { return connection!; },
    async restart() { await close(); state = await open(); await connect(); },
    create(rootId = 'root', ownerId = 'owner', chatId = 'chat') {
      const { db, pack, packHash } = state;
      return db.createProject({ title: '合成项目' + rootId, demand: '制作画册', rootId, chatId, ownerId, packId,
        packVersion: pack.manifest.version, packHash, entryNodeId: pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .4 });
    },
    async click(messageId: string, actor = 'owner', operation: 'approve' | 'status' | 'budget' | 'stop' = 'approve') {
      const card = sends.find(item => item.id === messageId)?.card ?? summaries.get(messageId);
      let value: object | undefined;
      JSON.stringify(card, (_key, entry) => {
        if (entry?.action === 'crewos_gate' && entry.decision === operation ||
            entry?.action === 'crewos_project_control' && entry.operation === operation) value = entry;
        return entry;
      });
      if (!value) throw new Error('TEST_BUTTON_MISSING');
      const event: CardActionEvent = { messageId, chatId: 'chat', operator: { openId: 'open-' + actor },
        action: { tag: 'button', value }, raw: { operator: { union_id: actor }, action: { form_value: { Q1: 'A' } } } };
      await handlers.get('cardAction')!(event as never);
      await connection!.drain();
    },
  };
}

type Fixture = Awaited<ReturnType<typeof attentionFixture>>;

// Exercise the actual HTTP router, pairing and snapshot queries in process.
// Only the request and response streams are in memory, with no listening port.
export async function getConsole(f: Fixture, url: string, actor?: string, authorized = true) {
  const sessions = new ConsoleSessions(new Set(['chat', 'other-chat']));
  const headers = { host: '127.0.0.1:4870', cookie: '' };
  if (actor && authorized) {
    const pairing = sessions.beginPairing();
    assert.ok(sessions.authorize(pairing.code, { chatId: 'chat', actorUnionId: actor }));
    const result = sessions.exchange(pairing.pollToken);
    assert.equal(result.status, 'authorized');
    headers.cookie = 'crewos_console_session=' + result.sessionToken;
  }
  let status = 0, content = '';
  const response = { writeHead(code: number) { status = code; }, end(body: string) { content = body; } };
  await routeConsoleRequest({ db: f.state.db, lanes: f.state.lanes, repoRoot: f.root,
    allowedChatIds: new Set(actor ? ['chat', 'other-chat'] : ['chat']), sessions: actor ? sessions : undefined },
    4870, { method: 'GET', headers, url } as IncomingMessage, response as unknown as ServerResponse);
  return { status, body: JSON.parse(content), content };
}
