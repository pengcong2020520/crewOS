import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CardActionEvent, LarkChannel } from '@larksuiteoapi/node-sdk';
import { isReviewedGate, type CrewPack, type WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import type { WorkflowRunner } from '../engine/workflow.js';
import { ensureGateRound, matchesGateRound, verifyGateAudit } from '../engine/gate-round.js';
import { FeishuRoleImages } from './feishu-role-images.js';

interface Question { id: string; question: string; options: Array<{ key: string; label: string }>; default_option: string }
interface GateCardRow { card_token: string; message_id: string | null; project_id: string; chat_id: string; node_id: string;
  app_id: string | null; gate_round: number | null; artifact_sha256: string | null;
  pack_hash: string; state: string; issued_at: string; close_state: string;
  close_decision: 'approve' | 'reject' | 'stop' | null; close_attempts: number }
type CloseTransport = Pick<LarkChannel, 'updateCard'> & Partial<Pick<LarkChannel, 'rawClient'>>;
type PublishTransport = Pick<LarkChannel, 'send'> & Partial<CloseTransport>;

function expired(issuedAt: string): boolean {
  const issued = Date.parse(issuedAt);
  return !Number.isFinite(issued) || issued > Date.now() || Date.now() - issued > 14 * 24 * 60 * 60 * 1000;
}

export function gateCardHint(db: CrewDb, project: ProjectRow): string | undefined {
  if (project.status !== 'waiting_gate') return;
  const row = db.raw.prepare(`SELECT state,issued_at FROM feishu_gate_cards
    WHERE project_id=? AND node_id=? AND gate_round=? AND state IN ('sending','open')`)
    .get(project.id, project.current_node_id, project.gate_round ?? 0);
  if (row) {
    const reason = expired(String(row.issued_at)) ? '卡片已过期' : row.state === 'sending' ? '卡片送达情况正在核对' : '';
    if (reason) return reason + '。请负责人在原话题核对本轮内容，再用 /approve 确认或 /reject 写明修改意见。';
  } else if (db.raw.prepare("SELECT 1 FROM project_events WHERE project_id=? AND dedup_key=?")
    .get(project.id, `gate-card-pending:${project.id}:${project.gate_round ?? 0}`)) {
    return '本轮卡片暂时不可用，请联系管理员核对审批材料。';
  }
}

function cardMatchesRound(project: ProjectRow, row: GateCardRow, appId: string): boolean {
  return row.app_id === appId && row.project_id === project.id && row.chat_id === project.feishu_chat_id &&
    row.pack_hash === project.pack_hash && row.gate_round !== null && row.artifact_sha256 !== null &&
    matchesGateRound(project, { nodeId: row.node_id, round: row.gate_round, artifactSha256: row.artifact_sha256 });
}

export interface RoleVisual { roleId: string; name: string; emoji: string; color: string; avatar?: string }
const allowedColors = new Set(['blue', 'turquoise', 'purple', 'green', 'orange', 'red', 'grey']);

export async function loadRoleVisual(pack: CrewPack, roleId: string): Promise<RoleVisual> {
  const role = pack.manifest.roles.find((item) => item.id === roleId);
  if (!role) throw new Error('ROLE_NOT_FOUND');
  const identity = await readFile(await assertSafePath(pack.dir, path.join('roles', roleId, 'IDENTITY.md')), 'utf8');
  const field = (key: string) => identity.match(new RegExp(`^${key}:\\s*["']?(.+?)["']?\\s*$`, 'm'))?.[1];
  const color = field('theme_color') ?? 'blue';
  return { roleId, name: field('name') ?? roleId, emoji: field('emoji') ?? '🤖', color: allowedColors.has(color) ? color : 'blue',
    ...(field('avatar') ? { avatar: field('avatar') } : {}) };
}

export function rolePrefix(visual: RoleVisual): string { return `${visual.emoji} ${visual.name}`; }
const safeMarkdown = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function cardContainsToken(value: unknown, row: GateCardRow, depth = 0): boolean {
  if (depth > 24 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => cardContainsToken(item, row, depth + 1));
  const item = value as Record<string, unknown>;
  if (item.action === 'crewos_gate' && item.token === row.card_token &&
    item.projectId === row.project_id && item.nodeId === row.node_id) return true;
  return Object.values(item).some((child) => cardContainsToken(child, row, depth + 1));
}

export function renderGateCard(input: { project: ProjectRow; summary: string; visual: RoleVisual; questions: Question[];
  token: string; projectLabel: string; finalReview?: boolean; avatarImageKey?: string;
  stageLabel?: string;
  documentLinks?: Array<{ label: string; url: string }> }): object {
  const { project, summary, visual, questions, token } = input;
  const summaryBody = summary.startsWith(input.projectLabel)
    ? summary.slice(input.projectLabel.length).replace(/^[:：]\s*/, '') : summary;
  const bodyWithoutFallback = summaryBody.split(/\n(?:澄清题：|确认：|等待负责人验收：)/)[0]!.trim();
  const limit = input.finalReview ? 1200 : 260;
  const excerpt = bodyWithoutFallback.length > limit
    ? `${bodyWithoutFallback.slice(0, limit - 1).trimEnd()}…` : bodyWithoutFallback;
  if (questions.length > 3 || questions.some((q) => !q.options.some((option) => option.key === q.default_option))) {
    throw new Error('GATE_CARD_QUESTIONS_INVALID');
  }
  const value = (decision: 'approve' | 'reject') => ({ action: 'crewos_gate', decision, projectId: project.id,
    nodeId: project.current_node_id, token });
  const button = (label: string, decision: 'approve' | 'reject', submit = false) => ({
    tag: 'button', name: `gate_${decision}`, text: { tag: 'plain_text', content: label },
    type: decision === 'approve' ? 'primary' : 'default', ...(submit ? { form_action_type: 'submit' } : {}),
    behaviors: [{ type: 'callback', value: value(decision) }],
  });
  const questionElements = questions.flatMap((q) => [
    { tag: 'markdown', content: `**${safeMarkdown(q.id)} · ${safeMarkdown(q.question)}**` },
    { tag: 'select_static', name: q.id, required: true,
      initial_index: q.options.findIndex((option) => option.key === q.default_option) + 1,
      options: q.options.map((option) => ({ text: { tag: 'plain_text', content: option.label.slice(0, 120) }, value: option.key })) },
  ]);
  const approval = questions.length
    ? { tag: 'form', name: 'gate_answers', elements: [...questionElements, button('确认并继续', 'approve', true)] }
    : button(input.finalReview ? '确认交付' : '确认并继续', 'approve');
  const rejection = input.finalReview
    ? { tag: 'markdown', content: '需要修改时，请在本话题发送 `/reject 具体修改意见`（1–500 字符）；较长细节可先在话题补充，再用命令概括。系统会按本项目的返工路径修订。' }
    : button('打回修改', 'reject');
  const clip = (text: string, size: number) => Array.from(text.replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, size).join('');
  const title = `${clip(input.projectLabel, 42)} · ${clip(input.stageLabel ?? (input.finalReview ? '交付验收' : '待负责人确认'), 18)}｜${clip(rolePrefix(visual), 30)}`;
  return { schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: title }, template: visual.color,
      ...(input.avatarImageKey ? { icon: { tag: 'custom_icon', img_key: input.avatarImageKey } } : {}) },
    body: { elements: [
      { tag: 'markdown', content: `${safeMarkdown(input.projectLabel)}\n\n${safeMarkdown(excerpt)}` },
      ...(input.documentLinks?.length ? [{ tag: 'markdown',
        content: `**${input.finalReview ? '待验收工作文档' : '待确认范围文档'}**\n查看文档不会确认或推进流程。\n${input.documentLinks.map((item) =>
          `- [${safeMarkdown(item.label)}](${item.url})`).join('\n')}` }] : []),
      approval,
      rejection,
    ] },
  };
}

