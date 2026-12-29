import { createLarkChannel, Domain, type CardActionEvent, type NormalizedMessage, type ResourceDescriptor, type SendOptions } from '@larksuiteoapi/node-sdk';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { verifyCommittedArtifact } from '../engine/gate-round.js';
import { budgetNotice, discussionHold } from '../engine/budget-state.js';
import { readUnsettledRuntimeBilling } from '../web/project-billing.js';
import type { Lanes } from '../engine/lanes.js';
import type { WorkflowRunner } from '../engine/workflow.js';
import { DocDeliveryRetryTimers, hasPendingDocDeliveries, docDeliveryFailureMessage } from '../engine/doc-delivery-outbox.js';
import type { PackRuntime, PackRuntimeRegistry } from '../engine/pack-runtime-registry.js';
import type { GracefulLifecycle } from '../ops/graceful-lifecycle.js';
import type { ServiceWorkGate } from '../ops/service-work-gate.js';
import type { ClarifyQuestion } from '../../../../packages/protocol/src/questions.js';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import { FeishuGateCards, gateAuditEvidence, loadRoleVisual } from './feishu-gate-cards.js';
import { PreviewNoticeRelay } from './preview-notices.js';
import { parseRoleChat, resolveRole, type RoleDiscussion } from '../agents/role-discussion.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { finalReleaseGateIds, ingestBusinessMessage, type InboundGroupMessage, type IngressConfig } from './feishu-ingress.js';
import { publicFailureSummary } from './public-error.js';
import { IntakeParser } from './intake/intake-parser.js';
import { downloadFeishuMessageResource } from './intake/feishu-resource.js';
import { IntakeError, type IntakeResult } from './intake/types.js';
import type { ChannelDiscussion } from '../agents/channel-discussion.js';
import type { BusinessExperience } from './business-experience.js';
import type { ConsoleActor, ConsoleCommand, ConsoleControlResult } from '../web/console-sessions.js';
import { larkTransportSettings } from './lark-transport-settings.js';
import { renderDiscussionBudgetCard } from './business-cards.js';
import { formatSelfMediaDeliveryReceipt, publicMediaErrorCode, selfMediaDeliveryAttemptState, type SelfMediaDeliveryHook } from '../media/self-media-feishu-delivery.js';
import { extractInboxMediaRefs, type SelfMediaInboxHook } from '../media/self-media-inbox-hook.js';

const MAX_MESSAGE_ATTACHMENTS = 8;

function discussionFailureText(db: CrewDb, projectId: string, messageId: string, code: string): string {
  if (code.startsWith('SOURCE_PARSE_CACHE_UNAVAILABLE')) return '附件解析结果不可用，请重新上传附件后再提问。';
  if (code === 'CHAT_ALREADY_RUNNING') return '本项目已有一条角色讨论在处理中，请稍后再问。';
  const hasUsage = db.raw.prepare("SELECT 1 FROM project_events WHERE project_id=? AND kind='role_chat_usage' AND dedup_key=?")
    .get(projectId, `role-chat-usage:${messageId}`);
  if (code === 'CHAT_BUDGET_LIMIT') {
    return hasUsage ? '讨论预算不足，本次费用已入账。用 /budget 查看。' : '讨论预算不足，本次请求未发出。用 /budget 查看余额。';
  }
  if (hasUsage || code === 'CHAT_INTERRUPTED_AFTER_USAGE') {
    return '角色讨论未完成，本次费用已入账。用 /budget 核对，系统不会自动重复提问。';
  }
  if (code === 'CHAT_REMOTE_OUTCOME_UNKNOWN' || code === 'CHAT_COST_UNAVAILABLE') {
    return `本次模型调用结果不确定。${discussionHold}`;
  }
  return '角色讨论未完成，请查看项目状态。';
}

export function messageTextWithoutResources(message: NormalizedMessage): string {
  if (['image', 'file', 'audio', 'video', 'sticker'].includes(message.rawContentType)) return '';
  let text = message.content;
  for (const resource of message.resources ?? []) {
    const escaped = resource.fileKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (resource.type === 'image') text = text.replace(new RegExp(`!\\[image\\]\\(${escaped}\\)`, 'g'), ' ');
    if (resource.type === 'file') text = text.replace(new RegExp(`<file\\s+key="${escaped}"[^>]*\\/?>`, 'g'), ' ');
  }
  return text.trim();
}

function intakeResources(message: NormalizedMessage): ResourceDescriptor[] {
  return (message.resources ?? []).filter((resource) => (resource.type === 'image' || resource.type === 'file')
    && Boolean(resource.fileKey) && resource.fileKey.length <= 512);
}

function safeAttachmentName(resource: ResourceDescriptor): string {
  const value = resource.type === 'image' && !resource.fileName ? '图片'
    : path.posix.basename((resource.fileName || '未命名文件').replaceAll('\\', '/'));
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || '附件';
}

function attachmentFileName(resource: ResourceDescriptor): string {
  return resource.fileName ? path.posix.basename(resource.fileName.replaceAll('\\', '/'))
    : resource.type === 'image' ? 'image' : 'unnamed';
}

function intakeResultLine(resource: ResourceDescriptor, result: IntakeResult): string {
  const name = safeAttachmentName(resource);
  if (result.status === 'ready') return `${name}：已解析，后续节点可引用。`;
  if (result.status === 'needs_vision') return `${name}：已保存；当前没有图像理解结果，图片内容未纳入分析。`;
  if (result.status === 'cancelled') return `${name}：已停止处理。`;
  return `${name}：未能解析（${result.errorCode ?? 'INTAKE_FAILED'}），请检查类型和文件大小。`;
}

function intakeReportKey(projectId: string, messageId: string): string {
  return `attachment-report:${projectId}:${messageId}`;
}

