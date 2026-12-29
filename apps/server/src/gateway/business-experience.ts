import { createHash, randomUUID } from 'node:crypto';
import type { CardActionEvent, LarkChannel } from '@larksuiteoapi/node-sdk';
import type { CrewDb, ProjectRow } from '../store/db.js';
import type { PackRuntimeRegistry } from '../engine/pack-runtime-registry.js';
import type { WorkflowRunner } from '../engine/workflow.js';
import { budgetNotice } from '../engine/budget-state.js';
import { projectAttention } from '../engine/project-attention.js';
import type { InboundGroupMessage } from './feishu-ingress.js';
import { BusinessActions, type BusinessControlResult } from './business-actions.js';
import { renderBusinessHelpCard, renderChannelConfigCard, renderProjectSummaryCard } from './business-cards.js';
import { readUnsettledRuntimeBilling } from '../web/project-billing.js';
import { loadRoleVisual } from './feishu-gate-cards.js';
import type { ConsoleActor, ConsoleCommand, ConsoleSessions } from '../web/console-sessions.js';

type Transport = Pick<LarkChannel, 'send' | 'updateCard'> & Partial<Pick<LarkChannel, 'rawClient'>>;
interface ConfigCard { token: string; chat_id: string; actor_union_id: string; message_id: string | null;
  config_hash: string; version: number; state: string; created_at: string }
interface Summary { project_id: string; token: string; send_uuid: string; message_id: string | null;
  render_hash: string | null; project_status: string; node_id: string; pack_hash: string; created_at: string }
const cents = (input: unknown): number => {
  if (typeof input !== 'string' || !/^\d{1,2}(?:\.\d{1,2})?$/.test(input)) throw new Error('CHANNEL_CONFIG_INVALID');
  return Math.round(Number(input) * 100);
};