function rawCardAction(event: CardActionEvent): { unionId?: string; formValue?: Record<string, unknown> } {
  const raw = event.raw as { operator?: { union_id?: unknown }; action?: { form_value?: unknown } } | undefined;
  const unionId = typeof raw?.operator?.union_id === 'string' && raw.operator.union_id ? raw.operator.union_id : undefined;
  const formValue = raw?.action?.form_value;
  return { ...(unionId ? { unionId } : {}),
    ...(formValue && typeof formValue === 'object' && !Array.isArray(formValue) ? { formValue: formValue as Record<string, unknown> } : {}) };
}

export async function gateAuditEvidence(db: CrewDb, root: string, pack: CrewPack, project: ProjectRow, gate: WorkflowNode,
  historicalDocument = false) {
  const release = gate.releaseEvidence;
  const review = pack.workflow.nodes.find(item => item.type === 'review' &&
    (release ? item.id === release.auditNodeId : item.onPass === gate.id));
  const id = release?.auditArtifactId ?? review?.validatorConfig?.audit_verdict_pass?.artifactId;
  const artifact = pack.manifest.artifacts.find(item => item.id === id);
  if (!review || !id || !artifact) throw new Error('GATE_CARD_REVIEW_NOT_PASSED');
  const dir = path.join(root, 'workspace', project.id, 'artifacts');
  const file = await assertSafePath(dir, artifact.path);
  // The old document-only renderer can show an archived link without
  // asserting an audit pass. No recorded or declared verdict is exempt.
  const archive = historicalDocument && release && !project.gate_round &&
    !db.raw.prepare('SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=?').get(project.id, review.id) &&
    !db.raw.prepare('SELECT 1 FROM artifact_revisions WHERE project_id=? LIMIT 1').get(project.id);
  const bytes = await readFile(file).catch(error => {
    if (archive && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  });
  if (!bytes || archive && !/VERDICT|P[01]|审计结论/i.test(bytes.toString('utf8'))) return;
  return verifyGateAudit(db, pack, project.id, review, id, bytes,
    'GATE_CARD_REVIEW_NOT_PASSED', 'GATE_CARD_REVIEW_TAMPERED');
}

export class FeishuGateCards {
  private images?: FeishuRoleImages;
  private readonly closing = new Map<string, Promise<boolean>>();
  constructor(private readonly db: CrewDb, private readonly appId: string, private readonly repoRoot: string,
    private readonly receiptPending?: (token: string) => void) {}

  rememberIdentity(openId: string | undefined, unionId: string): void {
    if (!openId || !unionId) return;
    const prior = this.db.raw.prepare('SELECT union_id FROM feishu_user_identities WHERE app_id=? AND open_id=?')
      .get(this.appId, openId) as { union_id: string } | undefined;
    if (prior && prior.union_id !== unionId) throw new Error('FEISHU_IDENTITY_CONFLICT');
    this.db.raw.prepare(`INSERT INTO feishu_user_identities(app_id,open_id,union_id,last_seen_at) VALUES(?,?,?,?)
      ON CONFLICT(app_id,open_id) DO UPDATE SET last_seen_at=excluded.last_seen_at`)
      .run(this.appId, openId, unionId, new Date().toISOString());
  }

  private questions(project: ProjectRow, pack: CrewPack): Promise<Question[]> {
    const gate = pack.workflow.nodes.find((node) => node.id === project.current_node_id);
    const predecessor = pack.workflow.nodes.find((node) => node.type === 'task' && node.next === gate?.id);
    const artifactId = predecessor?.validatorConfig?.max_three_clarify_questions?.artifactId;
    const artifact = pack.manifest.artifacts.find((item) => item.id === artifactId);
    if (!artifact) return Promise.resolve([]);
    const dir = path.join(this.repoRoot, 'workspace', project.id, 'artifacts');
    return assertSafePath(dir, artifact.path).then((file) => readFile(file, 'utf8'))
      .then((file) => JSON.parse(file) as Question[]);
  }

  private async verifiedDocumentLink(project: ProjectRow, artifact: CrewPack['manifest']['artifacts'][number],
    allowLegacy = false):
    Promise<{ label: string; url: string }> {
    const root = path.join(this.repoRoot, 'workspace', project.id, 'artifacts');
    const content = await readFile(await assertSafePath(root, artifact.path));
    const currentHash = createHash('sha256').update(content).digest('hex');
    const binding = this.db.raw.prepare('SELECT feishu_doc_id,last_synced_ver FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
      .get(project.id, artifact.id) as { feishu_doc_id: string; last_synced_ver: number } | undefined;
    const delivery = this.db.raw.prepare('SELECT publication_id,status,content_sha256 FROM doc_delivery_outbox WHERE project_id=? AND artifact_id=? ORDER BY rowid DESC LIMIT 1')
      .get(project.id, artifact.id) as { publication_id: string; status: string; content_sha256: string } | undefined;
    const synced = this.db.raw.prepare("SELECT json_extract(payload_json,'$.contentHash') AS sha,json_extract(payload_json,'$.publicationId') AS publication_id,json_extract(payload_json,'$.docId') AS doc_id FROM project_events WHERE project_id=? AND kind='feishu_doc_synced' AND json_extract(payload_json,'$.artifactId')=? ORDER BY seq DESC LIMIT 1")
      .get(project.id, artifact.id) as { sha: string; publication_id: string; doc_id: string } | undefined;
    const currentSync = binding?.feishu_doc_id && synced?.sha === currentHash &&
      synced.doc_id === binding.feishu_doc_id;
    const outboxProof = delivery?.status === 'delivered' && delivery.content_sha256 === currentHash &&
      synced?.publication_id === delivery.publication_id;
    const legacyProof = allowLegacy && project.status === 'waiting_gate' && !delivery &&
      binding?.last_synced_ver && !synced?.publication_id;
    if (!currentSync || (!outboxProof && !legacyProof)) {
      throw new Error('GATE_CARD_DOCUMENT_NOT_SYNCED');
    }
    const domain = project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn';
    return { label: path.basename(artifact.path), url: `https://${domain}/docx/${binding.feishu_doc_id}` };
  }

  private async findReceipt(project: ProjectRow, row: GateCardRow,
    channel: Partial<Pick<LarkChannel, 'rawClient'>>): Promise<string | undefined> {
    if (!channel.rawClient || row.chat_id !== project.feishu_chat_id || row.app_id && row.app_id !== this.appId) return;
    const issued = Date.parse(row.issued_at);
    if (!Number.isFinite(issued)) return;
    try {
      const root = await channel.rawClient.im.message.get({ path: { message_id: project.feishu_root_id } });
      if (root?.code && root.code !== 0) throw new Error(`FEISHU_MESSAGE_GET_${root.code}`);
      const rootMessage = root?.data?.items?.find((item) => item.message_id === project.feishu_root_id
        && item.chat_id === project.feishu_chat_id);
      const threadId = rootMessage?.thread_id;
      if (!threadId) return;
      const visited = new Set<string>();
      let match: string | undefined;
      let pageToken: string | undefined;
      while (true) {
        const response = await channel.rawClient.im.message.list({ params: {
          container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeAsc',
          card_msg_content_type: 'user_card_content', page_size: 50, ...(pageToken ? { page_token: pageToken } : {}),
        } });
        if (response?.code && response.code !== 0) throw new Error(`FEISHU_MESSAGE_LIST_${response.code}`);
        for (const item of response?.data?.items ?? []) {
          if (item.msg_type !== 'interactive' || !item.message_id || item.chat_id !== project.feishu_chat_id
            || item.sender?.sender_type !== 'app' || item.sender.id_type !== 'app_id' || item.sender.id !== this.appId
            || (item.root_id || item.parent_id) !== project.feishu_root_id) continue;
          let content: unknown;
          try { content = JSON.parse(item.body?.content ?? ''); } catch { continue; }
          if (!cardContainsToken(content, row)) continue;
          if (match && match !== item.message_id) return;
          match = item.message_id;
        }
        if (!response?.data || !Array.isArray(response.data.items)) return;
        if (!response.data.has_more) return match;
        pageToken = response.data.page_token;
        if (!pageToken || visited.has(pageToken)) return;
        visited.add(pageToken);
      }
    } catch {
      this.db.emitEvent(project.id, 'gate_card_reconcile_failed',
        { nodeId: row.node_id, reason: 'FEISHU_CARD_RECONCILE_FAILED' },
        `gate-card-reconcile-failed:${row.card_token}`);
    }
  }

  private recordReceipt(token: string, messageId: string, pack: CrewPack, recovered: boolean): boolean {
    return this.db.transaction(() => {
      const row = this.db.raw.prepare('SELECT * FROM feishu_gate_cards WHERE card_token=?').get(token) as GateCardRow | undefined;
      if (!row) return false;
      const current = this.db.getProject(row.project_id);
      if (row.state === 'used') {
        this.db.raw.prepare("UPDATE feishu_gate_cards SET message_id=? WHERE card_token=? AND message_id IS NULL")
          .run(messageId, token);
        return false;
      }
      if (!current || !cardMatchesRound(current, row, this.appId)) return false;
      if (row.state === 'open') return row.message_id === messageId;
      const identity = ensureGateRound(this.db, this.repoRoot, current, pack);
      const changed = this.db.raw.prepare("UPDATE feishu_gate_cards SET message_id=?,state='open' WHERE card_token=? AND state='sending'")
        .run(messageId, token);
      if (changed.changes !== 1) return false;
      this.db.raw.prepare('UPDATE projects SET active_card_token=? WHERE id=?').run(token, current.id);
      this.db.emitEvent(current.id, recovered ? 'gate_card_reconciled' : 'gate_card_sent',
        { ...identity, messageId }, `gate-card:${token}`);
      return true;
    });
  }

  async publish(projectId: string, pack: CrewPack, summary: string | (() => Promise<string>), channel: PublishTransport,
    reply: { replyTo: string; replyInThread: true }): Promise<'sent' | 'existing' | 'ambiguous'> {
    const project = this.db.getProject(projectId);
    if (!project || project.status !== 'waiting_gate') return 'existing';
    if (reply.replyTo !== project.feishu_root_id) throw new Error('GATE_CARD_THREAD_MISMATCH');
    if (project.pack_id !== pack.manifest.id || project.pack_version !== pack.manifest.version ||
      project.pack_hash !== await hashPack(pack.dir)) throw new Error('PACK_PIN_MISMATCH');
    const identity = this.db.transaction(() => {
      const current = this.db.getProject(projectId);
      if (!current || current.status !== 'waiting_gate' || current.current_node_id !== project.current_node_id ||
        current.gate_round !== project.gate_round || current.pack_hash !== project.pack_hash) return;
      return ensureGateRound(this.db, this.repoRoot, current, pack);
    });
    if (!identity) return 'existing';

    const existing = this.db.raw.prepare(`SELECT * FROM feishu_gate_cards WHERE project_id=? AND node_id=?
      AND gate_round=? AND state!='failed'`).get(projectId, identity.nodeId, identity.round) as GateCardRow | undefined;
    if (existing) {
      if (existing.state !== 'sending' || expired(existing.issued_at)) return 'existing';
      const id = await this.findReceipt(project, existing, channel);
      if (!id) return 'ambiguous';
      if (!this.recordReceipt(existing.card_token, id, pack, true) && channel.updateCard) {
        await this.closeUsedCard(existing.card_token, channel as CloseTransport);
      }
      return 'existing';
    }
    // We cannot infer whether an unversioned, unacknowledged send belongs
    // to this wait. Resolve and revoke it before issuing a fresh button.
    const legacy = this.db.raw.prepare(`SELECT card_token FROM feishu_gate_cards WHERE project_id=? AND node_id=?
      AND gate_round IS NULL AND state='used' AND close_decision IS NULL AND close_state IN ('pending','failed')`)
      .all(project.id, identity.nodeId) as Array<{ card_token: string }>;
    for (const row of legacy) {
      if (!channel.updateCard || !await this.closeUsedCard(row.card_token, channel as CloseTransport)) return 'ambiguous';
    }

    const token = randomUUID();
    const node = pack.workflow.nodes.find((item) => item.id === project.current_node_id);
    if (node?.type !== 'human_gate') throw new Error('GATE_CARD_NODE_INVALID');
    const predecessor = pack.workflow.nodes.find((item) => (item.type === 'task' && item.next === node.id)
      || (item.type === 'review' && item.onPass === node.id));
    if (!predecessor || !this.db.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done'")
      .get(project.id, predecessor.id)) throw new Error('GATE_CARD_EVIDENCE_MISSING');
    let documentLinks: Array<{ label: string; url: string }> = [];
    if (predecessor.type === 'review' || node.releaseEvidence) {
      await gateAuditEvidence(this.db, this.repoRoot, pack, project, node, typeof summary === 'string');
    }
    if (predecessor.type === 'review') {
      documentLinks = await Promise.all(pack.manifest.artifacts.filter((item) => item.syncFeishuDoc)
        .map((item) => this.verifiedDocumentLink(project, item)));
    } else {
      documentLinks = await Promise.all((predecessor.outputs ?? []).map((id) =>
        pack.manifest.artifacts.find((item) => item.id === id)).filter((item) => item?.syncFeishuDoc)
        .map((item) => this.verifiedDocumentLink(project, item!, true)));
    }
    const visual = await loadRoleVisual(pack, predecessor?.role ?? pack.manifest.roles[0]!.id);
    let avatarImageKey: string | undefined;
    if (channel.rawClient) {
      this.images ??= new FeishuRoleImages(this.db, this.appId, project.feishu_domain === 'lark' ? 'lark' : 'feishu', channel.rawClient);
      try { avatarImageKey = await this.images.forRole(pack, visual); }
      catch { console.warn('CrewOS role avatar upload failed; using the role emoji.'); }
    }
    const card = renderGateCard({ project, projectLabel: this.db.projectLabel(project), summary: typeof summary === 'string' ? summary : await summary(), visual,
      ...(node.label ? { stageLabel: node.label } : {}),
      finalReview: isReviewedGate(pack, node),
      questions: await this.questions(project, pack), token, documentLinks,
      ...(avatarImageKey ? { avatarImageKey } : {}) });
    // Nothing above can deliver an approval. Only one publisher crosses
    // this boundary, even when two service processes prepared the same card.
    const claimed = this.db.transaction(() => {
      const current = this.db.getProject(projectId);
      if (!current || !matchesGateRound(current, identity) || current.pack_hash !== project.pack_hash ||
        current.feishu_chat_id !== project.feishu_chat_id || current.feishu_root_id !== reply.replyTo) return false;
      ensureGateRound(this.db, this.repoRoot, current, pack);
      return this.db.raw.prepare(`INSERT INTO feishu_gate_cards
        (card_token,project_id,chat_id,node_id,pack_hash,app_id,gate_round,artifact_sha256,state,issued_at)
        VALUES(?,?,?,?,?,?,?,?,'sending',?) ON CONFLICT DO NOTHING`).run(token, project.id, project.feishu_chat_id,
        identity.nodeId, project.pack_hash, this.appId, identity.round, identity.artifactSha256, new Date().toISOString()).changes === 1;
    });
    if (!claimed) return 'existing';
    try {
      const sent = await channel.send(project.feishu_chat_id, { card }, reply);
      if (!sent.messageId) throw new Error('GATE_CARD_MESSAGE_ID_MISSING');
      if (!this.recordReceipt(token, sent.messageId, pack, false) && channel.updateCard) {
        await this.closeUsedCard(token, channel as CloseTransport);
      }
      return 'sent';
    } catch (error) {
      this.db.emitEvent(project.id, 'gate_card_send_ambiguous', identity, `gate-card-ambiguous:${token}`);
      throw error;
    }
  }

  private closedCard(project: ProjectRow, decision: GateCardRow['close_decision']): object {
    const mark = decision === 'approve' ? '✅ 已确认' : decision === 'reject' ? '↩️ 已打回'
      : decision === 'stop' ? '⏹️ 已停止' : '此卡已失效。请查看话题中的最新状态。';
    return { schema: '2.0', config: { update_multi: true },
      header: { title: { tag: 'plain_text', content: `${this.db.projectLabel(project)} · 关口已处理` }, template: 'blue' },
      body: { elements: [{ tag: 'markdown', content: mark }] },
    };
  }

  private async updateUsedCard(token: string, channel: CloseTransport): Promise<boolean> {
    const row = this.db.raw.prepare('SELECT * FROM feishu_gate_cards WHERE card_token=?').get(token) as GateCardRow | undefined;
    if (!row || row.state !== 'used' || row.close_state === 'none' || row.app_id && row.app_id !== this.appId) return false;
    if (row.close_state === 'applied') return true;
    const project = this.db.getProject(row.project_id);
    if (!project || project.feishu_chat_id !== row.chat_id) return false;
    if (!row.message_id) {
      const receipt = await this.findReceipt(project, row, channel);
      if (!receipt) {
        if (!expired(row.issued_at)) this.receiptPending?.(token);
        return false;
      }
      const bound = this.db.raw.prepare(`UPDATE feishu_gate_cards SET message_id=?
        WHERE card_token=? AND state='used' AND message_id IS NULL`).run(receipt, token);
      if (bound.changes !== 1) return false;
      row.message_id = receipt;
    }
    const attempt = row.close_attempts + 1;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([channel.updateCard(row.message_id, this.closedCard(project, row.close_decision)),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('FEISHU_CARD_UPDATE_TIMEOUT')), 10_000);
          timeout.unref();
        })]);
      this.db.transaction(() => {
        this.db.raw.prepare("UPDATE feishu_gate_cards SET close_state='applied',close_attempts=? WHERE card_token=? AND state='used'")
          .run(attempt, token);
        this.db.emitEvent(project.id, 'gate_card_closed', { nodeId: row.node_id, messageId: row.message_id, attempt },
          `gate-card-closed:${token}`);
      });
      return true;
    } catch {
      this.db.transaction(() => {
        this.db.raw.prepare("UPDATE feishu_gate_cards SET close_state='failed',close_attempts=? WHERE card_token=? AND state='used'")
          .run(attempt, token);
        this.db.emitEvent(project.id, 'gate_card_close_failed', { nodeId: row.node_id, messageId: row.message_id,
          attempt, code: 'FEISHU_CARD_UPDATE_FAILED' }, `gate-card-close-failed:${token}:${attempt}`);
      });
      console.error('CrewOS card close update failed: FEISHU_CARD_UPDATE_FAILED');
      return false;
    } finally { if (timeout) clearTimeout(timeout); }
  }

  async closeUsedCard(token: string, channel: CloseTransport): Promise<boolean> {
    const pending = this.closing.get(token);
    if (pending) return pending;
    const task = this.updateUsedCard(token, channel);
    this.closing.set(token, task);
    try { return await task; }
    finally { if (this.closing.get(token) === task) this.closing.delete(token); }
  }

  async reconcileClosures(channel: CloseTransport, allowedChats: ReadonlySet<string>): Promise<void> {
    let cursor = '';
    while (true) {
      const rows = this.db.raw.prepare(`SELECT card_token,chat_id FROM feishu_gate_cards
        WHERE state='used' AND close_state IN ('pending','failed') AND card_token>? ORDER BY card_token LIMIT 100`)
        .all(cursor) as Array<{ card_token: string; chat_id: string }>;
      for (const row of rows) {
        if (allowedChats.has(row.chat_id)) await this.closeUsedCard(row.card_token, channel);
      }
      if (rows.length < 100) return;
      cursor = rows.at(-1)!.card_token;
    }
  }

  handle(event: CardActionEvent, runner: WorkflowRunner):
    { accepted: boolean; projectId?: string; cardToken?: string; reason: string; decision?: 'approve' | 'reject' } {
    const value = event.action.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { accepted: false, reason: 'CARD_VALUE_INVALID' };
    const input = value as Record<string, unknown>;
    if (input.action !== 'crewos_gate' || (input.decision !== 'approve' && input.decision !== 'reject')
      || typeof input.token !== 'string' || typeof input.projectId !== 'string' || typeof input.nodeId !== 'string') {
      return { accepted: false, reason: 'CARD_ACTION_INVALID' };
    }
    const token = input.token as string;
    const projectId = input.projectId as string;
    const nodeId = input.nodeId as string;
    const decision = input.decision as 'approve' | 'reject';
    const raw = rawCardAction(event);
    const known = this.db.raw.prepare('SELECT union_id FROM feishu_user_identities WHERE app_id=? AND open_id=?')
      .get(this.appId, event.operator.openId) as { union_id: string } | undefined;
    if (raw.unionId && known && raw.unionId !== known.union_id) return { accepted: false, reason: 'CARD_IDENTITY_CONFLICT' };
    const actor = raw.unionId ?? known?.union_id;
    if (!actor) return { accepted: false, reason: 'CARD_FORBIDDEN' };
    const answers: Record<string, string> = {};
    if (decision === 'approve' && raw.formValue) {
      for (const [key, answer] of Object.entries(raw.formValue)) {
        if (typeof answer !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(key) || answer.length > 64) {
          return { accepted: false, reason: 'CARD_ANSWER_INVALID' };
        }
        answers[key] = answer;
      }
    }
    let decided: { project: ProjectRow; row: GateCardRow } | undefined;
    try {
      const rejection = this.db.transaction(() => {
        const row = this.db.raw.prepare('SELECT * FROM feishu_gate_cards WHERE card_token=?').get(token) as GateCardRow | undefined;
        const project = this.db.getProject(projectId);
        if (row?.state === 'used' && (!row.app_id || row.app_id === this.appId) && row.message_id === event.messageId && row.chat_id === event.chatId
          && row.project_id === project?.id && row.node_id === nodeId && row.pack_hash === project.pack_hash
          && project.feishu_chat_id === event.chatId && actor === project.owner_union_id && row.close_decision) {
          return 'CARD_ALREADY_DECIDED';
        }
        if (!row || !project || row.state !== 'open' || row.message_id !== event.messageId || row.chat_id !== event.chatId
          || row.node_id !== nodeId || !cardMatchesRound(project, row, this.appId)) {
          return 'CARD_STALE_OR_MISMATCH';
        }
        const active = this.db.raw.prepare('SELECT active_card_token FROM projects WHERE id=?').get(project.id) as { active_card_token: string | null };
        if (active.active_card_token !== row.card_token) return 'CARD_NOT_ACTIVE';
        if (actor !== project.owner_union_id) return 'CARD_FORBIDDEN';
        if (expired(row.issued_at)) return 'CARD_EXPIRED';
        const claimed = this.db.raw.prepare(`UPDATE feishu_gate_cards
          SET state='used',decided_at=?,close_state='pending',close_decision=?
          WHERE card_token=? AND state='open'`).run(new Date().toISOString(), decision, row.card_token);
        if (claimed.changes !== 1) return 'CARD_STALE_OR_MISMATCH';
        runner.submitGate(project.id, actor, decision, answers);
        this.db.raw.prepare('UPDATE projects SET active_card_token=NULL WHERE id=? AND active_card_token=?').run(project.id, row.card_token);
        this.db.emitEvent(project.id, 'gate_card_decision', { nodeId: row.node_id, round: row.gate_round,
          artifactSha256: row.artifact_sha256, decision, actorUnionId: actor },
          `gate-card-decision:${row.card_token}`);
        decided = { project, row };
        return undefined;
      });
      if (rejection) return { accepted: false, reason: rejection };
    } catch (error) { return { accepted: false, reason: error instanceof Error ? error.message : String(error) }; }
    const { project, row } = decided!;
    return { accepted: true, projectId: project.id, cardToken: row.card_token, reason: 'OK', decision };
  }

  async closeAfterSlash(projectId: string, decision: 'approve' | 'reject' | 'stop',
    channel: CloseTransport): Promise<boolean | undefined> {
    const row = this.db.raw.prepare(`SELECT * FROM feishu_gate_cards WHERE project_id=? AND state='used'
      AND close_decision=? AND close_state IN ('pending','failed') ORDER BY gate_round DESC LIMIT 1`)
      .get(projectId, decision) as GateCardRow | undefined;
    if (!row) return;
    const closed = await this.closeUsedCard(row.card_token, channel);
    if (!row.message_id && !closed) return;
    return closed;
  }
}
