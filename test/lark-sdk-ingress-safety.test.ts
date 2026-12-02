import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { createLarkChannel, EventDispatcher, type LarkChannelOptions,
  type NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { larkTransportSettings } from '../apps/server/src/gateway/lark-transport-settings.js';

const require = createRequire(import.meta.url);
const sdkVersion = (require('@larksuiteoapi/node-sdk/package.json') as { version: string }).version;
const quiet = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(safety?: LarkChannelOptions['safety']) {
  assert.equal(sdkVersion, '1.77.0', 'Review the private dispatcher contract probe when upgrading the pinned SDK');
  const chatId = `chat-${randomUUID()}`;
  const channel = createLarkChannel({ appId: `fixture-${randomUUID()}`, appSecret: 'offline-fixture-only',
    transport: 'webhook', logger: quiet, safety,
    policy: { groupAllowlist: [chatId], requireMention: false, dmMode: 'disabled' },
  });
  let identityRequests = 0;
  Object.assign(channel.rawClient, { request: async (request: { url?: string }) => {
    assert.equal(request.url, '/open-apis/bot/v3/info', 'No real API or resource request is permitted');
    identityRequests++;
    return { code: 0, bot: { open_id: 'fixture-bot', app_name: 'Offline fixture' } };
  } });
  await channel.connect();
  assert.equal(identityRequests, 1);
  assert.equal(channel.rawWsClient, undefined, 'Webhook fixtures must never construct a WebSocket client');
  // Test-only, version-pinned contract probe: the real SDK dispatcher and safety
  // pipeline are exercised. Production code must not depend on this private field.
  const dispatcher = (channel as unknown as { dispatcher: EventDispatcher }).dispatcher;
  assert.ok(dispatcher instanceof EventDispatcher);
  const event = (rootId: string, messageType: string, content: Record<string, string>) => {
    const messageId = `message-${randomUUID()}`;
    return { schema: '2.0', header: { event_type: 'im.message.receive_v1', event_id: randomUUID() },
      event: { sender: { sender_id: { open_id: 'fixture-user', union_id: 'fixture-union' }, sender_type: 'user' },
        message: { message_id: messageId, chat_id: chatId, chat_type: 'group', create_time: String(Date.now()),
          message_type: messageType, content: JSON.stringify(content), root_id: rootId, parent_id: rootId } } };
  };
  return { channel, event, push: (raw: ReturnType<typeof event>) => dispatcher.invoke(raw, { needCheck: false }) };
}

const identity = (message: NormalizedMessage) => ({ messageId: message.messageId, rootId: message.rootId,
  parentId: message.replyToMessageId, content: message.content, type: message.rawContentType, resources: message.resources });

test('real pinned SDK dispatches commands and attachments separately without changing their topic identity', async () => {
  const { channel, event, push } = await fixture(larkTransportSettings().safety);
  const received: NormalizedMessage[] = [];
  channel.on('message', (message) => { received.push(message); });
  const rootA = `root-${randomUUID()}`, rootB = `root-${randomUUID()}`;
  const inputs = [event(rootA, 'text', { text: '/new 新需求' }), event(rootB, 'text', { text: '/budget' }),
    event(rootA, 'file', { file_key: 'fixture-file', file_name: '范围说明.pdf' }),
    event(rootB, 'image', { image_key: 'fixture-image' })];
  try { for (const input of inputs) await push(input); }
  finally { await channel.disconnect(); }
  assert.deepEqual(received.map(identity), [
    { messageId: inputs[0]!.event.message.message_id, rootId: rootA, parentId: rootA,
      content: '/new 新需求', type: 'text', resources: [] },
    { messageId: inputs[1]!.event.message.message_id, rootId: rootB, parentId: rootB,
      content: '/budget', type: 'text', resources: [] },
    { messageId: inputs[2]!.event.message.message_id, rootId: rootA, parentId: rootA,
      content: '<file key="fixture-file" name="范围说明.pdf"/>', type: 'file',
      resources: [{ type: 'file', fileKey: 'fixture-file', fileName: '范围说明.pdf' }] },
    { messageId: inputs[3]!.event.message.message_id, rootId: rootB, parentId: rootB,
      content: '![image](fixture-image)', type: 'image', resources: [{ type: 'image', fileKey: 'fixture-image' }] },
  ]);
});

test('real SDK keeps the serial chat queue and suppresses duplicate delivery during and after handling', async () => {
  const { channel, event, push } = await fixture(larkTransportSettings().safety);
  const first = event('root-a', 'text', { text: '/new 项目' });
  const second = event('root-b', 'text', { text: '/budget' });
  const entered = deferred(), release = deferred(), secondFinished = deferred();
  const calls: string[] = [];
  let active = 0, maxActive = 0;
  channel.on('message', async (message) => {
    active++;
    maxActive = Math.max(maxActive, active);
    calls.push(message.messageId);
    try {
      if (message.messageId === first.event.message.message_id) {
        entered.resolve();
        await release.promise;
      } else secondFinished.resolve();
    } finally { active--; }
  });
  try {
    await push(first);
    await entered.promise;
    await push(second);
    await push(first); // In-flight duplicate must not enter the queue again.
    assert.deepEqual(calls, [first.event.message.message_id]);
    release.resolve();
    await secondFinished.promise;
    await nextTurn(); // Let SDK finally blocks commit seen IDs and release locks.
    await push(first);
    await push(second);
    await nextTurn();
  } finally {
    release.resolve();
    await channel.disconnect();
  }
  assert.equal(maxActive, 1, 'Disabling the chat queue would allow the second handler to overlap');
  assert.deepEqual(calls, [first.event.message.message_id, second.event.message.message_id]);
});

test('unconfigured SDK batching can join commands from separate topics under the last message identity', async () => {
  const { channel, event, push } = await fixture();
  const received: NormalizedMessage[] = [];
  channel.on('message', (message) => { received.push(message); });
  const first = event('root-a', 'text', { text: '/new 第一话题' });
  const second = event('root-b', 'text', { text: '/budget' });
  try { await push(first); await push(second); }
  finally { await channel.disconnect(); } // Public drain flushes the pending real SDK batch.
  assert.equal(received.length, 1);
  assert.equal(received[0]!.content, '/new 第一话题\n\n/budget');
  assert.equal(received[0]!.messageId, second.event.message.message_id);
  assert.equal(received[0]!.rootId, 'root-b');
});
