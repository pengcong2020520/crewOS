import { createHash } from 'node:crypto';
import type { CrewDb } from '../store/db.js';
import type { PackRuntimeRegistry } from '../engine/pack-runtime-registry.js';
import type { WorkflowRunner } from '../engine/workflow.js';
import type { Lanes } from '../engine/lanes.js';
import type { ConsoleActor, ConsoleCommand, ConsoleControlResult } from '../web/console-sessions.js';
import { ChannelConfiguration } from './channel-configuration.js';
import { handleSlash } from './slash.js';
import { PreviewStopRequests } from '../preview/stop-requests.js';

export interface BusinessControlResult extends ConsoleControlResult { resumeProjectId?: string }
export class BusinessActions {
  readonly previewStops: PreviewStopRequests;
  constructor(private readonly db: CrewDb, readonly configuration: ChannelConfiguration<WorkflowRunner>,
    private readonly runtimes: PackRuntimeRegistry<WorkflowRunner>, private readonly lanes: Lanes) {
    db.raw.exec(`CREATE TABLE IF NOT EXISTS business_action_receipts (
      request_id TEXT PRIMARY KEY,actor_union_id TEXT NOT NULL,chat_id TEXT NOT NULL,payload_sha256 TEXT NOT NULL,
      result_json TEXT NOT NULL,created_at TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'complete',command_json TEXT);`);
    const columns = db.raw.prepare('PRAGMA table_info(business_action_receipts)').all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'state')) db.raw.exec("ALTER TABLE business_action_receipts ADD COLUMN state TEXT NOT NULL DEFAULT 'complete'");
    if (!columns.some(column => column.name === 'command_json')) db.raw.exec('ALTER TABLE business_action_receipts ADD COLUMN command_json TEXT');
    this.previewStops = new PreviewStopRequests(db);
  }
  async recoverPendingConfigurations(): Promise<void> {
    // A fixed high-water mark bounds this pass even if new requests arrive.
    // Advance past malformed/unrecoverable intents so they cannot starve later pages.
    const highWater = Number(this.db.raw.prepare('SELECT COALESCE(MAX(rowid),0) AS n FROM business_action_receipts').get()!.n);
    let cursor = 0;
    while (cursor < highWater) {
      const rows = this.db.raw.prepare(`SELECT rowid AS seq,actor_union_id,chat_id,command_json FROM business_action_receipts
        WHERE state='pending' AND command_json IS NOT NULL AND rowid>? AND rowid<=? ORDER BY rowid LIMIT 100`)
        .all(cursor, highWater) as Array<{ seq: number; actor_union_id: string; chat_id: string; command_json: string }>;
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.seq;
        try {
          const command = JSON.parse(row.command_json) as ConsoleCommand;
          if (command.action === 'channel_config') await this.execute({ actorUnionId: row.actor_union_id, chatId: row.chat_id }, command);
        } catch { /* A pending intent remains visible; never reconstruct or guess another action. */ }
      }
    }
  }
  async execute(actor: ConsoleActor, command: ConsoleCommand): Promise<BusinessControlResult> {
    if (!actor.actorUnionId || !/^[A-Za-z0-9:_-]{1,160}$/.test(command.requestId)) {
      return { ok: false, message: '操作标识无效，请重新打开当前卡片。' };
    }
    try { this.configuration.snapshot(actor.chatId); }
    catch { return { ok: false, message: '当前群未开放此操作。' }; }
    const digest = createHash('sha256').update(JSON.stringify([actor, command])).digest('hex');
    const prior = this.db.raw.prepare('SELECT payload_sha256,result_json,state FROM business_action_receipts WHERE request_id=?')
      .get(command.requestId) as { payload_sha256: string; result_json: string; state: string } | undefined;
    if (prior && prior.payload_sha256 !== digest) return { ok: false, message: '该操作标识已用于另一项操作，请刷新后重试。' };
    if (prior && !(prior.state === 'pending' && command.action === 'channel_config')) {
      return { ...JSON.parse(prior.result_json) as BusinessControlResult, resumeProjectId: undefined };
    }
    if (command.action === 'channel_config') {
      const reserved = Boolean(prior?.state === 'pending') || this.db.transaction(() => {
        if (this.db.raw.prepare('SELECT 1 FROM business_action_receipts WHERE request_id=?').get(command.requestId)) return false;
        this.db.raw.prepare(`INSERT INTO business_action_receipts
          (request_id,actor_union_id,chat_id,payload_sha256,result_json,created_at,state,command_json) VALUES(?,?,?,?,?,?,'pending',?)`)
          .run(command.requestId, actor.actorUnionId, actor.chatId, digest,
            JSON.stringify({ ok: false, message: '这条配置正在处理，请稍后刷新。' }), new Date().toISOString(), JSON.stringify(command));
        return true;
      });
      if (!reserved) return { ok: false, message: '这条操作已受理，请刷新查看结果。' };
      const settle = (result: BusinessControlResult) => {
        this.db.raw.prepare("UPDATE business_action_receipts SET result_json=?,state='complete' WHERE request_id=? AND payload_sha256=?")
          .run(JSON.stringify(result), command.requestId, digest);
        return result;
      };
      let result: Awaited<ReturnType<ChannelConfiguration<WorkflowRunner>['update']>>;
      try { result = await this.configuration.update({ ...command, ...actor }); }
      catch (error) {
        const code = error instanceof Error ? error.message : '';
        return settle({ ok: false, message: code === 'CHANNEL_CONFIG_FORBIDDEN' ? '只有配置管理员可以修改本群设置。'
          : code === 'CHANNEL_CONFIG_CHANGED' ? '群配置已变化，请重新打开设置后保存。' : '配置未保存，请重新打开设置，检查团队、预算与背景说明。' });
      }
      // If this final local receipt fails, keep the pending intent; the channel
      // configuration's own durable receipt can settle it after a restart.
      return settle({ ok: true, message: result.duplicate ? '这条配置已处理。' : '群配置已保存，仅对之后新建的项目生效。', data: result.snapshot });
    }
    const project = this.db.getProject(command.projectId);
    if (!project || project.feishu_chat_id !== actor.chatId) return { ok: false, message: '本群没有这个项目。' };
    const readonly = command.action === 'status' || command.action === 'budget';
    if (!readonly && project.owner_union_id !== actor.actorUnionId) return { ok: false, message: '只有项目负责人可以执行此操作。' };
    if (command.action === 'preview_stop') {
      if (!/^[a-f0-9-]{36}$/i.test(command.leaseId)) return { ok: false, message: '预览租约无效，请刷新后重新确认。' };
      return this.db.transaction(() => {
        const replay = this.db.raw.prepare('SELECT payload_sha256,result_json FROM business_action_receipts WHERE request_id=?')
          .get(command.requestId) as { payload_sha256: string; result_json: string } | undefined;
        if (replay) return replay.payload_sha256 === digest ? JSON.parse(replay.result_json) as BusinessControlResult
          : { ok: false, message: '操作标识已被使用，请刷新后再试。' };
        try {
          const request = this.previewStops.record(actor, command, digest);
          const result: BusinessControlResult = { ok: true, message: request.state === 'released'
            ? '该预览已停止；项目完成状态、费用与交付文档保留。'
            : '停止预览请求已记录，访问已关闭；网关回收资源后会在原话题回帖。项目完成状态、费用与文档保留。' };
          this.db.raw.prepare(`INSERT INTO business_action_receipts
            (request_id,actor_union_id,chat_id,payload_sha256,result_json,created_at,command_json) VALUES(?,?,?,?,?,?,?)`)
            .run(command.requestId, actor.actorUnionId, actor.chatId, digest, JSON.stringify(result), new Date().toISOString(), JSON.stringify(command));
          return result;
        } catch (error) {
          if (!(error instanceof Error) || !['PREVIEW_STOP_FORBIDDEN', 'PREVIEW_STOP_LEASE_MISMATCH', 'PREVIEW_STOP_NOT_ACTIVE'].includes(error.message)) throw error;
          return { ok: false, message: '本项目没有可停止的这个预览，或停止权限已变化；请刷新后重新确认。' };
        }
      });
    }
    if (command.action === 'budget_raise' && (!Number.isSafeInteger(command.stepCents) || !Number.isSafeInteger(command.totalCents)
      || command.stepCents < 1 || command.stepCents > 200 || command.totalCents < 1 || command.totalCents > 1000
      || command.stepCents > command.totalCents)) return { ok: false, message: '请填写有效的单步额度与项目总额。' };
    const { runner, pack } = await this.runtimes.forProject(project.id);
    if (command.action === 'status') {
      const current = this.db.getProject(project.id)!;
      const node = pack.workflow.nodes.find(item => item.id === current.current_node_id);
      const labels: Record<string, string> = { queued: '准备开始', running: '执行中', waiting_gate: '等你确认',
        budget_paused: '等待调整预算', failed: '需要处理', stopped: '已停止', done: '已完成' };
      return { ok: true, message: `${this.db.projectLabel(current)}：${labels[current.status] ?? '状态待核对'}${node?.label ? ` · ${node.label}` : ''}。` };
    }
    const text = command.action === 'budget_raise'
      ? `/budget raise ${project.id} step=${(command.stepCents / 100).toFixed(2)} total=${(command.totalCents / 100).toFixed(2)} restart`
      : `/${command.action} ${project.id}`;
    return this.db.transaction(() => {
      const replay = this.db.raw.prepare('SELECT payload_sha256,result_json FROM business_action_receipts WHERE request_id=?')
        .get(command.requestId) as { payload_sha256: string; result_json: string } | undefined;
      if (replay) return replay.payload_sha256 === digest
        ? { ...JSON.parse(replay.result_json) as BusinessControlResult, resumeProjectId: undefined }
        : { ok: false, message: '操作已变化，请刷新后再试。' };
      const slash = handleSlash(this.db, this.lanes, { text, chatId: actor.chatId, actorId: actor.actorUnionId,
        messageId: `business:${command.requestId}`, runner, roles: pack.manifest.roles.map(role => role.id) });
      const current = this.db.getProject(project.id)!;
      const ok = readonly || (command.action === 'stop' ? current.status === 'stopped' : Boolean(slash.resumeProjectId));
      const result: BusinessControlResult = { ok, message: slash.text ?? '操作未执行。',
        ...(slash.resumeProjectId ? { resumeProjectId: slash.resumeProjectId } : {}) };
      this.db.raw.prepare(`INSERT INTO business_action_receipts
        (request_id,actor_union_id,chat_id,payload_sha256,result_json,created_at) VALUES(?,?,?,?,?,?)`)
        .run(command.requestId, actor.actorUnionId, actor.chatId, digest, JSON.stringify(result), new Date().toISOString());
      return result;
    });
  }
}
