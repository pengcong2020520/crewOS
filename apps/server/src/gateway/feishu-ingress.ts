import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import type { WorkflowRunner } from '../engine/workflow.js';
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
  | { kind: 'slash'; text: string; resumeProjectId?: string }
  | { kind: 'project'; project: ProjectRow; isRoot: boolean; inThread: boolean; shouldReply: boolean };

export interface IngressConfig {
  allowedGroupChats: ReadonlySet<string>;
  pack: CrewPack;
  packHash: string;
  runner?: Pick<WorkflowRunner, 'submitGate' | 'retryFailed'>;
}

// Persist the request before a separate worker resumes the workflow. The event
// callback does not wait for role/model work, which may exceed Feishu's ACK time.
export function ingestBusinessMessage(db: CrewDb, lanes: Lanes, config: IngressConfig, message: InboundGroupMessage): IngressResult {
  if (message.chatType !== 'group') return { kind: 'ignored', reason: 'GROUP_ONLY' };
  if (!config.allowedGroupChats.has(message.chatId)) return { kind: 'ignored', reason: 'GROUP_NOT_ALLOWED' };
  if (!message.chatId || !message.messageId || !message.senderUnionId) return { kind: 'ignored', reason: 'MISSING_IDENTITY' };

  const text = message.text.trim();
  const threadRoot = message.rootId || message.messageId;
  const inThread = Boolean(message.rootId && message.rootId !== message.messageId);
  const recent = !inThread ? db.recentProjectForOwner(message.chatId, message.senderUnionId, 30 * 60_000, /^\/retry(?:\s|$)/i.test(text)) : undefined;
  const recentIncludingFailed = !inThread && !message.mentionedBusinessBot
    ? db.recentProjectForOwner(message.chatId, message.senderUnionId, 30 * 60_000, true) : undefined;
  const soleOwnerProject = recentIncludingFailed && db.listActiveProjects(message.chatId)
    .filter((project) => project.owner_union_id === message.senderUnionId).length === 1 ? recentIncludingFailed : undefined;
  const current = inThread ? db.getProjectByThread(message.chatId, threadRoot) : message.mentionedBusinessBot ? recent : soleOwnerProject;
  const slash = (message.mentionedBusinessBot || text.startsWith('/') || Boolean(inThread && current))
    ? handleSlash(db, lanes, { text, chatId: message.chatId, rootId: inThread ? threadRoot : undefined,
      actorId: message.senderUnionId, currentProject: current, roles: config.pack.manifest.roles.map((role) => role.id), runner: config.runner })
    : { handled: false as const };
  if (slash.handled) return { kind: 'slash', text: slash.text ?? '', ...(slash.resumeProjectId ? { resumeProjectId: slash.resumeProjectId } : {}) };
  if (!text) return { kind: 'ignored', reason: 'EMPTY_DEMAND' };

  if (inThread) {
    const project = current;
    if (!project) return { kind: 'ignored', reason: 'UNKNOWN_THREAD' };
    const recorded = db.emitEvent(project.id, 'thread_message', { messageId: message.messageId, actorUnionId: message.senderUnionId, text }, `message:${message.messageId}`);
    db.touchProject(project.id);
    return { kind: 'project', project, isRoot: false, inThread: true, shouldReply: recorded && (message.mentionedBusinessBot || project.owner_union_id === message.senderUnionId) };
  }

  if (!message.mentionedBusinessBot && !soleOwnerProject) return { kind: 'ignored', reason: 'BOT_NOT_MENTIONED' };

  if (current && !text.startsWith('/new ')) {
    const recorded = db.emitEvent(current.id, 'group_message', { messageId: message.messageId, actorUnionId: message.senderUnionId, text }, `message:${message.messageId}`);
    db.touchProject(current.id);
    return { kind: 'project', project: current, isRoot: false, inThread: false, shouldReply: recorded };
  }

  const demand = text.startsWith('/new ') ? text.slice(5).trim() : text;
  if (!demand) return { kind: 'ignored', reason: 'EMPTY_DEMAND' };

  const pack = config.pack.manifest;
  const existing = db.getProjectByThread(message.chatId, threadRoot);
  const project = db.createProject({
    title: demand.slice(0, 80), demand,
    domain: message.domain, chatId: message.chatId, rootId: threadRoot, ownerId: message.senderUnionId,
    packId: pack.id, packVersion: pack.version, packHash: config.packHash,
    entryNodeId: config.pack.workflow.entry, budgetLimitUsd: pack.budget.defaultProjectLimitUsd,
    stepLimitUsd: pack.budget.defaultStepLimitUsd,
  });
  db.emitEvent(project.id, 'project_message', { messageId: message.messageId, actorUnionId: message.senderUnionId, text: demand }, `message:${message.messageId}`);
  return { kind: 'project', project, isRoot: true, inThread: false, shouldReply: !existing };
}
