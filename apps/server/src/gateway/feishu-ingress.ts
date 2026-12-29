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
  createdAtMs?: number;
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
  | { kind: 'project'; project: ProjectRow; isRoot: boolean; inThread: boolean; shouldReply: boolean; noteAck?: string };

// A thread note supplies context only. No wording here grants a capability,
// advances a gate, changes an approved answer or dispatches a role.
function threadIntent(owner: boolean, text: string) {
  if (!owner || /^[\/#]/.test(text)) return 'discussion';
  if (/^(?:纠偏|确认要求|明确要求|修改意见)\s*[:：]\s*\S/u.test(text)) return 'requirement';
  if (/^(?:请(?!问)|补充|重要|务必|需要|必须|不要|保留|改为|更正|修正|纠偏)\s*\S/u.test(text) && !/[?？]$/.test(text)) return 'note';
  return 'discussion';
}

function noteConfirmation(status: string, intent: ReturnType<typeof threadIntent>, text: string): string | undefined {
  if (intent === 'discussion' || status === 'done' || status === 'stopped') return;
  const recorded = intent === 'requirement' ? '已记下这条要求' : '已记下补充';
  if (status === 'waiting_gate') return `${recorded}，供后续步骤读取。本轮内容未改，如需返工请打回并写明修改意见。`;
  if (status === 'failed' || status === 'budget_paused') {
    // Keep incidental follow-ups quiet while blocked. A marked supplement
    // or correction still needs confirmation of when it can be considered.
    const explicit = intent === 'requirement' || /^(?:重要|务必|必须|补充(?:说明|要求)?\s*[:：])/u.test(text);
    return explicit ? `${recorded}，恢复后供后续步骤读取。项目仍暂停。` : undefined;
  }
  return `${recorded}，供后续步骤读取。已开始的步骤不会自动重做。`;
}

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
      createdAtMs: message.createdAtMs, actorId: message.senderUnionId, currentProject: current, roles: config.pack.manifest.roles.map((role) => role.id),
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
    const owner = project.owner_union_id === message.senderUnionId;
    const intent = threadIntent(owner, text);
    const { recorded, overflow } = db.recordThreadMessage(project, { messageId: message.messageId,
      actorUnionId: message.senderUnionId, text, intent });
    const noteAck = recorded ? overflow ?? noteConfirmation(project.status, intent, text) : undefined;
    return { kind: 'project', project, isRoot: false, inThread: true,
      shouldReply: recorded && (message.mentionedBusinessBot || owner), ...(noteAck ? { noteAck } : {}) };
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
