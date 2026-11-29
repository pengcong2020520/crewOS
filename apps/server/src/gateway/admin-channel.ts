import { createLarkChannel, Domain, type CardActionEvent, type LarkChannel, type NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { CrewDb } from '../store/db.js';
import { authorizeAdminCard, authorizeAdminMessage, type AdminPolicy } from './admin-policy.js';
import { CrewForge, forgeLabel, type ForgeActor } from '../ops/crew-forge.js';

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
        const stage = { deconstruct: '拆解', scaffold: '搭建', trial: '试跑', review: '待定型', publishing: '发布中', published: '已定型', publish_failed: '发布失败待排查' }[session.stage];
        await channel.send(identity.chatId, { text: `${forgeLabel(session)}｜${session.pack_id}：${stage}。` },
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
