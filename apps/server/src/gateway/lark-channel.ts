import { createLarkChannel, Domain, type CardActionEvent, type NormalizedMessage, type SendOptions } from '@larksuiteoapi/node-sdk';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb, ProjectRow } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import type { WorkflowRunner } from '../engine/workflow.js';
import { DocDeliveryRetryTimers, hasPendingDocDeliveries } from '../engine/doc-delivery-outbox.js';
import type { PackRuntime, PackRuntimeRegistry } from '../engine/pack-runtime-registry.js';
import type { GracefulLifecycle } from '../ops/graceful-lifecycle.js';
import type { ServiceWorkGate } from '../ops/service-work-gate.js';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import { FeishuGateCards, loadRoleVisual } from './feishu-gate-cards.js';
import { parseRoleChat, resolveRole, type RoleDiscussion } from '../agents/role-discussion.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { finalReleaseGateIds, ingestBusinessMessage, type InboundGroupMessage, type IngressConfig } from './feishu-ingress.js';
import { publicFailureSummary } from './public-error.js';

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
    rootId: message.rootId,
    replyToMessageId: message.replyToMessageId,
    senderUnionId: ids.union_id,
    ...(typeof openId === 'string' ? { senderOpenId: openId } : {}),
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
  runner: WorkflowRunner;
  runtimes?: PackRuntimeRegistry<WorkflowRunner>;
  lifecycle?: GracefulLifecycle;
  workGate?: ServiceWorkGate;
  onWorkflowFailure?: (project: ProjectRow, error: unknown) => Promise<void>;
  onIngressTrace?: (event: IngressTrace) => void;
  gateCardsEnabled?: boolean;
  roleDiscussion?: RoleDiscussion;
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
}

