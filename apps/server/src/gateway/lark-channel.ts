import { createLarkChannel, Domain, type NormalizedMessage, type SendOptions } from '@larksuiteoapi/node-sdk';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import type { WorkflowRunner } from '../engine/workflow.js';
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
  channelFactory?: typeof createLarkChannel;
}
export interface BusinessChannelConnection { disconnect(): Promise<void> }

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
  const projectStatusText = async (projectId: string): Promise<string> => {
    const project = options.db.getProject(projectId);
    if (!project) return '项目不存在。';
    if (project.status === 'waiting_gate') {
      if (project.current_node_id === 'gate_release_accept') {
        const binding = options.db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
          .get(projectId, 'delivery_handbook') as { feishu_doc_id: string } | undefined;
        const sandbox = options.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code FROM project_events WHERE project_id=? AND kind='sandbox_test' ORDER BY seq DESC LIMIT 1")
          .get(projectId) as { code: number } | undefined;
        const auditSandbox = options.db.raw.prepare("SELECT json_extract(payload_json,'$.exitCode') AS code FROM project_events WHERE project_id=? AND kind='audit_sandbox_test' ORDER BY seq DESC LIMIT 1")
          .get(projectId) as { code: number } | undefined;
        const audit = await readFile(await assertSafePath(path.join(options.runner.repoRoot, 'workspace', projectId, 'artifacts'), 'audit/audit-verdict.md'), 'utf8').catch(() => '');
        if (!binding?.feishu_doc_id || sandbox?.code !== 0 || auditSandbox?.code !== 0 || !audit.startsWith('VERDICT: PASS')) {
          return `项目 ${projectId} 的最终关口缺少文档、沙箱或独立审计通过证据，请勿批准。`;
        }
        const url = `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${binding.feishu_doc_id}`;
        return `项目 ${projectId} 已完成五角色产物、无网沙箱测试和独立审计，交付文档：${url}\n\n等待负责人最终验收。批准请 @Bot /approve ${projectId}；打回请 @Bot /reject ${projectId}。`;
      }
      const evidence = options.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')='clarify_scope'").get(projectId) as { n: number };
      if (evidence.n < 2) return `项目 ${projectId} 虽处于待确认状态，但缺少真实工具回执；请勿批准。`;
      const dir = path.join(options.runner.repoRoot, 'workspace', projectId, 'artifacts');
      const brief = await readFile(await assertSafePath(dir, 'brief/scope-brief.md'), 'utf8').catch(() => '范围书读取失败，请勿批准。');
      const questions = await readFile(await assertSafePath(dir, 'brief/questions.json'), 'utf8')
        .then((file) => JSON.parse(file) as Array<{ id: string; question: string; options: Array<{ key: string; label: string }>; default_option: string }>).catch(() => null);
      if (!questions) return `项目 ${projectId} 范围书或澄清题读取失败，请勿批准。`;
      const questionText = questions.map((item) => `${item.id} ${item.question}\n${item.options.map((option) => `  ${option.key}. ${option.label}`).join('\n')}\n推荐：${item.default_option}`).join('\n\n');
      const example = questions.length ? ` /approve ${questions.map((item) => `${item.id}=${item.default_option}`).join(',')}` : ' /approve';
      return `项目 ${projectId} 的范围书已由工作流发布，现等待负责人确认。\n\n范围摘录：\n${brief.slice(0, 800)}${brief.length > 800 ? '\n…' : ''}\n\n${questionText ? `需要逐题选择：\n${questionText}\n\n` : ''}确认请 @Bot${example}；打回请 @Bot /reject。`;
    }
    if (project.status === 'done') {
      if (project.pack_id === 'mvp-fullstack-crew') {
        const binding = options.db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
          .get(projectId, 'delivery_handbook') as { feishu_doc_id: string } | undefined;
        if (!binding?.feishu_doc_id) return `项目 ${projectId} 已归档，但缺少云文档绑定；请人工排查。`;
        const url = `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${binding.feishu_doc_id}`;
        return `项目 ${projectId} 经负责人最终验收完成。五角色交付产物、无网沙箱测试与独立审计均已入库；唯一飞书交付文档：${url}。累计费用 $${project.spent_usd.toFixed(4)}。`;
      }
      const evidence = options.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')='design_contract'").get(projectId) as { n: number };
      if (evidence.n < 2) return `项目 ${projectId} 虽标为完成，但缺少架构师真实工具回执；需要人工排查。`;
      const dir = path.join(options.runner.repoRoot, 'workspace', projectId, 'artifacts');
      const spec = await readFile(await assertSafePath(dir, 'specs/system-contract.md'), 'utf8').catch(() => '契约文件读取失败。');
      return `项目 ${projectId} 的范围确认与架构契约已完成，两个角色均有真实工具回执、文件和工作流书签。本切片未执行研发、审计或飞书文档交付。\n\n架构契约摘录：\n${spec.slice(0, 900)}${spec.length > 900 ? '\n…' : ''}`;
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
    const reply = projectReplyOptions(options.db, chatId, projectId);
    const prior = active.get(projectId) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(async () => {
      let cursor = (options.db.raw.prepare('SELECT coalesce(max(seq),0) AS seq FROM project_events WHERE project_id=?').get(projectId) as { seq: number }).seq;
      let progressQueue = Promise.resolve();
      const sendProgress = () => {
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
      try { await options.runner.resume(projectId); }
      finally { clearInterval(timer); await sendProgress(); }
      if (options.db.getProject(projectId)?.status === 'stopped') return;
      await channel.send(chatId, { text: await projectStatusText(projectId) }, reply);
    }).catch(async (error: unknown) => {
      const project = options.db.getProject(projectId);
      if (project?.status === 'stopped') return;
      console.error('CrewOS workflow failed:', error instanceof Error ? error.message : String(error));
      const text = project?.status === 'failed' ? await projectStatusText(projectId) : `项目 ${projectId} 的工作流未能继续：${error instanceof Error ? error.message : String(error)}`;
      try { await channel.send(chatId, { text }, reply); }
      catch (sendError) { console.error('CrewOS failure reply failed:', sendError); }
    }).finally(() => { if (active.get(projectId) === task) active.delete(projectId); });
    active.set(projectId, task);
  };
  channel.on('message', async (message) => {
    if (stopping) return;
    const inbound = fromLarkMessage(message, options.domain);
    if (!inbound) {
      console.warn('CrewOS dropped an event without union_id; check the test app identity permissions.');
      return; // Never authorize with senderId's open_id fallback.
    }
    const result = ingestBusinessMessage(options.db, options.lanes, options.ingress, inbound);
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
  });
  await channel.connect();
  for (const chatId of options.ingress.allowedGroupChats) {
    for (const project of options.db.listActiveProjects(chatId)) {
      if (project.pack_id === options.ingress.pack.manifest.id && project.pack_hash === options.ingress.packHash && project.status === 'queued') {
        schedule(project.id, project.feishu_chat_id);
      }
    }
  }
  return { disconnect: async () => {
    if (stopping) return;
    stopping = true;
    await Promise.allSettled([...active.values()]);
    await channel.disconnect();
  } };
}
