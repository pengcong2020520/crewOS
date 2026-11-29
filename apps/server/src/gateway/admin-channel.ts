import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createLarkChannel, Domain, type CardActionEvent, type LarkChannel, type NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { CrewDb } from '../store/db.js';
import { authorizeAdminCard, authorizeAdminMessage, type AdminPolicy } from './admin-policy.js';
import { CrewForge, forgeLabel, type ForgeActor, type ForgeGoalProposal, type ForgeReviewEvidence, type ForgeSession } from '../ops/crew-forge.js';

const proposalTemplate: ForgeGoalProposal = {
  roles: [
    { id: 'coordinator', purpose: '收敛目标与分工', duty: 'coordinate', skills: ['scope-clarify'], wikiTopics: ['目标与范围'] },
    { id: 'builder', purpose: '完成核心产物', duty: 'produce', skills: ['build'], wikiTopics: ['实现约定'] },
    { id: 'auditor', purpose: '独立检查交付质量', duty: 'audit', skills: ['review'], wikiTopics: ['验收标准'] },
  ],
  workflow: { nodes: ['clarify_scope', 'build', 'approval', 'done'], humanGates: ['approval'] },
  environmentContract: { crewosCompat: '>=0.2.0', requiredModelCapabilities: { default: ['tool_use'] },
    requiredMcpTools: [], sandboxProfile: 'py-node-calc' },
};

function parseProposalDraft(raw: string): ForgeGoalProposal {
  if (Buffer.byteLength(raw) > 16_000) throw new Error('FORGE_PROPOSAL_INVALID');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('FORGE_PROPOSAL_INVALID'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'environmentContract,roles,workflow') {
    throw new Error('FORGE_PROPOSAL_INVALID');
  }
  return value as ForgeGoalProposal;
}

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
      { tag: 'markdown', content: `会话：${safe(label)}\n用 /forge template ${safe(label)} 获取角色、Skill、Workflow、Wiki 与环境契约的可编辑提案。` },
    ] },
  };
}

