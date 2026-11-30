import type { CardActionEvent, NormalizedMessage } from '@larksuiteoapi/node-sdk';

export interface AdminIdentity { unionId: string; chatId: string; messageId: string }
export interface AdminPolicy { unionIds: ReadonlySet<string>; opsChatIds: ReadonlySet<string> }

function unionFromMessage(message: NormalizedMessage): string | undefined {
  const raw = message.raw as { sender?: { sender_id?: { union_id?: unknown } } } | undefined;
  return typeof raw?.sender?.sender_id?.union_id === 'string' && raw.sender.sender_id.union_id
    ? raw.sender.sender_id.union_id : undefined;
}

export function authorizeAdminMessage(message: NormalizedMessage, policy: AdminPolicy): AdminIdentity | undefined {
  const unionId = unionFromMessage(message);
  if (!unionId || !policy.unionIds.has(unionId) || !message.chatId || !message.messageId) return undefined;
  if (message.chatType === 'group') {
    if (!policy.opsChatIds.has(message.chatId) ||
      !(message.mentionedBot || /^\/(?:forge|incident|admin)(?:\s|$)/i.test(message.content.trim()))) return undefined;
  } else if (message.chatType !== 'p2p') return undefined;
  return { unionId, chatId: message.chatId, messageId: message.messageId };
}

export function authorizeAdminCard(event: CardActionEvent, policy: AdminPolicy, expectedChatId: string): AdminIdentity | undefined {
  const raw = event.raw as { operator?: { union_id?: unknown } } | undefined;
  const unionId = raw?.operator?.union_id;
  if (typeof unionId !== 'string' || !unionId || !policy.unionIds.has(unionId) ||
    !event.messageId || !event.chatId || event.chatId !== expectedChatId) return undefined;
  return { unionId, chatId: event.chatId, messageId: event.messageId };
}