export class BusinessExperience {
  private readonly updates = new Map<string, Promise<void>>();
  constructor(private readonly db: CrewDb, readonly actions: BusinessActions,
    private readonly runtimes: PackRuntimeRegistry<WorkflowRunner>, private readonly sessions?: ConsoleSessions) {
    db.raw.exec(`CREATE TABLE IF NOT EXISTS business_config_cards (
      token TEXT PRIMARY KEY,request_message_id TEXT UNIQUE NOT NULL,chat_id TEXT NOT NULL,actor_union_id TEXT NOT NULL,
      message_id TEXT,config_hash TEXT NOT NULL,version INTEGER NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS business_project_summaries (
      project_id TEXT PRIMARY KEY REFERENCES projects(id),token TEXT NOT NULL,send_uuid TEXT NOT NULL,message_id TEXT,
      render_hash TEXT,project_status TEXT NOT NULL,node_id TEXT NOT NULL,pack_hash TEXT NOT NULL,created_at TEXT NOT NULL);`);
    db.raw.exec(`CREATE TABLE IF NOT EXISTS business_group_reply_links (
      message_id TEXT PRIMARY KEY,request_message_id TEXT NOT NULL,chat_id TEXT NOT NULL,actor_union_id TEXT NOT NULL,created_at TEXT NOT NULL);`);
    const columns = db.raw.prepare('PRAGMA table_info(business_config_cards)').all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'close_state')) db.raw.exec("ALTER TABLE business_config_cards ADD COLUMN close_state TEXT NOT NULL DEFAULT 'pending'");
  }
  rememberGroupReply(chatId: string, actorUnionId: string, requestId: string, replyId: string): void {
    this.db.raw.prepare(`INSERT OR IGNORE INTO business_group_reply_links
      (message_id,request_message_id,chat_id,actor_union_id,created_at) VALUES(?,?,?,?,?)`)
      .run(replyId, requestId, chatId, actorUnionId, new Date().toISOString());
  }
  isOwnGroupReply(chatId: string, actorUnionId: string, messageId: string | undefined): boolean {
    return Boolean(messageId && this.db.raw.prepare(`SELECT 1 FROM business_group_reply_links
      WHERE chat_id=? AND actor_union_id=? AND (message_id=? OR request_message_id=?) LIMIT 1`)
      .get(chatId, actorUnionId, messageId, messageId));
  }
  private async closeConfigCard(row: ConfigCard, channel: Transport): Promise<boolean> {
    if (!row.message_id) return false;
    try {
      await channel.updateCard(row.message_id, { schema: '2.0', header: {
        title: { tag: 'plain_text', content: '本群设置 · 已保存' }, template: 'green' }, body: { elements: [
        { tag: 'markdown', content: '新项目将使用更新后的团队与默认预算。已有项目继续按原版本和原额度执行。' }] } });
      this.db.raw.prepare("UPDATE business_config_cards SET close_state='applied' WHERE token=? AND state='used'").run(row.token);
      return true;
    } catch { return false; }
  }
  async reconcile(channel: Transport): Promise<void> {
    await this.actions.recoverPendingConfigurations();
    this.db.raw.prepare(`UPDATE business_config_cards SET state='used' WHERE state='open' AND EXISTS (
      SELECT 1 FROM business_action_receipts r WHERE r.request_id='card:' || business_config_cards.token
      AND r.actor_union_id=business_config_cards.actor_union_id AND r.chat_id=business_config_cards.chat_id
      AND r.state='complete' AND json_extract(r.result_json,'$.ok')=1)`).run();
    const cards = this.db.raw.prepare("SELECT * FROM business_config_cards WHERE state='used' AND close_state!='applied' ORDER BY created_at LIMIT 100")
      .all() as unknown as ConfigCard[];
    for (const row of cards) {
      try { this.actions.configuration.snapshot(row.chat_id); await this.closeConfigCard(row, channel); }
      catch { /* A removed channel is no longer eligible for remote operations. */ }
    }
    const summaries = this.db.raw.prepare(`SELECT s.project_id FROM business_project_summaries s
      JOIN projects p ON p.id=s.project_id WHERE p.status NOT IN ('stopped','done')
      OR s.project_id IN (SELECT project_id FROM business_project_summaries ORDER BY created_at DESC LIMIT 100)`)
      .all() as Array<{ project_id: string }>;
    for (const row of summaries) {
      const project = this.db.getProject(row.project_id);
      try { if (project) { this.actions.configuration.snapshot(project.feishu_chat_id); await this.sync(project.id, channel); } }
      catch { /* A later event can retry the same durable summary, never create another. */ }
    }
  }
  hasPendingConfiguration(): boolean {
    const rows = this.db.raw.prepare(`SELECT chat_id FROM business_config_cards WHERE state='used' AND close_state!='applied'
      UNION SELECT chat_id FROM business_action_receipts WHERE state='pending' AND command_json IS NOT NULL`)
      .all() as Array<{ chat_id: string }>;
    return rows.some(row => {
      try { this.actions.configuration.snapshot(row.chat_id); return true; }
      catch { return false; }
    });
  }
  pendingSummaryIds(): string[] {
    return (this.db.raw.prepare(`SELECT s.project_id,p.feishu_chat_id FROM business_project_summaries s
      JOIN projects p ON p.id=s.project_id WHERE s.render_hash IS NULL OR s.render_hash='sending'
      OR s.project_status!=p.status OR s.node_id!=p.current_node_id`)
      .all() as Array<{ project_id: string; feishu_chat_id: string }>).flatMap(row => {
        try { this.actions.configuration.snapshot(row.feishu_chat_id); return [row.project_id]; }
        catch { return []; }
      });
  }
  projectRootForMessage(chatId: string, messageId: string): string | undefined {
    const row = this.db.raw.prepare(`SELECT p.feishu_root_id FROM business_project_summaries s
      JOIN projects p ON p.id=s.project_id WHERE s.message_id=? AND p.feishu_chat_id=?`).get(messageId, chatId) as
      { feishu_root_id: string } | undefined;
    return row?.feishu_root_id;
  }
  async command(message: InboundGroupMessage, channel: Transport): Promise<boolean> {
    const text = message.text.trim();
    if (/^\/help\s*$/i.test(text)) {
      await channel.send(message.chatId, { card: renderBusinessHelpCard({ configured: true }) });
      return true;
    }
    const pair = /^\/console\s+([A-F0-9]{12})\s*$/i.exec(text);
    if (pair) {
      const accepted = this.sessions?.authorize(pair[1]!, { actorUnionId: message.senderUnionId, chatId: message.chatId });
      await channel.send(message.chatId, { text: accepted ? '浏览器已授权，可管理你有权限的本群项目。请回到指挥台。'
        : '配对码已失效或指挥台未开启，请在本机指挥台重新获取。' });
      return true;
    }
    if (/^\/preview(?:\s|$)/i.test(text)) {
      const command = /^\/preview\s+stop(?:\s+(P-\d{1,12}|[a-f0-9-]{36}))?\s*$/i.exec(text);
      const root = message.rootId || message.replyToMessageId;
      const threadProject = root ? this.db.getProjectByThread(message.chatId, root) : undefined;
      const project = command?.[1] ? this.db.resolveProjectRef(command[1]) : threadProject;
      if (!command || !project || project.feishu_chat_id !== message.chatId || (threadProject && threadProject.id !== project.id)) {
        await channel.send(message.chatId, { text: '在项目话题发送 /preview stop，或在群主屏发送 /preview stop P-0001。只会停止指定预览，项目完成状态保留。' });
        return true;
      }
      const requestId = `preview-stop:${message.messageId}`;
      const previous = this.actions.previewStops.get(requestId);
      const lease = this.db.raw.prepare("SELECT lease_id FROM preview_leases WHERE project_id=? AND state IN ('booting','healthy') ORDER BY issued_at DESC LIMIT 1")
        .get(project.id) as { lease_id: string } | undefined;
      const leaseId = previous?.lease_id ?? lease?.lease_id;
      const result = leaseId ? await this.actions.execute({ actorUnionId: message.senderUnionId, chatId: message.chatId }, {
        action: 'preview_stop', projectId: project.id, leaseId, requestId,
      }) : { ok: false, message: '该项目当前没有可停止的预览。' };
      await channel.send(message.chatId, { text: result.message }, { replyTo: message.messageId, replyInThread: Boolean(threadProject) });
      return true;
    }
    if (!/^\/bind\s*$/i.test(text)) return false;
    const config = this.actions.configuration;
    if (!config.canConfigure(message.chatId, message.senderUnionId)) {
      await channel.send(message.chatId, { text: '本群设置由配置管理员维护。项目负责人仍可在项目中查看预算和处理审批。' });
      return true;
    }
    const existing = this.db.raw.prepare('SELECT 1 FROM business_config_cards WHERE request_message_id=?').get(message.messageId);
    if (existing) return true;
    const snapshot = config.snapshot(message.chatId);
    const packs = await config.packs();
    const token = randomUUID();
    this.db.transaction(() => {
      this.db.raw.prepare("UPDATE business_config_cards SET state='superseded' WHERE chat_id=? AND actor_union_id=? AND state IN ('sending','open')")
        .run(message.chatId, message.senderUnionId);
      this.db.raw.prepare(`INSERT INTO business_config_cards
        (token,request_message_id,chat_id,actor_union_id,config_hash,version,state,created_at) VALUES(?,?,?,?,?,?,'sending',?)`)
        .run(token, message.messageId, message.chatId, message.senderUnionId, snapshot.configHash, snapshot.version, new Date().toISOString());
    });
    const card = renderChannelConfigCard({ chatName: snapshot.name, packs, current: { packId: snapshot.defaultPackId,
      projectBudgetUsd: snapshot.projectBudgetUsd, stepBudgetUsd: snapshot.stepBudgetUsd, context: snapshot.context }, token, version: snapshot.version });
    const sent = await channel.send(message.chatId, { card });
    this.db.raw.prepare("UPDATE business_config_cards SET message_id=?,state='open' WHERE token=? AND state='sending'").run(sent.messageId, token);
    return true;
  }
  async callback(event: CardActionEvent, actorUnionId: string, channel: Transport,
    onResult?: (projectId: string, result: BusinessControlResult, operation: string) => void): Promise<BusinessControlResult | undefined> {
    const value = event.action.value as Record<string, unknown> | undefined;
    if (!value || (value.action !== 'crewos_channel_config' && value.action !== 'crewos_project_control')) return undefined;
    if (typeof value.token !== 'string') return { ok: false, message: '卡片已失效，请重新打开。' };
    if (value.action === 'crewos_channel_config') {
      const row = this.db.raw.prepare('SELECT * FROM business_config_cards WHERE token=?').get(value.token) as ConfigCard | undefined;
      const issued = row ? Date.parse(row.created_at) : NaN;
      if (!row || row.chat_id !== event.chatId || row.actor_union_id !== actorUnionId || row.message_id !== event.messageId
        || row.version !== value.version || !Number.isFinite(issued) || issued > Date.now() || Date.now() - issued > 86_400_000) {
        return { ok: false, message: '这张设置卡不属于当前操作，请重新发送 /bind。' };
      }
      if (row.state === 'used') {
        const closed = await this.closeConfigCard(row, channel);
        return { ok: true, message: closed ? '这条配置已处理。' : '设置已保存，卡片显示稍后同步。' };
      }
      if (row.state !== 'open') return { ok: false, message: '设置卡已更新，请使用最新一张。' };
      const raw = event.raw as { action?: { form_value?: Record<string, unknown> } } | undefined;
      const form = raw?.action?.form_value;
      if (!form || typeof form.pack_id !== 'string' || typeof form.channel_context !== 'string') {
        return { ok: false, message: '未收到完整设置，请重新发送 /bind 后填写。' };
      }
      let command: ConsoleCommand;
      try { command = { action: 'channel_config', requestId: `card:${row.token}`, defaultPackId: form.pack_id,
        defaultBudgetCents: cents(form.project_budget), stepBudgetCents: cents(form.step_budget),
        context: form.channel_context, expectedConfigHash: row.config_hash }; }
      catch { return { ok: false, message: '预算请填写有效美元金额，例如 2.00；单步额度不能超过总额。请重新发送 /bind，在新卡中填写。' }; }
      const result = await this.actions.execute({ actorUnionId, chatId: event.chatId }, command);
      if (result.ok) {
        this.db.raw.prepare("UPDATE business_config_cards SET state='used' WHERE token=? AND state='open'").run(row.token);
        if (!await this.closeConfigCard(row, channel)) result.message = '设置已保存，卡片显示稍后同步。';
      } else if (!result.message.includes('/bind')) {
        result.message += ' 请重新发送 /bind，在新卡中填写。';
      }
      return result;
    }
    const summary = this.db.raw.prepare('SELECT * FROM business_project_summaries WHERE token=? AND message_id=?')
      .get(value.token, event.messageId) as Summary | undefined;
    const project = summary && this.db.getProject(summary.project_id);
    if (!summary || !project || project.feishu_chat_id !== event.chatId || project.pack_hash !== summary.pack_hash
      || project.status !== summary.project_status || project.current_node_id !== summary.node_id) {
      return { ok: false, message: '项目状态已变化，请查看最新摘要。' };
    }
    if (!['status', 'budget', 'stop', 'retry'].includes(String(value.operation))) return { ok: false, message: '此操作不可用。' };
    const result = await this.actions.execute({ actorUnionId, chatId: event.chatId }, {
      action: value.operation as 'status' | 'budget' | 'stop' | 'retry', projectId: project.id,
      requestId: `card:${summary.token}:${String(value.operation)}:${actorUnionId}` });
    // SDK 1.77.0 deduplicates the same message/operator/action for hours.
    // Re-arm read buttons on the same card after each successful query.
    if (result.ok && (value.operation === 'status' || value.operation === 'budget')) {
      this.db.raw.prepare('UPDATE business_project_summaries SET render_hash=NULL WHERE project_id=? AND token=? AND message_id=?')
        .run(project.id, summary.token, event.messageId);
    }
    onResult?.(project.id, result, String(value.operation));
    try { await this.sync(project.id, channel); }
    catch { result.message += ' 摘要显示稍后同步。'; }
    return result;
  }
  sync(projectId: string, channel: Transport): Promise<void> {
    const task = (this.updates.get(projectId) ?? Promise.resolve()).catch(() => {}).then(() => this.updateSummary(projectId, channel));
    this.updates.set(projectId, task);
    void task.finally(() => { if (this.updates.get(projectId) === task) this.updates.delete(projectId); }).catch(() => {});
    return task;
  }
  private async updateSummary(projectId: string, channel: Transport): Promise<void> {
    const project = this.db.getProject(projectId);
    if (!project) return;
    this.actions.configuration.snapshot(project.feishu_chat_id);
    const { pack } = await this.runtimes.forProject(projectId);
    const node = pack.workflow.nodes.find(item => item.id === project.current_node_id);
    const roleName = node?.role ? (await loadRoleVisual(pack, node.role)).name : undefined;
    const labels: Record<string, string> = { queued: '排队中', running: '执行中', waiting_gate: '等待负责人确认',
      budget_paused: '等待核对费用', failed: '需要处理', stopped: '已停止', done: '已完成' };
    const documents = this.db.raw.prepare('SELECT artifact_id,feishu_doc_id FROM feishu_doc_bindings WHERE project_id=? ORDER BY artifact_id')
      .all(project.id) as Array<{ artifact_id: string; feishu_doc_id: string }>;
    let row = this.db.raw.prepare('SELECT * FROM business_project_summaries WHERE project_id=?').get(projectId) as Summary | undefined;
    if (!row) {
      const token = randomUUID();
      this.db.raw.prepare(`INSERT OR IGNORE INTO business_project_summaries
        (project_id,token,send_uuid,project_status,node_id,pack_hash,created_at) VALUES(?,?,?,?,?,?,?)`)
        .run(project.id, token, randomUUID(), project.status, project.current_node_id, project.pack_hash, new Date().toISOString());
      row = this.db.raw.prepare('SELECT * FROM business_project_summaries WHERE project_id=?').get(projectId) as unknown as Summary;
    }
    const runtimeUnsettled = readUnsettledRuntimeBilling(this.db, project.id);
    const input = { code: this.db.projectCode(project.id), title: project.title, status: projectAttention(project, this.actions.lanes).status,
      stageLabel: node?.label ?? (node?.type === 'human_gate' ? '等待负责人确认' : roleName ? `${roleName}的当前任务` : labels[project.status] ?? '状态待核对'),
      roleName, spentUsd: project.spent_usd, budgetUsd: project.budget_limit_usd,
      runtimeUnsettled, budgetMessage: budgetNotice(this.db, project, runtimeUnsettled.attempts > 0).message,
      budgetWarning: Boolean(project.budget_warned_80),
      documents: documents.map(doc => ({ label: pack.manifest.artifacts.find(item => item.id === doc.artifact_id)?.path.split('/').at(-1) ?? '项目文档',
        url: `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${doc.feishu_doc_id}` })), token: row.token };
    let card = renderProjectSummaryCard(input);
    const digest = (value: object) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    if (row.render_hash === digest(card)) return;
    if (row.message_id) {
      const token = randomUUID();
      this.db.raw.prepare('UPDATE business_project_summaries SET token=?,project_status=?,node_id=?,pack_hash=?,render_hash=NULL WHERE project_id=?')
        .run(token, project.status, project.current_node_id, project.pack_hash, project.id);
      card = renderProjectSummaryCard({ ...input, token });
      await channel.updateCard(row.message_id, card);
    } else {
      let messageId: string;
      if (channel.rawClient) {
        const issued = Date.parse(row.created_at);
        if (!Number.isFinite(issued) || issued > Date.now() || Date.now() - issued > 86_400_000) {
          throw new Error('SUMMARY_SEND_RECONCILIATION_REQUIRED');
        }
        const response = await channel.rawClient.im.message.reply({ path: { message_id: project.feishu_root_id },
          data: { msg_type: 'interactive', content: JSON.stringify(card), reply_in_thread: false, uuid: row.send_uuid } });
        if ((response.code ?? 0) !== 0 || !response.data?.message_id) throw new Error('SUMMARY_SEND_UNCONFIRMED');
        messageId = response.data.message_id;
      } else {
        if (row.render_hash === 'sending') throw new Error('SUMMARY_SEND_RECONCILIATION_REQUIRED');
        this.db.raw.prepare("UPDATE business_project_summaries SET render_hash='sending' WHERE project_id=?").run(project.id);
        messageId = (await channel.send(project.feishu_chat_id, { card },
          { replyTo: project.feishu_root_id, replyInThread: false })).messageId;
      }
      this.db.raw.prepare('UPDATE business_project_summaries SET message_id=? WHERE project_id=?').run(messageId, project.id);
      // A UUID replay can return the original message with an older payload.
      // Confirm the current rendering before marking this revision applied.
      await channel.updateCard(messageId, card);
    }
    this.db.raw.prepare('UPDATE business_project_summaries SET render_hash=?,project_status=?,node_id=? WHERE project_id=?')
      .run(digest(card), project.status, project.current_node_id, project.id);
  }
}