export function renderForgeStageCard(session: ForgeSession): object {
  const stage = {
    deconstruct: ['第 1 步：拆解', `用 /forge template ${forgeLabel(session)} 获取示例，编辑后以 /forge propose ${forgeLabel(session)} <JSON> 提交角色、Skill、Workflow、Wiki 与环境契约。`],
    scaffold: ['第 2 步：搭建', `用 /forge init ${forgeLabel(session)} 创建或确认草稿；/forge files、/forge show 查看文件与旧哈希；/forge put ${forgeLabel(session)} <路径> <旧SHA|new> 后换行输入完整内容，或用 /forge delete 删除；/forge ready 运行静态门禁。`],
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
      { tag: 'markdown', content: session.stage === 'deconstruct' || session.stage === 'scaffold'
        ? '当前使用管理员消息命令；真实模型试跑与审批发布仍需后续接线。'
        : session.stage === 'trial' ? '管理员入口尚无评测触发命令；需先取得签名的真实模型报告。'
          : session.stage === 'review' ? '线上审批回调尚未启用；请先核对本地评测与资产证据。'
            : '详情以本机会话审计为准。' },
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
  private inFlight?: Promise<number>;
  constructor(private readonly db: CrewDb, private readonly channel: Pick<LarkChannel, 'send' | 'updateCard'>,
    private readonly notifyChatId: string,
    private readonly sendWithUuid?: (chatId: string, card: object, uuid: string) => Promise<{ messageId: string }>,
    private readonly now: () => Date = () => new Date(),
    private readonly verifyRemoteCard?: (messageId: string, card: object) => Promise<boolean>) {}

  async tick(): Promise<number> {
    if (this.inFlight) return this.inFlight;
    const run = this.deliver();
    this.inFlight = run;
    try { return await run; }
    finally { if (this.inFlight === run) this.inFlight = undefined; }
  }

  unresolvedSends(): number {
    return (this.db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='incident_send_pending'")
      .get() as { n: number }).n;
  }

  async reconcilePendingSend(idempotencyKey: string, messageId: string): Promise<void> {
    const receipt = this.db.raw.prepare('SELECT action_kind,result_json,chat_id FROM admin_action_receipts WHERE idempotency_key=?')
      .get(idempotencyKey) as { action_kind: string; result_json: string; chat_id: string } | undefined;
    if (!receipt || receipt.action_kind !== 'incident_send_pending' || receipt.chat_id !== this.notifyChatId ||
      !messageId || !this.verifyRemoteCard) throw new Error('ADMIN_INCIDENT_RECONCILIATION_UNAVAILABLE');
    const pending = JSON.parse(receipt.result_json) as { fingerprint: string; windowStartAt: string; card: object };
    if (!await this.verifyRemoteCard(messageId, pending.card)) throw new Error('ADMIN_INCIDENT_REMOTE_MISMATCH');
    this.db.transaction(() => {
      const current = this.db.raw.prepare('SELECT action_kind FROM admin_action_receipts WHERE idempotency_key=?')
        .get(idempotencyKey) as { action_kind: string } | undefined;
      if (current?.action_kind !== 'incident_send_pending') throw new Error('ADMIN_INCIDENT_OUTBOX_CONFLICT');
      const alert = this.db.raw.prepare('SELECT notify_card_id FROM incident_alerts WHERE fingerprint=? AND window_start_at=?')
        .get(pending.fingerprint, pending.windowStartAt) as { notify_card_id: string | null } | undefined;
      if (!alert || (alert.notify_card_id && !alert.notify_card_id.startsWith('local:') &&
        alert.notify_card_id !== messageId)) throw new Error('ADMIN_INCIDENT_OUTBOX_CONFLICT');
      this.db.raw.prepare('UPDATE incident_alerts SET notify_card_id=? WHERE fingerprint=? AND window_start_at=?')
        .run(messageId, pending.fingerprint, pending.windowStartAt);
      this.db.raw.prepare("UPDATE admin_action_receipts SET action_kind='incident_notice',result_json=? WHERE idempotency_key=?")
        .run(JSON.stringify({ messageId }), idempotencyKey);
    });
  }

  private async recoverPendingSends(): Promise<number> {
    if (!this.sendWithUuid) return 0;
    const rows = this.db.raw.prepare("SELECT idempotency_key,result_json,created_at FROM admin_action_receipts WHERE action_kind='incident_send_pending' ORDER BY created_at LIMIT 50")
      .all() as Array<{ idempotency_key: string; result_json: string; created_at: string }>;
    let delivered = 0;
    for (const row of rows) {
      const age = this.now().getTime() - Date.parse(row.created_at);
      if (!Number.isFinite(age) || age < 0 || age > 55 * 60_000) continue;
      const pending = JSON.parse(row.result_json) as { fingerprint: string; windowStartAt: string; cardId: null;
        card: object; uuid: string };
      if (pending.cardId !== null || !pending.card || !pending.uuid) throw new Error('ADMIN_INCIDENT_OUTBOX_CONFLICT');
      const messageId = (await this.sendWithUuid(this.notifyChatId, pending.card, pending.uuid)).messageId;
      this.db.transaction(() => {
        const receipt = this.db.raw.prepare('SELECT action_kind FROM admin_action_receipts WHERE idempotency_key=?')
          .get(row.idempotency_key) as { action_kind: string } | undefined;
        if (receipt?.action_kind !== 'incident_send_pending') throw new Error('ADMIN_INCIDENT_OUTBOX_CONFLICT');
        const alert = this.db.raw.prepare('UPDATE incident_alerts SET notify_card_id=? WHERE fingerprint=? AND window_start_at=?')
          .run(messageId, pending.fingerprint, pending.windowStartAt);
        if (!alert.changes) throw new Error('ADMIN_INCIDENT_ALERT_MISSING');
        this.db.raw.prepare("UPDATE admin_action_receipts SET action_kind='incident_notice',result_json=? WHERE idempotency_key=?")
          .run(JSON.stringify({ messageId }), row.idempotency_key);
      });
      delivered++;
    }
    return delivered;
  }

  private async deliver(): Promise<number> {
    let delivered = await this.recoverPendingSends();
    const rows = this.db.raw.prepare(`SELECT fingerprint,severity,pack_id,sample_project_id,failed_node_id,
      occurrence_count,window_start_at,notify_card_id,heal_status,proposed_patch_json
      FROM incident_alerts WHERE heal_status IN ('open','patch_ready','approved_pending_release')
      ORDER BY updated_at LIMIT 50`).all() as unknown as AlertRow[];
    for (const row of rows) {
      const dedupKey = `admin-incident:${row.fingerprint}:${row.window_start_at}:${row.occurrence_count}:${row.heal_status}`;
      const cardId = row.notify_card_id?.startsWith('local:') ? undefined : row.notify_card_id ?? undefined;
      const receipt = this.db.raw.prepare('SELECT action_kind,result_json FROM admin_action_receipts WHERE idempotency_key=?')
        .get(dedupKey) as { action_kind: string; result_json: string } | undefined;
      if (receipt?.action_kind === 'incident_notice') continue;
      // Feishu's create UUID deduplicates within one hour. A lost first-send
      // response is retried only inside a conservative 55-minute window.
      if (receipt?.action_kind === 'incident_send_pending') continue;
      if (receipt && receipt.action_kind !== 'incident_update_pending') {
        throw new Error('ADMIN_INCIDENT_OUTBOX_CONFLICT');
      }
      const pending = receipt ? JSON.parse(receipt.result_json) as { cardId: string | null; card: object; uuid: string }
        : { fingerprint: row.fingerprint, windowStartAt: row.window_start_at,
          cardId: cardId ?? null, occurrenceCount: row.occurrence_count, healStatus: row.heal_status,
          card: renderIncidentCard(row), uuid: createHash('sha256').update(dedupKey).digest('hex') };
      if (!receipt) {
        const reserved = this.db.transaction(() => {
          const current = this.db.raw.prepare('SELECT occurrence_count,heal_status,notify_card_id FROM incident_alerts WHERE fingerprint=? AND window_start_at=?')
            .get(row.fingerprint, row.window_start_at) as { occurrence_count: number; heal_status: string; notify_card_id: string | null } | undefined;
          const currentCardId = current?.notify_card_id?.startsWith('local:') ? undefined : current?.notify_card_id ?? undefined;
          if (!current || current.occurrence_count !== row.occurrence_count || current.heal_status !== row.heal_status ||
            currentCardId !== cardId) return false;
          // Keep newer aggregate versions from creating a second card while
          // an older first send is unresolved, even across two DB connections.
          if (!cardId && this.db.raw.prepare(`SELECT 1 FROM admin_action_receipts
            WHERE action_kind='incident_send_pending' AND json_extract(result_json,'$.fingerprint')=?
              AND json_extract(result_json,'$.windowStartAt')=? LIMIT 1`)
            .get(row.fingerprint, row.window_start_at)) return false;
          return this.db.raw.prepare(`INSERT OR IGNORE INTO admin_action_receipts
            (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
            .run(dedupKey, 'crewos', this.notifyChatId, cardId ? 'incident_update_pending' : 'incident_send_pending',
              JSON.stringify(pending), this.now().toISOString()).changes > 0;
        });
        if (!reserved) continue;
      }
      if ((pending.cardId ?? undefined) !== cardId || !pending.card || !pending.uuid) throw new Error('ADMIN_INCIDENT_OUTBOX_CONFLICT');
      const messageId = cardId ? (await this.channel.updateCard(cardId, pending.card), cardId)
        : this.sendWithUuid ? (await this.sendWithUuid(this.notifyChatId, pending.card, pending.uuid)).messageId
          : (await this.channel.send(this.notifyChatId, { card: pending.card })).messageId;
      this.db.transaction(() => {
        this.db.raw.prepare('UPDATE incident_alerts SET notify_card_id=? WHERE fingerprint=? AND window_start_at=?')
          .run(messageId, row.fingerprint, row.window_start_at);
        const changed = this.db.raw.prepare(`UPDATE admin_action_receipts SET action_kind='incident_notice',result_json=?
          WHERE idempotency_key=? AND action_kind=?`).run(JSON.stringify({ messageId }), dedupKey,
            cardId ? 'incident_update_pending' : 'incident_send_pending');
        if (!changed.changes) throw new Error('ADMIN_INCIDENT_OUTBOX_CONFLICT');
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
  const pump = new AdminIncidentPump(options.db, channel, options.notifyChatId, async (chatId, card, uuid) => {
    const result = await channel.rawClient.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card), uuid },
    });
    if ((result.code ?? 0) !== 0 || !result.data?.message_id) throw new Error('ADMIN_INCIDENT_SEND_UNCONFIRMED');
    return { messageId: result.data.message_id };
  }, undefined, async (messageId, card) => {
    const result = await channel.rawClient.im.v1.message.get({
      path: { message_id: messageId }, params: { card_msg_content_type: 'user_card_content' },
    });
    if ((result.code ?? 0) !== 0) return false;
    const item = result.data?.items?.find((entry) => entry.message_id === messageId);
    if (!item || item.chat_id !== options.notifyChatId || item.msg_type !== 'interactive' || item.deleted ||
      item.sender?.id !== options.appId || item.sender.sender_type !== 'app' || !item.body?.content) return false;
    try { return isDeepStrictEqual(JSON.parse(item.body.content), card); }
    catch { return false; }
  });
  let stopping = false;
  channel.on('message', async (message: NormalizedMessage) => {
    if (stopping) return;
    const identity = authorizeAdminMessage(message, options.policy);
    if (!identity) return;
    const text = message.content.trim();
    const actor: ForgeActor = { unionId: identity.unionId, chatId: identity.chatId };
    let activeSession: ForgeSession | undefined;
    const sendInSession = async (session: ForgeSession, input: { text: string } | { card: object }) =>
      channel.send(identity.chatId, input,
        { replyTo: message.chatType === 'group' ? session.origin_root_id ?? identity.messageId : identity.messageId,
          replyInThread: message.chatType === 'group' });
    try {
      const match = text.match(/^\/forge\s+new\s+([a-z][a-z0-9-]*)\s+([\s\S]+)$/i);
      if (match) {
        const originRootId = message.chatType === 'group'
          ? message.rootId || message.replyToMessageId || identity.messageId : undefined;
        const session = options.forge.start(actor, match[1]!, match[2]!,
          `${options.appId}:message:${identity.messageId}`, originRootId);
        await channel.send(identity.chatId, { card: renderForgeStartCard(forgeLabel(session), session.pack_id, session.goal) },
          { replyTo: identity.messageId, replyInThread: message.chatType === 'group' });
        return;
      }
      const status = text.match(/^\/forge\s+status\s+(F-\d{4,}|[a-f0-9-]{36})$/i);
      if (status) {
        const session = activeSession = options.forge.get(status[1]!, actor);
        const card = session.stage === 'review'
          ? renderForgeReviewCard(await options.forge.reviewEvidence(session.id, actor))
          : renderForgeStageCard(session);
        await sendInSession(session, { card });
        return;
      }
      const template = text.match(/^\/forge\s+template\s+(F-\d{4,}|[a-f0-9-]{36})$/i);
      if (template) {
        const session = activeSession = options.forge.get(template[1]!, actor);
        if (session.stage !== 'deconstruct') throw new Error('FORGE_STAGE_CONFLICT');
        await sendInSession(session, { text: `请按目标修改各字段，提交后提案不可覆盖。\n/forge propose ${forgeLabel(session)}\n${JSON.stringify(proposalTemplate, null, 2)}` });
        return;
      }
      const propose = text.match(/^\/forge\s+propose\s+(F-\d{4,}|[a-f0-9-]{36})\s+([\s\S]+)$/i);
      if (propose) {
        const session = activeSession = options.forge.get(propose[1]!, actor);
        const updated = options.forge.recordGoalDeconstruction(session.id, actor, parseProposalDraft(propose[2]!),
          `${options.appId}:message:${identity.messageId}`);
        await sendInSession(updated, { card: renderForgeStageCard(updated) });
        return;
      }
      const init = text.match(/^\/forge\s+init\s+(F-\d{4,}|[a-f0-9-]{36})$/i);
      if (init) {
        const session = activeSession = options.forge.get(init[1]!, actor);
        const updated = await options.forge.initScaffold(session.id, actor);
        await sendInSession(updated, { text: `草稿 ${updated.pack_id} 已创建并写入审计。使用 /forge files ${forgeLabel(updated)} 查看文件与旧哈希。` });
        return;
      }
      const files = text.match(/^\/forge\s+files\s+(F-\d{4,}|[a-f0-9-]{36})(?:\s+(\d{1,3}))?$/i);
      if (files) {
        const session = activeSession = options.forge.get(files[1]!, actor);
        const assets = await options.forge.listScaffoldAssets(session.id, actor);
        const page = Number(files[2] ?? '1');
        const pages = Math.max(1, Math.ceil(assets.length / 15));
        if (page < 1 || page > pages) throw new Error('FORGE_ASSET_PAGE_INVALID');
        const listed = assets.slice((page - 1) * 15, page * 15);
        await sendInSession(session, { text: `草稿文件 ${page}/${pages}：\n${listed.map((item) =>
          `${item.relativePath}  ${item.sha256}  ${item.size} B`).join('\n')}\n用 /forge show ${forgeLabel(session)} <路径> 读取文件内容。` });
        return;
      }
      const show = text.match(/^\/forge\s+show\s+(F-\d{4,}|[a-f0-9-]{36})\s+(\S+)$/i);
      if (show) {
        const session = activeSession = options.forge.get(show[1]!, actor);
        const asset = await options.forge.readScaffoldAsset(session.id, actor, show[2]!);
        await sendInSession(session, { text: `${asset.relativePath}\nSHA-256: ${asset.sha256}\n\n${asset.content}` });
        return;
      }
      const put = message.content.match(/^\/forge\s+put\s+(F-\d{4,}|[a-f0-9-]{36})\s+(\S+)\s+(new|[a-f0-9]{64})\r?\n([\s\S]*)$/i);
      if (put) {
        const session = activeSession = options.forge.get(put[1]!, actor);
        const content = put[4]!;
        const receipt = await options.forge.applyAssetChange(session.id, actor,
          { relativePath: put[2]!, beforeSha256: put[3]!.toLowerCase() === 'new' ? null : put[3]!.toLowerCase(),
            afterSha256: createHash('sha256').update(content).digest('hex'), content },
          `${options.appId}:message:${identity.messageId}`);
        await sendInSession(session, { text: `已审计 ${receipt.relativePath}\n旧哈希：${receipt.beforeSha256 ?? 'new'}\n新哈希：${receipt.afterSha256}\n包哈希：${receipt.nextPackHash}` });
        return;
      }
      const remove = text.match(/^\/forge\s+delete\s+(F-\d{4,}|[a-f0-9-]{36})\s+(\S+)\s+([a-f0-9]{64})$/i);
      if (remove) {
        const session = activeSession = options.forge.get(remove[1]!, actor);
        const receipt = await options.forge.applyAssetChange(session.id, actor,
          { relativePath: remove[2]!, beforeSha256: remove[3]!.toLowerCase(), afterSha256: null, content: null },
          `${options.appId}:message:${identity.messageId}`);
        await sendInSession(session, { text: `已审计删除 ${receipt.relativePath}\n旧哈希：${receipt.beforeSha256}\n包哈希：${receipt.nextPackHash}` });
        return;
      }
      const ready = text.match(/^\/forge\s+ready\s+(F-\d{4,}|[a-f0-9-]{36})$/i);
      if (ready) {
        const session = activeSession = options.forge.get(ready[1]!, actor);
        const updated = await options.forge.recordScaffold(session.id, actor);
        await sendInSession(updated, { card: renderForgeStageCard(updated) });
        return;
      }
      await channel.send(identity.chatId, { text: '管家命令：\n/forge new <pack-id> <目标>\n/forge status|template|init|files|ready <会话号>\n/forge propose <会话号> 后换行输入 JSON\n/forge show <会话号> <路径>\n/forge put <会话号> <路径> <旧SHA|new> 后换行输入完整文件\n/forge delete <会话号> <路径> <旧SHA>\n真实模型评测与审批发布尚未接线。' },
        { replyTo: identity.messageId, replyInThread: message.chatType === 'group' });
    } catch (error) {
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]+/.test(error.message) ? error.message.match(/^[A-Z][A-Z0-9_]+/)![0] : 'ADMIN_ACTION_FAILED';
      const details = error instanceof Error && error.message.startsWith('FORGE_STATIC_GATE_FAILED: ')
        ? `\n${error.message.slice('FORGE_STATIC_GATE_FAILED: '.length, 1200)}` : '';
      if (activeSession) await sendInSession(activeSession, { text: `管家操作未完成：${code}。${details}` });
      else await channel.send(identity.chatId, { text: `管家操作未完成：${code}。${details}` },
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
  if (pump.unresolvedSends()) console.error(`CrewOS admin incident send requires remote reconciliation: ${pump.unresolvedSends()} notice(s).`);
  const timer = setInterval(() => { if (!stopping) void pump.tick().catch((error) => {
    console.error('CrewOS admin incident delivery failed:', error instanceof Error ? error.message : String(error));
  }); }, 5000);
  timer.unref();
  return { stopAccepting: () => { stopping = true; clearInterval(timer); }, closeTransport: async () => {
    stopping = true; clearInterval(timer); await channel.disconnect();
  } };
}
