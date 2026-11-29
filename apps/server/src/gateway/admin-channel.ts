import { createLarkChannel, Domain, type CardActionEvent, type LarkChannel, type NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { CrewDb } from '../store/db.js';
import { authorizeAdminCard, authorizeAdminMessage, type AdminPolicy } from './admin-policy.js';
import { CrewForge, forgeLabel, type ForgeActor, type ForgeReviewEvidence, type ForgeSession } from '../ops/crew-forge.js';

interface AlertRow { fingerprint: string; severity: string; pack_id: string | null; sample_project_id: string | null;
  failed_node_id: string | null; occurrence_count: number; window_start_at: string; notify_card_id: string | null;
  heal_status: string; proposed_patch_json: string | null }
export interface AdminChannelOptions {
  appId: string; appSecret: string; domain: 'feishu' | 'lark'; db: CrewDb; forge: CrewForge;
  policy: AdminPolicy; notifyChatId: string; channelFactory?: typeof createLarkChannel;
}
export interface AdminChannelConnection { stopAccepting(): void; closeTransport(): Promise<void> }

export function renderIncidentCard(row: AlertRow): object {
  const summary = `故障 ${row.fingerprint} · ${row.severity}\n团队包：${row.pack_id ?? '未知'}\n节点：${row.failed_node_id ?? '未知'}\n10 分钟窗口内 ${row.occurrence_count} 次`;
  return { schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: '🛠️ CrewOS · 聚合告警' },
      template: row.severity === 'P0' ? 'red' : row.severity === 'P1' ? 'orange' : 'blue' },
    body: { elements: [
      { tag: 'markdown', content: summary },
      { tag: 'markdown', content: row.heal_status === 'patch_ready'
        ? '本体补丁待管理员核对；当前版本不会直接覆盖运行中团队包。'
        : '黑匣子已保存在本机，诊断与补丁仍待受控评测。' },
    ] },
  };
}

export function renderForgeStartCard(label: string, packId: string, goal: string): object {
  const safe = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return { schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: '🧰 CrewForge · 第 1 步：拆解' }, template: 'blue' },
    body: { elements: [
      { tag: 'markdown', content: `团队：${safe(packId)}\n目标：${safe(goal.slice(0, 500))}` },
      { tag: 'markdown', content: `会话：${safe(label)}\n接下来应形成角色、Skill、Workflow、Wiki 与来源版本的拆解清单。` },
    ] },
  };
}

export function renderForgeStageCard(session: ForgeSession): object {
  const stage = {
    deconstruct: ['第 1 步：拆解', '确认来源版本、角色职责、Skill、Workflow、Wiki 和环境能力契约。'],
    scaffold: ['第 2 步：搭建', '在该会话创建草稿，只在团队包目录内写入资产；完成静态检查后才能试跑。'],
    trial: ['第 3 步：试跑', '运行真实模型的包感知评测，至少五题全绿并绑定当前包哈希。'],
    review: ['第 4 步：定型', '核对资产差异、环境契约、评测和费用证据后再确认发布。'],
    publishing: ['发布中', '正在按会话固定路径核验并签发正式包。'],
    published: ['已定型', '正式包已写入，发布审计已提交。'],
    publish_failed: ['发布失败', '检查失败证据并恢复，不能重复签发不同内容。'],
  }[session.stage];
  return { schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: `🧰 CrewForge · ${stage[0]}` }, template: 'blue' },
    body: { elements: [
      { tag: 'markdown', content: `${forgeLabel(session)}｜${session.pack_id}` },
      { tag: 'markdown', content: stage[1] },
      { tag: 'markdown', content: '当前为离线步骤引导；在线搭建与审批按钮尚未启用。' },
    ] },
  };
}

export function renderForgeReviewCard(evidence: ForgeReviewEvidence): object {
  const safe = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('`', '\\`');
  const cost = evidence.evaluation.costUsd === null ? '未由评测报告提供' : `$${evidence.evaluation.costUsd.toFixed(4)}`;
  const edits = evidence.changes.slice(-8).map((change) =>
    `${safe(change.relativePath)}：${safe(change.beforeSha256?.slice(0, 12) ?? '新建')} → ${safe(change.afterSha256?.slice(0, 12) ?? '删除')}\n${safe(change.diff.slice(0, 1200))}`);
  return { schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: '🧰 CrewForge · 第 4 步：定型核对' }, template: 'orange' },
    body: { elements: [
      { tag: 'markdown', content: `${safe(evidence.label)}｜${safe(evidence.packId)}\n包哈希：${evidence.packHash}` },
      { tag: 'markdown', content: `评测：${evidence.evaluation.passed}/${evidence.evaluation.total}，provider：${safe(evidence.evaluation.providerId)}，费用：${cost}\n报告哈希：${evidence.evaluation.reportSha256}` },
      { tag: 'markdown', content: `环境契约：${safe(JSON.stringify(evidence.environmentContract).slice(0, 3000))}` },
      { tag: 'markdown', content: `初始文件 ${evidence.initialFiles.length} 项；后续修改 ${evidence.changes.length} 次。\n${edits.join('\n\n').slice(0, 9000) || '此会话无逐文件修改记录。'}` },
      { tag: 'markdown', content: '当前为离线核对材料；在线审批按钮尚未启用。' },
    ] },
  };
}

