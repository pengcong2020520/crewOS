import { createLarkChannel, Domain, type NormalizedMessage } from '@larksuiteoapi/node-sdk';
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
}
export interface BusinessChannelConnection { disconnect(): Promise<void> }

// The official SDK owns WS handshake, event verification, normalization and
// its in-memory duplicate filter. SQLite remains the durable idempotency layer.
export async function connectBusinessChannel(options: BusinessChannelOptions): Promise<BusinessChannelConnection> {
  const active = new Map<string, Promise<void>>();
  let stopping = false;
  const projectStatusText = async (projectId: string): Promise<string> => {
    const project = options.db.getProject(projectId);
    if (!project) return '项目不存在。';
    if (project.status === 'waiting_gate') {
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
      const evidence = options.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.nodeId')='design_contract'").get(projectId) as { n: number };
      if (evidence.n < 2) return `项目 ${projectId} 虽标为完成，但缺少架构师真实工具回执；需要人工排查。`;
      const dir = path.join(options.runner.repoRoot, 'workspace', projectId, 'artifacts');
      const spec = await readFile(await assertSafePath(dir, 'specs/system-contract.md'), 'utf8').catch(() => '契约文件读取失败。');
      return `项目 ${projectId} 的范围确认与架构契约已完成，两个角色均有真实工具回执、文件和工作流书签。本切片未执行研发、审计或飞书文档交付。\n\n架构契约摘录：\n${spec.slice(0, 900)}${spec.length > 900 ? '\n…' : ''}`;
    }
    if (project.status === 'budget_paused') return `项目 ${projectId} 因预算熔断暂停，未发布本步产物；/budget 可查看已登记费用。`;
    if (project.status === 'failed') return `项目 ${projectId} 在节点 ${project.current_node_id} 执行失败：${project.error_message ?? '未知原因'}。未将失败节点标为完成。负责人可 @Bot /retry ${projectId}。`;
    if (project.status === 'stopped') return `项目 ${projectId} 已停止。`;
    return `项目 ${projectId} 当前状态 ${project.status}，节点 ${project.current_node_id}。`;
  };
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
  const schedule = (projectId: string, chatId: string, replyTo?: string) => {
    const prior = active.get(projectId) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(async () => {
      await options.runner.resume(projectId);
      await channel.send(chatId, { text: await projectStatusText(projectId) }, replyTo ? { replyTo, replyInThread: true } : undefined);
    }).catch(async (error: unknown) => {
      console.error('CrewOS workflow failed:', error instanceof Error ? error.message : String(error));
      const project = options.db.getProject(projectId);
      const text = project?.status === 'failed' ? await projectStatusText(projectId) : `项目 ${projectId} 的工作流未能继续：${error instanceof Error ? error.message : String(error)}`;
      try { await channel.send(chatId, { text }, replyTo ? { replyTo, replyInThread: true } : undefined); }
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
      await channel.send(message.chatId, { text: result.text }, message.rootId ? { replyTo: message.messageId, replyInThread: true } : undefined);
      if (result.resumeProjectId) schedule(result.resumeProjectId, message.chatId, message.rootId ? message.messageId : undefined);
    } else if (result.kind === 'project' && result.shouldReply) {
      schedule(result.project.id, message.chatId, result.inThread ? message.messageId : undefined);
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