export async function runtimeForInbound(options: BusinessChannelOptions, inbound: InboundGroupMessage): Promise<PackRuntime<WorkflowRunner>> {
  if (!options.runtimes) return { pack: options.ingress.pack, packHash: options.ingress.packHash, runner: options.runner };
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
  const deliveryRetries = new DocDeliveryRetryTimers(options.deliveryRetryDelaysMs?.initial,
    options.deliveryRetryDelaysMs?.max);
  const gateCards = options.gateCardsEnabled ? new FeishuGateCards(options.db, options.appId, options.runner.repoRoot) : undefined;
  let stopping = false;
  const trace = (event: IngressTrace) => {
    try { options.onIngressTrace?.(event); }
    catch { /* diagnostics must never change message routing */ }
  };
  const projectStatusText = async (projectId: string): Promise<string> => {
    const project = options.db.getProject(projectId);
    if (!project) return '项目不存在。';
    const label = options.db.projectLabel(project);
    const code = options.db.projectCode(project.id);
    if (project.status === 'waiting_gate') {
      const pack = options.runtimes ? (await options.runtimes.forProject(projectId)).pack : options.ingress.pack;
      const gate = pack.workflow.nodes.find((node) => node.id === project.current_node_id);
      const release = gate?.releaseEvidence;
      const artifactPath = (id: string) => pack.manifest.artifacts.find((item) => item.id === id)?.path;
      const artifactsDir = path.join(options.runner.repoRoot, 'workspace', projectId, 'artifacts');
      if (release) {
        const binding = options.db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
          .get(projectId, release.documentArtifactId) as { feishu_doc_id: string } | undefined;
        const sandbox = options.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code FROM project_events WHERE project_id=? AND kind='sandbox_test' AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1")
          .get(projectId, release.sourceNodeId) as { code: number } | undefined;
        const auditSandbox = options.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code FROM project_events WHERE project_id=? AND kind='audit_sandbox_test' AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1")
          .get(projectId, release.auditNodeId) as { code: number } | undefined;
        const reportPath = artifactPath(release.auditArtifactId);
        const audit = reportPath ? await readFile(await assertSafePath(artifactsDir, reportPath), 'utf8').catch(() => '') : '';
        if (!binding?.feishu_doc_id || sandbox?.code !== 0 || auditSandbox?.code !== 0 || !audit.startsWith('VERDICT: PASS')) {
          return `${label}：最终关口缺少文档、沙箱或独立审计证据，请勿批准。`;
        }
        const url = `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${binding.feishu_doc_id}`;
        return `${label}：${pack.manifest.roles.length} 个角色的产物、沙箱测试和独立审计已完成。\n交付文档：${url}\n等待负责人验收：/approve ${code} 或 /reject ${code}。`;
      }
      const review = pack.workflow.nodes.find((item) => item.type === 'review' && item.onPass === gate?.id);
      if (review) {
        const verdictId = review.validatorConfig?.audit_verdict_pass?.artifactId;
        if (!verdictId) return `${label}：独立审计证据未齐，请勿批准。`;
        const verdictPath = verdictId && artifactPath(verdictId);
        const verdict = verdictPath ? await readFile(await assertSafePath(artifactsDir, verdictPath), 'utf8').catch(() => '') : '';
        const checkpoint = options.db.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'")
          .get(projectId, review.id);
        const toolEvidence = options.db.raw.prepare("SELECT json_extract(payload_json,'$.sha256') AS sha FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=? AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
          .get(projectId, review.id, verdictId) as { sha: string } | undefined;
        if (!checkpoint || !verdict.startsWith('VERDICT: PASS') ||
          toolEvidence?.sha !== createHash('sha256').update(verdict).digest('hex')) {
          return `${label}：独立审计证据未齐，请勿批准。`;
        }
        const links: string[] = [];
        for (const artifact of pack.manifest.artifacts.filter((item) => item.syncFeishuDoc)) {
          const docId = verifiedDocumentId(options.db, project, artifact, options.runner.repoRoot);
          if (!docId) return `${label}：交付文档 ${artifact.id} 尚未确认同步，请勿批准。`;
          links.push(`- ${path.basename(artifact.path)}：https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${docId}`);
        }
        return `${label}：独立审计已对本轮文档设计给出 PASS，活动实际执行仍待验证。\n三份工作文档待负责人最终验收：\n${links.join('\n')}\n确认：/approve ${code}；打回：/reject ${code} 修改意见。`;
      }
      const predecessor = pack.workflow.nodes.find((node) => node.type === 'task' && node.next === gate?.id);
      if (!predecessor) return `${label}：等待负责人确认。`;
      const evidence = options.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=?")
        .get(projectId, predecessor.id) as { n: number };
      if (evidence.n < (predecessor.outputs?.length ?? 1)) return `${label}：待确认，但缺少真实工具回执，请勿批准。`;
      const questionId = predecessor.validatorConfig?.max_three_clarify_questions?.artifactId;
      const briefId = predecessor.outputs?.find((id) => id !== questionId);
      const briefPath = briefId ? artifactPath(briefId) : undefined;
      const briefArtifact = pack.manifest.artifacts.find((artifact) => artifact.id === briefId);
      const briefDocId = briefArtifact?.syncFeishuDoc
        ? verifiedDocumentId(options.db, project, briefArtifact, options.runner.repoRoot, true) : undefined;
      if (briefArtifact?.syncFeishuDoc && !briefDocId) {
        return `${label}：范围文档尚未确认同步，请勿批准。`;
      }
      const questionPath = questionId ? artifactPath(questionId) : undefined;
      const brief = briefPath ? await readFile(await assertSafePath(artifactsDir, briefPath), 'utf8').catch(() => '范围书读取失败，请勿批准。') : '本关口没有范围书摘录。';
      const questions = questionPath ? await readFile(await assertSafePath(artifactsDir, questionPath), 'utf8')
        .then((file) => JSON.parse(file) as Array<{ id: string; question: string; options: Array<{ key: string; label: string }>; default_option: string }>).catch(() => null)
        : [];
      if (!questions) return `${label}：范围书或澄清题读取失败，请勿批准。`;
      const questionText = questions.map((item) => `${item.id} ${item.question}\n${item.options.map((option) => `  ${option.key}. ${option.label}`).join('\n')}\n推荐：${item.default_option}`).join('\n\n');
      const example = questions.length ? ` /approve ${questions.map((item) => `${item.id}=${item.default_option}`).join(',')}` : ' /approve';
      const briefUrl = briefDocId ? `\n待确认范围文档：https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${briefDocId}` : '';
      return `${label}：范围书待确认。${briefUrl}\n${brief.slice(0, 420)}${brief.length > 420 ? '…' : ''}\n${questionText ? `\n澄清题：\n${questionText}\n` : ''}确认：${example.replace('/approve', `/approve ${code}`)}；打回：/reject ${code}。`;
    }
    if (project.status === 'done') {
      const pack = options.runtimes ? (await options.runtimes.forProject(projectId)).pack : options.ingress.pack;
      return projectCompletionText(options.db, project, pack, options.runner.repoRoot);
    }
    if (project.status === 'budget_paused') return `${label}：预算已用尽，本步未发布。用 /budget ${code} 查看。`;
    if (project.status === 'failed') return `${label}：${project.current_node_id} 执行失败：${projectFailureSummary(project.error_message)}。可用 /retry ${code}。`;
    if (project.status === 'stopped') return `${label}：已停止。`;
    return `${label}：${project.status} · ${project.current_node_id}。`;
  };
  const channel = (options.channelFactory ?? createLarkChannel)({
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
  const shouldDispatch = (projectId: string): boolean => {
    const project = options.db.getProject(projectId);
    if (project?.status === 'queued') return true;
    return Boolean(gateCards && project?.status === 'waiting_gate' && options.db.raw.prepare(`SELECT 1 FROM feishu_gate_cards
      WHERE project_id=? AND node_id=? AND state='sending'`).get(projectId, project.current_node_id));
  };
  const schedule = (projectId: string, chatId: string, retrying = false) => {
    if (stopping) return;
    if (!shouldDispatch(projectId)) return;
    deliveryRetries.cancelTimer(projectId);
    const reply = projectReplyOptions(options.db, chatId, projectId);
    const prior = active.get(projectId) ?? Promise.resolve();
    const execute = async () => {
      if (!shouldDispatch(projectId)) return;
      let cursor = (options.db.raw.prepare('SELECT coalesce(max(seq),0) AS seq FROM project_events WHERE project_id=?').get(projectId) as { seq: number }).seq;
      let progressQueue = Promise.resolve();
      const sendProgress = () => {
        if (options.db.getProject(projectId)?.status === 'stopped') return progressQueue;
        progressQueue = progressQueue.then(async () => {
          if (options.db.getProject(projectId)?.status === 'stopped') return;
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
        await options.roleDiscussion?.abortAndDrain(projectId);
        const finished = await (options.runtimes ? (await options.runtimes.forProject(projectId)).runner : options.runner).resume(projectId);
        deliveryRetries.reset(projectId);
        if (finished?.status === 'stopped' || options.db.getProject(projectId)?.status === 'stopped') return;
        if (finished?.status === 'failed' && options.onWorkflowFailure) {
          try { await options.onWorkflowFailure(finished, new Error(finished.error_message ?? 'WORKFLOW_FAILED')); }
          catch (reportError) { console.error('CrewOS incident report failed:', reportError); }
        }
      }
      finally { clearInterval(timer); await sendProgress(); }
      if (options.db.getProject(projectId)?.status === 'stopped') return;
      const current = options.db.getProject(projectId);
      const status = await projectStatusText(projectId);
      if (gateCards && current?.status === 'waiting_gate') {
        try {
          const pack = options.runtimes ? (await options.runtimes.forProject(projectId)).pack : options.ingress.pack;
          const outcome = await gateCards.publish(projectId, pack, status, channel, reply as { replyTo: string; replyInThread: true });
          if (outcome === 'sent' || outcome === 'existing') return;
        } catch (error) {
          console.error('CrewOS gate card send failed:', error instanceof Error ? error.message : String(error));
        }
      }
      await channel.send(chatId, { text: status }, reply);
    };
    const task = prior.catch(() => {}).then(() => options.workGate ? options.workGate.runWork(execute) : execute()).catch(async (error: unknown) => {
      const project = options.db.getProject(projectId);
      if (project?.status === 'stopped') return;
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
    const text = inbound.text.trim();
    const root = inbound.rootId || inbound.replyToMessageId || inbound.messageId;
    if (root !== inbound.messageId && !options.db.getProjectByThread(inbound.chatId, root)) {
      trace({ stage: 'filtered', reason: 'UNKNOWN_THREAD' });
      return;
    }
    if (root === inbound.messageId && !inbound.mentionedBusinessBot
      && !/^\/(?:status|budget|stop|help|role|approve|reject|retry|new|ask)(?:\s|$)/i.test(text)) {
      trace({ stage: 'filtered', reason: 'BOT_NOT_MENTIONED_OR_COMMAND' });
      return;
    }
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
      if (active.has(project.id)) {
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
      const work = options.roleDiscussion!.ask({ project, pack: runtime.pack, roleId, question: request.question,
        messageId: inbound.messageId, actorUnionId: inbound.senderUnionId })
        .then(async (answer) => {
          if (options.db.getProject(project.id)?.status !== 'stopped') {
            await channel.send(inbound.chatId, { text: answer }, discussionReply);
          }
        }).catch(async (error: unknown) => {
          const code = error instanceof Error ? error.message : String(error);
          if (code === 'CHAT_DUPLICATE_MESSAGE' || options.db.getProject(project.id)?.status === 'stopped') return;
          const replyText = code === 'CHAT_BUDGET_LIMIT' ? '讨论预算不足；用 /budget 查看已登记费用。'
            : code === 'CHAT_ALREADY_RUNNING' ? '本项目已有一条角色讨论在处理中，请稍后再问。'
              : '角色讨论未完成；请稍后重试或查看服务状态。';
          await channel.send(inbound.chatId, { text: replyText }, discussionReply);
        });
      options.lifecycle?.track(work);
      return;
    }
    trace({ stage: 'admitted' });
    const runtime = await runtimeForInbound(options, inbound);
    trace({ stage: 'pack_resolved' });
    const channelSettings = options.runtimes?.getChannel(inbound.chatId);
    const result = ingestBusinessMessage(options.db, options.lanes, {
      ...options.ingress, pack: runtime.pack, packHash: runtime.packHash, runner: runtime.runner,
      ...(channelSettings ? { projectBudgetUsd: channelSettings.default_budget_usd, stepBudgetUsd: channelSettings.step_budget_usd } : {}),
    }, inbound);
    trace({ stage: 'ingested', kind: result.kind, ...(result.kind === 'ignored' ? { reason: result.reason } : {}) });
    if (result.kind === 'slash') {
      let cardClosing: Promise<boolean | undefined> | undefined;
      let closeProject: ProjectRow | undefined;
      if (/^\/(?:stop|approve|reject)(?:\s|$)/i.test(text)) {
        const explicit = text.match(/^\/stop\s+([a-f0-9-]{36}|P-\d{1,12})(?:\s|$)/i)?.[1];
        const gateId = text.match(/^\/(?:approve|reject)\s+([a-f0-9-]{36}|P-\d{1,12})(?:\s|$)/i)?.[1];
        const target = explicit || gateId ? options.db.resolveProjectRef((explicit ?? gateId)!)
          : root !== inbound.messageId ? options.db.getProjectByThread(inbound.chatId, root) : undefined;
        if (target?.status === 'stopped') options.roleDiscussion?.abort(target.id);
        if (target && target.feishu_chat_id === inbound.chatId && gateCards) {
          closeProject = target;
          cardClosing = gateCards.closeAfterSlash(target.id,
            /^\/approve(?:\s|$)/i.test(text) ? 'approve' : /^\/reject(?:\s|$)/i.test(text) ? 'reject' : 'stop', channel);
        }
      }
      try {
        await channel.send(message.chatId, { text: result.text }, commandReplyOptions(options.db, inbound));
        if (cardClosing && closeProject && await cardClosing === false) {
          await channel.send(closeProject.feishu_chat_id,
            { text: `${options.db.projectLabel(closeProject)}：关口决定已保存；卡片显示暂未同步，服务重启后会重试。` },
            projectReplyOptions(options.db, closeProject.feishu_chat_id, closeProject.id));
        }
      } finally {
        if (result.resumeProjectId) schedule(result.resumeProjectId, message.chatId);
      }
    } else if (result.kind === 'project' && result.shouldReply) {
      if (result.isRoot) {
        await channel.send(message.chatId, { text: `${options.db.projectLabel(result.project)} 已接收。正在整理范围；后续进展会回到此话题。` },
          projectReplyOptions(options.db, message.chatId, result.project.id));
        schedule(result.project.id, message.chatId);
      } else {
        await channel.send(message.chatId, { text: `已记入 ${options.db.projectLabel(result.project)}。` },
          projectReplyOptions(options.db, message.chatId, result.project.id));
        if (!active.has(result.project.id) && result.project.status === 'queued') schedule(result.project.id, message.chatId);
      }
    }
  };
  if (gateCards) channel.on('cardAction', (event: CardActionEvent) => {
    if (stopping || !options.ingress.allowedGroupChats.has(event.chatId)) return;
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
    options.lifecycle?.track(task);
  });
  channel.on('message', async (message) => {
    const rawText = message.content.trim();
    trace({ stage: 'sdk', chatType: message.chatType, allowlisted: options.ingress.allowedGroupChats.has(message.chatId),
      hasRootLink: Boolean(message.rootId || message.replyToMessageId), mentionedBot: message.mentionedBot,
      startsWithSlash: rawText.startsWith('/'), hasNewToken: /\/new(?:\s|$)/i.test(rawText),
      leadingInvisible: /^[\u200B-\u200D\u2060]/.test(rawText) });
    if (stopping) return;
    const task = () => options.workGate ? options.workGate.runWork(() => handleMessage(message)) : handleMessage(message);
    try { if (options.lifecycle) await options.lifecycle.run(task); else await task(); }
    catch (error) {
      if ((error as Error).message === 'SERVER_SHUTTING_DOWN') return;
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
  });
  await channel.connect();
  const closureRecovery = gateCards?.reconcileClosures(channel, options.ingress.allowedGroupChats)
    .catch((error: unknown) => { console.error('CrewOS card close recovery failed:', error instanceof Error ? error.message : String(error)); });
  if (closureRecovery) options.lifecycle?.track(closureRecovery);
  for (const chatId of options.ingress.allowedGroupChats) {
    for (const project of options.db.listActiveProjects(chatId)) {
      if (project.status === 'queued' && (options.runtimes ||
        (project.pack_id === options.ingress.pack.manifest.id && project.pack_hash === options.ingress.packHash))) {
        schedule(project.id, project.feishu_chat_id);
      } else if (gateCards && project.status === 'waiting_gate' && options.db.raw.prepare(`SELECT 1 FROM feishu_gate_cards
        WHERE project_id=? AND node_id=? AND state='sending'`).get(project.id, project.current_node_id)) {
        schedule(project.id, project.feishu_chat_id); // Read-only reconciliation; publish() never resends an ambiguous card.
      }
    }
  }
  let closing: Promise<void> | undefined;
  const stopAccepting = () => { stopping = true; deliveryRetries.stop(); };
  const drain = async () => { await Promise.allSettled([...active.values(), ...(closureRecovery ? [closureRecovery] : [])]); };
  const closeTransport = () => { closing ??= channel.disconnect(); return closing; };
  return { stopAccepting, drain, closeTransport, disconnect: async () => {
    stopAccepting();
    await drain();
    await closeTransport();
  } };
}
