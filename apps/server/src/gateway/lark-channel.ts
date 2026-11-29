import { createLarkChannel, Domain, type LarkChannel, type NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { CrewDb } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import { ingestBusinessMessage, type InboundGroupMessage, type IngressConfig } from './feishu-ingress.js';

export function fromLarkMessage(message: NormalizedMessage, domain: 'feishu' | 'lark'): InboundGroupMessage | undefined {
  const raw = message.raw;
  if (!raw || typeof raw !== 'object' || !('sender' in raw)) return undefined;
  const sender = raw.sender;
  if (!sender || typeof sender !== 'object' || !('sender_id' in sender)) return undefined;
  const ids = sender.sender_id;
  if (!ids || typeof ids !== 'object' || !('union_id' in ids) || typeof ids.union_id !== 'string' || !ids.union_id) return undefined;
  return {
    domain,
    chatId: message.chatId,
    chatType: message.chatType,
    messageId: message.messageId,
    rootId: message.rootId,
    senderUnionId: ids.union_id,
    mentionedBusinessBot: message.mentionedBot,
    text: message.content,
  };
}

export interface BusinessChannelOptions {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
  db: CrewDb;
  lanes: Lanes;
  ingress: IngressConfig;
}

// The official SDK owns WS handshake, event verification, normalization and
// its in-memory duplicate filter. SQLite remains the durable idempotency layer.
export async function connectBusinessChannel(options: BusinessChannelOptions): Promise<LarkChannel> {
  const channel = createLarkChannel({
    appId: options.appId,
    appSecret: options.appSecret,
    domain: options.domain === 'feishu' ? Domain.Feishu : Domain.Lark,
    includeRawEvent: true,
    policy: {
      requireMention: false, // Root demands still require @Bot in our durable ingress.
      dmMode: 'disabled',
      groupAllowlist: [...options.ingress.allowedGroupChats],
      respondToMentionAll: false,
    },
  });
  channel.on('message', async (message) => {
    const inbound = fromLarkMessage(message, options.domain);
    if (!inbound) {
      console.warn('CrewOS dropped an event without union_id; check the test app identity permissions.');
      return; // Never authorize with senderId's open_id fallback.
    }
    const result = ingestBusinessMessage(options.db, options.lanes, options.ingress, inbound);
    if (result.kind === 'slash') {
      await channel.send(message.chatId, { text: result.text }, { replyTo: message.messageId, replyInThread: Boolean(message.rootId) });
    } else if (result.kind === 'project' && result.isRoot) {
      await channel.send(message.chatId, { text: `项目 ${result.project.id} 已入库，等待工作流执行器处理。` }, { replyTo: message.messageId, replyInThread: true });
    }
  });
  await channel.connect();
  return channel;
}
