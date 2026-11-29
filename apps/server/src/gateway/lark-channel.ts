import { createLarkChannel, Domain, type NormalizedMessage, type SendOptions } from '@larksuiteoapi/node-sdk';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb, ProjectRow } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import type { WorkflowRunner } from '../engine/workflow.js';
import type { PackRuntime, PackRuntimeRegistry } from '../engine/pack-runtime-registry.js';
import type { GracefulLifecycle } from '../ops/graceful-lifecycle.js';
import type { ServiceWorkGate } from '../ops/service-work-gate.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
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
    replyToMessageId: message.replyToMessageId,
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
  runner: WorkflowRunner;
  runtimes?: PackRuntimeRegistry<WorkflowRunner>;
  lifecycle?: GracefulLifecycle;
  workGate?: ServiceWorkGate;
  onWorkflowFailure?: (project: ProjectRow, error: unknown) => Promise<void>;
  onIngressTrace?: (event: IngressTrace) => void;
  channelFactory?: typeof createLarkChannel;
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
  const explicitId = inbound.text.trim().match(/^\/(?:budget|approve|reject|retry|stop)\s+([a-f0-9-]{36})(?:\s|$)/i)?.[1];
  const explicitProject = explicitId ? options.db.getProject(explicitId) : undefined;
  const project = threadProject ?? (explicitProject?.feishu_chat_id === inbound.chatId ? explicitProject : undefined);
  return project ? options.runtimes.forProject(project.id) : options.runtimes.forChat(inbound.chatId);
}

export function projectFailureSummary(error: string | null): string {
  if (!error) return '未知原因';
  const compact = error.replace(/^Error:\s*/, '').replace(/\s+/g, ' ').trim();
  return compact.length > 240 ? `${compact.slice(0, 240)}…` : compact;
}

export function workflowProgressText(projectId: string, kind: string, payload: { nodeId?: string; next?: string; attempt?: number }): string | undefined {
  if (kind === 'audit_blocked') return `项目 ${projectId} 的独立审计未通过，已按审计意见返回研发修复（第 ${payload.attempt ?? 1} 次）。`;
  if (kind !== 'step_completed') return undefined;
  if (payload.nodeId === 'design_contract') return `项目 ${projectId}：架构师契约已发布，研发正在实现并执行无网沙箱测试。`;
  if (payload.nodeId === 'implement_app') return `项目 ${projectId}：研发源码和自动测试已通过无网沙箱，独立审计开始。`;
  if (payload.nodeId === 'independent_audit' && payload.next !== 'implement_app') return `项目 ${projectId}：独立审计通过，正在编写并同步飞书交付文档。`;
  return undefined;
}

export function projectReplyOptions(db: CrewDb, chatId: string, projectId: string): SendOptions {
  const project = db.getProject(projectId);
  if (!project || project.feishu_chat_id !== chatId || !project.feishu_root_id) throw new Error('PROJECT_THREAD_MISSING');
  return { replyTo: project.feishu_root_id, replyInThread: true };
}

export function commandReplyOptions(db: CrewDb, inbound: InboundGroupMessage): SendOptions | undefined {
  const threadRoot = inbound.rootId || inbound.replyToMessageId;
  if (threadRoot && db.getProjectByThread(inbound.chatId, threadRoot)) return { replyTo: threadRoot, replyInThread: true };
  const id = inbound.text.trim().match(/^\/(?:budget|approve|reject|retry|stop)\s+([a-f0-9-]{36})(?:\s|$)/i)?.[1];
  if (!id) return undefined;
  const project = db.getProject(id);
  return project?.feishu_chat_id === inbound.chatId ? { replyTo: project.feishu_root_id, replyInThread: true } : undefined;
}

