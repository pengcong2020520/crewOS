import { isReviewedGate, type CrewPack } from '../../../../packages/protocol/src/crew.js';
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
  replyToMessageId?: string;
  senderUnionId: string;
  senderOpenId?: string;
  mentionedBusinessBot: boolean;
  text: string;
}

export type IngressResult =
  | { kind: 'ignored'; reason: string }
  | { kind: 'slash'; text: string; resumeProjectId?: string; retryDeliveryProjectId?: string }
  | { kind: 'project'; project: ProjectRow; isRoot: boolean; inThread: boolean; shouldReply: boolean };

export interface IngressConfig {
  allowedGroupChats: ReadonlySet<string>;
  pack: CrewPack;
  packHash: string;
  projectBudgetUsd?: number;
  stepBudgetUsd?: number;
  channelContext?: string;
  runner?: Pick<WorkflowRunner, 'submitGate' | 'retryFailed'> & Partial<Pick<WorkflowRunner, 'abort' | 'restartBudgetPaused'>>;
  selfMediaDeliveryEnabled?: boolean;
  selfMediaDeliveryRequirements?: { render?: boolean; wechat?: boolean };
}

export function finalReleaseGateIds(pack: CrewPack): ReadonlySet<string> {
  return new Set(pack.workflow.nodes.filter((node) => isReviewedGate(pack, node) &&
    pack.workflow.nodes.find((next) => next.id === node.next)?.type === 'done')
    .map((node) => node.id));
}

// Persist the request before a separate worker resumes the workflow. The event
// callback does not wait for role/model work, which may exceed Feishu's ACK time.
export function ingestBusinessMessage(db: CrewDb, lanes: Lanes, config: IngressConfig, message: InboundGroupMessage): IngressResult {
  if (message.chatType !== 'group') return { kind: 'ignored', reason: 'GROUP_ONLY' };
  if (!config.allowedGroupChats.has(message.chatId)) return { kind: 'ignored', reason: 'GROUP_NOT_ALLOWED' };
  if (!message.chatId || !message.messageId || !message.senderUnionId) return { kind: 'ignored', reason: 'MISSING_IDENTITY' };

  const text = message.text.trim();
  const threadRoot = message.rootId || message.replyToMessageId || message.messageId;
  const inThread = threadRoot !== message.messageId;
  const current = inThread ? db.getProjectByThread(message.chatId, threadRoot) : undefined;
  if (inThread && !current) return { kind: 'ignored', reason: 'UNKNOWN_THREAD' };
  if (inThread && /^\/new(?:\s|$)/i.test(text)) return { kind: 'slash', text: '请在群主输入框发送 /new 需求，以新根消息创建项目。' };
  const explicitProjectRef = text.match(/^\/budget\s+raise\s+([a-f0-9-]{36}|P-\d{1,12})(?:\s|$)/i)?.[1]
    ?? text.match(/^\/(?:budget|approve|reject|retry|stop)\s+([a-f0-9-]{36}|P-\d{1,12})(?:\s|$)/i)?.[1];
  if (inThread && explicitProjectRef && db.resolveProjectRef(explicitProjectRef)?.id !== current?.id) {
    return { kind: 'slash', text: '本话题只处理所属项目；请切换到目标项目的话题，或在群主输入框明确发送项目 ID。' };
  }
  const slash = (message.mentionedBusinessBot || text.startsWith('/') || Boolean(inThread && current))
    ? handleSlash(db, lanes, { text, chatId: message.chatId, rootId: inThread ? threadRoot : undefined, messageId: message.messageId,
      actorId: message.senderUnionId, currentProject: current, roles: config.pack.manifest.roles.map((role) => role.id),
      releaseGateIds: finalReleaseGateIds(config.pack), runner: config.runner,
      selfMediaDeliveryEnabled: config.selfMediaDeliveryEnabled,
      selfMediaDeliveryRequirements: config.selfMediaDeliveryRequirements })
    : { handled: false as const };
  if (slash.handled) return { kind: 'slash', text: slash.text ?? '',
    ...(slash.resumeProjectId ? { resumeProjectId: slash.resumeProjectId } : {}),
    ...(slash.retryDeliveryProjectId ? { retryDeliveryProjectId: slash.retryDeliveryProjectId } : {}) };
  if (!text) return { kind: 'ignored', reason: 'EMPTY_DEMAND' };

  if (inThread) {
    const project = current;
    if (!project) return { kind: 'ignored', reason: 'UNKNOWN_THREAD' };
    const recorded = db.emitEvent(project.id, 'thread_message', { messageId: message.messageId, actorUnionId: message.senderUnionId, text }, `message:${message.messageId}`);
    db.touchProject(project.id);
    return { kind: 'project', project, isRoot: false, inThread: true, shouldReply: recorded && (message.mentionedBusinessBot || project.owner_union_id === message.senderUnionId) };
  }

  if (!message.mentionedBusinessBot && !/^\/new(?:\s|$)/i.test(text)) return { kind: 'ignored', reason: 'BOT_NOT_MENTIONED' };

  const demand = /^\/new(?:\s|$)/i.test(text) ? text.slice(4).trim() : text;
  if (!demand) return { kind: 'ignored', reason: 'EMPTY_DEMAND' };

  const pack = config.pack.manifest;
  const existing = db.getProjectByThread(message.chatId, threadRoot);
  const project = db.createProject({
    title: demand.slice(0, 80), demand,
    domain: message.domain, chatId: message.chatId, rootId: threadRoot, ownerId: message.senderUnionId,
    packId: pack.id, packVersion: pack.version, packHash: config.packHash,
    entryNodeId: config.pack.workflow.entry, budgetLimitUsd: config.projectBudgetUsd ?? pack.budget.defaultProjectLimitUsd,
    stepLimitUsd: config.stepBudgetUsd ?? pack.budget.defaultStepLimitUsd,
  });
  db.emitEvent(project.id, 'project_message', { messageId: message.messageId, actorUnionId: message.senderUnionId, text: demand }, `message:${message.messageId}`);
  if (!existing && config.channelContext) db.emitEvent(project.id, 'channel_context_snapshot',
    { context: config.channelContext.slice(0, 1000) }, `channel-context:${project.id}`);
  return { kind: 'project', project, isRoot: true, inThread: false, shouldReply: !existing };
}
