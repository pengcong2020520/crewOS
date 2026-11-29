import { createLarkChannel, Domain, type LarkChannel, type NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { CrewDb } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import { ingestBusinessMessage, type InboundGroupMessage, type IngressConfig } from './feishu-ingress.js';
import { loadRoleProfile } from '../agents/role-profile.js';
import { runRoleChat } from '../agents/model-chat.js';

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
  model?: { baseUrl: string; apiKey: string; model: string };
}

// The official SDK owns WS handshake, event verification, normalization and
// its in-memory duplicate filter. SQLite remains the durable idempotency layer.
export async function connectBusinessChannel(options: BusinessChannelOptions): Promise<LarkChannel> {
  const active = new Map<string, Promise<void>>();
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
      await channel.send(message.chatId, { text: result.text }, message.rootId ? { replyTo: message.messageId, replyInThread: true } : undefined);
    } else if (result.kind === 'project' && result.shouldReply) {
      const projectId = result.project.id;
      const prior = active.get(projectId) ?? Promise.resolve();
      const task = prior.catch(() => {}).then(async () => {
        const project = options.db.getProject(projectId);
        if (!project || project.status === 'stopped') return;
        if (!options.model) {
          await channel.send(message.chatId, { text: `项目 ${projectId} 已记录；模型未配置，暂不能生成角色回复。` }, result.inThread ? { replyTo: message.messageId, replyInThread: true } : undefined);
          return;
        }
        const roleId = options.db.selectedRole(projectId, options.ingress.pack.workflow.coordinator);
        const profile = await loadRoleProfile(options.ingress.pack, roleId);
        const turns = options.db.projectConversation(projectId);
        const response = await runRoleChat(profile, turns, options.model);
        if (response.estimatedCostUsd !== undefined) options.db.addCost(projectId, response.estimatedCostUsd);
        options.db.emitEvent(projectId, 'agent_reply', { roleId, text: response.text, model: response.model,
          inputTokens: response.inputTokens, outputTokens: response.outputTokens, estimatedCostUsd: response.estimatedCostUsd ?? null });
        options.db.touchProject(projectId);
        const text = `【${profile.name}】${response.text}`;
        await channel.send(message.chatId, { text }, result.inThread ? { replyTo: message.messageId, replyInThread: true } : undefined);
      }).catch(async (error: unknown) => {
        options.db.emitEvent(projectId, 'agent_reply_failed', { messageId: message.messageId, error: String(error) });
        console.error('CrewOS role reply failed:', error instanceof Error ? error.message : String(error));
        try { await channel.send(message.chatId, { text: '本次角色回复失败，消息已保留；请稍后重试。' }, result.inThread ? { replyTo: message.messageId, replyInThread: true } : undefined); }
        catch (sendError) { console.error('CrewOS failure reply failed:', sendError); }
      }).finally(() => { if (active.get(projectId) === task) active.delete(projectId); });
      active.set(projectId, task);
    }
  });
  await channel.connect();
  return channel;
}
