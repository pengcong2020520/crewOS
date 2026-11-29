import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import { handleSlash } from './slash.js';

// A verified transport adapter must supply unionId. The SDK's normalized senderId
// prefers open_id, which is not interchangeable with the owner_union_id in SQLite.
export interface InboundGroupMessage {
  domain: 'feishu' | 'lark';
  chatId: string;
  chatType: 'group' | 'p2p';
  messageId: string;
  rootId?: string;
  senderUnionId: string;
  mentionedBusinessBot: boolean;
  text: string;
}

export type IngressResult =
  | { kind: 'ignored'; reason: string }
  | { kind: 'slash'; text: string }
  | { kind: 'project'; project: ProjectRow; isRoot: boolean };

export interface IngressConfig {
  allowedGroupChats: ReadonlySet<string>;
  pack: CrewPack;
  packHash: string;
}

// Persist the request before a separate worker resumes the workflow. The event
// callback does not wait for role/model work, which may exceed Feishu's ACK time.
export function ingestBusinessMessage(db: CrewDb, lanes: Lanes, config: IngressConfig, message: InboundGroupMessage): IngressResult {
  if (message.chatType !== 'group') return { kind: 'ignored', reason: 'GROUP_ONLY' };
  if (!config.allowedGroupChats.has(message.chatId)) return { kind: 'ignored', reason: 'GROUP_NOT_ALLOWED' };
  if (!message.chatId || !message.messageId || !message.senderUnionId) return { kind: 'ignored', reason: 'MISSING_IDENTITY' };

  const text = message.text.trim();
  const threadRoot = message.rootId || message.messageId;
  const slash = message.mentionedBusinessBot
    ? handleSlash(db, lanes, { text, chatId: message.chatId, rootId: threadRoot, actorId: message.senderUnionId })
    : { handled: false as const };
  if (slash.handled) return { kind: 'slash', text: slash.text ?? '' };
  if (!text) return { kind: 'ignored', reason: 'EMPTY_DEMAND' };

  if (message.rootId && message.rootId !== message.messageId) {
    const project = db.getProjectByThread(message.chatId, message.rootId);
    if (!project) return { kind: 'ignored', reason: 'UNKNOWN_THREAD' };
    db.emitEvent(project.id, 'thread_message', { messageId: message.messageId, actorUnionId: message.senderUnionId, text }, `message:${message.messageId}`);
    return { kind: 'project', project, isRoot: false };
  }

  if (!message.mentionedBusinessBot) return { kind: 'ignored', reason: 'BOT_NOT_MENTIONED' };

  const pack = config.pack.manifest;
  const project = db.createProject({
    title: text.slice(0, 80), demand: text,
    domain: message.domain, chatId: message.chatId, rootId: threadRoot, ownerId: message.senderUnionId,
    packId: pack.id, packVersion: pack.version, packHash: config.packHash,
    entryNodeId: config.pack.workflow.entry, budgetLimitUsd: pack.budget.defaultProjectLimitUsd,
    stepLimitUsd: pack.budget.defaultStepLimitUsd,
  });
  return { kind: 'project', project, isRoot: true };
}