// The official SDK owns WS handshake, event verification, normalization and
// its in-memory duplicate filter. SQLite remains the durable idempotency layer.
export async function connectBusinessChannel(options: BusinessChannelOptions): Promise<BusinessChannelConnection> {
  const active = new Map<string, Promise<void>>();
  let stopping = false;
  const trace = (event: IngressTrace) => {
    try { options.onIngressTrace?.(event); }
    catch { /* diagnostics must never change message routing */ }
  };
  const projectStatusText = async (projectId: string): Promise<string> => {
    const project = options.db.getProject(projectId);
    if (!project) return '项目不存在。';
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
          return `项目 ${projectId} 的最终关口缺少文档、沙箱或独立审计通过证据，请勿批准。`;
        }
        const url = `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${binding.feishu_doc_id}`;
        return `项目 ${projectId} 已完成 ${pack.manifest.roles.length} 个角色的产物、无网沙箱测试和独立审计，交付文档：${url}\n\n等待负责人最终验收。批准请 @Bot /approve ${projectId}；打回请 @Bot /reject ${projectId}。`;
      }
      const predecessor = pack.workflow.nodes.find((node) => node.type === 'task' && node.next === gate?.id);
      if (!predecessor) return `项目 ${projectId} 等待负责人确认节点 ${project.current_node_id}。`;
      const evidence = options.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')=?")
        .get(projectId, predecessor.id) as { n: number };
      if (evidence.n < (predecessor.outputs?.length ?? 1)) return `项目 ${projectId} 虽处于待确认状态，但缺少真实工具回执；请勿批准。`;
      const questionId = predecessor.validatorConfig?.max_three_clarify_questions?.artifactId;
      const briefId = predecessor.outputs?.find((id) => id !== questionId);
      const briefPath = briefId ? artifactPath(briefId) : undefined;
      const questionPath = questionId ? artifactPath(questionId) : undefined;
      const brief = briefPath ? await readFile(await assertSafePath(artifactsDir, briefPath), 'utf8').catch(() => '范围书读取失败，请勿批准。') : '本关口没有范围书摘录。';
      const questions = questionPath ? await readFile(await assertSafePath(artifactsDir, questionPath), 'utf8')
        .then((file) => JSON.parse(file) as Array<{ id: string; question: string; options: Array<{ key: string; label: string }>; default_option: string }>).catch(() => null)
        : [];
      if (!questions) return `项目 ${projectId} 范围书或澄清题读取失败，请勿批准。`;
      const questionText = questions.map((item) => `${item.id} ${item.question}\n${item.options.map((option) => `  ${option.key}. ${option.label}`).join('\n')}\n推荐：${item.default_option}`).join('\n\n');
      const example = questions.length ? ` /approve ${questions.map((item) => `${item.id}=${item.default_option}`).join(',')}` : ' /approve';
      return `项目 ${projectId} 的范围书已由工作流发布，现等待负责人确认。\n\n范围摘录：\n${brief.slice(0, 800)}${brief.length > 800 ? '\n…' : ''}\n\n${questionText ? `需要逐题选择：\n${questionText}\n\n` : ''}确认请 @Bot${example}；打回请 @Bot /reject。`;
    }
    if (project.status === 'done') {
      const pack = options.runtimes ? (await options.runtimes.forProject(projectId)).pack : options.ingress.pack;
      const document = pack.manifest.artifacts.find((artifact) => artifact.syncFeishuDoc);
      if (document) {
        const binding = options.db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
          .get(projectId, document.id) as { feishu_doc_id: string } | undefined;
        if (!binding?.feishu_doc_id) return `项目 ${projectId} 已归档，但缺少云文档绑定；请人工排查。`;
        const url = `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${binding.feishu_doc_id}`;
        return `项目 ${projectId} 经负责人最终验收完成；交付文档：${url}。累计费用 $${project.spent_usd.toFixed(4)}。`;
      }
      return `项目 ${projectId} 的工作流已完成；${pack.manifest.artifacts.length} 项声明产物已登记。累计费用 $${project.spent_usd.toFixed(4)}。`;
    }
    if (project.status === 'budget_paused') return `项目 ${projectId} 因预算熔断暂停，未发布本步产物；/budget 可查看已登记费用。`;
    if (project.status === 'failed') return `项目 ${projectId} 在节点 ${project.current_node_id} 执行失败：${projectFailureSummary(project.error_message)}。未将失败节点标为完成。负责人可直接在群里发送 /retry ${projectId}。`;
    if (project.status === 'stopped') return `项目 ${projectId} 已停止。`;
    return `项目 ${projectId} 当前状态 ${project.status}，节点 ${project.current_node_id}。`;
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
  const schedule = (projectId: string, chatId: string) => {
    if (stopping) return;
    const reply = projectReplyOptions(options.db, chatId, projectId);
    const prior = active.get(projectId) ?? Promise.resolve();
    const execute = async () => {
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
            const message = workflowProgressText(projectId, row.kind, JSON.parse(row.payload_json) as { nodeId?: string; next?: string; attempt?: number });
            if (message) await channel.send(chatId, { text: message }, reply);
            cursor = row.seq;
          }
        }).catch((error: unknown) => { console.error('CrewOS progress reply failed:', error instanceof Error ? error.message : String(error)); });
        return progressQueue;
      };
      const timer = setInterval(() => { void sendProgress(); }, 2000);
      timer.unref();
      try {
        const finished = await (options.runtimes ? (await options.runtimes.forProject(projectId)).runner : options.runner).resume(projectId);
        if (finished?.status === 'stopped' || options.db.getProject(projectId)?.status === 'stopped') return;
        if (finished?.status === 'failed' && options.onWorkflowFailure) {
          try { await options.onWorkflowFailure(finished, new Error(finished.error_message ?? 'WORKFLOW_FAILED')); }
          catch (reportError) { console.error('CrewOS incident report failed:', reportError); }
        }
      }
      finally { clearInterval(timer); await sendProgress(); }
      if (options.db.getProject(projectId)?.status === 'stopped') return;
      await channel.send(chatId, { text: await projectStatusText(projectId) }, reply);
    };
    const task = prior.catch(() => {}).then(() => options.workGate ? options.workGate.runWork(execute) : execute()).catch(async (error: unknown) => {
      const project = options.db.getProject(projectId);
      if (project?.status === 'stopped') return;
      console.error('CrewOS workflow failed:', error instanceof Error ? error.message : String(error));
      if (project && options.onWorkflowFailure) {
        try { await options.onWorkflowFailure(project, error); }
        catch (reportError) { console.error('CrewOS incident report failed:', reportError); }
      }
      const text = project?.status === 'failed' ? await projectStatusText(projectId) : `项目 ${projectId} 的工作流未能继续：${error instanceof Error ? error.message : String(error)}`;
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
    const text = inbound.text.trim();
    const root = inbound.rootId || inbound.replyToMessageId || inbound.messageId;
    if (root !== inbound.messageId && !options.db.getProjectByThread(inbound.chatId, root)) {
      trace({ stage: 'filtered', reason: 'UNKNOWN_THREAD' });
      return;
    }
    if (root === inbound.messageId && !inbound.mentionedBusinessBot
      && !/^\/(?:status|budget|stop|help|role|approve|reject|retry|new)(?:\s|$)/i.test(text)) {
      trace({ stage: 'filtered', reason: 'BOT_NOT_MENTIONED_OR_COMMAND' });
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
      await channel.send(message.chatId, { text: result.text }, commandReplyOptions(options.db, inbound));
      if (result.resumeProjectId) schedule(result.resumeProjectId, message.chatId);
    } else if (result.kind === 'project' && result.shouldReply) {
      if (result.isRoot) {
        await channel.send(message.chatId, { text: `项目 ${result.project.id} 已接收，协调官正在按声明 Skill 收敛范围并写出真实产物。请稍候，期间可用 /status 或 /budget ${result.project.id} 查询。` },
          projectReplyOptions(options.db, message.chatId, result.project.id));
        schedule(result.project.id, message.chatId);
      } else {
        await channel.send(message.chatId, { text: `消息已记入项目 ${result.project.id}。${await projectStatusText(result.project.id)}` },
          projectReplyOptions(options.db, message.chatId, result.project.id));
        if (!active.has(result.project.id) && result.project.status === 'queued') schedule(result.project.id, message.chatId);
      }
    }
  };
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
          ? `项目 ${project.id} 的团队包或消息处理暂不可用，请联系管理员排查。`
          : '当前群的团队包或消息处理暂不可用，请联系管理员排查。' },
        project ? projectReplyOptions(options.db, inbound.chatId, project.id) : { replyTo: inbound.messageId, replyInThread: true });
      } catch (sendError) { console.error('CrewOS inbound failure reply failed:', sendError); }
    }
  });
  await channel.connect();
  for (const chatId of options.ingress.allowedGroupChats) {
    for (const project of options.db.listActiveProjects(chatId)) {
      if (project.status === 'queued' && (options.runtimes ||
        (project.pack_id === options.ingress.pack.manifest.id && project.pack_hash === options.ingress.packHash))) {
        schedule(project.id, project.feishu_chat_id);
      }
    }
  }
  let closing: Promise<void> | undefined;
  const stopAccepting = () => { stopping = true; };
  const drain = async () => { await Promise.allSettled([...active.values()]); };
  const closeTransport = () => { closing ??= channel.disconnect(); return closing; };
  return { stopAccepting, drain, closeTransport, disconnect: async () => {
    stopAccepting();
    await drain();
    await closeTransport();
  } };
}