export class AdminIncidentPump {
  constructor(private readonly db: CrewDb, private readonly channel: Pick<LarkChannel, 'send' | 'updateCard'>,
    private readonly notifyChatId: string) {}

  async tick(): Promise<number> {
    const rows = this.db.raw.prepare(`SELECT fingerprint,severity,pack_id,sample_project_id,failed_node_id,
      occurrence_count,window_start_at,notify_card_id,heal_status,proposed_patch_json
      FROM incident_alerts WHERE heal_status IN ('open','patch_ready','approved_pending_release')
      ORDER BY updated_at LIMIT 50`).all() as unknown as AlertRow[];
    let delivered = 0;
    for (const row of rows) {
      const dedupKey = `admin-incident:${row.fingerprint}:${row.window_start_at}:${row.occurrence_count}:${row.heal_status}`;
      if (this.db.raw.prepare('SELECT 1 FROM admin_action_receipts WHERE idempotency_key=?').get(dedupKey)) continue;
      const cardId = row.notify_card_id?.startsWith('local:') ? undefined : row.notify_card_id ?? undefined;
      const card = renderIncidentCard(row);
      const messageId = cardId ? (await this.channel.updateCard(cardId, card), cardId)
        : (await this.channel.send(this.notifyChatId, { card })).messageId;
      this.db.transaction(() => {
        this.db.raw.prepare('UPDATE incident_alerts SET notify_card_id=? WHERE fingerprint=? AND window_start_at=?')
          .run(messageId, row.fingerprint, row.window_start_at);
        this.db.raw.prepare(`INSERT OR IGNORE INTO admin_action_receipts
          (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
          .run(dedupKey, 'crewos', this.notifyChatId, 'incident_notice', JSON.stringify({ messageId }), new Date().toISOString());
      });
      delivered++;
    }
    return delivered;
  }
}

export async function connectAdminChannel(options: AdminChannelOptions): Promise<AdminChannelConnection> {
  if (!options.policy.unionIds.size || !options.notifyChatId || !options.policy.opsChatIds.has(options.notifyChatId)
    || !options.appId || !options.appSecret) {
    throw new Error('ADMIN_CHANNEL_CONFIG_INVALID');
  }
  const channel = (options.channelFactory ?? createLarkChannel)({
    appId: options.appId, appSecret: options.appSecret,
    domain: options.domain === 'feishu' ? Domain.Feishu : Domain.Lark,
    includeRawEvent: true,
    policy: { groupAllowlist: [...options.policy.opsChatIds], dmMode: 'open', requireMention: false, respondToMentionAll: false },
  });
  const pump = new AdminIncidentPump(options.db, channel, options.notifyChatId);
  let stopping = false;
  channel.on('message', async (message: NormalizedMessage) => {
    if (stopping) return;
    const identity = authorizeAdminMessage(message, options.policy);
    if (!identity) return;
    const text = message.content.trim();
    const actor: ForgeActor = { unionId: identity.unionId, chatId: identity.chatId };
    try {
      const match = text.match(/^\/forge\s+new\s+([a-z][a-z0-9-]*)\s+([\s\S]+)$/i);
      if (match) {
        const session = options.forge.start(actor, match[1]!, match[2]!, `${options.appId}:message:${identity.messageId}`);
        await channel.send(identity.chatId, { card: renderForgeStartCard(forgeLabel(session), session.pack_id, session.goal) },
          { replyTo: identity.messageId, replyInThread: message.chatType === 'group' });
        return;
      }
      const status = text.match(/^\/forge\s+status\s+(F-\d{4,}|[a-f0-9-]{36})$/i);
      if (status) {
        const session = options.forge.get(status[1]!, actor);
        const card = session.stage === 'review'
          ? renderForgeReviewCard(await options.forge.reviewEvidence(session.id, actor))
          : renderForgeStageCard(session);
        await channel.send(identity.chatId, { card },
          { replyTo: identity.messageId, replyInThread: message.chatType === 'group' });
        return;
      }
      await channel.send(identity.chatId, { text: '管家命令：/forge new <pack-id> <目标>；/forge status <会话ID>。后续搭建、评测与发布需等待独立能力接线。' },
        { replyTo: identity.messageId, replyInThread: message.chatType === 'group' });
    } catch (error) {
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]+/.test(error.message) ? error.message.match(/^[A-Z][A-Z0-9_]+/)![0] : 'ADMIN_ACTION_FAILED';
      await channel.send(identity.chatId, { text: `管家操作未完成：${code}。` },
        { replyTo: identity.messageId, replyInThread: message.chatType === 'group' });
    }
  });
  channel.on('cardAction', async (event: CardActionEvent) => {
    // Callback union_id is not present in the SDK's normalized operator; never authorize by open_id.
    if (stopping || !authorizeAdminCard(event, options.policy, event.chatId)) return;
    // A-01/A-04 mutating callbacks remain disabled until signed eval and immutable pack publication are wired.
  });
  await channel.connect();
  try { await pump.tick(); }
  catch (error) { console.error('CrewOS admin incident delivery failed:', error instanceof Error ? error.message : String(error)); }
  const timer = setInterval(() => { if (!stopping) void pump.tick().catch((error) => {
    console.error('CrewOS admin incident delivery failed:', error instanceof Error ? error.message : String(error));
  }); }, 5000);
  timer.unref();
  return { stopAccepting: () => { stopping = true; clearInterval(timer); }, closeTransport: async () => {
    stopping = true; clearInterval(timer); await channel.disconnect();
  } };
}