function durableReplyUuid(kind: string, projectId: string, messageId: string): string {
  const hash = createHash('sha256').update(`${kind}:${projectId}:${messageId}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

interface RoleAttachmentIntent {
  messageId: string;
  roleId: string;
  question: string;
  actorUnionId: string;
  replyTo: string;
  replyInThread: boolean;
}

function roleAttachmentKey(kind: 'intent' | 'result' | 'delivered', projectId: string, messageId: string): string {
  return `role-attachment-${kind}:${projectId}:${messageId}`;
}

export function fromLarkMessage(message: NormalizedMessage, domain: 'feishu' | 'lark'): InboundGroupMessage | undefined {
  const raw = message.raw;
  if (!raw || typeof raw !== 'object' || !('sender' in raw)) return undefined;
  const sender = raw.sender;
  if (!sender || typeof sender !== 'object' || !('sender_id' in sender)) return undefined;
  const ids = sender.sender_id;
  if (!ids || typeof ids !== 'object' || !('union_id' in ids) || typeof ids.union_id !== 'string' || !ids.union_id) return undefined;
  const openId = (ids as Record<string, unknown>).open_id;
  return {
    domain,
    chatId: message.chatId,
    chatType: message.chatType,
    messageId: message.messageId,
    createdAtMs: message.createTime ?? 0,
    rootId: message.rootId,
    replyToMessageId: message.replyToMessageId,
    senderUnionId: ids.union_id,
    ...(typeof openId === 'string' ? { senderOpenId: openId } : {}),
    mentionedBusinessBot: message.mentionedBot,
    text: messageTextWithoutResources(message),
  };
}

export interface BusinessChannelOptions {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
  db: CrewDb;
  lanes: Lanes;
  ingress: IngressConfig;
  runner: WorkflowRunner;
  runtimes?: PackRuntimeRegistry<WorkflowRunner>;
  lifecycle?: GracefulLifecycle;
  workGate?: ServiceWorkGate;
  onWorkflowFailure?: (project: ProjectRow, error: unknown) => Promise<void>;
  onIngressTrace?: (event: IngressTrace) => void;
  gateCardsEnabled?: boolean;
  roleDiscussion?: RoleDiscussion;
  channelDiscussion?: ChannelDiscussion;
  businessExperience?: BusinessExperience;
  intake?: IntakeParser;
  /** Set only when a self-media env flag is configured. Other packs never call it. */
  selfMediaDelivery?: SelfMediaDeliveryHook;
  selfMediaInbox?: SelfMediaInboxHook;
  resourceLoader?: (messageId: string, resource: ResourceDescriptor, signal: AbortSignal) => Promise<Buffer>;
  channelFactory?: typeof createLarkChannel;
  deliveryRetryDelaysMs?: { initial: number; max: number };
}
export interface IngressTrace {
  stage: 'sdk' | 'filtered' | 'admitted' | 'pack_resolved' | 'ingested' | 'error';
  reason?: string;
  chatType?: string;
  allowlisted?: boolean;
  hasRootLink?: boolean;
  mentionedBot?: boolean;
  startsWithSlash?: boolean;
  hasNewToken?: boolean;
  leadingInvisible?: boolean;
  kind?: string;
}
export interface BusinessChannelConnection {
  stopAccepting(): void;
  drain(): Promise<void>;
  closeTransport(): Promise<void>;
  disconnect(): Promise<void>;
  executeControl(actor: ConsoleActor, command: ConsoleCommand): Promise<ConsoleControlResult>;
}

export async function runtimeForInbound(options: BusinessChannelOptions, inbound: InboundGroupMessage): Promise<PackRuntime<WorkflowRunner>> {
  // Status reads only the authenticated chat's project ledger. A broken or
  // missing default pack must not hide a pinned project's waiting decision.
  if (!options.runtimes || /^\/status(?:\s|$)/i.test(inbound.text.trim())) {
    return { pack: options.ingress.pack, packHash: options.ingress.packHash, runner: options.runner };
  }
  const root = inbound.rootId || inbound.replyToMessageId;
  const threadProject = root ? options.db.getProjectByThread(inbound.chatId, root) : undefined;
  const explicitId = inbound.text.trim().match(/^\/budget\s+raise\s+([a-f0-9-]{36}|P-\d{1,12})(?:\s|$)/i)?.[1]
    ?? inbound.text.trim().match(/^\/(?:budget|approve|reject|retry|stop)\s+([a-f0-9-]{36}|P-\d{1,12})(?:\s|$)/i)?.[1];
  const explicitProject = explicitId ? options.db.resolveProjectRef(explicitId) : undefined;
  const project = threadProject ?? (explicitProject?.feishu_chat_id === inbound.chatId ? explicitProject : undefined);
  return project ? options.runtimes.forProject(project.id) : options.runtimes.forChat(inbound.chatId);
}

export function projectFailureSummary(error: string | null): string {
  return publicFailureSummary(error);
}

function verifiedDocumentId(db: CrewDb, project: ProjectRow, artifact: CrewPack['manifest']['artifacts'][number],
  repoRoot: string, allowLegacyWaiting = false): string | undefined {
  const binding = db.raw.prepare('SELECT feishu_doc_id,last_synced_ver FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
    .get(project.id, artifact.id) as { feishu_doc_id: string; last_synced_ver: number } | undefined;
  const delivery = db.raw.prepare('SELECT publication_id,status,content_sha256 FROM doc_delivery_outbox WHERE project_id=? AND artifact_id=? ORDER BY rowid DESC LIMIT 1')
    .get(project.id, artifact.id) as { publication_id: string; status: string; content_sha256: string } | undefined;
  const synced = db.raw.prepare("SELECT json_extract(payload_json,'$.contentHash') AS sha,json_extract(payload_json,'$.publicationId') AS publication_id,json_extract(payload_json,'$.docId') AS doc_id FROM project_events WHERE project_id=? AND kind='feishu_doc_synced' AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
    .get(project.id, artifact.id) as { sha: string; publication_id: string; doc_id: string } | undefined;
  if (!binding?.feishu_doc_id) return undefined;
  let hash: string;
  try {
    const root = realpathSync(path.join(repoRoot, 'workspace', project.id, 'artifacts'));
    const file = realpathSync(path.join(root, artifact.path));
    if (!file.startsWith(root + path.sep)) return undefined;
    hash = createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch { return undefined; }
  if (synced?.sha !== hash || synced.doc_id !== binding.feishu_doc_id) return undefined;
  if (delivery?.status === 'delivered' && delivery.content_sha256 === hash &&
    synced.publication_id === delivery.publication_id) return binding.feishu_doc_id;
  // Pre-outbox projects already marked done have a binding and a direct-sync
  // event, but no publication ID. This is display-only compatibility.
  if (!delivery && (project.status === 'done' || (allowLegacyWaiting && project.status === 'waiting_gate')) &&
    binding.last_synced_ver >= 1 &&
    !synced.publication_id) return binding.feishu_doc_id;
  return undefined;
}

export function projectCompletionText(db: CrewDb, project: ProjectRow, pack: CrewPack, repoRoot: string): string {
  const label = db.projectLabel(project);
  const releaseGateIds = finalReleaseGateIds(pack);
  const finalGate = pack.workflow.nodes.find((node) => releaseGateIds.has(node.id));
  const approval = finalGate ? db.raw.prepare("SELECT json_extract(payload_json,'$.decision') AS decision FROM project_events WHERE project_id=? AND kind='gate_decision' AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1")
    .get(project.id, finalGate.id) as { decision: string } | undefined : undefined;
  const outcome = approval?.decision === 'approve'
    ? '本轮文档交付已获负责人验收；活动实际效果未由本工作流验证'
    : '工作流已完成';
  const documents = pack.manifest.artifacts.filter((artifact) => artifact.syncFeishuDoc);
  if (!documents.length) return `${label}：${outcome}，登记 ${pack.manifest.artifacts.length} 项产物；费用 $${project.spent_usd.toFixed(4)}。`;
  const links = documents.map((artifact) => ({ artifact, docId: verifiedDocumentId(db, project, artifact, repoRoot) }));
  const missing = links.filter((item) => !item.docId).map((item) => item.artifact.id);
  if (missing.length) return `${label}：工作流已结束，但云文档同步证据未核实：${missing.join('、')}。请排查。`;
  const domain = project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn';
  return `${label}：${outcome}。\n交付文档：\n${links.map(({ artifact, docId }) =>
    `- ${path.basename(artifact.path)}：https://${domain}/docx/${docId}`).join('\n')}\n费用 $${project.spent_usd.toFixed(4)}。`;
}

export async function workflowProgressText(projectLabel: string, kind: string,
  payload: { nodeId?: string; next?: string; retryNode?: string; attempt?: number }, pack: CrewPack): Promise<string | undefined> {
  const node = pack.workflow.nodes.find((item) => item.id === payload.nodeId);
  const next = pack.workflow.nodes.find((item) => item.id === (kind === 'audit_blocked' ? payload.retryNode : payload.next));
  if (!node || !next?.role || !node.role) return undefined;
  if (kind === 'step_completed') {
    if (next.type === 'human_gate' || next.type === 'done' || next.role === node.role
      || (node.type === 'review' && next.id === node.onFailRetry)) return undefined;
  } else if (kind !== 'audit_blocked') return undefined;
  const [currentRole, nextRole] = await Promise.all([
    loadRoleVisual(pack, node.role), loadRoleVisual(pack, next.role),
  ]);
  if (kind === 'audit_blocked') {
    return `${projectLabel}：${currentRole.name}提出返工，${nextRole.name}继续处理（第 ${payload.attempt ?? 1} 次）。`;
  }
  return `${projectLabel}：${currentRole.name}已完成当前阶段，${nextRole.name}继续处理。`;
}

export function projectReplyOptions(db: CrewDb, chatId: string, projectId: string): SendOptions {
  const project = db.getProject(projectId);
  if (!project || project.feishu_chat_id !== chatId || !project.feishu_root_id) throw new Error('PROJECT_THREAD_MISSING');
  return { replyTo: project.feishu_root_id, replyInThread: true };
}

export function commandReplyOptions(db: CrewDb, inbound: InboundGroupMessage): SendOptions | undefined {
  const threadRoot = inbound.rootId || inbound.replyToMessageId;
  if (threadRoot && db.getProjectByThread(inbound.chatId, threadRoot)) return { replyTo: threadRoot, replyInThread: true };
  return { replyTo: inbound.messageId, replyInThread: false };
}

// The official SDK owns WS handshake, event verification, normalization and
// its in-memory duplicate filter. SQLite remains the durable idempotency layer.
export async function connectBusinessChannel(options: BusinessChannelOptions): Promise<BusinessChannelConnection> {
  const active = new Map<string, Promise<void>>();
  const channelChats = new Set<Promise<void>>();
  const controlTasks = new Set<Promise<unknown>>();
  const trackControl = <T>(task: Promise<T>): Promise<T> => {
    controlTasks.add(task);
    void task.finally(() => controlTasks.delete(task)).catch(() => {});
    options.lifecycle?.track(task);
    return task;
  };
  const presentationTasks = new Set<Promise<boolean>>();
  const latestSummary = new Map<string, Promise<boolean>>();
  const presentationRetries = new DocDeliveryRetryTimers(options.deliveryRetryDelaysMs?.initial,
    options.deliveryRetryDelaysMs?.max);
  let discussionDrain: Promise<void> | undefined;
  const intakeTasks = new Map<string, Promise<void>>();
  const intakeTails = new Map<string, Promise<void>>();
  const intakeControllers = new Map<string, Set<AbortController>>();
  const roleAttachmentTasks = new Map<string, Promise<void>>();
  const roleAttachmentTails = new Map<string, Promise<void>>();
  const deliveryRetries = new DocDeliveryRetryTimers(options.deliveryRetryDelaysMs?.initial,
    options.deliveryRetryDelaysMs?.max);
  const pendingClosures = new Map<string, number>();
  function retryMissingReceipt(token: string): void {
    if (stopping) return;
    const key = 'retired:' + token;
    const count = pendingClosures.get(token) ?? 0;
    // A few read-only checks bridge eventual thread visibility. Only an
    // exact message match can trigger an edit. A restart can check again.
    if (count >= 6) { pendingClosures.delete(token); presentationRetries.reset(key); return; }
    presentationRetries.schedule(key, () => {
      if (!gateCards || stopping) return;
      pendingClosures.set(token, count + 1);
      trackControl(gateCards.closeUsedCard(token, channel).then(closed => {
        if (closed) { pendingClosures.delete(token); presentationRetries.reset(key); }
      }));
    });
  }
  const gateCards = options.gateCardsEnabled
    ? new FeishuGateCards(options.db, options.appId, options.runner.repoRoot, retryMissingReceipt) : undefined;
  let stopping = false;
  const trace = (event: IngressTrace) => {
    try { options.onIngressTrace?.(event); }
    catch { /* diagnostics must never change message routing */ }
  };
  const projectStatusText = async (projectId: string, forCard = false): Promise<string> => {
    const project = options.db.getProject(projectId);
    if (!project) return '项目不存在。';
    const label = options.db.projectLabel(project);
    const code = options.db.projectCode(project.id);
    if (project.status === 'waiting_gate') {
      const pack = options.runtimes ? (await options.runtimes.forProject(projectId)).pack : options.ingress.pack;
      const gate = pack.workflow.nodes.find((node) => node.id === project.current_node_id);
      const release = gate?.releaseEvidence;
      const incomplete = (reason: string) => {
        if (forCard) throw new Error('GATE_CARD_EVIDENCE_MISSING');
        return `${label}：${reason}，请勿批准。`;
      };
      const artifactPath = (id: string) => pack.manifest.artifacts.find((item) => item.id === id)?.path;
      const artifactsDir = path.join(options.runner.repoRoot, 'workspace', projectId, 'artifacts');
      if (release) {
        const binding = options.db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
          .get(projectId, release.documentArtifactId) as { feishu_doc_id: string } | undefined;
        const sandbox = options.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code FROM project_events WHERE project_id=? AND kind='sandbox_test' AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1")
          .get(projectId, release.sourceNodeId) as { code: number } | undefined;
        const auditSandbox = options.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code FROM project_events WHERE project_id=? AND kind='audit_sandbox_test' AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1")
          .get(projectId, release.auditNodeId) as { code: number } | undefined;
        const audit = await gateAuditEvidence(options.db, options.runner.repoRoot, pack, project, gate!).catch(() => undefined);
        if (!binding?.feishu_doc_id || sandbox?.code !== 0 || auditSandbox?.code !== 0 || !audit) {
          return incomplete('请联系管理员核对交付文档、测试和审计结果');
        }
        const note = audit.p2Suggestions.length ? '审计只有轻微建议，可继续验收。' : '';
        const url = `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${binding.feishu_doc_id}`;
        return `${label}：${pack.manifest.roles.length} 个角色的产物、沙箱测试和独立审计已完成。${note}\n交付文档：${url}\n等待负责人验收：/approve ${code} 或 /reject ${code}。`;
      }
      const review = pack.workflow.nodes.find((item) => item.type === 'review' && item.onPass === gate?.id);
      if (review) {
        const audit = await gateAuditEvidence(options.db, options.runner.repoRoot, pack, project, gate!).catch(() => undefined);
        if (!audit) return incomplete('请联系管理员核对独立审计结果');
        const note = audit.p2Suggestions.length ? '审计只有轻微建议，可继续验收。' : '';
        const links: string[] = [];
        for (const artifact of pack.manifest.artifacts.filter((item) => item.syncFeishuDoc)) {
          const docId = verifiedDocumentId(options.db, project, artifact, options.runner.repoRoot);
          if (!docId) return incomplete('交付文档尚未确认同步');
          links.push(`- ${path.basename(artifact.path)}：https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${docId}`);
        }
        return `${label}：本轮文档设计已通过独立审计，实际执行仍待验证。${note}\n${links.length ? `请负责人验收以下文档。\n${links.join('\n')}` : '请负责人验收。'}\n确认：/approve ${code}；打回：/reject ${code} 修改意见。`;
      }
      const predecessor = pack.workflow.nodes.find((node) => node.type === 'task' && node.next === gate?.id);
      if (!predecessor) return `${label}：等待负责人确认。`;
      const outputs = new Map<string, string>();
      const legacy = !options.db.raw.prepare('SELECT 1 FROM artifact_revisions WHERE project_id=? LIMIT 1').get(projectId);
      try {
        for (const id of predecessor.outputs ?? []) {
          const file = artifactPath(id);
          if (!file) return incomplete('请联系管理员核对范围材料');
          const bytes = await readFile(await assertSafePath(artifactsDir, file));
          if (legacy) {
            // A pre-revision preview needs a distinct tool receipt for each
            // file. Approval still goes through the runner's full proof checks.
            const tool = options.db.raw.prepare(`SELECT json_extract(payload_json,'$.sha256') AS sha FROM project_events
              WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=?
              AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1`).get(projectId, predecessor.id, id);
            if (!tool || tool.sha !== null && tool.sha !== createHash('sha256').update(bytes).digest('hex')) {
              return incomplete('请联系管理员核对范围材料');
            }
          } else {
            verifyCommittedArtifact(options.db, pack, projectId, predecessor, id, bytes, 'GATE_ARTIFACT_TAMPERED');
          }
          outputs.set(id, bytes.toString('utf8'));
        }
      } catch { return incomplete('请联系管理员核对范围材料'); }
      const questionId = predecessor.validatorConfig?.max_three_clarify_questions?.artifactId;
      const briefId = predecessor.outputs?.find((id) => id !== questionId);
      const briefArtifact = pack.manifest.artifacts.find((artifact) => artifact.id === briefId);
      const briefDocId = briefArtifact?.syncFeishuDoc
        ? verifiedDocumentId(options.db, project, briefArtifact, options.runner.repoRoot, true) : undefined;
      if (briefArtifact?.syncFeishuDoc && !briefDocId) {
        return incomplete('范围文档尚未确认同步');
      }
      const brief = (briefId && outputs.get(briefId)) || '本关口没有范围书摘录。';
      let questions: ClarifyQuestion[] = [];
      try {
        if (questionId) questions = JSON.parse(outputs.get(questionId) ?? '') as ClarifyQuestion[];
      } catch { return incomplete('范围书或澄清题读取失败'); }
      if (!Array.isArray(questions)) return incomplete('范围书或澄清题读取失败');
      const questionText = questions.map((item) => `${item.id} ${item.question}\n${item.options.map((option) => `  ${option.key}. ${option.label}`).join('\n')}\n推荐：${item.default_option}`).join('\n\n');
      const example = questions.length ? ` /approve ${questions.map((item) => `${item.id}=${item.default_option}`).join(',')}` : ' /approve';
      const briefUrl = briefDocId ? `\n待确认范围文档：https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${briefDocId}` : '';
      return `${label}：范围书待确认。${briefUrl}\n${brief.slice(0, 420)}${brief.length > 420 ? '…' : ''}\n${questionText ? `\n澄清题：\n${questionText}\n` : ''}确认：${example.replace('/approve', `/approve ${code}`)}；打回：/reject ${code}。`;
    }
    if (project.status === 'done') {
      const pack = options.runtimes ? (await options.runtimes.forProject(projectId)).pack : options.ingress.pack;
      return projectCompletionText(options.db, project, pack, options.runner.repoRoot);
    }
    if (project.status === 'budget_paused') {
      const notice = budgetNotice(options.db, project, false);
      return `${label}：预算暂停，本步未发布。${notice.message}累计已入账 ${project.spent_usd.toFixed(4)}。用 /budget ${code} 查看。`;
    }
    if (project.status === 'failed') {
      const unsettled = readUnsettledRuntimeBilling(options.db, projectId).attempts > 0;
      const delivery = docDeliveryFailureMessage(project.error_message);
      if (delivery && !unsettled) return `${label}：${delivery}。`;
      const next = unsettled
        ? `费用待核对，暂不能重试。用 /budget ${code} 查看。`
        : `可用 /retry ${code}。`;
      return `${label}：${project.current_node_id} 执行失败：${projectFailureSummary(project.error_message)}。${next}`;
    }
    if (project.status === 'stopped') return `${label}：已停止。`;
    return `${label}：${project.status} · ${project.current_node_id}。`;
  };
  const channel = (options.channelFactory ?? createLarkChannel)({
    appId: options.appId,
    appSecret: options.appSecret,
    domain: options.domain === 'feishu' ? Domain.Feishu : Domain.Lark,
    includeRawEvent: true,
    ...larkTransportSettings(),
    policy: {
      requireMention: false, // Root demands still require @Bot in our durable ingress.
      dmMode: 'disabled',
      groupAllowlist: [...options.ingress.allowedGroupChats],
      respondToMentionAll: false,
    },
  });
  const syncSummary = async (projectId: string): Promise<boolean> => {
    if (!options.businessExperience || stopping) return !stopping;
    // BusinessExperience serializes card updates per project. A queued update already
    // covers a failed predecessor; retrying both can keep a slow queue alive forever.
    presentationRetries.cancelTimer(projectId);
    const task = options.businessExperience.sync(projectId, channel).then(() => true, () => false);
    latestSummary.set(projectId, task);
    presentationTasks.add(task);
    options.lifecycle?.track(task);
    let success: boolean;
    try { success = await task; } finally { presentationTasks.delete(task); }
    if (latestSummary.get(projectId) !== task) return success;
    latestSummary.delete(projectId);
    if (stopping) return success;
    if (success) {
      presentationRetries.reset(projectId);
    } else {
      presentationRetries.schedule(projectId, () => { void syncSummary(projectId); });
      console.error('CrewOS project summary pending: SUMMARY_SYNC_PENDING');
    }
    return success;
  };
  const recoverConfigurationCards = async (): Promise<void> => {
    if (!options.businessExperience || stopping) return;
    const task = options.businessExperience.reconcile(channel).then(
      () => !options.businessExperience!.hasPendingConfiguration(), () => false);
    presentationTasks.add(task); options.lifecycle?.track(task);
    let complete: boolean;
    try { complete = await task; } finally { presentationTasks.delete(task); }
    if (stopping) return;
    if (complete) presentationRetries.reset('channel-configuration');
    else presentationRetries.schedule('channel-configuration', () => { void recoverConfigurationCards(); });
    for (const projectId of options.businessExperience.pendingSummaryIds()) void syncSummary(projectId);
  };
  const abortIntakes = (projectId: string) => {
    for (const controller of intakeControllers.get(projectId) ?? []) controller.abort();
  };
  const loadResource = (messageId: string, resource: ResourceDescriptor, signal: AbortSignal): Promise<Buffer> => {
    if (options.resourceLoader) return options.resourceLoader(messageId, resource, signal);
    if (!channel.rawClient) throw new IntakeError('INTAKE_RESOURCE_UNAVAILABLE');
    return downloadFeishuMessageResource(channel.rawClient.im.messageResource,
      { messageId, fileKey: resource.fileKey, type: resource.type as 'image' | 'file', signal });
  };
  const reserveMessageIntake = (projectId: string, messageId: string, resources: ResourceDescriptor[]): boolean => {
    if (!options.intake || !resources.length) return false;
    for (const [index, resource] of resources.entries()) {
      options.intake.reserve({ projectId, messageId, resourceKey: resource.fileKey,
        resourceType: resource.type as 'image' | 'file', resourceIndex: index,
        fileName: attachmentFileName(resource) });
    }
    return options.db.emitEvent(projectId, 'attachment_intent', { messageId, count: resources.length },
      `attachment-intent:${projectId}:${messageId}`);
  };
  const hasIntakeReport = (projectId: string, messageId: string): boolean => Boolean(options.db.raw.prepare(`SELECT 1
    FROM project_events WHERE project_id=? AND kind='attachment_reported'
      AND json_extract(payload_json,'$.messageId')=? LIMIT 1`).get(projectId, messageId));
  const sendDurableReply = async (chatId: string, text: string, reply: SendOptions, uuid: string,
    onSent?: (messageId: string) => void): Promise<void> => {
    if (!channel.rawClient) {
      const sent = await channel.send(chatId, { text }, reply);
      onSent?.(sent.messageId);
      return;
    }
    // The reply API accepts a UUID. Ambiguous retries use the same value.
    const response = await channel.rawClient.im.message.reply({
      path: { message_id: reply.replyTo! },
      data: { content: JSON.stringify({ text }), msg_type: 'text', reply_in_thread: reply.replyInThread === true,
        uuid },
    });
    if ((response.code && response.code !== 0) || !response.data?.message_id) {
      throw new IntakeError('INTAKE_REPORT_SEND_UNCONFIRMED');
    }
    onSent?.(response.data.message_id);
  };
  const processIntake = async (projectId: string, chatId: string, messageId: string,
    resources: ResourceDescriptor[], signal: AbortSignal): Promise<void> => {
    if (!options.intake) return;
    if (hasIntakeReport(projectId, messageId)) return;
    const outcomes: Array<{ resource: ResourceDescriptor; result: IntakeResult }> = [];
    for (const [index, resource] of resources.entries()) {
      if (signal.aborted || options.db.getProject(projectId)?.status === 'stopped') break;
      const row = options.db.raw.prepare(`SELECT source_id,status,content_sha256,cache_key,error_code FROM source_ledger
        WHERE project_id=? AND message_id=? AND resource_key=?`).get(projectId, messageId, resource.fileKey) as {
        source_id: string; status: string; content_sha256: string | null;
        cache_key: string | null; error_code: string | null;
      } | undefined;
      if (!row) throw new IntakeError('INTAKE_LEDGER_MISSING');
      let result: IntakeResult;
      if (row.status === 'pending') {
        result = await options.intake.ingest({ projectId, messageId, resourceKey: resource.fileKey,
          resourceType: resource.type as 'image' | 'file', resourceIndex: index, fileName: attachmentFileName(resource),
          signal, loadBytes: index < MAX_MESSAGE_ATTACHMENTS
            ? (currentSignal) => loadResource(messageId, resource, currentSignal ?? signal)
            : async () => { throw new IntakeError('INTAKE_RESOURCE_COUNT_LIMIT'); } });
      } else if (['ready', 'needs_vision', 'failed', 'cancelled'].includes(row.status)) {
        result = { sourceId: row.source_id, status: row.status as IntakeResult['status'],
          ...(row.content_sha256 ? { fileSha256: row.content_sha256 } : {}),
          ...(row.cache_key ? { cacheKey: row.cache_key } : {}),
          ...(row.error_code ? { errorCode: row.error_code } : {}), reusedCache: true };
      } else throw new IntakeError('INTAKE_LEDGER_STATUS_INVALID');
      outcomes.push({ resource, result });
    }
    if (!outcomes.length || signal.aborted || options.db.getProject(projectId)?.status === 'stopped') return;
    if (hasIntakeReport(projectId, messageId)) return;
    const project = options.db.getProject(projectId);
    if (!project) return;
    const lines = outcomes.slice(0, MAX_MESSAGE_ATTACHMENTS).map(({ resource, result }) => intakeResultLine(resource, result));
    if (outcomes.length > MAX_MESSAGE_ATTACHMENTS) lines.push(`另有 ${outcomes.length - MAX_MESSAGE_ATTACHMENTS} 项超出单条消息上限，未下载。`);
    await sendDurableReply(chatId, `${options.db.projectLabel(project)}：附件处理结果\n${lines.join('\n')}`,
      projectReplyOptions(options.db, chatId, projectId), durableReplyUuid('attachment-report', projectId, messageId));
    options.db.emitEvent(projectId, 'attachment_reported', { messageId, statuses: outcomes.map(({ result }) =>
      ({ sourceId: result.sourceId, status: result.status, code: result.errorCode })) }, intakeReportKey(projectId, messageId));
  };
  const queueIntake = (projectId: string, chatId: string, messageId: string,
    resources: ResourceDescriptor[]): Promise<void> => {
    const key = `${projectId}:${messageId}`;
    const existing = intakeTasks.get(key);
    if (existing) return existing;
    const controller = new AbortController();
    const controllers = intakeControllers.get(projectId) ?? new Set<AbortController>();
    controllers.add(controller);
    intakeControllers.set(projectId, controllers);
    const prior = intakeTails.get(projectId) ?? Promise.resolve();
    const run = () => processIntake(projectId, chatId, messageId, resources, controller.signal);
    const task = prior.catch(() => {}).then(() => options.workGate ? options.workGate.runWork(run) : run())
      .catch(() => { console.error('CrewOS attachment intake failed: INTAKE_PIPELINE_FAILED'); })
      .finally(() => {
        intakeTasks.delete(key);
        controllers.delete(controller);
        if (!controllers.size) intakeControllers.delete(projectId);
        if (intakeTails.get(projectId) === task) {
          intakeTails.delete(projectId);
          if (!stopping && options.db.getProject(projectId)?.status === 'queued' && !active.has(projectId)) {
            schedule(projectId, chatId);
          }
        }
      });
    intakeTasks.set(key, task);
    intakeTails.set(projectId, task);
    options.lifecycle?.track(task);
    return task;
  };
  const messageResources = (projectId: string, messageId: string): ResourceDescriptor[] => {
    const rows = options.db.raw.prepare(`SELECT resource_key,resource_type,original_name FROM source_ledger
      WHERE project_id=? AND message_id=? ORDER BY coalesce(resource_index,1000000),fetched_at,source_id`)
      .all(projectId, messageId) as Array<{ resource_key: string | null;
        resource_type: string | null; original_name: string | null }>;
    return rows.filter((item) => Boolean(item.resource_key)).map((item): ResourceDescriptor => ({
      type: item.resource_type === 'image' || (!item.resource_type && item.original_name === 'image') ? 'image' : 'file',
      fileKey: item.resource_key!, ...(item.original_name ? { fileName: item.original_name } : {}),
    }));
  };
  const hasRoleAttachmentDelivery = (projectId: string, messageId: string): boolean => Boolean(options.db.raw.prepare(`SELECT 1
    FROM project_events WHERE project_id=? AND dedup_key=? AND kind='role_attachment_delivered'`)
    .get(projectId, roleAttachmentKey('delivered', projectId, messageId)));
  const processRoleAttachmentIntent = async (projectId: string, messageId: string): Promise<void> => {
    if (!options.roleDiscussion || stopping || hasRoleAttachmentDelivery(projectId, messageId)) return;
    const project = options.db.getProject(projectId);
    if (!project || project.status === 'stopped' || !options.ingress.allowedGroupChats.has(project.feishu_chat_id)) return;
    const intentRow = options.db.raw.prepare(`SELECT payload_json FROM project_events
      WHERE project_id=? AND dedup_key=? AND kind='role_attachment_intent'`)
      .get(projectId, roleAttachmentKey('intent', projectId, messageId)) as { payload_json: string } | undefined;
    if (!intentRow) return;
    const intent = JSON.parse(intentRow.payload_json) as RoleAttachmentIntent;
    if (intent.messageId !== messageId || !intent.roleId || !intent.question || !intent.actorUnionId
      || intent.replyTo !== (intent.replyInThread ? project.feishu_root_id : messageId)) {
      throw new Error('ROLE_ATTACHMENT_INTENT_INVALID');
    }
    const resources = messageResources(projectId, messageId);
    if (!resources.length) throw new Error('ROLE_ATTACHMENT_SOURCES_MISSING');
    await queueIntake(projectId, project.feishu_chat_id, messageId, resources);
    if (stopping || options.db.getProject(projectId)?.status === 'stopped') return;
    const resultKey = roleAttachmentKey('result', projectId, messageId);
    let resultRow = options.db.raw.prepare(`SELECT payload_json FROM project_events
      WHERE project_id=? AND dedup_key=? AND kind='role_attachment_result'`)
      .get(projectId, resultKey) as { payload_json: string } | undefined;
    if (!resultRow) {
      const statuses = options.db.raw.prepare(`SELECT status FROM source_ledger WHERE project_id=? AND message_id=?`)
        .all(projectId, messageId) as Array<{ status: string }>;
      if (statuses.length !== resources.length || statuses.some((row) => row.status === 'pending')) {
        throw new Error('ROLE_ATTACHMENT_INTAKE_PENDING');
      }
      let text: string;
      if (statuses.some((row) => row.status !== 'ready')) {
        text = `${options.db.projectLabel(project)}：本条附件尚未全部解析，角色没有依据附件作答；请查看处理结果并重新提问。`;
      } else {
        await active.get(projectId);
        if (stopping || options.db.getProject(projectId)?.status === 'stopped') return;
        const runtime = options.runtimes ? await options.runtimes.forProject(projectId)
          : { pack: options.ingress.pack, packHash: options.ingress.packHash, runner: options.runner };
        try {
          while (true) {
            await options.roleDiscussion.waitForIdle(projectId);
            if (stopping || options.db.getProject(projectId)?.status === 'stopped') return;
            try {
              text = await options.roleDiscussion.ask({ project, pack: runtime.pack, roleId: intent.roleId,
                question: intent.question, messageId, actorUnionId: intent.actorUnionId, replayExistingQuestion: true });
              break;
            } catch (error) {
              if (error instanceof Error && error.message === 'CHAT_ALREADY_RUNNING') continue;
              throw error;
            }
          }
        } catch (error) {
          const code = error instanceof Error ? error.message : String(error);
          text = discussionFailureText(options.db, projectId, messageId, code);
        }
      }
      options.db.emitEvent(projectId, 'role_attachment_result', { messageId, text }, resultKey);
      resultRow = options.db.raw.prepare(`SELECT payload_json FROM project_events
        WHERE project_id=? AND dedup_key=? AND kind='role_attachment_result'`)
        .get(projectId, resultKey) as { payload_json: string } | undefined;
    }
    const saved = resultRow ? JSON.parse(resultRow.payload_json) as { text?: string } : undefined;
    if (!saved?.text || stopping || options.db.getProject(projectId)?.status === 'stopped') return;
    await sendDurableReply(project.feishu_chat_id, saved.text,
      { replyTo: intent.replyTo, replyInThread: intent.replyInThread },
      durableReplyUuid('role-attachment-result', projectId, messageId));
    options.db.emitEvent(projectId, 'role_attachment_delivered', { messageId },
      roleAttachmentKey('delivered', projectId, messageId));
  };
  const queueRoleAttachmentIntent = (projectId: string, messageId: string): Promise<void> => {
    const key = `${projectId}:${messageId}`;
    const existing = roleAttachmentTasks.get(key);
    if (existing) return existing;
    const prior = roleAttachmentTails.get(projectId) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(() => processRoleAttachmentIntent(projectId, messageId))
      .catch(() => { console.error('CrewOS role attachment recovery failed: ROLE_ATTACHMENT_PENDING'); })
      .finally(() => {
        if (roleAttachmentTasks.get(key) === task) roleAttachmentTasks.delete(key);
        if (roleAttachmentTails.get(projectId) === task) roleAttachmentTails.delete(projectId);
      });
    roleAttachmentTasks.set(key, task);
    roleAttachmentTails.set(projectId, task);
    options.lifecycle?.track(task);
    return task;
  };
  const shouldDispatch = (projectId: string): boolean => options.db.getProject(projectId)?.status === 'queued';
  // Waiting is already committed. Recover only the presentation, without
  // running a worker, waiting on a lease or touching a paid attempt.
  const syncGate = async (projectId: string): Promise<boolean> => {
    const project = options.db.getProject(projectId);
    if (stopping || !gateCards || project?.status !== 'waiting_gate' ||
      !options.ingress.allowedGroupChats.has(project.feishu_chat_id)) return false;
    const key = `gate:${projectId}`;
    const task = (async () => {
      const pack = options.runtimes ? (await options.runtimes.forProject(projectId)).pack : options.ingress.pack;
      if (stopping) return false;
      const result = await gateCards.publish(projectId, pack, () => projectStatusText(projectId, true), channel,
        { replyTo: project.feishu_root_id, replyInThread: true });
      return result !== 'ambiguous';
    })().catch(() => {
      const current = options.db.getProject(projectId);
      if (current?.status === 'waiting_gate' && current.current_node_id === project.current_node_id) {
        options.db.emitEvent(projectId, 'gate_card_pending',
          { nodeId: current.current_node_id, round: current.gate_round }, `gate-card-pending:${projectId}:${current.gate_round ?? 0}`);
      }
      return false;
    });
    presentationTasks.add(task);
    options.lifecycle?.track(task);
    try {
      const ok = await task;
      if (ok) presentationRetries.reset(key);
      else if (!stopping) presentationRetries.schedule(key, () => { void syncGate(projectId); });
      return ok;
    } finally { presentationTasks.delete(task); }
  };
  const prepareSelfMediaInbox = async (projectId: string): Promise<string | undefined> => {
    if (!options.selfMediaInbox) return undefined;
    const project = options.db.getProject(projectId);
    if (!project || project.pack_id !== 'self-media-studio') return undefined;
    if (extractInboxMediaRefs(project.demand_raw).length === 0) return undefined;
    const prepared = options.db.raw.prepare(`SELECT 1 FROM project_events
      WHERE project_id=? AND kind='self_media_inbox_prepared' AND dedup_key=?`)
      .get(projectId, `self-media-inbox:${projectId}`);
    if (prepared) return undefined;
    try {
      await options.selfMediaInbox({
        db: options.db,
        project,
        repoRoot: options.runner.repoRoot,
        demandText: project.demand_raw,
      });
      return undefined;
    } catch (error) {
      const code = publicMediaErrorCode(error);
      options.db.setProjectState(projectId, project.current_node_id, 'failed', code);
      return code;
    }
  };
  const mediaRequirements = { render: options.selfMediaDelivery?.renderRequired,
    wechat: options.selfMediaDelivery?.wechatRequired };
  const mediaAttempt = (projectId: string) => selfMediaDeliveryAttemptState(options.db, projectId, mediaRequirements);
  const mediaNeedsAttention = (projectId: string): boolean => {
    const attempt = mediaAttempt(projectId);
    if (attempt.status === 'failed') return true;
    if (attempt.status !== 'success' || !attempt.successKey) return false;
    // Older success rows predate receipt identities; their send outcome is
    // ambiguous, so startup must not manufacture a duplicate receipt.
    if (attempt.successKey === `self-media-delivered:${projectId}`
      || attempt.successKey === `self-media-delivered:${projectId}:success`) return false;
    return !options.db.raw.prepare('SELECT 1 FROM project_events WHERE project_id=? AND dedup_key=?')
      .get(projectId, `self-media-receipt:${attempt.successKey}`);
  };
  const deliverCompletedSelfMedia = async (project: ProjectRow): Promise<void> => {
    if (!options.selfMediaDelivery || project.status !== 'done' || project.pack_id !== 'self-media-studio') return;
    const reply = projectReplyOptions(options.db, project.feishu_chat_id, project.id);
    let receipt: string | undefined;
    let successful = false;
    try {
      const delivered = await options.selfMediaDelivery({ db: options.db, project, repoRoot: options.runner.repoRoot });
      if (!delivered.applicable) return;
      receipt = formatSelfMediaDeliveryReceipt(delivered);
      successful = !delivered.packageCode && delivered.validationOk
        && delivered.render.status !== 'failed' && delivered.wechat.status !== 'failed';
    } catch (error) {
      const code = publicMediaErrorCode(error);
      options.db.emitEvent(project.id, 'self_media_delivered', {
        schemaVersion: 1, title: '', authorBlank: false, validationOk: false, previewRelPath: '',
        packageCode: code, render: { status: 'failed', code }, wechat: { status: 'skipped' },
      });
      receipt = `自媒体投递未完成（${code}）。项目结果已保留。`;
    }
    if (!receipt) return;
    const attempt = mediaAttempt(project.id);
    if (successful) {
      if (attempt.status !== 'success' || !attempt.successKey) throw new Error('MEDIA_DELIVERY_RECORD_MISSING');
      const receiptKey = `self-media-receipt:${attempt.successKey}`;
      if (options.db.raw.prepare('SELECT 1 FROM project_events WHERE project_id=? AND dedup_key=?')
        .get(project.id, receiptKey)) return;
      await sendDurableReply(project.feishu_chat_id, receipt,
        reply, durableReplyUuid('self-media-receipt', project.id, attempt.successKey), (messageId) => {
          options.db.emitEvent(project.id, 'self_media_receipt_sent', { messageId, deliveryKey: attempt.successKey }, receiptKey);
        });
    } else {
      await channel.send(project.feishu_chat_id, { text: receipt }, reply);
    }
  };
  const scheduleSelfMediaDelivery = (projectId: string, chatId: string) => {
    if (stopping || !options.selfMediaDelivery) return;
    const project = options.db.getProject(projectId);
    if (project?.status !== 'done' || project.pack_id !== 'self-media-studio' || project.feishu_chat_id !== chatId
      || !mediaNeedsAttention(projectId)) return;
    const prior = active.get(projectId) ?? Promise.resolve();
    const execute = async () => {
      const current = options.db.getProject(projectId);
      if (stopping || current?.status !== 'done' || !mediaNeedsAttention(projectId)) return;
      await deliverCompletedSelfMedia(current);
    };
    const task = prior.catch(() => {}).then(() => options.workGate ? options.workGate.runWork(execute) : execute())
      .catch(() => { console.error('CrewOS self-media delivery retry failed: MEDIA_DELIVERY_RETRY_FAILED'); })
      .finally(() => { if (active.get(projectId) === task) active.delete(projectId); });
    active.set(projectId, task);
    options.lifecycle?.track(task);
  };
  const schedule = (projectId: string, chatId: string, retrying = false) => {
    if (stopping) return;
    if (!shouldDispatch(projectId)) return;
    deliveryRetries.cancelTimer(projectId);
    const reply = projectReplyOptions(options.db, chatId, projectId);
    const prior = active.get(projectId) ?? Promise.resolve();
    const execute = async () => {
      if (stopping || !shouldDispatch(projectId)) return;
      if (options.businessExperience) void syncSummary(projectId);
      let cursor = (options.db.raw.prepare('SELECT coalesce(max(seq),0) AS seq FROM project_events WHERE project_id=?').get(projectId) as { seq: number }).seq;
      let progressQueue = Promise.resolve();
      const sendProgress = () => {
        if (stopping || options.db.getProject(projectId)?.status === 'stopped') return progressQueue;
        progressQueue = progressQueue.then(async () => {
          if (stopping || options.db.getProject(projectId)?.status === 'stopped') return;
          if (options.businessExperience) {
            void syncSummary(projectId);
            return;
          }
          const rows = options.db.raw.prepare("SELECT seq,kind,payload_json FROM project_events WHERE project_id=? AND seq>? AND kind IN ('step_completed','audit_blocked') ORDER BY seq")
            .all(projectId, cursor) as Array<{ seq: number; kind: string; payload_json: string }>;
          for (const row of rows) {
            if (options.db.getProject(projectId)?.status === 'stopped') return;
            const project = options.db.getProject(projectId);
            const pack = project ? (options.runtimes ? (await options.runtimes.forProject(projectId)).pack : options.ingress.pack) : undefined;
            const message = project && pack ? await workflowProgressText(options.db.projectLabel(project), row.kind,
              JSON.parse(row.payload_json) as { nodeId?: string; next?: string; retryNode?: string; attempt?: number }, pack) : undefined;
            if (message) await channel.send(chatId, { text: message }, reply);
            cursor = row.seq;
          }
        }).catch((error: unknown) => { console.error('CrewOS progress reply failed:', error instanceof Error ? error.message : String(error)); });
        return progressQueue;
      };
      const timer = setInterval(() => { void sendProgress(); }, 2000);
      timer.unref();
      try {
        let pending = intakeTails.get(projectId);
        while (pending) {
          await pending;
          if (stopping) return;
          const latest = intakeTails.get(projectId);
          if (latest === pending) break;
          pending = latest;
        }
        await options.roleDiscussion?.abortAndDrain(projectId);
        if (stopping || !shouldDispatch(projectId)) return;
        const inboxCode = await prepareSelfMediaInbox(projectId);
        if (inboxCode) {
          const blocked = options.db.getProject(projectId);
          const text = `${blocked ? options.db.projectLabel(blocked) : '当前项目'}：收件箱素材未能预处理（${inboxCode}）。工作流未开始。`;
          try { await channel.send(chatId, { text }, reply); }
          catch { console.error('CrewOS inbox reply failed: MEDIA_INBOX_REPLY_FAILED'); }
          return;
        }
        if (stopping || !shouldDispatch(projectId)) return;
        const runner = options.runtimes ? (await options.runtimes.forProject(projectId)).runner : options.runner;
        if (stopping || !shouldDispatch(projectId)) return;
        const finished = await runner.resume(projectId);
        deliveryRetries.reset(projectId);
        if (stopping || finished?.status === 'stopped' || options.db.getProject(projectId)?.status === 'stopped') return;
        if (finished?.status === 'failed' && options.onWorkflowFailure) {
          try { await options.onWorkflowFailure(finished, new Error(finished.error_message ?? 'WORKFLOW_FAILED')); }
          catch (reportError) { console.error('CrewOS incident report failed:', reportError); }
        }
      }
      finally {
        clearInterval(timer);
        // A cancelled executor can commit already-incurred usage while exiting.
        // Refresh the same terminal card after that settlement, without sending
        // the legacy progress/failure replies suppressed for stopped projects.
        if (options.businessExperience && options.db.getProject(projectId)?.status === 'stopped') void syncSummary(projectId);
        await sendProgress();
      }
      if (stopping || options.db.getProject(projectId)?.status === 'stopped') return;
      const current = options.db.getProject(projectId);
      if (options.businessExperience) void syncSummary(projectId);
      if (gateCards && current?.status === 'waiting_gate' && await syncGate(projectId)) return;
      if (!options.businessExperience) await channel.send(chatId, { text: await projectStatusText(projectId) }, reply);
      if (current?.status === 'done' && current.pack_id === 'self-media-studio') {
        try { await deliverCompletedSelfMedia(current); }
        catch { console.error('CrewOS self-media receipt failed: MEDIA_DELIVERY_REPLY_FAILED'); }
      }
    };
    const task = prior.catch(() => {}).then(() => options.workGate ? options.workGate.runWork(execute) : execute()).catch(async (error: unknown) => {
      const project = options.db.getProject(projectId);
      if (stopping || project?.status === 'stopped') return;
      const pendingDelivery = project?.status === 'queued' && hasPendingDocDeliveries(options.db, projectId);
      if (pendingDelivery) deliveryRetries.schedule(projectId, () => {
        const current = options.db.getProject(projectId);
        if (current?.status === 'queued' && hasPendingDocDeliveries(options.db, projectId)) {
          schedule(projectId, current.feishu_chat_id, true);
        }
      });
      console.error('CrewOS workflow failed:', error instanceof Error ? error.message : String(error));
      if (retrying && pendingDelivery) return;
      if (project && options.onWorkflowFailure) {
        try { await options.onWorkflowFailure(project, error); }
        catch (reportError) { console.error('CrewOS incident report failed:', reportError); }
      }
      const text = pendingDelivery ? `${options.db.projectLabel(project!)}：飞书文档暂未同步，本地产物已保留，服务会自动重试。`
        : project?.status === 'failed' ? await projectStatusText(projectId)
        : `${project ? options.db.projectLabel(project) : '当前项目'}：工作流未能继续：${publicFailureSummary(error)}。请稍后重试或联系管理员。`;
      try { await channel.send(chatId, { text }, reply); }
      catch (sendError) { console.error('CrewOS failure reply failed:', sendError); }
    }).finally(() => { if (active.get(projectId) === task) active.delete(projectId); });
    active.set(projectId, task);
    options.lifecycle?.track(task);
  };
  const handleMessage = async (message: NormalizedMessage) => {
    if (stopping) return;
    const inbound = fromLarkMessage(message, options.domain);
    if (!inbound) {
      trace({ stage: 'filtered', reason: 'MISSING_UNION_ID' });
      console.warn('CrewOS dropped an event without union_id; check the test app identity permissions.');
      return; // Never authorize with senderId's open_id fallback.
    }
    if (inbound.chatType !== 'group' || !options.ingress.allowedGroupChats.has(inbound.chatId)) {
      trace({ stage: 'filtered', reason: inbound.chatType !== 'group' ? 'GROUP_ONLY' : 'GROUP_NOT_ALLOWED' });
      return;
    }
    gateCards?.rememberIdentity(inbound.senderOpenId, inbound.senderUnionId);
    const linkedRoot = options.businessExperience?.projectRootForMessage(inbound.chatId,
      inbound.rootId || inbound.replyToMessageId || '');
    if (linkedRoot) inbound.rootId = linkedRoot;
    if (options.businessExperience && await options.businessExperience.command(inbound, channel)) return;
    if (stopping) return;
    const resources = intakeResources(message);
    let root = inbound.rootId || inbound.replyToMessageId || inbound.messageId;
    const replyingToDiscussion = options.businessExperience?.isOwnGroupReply(inbound.chatId, inbound.senderUnionId, inbound.rootId)
      || options.businessExperience?.isOwnGroupReply(inbound.chatId, inbound.senderUnionId, inbound.replyToMessageId);
    if (root !== inbound.messageId && !options.db.getProjectByThread(inbound.chatId, root)) {
      if (options.businessExperience && (inbound.mentionedBusinessBot || replyingToDiscussion) && !inbound.text.trim().startsWith('/')) {
        // A quote or unrelated discussion is read-only; it cannot become a guessed project.
        inbound.rootId = undefined; inbound.replyToMessageId = undefined; root = inbound.messageId;
      } else {
        trace({ stage: 'filtered', reason: 'UNKNOWN_THREAD' });
        return;
      }
    }
    if ((message.resources ?? []).some((resource) => (resource.type === 'image' || resource.type === 'file')
      && (!resource.fileKey || resource.fileKey.length > 512))) {
      await channel.send(inbound.chatId, { text: '附件标识无效，请重新上传后再发送需求或提问。' },
        { replyTo: inbound.messageId, replyInThread: root !== inbound.messageId });
      return;
    }
    if (!inbound.text.trim() && resources.length) {
      if (root === inbound.messageId) {
        trace({ stage: 'filtered', reason: 'ATTACHMENT_WITHOUT_DEMAND' });
        if (inbound.mentionedBusinessBot) await channel.send(inbound.chatId,
          { text: '请先用文字描述需求，再在项目话题发送附件；纯附件不会自动立项。' },
          { replyTo: inbound.messageId, replyInThread: false });
        return;
      }
      inbound.text = `[附件 ${resources.length} 项]`;
    }
    const text = inbound.text.trim();
    if (root === inbound.messageId && !inbound.mentionedBusinessBot && !replyingToDiscussion
      && !/^\/(?:status|budget|stop|help|role|approve|reject|retry|new|ask|bind|console)(?:\s|$)/i.test(text)) {
      trace({ stage: 'filtered', reason: 'BOT_NOT_MENTIONED_OR_COMMAND' });
      return;
    }
    if (options.businessExperience && options.channelDiscussion && /^\/budget(?:\s+chat)?\s*$/i.test(text)
      && (root === inbound.messageId || /^\/budget\s+chat\s*$/i.test(text))) {
      await channel.send(inbound.chatId, { card: renderDiscussionBudgetCard(options.channelDiscussion.budget(inbound.chatId)) },
        commandReplyOptions(options.db, inbound));
      return;
    }
    if (options.businessExperience && root === inbound.messageId && (inbound.mentionedBusinessBot || replyingToDiscussion)
      && !text.startsWith('/')) {
      if (/^(?:谢谢|多谢|好的|好|收到|明白|辛苦了|不客气)[。！!\s]*$/.test(text)) return;
      if (/^(?:你好|您好|hi|hello)[。！!\s]*$/i.test(text)) {
        await channel.send(inbound.chatId, { text: '你好，可以直接在群里交流。需要正式推进一件事时，用 /new 和需求立项即可。' });
        return;
      }
      if (resources.length) {
        await channel.send(inbound.chatId, { text: '这条消息带有附件，目前还没有解析。请用 /new 说明要怎么处理，并携带附件立项；之后会在该项目内处理。' });
        return;
      }
      if (!options.channelDiscussion) {
        await channel.send(inbound.chatId, { text: '可以直接在群里交流。需要正式推进时，请发送 /new 和需求。' });
        return;
      }
      const discuss = async () => {
        if (stopping) return;
        let reply: string;
        try {
          const pack = options.runtimes ? (await options.runtimes.forChat(inbound.chatId)).pack : options.ingress.pack;
          if (stopping) return;
          reply = await options.channelDiscussion!.ask({ chatId: inbound.chatId, actorUnionId: inbound.senderUnionId,
            messageId: inbound.messageId, text, pack });
        } catch (error) {
          const code = error instanceof Error ? error.message : '';
          reply = code.includes('UNKNOWN') || code.includes('PENDING')
            ? '上一轮讨论尚未确认完成，暂不重复请求。若持续未恢复，请联系管理员核对用量；项目命令仍可使用。'
            : code.includes('BUDGET') ? '本群讨论额度已达上限。你仍可查看项目、预算和处理审批。'
              : '这次讨论未能完成。需要正式推进时，请用 /new 明确立项；项目控制命令仍可使用。';
        }
        if (!stopping) await sendDurableReply(inbound.chatId, reply,
          { replyTo: inbound.messageId, replyInThread: false }, durableReplyUuid('channel-chat', inbound.chatId, inbound.messageId),
          messageId => options.businessExperience!.rememberGroupReply(inbound.chatId, inbound.senderUnionId, inbound.messageId, messageId));
      };
      const task = (options.workGate ? options.workGate.runWork(discuss) : discuss())
        .catch(() => { console.error('CrewOS group reply pending: CHANNEL_REPLY_UNCONFIRMED'); });
      channelChats.add(task);
      void task.finally(() => channelChats.delete(task)).catch(() => {});
      options.lifecycle?.track(task);
      return;
    }
    if (options.businessExperience && root !== inbound.messageId
      && /^(?:谢谢|多谢|好的|好|收到|明白|辛苦了|不客气)[。！!\s]*$/.test(text)) return;
    const request = options.roleDiscussion ? parseRoleChat(text) : undefined;
    if (request) {
      const project = root !== inbound.messageId
        ? options.db.getProjectByThread(inbound.chatId, root)
        : request.projectId ? options.db.resolveProjectRef(request.projectId) : undefined;
      if (!project || project.feishu_chat_id !== inbound.chatId || (root === inbound.messageId && !request.projectId)) {
        await channel.send(inbound.chatId, { text: '请在项目话题中点名角色，或发送 /ask 编号 角色 问题（如 /ask P-0001 架构师 如何验收）。' },
          { replyTo: inbound.messageId, replyInThread: root !== inbound.messageId });
        return;
      }
      const discussionReply: SendOptions = root === inbound.messageId
        ? { replyTo: inbound.messageId, replyInThread: false }
        : projectReplyOptions(options.db, inbound.chatId, project.id);
      if (root !== inbound.messageId && request.projectId && options.db.resolveProjectRef(request.projectId)?.id !== project.id) {
        await channel.send(inbound.chatId, { text: '本话题只讨论所属项目，请切换到目标项目的话题。' },
          discussionReply);
        return;
      }
      if (active.has(project.id) && !resources.length) {
        await channel.send(inbound.chatId, { text: `${options.db.projectLabel(project)} 正在执行；当前步骤完成后再发起角色讨论。` },
          discussionReply);
        return;
      }
      const runtime = options.runtimes ? await options.runtimes.forProject(project.id)
        : { pack: options.ingress.pack, packHash: options.ingress.packHash, runner: options.runner };
      const roleId = resolveRole(runtime.pack, request.role);
      if (!roleId) {
        await channel.send(inbound.chatId, { text: `这个团队没有“${request.role}”；可选角色：${runtime.pack.manifest.roles.map((role) => role.id).join('、')}。` },
          discussionReply);
        return;
      }
      if (resources.length && !options.intake) {
        await channel.send(inbound.chatId, { text: '附件解析暂不可用，请稍后重试；本次没有依据附件作答。' }, discussionReply);
        return;
      }
      if (resources.length) {
        const firstIntent = options.db.transaction(() => {
          const sourceIntent = reserveMessageIntake(project.id, inbound.messageId, resources);
          const roleIntent = options.db.emitEvent(project.id, 'role_attachment_intent', {
            messageId: inbound.messageId, roleId, question: request.question, actorUnionId: inbound.senderUnionId,
            replyTo: discussionReply.replyTo!, replyInThread: discussionReply.replyInThread === true,
          } satisfies RoleAttachmentIntent, roleAttachmentKey('intent', project.id, inbound.messageId));
          return sourceIntent || roleIntent;
        });
        if (hasRoleAttachmentDelivery(project.id, inbound.messageId)) return;
        if (firstIntent) {
          try {
            await channel.send(inbound.chatId,
              { text: `${options.db.projectLabel(project)}：附件处理中，完成后回答你的问题。` }, discussionReply);
          } catch { console.error('CrewOS role attachment acknowledgement failed: FEISHU_SEND_FAILED'); }
        }
        queueRoleAttachmentIntent(project.id, inbound.messageId);
        return;
      }
      const work = (async () => {
        if (stopping) return;
        const answer = await options.roleDiscussion!.ask({ project, pack: runtime.pack, roleId, question: request.question,
          messageId: inbound.messageId, actorUnionId: inbound.senderUnionId });
        if (options.db.getProject(project.id)?.status !== 'stopped') {
          await channel.send(inbound.chatId, { text: answer }, discussionReply);
        }
      })().catch(async (error: unknown) => {
          const code = error instanceof Error ? error.message : String(error);
          if (code === 'CHAT_DUPLICATE_MESSAGE' || options.db.getProject(project.id)?.status === 'stopped') return;
          const replyText = discussionFailureText(options.db, project.id, inbound.messageId, code);
          await channel.send(inbound.chatId, { text: replyText }, discussionReply);
        }).finally(() => syncSummary(project.id));
      options.lifecycle?.track(work);
      return;
    }
    if (options.businessExperience && root === inbound.messageId && !/^\/(?:new|status|budget|stop|help|role|approve|reject|retry)(?:\s|$)/i.test(text)) {
      await channel.send(inbound.chatId, { text: '这条指令未执行。直接 @我可简短交流；正式立项用 /new 需求，设置用 /bind，项目讨论用 /ask 编号 角色 问题。' });
      return;
    }
    trace({ stage: 'admitted' });
    const runtime = await runtimeForInbound(options, inbound);
    if (stopping) return;
    trace({ stage: 'pack_resolved' });
    const channelSettings = options.runtimes?.getChannel(inbound.chatId);
    const { result, firstIntent } = options.db.transaction(() => {
      const result = ingestBusinessMessage(options.db, options.lanes, {
        ...options.ingress, pack: runtime.pack, packHash: runtime.packHash, runner: runtime.runner,
        selfMediaDeliveryEnabled: Boolean(options.selfMediaDelivery),
        selfMediaDeliveryRequirements: mediaRequirements,
        ...(channelSettings ? { projectBudgetUsd: channelSettings.default_budget_usd, stepBudgetUsd: channelSettings.step_budget_usd,
          channelContext: channelSettings.channel_context } : {}),
      }, inbound);
      // A root project and every source intent commit together before the first ACK.
      const firstIntent = result.kind === 'project' ? reserveMessageIntake(result.project.id, inbound.messageId, resources) : false;
      return { result, firstIntent };
    });
    trace({ stage: 'ingested', kind: result.kind, ...(result.kind === 'ignored' ? { reason: result.reason } : {}) });
    if (result.kind === 'slash') {
      let cardClosing: Promise<boolean | undefined> | undefined;
      let closeProject: ProjectRow | undefined;
      let summaryProjectId: string | undefined;
      if (/^\/(?:stop|approve|reject)(?:\s|$)/i.test(text)) {
        const explicit = text.match(/^\/stop\s+([a-f0-9-]{36}|P-\d{1,12})(?:\s|$)/i)?.[1];
        const gateId = text.match(/^\/(?:approve|reject)\s+([a-f0-9-]{36}|P-\d{1,12})(?:\s|$)/i)?.[1];
        const target = explicit || gateId ? options.db.resolveProjectRef((explicit ?? gateId)!)
          : root !== inbound.messageId ? options.db.getProjectByThread(inbound.chatId, root) : undefined;
        const threadProject = root !== inbound.messageId ? options.db.getProjectByThread(inbound.chatId, root) : undefined;
        if (target && target.feishu_chat_id === inbound.chatId && target.owner_union_id === inbound.senderUnionId
          && (root === inbound.messageId || threadProject?.id === target.id)) {
          if (target.status === 'stopped') { options.roleDiscussion?.abort(target.id); abortIntakes(target.id); }
          if (target.status === 'stopped' || result.resumeProjectId === target.id) {
            summaryProjectId = target.id;
            // Cancellation has already committed and aborted the runner in the
            // synchronous slash handler. Presentation must not wait for its ACK.
            if (options.businessExperience) void syncSummary(target.id);
          }
          if (gateCards && summaryProjectId) {
            closeProject = target;
            cardClosing = gateCards.closeAfterSlash(target.id,
              /^\/approve(?:\s|$)/i.test(text) ? 'approve' : /^\/reject(?:\s|$)/i.test(text) ? 'reject' : 'stop', channel);
          }
        }
      }
      try {
        await channel.send(message.chatId, { text: result.text }, commandReplyOptions(options.db, inbound));
        if (cardClosing && closeProject && await cardClosing === false) {
          await channel.send(closeProject.feishu_chat_id,
            { text: `${options.db.projectLabel(closeProject)}：关口决定已保存；卡片显示暂未同步，服务重启后会重试。` },
            projectReplyOptions(options.db, closeProject.feishu_chat_id, closeProject.id));
        }
      } catch (error) {
        if (!summaryProjectId || !options.businessExperience) throw error;
        // The control result remains authoritative. Summary/gate presentation
        // keeps its existing durable retry path; an ACK failure is not a new
        // workflow failure and must not cause a second control or model call.
        console.error('CrewOS slash control acknowledgement unavailable: CONTROL_ACK_UNAVAILABLE');
      } finally {
        if (result.resumeProjectId) schedule(result.resumeProjectId, message.chatId);
        if (result.retryDeliveryProjectId) scheduleSelfMediaDelivery(result.retryDeliveryProjectId, message.chatId);
      }
    } else if (result.kind === 'project') {
      if (result.isRoot) {
        if (options.businessExperience) void syncSummary(result.project.id);
        else if (result.shouldReply || firstIntent) await channel.send(message.chatId,
          { text: `${options.db.projectLabel(result.project)} 已接收。${resources.length ? '附件处理中；' : '正在整理范围；'}后续进展会回到此话题。` },
          projectReplyOptions(options.db, message.chatId, result.project.id));
      } else {
        if ((result.shouldReply || firstIntent) && (!options.businessExperience || resources.length || result.noteAck)) await channel.send(message.chatId,
          { text: result.noteAck
            ? result.noteAck + (resources.length ? '附件单独处理，供后续步骤引用。' : '')
            : `已记入 ${options.db.projectLabel(result.project)}${resources.length ? '，附件处理中；当前步骤若已开始，附件供后续步骤引用。' : '。'}` },
          projectReplyOptions(options.db, message.chatId, result.project.id));
      }
      if (resources.length && options.intake) queueIntake(result.project.id, message.chatId, inbound.messageId, resources);
      else {
        if (resources.length) await channel.send(message.chatId, { text: '附件解析尚未启用；本次只处理文字需求。' },
          projectReplyOptions(options.db, message.chatId, result.project.id));
        if (result.isRoot && !active.has(result.project.id)) {
          schedule(result.project.id, message.chatId);
        }
      }
    }
  };
  if (gateCards || options.businessExperience) channel.on('cardAction', (event: CardActionEvent) => {
    if (stopping || !options.ingress.allowedGroupChats.has(event.chatId)) return;
    const action = event.action.value as { action?: unknown } | undefined;
    if (options.businessExperience && (action?.action === 'crewos_channel_config' || action?.action === 'crewos_project_control')) {
      const raw = event.raw as { operator?: { union_id?: unknown } } | undefined;
      const known = options.db.raw.prepare('SELECT union_id FROM feishu_user_identities WHERE app_id=? AND open_id=?')
        .get(options.appId, event.operator.openId) as { union_id: string } | undefined;
      const supplied = typeof raw?.operator?.union_id === 'string' ? raw.operator.union_id : undefined;
      if (known && supplied && known.union_id !== supplied) return;
      const actor = supplied ?? known?.union_id;
      if (!actor) return;
      const task = options.businessExperience.callback(event, actor, channel, (projectId, result, operation) => {
        if (result.ok && operation === 'stop' && options.db.getProject(projectId)?.status === 'stopped') {
          options.roleDiscussion?.abort(projectId); abortIntakes(projectId);
          if (gateCards) trackControl(gateCards.closeAfterSlash(projectId, 'stop', channel));
        }
        if (result.resumeProjectId) schedule(result.resumeProjectId, event.chatId);
        void syncSummary(projectId);
      }).then(async result => {
        if (!result) return;
        if (!result.ok || action.action === 'crewos_project_control' || result.message.includes('稍后同步')) {
          const root = action.action === 'crewos_project_control'
            ? options.businessExperience!.projectRootForMessage(event.chatId, event.messageId) : undefined;
          await channel.send(event.chatId, { text: result.message }, root ? { replyTo: root, replyInThread: true } : undefined);
        }
        if (action.action === 'crewos_channel_config') void recoverConfigurationCards();
      }).catch(() => { console.error('CrewOS business card action failed: BUSINESS_ACTION_FAILED'); });
      trackControl(task);
      return;
    }
    if (!gateCards) return;
    const value = event.action.value as { projectId?: unknown } | undefined;
    const projectId = typeof value?.projectId === 'string' ? value.projectId : undefined;
    const project = projectId ? options.db.getProject(projectId) : undefined;
    if (!project || project.feishu_chat_id !== event.chatId) return;
    const task = (async () => {
      const runner = options.runtimes ? (await options.runtimes.forProject(project.id)).runner : options.runner;
      const outcome = gateCards.handle(event, runner);
      if (!outcome.accepted) {
        const token = event.action.value && typeof event.action.value === 'object' && 'token' in event.action.value
          ? (event.action.value as { token?: unknown }).token : undefined;
        if (outcome.reason === 'CARD_ALREADY_DECIDED' && typeof token === 'string') {
          const synced = await gateCards.closeUsedCard(token, channel);
          if (options.db.emitEvent(project.id, 'gate_card_replay_notice', { messageId: event.messageId },
            `gate-card-replay-notice:${token}`)) {
            await channel.send(project.feishu_chat_id,
              { text: `${options.db.projectLabel(project)}：此关口已处理${synced ? '，卡片显示已同步。' : '；卡片显示暂未同步，状态已保存。'}` },
              projectReplyOptions(options.db, project.feishu_chat_id, project.id));
          }
          return;
        }
        const card = typeof token === 'string' ? options.db.raw.prepare('SELECT message_id,chat_id FROM feishu_gate_cards WHERE card_token=?')
          .get(token) as { message_id: string; chat_id: string } | undefined : undefined;
        if (card?.message_id === event.messageId && card.chat_id === event.chatId
          && (outcome.reason === 'CARD_EXPIRED' || outcome.reason === 'GATE_FEEDBACK_REQUIRED'
            || outcome.reason.startsWith('GATE_ANSWERS_REQUIRED:'))
          && options.db.emitEvent(project.id, 'gate_card_rejected', { reason: outcome.reason, messageId: event.messageId },
            `gate-card-rejected:${token}:${outcome.reason}`)) {
          const fallback = outcome.reason === 'GATE_FEEDBACK_REQUIRED'
            ? `请填写打回原因，或在话题发送 /reject ${options.db.projectCode(project.id)} 修改意见。`
            : outcome.reason.startsWith('GATE_ANSWERS_REQUIRED:')
            ? `卡片未收到完整选项；同一按钮重试可能被飞书去重。请在本话题发送 /approve ${options.db.projectCode(project.id)} ${outcome.reason.split(':')[1]}。`
            : `卡片已过期；请在话题发送 /approve ${options.db.projectCode(project.id)} 或 /reject ${options.db.projectCode(project.id)}。`;
          await channel.send(project.feishu_chat_id, { text: fallback }, projectReplyOptions(options.db, project.feishu_chat_id, project.id));
        }
        return;
      }
      const label = options.db.projectLabel(project);
      try {
        const closed = await gateCards.closeUsedCard(outcome.cardToken!, channel);
        await channel.send(project.feishu_chat_id,
          { text: `${outcome.decision === 'approve' ? `${label}：已确认，开始下一步。` : `${label}：已打回，开始按话题意见修订。`}${closed ? '' : ' 卡片显示暂未同步，决定已保存。'}` },
          projectReplyOptions(options.db, project.feishu_chat_id, project.id));
      } finally {
        schedule(project.id, project.feishu_chat_id);
      }
    })().catch((error: unknown) => { console.error('CrewOS card action failed:', error instanceof Error ? error.message : String(error)); });
    trackControl(task);
  });
  const receiveMessage = async (message: NormalizedMessage) => {
    const rawText = message.content.trim();
    trace({ stage: 'sdk', chatType: message.chatType, allowlisted: options.ingress.allowedGroupChats.has(message.chatId),
      hasRootLink: Boolean(message.rootId || message.replyToMessageId), mentionedBot: message.mentionedBot,
      startsWithSlash: rawText.startsWith('/'), hasNewToken: /\/new(?:\s|$)/i.test(rawText),
      leadingInvisible: /^[\u200B-\u200D\u2060]/.test(rawText) });
    if (stopping) return;
    const task = () => options.workGate ? options.workGate.runWork(() => handleMessage(message)) : handleMessage(message);
    try { if (options.lifecycle) await options.lifecycle.run(task); else await task(); }
    catch (error) {
      if (stopping || (error as Error).message === 'SERVER_SHUTTING_DOWN') return;
      trace({ stage: 'error', reason: error instanceof Error ? error.name : 'UNKNOWN' });
      console.error('CrewOS inbound handling failed:', error instanceof Error ? error.message : String(error));
      const inbound = fromLarkMessage(message, options.domain);
      if (!inbound || inbound.chatType !== 'group' || !options.ingress.allowedGroupChats.has(inbound.chatId)) return;
      const root = inbound.rootId || inbound.replyToMessageId;
      const project = root ? options.db.getProjectByThread(inbound.chatId, root) : undefined;
      if (project && project.status !== 'stopped' && options.onWorkflowFailure) {
        try { await options.onWorkflowFailure(project, error); }
        catch (reportError) { console.error('CrewOS ingress incident report failed:', reportError); }
      }
      try {
        await channel.send(inbound.chatId, { text: project
          ? `${options.db.projectLabel(project)} 的团队包或消息处理暂不可用，请联系管理员排查。`
          : '当前群的团队包或消息处理暂不可用，请联系管理员排查。' },
        project ? projectReplyOptions(options.db, inbound.chatId, project.id) : { replyTo: inbound.messageId, replyInThread: true });
      } catch (sendError) { console.error('CrewOS inbound failure reply failed:', sendError); }
    }
  };
  channel.on('message', message => {
    if (stopping) return;
    return trackControl(receiveMessage(message));
  });
  await channel.connect();
  const closureRecovery = gateCards?.reconcileClosures(channel, options.ingress.allowedGroupChats)
    .catch((error: unknown) => { console.error('CrewOS card close recovery failed:', error instanceof Error ? error.message : String(error)); });
  if (closureRecovery) options.lifecycle?.track(closureRecovery);
  const businessRecovery = options.businessExperience ? recoverConfigurationCards()
    .catch(() => { console.error('CrewOS business card recovery pending: BUSINESS_CARD_SYNC_PENDING'); }) : undefined;
  if (businessRecovery) options.lifecycle?.track(businessRecovery);
  const intakeRecovery = options.intake ? (async () => {
    const chats = [...options.ingress.allowedGroupChats];
    if (!chats.length) return;
    const placeholders = chats.map(() => '?').join(',');
    let cursor = '';
    while (!stopping) {
      const rows = options.db.raw.prepare(`SELECT l.project_id,l.message_id,p.feishu_chat_id,
        (l.project_id || ':' || l.message_id) AS group_key
        FROM source_ledger l JOIN projects p ON p.id=l.project_id
        WHERE l.status IN ('pending','ready','needs_vision','failed','cancelled')
          AND p.status!='stopped' AND p.feishu_chat_id IN (${placeholders})
          AND l.message_id IS NOT NULL AND l.resource_key IS NOT NULL
          AND (l.project_id || ':' || l.message_id)>?
          AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.project_id=l.project_id
            AND e.kind='attachment_reported' AND json_extract(e.payload_json,'$.messageId')=l.message_id)
        GROUP BY l.project_id,l.message_id,p.feishu_chat_id ORDER BY group_key LIMIT 100`).all(...chats, cursor) as Array<{
        project_id: string; message_id: string; feishu_chat_id: string; group_key: string;
      }>;
      if (!rows.length) break;
      for (const row of rows) {
        const resources = messageResources(row.project_id, row.message_id);
        if (resources.length) queueIntake(row.project_id, row.feishu_chat_id, row.message_id, resources);
      }
      cursor = rows.at(-1)!.group_key;
      if (rows.length < 100) break;
    }
    // Do not yield between pages. Every unreported message must own a project tail
    // before the startup loop is allowed to schedule any queued project.
    await Promise.allSettled([...intakeTails.values()]);
  })().catch(() => { console.error('CrewOS attachment recovery failed: INTAKE_RECOVERY_FAILED'); }) : undefined;
  if (intakeRecovery) options.lifecycle?.track(intakeRecovery);
  const roleRecovery = options.roleDiscussion ? (async () => {
    if (intakeRecovery) await intakeRecovery;
    const chats = [...options.ingress.allowedGroupChats];
    if (!chats.length || stopping) return;
    const placeholders = chats.map(() => '?').join(',');
    let cursor = 0;
    while (!stopping) {
      const rows = options.db.raw.prepare(`SELECT e.seq,e.project_id,
        json_extract(e.payload_json,'$.messageId') AS message_id
        FROM project_events e JOIN projects p ON p.id=e.project_id
        WHERE e.kind='role_attachment_intent' AND e.seq>? AND p.status!='stopped'
          AND p.feishu_chat_id IN (${placeholders})
          AND NOT EXISTS (SELECT 1 FROM project_events d WHERE d.project_id=e.project_id
            AND d.dedup_key=('role-attachment-delivered:' || e.project_id || ':' || json_extract(e.payload_json,'$.messageId')))
        ORDER BY e.seq LIMIT 100`).all(cursor, ...chats) as Array<{
        seq: number; project_id: string; message_id: string | null;
      }>;
      if (!rows.length) break;
      for (const row of rows) if (row.message_id) queueRoleAttachmentIntent(row.project_id, row.message_id);
      cursor = rows.at(-1)!.seq;
      if (rows.length < 100) break;
    }
    await Promise.allSettled([...roleAttachmentTasks.values()]);
  })().catch(() => { console.error('CrewOS role attachment recovery failed: ROLE_RECOVERY_FAILED'); }) : undefined;
  if (roleRecovery) options.lifecycle?.track(roleRecovery);
  for (const chatId of options.ingress.allowedGroupChats) {
    for (const project of options.db.listActiveProjects(chatId)) {
      if (project.status === 'queued' && (options.runtimes ||
        (project.pack_id === options.ingress.pack.manifest.id && project.pack_hash === options.ingress.packHash))) {
        schedule(project.id, project.feishu_chat_id);
      } else if (gateCards && project.status === 'waiting_gate' && (options.runtimes ||
        (project.pack_id === options.ingress.pack.manifest.id && project.pack_hash === options.ingress.packHash))) {
        void syncGate(project.id);
      }
    }
  }
  // Completed projects are not in listActiveProjects. Recover failed delivery
  // separately without resuming the team; cap automatic retries per project.
  if (options.selfMediaDelivery) for (const chatId of options.ingress.allowedGroupChats) {
    const done = options.db.raw.prepare(`SELECT id FROM projects WHERE feishu_chat_id=?
      AND pack_id='self-media-studio' AND status='done'`).all(chatId) as Array<{ id: string }>;
    for (const row of done) {
      if (!mediaNeedsAttention(row.id)) continue;
      const automatic = options.db.raw.prepare(`SELECT count(*) AS count FROM project_events
        WHERE project_id=? AND kind='self_media_delivery_auto_retry'`).get(row.id) as { count: number };
      if (automatic.count >= 2) continue;
      options.db.emitEvent(row.id, 'self_media_delivery_auto_retry', { attempt: automatic.count + 1 });
      scheduleSelfMediaDelivery(row.id, chatId);
    }
  }
  // Lease events come from the separate preview gateway account; relay them into project threads.
  const previewNotices = new PreviewNoticeRelay(options.db, options.ingress.allowedGroupChats,
    (project, text, key) => sendDurableReply(project.feishu_chat_id, text,
      projectReplyOptions(options.db, project.feishu_chat_id, project.id), durableReplyUuid('preview-notice', project.id, key)));
  let previewNoticeTick: Promise<number> | undefined;
  const previewNoticeTimer = setInterval(() => {
    if (stopping || previewNoticeTick) return;
    previewNoticeTick = previewNotices.tick().catch(() => 0).finally(() => { previewNoticeTick = undefined; });
  }, 5000);
  previewNoticeTimer.unref();
  let closing: Promise<void> | undefined;
  const stopAccepting = () => {
    stopping = true; deliveryRetries.stop(); presentationRetries.stop(); clearInterval(previewNoticeTimer);
    discussionDrain ??= options.channelDiscussion?.abortAllAndDrain().catch(() => {});
  };
  const drain = async () => {
    if (previewNoticeTick) await previewNoticeTick;
    if (intakeRecovery) await intakeRecovery;
    if (roleRecovery) await roleRecovery;
    if (closureRecovery) await closureRecovery;
    if (businessRecovery) await businessRecovery;
    if (discussionDrain) await discussionDrain;
    while (active.size || intakeTasks.size || roleAttachmentTasks.size || channelChats.size || presentationTasks.size || controlTasks.size) {
      await Promise.allSettled([...active.values(), ...intakeTasks.values(), ...roleAttachmentTasks.values(),
        ...channelChats, ...presentationTasks, ...controlTasks]);
    }
  };
  const closeTransport = () => { closing ??= channel.disconnect(); return closing; };
  return { stopAccepting, drain, closeTransport,
    executeControl: (actor, command) => trackControl((async () => {
      if (!options.businessExperience || stopping) return { ok: false, message: '操作通路暂不可用。' };
      const result = await options.businessExperience.actions.execute(actor, command);
      if (result.resumeProjectId) schedule(result.resumeProjectId, actor.chatId);
      if (result.ok && 'projectId' in command && options.db.getProject(command.projectId)?.feishu_chat_id === actor.chatId) {
        if (command.action === 'stop') {
          options.roleDiscussion?.abort(command.projectId); abortIntakes(command.projectId);
          if (gateCards) trackControl(gateCards.closeAfterSlash(command.projectId, 'stop', channel));
        }
        void syncSummary(command.projectId);
      }
      return result;
    })()), disconnect: async () => {
    stopAccepting();
    await drain();
    await closeTransport();
  } };
}
